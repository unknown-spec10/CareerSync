# CareerSync-demo — documentation

This folder is the single source of truth for how the code works, how to run it, and what
state it is in. `README.md` at the repository root is the two-minute orientation; everything
deeper lives here.

Two rules keep this wiki honest:

1. **The code wins.** If a document and `backend/` or `frontend/` disagree, the document is
   wrong. Fix it in the same change that touches the code.
2. **Nothing here is aspirational.** Features that are not built are labelled as such in
   [reference/status.md](reference/status.md), not described as if they work.

`pytest tests/test_docs.py` (from `backend/`) enforces both rules mechanically: it fails when
a document references a file that does not exist, when an internal link is dead, when the API
reference has drifted from the routers, or when a retired term reappears.

---

## Start here

| If you want to… | Read |
|---|---|
| Understand what the product does and how to run it | [`../README.md`](../README.md) |
| Know whether a feature actually works | [reference/status.md](reference/status.md) |
| Get a local stack running | [operations/local-development.md](operations/local-development.md) |
| Understand the shape of the system | [architecture/overview.md](architecture/overview.md) |
| Call the API | [reference/api.md](reference/api.md) |
| Find the env var for something | [operations/configuration.md](operations/configuration.md) |
| Deploy or roll back | [operations/deployment.md](operations/deployment.md) |

---

## Architecture

How the system is built and why.

| Document | Covers |
|---|---|
| [architecture/overview.md](architecture/overview.md) | Deployment topology, layers, one-request trace, cross-cutting concerns |
| [architecture/serverless-decisions.md](architecture/serverless-decisions.md) | The runtime's constraints and the decisions taken because of them — read before adding anything asynchronous |
| [architecture/backend.md](architecture/backend.md) | Package map, composition root, routers, `core/` services, conventions |
| [architecture/data-model.md](architecture/data-model.md) | The 29 tables, how they group, key relationships, ID rules |
| [architecture/resume-pipeline.md](architecture/resume-pipeline.md) | The offline rule-based parser: ingest → OCR → segment → extract → parse |
| [architecture/recommendations.md](architecture/recommendations.md) | Retrieval → ranking → reranking → persistence, weights, purposes |
| [architecture/interview.md](architecture/interview.md) | Session lifecycle, SSE streaming, generation/evaluation, fallbacks |
| [architecture/learning-paths.md](architecture/learning-paths.md) | Skill-gap → roadmap generation, video lookup, credit gating |
| [architecture/frontend.md](architecture/frontend.md) | Feature-first layout, routing, API client, state and error handling |

## Operations

How to run, configure, test and fix it.

| Document | Covers |
|---|---|
| [operations/local-development.md](operations/local-development.md) | venv or Docker, seeding, ports, daily commands |
| [operations/configuration.md](operations/configuration.md) | Every setting, its default, and what breaks without it |
| [operations/deployment.md](operations/deployment.md) | Cloud Run services, canary release, secrets, Litestream |
| [operations/testing.md](operations/testing.md) | pytest and Vitest: what runs, what is mocked, what is excluded |
| [operations/troubleshooting.md](operations/troubleshooting.md) | Symptom → cause → fix for the failures we actually hit |

## Reference

| Document | Covers |
|---|---|
| [reference/api.md](reference/api.md) | Every HTTP route, generated from the routers |
| [reference/status.md](reference/status.md) | Per-feature truth: implemented, partial, missing, deferred |
| [reference/engineering-audit.md](reference/engineering-audit.md) | Measured engineering health: complexity, duplication, dead code, defects, and the remediation plan |
| [reference/glossary.md](reference/glossary.md) | Domain terms and the identifier rules that trip people up |

---

## Maintaining this wiki

- **Regenerating the API reference** (after adding or moving a route):

  ```powershell
  cd backend
  python scripts/docs_guard.py --write
  ```

- **Checking everything** (what the test runs):

  ```powershell
  cd backend
  pytest tests/test_docs.py -q
  ```

- **Adding a document**: add it to the tables above in the same commit. A page that is not
  linked from here does not exist as far as readers are concerned.

Point-in-time reports — security audits, theme audits, refactor progress logs — are not kept
in the tree. Their content lives in git history; keeping them here made readers unable to tell
current truth from historical record.
