"""Guard: no legacy SQLAlchemy 1.x ``Session.query()`` calls under ``backend/app/``, ``backend/scripts/``, or ``backend/tests/``.

All production ORM queries under ``backend/app/``, utility scripts under
``backend/scripts/``, and tests under ``backend/tests/`` have been migrated to
the SQLAlchemy 2.0 API (``select()``, ``update()``, ``delete()`` executed via
``Session.scalars()``, ``Session.scalar()``, or ``Session.execute()``).

This AST-based regression guard runs in the backend pytest suite (and CI) using
only the Python standard library so any reintroduced ``.query(...)`` call under
``backend/app/``, ``backend/scripts/``, or ``backend/tests/`` fails CI
immediately with exact ``file:line`` diagnostics.
"""

from __future__ import annotations

import ast
from pathlib import Path

APP_ROOT = Path(__file__).resolve().parents[1] / "app"
SCRIPTS_ROOT = Path(__file__).resolve().parents[1] / "scripts"
TESTS_ROOT = Path(__file__).resolve().parents[1] / "tests"


def legacy_session_queries(source: str) -> list[tuple[int, str]]:
    """Return sorted ``(line, expression)`` pairs for every ``.query(...)`` call in ``source``."""
    tree = ast.parse(source)
    findings: list[tuple[int, str]] = []
    for node in ast.walk(tree):
        if (
            isinstance(node, ast.Call)
            and isinstance(node.func, ast.Attribute)
            and node.func.attr == "query"
        ):
            findings.append((getattr(node, "lineno", 0), ast.unparse(node)))
    return sorted(findings)


def scan_tree(root: Path) -> list[str]:
    """Scan every Python module under ``root`` and format ``relative_path:line: expr`` hits."""
    offenders: list[str] = []
    for path in sorted(root.rglob("*.py")):
        relative = path.relative_to(root).as_posix()
        for line, expression in legacy_session_queries(path.read_text(encoding="utf-8")):
            offenders.append(f"{relative}:{line}: {expression}")
    return offenders


def test_no_legacy_session_query_in_app():
    """Production modules under ``backend/app/`` must use SQLAlchemy 2.0 statements, not ``.query()``."""
    offenders = scan_tree(APP_ROOT)
    assert not offenders, (
        "Legacy SQLAlchemy 1.x Session.query() call(s) found under backend/app/. "
        "Use SQLAlchemy 2.0 select()/update()/delete() with Session.scalars(), "
        "Session.scalar(), or Session.execute() instead:\n  " + "\n  ".join(offenders)
    )


def test_no_legacy_session_query_in_scripts():
    """Scripts under ``backend/scripts/`` must use SQLAlchemy 2.0 statements, not ``.query()``."""
    offenders = scan_tree(SCRIPTS_ROOT)
    assert not offenders, (
        "Legacy SQLAlchemy 1.x Session.query() call(s) found under backend/scripts/. "
        "Use SQLAlchemy 2.0 select()/update()/delete() with Session.scalars(), "
        "Session.scalar(), or Session.execute() instead:\n  " + "\n  ".join(offenders)
    )


def test_no_legacy_session_query_in_tests():
    """Tests under ``backend/tests/`` must use SQLAlchemy 2.0 statements, not ``.query()``."""
    offenders = scan_tree(TESTS_ROOT)
    assert not offenders, (
        "Legacy SQLAlchemy 1.x Session.query() call(s) found under backend/tests/. "
        "Use SQLAlchemy 2.0 select()/update()/delete() with Session.scalars(), "
        "Session.scalar(), or Session.execute() instead:\n  " + "\n  ".join(offenders)
    )


def test_guard_flags_legacy_session_query_calls():
    """Positive control: common Session.query() call shapes are detected."""
    source = (
        "def bad(db, self, worker_db, session):\n"
        "    a = db.query(User).filter(User.id == 1).first()\n"
        "    b = self.db.query(Job).all()\n"
        "    c = worker_db.query(Applicant).count()\n"
        "    d = session.query(Token).delete(synchronize_session=False)\n"
        "    return a, b, c, d\n"
    )
    assert [line for line, _ in legacy_session_queries(source)] == [2, 3, 4, 5]


def test_guard_detects_reintroduced_query_in_file(tmp_path: Path):
    """Positive control: introducing a Session.query() call into a scanned tree fails the guard."""
    module = tmp_path / "sample.py"
    module.write_text("def fetch(db):\n    return db.query(User).first()\n", encoding="utf-8")

    offenders = scan_tree(tmp_path)
    assert len(offenders) == 1
    assert offenders[0].startswith("sample.py:2:")
    assert "db.query(User)" in offenders[0]


def test_guard_spares_sqlalchemy_2_and_non_call_query_attributes():
    """Negative control: SQLAlchemy 2.0 calls and ``.query`` attribute reads are not flagged."""
    source = (
        "from urllib.parse import urlparse\n"
        "from sqlalchemy import delete, func, select, update\n"
        "def good(db, url, request):\n"
        "    user = db.scalars(select(User).where(User.id == 1)).first()\n"
        "    total = db.scalar(select(func.count()).select_from(User))\n"
        "    db.execute(update(User).where(User.id == 1).values(active=True))\n"
        "    db.execute(delete(User).where(User.id == 2))\n"
        "    qs = urlparse(url).query\n"
        "    req_qs = request.url.query\n"
        "    return user, total, qs, req_qs\n"
    )
    assert legacy_session_queries(source) == []
