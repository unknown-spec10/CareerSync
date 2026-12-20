"""Guard: no legacy SQLAlchemy 1.x ``Session.query()`` calls or ``sessionmaker`` ``autocommit``
keyword arguments under ``backend/app/``, ``backend/scripts/``, or ``backend/tests/``.

All production ORM queries under ``backend/app/``, utility scripts under
``backend/scripts/``, and tests under ``backend/tests/`` have been migrated to
the SQLAlchemy 2.0 API (``select()``, ``update()``, ``delete()`` executed via
``Session.scalars()``, ``Session.scalar()``, or ``Session.execute()``), and
all ``sessionmaker()`` factories omit the removed 1.x ``autocommit`` keyword.

This AST-based regression guard runs in the backend pytest suite (and CI) using
only the Python standard library so any reintroduced ``.query(...)`` call or
``sessionmaker`` ``autocommit`` keyword argument under ``backend/app/``,
``backend/scripts/``, or ``backend/tests/`` fails CI immediately with exact
``file:line`` diagnostics.
"""

from __future__ import annotations

import ast
from collections.abc import Callable
from pathlib import Path

APP_ROOT = Path(__file__).resolve().parents[1] / "app"
SCRIPTS_ROOT = Path(__file__).resolve().parents[1] / "scripts"
TESTS_ROOT = Path(__file__).resolve().parents[1] / "tests"
_AUTOCOMMIT_KW = "autocommit"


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


def _is_sessionmaker_call(node: ast.Call) -> bool:
    """Return True if ``node`` invokes ``sessionmaker`` directly or as an attribute."""
    return (isinstance(node.func, ast.Name) and node.func.id == "sessionmaker") or (
        isinstance(node.func, ast.Attribute) and node.func.attr == "sessionmaker"
    )


def legacy_sessionmaker_autocommit(source: str) -> list[tuple[int, str]]:
    """Return sorted ``(line, expression)`` pairs for ``sessionmaker`` calls with ``autocommit``."""
    tree = ast.parse(source)
    findings: list[tuple[int, str]] = []
    for node in ast.walk(tree):
        if (
            isinstance(node, ast.Call)
            and _is_sessionmaker_call(node)
            and any(kw.arg == _AUTOCOMMIT_KW for kw in node.keywords)
        ):
            findings.append((getattr(node, "lineno", 0), ast.unparse(node)))
    return sorted(findings)


def scan_tree(
    root: Path,
    finder: Callable[[str], list[tuple[int, str]]] = legacy_session_queries,
) -> list[str]:
    """Scan every Python module under ``root`` and format ``relative_path:line: expr`` hits."""
    offenders: list[str] = []
    for path in sorted(root.rglob("*.py")):
        relative = path.relative_to(root).as_posix()
        for line, expression in finder(path.read_text(encoding="utf-8")):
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


def test_no_legacy_sessionmaker_autocommit_in_app():
    """Production modules under ``backend/app/`` must not pass ``autocommit`` to ``sessionmaker``."""
    offenders = scan_tree(APP_ROOT, legacy_sessionmaker_autocommit)
    assert not offenders, (
        "Deprecated SQLAlchemy 1.x sessionmaker 'autocommit' keyword found under backend/app/. "
        "Omit the autocommit argument in SQLAlchemy 2.0:\n  " + "\n  ".join(offenders)
    )


def test_no_legacy_sessionmaker_autocommit_in_scripts():
    """Scripts under ``backend/scripts/`` must not pass ``autocommit`` to ``sessionmaker``."""
    offenders = scan_tree(SCRIPTS_ROOT, legacy_sessionmaker_autocommit)
    assert not offenders, (
        "Deprecated SQLAlchemy 1.x sessionmaker 'autocommit' keyword found under backend/scripts/. "
        "Omit the autocommit argument in SQLAlchemy 2.0:\n  " + "\n  ".join(offenders)
    )


def test_no_legacy_sessionmaker_autocommit_in_tests():
    """Tests under ``backend/tests/`` must not pass ``autocommit`` to ``sessionmaker``."""
    offenders = scan_tree(TESTS_ROOT, legacy_sessionmaker_autocommit)
    assert not offenders, (
        "Deprecated SQLAlchemy 1.x sessionmaker 'autocommit' keyword found under backend/tests/. "
        "Omit the autocommit argument in SQLAlchemy 2.0:\n  " + "\n  ".join(offenders)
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


def test_guard_flags_legacy_sessionmaker_autocommit_calls():
    """Positive control: direct and attribute-qualified sessionmaker autocommit calls are flagged."""
    source = (
        "from sqlalchemy import orm\n"
        "from sqlalchemy.orm import sessionmaker\n"
        "def bad(engine):\n"
        f"    a = sessionmaker({_AUTOCOMMIT_KW}=False, autoflush=False, bind=engine)\n"
        f"    b = orm.sessionmaker(bind=engine, {_AUTOCOMMIT_KW}=False)\n"
        f"    c = sqlalchemy.orm.sessionmaker({_AUTOCOMMIT_KW}=True)\n"
        "    return a, b, c\n"
    )
    assert [line for line, _ in legacy_sessionmaker_autocommit(source)] == [4, 5, 6]


def test_guard_detects_reintroduced_sessionmaker_autocommit_in_file(tmp_path: Path):
    """Positive control: introducing sessionmaker autocommit in a file reports file:line."""
    module = tmp_path / "factory.py"
    module.write_text(
        "from sqlalchemy import orm\n"
        "from sqlalchemy.orm import sessionmaker\n"
        f"SessionA = sessionmaker({_AUTOCOMMIT_KW}=False, bind=engine)\n"
        f"SessionB = orm.sessionmaker({_AUTOCOMMIT_KW}=False, autoflush=False, bind=engine)\n",
        encoding="utf-8",
    )

    offenders = scan_tree(tmp_path, legacy_sessionmaker_autocommit)
    assert len(offenders) == 2
    assert offenders[0].startswith("factory.py:3:")
    assert f"sessionmaker({_AUTOCOMMIT_KW}=False, bind=engine)" in offenders[0]
    assert offenders[1].startswith("factory.py:4:")
    assert f"orm.sessionmaker({_AUTOCOMMIT_KW}=False" in offenders[1]


def test_guard_spares_valid_sessionmaker_and_unrelated_autocommit_calls():
    """Negative control: SQLAlchemy 2.0 sessionmaker and unrelated autocommit kwargs pass."""
    source = (
        "from sqlalchemy import orm\n"
        "from sqlalchemy.orm import sessionmaker\n"
        "def good(engine, connect):\n"
        "    a = sessionmaker(bind=engine, autoflush=False)\n"
        "    b = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)\n"
        "    c = orm.sessionmaker(bind=engine)\n"
        f"    d = connect(dsn='sqlite://', {_AUTOCOMMIT_KW}=False)\n"
        f"    e = engine.execution_options({_AUTOCOMMIT_KW}=True)\n"
        "    return a, b, c, d, e\n"
    )
    assert legacy_sessionmaker_autocommit(source) == []
