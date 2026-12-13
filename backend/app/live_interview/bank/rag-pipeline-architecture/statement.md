# Design a Retrieval-Augmented Generation Pipeline

A support team wants an assistant that answers questions from 40,000 internal
documents, with a citation for every answer. Today an engineer pastes the top
five keyword-search results into a prompt by hand.

## What to design

- **Ingestion.** Chunking strategy, metadata you must keep, and how a document
  edit or deletion propagates without leaving stale answers behind.
- **Retrieval.** Embedding model choice, the vector index, filtering by
  tenant, and how keyword and vector results are combined.
- **Context assembly.** How many chunks fit, how you order them, and what you
  do when the best chunk is still a poor match.
- **Answering and citations.** What the model is allowed to say, how a
  citation is verified against the retrieved text, and what the user sees when
  the documents do not contain the answer.
- **Evaluation.** How you would know the system got better or worse after a
  change, without a labelled test set on day one.
- **Cost and latency.** A p95 answer in under three seconds, and a per-answer
  budget you can defend to finance.

## What the interviewer will probe

Where hallucination can still enter, what you log for a failed answer, how
access control is enforced at retrieval rather than at display, and which part
of the pipeline you would simplify first.
