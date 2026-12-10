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
  split (`recommended` + paged `more_matches`).
- Persist every result row to `job_recommendations` with its score breakdown, explanation and
  `engine_version = "v2"`.
- Enforce the refresh cooldown, charge for a bypass, and refund the bypass if generation fails.
- Produce explanation text: one LLM attempt, then a deterministic offline sentence.

## File map

| Path | Role |
|---|---|
| `backend/app/recommendation/retrieval.py` | Stage 1: lenient hard filters + TF-IDF, returns up to 100 `(job, score)` pairs |
| `backend/app/recommendation/ranking.py` | Stage 2: `RankingContext`, `score_pair`, `rank_candidates`, job/applicant loaders |
| `backend/app/recommendation/aggregator.py` | Pure combination function: base weights, multipliers, score breakdown |
| `backend/app/recommendation/reranking.py` | Stage 3: `PURPOSE_WEIGHTS`, gap signal, freshness, diversity cap, explanations, persistence |
| `backend/app/recommendation/service.py` | Facade `get_recommendations()`, presentation split, background entry point, legacy classes |
| `backend/app/recommendation/embedder.py` | Embedding compute + DB cache (job and applicant vectors), cosine similarity |
| `backend/app/recommendation/precompute.py` | Write-time warm-up: applicant vectors at parse time, job vectors at posting time |
| `backend/app/recommendation/explainer.py` | Prompt building, single-shot LLM call, offline fallback, employer analysis |
| `backend/app/recommendation/scorers/tfidf_scorer.py` | Tier 1 corpus + per-job TF-IDF skill weight |
| `backend/app/recommendation/scorers/semantic_scorer.py` | Tier 2: skills-vector cosine similarity |
| `backend/app/recommendation/scorers/document_scorer.py` | Tier 5: resume-summary vs job-text cosine similarity |
| `backend/app/recommendation/scorers/personalization_scorer.py` | Tier 3: multiplier from `user_feedback` tag/title preferences |
| `backend/app/recommendation/scorers/temporal_scorer.py` | Tier 4: freshness decay + demand modifier → opportunity multiplier |
| `backend/app/recommendation/persistence.py` | The cross-domain interview-score read (the only helper left at that boundary) |
| `backend/app/routers/recommendations.py` | `GET /api/recommendations/{applicant_id}`, `POST /api/applicant/{applicant_id}/generate-recommendations` |
| `backend/app/core/minilm_onnx.py` | The only embedding implementation: ONNX MiniLM, 384-dim, L2-normalized |
| `backend/app/core/semantic_matching.py` | Skill-taxonomy matching (parse-side); shares the same encoder |
| `backend/app/core/llm_router.py` | Capability routing for explanations (`explanation` slot) and daily call budget |
| `backend/app/db/base.py` | `_vector_column()`: pgvector column, or JSON on the SQLite demo |
| `backend/app/embedding_tasks.py` | Background worker that calls the facade and the precompute helpers |

## How it works

1. `POST /api/applicant/{applicant_id}/generate-recommendations` loads the applicant, checks
   `authorize_applicant_access`, requires a `LLMParsedRecord`, and reads
   `max(JobRecommendation.computed_at)` as the cooldown clock, read through the one `cooldown_state(applicant_id, db)` helper shared by the GET and the POST.
2. Inside the cooldown without `bypass_cooldown=true` it returns HTTP 400 with
   `{"status": "cooldown", "cooldown_expires_at", "bypass_cost"}`. With the bypass it checks
   eligibility for `recommendation_refresh` at the configured cost, spends, then continues.
3. It deletes the applicant's existing `job_recommendations` rows and calls
   `RecommendationService(db).get_recommendations(applicant_id)` in `asyncio.to_thread`
   (the facade is a compat alias for `recommendation.service`). If that raises, the bypass is
   refunded and the route returns 500.
4. **Retrieval** (`backend/app/recommendation/retrieval.py`, `retrieve_candidate_jobs`):
   build/refresh a module-level TF-IDF corpus over the active jobs
   (job text = title + description + required + optional skills),
   score every active job by the TF-IDF weight of the applicant's skill tokens, sort, then apply
   lenient hard filters — remote always passes; experience passes unless
   `job.min_experience_years > len(experience_items) + 2`; unknown applicant location passes.
   If fewer than 100 jobs survive, the best filtered-out jobs top the list back up.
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
   academic heuristics. If either embedding call fails the pair is scored TF-IDF-only and the
   breakdown records `embedding_fallback` and the reason.
7. **Aggregation** (`backend/app/recommendation/aggregator.py`, `aggregate_scores`):
   `combined_skill_score = 0.4·tfidf + 0.6·semantic`,
   `semantic_understanding = 0.5·combined + 0.5·document`, then with an interview score
   `0.45/0.20/0.15/0.10/0.10` over semantic/location/experience/academic/interview-boost, or
   `0.50/0.25/0.15/0.10` when no interview exists. `final_score = base × opportunity ×
   personalization`, clamped to 0–1 and stored rounded in `score_breakdown`.
8. **Reranking** (`backend/app/recommendation/reranking.py`, `rerank_scored`) converts to a 0–100
   rerank score:
   `rank_weight × base + gap_weight × gap_signal × 100 + freshness_boost × 100`. The purpose
   picks the weights (below); `gap_signal = 0.6·missing_skill_fraction + 0.4·(1 − combined_skill_score)`.
   Freshness adds 0.02 (posted ≤7 days) or 0.01 (≤30 days), and is suppressed for `digest`.
   Entries are sorted, then the diversity cap keeps ranking order but defers the fourth and later
   jobs from one employer; `digest` is truncated to 5. The interview score is re-fetched per entry
   and only recorded (`breakdown["interview_blended"]`) — the actual blend happens in step 7.
9. **Explanations** (`backend/app/recommendation/reranking.py`, `attach_explanations`): the top 5
   entries reuse a cached v2 explanation or make exactly one `opencode` call (6 s timeout,
   150 tokens, temperature 0.7, skipped when credentials are missing or the limiter's breaker is
   open), then fall back to a deterministic matched/missing-skill sentence with
   `explanation_source = "offline_fallback"`. Employer analysis is cached when it is non-fallback,
   otherwise generated once per job. Entries outside the top 5 (and every `digest` entry) never
   make a call.
10. **Persistence** (`backend/app/recommendation/reranking.py`, `persist_recommendations`): min-max
    rescale the rerank scores so the best entry is 100, delete the applicant's rows and insert the
    full set in one transaction with `computed_at`, `engine_version="v2"`,
    `is_fallback`/`fallback_source`, then retry up to 5 rows whose explanation is still null
    (bounded by `explanation_attempts < 3`).
11. **Presentation** (`backend/app/recommendation/service.py`, `_present` / `split_present`): shape
    entries into the API contract
    (`job_id`, `title`, `company`, `match_score`, `match_breakdown`, `explanation`, and
    `missing_skills`/`gap_signal` for `skill_gaps`), then return `recommended` (top
    `MAX_RECOMMENDATIONS`, or 20 for `browse`), the paged `more_matches` remainder, and the
    `total`/counts. `job_recommendations` mirrors `recommended`.
12. `GET /api/recommendations/{applicant_id}` never generates: it reads persisted rows joined to
    `jobs` and `employers`, returns the same split shape plus `cooldown_active`,
    `cooldown_expires_at`, `cooldown_hours` and `bypass_cost`. `backend/app/embedding_tasks.py`
    calls the same facade after an `accepted` parse, so a fresh upload produces rows without a
    browser request.

Embeddings: `Embedder.embed()` in `backend/app/recommendation/embedder.py` is the only vector
source — it wraps `get_encoder()` from `backend/app/core/minilm_onnx.py` (256-token truncation,
384 dims). Vectors are written once: applicant variants at parse time, job skill/document variants
at posting time (`backend/app/recommendation/precompute.py`). They are read back through the DB
cache — `job_embeddings_cache` keyed by `job_id` + `source_hash`, `applicant_embeddings` by
`applicant_id` + `source_hash` with one row per variant. On the SQLite demo `_vector_column()` in
`backend/app/db/base.py` is plain JSON — no pgvector type, no distance index — so similarity is
numpy over the ≤100 candidates, and any cached vector that is not 384-dim (legacy 1536-dim rows)
is a miss that gets re-embedded. `get_recommendations()` also calls
`ensure_applicant_embeddings()` best-effort, filling gaps for the next run, not this one.

## Configuration

| Name | Default | Read by |
|---|---|---|
| `MAX_RECOMMENDATIONS` | `10` | `backend/app/recommendation/service.py` (top-slice size; `browse` is fixed at 20) |
| `CREDIT_CONFIG["RECOMMENDATION_REFRESH_COOLDOWN_HOURS"]` | `24` | `backend/app/routers/recommendations.py` |
| `CREDIT_CONFIG["RECOMMENDATION_REFRESH_COST"]` | `5` | `backend/app/routers/recommendations.py`, `backend/app/core/credit_service.py` |
| `OPENCODE_API_KEY` | `""` | `backend/app/core/llm_router.py`; empty means explanations are always offline |
| `MODEL_EXPLAIN_PRIMARY_PROVIDER` / `MODEL_EXPLAIN_PRIMARY_NAME` | `opencode` / `deepseek-v4.1-flash` | `backend/app/core/llm_router.py` |
| `LLM_MAX_CALLS_PER_DAY` | `0` (unlimited) | `backend/app/core/llm_router.py` daily budget |
| `DB_BACKEND` | `postgres` (`sqlite` in the demo) | `backend/app/db/base.py` chooses JSON vs pgvector embedding column |

Code constants, not settings: `RETRIEVAL_TOP_K = 100` and `_EXPERIENCE_TOLERANCE_YEARS = 2.0`
(`backend/app/recommendation/retrieval.py`); `PURPOSE_WEIGHTS`, `DIVERSITY_MAX_PER_EMPLOYER = 3`,
`TOP_N_EXPLANATIONS = 5`, `DIGEST_TOP_N = 5` (`backend/app/recommendation/reranking.py`);
`MAX_EXPLANATION_ATTEMPTS = 3` (`backend/app/recommendation/persistence.py`, re-exported from `ranking.py`); the `MORE_MATCHES_*`
limits 50/100 (`backend/app/recommendation/service.py`). `EMBEDDING_MODEL` in
`backend/app/config.py` is not read by the ranking path, which hard-codes `all-MiniLM-L6-v2` in
`backend/app/core/minilm_onnx.py`.

## Contracts & invariants

- `PURPOSE_WEIGHTS` is the single source of purpose behaviour: `jobs`
  `{rank: 1.0, gap: 0.0, freshness: 1.0}`, `skill_gaps` `{0.7, 0.3, 1.0}`,
  `digest` `{1.0, 0.0, 0.0}`. An unknown purpose raises `ValueError` in the facade and HTTP 400
  in the router. `browse` is presentation-only and reruns with the `jobs` weights.
- Retrieval never reorders: it sorts by TF-IDF and filters; the golden scripts assert that the
  retrieved jobs keep their relative ranking order.
- Persisted `score` is a 0–100 display score, the internal `final_score` is 0–1;
  `normalize_display_scores` rescales per run, so scores are not comparable across runs.
- Every write sets `engine_version = "v2"`; explanations carry
  `score_breakdown["explanation_source"]` ∈ {`opencode`, `offline_fallback`} and rows carry
  `is_fallback` / `fallback_source` (`explainer`, `employer_analysis`, or both).
- The cooldown clock is `max(computed_at)` per applicant, so any refresh resets it for 24 hours;
  a bypass is refunded only when generation raises.
- No network happens in retrieval or ranking. Only `backend/app/recommendation/explainer.py` and
  the embedding asset download (cold HF cache) touch the network.

## Known gaps

- `_offline_explanation_with_embeddings()` in `backend/app/recommendation/explainer.py` loads the
  applicant vector, logs its dimension and then ignores it: the offline sentence is pure string
  matching, so the "pgvector context" the docstring promises affects nothing.
- The compensating refund is best-effort. If `refund_credits()` itself raises, the bypass credits
  stay spent and only a `CRITICAL` log line records it; a run that succeeds while persisting zero
  rows also keeps the charge.
- `backend/app/routers/recommendations.py` commits the row delete before generating, and
  `idx_applicant_job` is not unique, so overlapping refreshes can duplicate a job's rows.
- Personalization receives real signals only from `POST /api/jobs/{job_id}/apply`
  (`action_type='apply'`); no route writes `click`, `save` or `dismiss` feedback, so the other
  weights in `PersonalizationScorer` are reachable only from seeds.
- The TF-IDF corpus cache is a process-global keyed by `hash((job.id, job.updated_at))`; a job
  edit rebuilds it, and a second worker holds its own copy (single instance only).

The staged pipeline is pinned by `backend/tests/test_retrieval_rerank.py` (top-100 bound,
hard-filter top-up, diversity cap, gap signal, purpose contract, facade delegation) and by the
golden pair `backend/scripts/golden_capture.py` → `backend/tests/golden_recommendations.json`,
replayed by `backend/scripts/golden_verify.py`, which fails on recall below 95% or unstable order.
Both scripts force embedding failures so only the deterministic path is compared.

## Where to change it

| Task | File |
|---|---|
| Change candidate count, tolerance or hard filters | `backend/app/recommendation/retrieval.py` |
| Change base weights or add a scoring signal | `backend/app/recommendation/aggregator.py` and `backend/app/recommendation/scorers/` |
| Change purpose emphasis, diversity cap, freshness | `backend/app/recommendation/reranking.py` |
| Change the response shape or paging defaults | `backend/app/recommendation/service.py` |
| Change cooldown, bypass price or refund behaviour | `backend/app/routers/recommendations.py` (price lives in `backend/app/config.py`) |
| Change explanation prompt, timeout or fallback text | `backend/app/recommendation/explainer.py` |
| Change embedding model or pooling | `backend/app/core/minilm_onnx.py` (all callers follow) |
| Change how vectors are stored per backend | `backend/app/db/base.py`, `backend/app/recommendation/embedder.py` |
