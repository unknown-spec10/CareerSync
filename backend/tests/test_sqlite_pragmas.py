"""SQLite per-connection settings, including the Litestream checkpoint rule.

``wal_autocheckpoint=0`` is only correct while Litestream is replicating: the
replicator owns checkpoints. Left at SQLite's default, a plain local ``uvicorn``
run keeps a bounded WAL instead of letting it grow without a consumer. The gate
is the presence of ``LITESTREAM_REPLICA_URL``, which the Cloud Run deploy sets
and a local shell normally does not.
"""
from __future__ import annotations

import sqlite3
from pathlib import Path

import pytest

from app.db.helpers import _apply_sqlite_pragmas


def _read(db_path: Path, monkeypatch, replica: str | None) -> dict[str, object]:
    if replica is None:
        monkeypatch.delenv("LITESTREAM_REPLICA_URL", raising=False)
    else:
        monkeypatch.setenv("LITESTREAM_REPLICA_URL", replica)

    connection = sqlite3.connect(db_path)
    try:
        _apply_sqlite_pragmas(connection)
        return {
            name: connection.execute(f"PRAGMA {name}").fetchone()[0]
            for name in (
                "journal_mode",
                "synchronous",
                "foreign_keys",
                "busy_timeout",
                "temp_store",
                "wal_autocheckpoint",
            )
        }
    finally:
        connection.close()


def test_local_defaults_keep_autocheckpoint_enabled(tmp_path, monkeypatch):
    values = _read(tmp_path / "local.db", monkeypatch, replica=None)

    assert values["journal_mode"] == "wal"
    assert values["synchronous"] == 1  # NORMAL
    assert values["foreign_keys"] == 1
    assert values["busy_timeout"] == 10_000
    assert values["temp_store"] == 2  # MEMORY
    # SQLite's default; local dev has no replicator to drain a growing WAL.
    assert values["wal_autocheckpoint"] == 1000


def test_litestream_profile_disables_autocheckpoint(tmp_path, monkeypatch):
    values = _read(
        tmp_path / "replicated.db",
        monkeypatch,
        replica="gcs://careersync-demo-uploads/sqlite",
    )

    assert values["journal_mode"] == "wal"
    assert values["wal_autocheckpoint"] == 0
