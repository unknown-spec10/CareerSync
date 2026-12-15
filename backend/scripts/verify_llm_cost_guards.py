"""Deterministic verification of the LLM-cost guards (no network needed).

Run with the backend on the path, from ``backend/``:

    python scripts/verify_llm_cost_guards.py

Checks, in order:

  1. every entry outside the top N gets the deterministic offline sentence, so no
     NULL explanation is persisted and no post-insert retry exists;
  2. the top N reuses a cached v2 explanation and makes exactly one call when it
     is missing;
  3. employer-side analysis is not generated on the refresh path (unused by this
     profile) and a cached non-fallback analysis is carried forward;
  4. the daily LLM budget raises past its limit and 0 means unlimited.
"""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from sqlalchemy import create_engine  # noqa: E402
from sqlalchemy.orm import sessionmaker  # noqa: E402

from app.db.base import Base  # noqa: E402

engine = create_engine("sqlite+pysqlite:///:memory:")
Base.metadata.create_all(engine)
Session = sessionmaker(bind=engine)
db = Session()

from app.db import Applicant, Job, JobRecommendation  # noqa: E402
from app.recommendation import reranking  # noqa: E402

results = []


def check(name, ok, detail=""):
    results.append((name, ok, detail))
    print(f"  {'PASS' if ok else 'FAIL'}  {name}" + (f"  [{detail}]" if detail else ""))


# ---------------------------------------------------------------- fixtures
applicant = Applicant(id=1, display_name="Test Applicant", user_id=1)
job = Job(
    id=101,
    title="Backend Engineer",
    employer_id=1,
    required_skills=["Python", "FastAPI"],
    min_experience_years=2,
    status="approved",
)
db.add_all([applicant, job])
db.commit()

ENTRY = {
    "job": job,
    "breakdown": {"skills_score": 0.8, "experience_score": 0.7},
    "score": 90.0,
    "base_score": 90.0,
    "gap_signal": 0.0,
    "missing_skills": [],
}

calls = {"analysis": 0, "explanation": 0}


def fake_analysis(applicant, job, breakdown, db=None):
    calls["analysis"] += 1
    return {"reasons": "fresh reasons", "gaps": "fresh gaps", "source": "opencode"}


def fake_explanation(applicant, job, breakdown, db=None):
    calls["explanation"] += 1
    return "fresh explanation", "opencode"


reranking.generate_employer_match_analysis = fake_analysis
reranking.generate_explanation = fake_explanation

# ------------------------------------------------ 1. no NULLs outside top N
calls["explanation"] = calls["analysis"] = 0
entries = [dict(ENTRY), dict(ENTRY)]
out = reranking.attach_explanations(applicant, entries, db, top_n=1)
check("top-1 buys one explanation", calls["explanation"] == 1, f"calls={calls['explanation']}")
check("entry 2 gets deterministic text", bool(out[1]["explanation"]), str(out[1]["explanation"]))
check(
    "entry 2 is marked offline",
    out[1]["explanation_source"] == "offline_fallback",
    str(out[1]["explanation_source"]),
)
check("no NULL explanation remains", all(e["explanation"] for e in out))
check(
    "no employer analysis on the refresh path", calls["analysis"] == 0, f"calls={calls['analysis']}"
)

# ------------------------------------------------ 2. cached explanation reuse
db.query(JobRecommendation).delete()
db.commit()
rec = JobRecommendation(
    applicant_id=1,
    job_id=101,
    score=90.0,
    score_breakdown={"explanation_source": "opencode"},
    explanation="cached explanation",
    explain={
        "employer_reasons": "cached reasons",
        "employer_gaps": "cached gaps",
        "employer_analysis_source": "opencode",
    },
    engine_version="v2",
    is_fallback=False,
    computed_at=None,
)
db.add(rec)
db.commit()

calls["explanation"] = calls["analysis"] = 0
out = reranking.attach_explanations(applicant, [dict(ENTRY)], db, top_n=5)
check("cached explanation: no call", calls["explanation"] == 0, f"calls={calls['explanation']}")
check("cached explanation reused", out[0]["explanation"] == "cached explanation")
check(
    "cached analysis carried forward",
    out[0]["explain_compat"]["employer_reasons"] == "cached reasons",
)
check("cached analysis is not re-bought", calls["analysis"] == 0, f"calls={calls['analysis']}")

# ------------------------------------------------ 3. digest never makes a call
db.query(JobRecommendation).delete()
db.commit()
calls["explanation"] = calls["analysis"] = 0
out = reranking.attach_explanations(applicant, [dict(ENTRY)], db, top_n=5, lightweight=True)
check("digest buys no explanation", calls["explanation"] == 0, f"calls={calls['explanation']}")
check("digest text is offline", out[0]["explanation_source"] == "offline_fallback")

# ------------------------------------------------------ 4. daily call budget
from app.config import settings  # noqa: E402
from app.core import llm_budget, llm_router  # noqa: E402
from app.db.rate_limit import LlmCallBudget  # noqa: E402

# The script's private engine stands in for the app's SessionLocal.
llm_budget.SessionLocal = Session
db.query(LlmCallBudget).delete()
db.commit()

settings.LLM_MAX_CALLS_PER_DAY = 2
ok_calls = 0
try:
    for _ in range(2):
        llm_router._consume_call_budget()
        ok_calls += 1
    llm_router._consume_call_budget()
    check("budget raises past the limit", False, "no exception on 3rd call")
except llm_router.LLMCallBudgetExceeded:
    check("budget raises past the limit", ok_calls == 2, f"allowed={ok_calls}")

settings.LLM_MAX_CALLS_PER_DAY = 0
try:
    for _ in range(50):
        llm_router._consume_call_budget()
    check("0 = unlimited", True)
except Exception as exc:  # noqa: BLE001
    check("0 = unlimited", False, str(exc))

# ------------------------------------------------------------------ results
failed = [r for r in results if not r[1]]
print(f"\n{len(results) - len(failed)}/{len(results)} checks passed")
sys.exit(1 if failed else 0)
