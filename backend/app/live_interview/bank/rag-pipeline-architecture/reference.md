---
summary: Separate an incremental, permission-aware ingestion pipeline from a low-latency hybrid retrieval (BM25 + vector) + rerank + grounded generation path that enforces ACL filtering before chunks ever reach the LLM.
---

## 1. Requirements & Failure Modes

- **Scale:** 500k documents (~10M–25M chunks), ~5k updates/day (~3.5 writes/min average, bursty during syncs), p95 query latency `< 3s`.
- **Hard security invariant:** Zero permission leakage — a user must never see facts, snippets, or citations from unauthorized documents, and **ACL checks must happen at retrieval time**, never post-generation.
- **Honest abstention:** When no authorized chunks pass the relevance threshold, return an explicit "no supporting evidence found" response rather than hallucinating.

## 2. Offline Ingestion & Incremental Indexing Pipeline

1. **Connectors & Change Detection:** Poll or receive webhooks from Drive/Confluence/Jira/Zendesk. Hash document content + ACL metadata (`content_hash`, `acl_hash`) to skip unchanged docs and process deletes promptly.
2. **Structure-Aware Parsing:** Extract text cleanly per format — Markdown/HTML keep heading hierarchy; PDFs use layout-aware extraction (preserving tables as Markdown/HTML and running OCR fallback only for scanned pages).
3. **Chunking & Metadata Enrichment:** Use structure-aware recursive chunking (~400–600 tokens with ~15% overlap), attaching `doc_id`, `title`, `section_path`, `updated_at`, `source_url`, and `acl_principals` (user IDs + group IDs).
4. **Dual Indexing:** Write chunks atomically (upsert new chunks, delete stale `chunk_id`s for modified docs) into:
   - **Lexical index (BM25 / OpenSearch):** Essential for exact acronyms, error codes, ticket IDs, and proper nouns.
   - **Vector index (HNSW in Qdrant/pgvector/OpenSearch):** Captures semantic paraphrases.

## 3. Online Retrieval, Permission Enforcement & Generation (`< 3s` p95)

1. **Identity & ACL Expansion (~20ms):** Resolve the caller's `user_id` and transitive `group_ids` (cached in Redis with short TTL + webhook invalidation on group changes).
2. **Pre-Filtered Hybrid Retrieval (~150ms):** Run lexical BM25 and dense vector search **in parallel**, both applying a **mandatory metadata pre-filter** (`acl_principals INTERSECTS user_principals`). Fuse top-50 from each with Reciprocal Rank Fusion (RRF).
   - *Why pre-filtering over post-filtering:* Post-filtering after top-k vector search can wipe out all results when a user only has access to a small subset of documents.
3. **Cross-Encoder Reranking (~250ms):** Score top-30 fused candidates with a lightweight cross-encoder reranker and select the top 5–8 diverse chunks (capping chunks per document).
4. **Live ACL Re-Verification (~20ms, defense in depth):** For high-sensitivity docs, verify final top-8 `doc_id`s against the source permission service or fresh ACL cache before prompting.
5. **Grounded Streaming Generation (~1.2–1.8s TTFT/completion):** Pass numbered chunks `[1]..[N]` with a strict system prompt requiring inline citations (`[1]`) for every claim and abstention when unsupported. Stream tokens to keep perceived latency low.

## 4. Evaluation, Cost & Production Monitoring

- **Offline golden eval set:** Curated `(question, expected_doc_ids, reference_answer, user_role)` pairs run on every prompt/chunker/model change. Track **Recall@10**, **MRR/nDCG** (retrieval), **Faithfulness/Groundedness** (citation verification), and **ACL leak rate (must be 0%)**.
- **Online monitoring:** Track p50/p95 stage latencies (ACL, retrieval, rerank, LLM), zero-hit rate, abstention rate, user thumbs-up/down, citation click-through, and token cost per query.
- **Drift & freshness:** Monitor ingestion lag (`doc_updated_at -> indexed_at`) and re-embed incrementally with versioned index aliases when upgrading embedding models.
