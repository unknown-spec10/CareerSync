"""Unit, regression, and benchmark tests for DB release and parallel storage reads in data export.

Covers:
- SQLAlchemy read transaction is released via ``db.rollback()`` before
  ``get_storage_client()`` or any storage read executes.
- Zero lazy SQL queries fire during the storage download or ZIP compression phases.
- Multi-file exports preserve deterministic ``included_files``, ``skipped_files``,
  ZIP member order, ``MAX_EXPORT_FILE_BYTES``, and ``MAX_EXPORT_ARCHIVE_BYTES`` even
  when storage reads complete out of order.
- In-flight storage reads are strictly capped at ``EXPORT_STORAGE_READ_WORKERS``.
- Bounded parallel storage reads reduce wall-clock latency compared to sequential
  reads while holding no database transaction during I/O.
"""

from __future__ import annotations

import json
import sys
import threading
import time
import zipfile
from datetime import timedelta
from pathlib import Path

import pytest
from sqlalchemy import create_engine, event
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from app import account_lifecycle  # noqa: E402
from app.account_lifecycle import (  # noqa: E402
    EXPORT_STORAGE_READ_WORKERS,
    build_user_data_export_archive,
)
from app.auth import get_password_hash  # noqa: E402
from app.core.storage import StorageObjectTooLarge  # noqa: E402
from app.core.time import utcnow  # noqa: E402
from app.db import Applicant, Base, Upload, User  # noqa: E402

engine = create_engine(
    "sqlite:///:memory:",
    connect_args={"check_same_thread": False},
    poolclass=StaticPool,
)
TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)


class _FakeStorage:
    """Thread-safe in-memory storage double with configurable per-key latency."""

    def __init__(
        self,
        objects: dict[str, bytes],
        *,
        delays: dict[str, float] | None = None,
        default_delay: float = 0.0,
        on_read=None,
    ) -> None:
        self._objects = dict(objects)
        self._delays = dict(delays or {})
        self._default_delay = default_delay
        self._on_read = on_read
        self._lock = threading.Lock()
        self.in_flight = 0
        self.peak_in_flight = 0
        self.read_keys: list[str] = []

    def read_bytes_limited(self, remote_path: str, max_bytes: int) -> bytes | None:
        with self._lock:
            self.in_flight += 1
            if self.in_flight > self.peak_in_flight:
                self.peak_in_flight = self.in_flight
            self.read_keys.append(remote_path)
        try:
            if self._on_read is not None:
                self._on_read(remote_path)
            delay = self._delays.get(remote_path, self._default_delay)
            if delay > 0:
                time.sleep(delay)
            data = self._objects.get(remote_path)
            if data is None:
                return None
            if len(data) > max_bytes:
                raise StorageObjectTooLarge(remote_path)
            return data
        finally:
            with self._lock:
                self.in_flight -= 1


@pytest.fixture()
def db_session(monkeypatch):
    Base.metadata.create_all(bind=engine)
    monkeypatch.setattr("app.config.settings.STORAGE_BACKEND", "gcs")
    db = TestingSessionLocal()
    try:
        yield db
    finally:
        db.close()
        Base.metadata.drop_all(bind=engine)


def _seed_user_with_files(
    db,
    *,
    uploads_spec: list[tuple[str, str]],
    avatar_key: str | None = "avatars/1/avatar.png",
) -> tuple[User, Applicant, list[Upload]]:
    user = User(
        email="export.perf@example.com",
        password_hash=get_password_hash("StrongPass123!"),
        role="student",
        name="Export Tester",
        is_active=True,
        is_verified=True,
    )
    db.add(user)
    db.commit()
    db.refresh(user)

    if avatar_key is not None:
        resolved_avatar = avatar_key.replace("avatars/1/", f"avatars/{user.id}/")
        user.profile_picture_url = resolved_avatar
        db.commit()
        db.refresh(user)

    applicant = Applicant(
        user_id=user.id,
        applicant_id=f"app_{user.id:032x}",
        display_name="Export Tester",
    )
    db.add(applicant)
    db.commit()
    db.refresh(applicant)

    base_time = utcnow()
    uploads: list[Upload] = []
    # Insert with descending created_at so uploads_spec[0] is first in query order.
    for idx, (file_name, storage_path) in enumerate(uploads_spec):
        up = Upload(
            applicant_id=applicant.id,
            file_name=file_name,
            file_type="resume",
            storage_path=storage_path,
            file_hash=f"hash-{idx}",
            is_primary=(idx == 0),
            created_at=base_time - timedelta(minutes=idx),
        )
        db.add(up)
        uploads.append(up)
    db.commit()
    for up in uploads:
        db.refresh(up)
    return user, applicant, uploads


def test_export_releases_db_transaction_before_storage_client_and_reads(db_session, monkeypatch):
    user, _, _ = _seed_user_with_files(
        db_session,
        uploads_spec=[
            ("resume_a.pdf", "resumes/a.pdf"),
            ("resume_b.pdf", "resumes/b.pdf"),
        ],
    )
    avatar_key = user.profile_picture_url
    assert avatar_key is not None

    events: list[tuple[str, bool]] = []
    original_rollback = db_session.rollback

    def _tracked_rollback():
        events.append(("rollback", db_session.in_transaction()))
        return original_rollback()

    monkeypatch.setattr(db_session, "rollback", _tracked_rollback)

    storage = _FakeStorage(
        {
            "resumes/a.pdf": b"%PDF-a",
            "resumes/b.pdf": b"%PDF-b",
            avatar_key: b"PNG-avatar",
        },
        on_read=lambda key: events.append((f"read:{key}", db_session.in_transaction())),
    )

    def _get_storage():
        events.append(("get_storage_client", db_session.in_transaction()))
        return storage

    monkeypatch.setattr(account_lifecycle, "get_storage_client", _get_storage)

    spooled, _ = build_user_data_export_archive(db_session, user)
    try:
        assert not db_session.in_transaction()
    finally:
        spooled.close()

    event_names = [name for name, _ in events]
    assert "rollback" in event_names
    assert "get_storage_client" in event_names
    rollback_idx = event_names.index("rollback")
    client_idx = event_names.index("get_storage_client")
    assert rollback_idx < client_idx

    # Transaction must be inactive at get_storage_client() and during every storage read.
    for name, in_tx in events[client_idx:]:
        assert in_tx is False, f"DB transaction still active during {name}"


def test_export_executes_zero_lazy_sql_queries_during_storage_and_zip_phase(
    db_session, monkeypatch
):
    user, _, _ = _seed_user_with_files(
        db_session,
        uploads_spec=[
            ("resume_1.pdf", "resumes/1.pdf"),
            ("resume_2.pdf", "resumes/2.pdf"),
        ],
    )
    avatar_key = user.profile_picture_url
    assert avatar_key is not None

    storage = _FakeStorage(
        {
            "resumes/1.pdf": b"%PDF-one",
            "resumes/2.pdf": b"%PDF-two",
            avatar_key: b"PNG-img",
        }
    )

    storage_phase_started = False
    queries_before_storage: list[str] = []
    queries_after_storage_start: list[str] = []

    def _before_cursor_execute(conn, cursor, statement, parameters, context, executemany):
        if storage_phase_started:
            queries_after_storage_start.append(statement)
        else:
            queries_before_storage.append(statement)

    def _get_storage():
        nonlocal storage_phase_started
        storage_phase_started = True
        return storage

    monkeypatch.setattr(account_lifecycle, "get_storage_client", _get_storage)
    event.listen(engine, "before_cursor_execute", _before_cursor_execute)
    try:
        spooled, _ = build_user_data_export_archive(db_session, user)
        try:
            with zipfile.ZipFile(spooled, "r") as zf:
                manifest = json.loads(zf.read("manifest.json"))
                assert manifest["email"] == "export.perf@example.com"
                assert manifest["total_binary_bytes"] == len(b"%PDF-one") + len(b"%PDF-two") + len(
                    b"PNG-img"
                )
        finally:
            spooled.close()
    finally:
        event.remove(engine, "before_cursor_execute", _before_cursor_execute)

    assert len(queries_before_storage) > 0
    assert queries_after_storage_start == [], (
        f"Unexpected lazy SQL queries fired after DB release: {queries_after_storage_start}"
    )


def test_export_multi_file_deterministic_ordering_and_archive_budget(db_session, monkeypatch):
    user, _, uploads = _seed_user_with_files(
        db_session,
        uploads_spec=[
            ("r1_valid.pdf", "resumes/r1.pdf"),
            ("r2_missing.pdf", "resumes/r2_missing.pdf"),
            ("r3_oversized.pdf", "resumes/r3_oversized.pdf"),
            ("r4_valid_fast.pdf", "resumes/r4.pdf"),
            ("r5_over_budget.pdf", "resumes/r5.pdf"),
        ],
    )
    avatar_key = user.profile_picture_url
    assert avatar_key is not None

    # r1 is slower than r4 so r4 finishes first in parallel; output must still preserve
    # deterministic order (r1 before r4, skips in exact upload order, avatar last).
    storage = _FakeStorage(
        {
            "resumes/r1.pdf": b"A" * 20,
            "resumes/r3_oversized.pdf": b"X" * 35,
            "resumes/r4.pdf": b"B" * 20,
            "resumes/r5.pdf": b"C" * 20,
            avatar_key: b"P" * 5,
        },
        delays={
            "resumes/r1.pdf": 0.06,
            "resumes/r4.pdf": 0.005,
        },
    )
    monkeypatch.setattr(account_lifecycle, "get_storage_client", lambda: storage)
    monkeypatch.setattr(account_lifecycle, "MAX_EXPORT_FILE_BYTES", 30)
    monkeypatch.setattr(account_lifecycle, "MAX_EXPORT_ARCHIVE_BYTES", 45)

    spooled, _ = build_user_data_export_archive(db_session, user)
    try:
        with zipfile.ZipFile(spooled, "r") as zf:
            manifest = json.loads(zf.read("manifest.json"))
            names = zf.namelist()
            assert zf.read(f"files/resumes/{uploads[0].id}_r1_valid.pdf") == b"A" * 20
            assert zf.read(f"files/resumes/{uploads[3].id}_r4_valid_fast.pdf") == b"B" * 20
            assert zf.read("files/avatar/avatar.png") == b"P" * 5
    finally:
        spooled.close()

    expected_binary_included = [
        f"files/resumes/{uploads[0].id}_r1_valid.pdf",
        f"files/resumes/{uploads[3].id}_r4_valid_fast.pdf",
        "files/avatar/avatar.png",
    ]
    binary_included = [p for p in manifest["included_files"] if p.startswith("files/")]
    assert binary_included == expected_binary_included
    assert [p for p in names if p.startswith("files/")] == expected_binary_included

    assert manifest["skipped_files"] == [
        {"file": "r2_missing.pdf", "reason": "not_found"},
        {"file": "r3_oversized.pdf", "reason": "file_too_large"},
        {"file": "r5_over_budget.pdf", "reason": "archive_limit"},
    ]
    assert manifest["total_binary_bytes"] == 45


def test_export_bounds_concurrent_storage_reads_to_worker_cap(db_session, monkeypatch):
    uploads_spec = [(f"resume_{i}.pdf", f"resumes/r{i}.pdf") for i in range(8)]
    user, _, _ = _seed_user_with_files(db_session, uploads_spec=uploads_spec)
    avatar_key = user.profile_picture_url
    assert avatar_key is not None

    objects = {f"resumes/r{i}.pdf": f"payload-{i}".encode() for i in range(8)}
    objects[avatar_key] = b"avatar-bytes"
    storage = _FakeStorage(objects, default_delay=0.03)
    monkeypatch.setattr(account_lifecycle, "get_storage_client", lambda: storage)

    spooled, _ = build_user_data_export_archive(db_session, user)
    try:
        with zipfile.ZipFile(spooled, "r") as zf:
            manifest = json.loads(zf.read("manifest.json"))
    finally:
        spooled.close()

    assert len(storage.read_keys) == 9
    assert 2 <= storage.peak_in_flight <= EXPORT_STORAGE_READ_WORKERS
    assert manifest["skipped_files"] == []


def test_export_handles_unavailable_storage_client_after_releasing_db(db_session, monkeypatch):
    user, _, _ = _seed_user_with_files(
        db_session,
        uploads_spec=[("resume_1.pdf", "resumes/1.pdf")],
    )
    in_tx_when_storage_called: list[bool] = []

    def _broken_storage():
        in_tx_when_storage_called.append(db_session.in_transaction())
        raise RuntimeError("GCS unavailable")

    monkeypatch.setattr(account_lifecycle, "get_storage_client", _broken_storage)

    spooled, _ = build_user_data_export_archive(db_session, user)
    try:
        with zipfile.ZipFile(spooled, "r") as zf:
            manifest = json.loads(zf.read("manifest.json"))
            assert "account.json" in zf.namelist()
    finally:
        spooled.close()

    assert in_tx_when_storage_called == [False]
    assert manifest["total_binary_bytes"] == 0
    assert manifest["skipped_files"] == []


def test_export_parallel_storage_reads_faster_than_sequential_with_zero_db_hold_time(
    db_session, monkeypatch
):
    uploads_spec = [(f"resume_{i}.pdf", f"resumes/r{i}.pdf") for i in range(6)]
    user, _, _ = _seed_user_with_files(db_session, uploads_spec=uploads_spec)
    avatar_key = user.profile_picture_url
    assert avatar_key is not None

    objects = {f"resumes/r{i}.pdf": f"resume-data-{i}".encode() for i in range(6)}
    objects[avatar_key] = b"avatar-data"

    def _run_with_workers(workers: int) -> tuple[float, dict, list[bool]]:
        db_in_tx_during_io: list[bool] = []
        storage = _FakeStorage(
            objects,
            default_delay=0.05,
            on_read=lambda _key: db_in_tx_during_io.append(db_session.in_transaction()),
        )
        monkeypatch.setattr(account_lifecycle, "get_storage_client", lambda: storage)
        monkeypatch.setattr(account_lifecycle, "EXPORT_STORAGE_READ_WORKERS", workers)

        start = time.perf_counter()
        spooled, _ = build_user_data_export_archive(db_session, user)
        elapsed = time.perf_counter() - start
        try:
            with zipfile.ZipFile(spooled, "r") as zf:
                manifest = json.loads(zf.read("manifest.json"))
        finally:
            spooled.close()
        return elapsed, manifest, db_in_tx_during_io

    seq_elapsed, seq_manifest, seq_db_states = _run_with_workers(1)
    par_elapsed, par_manifest, par_db_states = _run_with_workers(4)

    assert seq_db_states == [False] * 7
    assert par_db_states == [False] * 7
    assert par_elapsed < seq_elapsed * 0.7, (
        f"Expected parallel ({par_elapsed:.3f}s) to be faster than sequential ({seq_elapsed:.3f}s)"
    )
    assert par_manifest["included_files"] == seq_manifest["included_files"]
    assert par_manifest["skipped_files"] == seq_manifest["skipped_files"]
    assert par_manifest["total_binary_bytes"] == seq_manifest["total_binary_bytes"]


def test_export_reports_worker_read_errors_distinct_from_missing_objects(db_session, monkeypatch):
    """Unexpected storage read failures surface as read_error, not not_found."""
    user, uploads, _ = _seed_user_with_files(
        db_session,
        uploads_spec=[("resume_1.pdf", "resumes/1.pdf")],
        avatar_key=None,
    )

    class _RaisingStorage:
        def read_bytes_limited(self, remote_path: str, max_bytes: int):
            raise RuntimeError("GCS timeout")

    monkeypatch.setattr(account_lifecycle, "get_storage_client", lambda: _RaisingStorage())

    spooled, _ = build_user_data_export_archive(db_session, user)
    try:
        with zipfile.ZipFile(spooled, "r") as zf:
            manifest = json.loads(zf.read("manifest.json"))
    finally:
        spooled.close()

    assert manifest["skipped_files"] == [{"file": "resume_1.pdf", "reason": "read_error"}]
    assert manifest["total_binary_bytes"] == 0
