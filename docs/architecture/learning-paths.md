# Learning paths

> Scope: the interview-skill-gap and standalone (manual/saved-job) roadmap pipeline - triggers, generation, YouTube discovery,
> credit gating and the `/api/learning-paths` CRUD surface in the demo profile.
> Source of truth: `backend/app/learning/generator.py`, `backend/app/learning/discovery.py`,
> `backend/app/learning/router.py`, `backend/app/learning/paths.py`.

## Responsibilities

- Turn a completed mock-interview session, a manual goal or a saved job's missing skills into a persisted roadmap row in `learning_paths`: priority skills, weekly stages, video links, practice problems and projects.
  priority skills, weekly stages, video links, practice problems and projects.
- Diagnose 3–4 concrete objectives from the full debrief, retrieve scored YouTube/LeetCode
  candidate pools, and let the assembly call pick resources by ref so stages, videos and
  problems are grounded in what was actually retrieved.
- Select practice problems from a **local catalog refreshed from LeetCode's public GraphQL
  endpoint** by an offline script; the request path never calls leetcode.com.
- Price the action at 10 credits, enforce an idempotency key (session UUID, job, or request key with a canonical fallback) and a rolling 24-hour per-applicant cap.
  24-hour per-applicant cap.
- Serve the student CRUD surface: read one path, list a student's paths, complete, soft-delete
  and restore.
- Fail honestly before charging: no YouTube key or quota exhaustion simply remove video links,
  but an LLM/parse failure aborts the request (**502**) with no persisted path and no debit — a
  paid path is never a silent template. `generation_source` records provenance and the UI shows a
  template notice for legacy fallback rows.

## File map

| Path | Role |
|---|---|
| `backend/app/learning/generator.py` | Orchestration: idempotency, eligibility, daily cap, YouTube, LeetCode, LLM structuring, persistence, credit spend |
| `backend/app/learning/discovery.py` | The refreshed local LeetCode catalog and its relevance/selection rules; the YouTube client, its cache (positive and negative) and the quality gates |
| `backend/app/learning/leetcode_catalog.json` | The problem catalog (`title`, `slug`, `difficulty`, `paid_only`, `tags`) fetched from GraphQL by the offline refresh script |
| `backend/app/learning/router.py` | `/api/learning-paths` CRUD, `PATCH /api/learning-paths/{id}/schedule` (target date/hours/study days), `GET /api/learning-paths/{id}/calendar.ics`, `POST /api/learning-paths/generate` (manual/saved-job) plus `POST /api/interview/generate-learning-path/{session_id}` |
| `backend/app/learning/paths.py` | Soft-delete lifecycle on the row (`is_deleted()`, `soft_delete()`, `restore()`, `normalize_legacy_bookkeeping()`, `SOFT_DELETE_RETENTION_DAYS` (30), `purge_expired()`), `compute_schedule_pacing()` (per-item due dates + pacing status), `build_ics_calendar()` (RFC 5545 study blocks/milestone deadlines, CRLF + 75-octet folding), and deterministic `match_skill_interviews()` against the live interview bank |
| `backend/app/live_interview/debrief.py` | Poll-driven debrief grading; the READY payload is the generator's input |
| `backend/app/live_interview/adapters.py` | `debrief_skill_gaps()` (deterministic rubric→level map), `debrief_objective_digest()` (the diagnose input), plus `debrief_weak_skills()`/`debrief_missing_concepts()` still used by AI Guru |
| `backend/app/learning/prompts.py` | `diagnose_objectives()` + `deterministic_objectives()` fallback, `assemble_curriculum()` (with repair feedback), JSON repair and provenance |
| `backend/app/core/leetcode_client.py` | Public GraphQL client for `problemsetQuestionListV2` (paginated, offline refresh only) |
| `backend/app/core/credit_service.py` | `check_eligibility()`, `spend_credits()`, `refund_credits()`. The service **flushes**; the caller owns the transaction boundary (see `commit_credits`), so a spend composes with the writes around it |
| `backend/app/core/llm_router.py` | Capability routing (`chat`), one attempt per call, daily call budget |
| `backend/app/db/interview.py` | `LearningPath` model (`learning_paths` table) |
| `backend/app/db/core.py` | `SystemConfiguration` — runtime overrides (`learning_path_generation_cost`, `learning_path_daily_limit`) |
| `backend/app/schemas.py` | `LearningPathResponse` (by-id detail), `LearningPathSummary` (list projection) and `RoadmapStage` |
| `backend/scripts/refresh_leetcode_catalog.py` | Offline refresh of `backend/app/learning/leetcode_catalog.json` from LeetCode's public GraphQL endpoint (never imported by the app) |
| `frontend/src/features/interview/pages/InterviewResultsPage.jsx` | The debrief's Create Learning Path button: POST trigger, then link to the path |
| `frontend/src/features/learning/pages/LearningPathPage.jsx` | Renders one path as a journey (`/dashboard/learning-path/:pathId`) |
| `frontend/src/features/learning/pages/MyLearningPathsPage.jsx` | Lists paths, complete/delete/restore, 30-day trash countdown. Per-path and delete-specific in-flight refs swallow repeated confirms, so three rapid deletes send one POST instead of 200/409/200; a failed delete reports inline in the still-open dialog |

## How it works

1. The live interview ends READY: `GET /api/live-interview/{session_id}/debrief` grades the
   session inline (poll-driven, bounded attempts) and stores the rubric payload in
   `live_debriefs`. Generation consumes that payload whole via
   `backend/app/live_interview/adapters.py` (digest + deterministic skill-gap map, step 7).
2. The student clicks Create Learning Path on the debrief page, which sends
   `POST /api/interview/generate-learning-path/{session_id}`. The route requires the `student`
   role and resolves the session through `get_owned_live_session`: unknown id 404,
   another student's session 403.
3. `generate_learning_path(session_id, db)` loads the live session and rejects anything not
   `ready` with `ValueError` (mapped to HTTP 409), then loads the applicant.
4. **Idempotency runs first.** `_existing_path_for_session` looks the applicant's path up by
   `learning_paths.source_session_id` (the column carries a unique index) and returns it with
   `already_exists: True` and no charge. A trashed row still matches the key, so the generator
   restores it in place through `paths.restore()` and commits before returning: the detail route
   404s a deleted row, and the unique index forbids inserting a replacement, so restoring is the
   only answer that hands back an id the client can open without charging a second time.
   Because this runs before eligibility and the daily cap, a student with 0 credits — or at
   their cap — still gets the path they already paid for.
5. Eligibility runs only for a **new** generation: `CreditService.check_eligibility(applicant.id,
   "learning_path_generation")`. The cost is the `learning_path_generation_cost` system-config
   value when present, else `CREDIT_CONFIG["LEARNING_PATH_GENERATION_COST"]` (10). The generic
   checks also apply — balance must cover the cost and `MAX_DAILY_CREDITS_USAGE` (20) must not
   be exceeded.
6. Daily cap: it counts paths created in the last 24 hours (soft-deleted ones included) and
   rejects at `learning_path_daily_limit` from `SystemConfiguration`, default 2.
7. Inputs: a compact **digest** of debrief (`debrief_objective_digest()` in
   `backend/app/live_interview/adapters.py`) — every rubric score/summary
   (weakest first), key moments, the study plan, the problem attempted
   (`live_problems` slug/title) and the overall score. `skill_gaps` is
   computed deterministically in Python by `debrief_skill_gaps()`: every
   rubric graded `weak` (<0.6) / `moderate` (<0.85) / `strong`. The LLM never
   emits it. Target role and experience level come from the parsed record
   through `app/resume/profile_view.py` (`target_role()`, `experience_level()`),
   except that a live session carrying a role snapshot (the role-first
   interview) passes its `role_title` as the target role instead — the plan
   closes the gaps the debrief found in the interview the student actually sat.
   The role is canonicalised again at the prompt boundary.
8. **Diagnose (LLM call #1).** `diagnose_objectives()` (`prompts.py`, temp 0.2,
   1200 tokens, `response_format=json_object`) reads the digest and outputs
   3–4 *concrete* objectives (never broad rubric labels), each with evidence,
   two YouTube queries (`[primary, backup]`), LeetCode tags plus a difficulty
   hint, and a `kind` (`coding` / `habit_drill` for pure communication or AI
   collaboration gaps). Python assigns the ids (`O1`…). A student at ≥0.6
   everywhere is diagnosed in level-up mode on their lowest relative
   dimensions. On provider/parse failure — or a reply with no usable
   objective — `deterministic_objectives()` builds objectives in Python from
   the same digest (weakest rubric summaries, then study plan, key moments,
   remaining rubrics), so retrieval and assembly still run.
9. **Retrieve video candidates (code only, when a YouTube key is set).** The
   primary query per objective runs first — cache reads on the request
   thread (in-process dict, then the `yt_cache:<sha256>` `SystemConfiguration`
   row, 7-day TTL), HTTP concurrently in a `ThreadPoolExecutor` (4 workers)
   under one **6-second global deadline**, cache writes back on the request
   thread, quota exhaustion negative-cached for 60 minutes. All candidate
   ids go through one batched `videos` stats call per round.
   `rank_candidate_videos()` (`discovery.py`) applies a light sanity floor
   (≥1,000 views, 3–75 minutes; unknown stats drop) and scores survivors by
   `log10(views)` + 6–30-minute sweet spot + engagement ratio (likes/views,
   capped) + trusted channel + recency. Only objectives with **fewer than 3
   survivors** fire their backup query (cached the same way; stats fetched
   for the new ids only). Selection is round-robin by rank, globally
   deduplicated, ≤4 per objective and ≤12 total, yielding candidate cards
   `V1…` (title, channel, duration, first 150 chars of description). Without
   a key — or on any discovery failure — the pool is simply empty and stages
   ship with `video_ref: null`.
10. **Retrieve problem candidates (code only, offline).** `fetch_leetcode_candidates()`
    filters the bundled `backend/app/learning/leetcode_catalog.json` (4,124 problems, refreshed
    offline via LeetCode's public `problemsetQuestionListV2` GraphQL — the
    request path never calls leetcode.com) to free, in-band problems: the
    experience band (junior Easy / mid Easy+Medium / senior Medium+Hard) is a
    hard gate and an objective's difficulty hint only ranks *within* it. The
    attempted interview problem (by slug or title) and paid-only problems are
    excluded. Each objective claims its top two tag-matched problems
    round-robin, padded to six cross-objective matches, capped at eight —
    cards `P1…` (title, difficulty, tags) carrying the sourcing objective id.
11. **Grounded assembly (LLM call #2).** `assemble_curriculum()` (temp 0.3,
    3000 tokens, `json_object`) receives the objectives with the V/P candidate
    cards and returns week-by-week stages picking resources **by ref**
    (`video_ref: "V4"` or explicit `null` when nothing retrieved truly fits;
    `problems: [{"problem_ref": "P2", "practice_focus": "…"}]`), plus 1–2
    tightly scoped projects with acceptance criteria and no URLs. Semantic
    matching is the model's reading of the cards — there is no lexical
    attach step and no post-hoc problem overwrite any more. When a candidate
    list is empty (no YouTube key, empty LeetCode pool, or all habit-drill
    objectives with no candidates) the prompt states explicitly that every
    `video_ref` must be `null` / every `problems` must be `[]`, overriding the
    generic ref examples, so the model is never pushed to invent an ID and
    burn the repair pass. An *unparseable*
    reply raises `ProviderOutputUnavailable` → **502**, no charge.
12. **Hydrate, validate, one repair.** `_hydrate_and_validate()` resolves
    every ref against the retrieval maps (an unknown ref fails — invented
    resources are impossible by construction) and checks quality: every
    stage maps to a diagnosed objective and every objective is covered, no
    video/problem ref repeats across stages, every selected problem carries
    a non-empty `practice_focus`, projects (1–2) contain no URLs, and — when
    candidates exist — at least `min(2, pool size)` grounded resources are
    attached. On a parseable-but-invalid reply the exact validation error is
    fed back for **one** repair retry; a second failure raises
    `InvalidGeneratedPath` → **422**. Nothing is written or charged before
    this passes. The payload is labelled `source: "youtube"` when a stage
    carries a hydrated video, else `"llm_generated"`.
13. Persistence builds `LearningPath(generated_from="interview", source_session_id=str(session_id),
    skill_gaps=<deterministic map>, recommended_courses=<deduped hydrated stage videos>,
    recommended_projects, practice_problems=<hydrated selected problems, each with
    practice_focus>, topics_outline=<hydrated stages, each carrying objective_ref,
    problem_refs/problems and its video>, priority_skills=<objective titles in
    diagnosis order>, status="active", progress_percentage=0.0)` (`RoadmapStage`
    allows the extra fields), commits and refreshes.
14. Only then does it call `spend_credits(activity_type="learning_path_generation",
    reference_id=new_lp.id, reference_type=None, cost=<resolved cost>)` through
    `_charge_for_path`, which owns the compensating action: if the spend fails it deletes the
    new row and raises `CreditChargeFailed`, and the route answers **402** with no path.
15. The route returns only `{path_id, already_exists}`; the client then calls
    `GET /api/learning-paths/{path_id}` for the full document. The debrief page first probes
    `GET /api/learning-paths/by-session/{session_id}` (read-only; `{path_id}` for the active
    path, `{path_id: null}` when none or trashed) so its CTA renders "Open" without ever
    triggering a generation on page load.

**What the frontend expects.** The debrief page needs `path_id` in the POST response to link
to the path (an `already_exists` hit returns the same id with no second charge). `LearningPathPage` reads
`recommended_courses` (renders `thumbnail_url`, a YouTube embed when `video_id` is present,
`duration_minutes`), `recommended_projects` (`url` — button only when present; generated
projects now carry none), `practice_problems`
(`platform`/`difficulty`/`url`, plus `practice_focus` rendered on the card when present),
`topics_outline` stages (`week`, `title`, `skill_focus`, `action`,
`why_recommended`, `what_it_achieves`) — `title` is the short heading the timeline renders and
falls back to `skill_focus` for rows generated before the field existed — `skill_gaps` as a
skill → level map and `status`; it
renders the whole paid roadmap, not a capped slice. `MyLearningPathsPage` reads
`GET /api/learning-paths/me` (resolved from the authenticated token, no applicant-id round
trip), splits on the top-level `is_deleted`, shows `status`, `progress_percentage`,
`created_at` and `priority_skills`, computes the remaining trash days from the top-level
`deleted_at` client-side, and patches complete/delete/restore responses in place (falling back
to a silent list refetch if an unexpected payload arrives); it does not read the generated
documents, which is why the list is summarised.

**Standalone generation.** `POST /api/learning-paths/generate` (`LearningPathGenerateRequest`) accepts either a manual goal (`target_role`, `experience_level`, 1-5 `focus_skills`) or an active/approved `job_id` whose required skills are diffed against the parsed profile; mixing `job_id` with manual fields is rejected **422**, focus skills reject contact/markup text, and job visibility uses `active_job_criteria`. Both modes share the same pipeline, credit cap and per-applicant lock; job mode is idempotent per `(applicant, job)` and manual mode uses the caller `idempotency_key` plus a canonical request digest fallback, returning or restoring the existing path instead of charging twice. The frontend exposes a Create Learning Path drawer on `/dashboard/learning-paths` and a one-click Skill Gap Building Path bridge on the job detail page.

**Schedule, pacing and calendar.** `LearningPathScheduleUpdate` / `LearningPathGenerateRequest` accept `target_completion_date`, `weekly_study_hours` (1-60) and `preferred_study_days` (case-insensitive aliases normalised to canonical order). A past target date is rejected with **422** (UTC today is accepted). `PATCH /{id}/schedule` is a partial update over `model_fields_set`, refuses a soft-deleted path with **409** and an unknown/other applicant's path with **404**; responses include `pacing_status` and `milestone_due_dates` computed from the creation date, target date and completion ratio. `GET /{id}/calendar.ics` streams a UTF-8 `text/calendar` download with milestone deadlines and weekly study-session blocks bounded to 180 days; each content line is folded to at most 75 UTF-8 octets, ownership mirrors the detail route, and soft-deleted paths 404. `LearningPathPage` renders the schedule form (past dates rejected client-side before PATCH), pacing badge, per-item due dates, `Practice Mock Interview` links from `matched_interviews` (verified when a READY session for that problem exists), an `.ics` export action, and a finish-early confirmation modal when unchecked items remain.

**CRUD surface.** `GET /api/learning-paths/by-session/{session_id}` resolves the active path for a session (`{path_id}` or `{path_id: null}`; ownership via `get_owned_live_session`, trashed resolves to `null`) so the debrief CTA can render "Open" without generating. `GET /api/learning-paths/{path_id}` returns `LearningPathResponse` after
matching `applicant_id`, and answers 404 once `learning_paths.is_deleted` is set — a trashed path
cannot be opened until it is restored. The generate trigger is the one route that lifts that
state: when the session's existing path is trashed, it restores the row and answers
`{path_id, already_exists: true}` for it, so the client's follow-up GET succeeds.
`GET /api/learning-paths/me` (declared before `/{path_id}` so `me` is never parsed as an id)
returns the authenticated student's own `LearningPathSummary` page; the legacy
`GET /api/learning-paths/applicant/{applicant_id}`
returns 403 for a different applicant and returns a page of `LearningPathSummary` newest
first - `id`, `skill_gaps` (soft-deleted rows included), `priority_skills`, `status`,
`progress_percentage`, `is_deleted`, `deleted_at`, `created_at`. It takes
`skip: int = 0 (ge=0)` and `limit: int = 100 (ge=1, le=100)`; out-of-range values are
rejected with 422, and the page is ordered by `created_at DESC, id DESC` so a tie cannot
duplicate or drop a row between requests. The four generated documents (`topics_outline`,
`recommended_courses`, `recommended_projects`, `practice_problems`) are omitted from the
list and selected only by the by-id route; the query also skips loading those columns. The
default of 100 keeps every demo row on the page without the client paginating. It never
deletes. Hard deletion is the startup
sweep: `purge_expired()` in `background_tasks.purge_expired_learning_paths_async()` removes rows
soft-deleted for 30+ days, commits once, logs the count, and keeps a row whose `deleted_at` is
NULL. A sweep failure is logged and does not fail startup.
`POST /{path_id}/complete` sets `status="completed"` and `progress_percentage=100`.
`POST /{path_id}/delete` is soft: it sets `is_deleted`/`deleted_at` through
`paths.soft_delete()`. `POST /{path_id}/restore` clears them through `paths.restore()`, the same
helper the generate trigger uses. Complete and delete answer 409 for a trashed path, and
restore answers 409 for an active one, with the ownership 404 checked first. Every route requires
the `student` role.

## Configuration

| Name | Default | Read by |
|---|---|---|
| `YOUTUBE_DATA_API_KEY` | `""` (`.env.example`) | `get_youtube_keys()` in `backend/app/learning/discovery.py`; empty disables discovery |
| `CREDIT_CONFIG["LEARNING_PATH_GENERATION_COST"]` | `10` | `backend/app/learning/generator.py`, `backend/app/core/credit_service.py` |
| `INTERVIEW_CONFIG_V2["YOUTUBE_CACHE_TTL_DAYS"]` | `7` | `backend/app/learning/discovery.py` (cache TTL) |
| `WEAK_RUBRIC_FRACTION` / `STRONG_RUBRIC_FRACTION` | `0.6` / `0.85` | `backend/app/live_interview/adapters.py` (deterministic `skill_gaps` grading; weak bar also used by AI Guru) |
| `CREDIT_CONFIG["MAX_DAILY_CREDITS_USAGE"]` | `20` | `backend/app/core/credit_service.py` (caps two 10-credit paths per day) |
| `CREDIT_CONFIG["DEFAULT_WEEKLY_CREDITS"]` | `60` | `backend/app/core/credit_service.py` |
| `SystemConfiguration["learning_path_generation_cost"]` | unset | overrides the 10-credit price |
| `SystemConfiguration["learning_path_daily_limit"]` | unset (code default `2`) | rolling 24-hour per-applicant cap |
| `OPENCODE_API_KEY` + `MODEL_CHAT_PRIMARY_PROVIDER` / `MODEL_CHAT_PRIMARY_NAME` | `""`, `opencode`, `deepseek-v4.1-flash` | `backend/app/core/llm_router.py`; an empty key makes diagnose fall back deterministically and assembly abort **502** unpaid |
| `LLM_MAX_CALLS_PER_DAY` | `0` (unlimited) | `backend/app/core/llm_router.py` budget |

Fixed in code: YouTube search timeout of 10 s capped by the 6-second discovery deadline,
`maxResults=8` per query, 4 discovery workers, the 60-minute negative cache, the video
sanity floor (≥1,000 views, 180–4,500 s) and scoring weights, the `TRUSTED_CHANNELS` set,
candidate caps (≤12 videos / ≤8 problems, backup below 3 survivors), the bundled LeetCode
catalog and its per-band difficulty rules, and the assembler bounds (1–2 projects, minimum
grounded attachments).

## Contracts & invariants

- Structure: one path per `(applicant, session)` forever, keyed by `source_session_id` (unique
  index); the key survives soft delete and restore, so a session never regenerates. Regenerating
  a trashed path restores it in place instead.
- **Idempotency precedes money.** A request for a session that already has a path returns it (or
  restores it) without consulting the balance or the daily cap. Only a new generation runs
  `check_eligibility` and the cap.
- Cost model: eligibility is checked up front for new work, but credits are spent last, only after
  the row is committed. A generation failure therefore costs nothing; a spend failure deletes the
  new row and raises `CreditChargeFailed`, so the route answers 402 and returns no path
  (`_charge_for_path` in `backend/app/learning/generator.py`).
- Soft delete is two columns on the row (`is_deleted`, `deleted_at`). `skill_gaps` is
  `nullable=False` and holds **only** the skill → level map; the startup
  `normalize_legacy_bookkeeping()` moves `is_deleted`/`deleted_at`/`session_id` out of rows
  written by older code.
- `generated_from` is always `"interview"` from this flow; `status` is always `"active"` at
  creation, and only the complete route moves it to `"completed"`.
- `source` in the generated payload is `"youtube"` when at least one stage carries a hydrated
  retrieved video and `"llm_generated"` otherwise (including the no-key and quota paths).
  `generation_source` on the row is always `"llm_generated"` for a completed assembly.
- Grounding: the model can only reference retrieved `V*`/`P*` candidates; hydration from the
  retrieval maps is the only source of video/problem objects, duplicates across stages are
  rejected, and `skill_gaps`/`priority_skills` are Python-derived (never model output).
- The route maps the generator's failures to the `AGENTS.md` vocabulary: insufficient credits or
  usage caps → **402**, unknown session/applicant → **404**, a session that has not completed →
  **409**, any other exception → 500 with a generic detail.
- Generation is synchronous inside the request: two LLM calls on the happy path (diagnose may
  fall back deterministically; a parseable-but-invalid assembly gets exactly one repair call,
  so three calls worst case), one concurrent primary search round per objective under a
  6-second deadline plus a backup round only for objectives below 3 survivors, one batched
  stats call per round and one bundled catalog read. There is no job queue.

## Known gaps

- There is no refund path — none is needed while the delivery gate is the charge (the spend is
  the last step and a failed spend deletes the row).
- The bundled catalog is a curated snapshot, not a live mirror; `refresh_leetcode_catalog.py`
  must be run to pick up new problems, and `tags` are curated by hand (the live API does
  not expose them).

## Where to change it

| Task | File |
|---|---|
| Change the generation sequence, inputs or persistence | `backend/app/learning/generator.py` |
| Change the price, daily cap or credits flow | `backend/app/learning/generator.py` and `backend/app/core/credit_service.py` |
| Change the diagnose/assembly prompts or their fallbacks | `backend/app/learning/prompts.py` |
| Change hydration/quality rules or the repair loop | `backend/app/learning/generator.py` (`_hydrate_and_validate`) |
| Change video floor/scoring, trusted channels or the cache | `backend/app/learning/discovery.py` |
| Refresh the bundled LeetCode problems | `backend/scripts/refresh_leetcode_catalog.py` |
| Change debrief grading or weak-area derivation | `backend/app/live_interview/debrief.py`, `backend/app/live_interview/adapters.py` |
| Change routes, guards or soft-delete semantics | `backend/app/learning/router.py` and `backend/app/learning/paths.py` |
| Change the CRUD response shape | `backend/app/schemas.py` |
| Change what the pages render | `frontend/src/features/learning/pages/LearningPathPage.jsx` and `frontend/src/features/learning/pages/MyLearningPathsPage.jsx` |
