"""The unrecognised-skills curation queue is a database table, not a JSONL file.

The old file lived under ``backend/data/``; the image is read-only there and
``/tmp`` dies with the instance, so Cloud Run silently lost rows. The parser now
returns the names and ``persist_parse_result`` records them in
``unrecognized_skills_queue`` inside a savepoint, so a curation failure cannot
fail a parse.
"""
from __future__ import annotations

import importlib.util
import sys
from pathlib import Path

from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.db import (
    Applicant,
    Base,
    LLMParsedRecord,
    UnrecognizedSkillQueue,
)
from app.resume import review_queue
from app.resume.uploads import persist_parse_result

BACKEND_ROOT = Path(__file__).resolve().parents[1]


def _session():
    engine = create_engine(
        "sqlite:///:memory:",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(engine)
    return sessionmaker(bind=engine)()


def test_record_upserts_and_counts_repeat_sightings():
    db = _session()
    try:
        assert review_queue.record_unrecognized(
            db, "app_x", ["Rust", "Rust", "K8s"]
        ) == 2
        db.commit()

        rows = {
            row.skill_normalized: row
            for row in db.query(UnrecognizedSkillQueue).all()
        }
        assert set(rows) == {"rust", "k8s"}
        assert rows["rust"].seen_count == 1
        assert rows["k8s"].seen_count == 1

        assert review_queue.record_unrecognized(db, "app_x", ["Rust"]) == 1
        db.commit()
        db.refresh(rows["rust"])
        assert rows["rust"].seen_count == 2
    finally:
        db.close()


def test_legacy_dict_skill_shape_uses_the_name():
    db = _session()
    try:
        review_queue.record_unrecognized(
            db, "app_x", [{"name": "Rust", "raw": "Rust "}]
        )
        db.commit()
        row = db.query(UnrecognizedSkillQueue).one()
        assert row.skill_normalized == "rust"
        assert row.raw_example == "Rust"
    finally:
        db.close()


def test_persist_parse_result_records_the_queue():
    db = _session()
    try:
        applicant = Applicant(applicant_id="app_queue", display_name="Queue")
        db.add(applicant)
        db.commit()

        persist_parse_result(
            applicant,
            {
                "normalized": {"personal": {}},
                "parse_status": "accepted",
                "unrecognized_skills": ["Rust", "K8s"],
            },
            db,
        )

        names = {
            row.skill_normalized
            for row in db.query(UnrecognizedSkillQueue).all()
        }
        assert names == {"rust", "k8s"}
        assert db.query(LLMParsedRecord).filter_by(applicant_id=applicant.id).one()
    finally:
        db.close()


def test_offline_curator_reads_the_same_table():
    db = _session()
    try:
        review_queue.record_unrecognized(db, "app_x", ["Rust", "K8s"])
        db.commit()

        script = BACKEND_ROOT / "scripts" / "expand_unrecognized_skills.py"
        spec = importlib.util.spec_from_file_location(
            "expand_unrecognized_skills_under_test", script
        )
        assert spec and spec.loader
        module = importlib.util.module_from_spec(spec)
        sys.modules[spec.name] = module
        spec.loader.exec_module(module)

        assert module.read_queue(db) == ["k8s", "rust"]
    finally:
        db.close()
