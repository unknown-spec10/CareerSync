# Design an Enterprise RAG Pipeline

You are building an internal Q&A assistant that answers employee questions using company knowledge spread across PDFs, Markdown docs, and support tickets. Answers must cite their sources and respect existing document permissions.

## Current Scale & Constraints
- **500,000 documents** today, with roughly **5,000 additions or edits per day**.
- End-to-end query latency should stay **under 3 seconds at p95**.
- Strict access control: a user must never receive facts or citations from a document they do not have permission to view.

## What to Cover
1. Clarify freshness requirements, document structure (tables, code, scans), and acceptable failure modes.
2. Design both the **ingestion/indexing pipeline** and the **online retrieval + generation flow**.
3. Explain how you enforce document-level permissions without killing retrieval quality or latency.
4. Describe how you evaluate answer quality offline and monitor hallucinations, cost, and drift in production.

Use the scratchpad to lay out pipeline stages, storage choices, and evaluation metrics.
