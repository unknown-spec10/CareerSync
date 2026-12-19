# Resume pipeline

> Scope: how an uploaded resume becomes a persisted, confidence-scored record — file-type routing, offline extraction, skill matching, the parse state machine, and what triggers a parse on the demo profile. Source of truth: `backend/app/resume/rule_parser.py`, `backend/app/resume/ingest.py`, `backend/app/resume/extractors.py`, `backend/app/resume/review_queue.py`, `backend/app/embedding_tasks.py`.

## Responsibilities

- Turn a `.pdf`, `.docx`, or `.txt` file into a normalized dict: contact, education, experience, skills, projects, certifications/extras.
- Decide per file how much text is really there, and run local OCR only when needed.
- Score the result heuristically (no model self-report) and decide whether it is usable.
- Persist the parse, then — only for accepted parses — embed the applicant and generate recommendations.
- The whole extraction path is offline: regex, `rapidfuzz`, `pdfplumber`, RapidOCR/Tesseract. No LLM and no network call happens while extracting text.

## File map

| Path | Role |
|---|---|
| `backend/app/resume/parse_service.py` | Facade: `ResumeParserService.run_parse_async()` runs the sync engine via `asyncio.to_thread` |
| `backend/app/resume/rule_parser.py` | Orchestrator: the six stages, the confidence thresholds, the state machine |
| `backend/app/resume/review_queue.py` | The curation-queue owner: a savepointed upsert into `unrecognized_skills_queue` (normalize, increment `seen_count`), and the warning when the write fails |
| `backend/app/resume/profile_view.py` | **The owner of `normalized`'s shape.** Every consumer reads the parsed record through it (skills, experience years, seniority band, target role, work history, project names) — see the contract below |
| `backend/app/resume/uploads.py` | The one parse-persistence path (`persist_parse_result`): contact-field copy, `llm_parsed_records` upsert, curation-queue write, `human_reviews` row for `pending_review`. Used by both the background task and the synchronous `?sync=true` path, so the two cannot diverge |
| `backend/app/resume/signals.py` | Shared file-type detection constants and helpers (`ResumeType`, `classify_resume_type`, `clean_resume_text`) used by `ingest.py` |
| `backend/app/resume/ingest.py` | Text extraction: page-by-page, column-aware, tables, per-page `scanned`/`has_images` flags |
| `backend/app/resume/preprocess_ocr.py` | Offline OCR: 300 DPI render (one page at a time, at most 5, two scans at once), grayscale, adaptive threshold, deskew, RapidOCR → Tesseract |
| `backend/app/resume/segmenter.py` | `split_sections()` into seven sections via header synonyms |
| `backend/app/resume/extractors.py` | Section extractors, taxonomy loading, skill matching, numeric snippets |
| `backend/app/resume/validators_numeric.py` | `normalize_cgpa()` (scale detection, `/10` normalization) and date sanity |
| `backend/app/resume/confidence_scorer.py` | Per-section heuristic scores plus weighted `overall` |
| `backend/app/resume/ats_scorer.py` | `score_resume()` — 0–100 ATS scorecard with suggestions |
| `backend/app/resume/skill_taxonomy.json` | 127 canonical skills; the matcher's vocabulary |
| `unrecognized_skills_queue` table | Durable curation queue for skills that matched nothing; keyed by the normalized skill with `seen_count` and first/last-seen timestamps |
| `backend/scripts/expand_unrecognized_skills.py` | Offline job that reads the queue and enriches the taxonomy (`--apply`, `--limit`) |
| `backend/app/embedding_tasks.py` | `parse_resume_task()` — the real worker: persist, review entry, embed, recommend |
| `backend/app/tasks/dispatch.py` | Schedules the parse as an in-process `BackgroundTasks` task; raises when the caller supplied none |
| `backend/app/resume/pdf_generator.py` | Server-rendered ATS PDF builder (ReportLab templates sharing one `_TEMPLATE_CONFIGS` style table, bounded section overrides) |
| `backend/app/resume/linkedin_import.py` | Offline LinkedIn "Save to PDF" parser used by the import route |
| `backend/app/routers/resume.py` | `POST /upload`, `POST /api/upload/resume`, `POST /parse/{applicant_id}`, ATS generation and LinkedIn import |
| `backend/app/routers/profile.py` | `GET /api/student/resume/scorecard`, `GET /api/student/resume/preview` |

The taxonomy curator is deliberately **not** in this package: `backend/app/tasks/skill_taxonomy.py` appends skills to the taxonomy JSON (Google Custom Search when keys exist) and is only reached from the offline script, never from a parse.

## How it works

1. **Intake** — `upload_resume()` in `backend/app/routers/resume.py` does the request-shaped checks (rate limit of 5 uploads / 300 s per user, extension against `ALLOWED_EXTENSIONS`, size against `MAX_FILE_SIZE_MB`, and a content check: `%PDF-` for PDF, a ZIP with `word/document.xml` under `MAX_DOCX_UNCOMPRESSED_BYTES` for DOCX, valid UTF-8 without NULs for TXT, and a decoded-character cap — a TXT longer than `MAX_TEXT_RESUME_CHARS` (30,000) is refused with **400** before any storage row or parse task exists; the cap counts characters rather than encoded bytes, and an oversized marksheet rejects the whole request). PDF resumes and marksheets then pass the **20-page** `MAX_PDF_PAGES` check off the event loop via `asyncio.to_thread`; a document over the cap answers **413** before storage or parsing. The LinkedIn import route (a sync `def`, already on the threadpool) applies the same cap. After the gate, `upload_resume()` calls `store_upload()` in `backend/app/resume/uploads.py`. The service owns the lifecycle: the SHA-256 hash and the storage write through `core/storage` to `resumes/<applicant_id>/<name>` run together in `asyncio.to_thread` (blocking bytes work — ~15 ms for a max-size resume — so the event loop keeps serving other requests), and each marksheet write is offloaded the same way, while the duplicate policy, the applicant/`uploads` upsert, the credit-account bootstrap (`CreditService.get_or_create_account`, i.e. `CREDIT_CONFIG` values rather than literals) and the parse dispatch run on the request thread with the request's session; only the bytes and the storage client cross the thread boundary. It raises `UploadError(status_code, detail)` on failure; the route maps that to the HTTP response, so no storage or persistence decision lives in the router.
2. **Dedup** - the lookup is scoped to the caller's own active uploads: an `(applicant_id, file_hash)` match on a non-archived row short-circuits when that applicant's `llm_parsed_records.parse_status == 'accepted'` (or when library-only sync is off), and the response is `{"status": "duplicate", ...}` with no parse queued. Identical bytes from a different applicant are a new upload; the partial composite unique index `uq_uploads_applicant_file_hash` (`archived_at IS NULL`) keeps active hashes unique while archived rows stay immutable.
3. **Dispatch** — with `ASYNC_PARSE_ENABLED` (default true) the route calls `dispatch_parse_task(applicant_id, applicant_dir, background_tasks)`. There is one path: it calls `background_tasks.add_task(parse_resume_task, ...)` and returns the applicant id, so the parse runs in this instance after the response and the client polls for `parse_status`. With no `BackgroundTasks` supplied it raises `RuntimeError`; the demo leaves `ASYNC_PARSE_ENABLED=false` and reports `parse_task_id: null`.
4. **Mark in progress** — `parse_resume_task()` sets `parse_status='processing'`, creating a
   placeholder `llm_parsed_records` row if none exists, so polling never reports "not started".
   If anything later in the parse raises, the task records `parse_status='failed'` with
   `needs_review=True` in a fresh transaction before re-raising — a failure is never left
   looking like a parse that is still running. The `applicant_dir_not_found` early return
   writes the same failed state before it returns, since it bypasses that raise; a retry can
   then move the record on. An unknown applicant has no row to mark.
5. **Find the file** - `RuleBasedParserService._find_resume_file()` follows the `resume_file` pointer in the applicant directory's metadata.json, which `store_upload()` writes only when the upload is allowed to sync the master profile (`write_metadata`). The multi-resume library appends rows instead of pruning prior resumes; library-only uploads (`sync_profile=false` or an existing protected profile) leave the pointer, marksheets and parsed record untouched. Before the pointer, "first parseable entry" used to parse stale bytes. With no usable pointer - a folder from before the sidecar existed, or a file that has since moved - it takes the newest parseable file by mtime (ties by name), and marksheet-named files (`10th_marksheet.pdf`, `marks-card.pdf`) are never candidates.
6. **Ingest** (`ingest_resume`) — for PDFs, pdfplumber words are split into 1-2 columns by the largest x-gap (`_split_columns`), lines are rebuilt top-down, and `extract_tables()` rows are appended as `a | b | c`. Per page it records `chars`, `scanned`, `has_images`, `table_count`. Page count is re-validated against `MAX_PDF_PAGES` (20), and cumulative extracted text stops at `MAX_TEXT_RESUME_CHARS` (30,000) with a `pdf_text_truncated` flag. DOCX is read as `word/document.xml` via `zipfile`, after the declared uncompressed sizes are checked against `MAX_DOCX_UNCOMPRESSED_BYTES`; `.txt` is read directly. If the whole document yields < 100 chars, the `PdfTextExtractor` fallback chain (`extract_text_fallback`: pdfminer → `pdftotext`, without re-running pdfplumber, with `PDFTOTEXT_TIMEOUT_SECONDS` = 10 s on the subprocess and the same 30,000-character cap/truncation flag) is tried as `thin_text_fallback`.
7. **Type classification** — `classify_resume_type()` in `backend/app/resume/signals.py` applies `ROUTER_THRESHOLDS`: average chars/page < 200 → `scanned`; embedded images → `visual`; whitespace ratio > 0.40 → `visual`; else `text`. The type is reported and stored in the result; it does not change which extractor runs.
8. **OCR leg** — only when `_needs_ocr()` is true (an image upload, or a PDF with any scanned page or < 100 chars of text). Scanned pages are re-rendered at 300 DPI and cleaned (`clean_image`: grayscale, adaptive threshold, deskew); RapidOCR runs first, Tesseract is the fallback and reports the fixed confidence 0.5. OCR text is appended, or replaces the ingest text when ingest found almost nothing (then the text is segmented once more). Memory is bounded for a 2 GiB container: at most `MAX_OCR_PAGES` (5) pages per document, each rendered on its own with `first_page`/`last_page` and closed before the next, and a module-wide `threading.Semaphore(2)` makes a third concurrent scanned upload queue instead of allocating another page buffer.
9. **Segment** — `split_sections()` matches short header lines against a synonym map into `contact`, `education`, `experience`, `skills`, `projects`, `certifications`, `extras`. Text before the first header is `contact`; unknown ALL-CAPS headers fold into `extras` rather than being dropped.
10. **Extract** — `extract_contact()` (regexes for email/phone/LinkedIn/GitHub/portfolio, name = first short non-contact line), `extract_education()`, `extract_experience()`, `extract_projects()` share `_split_entries()`, which starts a new entry on a line carrying a date plus text, and on a short dateless title once the current entry already holds a bullet. `extract_skills()` splits on `, ; |` and bullet prefixes. `extract_extras()` gates certifications on a cert word or known issuer.
11. **Score** — `ConfidenceScorer.score_all()` returns `contact`, `education`, `experience`, `skills`, `projects`, `extras` and a weighted `overall` from `CONFIDENCE_WEIGHTS` (0.10 / 0.35 / 0.25 / 0.20 / 0.05 / 0.05). When OCR ran, `overall = 0.85 * overall + 0.15 * ocr_mean_confidence`, so a weak scan cannot score high.
12. **State machine** — `_state_machine()` in `backend/app/resume/rule_parser.py` maps `overall` to a status: `>= 0.75` → `accepted`, `>= 0.50` → `pending_review` (+ `low_confidence:` flag), else `failed` (+ `very_low_confidence:` flag). Both branches below `accepted` set `needs_review=True`.
13. **Merge** — the result carries `normalized`, `flags`, `per_section_confidence`, `overall_confidence`, `unrecognized_skills`, `resume_type`, `retry_used`, and both `provenance` and its `llm_provenance` alias (legacy readers).
14. **Queue unknowns** — skills with `match_type == "unrecognized"` are returned in the parse result (and logged). The parser never imports the database; `persist_parse_result()` calls `review_queue.record_unrecognized()`, which upserts them into `unrecognized_skills_queue` in a savepoint. A queue failure is logged at warning level and does not fail the parse.
15. **Persist** — `parse_resume_task()` updates `applicants.display_name`/`location_city`/`location_state` from the contact section, upserts `llm_parsed_records` (raw output, normalized, provenance, status, `unrecognized_skills`, per-section scores), records the curation queue, and inserts a `human_reviews` row when the status is `pending_review`. Only `accepted` parses continue to `ensure_applicant_embeddings()` and `generate_recommendations_task()`. That chain is best effort: a failure in it is logged as a warning and the committed `accepted` record is left alone, so `persist_recommendations()` re-raising a rejected write cannot turn a successful parse into `failed`. `generate_resume_embedding_task()` is deliberately **not** called here: it delegates to `ensure_applicant_embeddings()` (it keeps its guards and return shape for the standalone route), so calling both wrote the same two `applicant_embeddings` variants (`document`, `_skills`) twice. `uploads` and `applicants` were already written at intake.

### Triggering a parse on the demo

| Entry point | Behaviour |
|---|---|
| `POST /upload`, `POST /api/upload/resume` | Writes files and rows, then queues a parse only when `ASYNC_PARSE_ENABLED` is true |
| `POST /parse/{applicant_id}` | Explicit re-parse; owner-or-admin only; 5 requests / 300 s per user (`429` after); queues when async is on and `?sync=true` is absent, otherwise parses inside the request |
| Async path (`ASYNC_PARSE_ENABLED=true`) | `dispatch_parse_task()` calls `background_tasks.add_task(parse_resume_task, ...)` and returns the applicant id; the work runs in this single instance after the response is sent |
| `ASYNC_PARSE_ENABLED=false` (the demo) | Nothing is dispatched: the upload only writes files and rows, and the SPA calls `POST /parse/{applicant_id}` itself, which parses inside the request |

An explicit re-parse of a stored `.txt` that predates the character cap answers **413** before either path runs: `text_resume_over_limit()` in `backend/app/tasks/dispatch.py` checks the file named by metadata.json's `resume_file` pointer (or every `.txt` when there is no usable pointer), so no task is queued and no CPU-bound extraction starts. Direct engine callers are guarded too — `RuleBasedParserService.run_parse()` returns `parse_status='failed'` with a `text_resume_too_large:N>30000` flag and empty `normalized` before segmentation, and `read_text_resume_capped()` raises `ResumeTextTooLarge` one character over the cap ([test_parse_engine_cap.py](../../backend/tests/test_parse_engine_cap.py)).

### ATS scorecard

`GET /api/student/resume/scorecard` (`?job_id=` optional) reads the caller's `llm_parsed_records.normalized` and calls `score_resume()` in `backend/app/resume/ats_scorer.py`. The total is a weighted average of five sub-scores: keyword match 35%, completeness 20%, formatting 15%, experience depth 20%, contact information 10%, clamped to 0–100 and returned with `breakdown`, `target_job_title`, and at most six `suggestions`. Keywords come from the target job's `required_skills` when `job_id` is given; otherwise `_market_top_skills()` ranks the `required_skills` of publicly visible jobs (top 20, cached per engine for 600 s) and falls back to a static nine-skill list only when no job is visible. Formatting is floored at 50.

### Resume builder and LinkedIn import

`POST /api/student/resumes/generate` renders an ATS PDF from the parsed profile with `reportlab` (`backend/app/resume/pdf_generator.py`) and stores it in the resume library (subject to the 10-resume cap); optional per-version overrides are schema-bounded (item caps, 2,000-character text cap, nesting depth) and never mutate the master profile. `POST /api/student/resumes/import-linkedin` parses a LinkedIn exported PDF through `backend/app/resume/linkedin_import.py` offline, fills missing personal fields and merges new education/experience/skills entries into `LLMParsedRecord.normalized` without overwriting existing curated values, resets `needs_review`, and can generate and store an ATS PDF (`generate_pdf=true`) in the same request. The three ATS templates (`classic`, `technical`, `clean_modern`) share one frozen
`_TemplateStyleConfig` table feeding `_template_styles()` instead of hand-written duplicate
style blocks per template, and an unknown template name is rejected. Both routes are
student-only, rate-limited, and run PDF generation/storage work in a worker thread.

### File-type routing

| Input | Detection | Extraction | Reported type |
|---|---|---|---|
| Text PDF | ≥ 200 chars/page, no images, whitespace ≤ 0.40 | pdfplumber column-aware text + tables | `text` |
| Designed PDF | embedded images, or whitespace > 0.40 | same local pass (column-aware) | `visual` |
| Scanned PDF | < 200 chars/page | RapidOCR at 300 DPI, Tesseract fallback | `scanned` |
| DOCX | extension | `word/document.xml` text nodes | `text` |
| TXT | extension | `read_text` | `text` |
| PNG/JPG/TIFF/BMP | extension | RapidOCR, Tesseract fallback | `scanned` |

### What enforces "offline"

Each module opens with a "no LLMs, no network" banner and imports nothing that can call out; `backend/tests/test_offline_fallback.py` parses plain text with no mocks, and `backend/tests/test_import_graph.py::test_resume_package_imports_no_network_or_llm_client` scans every `.py` under `backend/app/resume/` and fails on `requests`, `httpx`, LLM SDKs or `app.core.llm_router` — lazy imports included.

### Skill matching

`extract_skills()` loads the taxonomy once into a module cache (`_load_taxonomy_bundle`, `SKILL_TAXONOMY_PATH` then the packaged copy in `backend/app/resume/`), splits candidates, and for each calls `_match_skill()`: exact key → case-insensitive exact → `partial_ratio >= 90` (recorded as `substring`, confidence 0.95) → `WRatio >= SKILL_FUZZY_THRESHOLD` (82.0). Candidates shorter than 3 characters must match exactly. Plausible leftovers are kept as `match_type: "unrecognized"` instead of being discarded; when the skills section is empty the whole resume text is scanned with word-boundary matching for names ≥ 3 chars (exact for shorter).

## Configuration

| Setting / constant | Default | Effect |
|---|---|---|
| `ASYNC_PARSE_ENABLED` | `True` | Queue the parse as an in-process `BackgroundTask` instead of running it inside the request; the demo sets it to `false` |
| `SKILL_FUZZY_THRESHOLD` | `82.0` | `WRatio` cutoff for the fuzzy pass |
| `SKILL_TAXONOMY_PATH` | `backend/app/resume/skill_taxonomy.json` | Vocabulary file; falls back to a 5-entry built-in map if unreadable |
| `SKILL_TAXONOMY_METADATA_PATH` | `backend/app/resume/skill_taxonomy_metadata.json` | Enrichment written by the curator |
| `MAX_FILE_SIZE_MB` / `ALLOWED_EXTENSIONS` | `10` / `.pdf .docx .txt` | Upload gate (`backend/app/config.py`): `routers/resume.py` rejects any resume or marksheet suffix outside `ALLOWED_EXTENSIONS`, and the size and content checks run per file |
| `MAX_MARKSHEETS_PER_UPLOAD` | `5` | Module constant in `backend/app/config.py`: maximum number of marksheets allowed per upload request (`routers/resume.py` answers **400** before reading or storing any file) |
| `MAX_PDF_PAGES` | `20` | Module constant in `backend/app/config.py` (not a `Settings` field): PDF ceiling on upload (resumes and marksheets), LinkedIn import, re-parse and ingestion; over-limit requests answer **413** before storage/extraction |
| `PDFTOTEXT_TIMEOUT_SECONDS` | `10` | Module constant in `backend/app/config.py` (not a `Settings` field): subprocess timeout for the external `pdftotext` fallback leg |
| `MAX_TEXT_RESUME_CHARS` | `30,000` | Module constant in `backend/app/config.py` (not a `Settings` field): decoded-character ceiling for a `.txt` resume. `routers/resume.py` answers **400** before storage or dispatch, `tasks/dispatch.py` answers **413** on an explicit re-parse of an oversized stored file, and `read_text_resume_capped()` in `resume/ingest.py` refuses direct engine callers before extraction. PDF extraction (pdfplumber, pdfminer and `pdftotext` fallbacks) stops at the same cumulative cap and sets `pdf_text_truncated` instead of refusing. Inclusive: exactly 30,000 characters parses; the count is characters, not UTF-8 bytes |
| `STORAGE_BACKEND` / `FILE_STORAGE_PATH` | `local` / `./data/raw_files` | Where `resumes/<applicant_id>/` lives |
| `ROUTER_THRESHOLDS` | `200` chars/page, `0.40` whitespace | Type classification (`backend/app/config.py`, code constant) |
| `CONFIDENCE_WEIGHTS` | education 0.35, experience 0.25, skills 0.20, contact 0.10, projects 0.05, extras 0.05 | Weighted `overall` |
| `RULE_AUTO_ACCEPT_THRESHOLD` / `RULE_REVIEW_THRESHOLD` | `0.75` / `0.50` | Live state-machine bars (`rule_parser.py`) |

`GOOGLE_API_KEY` / `GOOGLE_SEARCH_ENGINE_ID` are read only by the taxonomy curator and the offline `backend/scripts/expand_unrecognized_skills.py` job.

## Contracts & invariants

- `run_parse()` does not raise for a bad file: it returns `parse_status='failed'` with `no_resume_file` or `empty_extracted_text`, and ingest-level problems arrive as flags (`file_not_found`, `open_error:*`, `docx_error:*`, `ocr_failed`).
- **`normalized` has an owner: `backend/app/resume/profile_view.py`.** The parser writes exactly `personal, education, experience, skills, projects, certifications, awards, languages_spoken, publications, volunteer, jee_rank`. Consumers must not index that dict directly: four of them used to ask for `target_role`, `total_experience`, `experience_years`, `desired_role`, `work_experience` and `projects[].title`, none of which exist, so every candidate was scored `"junior"` and every target role fell back to a default. Use `profile_view.skills/target_role/years_experience/experience_level/summary_fields` instead, and add an accessor there when the parser gains a section. `target_role()` classifies the raw title into the closed taxonomy in `backend/app/core/role_taxonomy.py` and returns only `Software Engineer`, `Frontend Developer`, `Backend Developer`, `Data Scientist` or `General` — employer names and dates in a parsed title can never reach a prompt.
- Derived seniority is `junior` (<2 years), `mid-level` (<5) or `senior`, computed from the dated experience entries (an open-ended or missing end date runs to today) unless the record carries an explicit `total_experience`. An undated resume is `junior`, not an error.
- The result dict keys are fixed — routers, tests, and `embedding_tasks` read `normalized`, `parse_status`, `needs_review`, `overall_confidence`, `per_section_confidence`, `unrecognized_skills`, `llm_provenance`.
- `LLMParsedRecord.applicant_id` is a primary key: exactly one parse row per applicant, so a re-parse overwrites the previous result.
- Persisting is the worker's job, not the engine's; the engine only returns `unrecognized_skills`, and the persistence layer writes the queue.
- Recommendations and embeddings are chained only for `accepted`; `pending_review` and `failed` stop at persistence.
- `POST /parse/{applicant_id}` takes the external `app_<uuid>` string and lets a student parse only their own applicant (admins: any). It is throttled to 5 requests per 300 s per IP (`429` after; counted once the ownership check passes, so a 401/403 keeps its meaning). `?sync=true` forces the in-request path. Every sync response carries a top-level `status`: the parse status (`accepted` / `pending_review` / `failed`, next to `parse_status`) when the parse was persisted, or `failed` with `ok: false` and a `reason` when storage or the applicant was not found.
- The parse input is explicit: the applicant directory's metadata.json names the current upload in `resume_file`, and only a folder without a usable pointer falls back to the newest parseable file by mtime. Marksheet-named files are never candidates, and directory order is never the tie-breaker.

## Known gaps

- `ats_scorer` reads experience text through `_experience_text()` (`responsibilities`, then `description`) and project links through `_project_link()` (`url`, then `link`), and coerces both through `_as_text()`: the parser writes `responsibilities` as a list of bullets, so a list-valued field used to raise `AttributeError: 'list' object has no attribute 'split'` and 500 the scorecard. Before that fix it also read only `description` and `link`, which `extractors.py` never writes, so parser-produced records scored 0 experience depth and were penalised for missing bullets and links.
- A `.txt` resume over `MAX_TEXT_RESUME_CHARS` cannot be parsed until shortened: new uploads are refused at the gate, and a file already stored (from before the cap or written by another caller) is refused by the explicit re-parse route with **413**. The engine also refuses it in-process rather than starting an unbounded regex/fuzzy pass, so an offline caller cannot wedge the single instance.
- A PDF over `MAX_PDF_PAGES` (20) cannot be stored or parsed: upload, marksheet upload, LinkedIn import and explicit re-parse answer **413** before queueing; the ingestion engine raises `PdfTooLargeError` for direct callers. Extracted PDF text is capped at 30,000 characters with a `pdf_text_truncated` flag, and the external `pdftotext` fallback is bounded by a 10 s timeout.
- Image uploads are rejected by the extension gate although `preprocess_ocr.py` and `rule_parser._needs_ocr()` can read them. This is deliberate: the upload gate offers only `.pdf`, `.docx` and `.txt`, formats the ingest layer guarantees, so an accepted upload cannot silently produce an empty parse.
- Enrichment of unknown skills is manual: the parse only records them in `unrecognized_skills_queue`, and `backend/scripts/expand_unrecognized_skills.py` (run offline, `--apply` to write) is what makes the Google Search calls through `backend/app/tasks/skill_taxonomy.py`. The curator sits outside `resume/` on purpose, and `test_resume_package_imports_no_network_or_llm_client` fails if a network or LLM client import returns to the parser package.
- The removed semantic flags (`SKILL_SEMANTIC_THRESHOLD`, `SEMANTIC_MATCHING_ENABLED`, `SEMANTIC_SIMILARITY_THRESHOLD`) and unused taxonomy-matching methods in `backend/app/core/semantic_matching.py` are gone; resume skill normalisation uses the rapidfuzz pass only.
- The multi-resume library keeps up to `MAX_RESUMES_PER_APPLICANT` (10) active `uploads` rows; deleting an unreferenced resume hard-deletes the row and best-effort removes its object, while a resume referenced by a historical application is soft-archived (`archived_at`) with its file kept. A protected manual master profile is only overwritten when the student explicitly opts into `sync_profile=true`.

## Where to change it

| Task | File |
|---|---|
| Add or rename a resume section | `backend/app/resume/segmenter.py` (`SECTION_SYNONYMS`) |
| Change how entries split (dates, titles, bullets) | `backend/app/resume/extractors.py` (`_split_entries`) |
| Add a skill or fix a bad match | `backend/app/resume/skill_taxonomy.json`, then the curator (`backend/app/tasks/skill_taxonomy.py`) |
| Retune acceptance/review bars | `backend/app/resume/rule_parser.py` (`RULE_*_THRESHOLD`) |
| Change section weighting | `backend/app/config.py` (`CONFIDENCE_WEIGHTS`) |
| Change the ATS scorecard | `backend/app/resume/ats_scorer.py` (weights and suggestions) |
| Change scanned-page detection or OCR | `backend/app/resume/ingest.py` / `backend/app/resume/preprocess_ocr.py` |
| Change or remove the async-parse option (the demo parses inline) | `backend/app/tasks/dispatch.py` and `ASYNC_PARSE_ENABLED` in `backend/app/config.py` |
| Cap `.txt` resume length | `MAX_TEXT_RESUME_CHARS` in `backend/app/config.py` (gate: `backend/app/routers/resume.py`, dispatch: `backend/app/tasks/dispatch.py`, engine: `backend/app/resume/ingest.py`) |
| Change what is written to the DB | `backend/app/embedding_tasks.py` (`parse_resume_task`) |
| Add or alter the upload/parse routes | `backend/app/routers/resume.py` |

Routes and their guards are enumerated in [the API reference](../reference/api.md); the tables these writes land in are in [the data model](data-model.md).
