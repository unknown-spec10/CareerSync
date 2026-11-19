# Learning paths

> Scope: the interview-skill-gap → roadmap pipeline — trigger, generation, YouTube discovery,
> credit gating and the `/api/learning-paths` CRUD surface in the demo profile.
> Source of truth: `backend/app/learning/generator.py`, `backend/app/learning/router.py`.

## Responsibilities

- Turn a completed mock-interview session into a persisted roadmap row in `learning_paths`:
  priority skills, weekly stages, video links, practice problems and projects.
- Discover tutorial videos from the YouTube Data API, filter them by quality heuristics, and
  cache searches so one quota unit is not spent twice.
- Price the action at 10 credits, enforce a session-scoped idempotency key and a rolling
  24-hour per-applicant cap.
- Serve the student CRUD surface: read one path, list a student's paths, complete, soft-delete
  and restore.
- Degrade instead of failing: no YouTube key, quota exhaustion and LLM failure each fall back
  to a template payload.

## File map

| Path | Role |
|---|---|
| `backend/app/learning/generator.py` | Orchestration: eligibility, idempotency, daily cap, YouTube, LeetCode, LLM structuring, persistence, credit spend |
| `backend/app/learning/router.py` | `/api/learning-paths` CRUD plus `POST /api/interview/generate-learning-path/{session_id}` |
| `backend/app/interview/streaming.py` | `GET /api/interview/skill-gap-analysis/{session_id}` SSE that caches the analysis in `interview_sessions.study_plan` |
| `backend/app/interview/service.py` | `get_weak_skills()` and `get_missing_concepts_summary()` — the generator's inputs |
| `backend/app/interview/prompts.py` | `SKILL_GAP_ANALYSIS_PROMPT`, `LEARNING_PATH_QUERY_GENERATION_PROMPT` |
| `backend/app/core/credit_service.py` | `check_eligibility()`, `spend_credits()`, `refund_credits()`. The service **flushes**; the caller owns the transaction boundary (see `commit_credits`), so a spend composes with the writes around it |
| `backend/app/core/llm_router.py` | Capability routing (`chat`), one attempt per call, daily call budget |
| `backend/app/db/interview.py` | `LearningPath` model (`learning_paths` table) |
| `backend/app/db/core.py` | `SystemConfiguration` — runtime overrides (`learning_path_generation_cost`, `learning_path_daily_limit`) |
| `backend/app/schemas.py` | `LearningPathResponse`, the response model for the CRUD reads |
| `frontend/src/features/interview/components/SkillGapModal.jsx` | The generate button: POST trigger, then GET the path |
| `frontend/src/features/learning/pages/LearningPathPage.jsx` | Renders one path as a journey (`/dashboard/learning-path/:pathId`) |
| `frontend/src/features/learning/pages/MyLearningPathsPage.jsx` | Lists paths, complete/delete/restore, 30-day trash countdown |

## How it works

1. The interview ends in `status == "completed"`; `GET /api/interview/skill-gap-analysis/{session_id}`
   streams a skill-gap JSON to the browser and, when the stream finishes, stores the raw text in
   `interview_sessions.study_plan` (a cache for that endpoint only).
2. The student clicks Generate in the skill-gap modal, which sends
   `POST /api/interview/generate-learning-path/{session_id}`. The route requires the `student`
   role and first re-queries the session by `(id, applicant_id)`, so another student's session
   returns 404.
3. `generate_learning_path(session_id, db)` loads the session and rejects anything not
   `completed` with `ValueError` (mapped to HTTP 400), then loads the applicant.
4. Eligibility runs before any expensive work: `CreditService.check_eligibility(applicant.id,
   "learning_path_generation")`. The cost is the `learning_path_generation_cost` system-config
   value when present, else `CREDIT_CONFIG["LEARNING_PATH_GENERATION_COST"]` (10). The generic
   checks also apply — balance must cover the cost and `MAX_DAILY_CREDITS_USAGE` (20) must not
   be exceeded.
5. Idempotency: every generated path stores the originating session id inside
   `skill_gaps["session_id"]`. The generator scans the applicant's interview-generated paths and,
   on a match, returns the existing row with `already_exists: True` and no charge.
6. Daily cap: it counts paths created in the last 24 hours (soft-deleted ones included) and
   rejects at `learning_path_daily_limit` from `SystemConfiguration`, default 2.
7. Inputs: `get_weak_skills()` returns skill tags whose mean answer score is below
   `INTERVIEW_CONFIG_V2["WEAK_SKILL_THRESHOLD"]` (0.60), defaulting to
   `["Software Engineering Core"]` when nothing is weak; `get_missing_concepts_summary()` joins
   the `missing_concepts` of evaluated answers. Target role and experience level come from
   `parsed_record.normalized` (`target_role` / `objective.target_role`, `total_experience`:
   <2 junior, <5 mid-level, else senior).
8. Video discovery only runs when `settings.YOUTUBE_DATA_API_KEY` is set:
   1. One `llm_router` `chat` call (temperature 0.2, 800 tokens) writes one search query per weak
      skill; on any exception the template `"{skill} full tutorial for beginners 2024"` is used.
   2. Each query is served from cache when fresh — an in-process dict, then a
      `SystemConfiguration` row keyed `yt_cache:<sha256(query)[:32]>` with a 7-day TTL.
   3. On a miss it calls the YouTube `search` endpoint (`type=video`, `videoDuration=medium`,
      `order=viewCount`, `maxResults=5`, 10 s timeout) and caches the result.
   4. All video ids go through one batched `videos` call for `statistics,contentDetails`, and the
      ISO-8601 duration is parsed to seconds.
   5. `filter_and_rank_videos` drops anything under 50,000 views or outside 600–3600 seconds,
      then scores `log10(views) + 0.5` (published <730 days ago) `+ 1.5` (channel in
      `TRUSTED_CHANNELS`) and sorts descending.
9. Without the key, step 8 is skipped entirely: no videos are attached, generation still runs,
   and the payload is labelled `source: "llm_generated"`.
10. Practice problems are fetched live from `https://leetcode.com/api/problems/algorithms/`
    (10 s timeout), filtered by difficulty band (junior easy, mid easy+medium, senior
    medium+hard, paid-only excluded) and keyword-matched per weak skill, padded from the static
    `get_fallback_leetcode_problems` list when fewer than three survive and capped at five.
11. One `llm_router` `chat` call structures the roadmap (temperature 0.3, 1500 tokens) with the
    filtered videos as context, instructing the model to reuse only the provided video ids. The
    response must be a JSON object; otherwise the template payload is built — one stage per weak
    skill (`week`, `skill_focus`, `action`, `why_recommended`, `what_it_achieves`, optional
    `video`) plus one practice item and one project for `weak_skills[0]`.
12. The LeetCode result overwrites whatever `practice_problems` the LLM returned; the payload is
    labelled `source: "youtube"` when any video survived, else `"llm_generated"`, and the session
    id is written into `skill_gaps`.
13. Persistence builds `LearningPath(generated_from="interview", source_session_id=str(session_id),
    skill_gaps, recommended_courses=<videos from roadmap stages>, recommended_projects,
    practice_problems, topics_outline=<the roadmap stages>, priority_skills, status="active",
    progress_percentage=0.0)`, commits and refreshes.
14. Only then does it call `spend_credits(activity_type="learning_path_generation",
    reference_id=new_lp.id, reference_type=None, cost=<resolved cost>)`. A spend failure is
    logged as a warning and the path is still returned.
15. The route returns only `{path_id, already_exists}`; the client then calls
    `GET /api/learning-paths/{path_id}` for the full document.

**What the frontend expects.** `SkillGapModal` needs `path_id` in the POST response, shows the
message "Path generated! Charged 10 credits" and immediately GETs the path. `LearningPathPage`
reads `recommended_courses` (renders `thumbnail_url`, a YouTube embed when `video_id` is present,
`duration_minutes`), `recommended_projects` (`url`), `practice_problems`
(`platform`/`difficulty`/`url`), `skill_gaps` as a skill → level map and `status`, and caps the
journey at six cards. `MyLearningPathsPage` reads the applicant-scoped list, splits on
`skill_gaps.is_deleted`, shows `status`, `progress_percentage`, `created_at` and
`priority_skills`, and computes the remaining trash days from `skill_gaps.deleted_at`
client-side.

**CRUD surface.** `GET /api/learning-paths/{path_id}` returns `LearningPathResponse` after
matching `applicant_id`. `GET /api/learning-paths/applicant/{applicant_id}` returns 403 for a
different applicant, hard-deletes soft-deleted rows older than 30 days, and returns the rest
newest first. `POST /{path_id}/complete` sets `status="completed"` and `progress_percentage=100`.
`POST /{path_id}/delete` is soft: it adds `is_deleted` and `deleted_at` inside the `skill_gaps`
JSON and calls `flag_modified` so SQLAlchemy persists the mutation. `POST /{path_id}/restore`
removes those two keys the same way. Every route requires the `student` role.

## Configuration

| Name | Default | Read by |
|---|---|---|
| `YOUTUBE_DATA_API_KEY` | `""` (`.env.example`) | `get_youtube_keys()` in `backend/app/learning/generator.py`; empty disables discovery |
| `CREDIT_CONFIG["LEARNING_PATH_GENERATION_COST"]` | `10` | `backend/app/learning/generator.py`, `backend/app/core/credit_service.py` |
| `INTERVIEW_CONFIG_V2["YOUTUBE_CACHE_TTL_DAYS"]` | `7` | `backend/app/learning/generator.py` (cache TTL) |
| `INTERVIEW_CONFIG_V2["WEAK_SKILL_THRESHOLD"]` | `0.60` | `backend/app/interview/service.py` (`get_weak_skills`) |
| `CREDIT_CONFIG["MAX_DAILY_CREDITS_USAGE"]` | `20` | `backend/app/core/credit_service.py` (caps two 10-credit paths per day) |
| `CREDIT_CONFIG["DEFAULT_WEEKLY_CREDITS"]` | `60` | `backend/app/core/credit_service.py` |
| `SystemConfiguration["learning_path_generation_cost"]` | unset | overrides the 10-credit price |
| `SystemConfiguration["learning_path_daily_limit"]` | unset (code default `2`) | rolling 24-hour per-applicant cap |
| `OPENCODE_API_KEY` + `MODEL_CHAT_PRIMARY_PROVIDER` / `MODEL_CHAT_PRIMARY_NAME` | `""`, `opencode`, `deepseek-v4.1-flash` | `backend/app/core/llm_router.py`; empty key makes both LLM steps throw, so both template fallbacks run |
| `LLM_MAX_CALLS_PER_DAY` | `0` (unlimited) | `backend/app/core/llm_router.py` budget |

Fixed in code: YouTube and LeetCode HTTP timeouts of 10 s, `maxResults=5` per query, the
50,000-view / 600–3600 s quality gate, the `TRUSTED_CHANNELS` set and the static LeetCode
fallback list.

## Contracts & invariants

- Structure: one path per `(applicant, session)` forever, keyed by `skill_gaps["session_id"]`;
  the key survives soft delete and restore, so a session never regenerates.
- Cost model: eligibility is checked up front, but credits are spent last, only after the row is
  committed. A generation failure therefore costs nothing; a spend failure costs nothing either
  and is logged only.
- `skill_gaps` is `nullable=False` and doubles as bookkeeping: it holds the skill → level map
  plus `session_id`, `is_deleted` and `deleted_at`. Anything that treats it as a pure skill map
  will surface those keys.
- `generated_from` is always `"interview"` from this flow; `status` is always `"active"` at
  creation, and only the complete route moves it to `"completed"`.
- `source` in the generated payload is `"youtube"` when at least one video passed the filter and
  `"llm_generated"` otherwise (including the no-key and quota paths).
- The route maps the generator's failures to the `AGENTS.md` vocabulary: insufficient credits or
  usage caps → **402**, unknown session/applicant → **404**, a session that has not completed →
  **409**, any other exception → 500 with a generic detail.
- Generation is synchronous inside the request: two LLM calls, one search per weak skill, one
  batched stats call and one LeetCode fetch, with no job queue.

## Known gaps

- There is no refund path. Because the spend happens after persistence, a failure before it
  costs nothing, but a failed `spend_credits` leaves the path delivered for free with only a
  warning in the log.
- ~~Insufficient credits surface as HTTP 400~~ — fixed: eligibility now answers 402, matching the
  recommendations bypass.
- `LearningPathPage`'s `topics_outline` branch looks for `topic`/`subtopics`, but the generator
  stores `roadmap_stages` (`week`, `skill_focus`, `action`, ...), so that branch renders nothing
  and the journey is built from courses, projects and practice items only.
- `filter_and_rank_videos` has no per-skill threshold retry: a skill whose five search results
  are all filtered out simply contributes no video, with no second attempt at a lower bar.
- Quota-exhausted searches return `[]` and are never cached, so every later request retries the
  same queries until the daily quota resets.
- Eligibility precedes the idempotency check, so a student who cannot currently afford 10 credits
  gets a 400 instead of the `already_exists` path they already paid for; they must use
  `GET /api/learning-paths/applicant/{applicant_id}` to see it.
- Soft delete stores its bookkeeping inside `skill_gaps`, so API responses for deleted paths
  include `is_deleted`/`deleted_at` among the skill entries the UI iterates.

## Where to change it

| Task | File |
|---|---|
| Change the generation sequence, inputs or persistence | `backend/app/learning/generator.py` |
| Change the price, daily cap or credits flow | `backend/app/learning/generator.py` and `backend/app/core/credit_service.py` |
| Change the query/structuring prompts | `backend/app/interview/prompts.py` |
| Change video quality thresholds or trusted channels | `backend/app/learning/generator.py` |
| Change the SSE skill-gap analysis | `backend/app/interview/streaming.py` |
| Change routes, guards or soft-delete semantics | `backend/app/learning/router.py` |
| Change the CRUD response shape | `backend/app/schemas.py` |
| Change what the pages render | `frontend/src/features/learning/pages/LearningPathPage.jsx` and `frontend/src/features/learning/pages/MyLearningPathsPage.jsx` |
