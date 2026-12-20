# Interview practice (live engine)

> Scope: the live interview (coding, system-design discussion, behavioral STAR) under `/api/live-interview` — the
> deterministic interviewer state machine, the Interviewer's Notepad,
> coach-mode copilot, sandbox execution seam, and poll-driven debrief.
> Source of truth: `backend/app/live_interview/sessions.py`,
> `backend/app/live_interview/turns.py`, `backend/app/live_interview/machine.py`,
> `backend/app/core/llm_router.py`.

The route table lives in [reference/api.md](../reference/api.md); this page explains the sequence.
At the Phase 5 cutover this engine replaced the retired written-Q&A flow
(pre-generated questions, per-answer grading, fallback bank, personas) entirely.
Two legacy paths survive on purpose: `GET /api/interview/ai-guru` and
`POST /api/interview/transcribe` (Groq STT fallback), plus the learning-path
trigger `POST /api/interview/generate-learning-path/{id}` in `app/learning/router.py`.

## Responsibilities

- Run one live, voice-first coding session per applicant: `created → active ↔ paused →
  evaluating → ready`, or `active → paused → abandoned` (discard, no evaluation burned).
- Drive the interview with a **deterministic** phase machine
  (INTRO → CALIBRATION → CORE_TASK → STRESS_TEST → WRAP_UP); the LLM only
  phrases the machine's per-turn directive. No scores or praise mid-interview.
- Stream interviewer turns and coach-mode copilot replies as named-event SSE.
- Record silent telemetry (code snapshots, runs, AI-assist use) into the
  session Notepad + durable event log; a pasted copilot snippet queues an
  `AUDIT_AI_CODE` directive so the interviewer audits understanding.
- Execute code through a private runner service when one is configured
  (`RUNNER_URL`); until then execute answers 503 and grading never penalises
  the absence of runs.
- Grade the debrief **inside** `GET /debrief` polls (no post-response tasks),
  map the rubric onto the downstream signals (recommendations, learning
  paths, AI Guru profile with STAR labels), and return curated reference
  solutions for coding/discussion debriefs (never behavioral).
- Keep the lobby and polling guards honest: wait for `/active` before enabling
  Start, re-sync the in-progress banner on server-reused sessions or stale
  abandon responses (404/409), and let the global API interceptor own 401.

## File map

| Path | Role |
|---|---|
| `backend/app/live_interview/router.py` | Aggregator: sessions + turns routers, legacy AI-Guru alias, transcribe |
| `backend/app/live_interview/sessions.py` | Lifecycle routes: problems, create/start, events, execute, end/debrief/retry, abandon, active, history, AI Guru |
| `backend/app/live_interview/turns.py` | SSE routes: interviewer turn (barge-in, turn lock) and copilot (outside the turn lock) |
| `backend/app/live_interview/machine.py` | Deterministic phase machine + directive selection (pure) |
| `backend/app/live_interview/state.py` | Notepad shapes + `edit_notepad` sync doorway (per-session lock, JSON column) |
| `backend/app/live_interview/prompts.py` | Interviewer/directive/coach-copilot/debrief prompts; cache-ordered assembly |
| `backend/app/live_interview/evaluation.py` | `check_hard_facts` grounding, defensive JSON parsing, rubric→overall mapping (pure) |
| `backend/app/live_interview/debrief.py` | Poll-driven grading service (llm_router call + corrective retry) |
| `backend/app/live_interview/problems.py` + `bank/` | The ordered registry over the file-backed bank: per item `mode` (`coding` | `discussion` | `behavioral`), `role_families` and `skills` tags, the `CASE_IDS` contract for coding, the role catalog/aliases, `recommended_mode`, and the seniority bands. One directory per slug: statement plus three starters/harnesses and `reference.py/js/cpp` plus a reference markdown guide for coding, statement plus a reference markdown guide for discussion, statement only for behavioral - loaded at import so a missing declared file fails the boot |
| `backend/app/live_interview/seed.py` | Idempotent bank upsert into `live_problems`; the container entrypoint runs it on every boot so a replica restored from before the bank shipped still serves a full picker |
| `backend/app/live_interview/runner_client.py` | Sync client for cadence-runner `POST /internal/run` (Phase 2 seam) |
| `backend/app/live_interview/limiter.py` | Start caps, turn/copilot/events/execute/retry-eval pacing and caps, and AI Guru refresh/coach limits (in-process, 429), counted from live rows where durable |
| `backend/app/live_interview/transcribe.py` | `POST /api/interview/transcribe` (Groq STT fallback, migrated at cutover) |
| `backend/app/live_interview/ai_guru.py` | Cumulative `candidate_profile` regenerated on demand by `GET /ai-guru` when stale (serialized per applicant via `ai_guru_locks`); provenance fields are server-derived |
| `backend/app/live_interview/adapters.py` | Downstream reads: live interview score; debrief weak skills/concepts, the objective digest and the deterministic rubric-to-level `skill_gaps` map for learning paths, with labels aligned to the frontend/export rubric (`STAR Story Structure`, `Ownership & Impact`, `Reflection & Growth`) |
| `backend/app/live_interview/common.py` | Shared ownership resolution (`get_owned_live_session`: unknown id 404 before ownership 403) and session helpers used here and by `learning/router.py` |
| `backend/app/live_interview/sse.py` | Named-event SSE bridge + heartbeat/hard-cut wrapper |
| `backend/app/live_interview/schemas.py` | Request/response models for the live surface |
| `backend/app/db/live_interview.py` | ORM models: problems, sessions, turns, events, debriefs |
| `frontend/src/features/interview/hooks/useLiveInterview.js` | Session state machine client: turns, idle/snapshot triggers, barge-in, resume |
| `frontend/src/features/interview/pages/InterviewSessionPage.jsx` | Hydrates the exact route session by ID (`GET /api/live-interview/{session_id}`), renders loading/retry/error/unavailable states, redirects terminal sessions to results, and offers another active session |
| `frontend/src/features/interview/components/Interview.jsx` | Workspace (statement/editor/drawer/sidebar, end dialog) |
| `frontend/src/features/interview/components/ScratchpadPane.jsx` | Discussion/behavioral notes pane: same 20 s `CODE_SNAPSHOT` plumbing with `language: "notes"`, no Monaco (behavioral calls it Story notes) |
| `frontend/src/features/interview/components/Lobby.jsx`, `Evaluating.jsx` | Lobby guards Start on the `/active` check, re-syncs reused sessions/stale abandons; `Evaluating` polls sequentially, treats 401 as owned by the global redirect, and renders terminal 4xx recovery |
| `frontend/src/features/interview/components/Debrief.jsx`, `frontend/src/features/interview/utils/debriefExport.js` | Mode-aware rubric labels, Reference tab (language switch/side-by-side compare/copy/export, plus the lazy `DebriefWhiteboardViewer` with a Diagram/Notes artifact switcher for discussion model-architecture comparison) for coding/discussion only, and behavioral suppression of curated references; Debrief uses `downloadBlob` for Markdown export and `useCopyStatus`/LiveRegion for copy feedback |
| `frontend/src/features/interview/components/EditorPane.jsx` | Self-hosted Monaco pane (lazy chunk; bundled instance + worker, no CDN) |
| `frontend/src/features/interview/audio/ttsAdapter.js` | Phase 1 TTS seam: `speechSynthesis` sentence playback (Kokoro later) |

## How it works

1. **Problems and role ranking** — `GET /api/live-interview/problems`
   returns the bank (each item carries its `mode`), the `ranked` rows with an
   honest `why` built from the tags that matched, the resolved `role`,
   `recommended_mode` and the `roles` catalog. `recommended_mode` keeps coding for explicit engineering roles, recommends behavioral for explicit non-engineering role hints (product/design titles), and keeps the discussion fallback when no/unknown role is present. Role precedence:
   `?job_id=` (validated with `active_job_criteria`; hidden or expired jobs
   answer 404, mirroring the public job-detail route) → `?role_title=`
   (plus `role_skills`; a catalog hit or free text) → the parsed resume's
   `target_role` → no role at all. Ranking is explicit-tag, never substring:
   every bank entry declares `role_families` and `skills`; a family match
   scores 2 and each matched skill 2 (at most three), ties break in registry
   order, and no match at all returns the canonical order with
   `match_strength: "general"` rather than a fabricated stack. The
   compatibility `suggested_slug` requires a real **skill** match (a
   family-only match is not a suggestion), falls back to the resume hint when
   a role matches nothing, and the resume hint stays **seniority-banded**
   with the same rule the learning path applies to its LeetCode pool
   (junior → easy; mid-level → easy+medium; senior → medium+hard, via
   `RESUME_HINT_BANDS`): an out-of-band match suggests nothing rather than
   mislevelling the student. An explicit role skips that band deliberately.
   There is no role-match gate, but the `Applicants` row the ranking reads is
   created by the resume upload: until it exists those routes answer 404 and
   the lobby shows the add-resume setup state (with Start disabled) instead of
   claiming the bank is empty. It returns to the ranked bank once a resume
   exists.
2. **Create** — `POST /sessions` (student role) validates the chosen item and
   derives the session `mode` from it (`coding` | `discussion` | `behavioral`;
   non-coding items have no starters/harnesses and default the language to `notes`; behavioral runs a 30-minute STAR round with story notes). It then
   snapshots the role — `job_id` wins over the manual `role_title`/
   `role_skills`, free-text fields are sanitised (control characters
   stripped, title/company capped at 80, at most 10 skills of 40 chars) —
   and stores an immutable `{job_id, title, company, skills, source}` context
   on the session; deleting or expiring the job later never rewrites it.
   Under a per-applicant lock it **reuses** the caller's CREATED or ACTIVE
   session (a still-CREATED session adopts a changed problem, language, mode
   and role in place with a notepad reset). Otherwise it enforces start
   limits, checks credit eligibility for the flat live cost
   (`CREDIT_CONFIG["LIVE_INTERVIEW_COST"]`, 10), persists a CREATED session,
   then `charge_for_success("full_interview", 10)`. A failed charge deletes
   the session and answers 402 — an unpaid session is never delivered.
3. **Start** — `POST /{id}/start` moves CREATED → ACTIVE and stamps
   `started_at`. Idempotent on ACTIVE; 409 from any later state.
4. **Events** — `POST /{id}/events` (ACTIVE only) appends durable
   `LiveSessionEvent` rows and applies them to the Notepad through
   `edit_notepad`: `CODE_SNAPSHOT` (code/language/diff summary) and
   `AI_ASSIST_USED` (paste queues `AUDIT_AI_CODE`). `CODE_RUN` events are
   server-recorded only via `POST /{id}/execute` and rejected with 422 if
   submitted by a client.
5. **Turn** — `POST /{id}/turn` (SSE) holds a per-session turn lock for the
   whole stream. Preparation applies any barge-in annotation, advances the
   phase clock, selects exactly one directive via `machine.py`, commits the
   candidate turn, and assembles prompts (system → static problem **and role**
   block → transcript tail of 6 → volatile notepad summary + directive). The
   role line is classified through `core.role_taxonomy.resolve_role`, never
   interpolated: the student sees their own title and company in the UI, while
   the prompt receives the canonical role plus the staged skills. The
   machine stays deterministic and role-blind; `prompts.directive_text` only
   *phrases* the chosen directive for the session's mode, and adds the role's
   stack to the probing directives (calibration, approach, implementation,
   complexity, edge cases) — never to hints or the sign-off. Discussion
   sessions use the same five phases with design wording and the scratchpad
   notes in place of code. Behavioral sessions keep the same five phases with
   STAR wording: the candidate picks a concrete past story and the interviewer
   probes Situation/Task, personal Action, measurable Result, and reflection;
   coverage notes ride the same Notepad snapshot. The stream emits `state_sync`, `token`,
   `sentence` (TTS frames), then persists the interviewer turn + turn-owned
   Notepad fields in one commit and emits `turn_complete`. An
   aborted/errored stream drops the in-memory Notepad changes. The lock is
   released in a `finally`; the SSE bridge stops the provider-producer thread
   promptly on disconnect, so a barge-in follow-up never stalls behind an
   abandoned stream. Completed replies are announced through a polite,
   visually hidden live region (`sr-only`), never a visible duplicate. The 2 s
   turn-pacing guard answers **429 before the turn is stored**, so the client
   rolls back its optimistic candidate bubble, restores the text to the
   composer and surfaces the server's detail rather than leaving a phantom
   reply.
6. **Copilot** — `POST /{id}/copilot` (SSE) runs outside the turn lock under
   the coach-mode system prompt: at most one directional hint, no full
   solutions or core algorithms. A completed stream auto-logs the prompt to
   the Notepad `copilot_log` (what the debrief audits) and a pacing event.
   Discussion and behavioral sessions answer **400**: there is no assistant in those
   modes, so the client can never open a stream the rubric does not score.
7. **Execute** — `POST /{id}/execute` answers **400** in discussion or behavioral mode
   (nothing to run) and **503** while `RUNNER_URL` is unset (the UI hides Run
   off the same `execution_enabled` flag). When a runner exists it forwards
   code + the problem's harness to `POST /internal/run`, records the run, and
   reports `should_trigger_interviewer` after ≥3 consecutive failures. The
   runner validates case IDs host-side and recomputes pass/fail; sandbox
   totals are never trusted. Implementing the Cloud Run sandbox executor is a
   later phase behind this seam.
8. **End** — `POST /{id}/end` locks the session into EVALUATING and records
   the final code. Nothing is scheduled after the response.
9. **Debrief** — `GET /{id}/debrief` is the worker: while EVALUATING with
   attempts left it grades **inline in the poll request** (per-session eval
   lock; concurrent polls read PENDING). Grading uses the session's mode: the
   rubric keys are `problem_solving`/`code_quality`/`communication`/
   `ai_collaboration` for coding, `problem_framing`/`architecture_depth`/
   `tradeoffs_edge_cases`/`communication` for discussion, and
   `story_structure_star`/`ownership_impact`/`reflection_growth`/`communication`
   for behavioral (key moments omit `code_diff` in behavioral). Each prompt
   carries the role snapshot so strengths and gaps are framed against it.
   It calls `llm_router` with
   `json_object`, `max_tokens=4000`, sticky per-session
   `x-opencode-session`, and explicit `reasoning_effort="low"` (the one
   call-site opt-in that overrides the deploy's reasoning-off default), then
   defensively parses JSON and runs `check_hard_facts` — which validates the
   mode's rubric keys, skips execution grounding while execution is disabled,
   and skips the execution and copilot checks entirely in non-coding modes
   (discussion and behavioral have neither tool) — allowing one silent corrective retry.
   Coding and discussion sessions also attach the curated
   `reference_solution` (the reference markdown guide plus language code maps; guide-only
   for discussion), rendered in the Debrief reference tab with language switching,
   side-by-side comparison, copy and Markdown export. Behavioral sessions never
   attach or render a reference solution, and `debriefExport` suppresses one even
   if a stale payload carries it. Success stores the payload in a short, fresh
   write transaction (the read transaction is committed before the grading LLM
   calls), sets `overall_score = mean(rubric of that mode)/5`, status READY, and
   `completed_at`, then returns immediately — AI Guru regeneration is deferred
   to `GET /ai-guru` so debrief polling never waits on an extra LLM call. The
   response carries `mode`, `role`, `problem` (`id`, `title`, `difficulty`,
   `mode`), `language`, `final_code` (from the session Notepad), and
   chronological `transcript` turns (`MM:SS` elapsed timestamps) so the results
   page renders its header, rubric, transcript, and code/notes tabs without a
   second read or schema migration. Failure stores a retryable
   `{error, _eval_attempts}` row; `POST /{id}/retry-eval` resets it (409
   unless an error row exists). Poll sequentially client-side: the frontend
   schedules each 1.5s tick after the prior response settles, with a 130s
   timeout override so inline grading is never aborted mid-flight.
10. **Pause/resume/abandon** - `POST /{id}/pause` freezes an ACTIVE session
    (storing `paused_at`; POST /resume folds the interval into `paused_total_sec`
    and the clock excludes it) and `POST /{id}/abandon` discards
    CREATED/ACTIVE/PAUSED without evaluation; paused sessions reject turns,
    copilot, execute and event writes with **409**. `GET /active` returns the
    caller's latest CREATED/ACTIVE/PAUSED session with full UI state
    (transcript, phase, remaining clock, mode, role, active-language code or
    scratchpad, copilot log); `/sessions` reuses paused sessions and the lobby
    only calls `/start` for a newly CREATED one so Start never 409s on a paused
    session. The lobby shows a reuse-only informational banner for a still-CREATED paid session (no Abandon control; Start reuses it with `0 extra credits` copy), while ACTIVE/PAUSED sessions keep the warning banner and Abandon action because abandoning discards the paid session without a refund. `GET /{session_id}` hydrates the exact owned session with the same
    payload as `/active` (404 unknown id before 403 ownership); the workspace
    uses it to restore the route's session, routes evaluating/ready sessions to
    the results page, shows retry on transient failures and an honest unavailable
    state for missing/abandoned IDs (with a Resume action when the caller has
    another active session). The workspace auto-starts a CREATED session on resume; only the
    active language's last snapshot survives, discussion resumes on `notes`,
    and a fast debounced snapshot plus localStorage draft/unload keepalive
    recovers unsaved code after a reload or connection drop. The lobby keeps Start
    disabled until the `/active` check settles, shows an inline retry when that
    check fails, refreshes the banner instead of navigating if join reuses an
    active/paused session, and refreshes `/active` on abandon 404/409; `Evaluating`
    polls sequentially and stops on terminal 4xx (400/403/404/422) while leaving
    401 to the global API redirect.

11. **Voice** — STT is browser `SpeechRecognition` (click-to-talk; final
    transcript auto-sends on stop) with the Groq `POST /api/interview/transcribe`
    route as fallback. TTS speaks backend `sentence` frames through a
    `speechSynthesis` adapter seam; barge-in stops playback + the SSE stream
    and annotates the interrupted turn with the heard prefix. Kokoro is a
    later drop-in behind the same seam.

| Table | Written by this package |
|---|---|
| `live_problems` | Seeded bank: statements, mode (`coding`/`discussion`/`behavioral`), starters/harnesses for coding (empty for discussion/behavioral); reference solutions load from `bank/<slug>/reference.*` for coding/discussion only |
| `live_sessions` | Status, mode, role snapshot (`job_id`, `role_source`, `role_title`, `role_context`), duration, Notepad JSON, `overall_score`, timestamps |
| `live_turns` | Candidate/interviewer transcript turns |
| `live_session_events` | Telemetry (`CODE_SNAPSHOT`, `AI_ASSIST_USED`, `CODE_RUN`, `COPILOT`) |
| `live_debriefs` | Debrief payload or retryable error row |
| `credit_accounts`, `credit_transactions`, `credit_usage_stats` | Flat-cost spend + counters at create |
| `applicants.candidate_profile` | Cumulative AI Guru profile JSON |

The retired written-flow tables (`interview_sessions`, `interview_questions`,
`interview_answers`) are **not dropped** by this change and receive no new
rows; `learning_paths` (created by `backend/app/learning/generator.py` from
the debrief via the adapters) is unchanged in shape.

## Downstream adapters

- **Recommendations:** `fetch_interview_score` reads the latest READY live
  session's 0.0–1.0 `overall_score` (null unscored rows skipped), still at
  the documented 10% weight. Sessions scored under the retired flow no
  longer count.
- **Learning paths:** the trigger stays at
  `POST /api/interview/generate-learning-path/{id}`; ownership uses
  `get_owned_live_session`, ready is the completed-equivalent, and generation
  consumes a digest of the whole debrief (all rubric scores/summaries, key
  moments, study plan, attempted problem) plus a deterministic Python
  rubric→level `skill_gaps` map (`backend/app/live_interview/adapters.py`).
  `adapters.RUBRIC_LABELS` covers all three rubrics, including the STAR labels `STAR Story Structure`, `Ownership & Impact`, and `Reflection & Growth`, and a session with a role
  passes that `role_title` into the generator as the path's `target_role`,
  so the plan closes the gaps the debrief found *for the role interviewed
  for* rather than the resume's older target. Charge and idempotency
  semantics are unchanged.
- **AI Guru:** `GET /api/interview/ai-guru` (and `/api/live-interview/ai-guru`)
  serve the stored profile and regenerate it **on demand** when missing or
  when `generated_from_session_id` predates the newest READY + scored session.
  Debrief finalization does not call AI Guru synchronously, keeping
  `GET /debrief` fast and within its polling timeout. Stale regeneration is
  serialized per applicant with `ai_guru_locks` in
  `backend/app/live_interview/common.py`; the read transaction is committed
  before waiting on the lock or calling the LLM, and the applicant profile is
  re-checked inside the lock (refreshing scored sessions only if the stored
  provenance changed while waiting) so concurrent requests never trigger
  duplicate LLM calls and stale regeneration scans `live_sessions` once.
  Failure is best-effort and falls back to any existing stored profile. `sessions_count`, `last_updated` and
  `generated_from_session_id` are **server-derived** — the provider used to be
  asked for the first two, copied the previous date and incremented the seeded
  counter, which is how a profile stayed "last analyzed June" across graded
  interviews. The prompt now forbids emitting provenance, and the writer
  overwrites it from the live rows. Each session's evidence also carries its
  `mode` and `role`, so a discussion round is not read as failed coding. `POST /api/live-interview/ai-guru/refresh` (and the `/api/interview` alias) regenerates on demand with 30s/6-per-hour limits and returns `generation_failed` + `sessions_count` on failure; `POST /ai-guru/coach` answers grounded follow-up questions. The Notepad `copilot_log` stores prompt/response pairs and is returned on `/active` and in the debrief payload so multi-turn copilot history survives reloads.

## Configuration

Tunables live in `backend/app/config.py` (code constants) and the Settings
class (env). `LIVE_INTERVIEW_CONFIG`: duration 2700s, turn/copilot pacing
2s, max 200 turns/session, max 50 copilot calls/session and 50 copilot-log
entries, debrief 4000 tokens / 120s, SSE 120s with 15s heartbeat, per-session
event cap 500 (20 batched requests/min per user), code-execute cap 60 with 2s
pacing (15 requests/min per user), debrief-retry cap 3 (5 requests/min per
user), and AI Guru refresh/coach pacing and hourly caps. Runner failures are
logged server-side and returned as a sanitized **502**. Start caps reuse
`INTERVIEW_LIMITS` (`SESSION_START_*`) counted over live sessions.
`CREDIT_CONFIG["LIVE_INTERVIEW_COST"] = 10` (flat, activity `full_interview`,
so the weekly cap applies). Env: `RUNNER_URL` (empty = execution disabled),
`RUNNER_TOKEN`, `RUNNER_TIMEOUT_SECONDS=30`, `LLM_MAX_CALLS_PER_DAY` (demo
deploy sets 800; one live session uses ~30-35 calls), and the two AI Guru
refresh/coach limiter pairs live in the same in-process limiter. See
[configuration.md](../operations/configuration.md).

## Contracts & invariants

- Every live route requires a student token and re-checks ownership:
  unknown id 404 before ownership 403. `problems`/`active`/`history`/`ai-guru`
  take no id and read the caller's own applicant.
- The phase machine is deterministic code; prompts never decide pacing,
  probe depth, or hint level.
- Copilot is coach mode: it must never emit the full solution or core
  algorithm. No scores or praise mid-interview; evaluation is deferred to
  the debrief.
- Nothing runs after the response: debrief grading happens inside
  `GET /debrief` polls, never in a background task.
- Session ids are dashed UUIDs; `applicant_id` on the row is the integer FK.
  The Notepad is one JSON column mutated only through `edit_notepad`
  (reassign, never in-place).
- In-process locks (start/turn/eval/ai_guru/notepad) assume the demo's single
  instance; the production port swaps them for Postgres row locks.

## Known gaps

- Code execution is disabled until a runner is deployed (`RUNNER_URL`
  unset → 503, Run button hidden, execution grounding skipped in grading).
- Kokoro TTS is deferred; Phase 1 voice is browser-native only
  (`speechSynthesis` + `SpeechRecognition`, Chrome/Edge STT).
- The bank is thirteen coding problems, four discussion scenarios, and six
  behavioral (STAR) scenarios. Coding spans all three difficulty bands (2 easy
  at 30 min, 8 medium and 3 hard at 45 min; the phase machine scales to each
  item's `duration_sec`); discussion and behavioral scenarios are
  statement-only prompts (discussion also ships per-slug reference markdown guides).
  Content lives as real files under `bank/<slug>/`, with `problems.py` as the
  slim ordered registry, so adding one is a directory plus a registry row, no
  schema change. Coding harnesses were verified against the curated reference
  solutions; `test_reference_solutions.py` runs the python/node/g++ harnesses
  where the toolchain is installed (the C++ harness uses POSIX `unsetenv` and
  skips on Windows). Behavioral items intentionally ship no reference.
- The role snapshot is whatever the student chose at create time. A job that
  expires mid-session keeps its name on the session (by design), and a deleted
  job leaves `job_id` pointing nowhere meaningful but the JSON snapshot intact.
- Discussion mode has no code execution and no assistant, so its rubric cannot
  speak to either; the copilot and execute routes answer 400 rather than
  pretending.
- Live sessions are demo-profile ephemeral like everything else (SQLite in
  `/tmp` on the single Cloud Run instance).

## Where to change it

| Task | File |
|---|---|
| Change phases, directives, probe/hint rules | `backend/app/live_interview/machine.py` |
| Change Notepad shape or mutation doorway | `backend/app/live_interview/state.py` |
| Change interviewer/copilot/debrief wording | `backend/app/live_interview/prompts.py` |
| Change debrief grounding or score mapping | `backend/app/live_interview/evaluation.py`, `backend/app/live_interview/debrief.py` |
| Add or edit a problem/scenario, its tags or the ranking | one `bank/<slug>/` directory (statement + starters/harnesses/references for coding, statement + the reference markdown guide for discussion, statement only for behavioral) plus its registry row (mode, families, skills), `CASE_IDS` for coding, and the catalog/aliases when the role vocabulary grows - all in `backend/app/live_interview/problems.py` |
| Change pacing or caps | `backend/app/config.py` (`LIVE_INTERVIEW_CONFIG`, `INTERVIEW_LIMITS`) |
| Change a route or its auth | `backend/app/live_interview/sessions.py`, `backend/app/live_interview/turns.py` |
| Change the workspace client / debrief reference tab | `frontend/src/features/interview/hooks/useLiveInterview.js`, `frontend/src/features/interview/components/Interview.jsx` (coding editor vs `frontend/src/features/interview/components/ScratchpadPane.jsx`), `frontend/src/features/interview/components/Debrief.jsx`, `frontend/src/features/interview/utils/debriefExport.js` |
| Change TTS/STT behaviour | `frontend/src/features/interview/audio/ttsAdapter.js`, `frontend/src/features/interview/hooks/useBrowserSpeech.js` |
