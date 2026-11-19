# Interview practice

> Scope: the mock-interview feature under `/api/interview` — session lifecycle, question
> generation, background evaluation, the three SSE streams, and abandonment.
> Source of truth: `backend/app/interview/sessions.py`, `backend/app/interview/evaluator.py`,
> `backend/app/core/llm_router.py`.

The route table lives in [reference/api.md](../reference/api.md); this page explains the sequence.

## Responsibilities

- Run one state machine per session: `active` → `completed` or `abandoned`.
- Generate a question set plus reserve pool in one chat-provider call, degrading to a hard-coded bank
  when that call fails.
- Accept answers without making the candidate wait: grading runs as a FastAPI `BackgroundTask`.
- Stream hints, per-question feedback, and skill-gap analysis as Server-Sent Events.
- Enforce pace, daily caps, and credit cost, then aggregate results and refresh the candidate profile.

## File map

| Path | Role |
|---|---|
| `backend/app/interview/router.py` | Includes both sub-routers; re-exports helpers for `backend/app/main.py` |
| `backend/app/interview/sessions.py` | Lifecycle routes: start, answer, state, results, abandon, history, finish |
| `backend/app/interview/streaming.py` | SSE routes (hint, feedback, skill-gap), `transcribe`, question listing |
| `backend/app/interview/service.py` | `create_session`, `get_next_question`, `build_full_results`, `sse_response` |
| `backend/app/interview/generator.py` | Subtopics, coordinate planning, the generation call, fallback trigger |
| `backend/app/interview/subtopic_taxonomy_builder.py` | Subtopics from JSON, DB config, or discovery |
| `backend/app/interview/evaluator.py` | `run_evaluation`, eval semaphore/backoff, `stream_hint`, `stream_feedback` |
| `backend/app/interview/fallback_questions.py` | Offline bank used on failure or a short response |
| `backend/app/interview/limiter.py` | DB-counted start/answer pace and daily caps (429) |
| `backend/app/interview/common.py` | `MAX_EVAL_RETRIES`, HMAC token helpers, `get_db`, SSE heartbeat wrapper |
| `backend/app/interview/prompts.py` | Persona, generation, evaluation, hint, skill-gap, intelligence prompts |
| `backend/app/interview/candidate_intelligence.py` | Cumulative profile in `applicants.candidate_profile` |
| `backend/app/core/llm_router.py` | Provider call, circuit breaker, daily call budget, STT |
| `backend/app/db/interview.py` | ORM models for sessions, questions, answers |

## How it works

1. **Start** — `POST /api/interview/start` in `backend/app/interview/sessions.py`, gated by
   `require_role("student")` and resolving the `Applicant` from the JWT subject (inactive account 403,
   no profile 404). Three guards follow: `check_session_start_limits` raises 429 within 300 s of the
   previous session or at 3 sessions per 24 h; 3 or more `abandoned` sessions in 24 h raise 403;
   `CreditService.check_eligibility` raises 402.
2. **Credits** — the charge is `custom_cost=data.num_questions` with `activity_type="full_interview"`:
   the number of questions requested (`5`–`15`, default `10`), not a flat fee. The weekly cap
   (`MAX_FULL_INTERVIEWS_PER_WEEK = 4`) and the 20-credit daily cap are evaluated there too.
3. **Resume gate** — without an `LLMParsedRecord` row the request is a 400: there is nothing to
   personalise questions from. `build_session_context` then reduces `normalized` to skills, years,
   target role, education, projects, and work experience.
4. **History signals** — earlier sessions contribute `past_weak_skills` via
   `get_weak_skills_for_sessions()` in `backend/app/interview/service.py`, the single
   implementation bound to `INTERVIEW_CONFIG_V2["WEAK_SKILL_THRESHOLD"]` (max 5), plus
   `past_missing_concepts` (max 10) and the last 20 question texts to avoid duplicates. The
   start, streaming and results paths used to each carry their own loop with a hardcoded `0.60`.
5. **Planning** — `generate_questions` asks for `num_questions + 3` targets. Weak skills take up to
   40% of the set, `topic_focus` up to 50%, the rest round-robin over resume skills. Each coordinate
   carries `skill_tag`, `sub_topic`, `depth_level`, `context_type`, and past questions to avoid.
6. **Call and degrade** — one `llm_router.generate_chat_completion(..., capability="chat",
   temperature=0.4, max_tokens=4096, response_format={"type": "json_object"})` with the persona as
   system message. `llm_router` makes exactly one adapter attempt (opencode; model from
   `MODEL_CHAT_PRIMARY_NAME`, default `deepseek-v4.1-flash`) and raises on failure. A short response
   is padded from `get_fallback_questions`; any exception returns the fallback bank for that role.
7. **Fallback coverage** — `backend/app/interview/fallback_questions.py` holds Software Engineer,
   Frontend Developer, Backend Developer, Data Scientist, and General behavioural pools per
   easy/medium/hard level, resolved through role aliases; reserves are one level higher, and pools
   cycle when a requested count exceeds the pool size.
8. **Persist and charge** — `create_session` writes one `interview_sessions` row and one
   `interview_questions` row per question (`order_index`, `is_reserve`, `skill_tag`,
   `difficulty_level`, `expected_keywords`, `question_type`). `CreditService.charge_for_success()` runs after that write; if the charge
   fails, the session is marked `abandoned` and the request answers **402** — an uncharged session is free work, so it is not delivered. The response is
   `{session_id, first_question, abandon_token}`.
9. **Answer** — `POST /api/interview/answer`. `check_answer_submit_limits` raises 429 when the last
   answer is under 10 s old or the applicant already has 30 answers in 24 h; the handler then checks
   ownership (403), `status == "active"` (400), and question/session membership (404).
10. **Resubmission** — an existing `interview_answers` row for that question has its text replaced,
    grading columns reset to `pending_evaluation`, evaluation re-queued, and the response keeps
    `next_question = null` so the client stays put.
11. **Queue** — a new answer is inserted as `pending_evaluation` and `run_evaluation` is scheduled via
    `BackgroundTasks` with a fresh `SessionLocal()`; the request never blocks on grading.
12. **Advance** — `get_next_question` returns the next unanswered non-reserve question, except that
    every 3 answered questions with a running average `>= 0.80` swaps in an unused reserve instead.
    `None` means `status: "interview_complete"`.
13. **Grade** — `run_evaluation` takes a global semaphore (`MAX_CONCURRENT_EVALS = 8`, non-blocking);
    at the cap the answer stays `pending_evaluation` for the poll recovery below instead of piling up
    workers. Rate-limit/timeout-shaped exceptions sleep `min(8 s, 1 s * 2^n) + jitter` and retry inside
    the shared `MAX_EVAL_RETRIES = 3` budget; any other exception marks the answer `evaluation_failed`.
14. **Persist a grade** — `score` (clamped 0–1), `feedback`, `strength`, `missing_concepts`,
    `status="evaluated"`, `evaluated_at`. `hint_for_next` is stored only below
    `ADAPTIVE_LOW_THRESHOLD / 100` (0.40) because that column is the hint cache.
15. **Finalise** — when no answer is still `pending_evaluation`, the grader writes `overall_score`,
    `status="completed"`, `completed_at`, then calls `generate_longitudinal_profile` (one chat call,
    skipped when chat credentials are absent).
16. **Hint stream** — `GET /api/interview/hint/{answer_id}`. 404 for an unknown answer, 403 when the
    session is not the caller's. The Tough FAANG persona emits one `error` frame plus `[DONE]` by
    design. A cached `hint_for_next` is replayed in 120-character chunks; otherwise `stream_hint`
    streams a nudge (`temperature=0.6`, `max_tokens=150`).
17. **Feedback stream** — `GET /api/interview/feedback/{question_id}` replays `answer.feedback`
    (the usual case, since the grader always writes it), else streams a narrative (`max_tokens=400`).
18. **Skill-gap stream** — `GET /api/interview/skill-gap-analysis/{session_id}` replays
    `session.study_plan` when it starts with `{`, else computes the breakdown, missing concepts,
    target role and experience band, streams JSON (`max_tokens=1500`), and saves the text back.
19. **SSE framing** — `wrap_sse_with_heartbeat` emits `data: {"token": "..."}`, `data: {"error": ...}`,
    `data: [DONE]`, a `: ping` comment after 15 s idle, and a hard cut at 120 s.
20. **Results** — `GET /api/interview/results/{session_id}`. Answers still `pending_evaluation` or
    `evaluation_failed` with fewer than 3 `evaluation_attempts` are re-queued while the counter is
    incremented, and the response stays `{"status": "processing", "completed", "total"}`. Once every
    answer is graded or out of budget, `build_full_results` returns `overall_score`, `skill_breakdown`
    (weakest first), `questions_review` (failures included), `weak_skills`, `study_plan`, and any
    linked `learning_path_id`. This route **is** the completion point: it calls
    `finalize_session`. Read-only views (skill-gap analysis) use `compute_results` instead — see the
    invariant below.
21. **Finish and quit** — `POST /api/interview/finish/{session_id}` turns `active` into `completed`
    with `completed_at` and grades nothing by itself; `POST /api/interview/abandon/{session_id}` (204)
    uses normal Bearer auth, so it is the explicit Quit button path and only acts on the caller's own
    session.
22. **Beacon** — `POST /api/interview/abandon-beacon/{session_id}?abandon_token=...` exists because
    `navigator.sendBeacon` cannot send headers. The token is
    `HMAC-SHA256(SECRET_KEY, "abandon:{session_id}:{applicant_id}")`, minted at start and at session
    recovery, single-purpose, compared with `hmac.compare_digest`; missing token 401, wrong token 403,
    and mint/verify fail closed (500) without `SECRET_KEY`. The handler re-checks that the owning
    account is still active, since Bearer auth is bypassed.
23. **What abandonment means** — `mark_session_abandoned` flips `active` → `abandoned` only; answers
    and scores already written survive, which is why the client says submitted answers were kept.

| Table | Written by this package |
|---|---|
| `interview_sessions` | config, persona, `voice_mode`, `status`, `overall_score`, `study_plan` |
| `interview_questions` | every question, reserves included (`is_reserve`, `order_index`) |
| `interview_answers` | text, score, feedback, strength, missing concepts, hint cache, status, attempts |
| `credit_accounts`, `credit_transactions`, `credit_usage_stats` | balance, spend row, counters |
| `applicants.candidate_profile` | cumulative intelligence JSON |
| `learning_paths` | written by `backend/app/learning/router.py`, read for `learning_path_id` |
| `system_configurations` | `dynamic_subtopic_taxonomy` from the taxonomy builder |
| `rate_limit_state` | shared pacing and breaker state (`backend/app/core/rate_limiter.py`) |

This checkout is the demo profile: SQLite is copied to `/tmp`, so sessions vanish on recycle.

## Configuration

Code constants, not environment variables — edit `backend/app/config.py`:

| Setting | Default | Effect |
|---|---|---|
| `INTERVIEW_CONFIG_V2["RESERVE_POOL_SIZE"]` | `3` | Extra questions for the adaptive pool |
| `INTERVIEW_CONFIG_V2["ADAPTIVE_HIGH_THRESHOLD"]` / `ADAPTIVE_LOW_THRESHOLD` | `80` / `40` | Reserve trigger / hint threshold (%) |
| `INTERVIEW_CONFIG_V2["WEAK_SKILL_THRESHOLD"]` | `0.60` | Skill average that counts as weak |
| `INTERVIEW_CONFIG_V2["MAX_CONCURRENT_EVALS"]` | `8` | Grader semaphore |
| `INTERVIEW_CONFIG_V2["EVAL_BACKOFF_BASE_SECONDS"]` / `EVAL_BACKOFF_MAX_SECONDS` | `1.0` / `8.0` | Retry sleep bounds |
| `INTERVIEW_CONFIG_V2["SSE_STREAM_TIMEOUT_SECONDS"]` / `SSE_HEARTBEAT_INTERVAL_SECONDS` | `120` / `15` | Stream lifetime / ping |
| `INTERVIEW_LIMITS["SESSION_START_WINDOW_SECONDS"]` / `SESSION_START_MAX_DAILY` | `300` / `3` | Start pace and daily cap |
| `INTERVIEW_LIMITS["ANSWER_SUBMIT_WINDOW_SECONDS"]` / `ANSWER_SUBMIT_MAX_DAILY` | `10` / `30` | Answer pace and daily cap |
| `CREDIT_CONFIG["FULL_MOCK_INTERVIEW_COST"]` | `10` | Documented default; start charges `num_questions` |
| `CREDIT_CONFIG["MAX_FULL_INTERVIEWS_PER_WEEK"]` / `MAX_DAILY_CREDITS_USAGE` | `4` / `20` | Weekly cap / daily credit ceiling |

| Variable | Default | Effect |
|---|---|---|
| `SECRET_KEY` | `""` | Abandon-token HMAC key; unset means tokens cannot be minted |
| `OPENCODE_API_KEY` | `""` | Without it chat calls raise, so generation always falls back |
| `MODEL_CHAT_PRIMARY_PROVIDER` / `MODEL_CHAT_PRIMARY_NAME` | `opencode` / `deepseek-v4.1-flash` | Capability slot for every chat call here |
| `OPENCODE_DISABLE_REASONING` | `False` | Sends `reasoning_effort: "none"` so reasoning cannot eat `max_tokens` |
| `LLM_MAX_CALLS_PER_DAY` | `0` | Hard daily LLM ceiling (`0` = unlimited) |
| `RATE_LIMIT_DB_BACKED` | `True` | Shares pacing and breaker state through `rate_limit_state` |
| `GROQ_API_KEY` / `MODEL_STT_NAME` | unset / `""` | Voice transcription; a missing key is 503, never a mock transcript |

## Contracts & invariants

- Every lifecycle route except the beacon requires a student token and re-checks ownership:
  cross-user access is 403, unknown ids are 404.
- Request shape is enforced in `backend/app/interview/schemas.py`: `num_questions` in `5..15`, answer
  text `1..5000` characters, persona one of the four `PERSONA_PROMPTS` keys.
- Question numbering and totals count non-reserve questions only; reserves are bookkeeping.
- `llm_router` never retries internally and has no mock mode: one attempt, raise on failure. Recovery
  is the caller's job (fallback bank, `evaluation_failed`, SSE error frame).
- Grading is asynchronous (`POST /answer` returns before scoring) and one answer row exists per
  (session, question); re-answering mutates it instead of adding a second.
- The abandon token authorises exactly one session; treat it as a bearer secret.

## Known gaps

- Live/WebSocket interviews are not implemented.
- Micro-practice sessions and coding-question / project-idea flows are not implemented. They are
  no longer priced in `CREDIT_CONFIG`, and no route in `backend/app/` passes their activity
  types to `CreditService`.
- `GET /api/interview/results/{session_id}` still has no status guard: `build_full_results` sets
  `status="completed"` plus `completed_at` on every call, so polling an abandoned session relabels
  it completed. Only this route transitions — `GET /api/interview/skill-gap-analysis/{session_id}`
  used to share `build_full_results` and silently ended the interview it was analysing; it now uses
  the read-only `compute_results`.
- `interview_schedules` / `interview_feedbacks` exist in `backend/app/db/interview.py` with no
  route in this checkout writing them. (The duplicated `run_generator_in_thread` — one copy in
  `common.py`, one in `evaluator.py` — has been removed; only the `evaluator.py` definition
  survives, and it is the one the streaming endpoints use.)

## Where to change it

| Task | File |
|---|---|
| Change reserve count, thresholds, stream budgets, pace/daily caps | `backend/app/config.py` |
| Change cap error text | `backend/app/interview/limiter.py` |
| Change what the model is asked for | `backend/app/interview/prompts.py` |
| Change skill allocation, cooldowns, or depth/context selection | `backend/app/interview/generator.py` |
| Add or edit fallback questions | `backend/app/interview/fallback_questions.py` |
| Change what a grade stores or how a session finalises | `backend/app/interview/evaluator.py` |
| Change sequencing or the results payload | `backend/app/interview/service.py` |
| Add or change a route or its auth | `backend/app/interview/sessions.py`, `backend/app/interview/streaming.py` |
| Change request/response fields | `backend/app/interview/schemas.py` |
| Change the client's session flow, SSE parsing, or beacon | `frontend/src/features/interview/hooks/useInterviewSession.js` |
