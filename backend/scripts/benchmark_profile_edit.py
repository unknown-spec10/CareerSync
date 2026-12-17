"""Benchmark 4 concurrent PATCH /api/student/profile requests.

Seeds a temporary SQLite database backed by a 7-connection QueuePool
(``pool_size=3, max_overflow=4``, matching ``PG_POOL_SIZE`` / ``PG_MAX_OVERFLOW``)
with 4 student profiles and 100 active approved jobs, stubs the batched LLM
explanation call with a 1-second delay, and sends 4 concurrent
``PATCH /api/student/profile`` requests.

Records p50 and p95 latency, HTTP outcomes, peak checked-out DB connections,
and peak simultaneous ``SessionLocal`` sessions.

Usage::

    cd backend
    CI_SKIP_DB_VALIDATION=true \
      SECRET_KEY=test_secret_key_at_least_32_characters_long_for_signing_jwt \
      python scripts/benchmark_profile_edit.py
"""

from __future__ import annotations

import concurrent.futures
import os
import statistics
import sys
import tempfile
import threading
import time
from pathlib import Path
from unittest.mock import patch

os.environ.setdefault("CI_SKIP_DB_VALIDATION", "true")
os.environ.setdefault("SECRET_KEY", "test_secret_key_at_least_32_characters_long_for_signing_jwt")

BACKEND_ROOT = Path(__file__).resolve().parents[1]
if str(BACKEND_ROOT) not in sys.path:
    sys.path.insert(0, str(BACKEND_ROOT))

from fastapi.testclient import TestClient  # noqa: E402
from sqlalchemy import create_engine, event  # noqa: E402
from sqlalchemy.orm import sessionmaker  # noqa: E402
from sqlalchemy.pool import QueuePool  # noqa: E402

import app.api_deps as api_deps  # noqa: E402
import app.db as app_db  # noqa: E402
import app.embedding_tasks as embedding_tasks  # noqa: E402
import app.recommendation.explainer as explainer_mod  # noqa: E402
import app.recommendation.reranking as reranking_mod  # noqa: E402
from app.auth import create_access_token  # noqa: E402
from app.db import Applicant, Base, Employer, Job, LLMParsedRecord, User  # noqa: E402
from app.main import app  # noqa: E402
from app.recommendation.embedder import EMBEDDING_DIM, Embedder  # noqa: E402
from app.routers.deps import rate_limiting_storage  # noqa: E402

CONCURRENT_USERS = 4
ACTIVE_JOBS = 100
LLM_DELAY_S = 1.0
POOL_SIZE = 3
MAX_OVERFLOW = 4
POOL_TIMEOUT_S = 2.0


def _percentile(sorted_values: list[float], pct: float) -> float:
    if not sorted_values:
        return 0.0
    if len(sorted_values) == 1:
        return sorted_values[0]
    rank = (pct / 100.0) * (len(sorted_values) - 1)
    low = int(rank)
    high = min(low + 1, len(sorted_values) - 1)
    weight = rank - low
    return sorted_values[low] * (1.0 - weight) + sorted_values[high] * weight


def _seed_database(session_factory) -> list[str]:
    """Seed 4 students, 1 employer, and 100 active jobs; return bearer tokens."""
    db = session_factory()
    try:
        employer_user = User(
            id=9000,
            email="bench-employer@example.com",
            password_hash="fakehash",
            role="employer",
            name="Bench Employer",
            is_active=True,
            is_verified=True,
        )
        db.add(employer_user)
        db.flush()

        employer = Employer(user_id=employer_user.id, company_name="BenchCorp")
        db.add(employer)
        db.flush()

        skill_pools = [
            ["Python", "FastAPI", "SQL", "Docker"],
            ["React", "TypeScript", "JavaScript", "CSS"],
            ["Go", "Kubernetes", "PostgreSQL", "Linux"],
            ["Python", "Machine Learning", "PyTorch", "SQL"],
        ]
        for idx in range(ACTIVE_JOBS):
            skills = skill_pools[idx % len(skill_pools)]
            db.add(
                Job(
                    employer_id=employer.id,
                    title=f"Software Engineer {idx + 1}",
                    description=f"Build reliable backend and web systems using {', '.join(skills)}.",
                    required_skills=skills,
                    location_city="Bengaluru",
                    location_state="Karnataka",
                    work_type="remote",
                    status="approved",
                )
            )

        tokens: list[str] = []
        for idx in range(CONCURRENT_USERS):
            uid = 9100 + idx
            user = User(
                id=uid,
                email=f"bench-student-{idx}@example.com",
                password_hash="fakehash",
                role="student",
                name=f"Bench Student {idx}",
                is_active=True,
                is_verified=True,
            )
            db.add(user)
            db.flush()

            applicant = Applicant(
                user_id=user.id,
                applicant_id=f"app_{idx:032x}",
                display_name=user.name,
                location_city="Bengaluru",
                location_state="Karnataka",
            )
            db.add(applicant)
            db.flush()

            db.add(
                LLMParsedRecord(
                    applicant_id=applicant.id,
                    raw_llm_output={"source": "manual"},
                    normalized={
                        "personal": {"name": user.name, "email": user.email},
                        "skills": ["Python", "FastAPI", "React"],
                        "education": [{"institution": "IIT Delhi", "degree": "B.Tech"}],
                        "experience": [
                            {
                                "title": "Engineer Intern",
                                "company": "Acme",
                                "start_date": "2024-01-01",
                                "end_date": "2024-06-01",
                            }
                        ],
                    },
                    parse_status="accepted",
                    needs_review=False,
                )
            )
            tokens.append(create_access_token({"sub": str(user.id), "role": "student"}))

        db.commit()
        return tokens
    finally:
        db.close()


def run_benchmark() -> dict[str, object]:
    rate_limiting_storage.clear()
    with tempfile.TemporaryDirectory(prefix="careersync_bench_") as tmpdir:
        db_path = Path(tmpdir) / "bench.db"
        engine = create_engine(
            f"sqlite:///{db_path}",
            connect_args={"check_same_thread": False, "timeout": 5.0},
            poolclass=QueuePool,
            pool_size=POOL_SIZE,
            max_overflow=MAX_OVERFLOW,
            pool_timeout=POOL_TIMEOUT_S,
        )
        Base.metadata.create_all(bind=engine)
        raw_session_local = sessionmaker(autocommit=False, autoflush=False, bind=engine)

        tokens = _seed_database(raw_session_local)

        pool_lock = threading.Lock()
        pool_state = {"active": 0, "peak": 0}

        @event.listens_for(engine, "checkout")
        def _on_checkout(*_args):
            with pool_lock:
                pool_state["active"] += 1
                pool_state["peak"] = max(pool_state["peak"], pool_state["active"])

        @event.listens_for(engine, "checkin")
        def _on_checkin(*_args):
            with pool_lock:
                pool_state["active"] = max(0, pool_state["active"] - 1)

        session_lock = threading.Lock()
        session_state = {"active": 0, "peak": 0}

        def instrumented_session_local():
            session = raw_session_local()
            with session_lock:
                session_state["active"] += 1
                session_state["peak"] = max(session_state["peak"], session_state["active"])
            original_close = session.close
            closed = False

            def tracked_close():
                nonlocal closed
                if not closed:
                    closed = True
                    with session_lock:
                        session_state["active"] = max(0, session_state["active"] - 1)
                return original_close()

            session.close = tracked_close
            return session

        def stub_generate_explanations_batch(applicant, items, db=None):
            time.sleep(LLM_DELAY_S)
            return {
                job.id: (f"Strong match for {job.title}.", "stub-llm") for job, _breakdown in items
            }

        def stub_embed(self, text: str, instruction: str = "") -> list[float]:
            val = 1.0 / (EMBEDDING_DIM**0.5)
            return [val] * EMBEDDING_DIM

        barrier = threading.Barrier(CONCURRENT_USERS)

        def send_patch(idx: int) -> dict[str, object]:
            token = tokens[idx]
            client = TestClient(app, raise_server_exceptions=False)
            client.get("/health")
            barrier.wait()
            started = time.perf_counter()
            try:
                resp = client.patch(
                    "/api/student/profile",
                    headers={"Authorization": f"Bearer {token}"},
                    json={
                        "skills": ["Python", "FastAPI", "React", f"BenchmarkSkill{idx}"],
                        "summary": f"Benchmark profile update {idx}",
                    },
                )
                elapsed_ms = (time.perf_counter() - started) * 1000.0
                return {
                    "user": idx,
                    "status": resp.status_code,
                    "elapsed_ms": elapsed_ms,
                    "error": None if resp.status_code == 200 else resp.text[:200],
                }
            except Exception as exc:
                elapsed_ms = (time.perf_counter() - started) * 1000.0
                return {
                    "user": idx,
                    "status": None,
                    "elapsed_ms": elapsed_ms,
                    "error": f"{type(exc).__name__}: {exc}",
                }

        with (
            patch.object(app_db, "SessionLocal", instrumented_session_local),
            patch.object(api_deps, "SessionLocal", instrumented_session_local),
            patch.object(embedding_tasks, "SessionLocal", instrumented_session_local),
            patch.object(
                explainer_mod, "generate_explanations_batch", stub_generate_explanations_batch
            ),
            patch.object(
                reranking_mod, "generate_explanations_batch", stub_generate_explanations_batch
            ),
            patch.object(Embedder, "embed", stub_embed),
        ):
            with concurrent.futures.ThreadPoolExecutor(max_workers=CONCURRENT_USERS) as executor:
                results = list(executor.map(send_patch, range(CONCURRENT_USERS)))

        engine.dispose()

    latencies = sorted(r["elapsed_ms"] for r in results)
    succeeded = sum(1 for r in results if r["status"] == 200)
    failed = len(results) - succeeded

    return {
        "concurrent_requests": CONCURRENT_USERS,
        "active_jobs": ACTIVE_JOBS,
        "pool_cap": POOL_SIZE + MAX_OVERFLOW,
        "llm_delay_s": LLM_DELAY_S,
        "succeeded": succeeded,
        "failed": failed,
        "p50_ms": round(statistics.median(latencies), 2) if latencies else 0.0,
        "p95_ms": round(_percentile(latencies, 95.0), 2),
        "max_ms": round(max(latencies), 2) if latencies else 0.0,
        "peak_pool_connections": pool_state["peak"],
        "peak_sessions": session_state["peak"],
        "results": results,
    }


def main() -> None:
    report = run_benchmark()
    print("=== PATCH /api/student/profile Concurrency Benchmark ===")
    print(f"Concurrent requests   : {report['concurrent_requests']}")
    print(f"Active jobs seeded    : {report['active_jobs']}")
    print(
        f"DB pool cap           : {report['pool_cap']} (pool_size={POOL_SIZE}, max_overflow={MAX_OVERFLOW})"
    )
    print(f"Stubbed LLM delay     : {report['llm_delay_s']}s")
    print(f"Succeeded / Failed    : {report['succeeded']} / {report['failed']}")
    print(f"Latency p50           : {report['p50_ms']:.2f} ms")
    print(f"Latency p95           : {report['p95_ms']:.2f} ms")
    print(f"Latency max           : {report['max_ms']:.2f} ms")
    print(f"Peak pool connections : {report['peak_pool_connections']} / {report['pool_cap']}")
    print(f"Peak active sessions  : {report['peak_sessions']}")
    for r in report["results"]:
        detail = f" error={r['error']}" if r["error"] else ""
        print(f"  user={r['user']} status={r['status']} elapsed={r['elapsed_ms']:.2f}ms{detail}")


if __name__ == "__main__":
    main()
