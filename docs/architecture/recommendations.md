# Recommendations

> Scope: how one applicant's job recommendations are retrieved, scored, reranked, explained and
> persisted in the demo profile, plus the 24-hour refresh cooldown and its 5-credit bypass.
> Source of truth: `backend/app/recommendation/service.py`, `backend/app/recommendation/presentation.py`, `backend/app/routers/recommendations.py`.

## Responsibilities

- Generate a ranked job list for one parsed applicant, over jobs that are publicly visible
  (`status == 'approved'` and `expires_at` null or in the future, via `active_job_criteria` in
  `backend/app/db/helpers.py`).
- Keep the expensive work bounded: retrieval narrows all active jobs to at most 100 candidates
  before any embedding, feedback lookup or LLM call happens.
- Serve three purposes from one pipeline (`jobs`, `skill_gaps`, `digest`) and one presentation
  split (`recommended` + paged `more_matches`); only the `jobs` run persists.
- Persist every result row to `job_recommendations` with its score breakdown, explanation and
  `engine_version = "v2"`.
- Enforce the refresh cooldown, charge for a bypass, refund a failed bypass, and leave a
  recoverable reservation when a worker dies mid-run.
- Produce explanation text for every entry: one LLM attempt for the top 5, a deterministic
  offline sentence everywhere else.

## File map

| Path | Role |
|---|---|
| `backend/app/recommendation/retrieval.py` | Stage 1: lenient hard filters + TF-IDF, returns up to 100 `(job, score)` pairs |
| `backend/app/recommendation/ranking.py` | Stage 2: `RankingContext`, `score_pair`, `rank_candidates`, job/applicant loaders |
| `backend/app/recommendation/aggregator.py` | Pure combination function: base weights, multipliers, score breakdown |
| `backend/app/recommendation/reranking.py` | Stage 3: `PURPOSE_WEIGHTS`, gap signal, diversity cap, explanations, persistence |
| `backend/app/recommendation/scoring.py` | Leaf score-scale policy: `display_score()` and its anchors |
| `backend/app/recommendation/service.py` | Facade `get_recommendations()`, entry shaping (`_present`), legacy classes |
| `backend/app/recommendation/presentation.py` | Leaf presentation-cut contract: `PRESENT_PURPOSES`, `MORE_MATCHES_*`, `MAX_PERSISTED_RECOMMENDATIONS`, `split_present`; imported by the router so a read does not load the pipeline |
| `backend/app/recommendation/embedder.py` | Embedding compute + DB cache (job and applicant vectors), cosine similarity |
| `backend/app/recommendation/precompute.py` | Write-time warm-up: applicant vectors at parse time, job vectors at posting time |
| `backend/app/recommendation/explainer.py` | Prompt building, single-shot LLM call, offline fallback, on-demand employer analysis |
| `backend/app/recommendation/scorers/tfidf_scorer.py` | Tier 1 corpus + per-job TF-IDF skill weight |
| `backend/app/recommendation/scorers/semantic_scorer.py` | Tier 2: skills-vector cosine similarity |
| `backend/app/recommendation/scorers/document_scorer.py` | Tier 5: resume-summary vs job-text cosine similarity |
| `backend/app/recommendation/scorers/personalization_scorer.py` | Tier 3: multiplier from `user_feedback` tag/title preferences |
| `backend/app/recommendation/scorers/temporal_scorer.py` | Tier 4: freshness decay + demand modifier → opportunity multiplier |
| `backend/app/recommendation/persistence.py` | The cross-domain interview-score read (the only helper left at that boundary) |
| `backend/app/routers/recommendations.py` | `GET /api/recommendations/{applicant_id}`, `POST /api/applicant/{applicant_id}/generate-recommendations` |
| `backend/app/core/minilm_onnx.py` | The only embedding implementation: ONNX MiniLM, 384-dim, L2-normalized |
| `backend/app/core/semantic_matching.py` | Free-form text embedding (`embed_text`, used by job embedding tasks); shares the same encoder |
| `backend/app/core/llm_router.py` | Capability routing for explanations (`explanation` slot) and daily call budget |
| `backend/app/db/base.py` | `_vector_column()`: pgvector column, or JSON on the SQLite demo |
| `backend/app/embedding_tasks.py` | Background worker that calls the facade and the precompute helpers |

## How it works

1. `POST /api/applicant/{applicant_id}/generate-recommendations` loads the applicant, checks
   `authorize_applicant_access` in owner-only mode (`employer_scoped=False`: the owning student
   or an admin — an employer's pipeline scope covers the GET read, not this paid write), requires
   a `LLMParsedRecord`, and reads
   `max(JobRecommendation.computed_at)` as the cooldown clock, read through the one `cooldown_state(applicant_id, db)` helper shared by the GET and the POST.
2. Inside the cooldown without `bypass_cooldown=true` it returns HTTP 400 with
   `{"status": "cooldown", "cooldown_expires_at", "bypass_cost"}`. With the bypass it checks
   eligibility for `recommendation_refresh` at the configured cost, spends, then continues.
3. The blocking pipeline runs in `asyncio.to_thread` on **its own session** opened by
   `_PIPELINE_SESSION_FACTORY` (default `SessionLocal`) and closed in the worker; the request
   session is rolled back before the hand-off and is never touched by the worker thread. The
   facade is a compat alias for `recommendation.service`. The route never deletes the applicant's
   rows: the facade replaces them, delete-then-insert in one transaction, only after generation
   and explanation succeed (step 10). A failure therefore answers 500 with the previous list
   still persisted, and the bypass is refunded (step 2). The charge is stamped
   `reservation="reserved"` and settled to `committed` / `released`; an orphaned reserved spend
   is refunded by `backend/scripts/reconcile_credit_reservations.py`.
4. **Retrieval** (`backend/app/recommendation/retrieval.py`, `retrieve_candidate_jobs`):
   build/refresh a module-level TF-IDF corpus over the active jobs
   (job text = title + description + required + optional skills),
   score every active job by the TF-IDF weight of the applicant's skill tokens, sort, then apply
   hard filters. With no saved preferences, the checks stay lenient - remote always passes;
   experience passes unless `job.min_experience_years > effective_experience_years + 2`;
   unknown applicant location passes and legacy hybrid roles pass without a preferred location.
   Explicit `job_preferences` tighten these gates: a configured experience tier must match a
   known job tier (when the tier matches, the years tolerance gate is skipped), configured work
   types reject other work types, and `preferred_locations` rejects non-matching concrete
   locations. Legacy `Applicant.preferred_locations` surfaces as `preferred_locations` when no
   structured preferences exist, so it is treated as a strict location preference; `work_types`,
   `experience_tiers`, and locations therefore drop mismatches rather than only lowering rank.
   `effective_experience_years` is the dated duration (overlaps are not de-duplicated - the
   parser does not emit enough structure to do it honestly; open-ended roles run to today) and
   falls back to one year per entry when no entry has a parseable start date. Because
   the filtered-out jobs top the list back up, strict gates only change the candidate set when
   fewer than the cap pass; on large catalogs, mismatches beyond the top-up can disappear.
5. **Ranking** (`backend/app/recommendation/ranking.py`, `compute_ranked_for_applicant`): load the
   applicant with `joinedload(Applicant.parsed_record)`, build one `RankingContext` (embedder,
   semantic, personalization with preloaded preferences, temporal, document scorers), take the
   latest completed interview score **once** for the whole run (the `_UNSET` sentinel distinguishes
   "fetch" from "checked, none"), then `rank_candidates` scores each of the ≤100 candidates with
   `score_pair`.
6. Each scorer contributes one signal: TF-IDF (from retrieval, never recomputed), semantic
   skills cosine (applicant `_skills` vector vs job required-skills vector), document cosine
   (resume summary text vs job title/description/skills), personalization multiplier
   (0.7–1.3 from feedback-weighted tags and 4+ letter title words), temporal opportunity
   multiplier (`0.5 + 0.5 × clamp(exp(-days/30) + demand, 0, 1)`), plus location, experience and
   academic heuristics. Experience fit uses `effective_experience_years` (dated duration, with the
   one-year-per-role fallback), not the number of entries. Explicit `target_roles` add a role
   match signal (exact/substring or canonical role match 1.0, neutral 0.5 for General/unknown,
   mismatch 0.2); `visa_sponsorship` and `min_salary` are stored and displayed only for now and
   do not affect retrieval or scoring. If either embedding call fails the pair is scored
   TF-IDF-only and the breakdown records `embedding_fallback` and the reason.
7. **Aggregation** (`backend/app/recommendation/aggregator.py`, `aggregate_scores`):
   `combined_skill_score = 0.4·tfidf + 0.6·semantic`,
   `semantic_understanding = 0.5·combined + 0.5·document`, then with an interview score
   `0.45/0.20/0.15/0.10/0.10` over semantic/location/experience/academic/interview-boost, or
   `0.50/0.25/0.15/0.10` when no interview exists. `final_score = base x opportunity x
   personalization x role_multiplier` (role multiplier 1.08 at role match >=0.8, 0.90 below
   0.4, or 1.0 when no target roles are configured), clamped to 0-1 and stored rounded in
   `score_breakdown`.
8. **Reranking** (`backend/app/recommendation/reranking.py`, `rerank_scored`) converts to a 0–100
   rerank score: `rank_weight × base + gap_weight × gap_signal × 100`. The purpose picks the
   weights (below); `gap_signal = 0.6·missing_skill_fraction + 0.4·(1 − combined_skill_score)`.
   There is no Stage-3 freshness boost: recency is scored exactly once, by `TemporalScorer`'s
   `exp(-days/30)` inside the ranking score (a second +0.02/+0.01 boost double-counted it and
   needed a per-purpose suppression flag). Entries are sorted, then the diversity cap keeps
   ranking order but defers the fourth and later jobs from one employer; `digest` is truncated to
   5. The interview score arrives from step 5 and is only recorded
   (`breakdown["interview_blended"]`) — the actual blend happened in step 7.
9. **Explanations** (`backend/app/recommendation/reranking.py`, `attach_explanations`): one query loads the previous run's rows for all candidate jobs (not one per entry). The top 5 entries (unless the purpose is `digest`) reuse a cached v2 explanation or generate all uncached top-N explanations in a single structured JSON `opencode` call (6 s timeout, 750 tokens when 2+ entries are uncached, or 150 tokens for a single uncached entry, temperature 0.7, skipped when credentials are missing or the limiter's breaker is open), then fall back per job to a deterministic matched/missing-skill sentence with `explanation_source = "offline_fallback"`. **Every other entry gets that same deterministic sentence**, so no row is persisted with a NULL explanation. Employer-side analysis (`employer_reasons`/`employer_gaps`) is not generated here: no route or page in this profile consumes it, and buying it for the top 5 doubled the LLM calls. A non-fallback analysis already cached on the previous row is carried forward for free; `ensure_applicant_job_recommendation` (the explicit on-demand single-job scorer, not called by apply) generates the candidate explanation and employer analysis together in one combined JSON `opencode` call (350 tokens).
   loads the previous run's rows for all candidate jobs (not one per entry). The top 5 entries
   (unless the purpose is `digest`) reuse a cached v2 explanation or generate all uncached top-N
   explanations in a single structured JSON `opencode` call (6 s timeout, 750 tokens when 2+
   entries are uncached, or 150 tokens for a single uncached entry, temperature 0.7, skipped when
   credentials are missing or the limiter's breaker is open), then fall back per job to a
   deterministic matched/missing-skill sentence with `explanation_source = "offline_fallback"`.
   **Every other entry gets that same deterministic sentence**, so no row is persisted with a NULL
   explanation. Employer-side analysis (`employer_reasons`/`employer_gaps`) is not generated here:
   no route or page in this profile consumes it, and buying it for the top 5 doubled the LLM calls.
   A non-fallback analysis already cached on the previous row is carried forward for free;
   `ensure_applicant_job_recommendation` (the on-demand single-job scorer) generates the candidate
   explanation and employer analysis together in one combined JSON `opencode` call (350 tokens).
10. **Persistence** (`backend/app/recommendation/reranking.py`, `persist_recommendations`): only
    the `jobs` run calls this. It maps each entry's 0–100 rerank score through the fixed
    `display_score` curve (`backend/app/recommendation/scoring.py`), deletes the applicant's rows
    and inserts the full set in one transaction with `computed_at`, `engine_version="v2"`,
    `is_fallback`/`fallback_source`. There is no post-insert explanation retry: every entry
    already has text. This is the only place the rows are replaced, and it runs after generation,
    so a failed or empty run leaves the previously persisted rows intact. The facade keeps at most
    `MAX_PERSISTED_RECOMMENDATIONS` (100) entries before this call, so one applicant can never hold
    more rows than the API will serve. `digest` and `skill_gaps` are served in memory and never
    delete rows or reset the cooldown.
11. **Presentation** (`backend/app/recommendation/service.py`, `_present`; `backend/app/recommendation/presentation.py`, `split_present`): shape
    entries into the API contract
    (`job_id`, `title`, `company`, `match_score`, `match_breakdown`, `explanation`, and
    `missing_skills`/`gap_signal` for `skill_gaps`), then return `recommended` (top
    `MAX_RECOMMENDATIONS`, or 20 for `browse`), the paged `more_matches` remainder, and the
    `total`/counts. The ranked list is served once, split between those two keys — the response
    carries no second full copy, so its size is bounded by the cap rather than by twice the list.
12. `GET /api/recommendations/{applicant_id}` never generates: it reads persisted rows joined to
    `jobs` and `employers` (ordered by score, `LIMIT MAX_PERSISTED_RECOMMENDATIONS`), returns the
    same split shape plus `cooldown_active`, `cooldown_expires_at`, `cooldown_hours` and
    `bypass_cost`. `backend/app/embedding_tasks.py` calls the same facade after an `accepted`
    parse, so a fresh upload produces rows without a browser request.

Embeddings: `Embedder.embed()` in `backend/app/recommendation/embedder.py` is the only vector
source — it wraps `get_encoder()` from `backend/app/core/minilm_onnx.py` (256-token truncation,
384 dims). Vectors are written once: applicant variants at parse time, job skill/document variants
at posting time (`backend/app/recommendation/precompute.py`). They are read back through the DB
cache — `job_embeddings_cache` keyed by `job_id` + `source_hash`; `applicant_embeddings` keyed by
`applicant_id` + `embedding_model`, where `embedding_model` is the **cache variant**, not a model
name: `document` (full resume summary) or `_skills` (skills-only text), one row per variant, with
`source_hash` catching a content change within that variant. The hash includes the encoder identity
(`all-MiniLM-L6-v2:384`), so a future model — even another 384-dim one — is a cache miss instead of
a silently mixed vector space. `ensure_applicant_embeddings()` in
`backend/app/recommendation/precompute.py` is the only applicant writer; it also drops any
applicant row whose `embedding_model` is not one of those two variants (cache rows from the old
model-labelled writer), best-effort and logged. On the SQLite demo `_vector_column()` in
`backend/app/db/base.py` is plain JSON — no pgvector type, no distance index — so similarity is
numpy over the ≤100 candidates, and any cached vector that is not 384-dim (legacy 1536-dim rows)
is a miss that gets re-embedded. `get_recommendations()` does not call the precompute helper: the
scorers embed a missing applicant vector on demand and persist it, so the same work would only be
repeated. That means the current run already uses fresh vectors when they are computable; it falls
back to TF-IDF only when the encoder itself fails.

## Configuration

| Name | Default | Read by |
|---|---|---|
| `MAX_RECOMMENDATIONS` | `10` | `backend/app/recommendation/presentation.py` (top-slice size; `browse` is fixed at 20) |
| `CREDIT_CONFIG["RECOMMENDATION_REFRESH_COOLDOWN_HOURS"]` | `24` | `backend/app/routers/recommendations.py` |
| `CREDIT_CONFIG["RECOMMENDATION_REFRESH_COST"]` | `5` | `backend/app/routers/recommendations.py`, `backend/app/core/credit_service.py` |
| `OPENCODE_API_KEY` | `""` | `backend/app/core/llm_router.py`; empty means explanations are always offline |
| `MODEL_EXPLAIN_PRIMARY_PROVIDER` / `MODEL_EXPLAIN_PRIMARY_NAME` | `opencode` / `deepseek-v4.1-flash` | `backend/app/core/llm_router.py` |
| `LLM_MAX_CALLS_PER_DAY` | `0` (unlimited) | `backend/app/core/llm_router.py` daily budget |
| `DB_BACKEND` | `postgres` (`sqlite` in the demo) | `backend/app/db/base.py` chooses JSON vs pgvector embedding column |

Code constants, not settings: `RETRIEVAL_TOP_K = 100` and `_EXPERIENCE_TOLERANCE_YEARS = 2.0`
(`backend/app/recommendation/retrieval.py`); `PURPOSE_WEIGHTS`, `DIVERSITY_MAX_PER_EMPLOYER = 3`,
`TOP_N_EXPLANATIONS = 5`, `DIGEST_TOP_N = 5` (`backend/app/recommendation/reranking.py`);
`DISPLAY_SCORE_ANCHORS` and `display_score()` (`backend/app/recommendation/scoring.py`); the
`MORE_MATCHES_*` limits 50/100 and `MAX_PERSISTED_RECOMMENDATIONS = 100` — the most rows one
applicant may have persisted and the most the GET can return — declared in the leaf
`presentation.py` and re-exported by `service.py` (`backend/app/recommendation/presentation.py`).
`EMBEDDING_MODEL` in `backend/app/config.py` only labels `job_embeddings` rows: it is not read by
the ranking path, which hard-codes `all-MiniLM-L6-v2` in `backend/app/core/minilm_onnx.py`, and it
never touches `applicant_embeddings` (that column holds the cache variant). The cache key uses the
encoder's own name, so that label cannot affect cache validity.

## Contracts & invariants

- `PURPOSE_WEIGHTS` is the single source of purpose behaviour: `jobs`
  `{rank: 1.0, gap: 0.0}`, `skill_gaps` `{0.7, 0.3}`, `digest` `{1.0, 0.0}`. An unknown purpose
  raises `ValueError` in the facade and HTTP 400 in the router. `browse` is presentation-only and
  reruns with the `jobs` weights.
- Recency is scored exactly once, by `TemporalScorer` inside the ranking score; reranking adds no
  freshness term, so `digest` and `jobs` differ only by truncation and gap blending.
- Only the `jobs` purpose persists. A `digest` or `skill_gaps` request is served from the same
  ranked list in memory and leaves `job_recommendations` untouched.
- Retrieval never reorders: it sorts by TF-IDF and filters; the golden scripts assert that the
  retrieved jobs keep their relative ranking order.
- Persisted `score` is a 0–100 display score from the fixed `display_score` curve; the internal
  `final_score` is 0–1. The mapping is absolute and monotonic, so the same job keeps the same score
  across runs and ranking order is never changed. `test_reco_calib.py` pins the anchors.
- Every write sets `engine_version = "v2"`. Every row has an explanation; it carries
  `score_breakdown["explanation_source"]` ∈ {`opencode`, `offline_fallback`}, and
  `is_fallback`/`fallback_source` say whether that text came from the offline generator. Outside
  the top 5, a cached LLM explanation is reused when present; otherwise the text is offline by
  design.
- Applying to a job (`POST /api/jobs/{job_id}/apply`) writes only the application and feedback: it neither calls `ensure_applicant_job_recommendation` nor scans the jobs table, so the apply request stays fast and off the event loop.
- Employer-side analysis is not generated on the refresh path.
  carried forward; the on-demand `ensure_applicant_job_recommendation` may still generate one.
- The cooldown clock is `max(computed_at)` per applicant and only a full `jobs` run writes it. The
  on-demand per-job writer inserts its row with `computed_at = NULL`, so ad-hoc scoring can
  never start a paid cooldown; it also uses the same `display_score` scale as a full run.
- A bypass is charged before the work, stamped `reservation="reserved"`, and settled to
  `committed` on success or `released` after a refund on failure (including `BaseException`, such
  as a cancelled request). A process that dies between those points leaves a `reserved` row that
  `backend/scripts/reconcile_credit_reservations.py` refunds idempotently.
- The response shape is exactly `recommended` + `more_matches` + `total`, `recommended_count`,
  `more_total`, `more_offset`, `more_limit`, `purpose` (plus the cooldown fields on the GET). No key
  repeats the ranked list, and at most `MAX_PERSISTED_RECOMMENDATIONS` rows exist to serve. The POST
  reports the cooldown the run just started, not the one it bypassed.
- No network happens in retrieval or ranking. Only `backend/app/recommendation/explainer.py` and
  the embedding asset download (cold HF cache) touch the network.

## Known gaps

- The compensating refund and the settlement marker are two commits. A hard process kill between
  them leaves a `reserved` spend; the credits stay spent until
  `backend/scripts/reconcile_credit_reservations.py --apply` runs. The script is the recovery
  path, not an automatic one (Cloud Run cannot run work after the response).
- Employer-side analysis is no longer produced by a refresh: `explain.employer_reasons` stays
  null for those rows. No route or page consumes it today; `ensure_applicant_job_recommendation`
  can still generate it on demand for a single job. Restoring it to the refresh path needs a real
  employer consumer first.
- A refresh that finds no candidates is a success with zero rows: it keeps the charge (the run did
  happen) and keeps the rows already persisted. An empty result is a no-op for data, never a
  reason to empty the list. A failed generation likewise leaves the previous rows in place — a
  refund restores credits, not data.
- Personalization receives real signals only from `POST /api/jobs/{job_id}/apply`
  (`action_type='apply'`); no route writes `click`, `save` or `dismiss` feedback, so the other
  weights in `PersonalizationScorer` are reachable only from seeds.
- The TF-IDF corpus cache is a process-global keyed by `hash((job.id, job.updated_at))`; a job
  edit rebuilds it, and a second worker holds its own copy (single instance only).
- The display curve is a fixed policy, not a learned calibration: adjust the anchors only with a
  product decision and a new pinned test.

The staged pipeline is pinned by `backend/tests/test_retrieval_rerank.py` (top-100 bound,
hard-filter top-up, duration-based experience gate, diversity cap, gap signal, purpose contract,
jobs-only persistence, explanation fill), by `backend/tests/test_reco_calib.py` (display-curve
anchors, replace-on-persist), by `backend/tests/test_credit_attempt_charge.py` (committed/released
reservations and the reconciler), and by the golden pair `backend/scripts/golden_capture.py` →
`backend/tests/golden_recommendations.json`, replayed by `backend/scripts/golden_verify.py`, which
fails on recall below 95% or unstable order. The golden pair forces embedding failures so only the
deterministic path is compared; the non-fallback ONNX path is covered by
`backend/tests/test_local_embedder.py` (`score_pair` with real inference and parity vectors).

## Scale-up triggers

The demo deliberately stops at one process and one SQLite file. Revisit these in order, with the
production repo (Postgres) — none of them is a change to make speculatively here:

| Trigger | What actually breaks | Upgrade |
|---|---|---|
| More than 100 active jobs | The experience/location gate stops being advisory: the top-100 cut starts excluding filtered jobs instead of topping the list up. Re-check tolerance and the gate's inputs first. | Keep `RETRIEVAL_TOP_K` and the gate, or move the gate into ranking as a penalty. |
| >2,000–5,000 active jobs, or more than one API worker | The module-global TF-IDF corpus rebuilds on any job edit and is duplicated per worker; memory and p95 latency grow. | Hybrid Stage 1 in Postgres: `tsvector` FTS + pgvector ANN, merged with RRF. **Not a toggle:** this repo has the vector column but no ANN/FTS index. |
| p95 POST latency >5 s or >50 concurrent refreshes | The POST waits on embeddings and up to five LLM calls, holding a worker slot. | A durable queue (Redis/Celery/ARQ) returning 202 + poll/SSE. An in-process `BackgroundTask` cannot work on Cloud Run (CPU is throttled after the response). |
| Multi-replica deployment | SQLite in `/tmp` and `--max-instances=1` are correctness constraints here; the daily LLM budget and circuit breaker are DB-backed, but the recommendation generation lock is still in-process. | Move to the production repo's Postgres and a database-level generation guard before scaling out; a per-`job_id` employer-analysis lock would be wrong — the analysis is applicant-specific. |
| >50k labelled interactions | `PersonalizationScorer` only sees `apply` events and uses tag/title heuristics. | Add click/save/dismiss ingestion first, then a learned ranker over the existing scorer features. |

## Where to change it

| Task | File |
|---|---|
| Change candidate count, tolerance or hard filters | `backend/app/recommendation/retrieval.py` |
| Change base weights or add a scoring signal | `backend/app/recommendation/aggregator.py` and `backend/app/recommendation/scorers/` |
| Change how years of experience are derived | `backend/app/resume/profile_view.py` (`effective_experience_years`) |
| Change purpose emphasis or the diversity cap | `backend/app/recommendation/reranking.py` |
| Change the display-score curve | `backend/app/recommendation/scoring.py` and `backend/tests/test_reco_calib.py` |
| Change recency/demand behaviour | `backend/app/recommendation/scorers/temporal_scorer.py` |
| Change the response shape or paging defaults | `backend/app/recommendation/presentation.py` (`service.py` shapes the entries) |
| Change cooldown, bypass price or refund behaviour | `backend/app/routers/recommendations.py` (price lives in `backend/app/config.py`; reservation settlement in `backend/app/core/credit_service.py`) |
| Recover orphaned charges | `backend/scripts/reconcile_credit_reservations.py` |
| Change explanation prompt, timeout or fallback text | `backend/app/recommendation/explainer.py` |
| Change embedding model or pooling | `backend/app/core/minilm_onnx.py` (all callers follow; the cache key embeds its name) |
| Change how vectors are stored per backend | `backend/app/db/base.py`, `backend/app/recommendation/embedder.py` |
