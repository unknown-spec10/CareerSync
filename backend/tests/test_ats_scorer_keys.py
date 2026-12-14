"""Regression tests for the ATS scorer's input contract and market baseline.

Two silent defects motivated these:

* the scorer read ``exp["description"]`` and ``proj["link"]``, but the parser writes
  ``responsibilities`` and ``url`` — so every real resume scored 0 experience depth and lost
  formatting points for "missing" project links that were present;
* it called ``_market_top_skills(db)``, a function that did not exist, inside a ``try/except``
  that swallowed the NameError and substituted a hardcoded nine-skill list.

The tests pin both ends of the contract so a future rename in ``extractors.py`` cannot make
the scorecard quietly wrong again.
"""

from __future__ import annotations

import datetime

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from app.core.time import utcnow
from app.resume.ats_scorer import (
    _MARKET_SKILL_CACHE,
    _as_text,
    _calculate_completeness,
    _calculate_contact_info,
    _calculate_formatting,
    _experience_text,
    _keyword_matches,
    _market_top_skills,
    _project_link,
    score_resume,
)

CAREER_KEYS = ("company", "title", "start_date", "end_date")


def _experience(**overrides):
    entry = {"company": "Acme", "title": "Engineer", "start_date": "2021", "end_date": "2023"}
    entry.update(overrides)
    return entry


def _resume(experience=None, projects=None, skills=None):
    return {
        "skills": skills if skills is not None else [{"name": "Python"}],
        "experience": experience if experience is not None else [],
        "projects": projects if projects is not None else [],
        "education": [{"institution": "U", "degree": "BSc", "year": "2022"}],
        "contact": {"name": "A", "email": "a@b.co", "phone": "1"},
    }


# --------------------------------------------------------------- key tolerance


def test_experience_text_reads_both_keys():
    assert _experience_text({"responsibilities": "built things"}) == "built things"
    assert _experience_text({"description": "built things"}) == "built things"
    assert _experience_text({"responsibilities": "", "description": "fallback"}) == "fallback"
    assert _experience_text({}) == ""
    assert _experience_text("not-a-dict") == ""


def test_project_link_reads_both_keys():
    assert _project_link({"url": "https://x"}) == "https://x"
    assert _project_link({"link": "https://x"}) == "https://x"
    assert _project_link({}) == ""


def test_project_link_tolerates_list_valued_links():
    assert _project_link({"url": ["https://x"]}) == "https://x"
    assert _project_link({"link": ["", "https://y"]}) == "https://y"


def test_parser_shaped_experience_scores_depth():
    """The parser writes ``responsibilities``; a quantified role must score full depth."""
    text = "Built the API serving 20000 users and cut latency 40%"
    parsed = _resume(experience=[_experience(responsibilities=text)])
    assert score_resume(parsed)["breakdown"]["experience_depth"] == 100


def test_both_experience_keys_score_identically():
    text = "Built the API serving 20000 users and cut latency 40%"
    via_parser = score_resume(_resume(experience=[_experience(responsibilities=text)]))
    via_legacy = score_resume(_resume(experience=[_experience(description=text)]))
    assert via_parser["breakdown"] == via_legacy["breakdown"]


# ------------------------------------------------- parsed text shapes (list-valued)


def test_as_text_handles_every_shape_the_parser_writes():
    assert _as_text("built things") == "built things"
    assert _as_text(["built things", "cut latency"]) == "built things cut latency"
    assert _as_text(("built things", "cut latency")) == "built things cut latency"
    assert _as_text({"bullets": ["built things"], "note": None}) == "built things"
    assert _as_text(None) == ""
    assert _as_text(["", "  ", "kept"]) == "kept"
    assert _as_text(42) == "42"


def test_list_valued_responsibilities_are_scored_as_text():
    """``extractors.extract_experience`` writes ``responsibilities`` as a list of bullets."""
    parsed = _resume(
        experience=[
            _experience(
                responsibilities=["Built the API serving 20000 users", "cut latency 40%"],
            )
        ]
    )
    assert score_resume(parsed)["breakdown"]["experience_depth"] == 100


def test_list_valued_description_scores_identically_to_the_same_string():
    items = ["Built the API serving 20000 users", "cut latency 40%"]
    as_list = _resume(experience=[_experience(description=items)])
    as_text = _resume(experience=[_experience(description=" ".join(items))])
    assert score_resume(as_list)["breakdown"] == score_resume(as_text)["breakdown"]


def test_mixed_list_and_string_entries_both_contribute():
    parsed = _resume(
        experience=[
            _experience(responsibilities=["Shipped 3 services"]),
            _experience(description="Managed 12 engineers"),
        ]
    )
    assert score_resume(parsed)["breakdown"]["experience_depth"] == 100


def test_project_url_is_not_penalised_as_a_missing_link():
    """A project with ``url`` (what the parser writes) must not lose the formatting points."""
    with_url = _resume(projects=[{"name": "Tool", "url": "https://github.com/x/y"}])
    with_link = _resume(projects=[{"name": "Tool", "link": "https://github.com/x/y"}])
    assert (
        score_resume(with_url)["breakdown"]["formatting"]
        == score_resume(with_link)["breakdown"]["formatting"]
    )


def test_project_without_any_link_is_penalised():
    plain = _resume(projects=[{"name": "Tool"}])
    linked = _resume(projects=[{"name": "Tool", "url": "https://github.com/x/y"}])
    assert (
        score_resume(plain)["breakdown"]["formatting"]
        < score_resume(linked)["breakdown"]["formatting"]
    )


# --------------------------------------------------------------- market baseline


@pytest.fixture()
def job_db():
    """A private in-memory database, so these rows never leak into other suites."""
    from app.db import Base, Employer, Job  # imported late: needs the configured engine

    engine = create_engine("sqlite://", future=True)
    Base.metadata.create_all(bind=engine)
    session = sessionmaker(bind=engine, future=True)()
    employer = Employer(company_name="Acme")
    session.add(employer)
    session.commit()
    session.refresh(employer)

    def add_job(skills, status="approved", days=30):
        session.add(
            Job(
                employer_id=employer.id,
                title="Role",
                description="d",
                required_skills=skills,
                status=status,
                expires_at=utcnow() + datetime.timedelta(days=days),
            )
        )
        session.commit()

    add_job([{"name": "Python"}, {"name": "SQL"}, {"name": "React"}])
    add_job([{"name": "Python"}, {"name": "Docker"}])
    add_job([{"name": "Python"}])
    # Excluded by the visibility predicate: not approved, and expired.
    add_job([{"name": "Excluded"}], status="pending")
    add_job([{"name": "Excluded"}], days=-1)

    _MARKET_SKILL_CACHE.clear()
    try:
        yield session, add_job
    finally:
        _MARKET_SKILL_CACHE.clear()
        session.close()
        engine.dispose()


def test_market_baseline_ranks_by_frequency_across_visible_jobs(job_db):
    session, _ = job_db
    assert _market_top_skills(session) == ["python", "sql", "react", "docker"]
    assert "excluded" not in _market_top_skills(session)


def test_market_baseline_respects_the_limit(job_db):
    session, _ = job_db
    assert len(_market_top_skills(session, limit=2)) == 2


def test_market_baseline_is_cached_then_rebuilt_after_expiry(job_db, monkeypatch):
    session, add_job = job_db
    first = _market_top_skills(session)
    add_job([{"name": "Rust"}, {"name": "Rust"}, {"name": "Rust"}, {"name": "Rust"}])
    assert _market_top_skills(session) == first, "expected the cached ranking"

    import app.resume.ats_scorer as scorer

    monkeypatch.setattr(scorer, "_MARKET_SKILL_TTL_SECONDS", -1)  # force expiry
    assert _market_top_skills(session)[0] == "rust"


def test_market_baseline_empty_database_returns_nothing():
    """No visible jobs -> empty baseline, and the caller falls back to its static list."""
    from app.db import Base, SessionLocal  # noqa: F401

    engine = create_engine("sqlite://", future=True)
    Base.metadata.create_all(bind=engine)
    session = sessionmaker(bind=engine, future=True)()
    _MARKET_SKILL_CACHE.clear()
    try:
        assert _market_top_skills(session) == []
    finally:
        _MARKET_SKILL_CACHE.clear()
        session.close()
        engine.dispose()


# ------------------------------------------------------- keyword match boundaries


def test_short_skill_tokens_never_match_inside_a_longer_word():
    """The substring bug credited "Go" to Django and "Git" to digital logic."""
    assert not _keyword_matches("go", "django")
    assert not _keyword_matches("git", "digital logic")
    assert not _keyword_matches("r", "react")
    assert not _keyword_matches("go", "golang")
    # Exact matches (including punctuation-normalised ones) still count.
    assert _keyword_matches("go", "Go")
    assert _keyword_matches("node.js", "Node.js")
    assert _keyword_matches("machine learning", "Machine Learning Engineer")


def test_keyword_score_does_not_credit_django_for_go():
    django = score_resume(
        _resume(skills=[{"name": "Django"}, {"name": "Python"}]),
        job_skills=[{"name": "Go"}, {"name": "Python"}],
    )
    assert django["breakdown"]["keyword_match"] == 50
    exact = score_resume(
        _resume(skills=[{"name": "Go"}, {"name": "Python"}]),
        job_skills=[{"name": "Go"}, {"name": "Python"}],
    )
    assert exact["breakdown"]["keyword_match"] == 100


def test_market_baseline_failure_is_logged_then_falls_back(monkeypatch, caplog):
    import logging

    import app.resume.ats_scorer as scorer

    def boom(db):
        raise RuntimeError("database is down")

    monkeypatch.setattr(scorer, "_market_top_skills", boom)
    with caplog.at_level(logging.WARNING, logger=scorer.__name__):
        result = score_resume(_resume(skills=[{"name": "Python"}]), db=object())
    assert any(
        "Market baseline query failed" in record.getMessage() for record in caplog.records
    ), "a failed baseline query must be logged before the static fallback"
    assert result["breakdown"]["keyword_match"] > 0


# ------------------------------------------------------- completeness / contact


def test_completeness_credits_a_summary_key():
    without = _calculate_completeness(_resume())[0]
    with_summary = _calculate_completeness({**_resume(), "summary": "Senior engineer."})[0]
    assert with_summary == without + 25


def test_contact_info_does_not_treat_digital_as_a_social_link():
    personal = {"name": "Digital Native", "email": "a@b.co", "phone": "1", "location": "Pune"}
    parsed = {"personal": personal, "skills": [], "experience": [], "education": []}
    assert _calculate_contact_info(parsed)[0] == 80  # email + phone + location only

    personal["github_url"] = "https://github.com/native"
    assert _calculate_contact_info(parsed)[0] == 100

    del personal["github_url"]
    parsed["summary"] = "Work is visible at https://github.com/native"
    assert _calculate_contact_info(parsed)[0] == 100

    parsed["summary"] = "A legitimate engineer with no online profile"
    assert _calculate_contact_info(parsed)[0] == 80


# ------------------------------------------------------------- formatting bullets


def test_hyphenated_prose_is_not_a_bullet_and_keeps_the_long_block_penalty():
    """A hyphen inside prose must not turn a dense paragraph into a clean list."""
    prose = " ".join(["We ran a post-mortem after each release and shared notes"] * 12)
    assert len(prose.split()) > 100
    parsed = _resume(experience=[_experience(responsibilities=prose)])

    score, suggestions = _calculate_formatting(parsed)

    assert score == 80, "dense prose with 'post-mortem' must still lose 20 points"
    assert any("dense paragraphs" in suggestion for suggestion in suggestions)
    assert score_resume(parsed)["breakdown"]["formatting"] == 80


def test_line_leading_bullets_still_count_as_clean_lists():
    """The fix must keep recognising real bullets, including in long entries."""
    bullets = "\n".join(["- Delivered a service handling 20000 users"] * 12)
    parsed = _resume(experience=[_experience(responsibilities=bullets)])

    score, suggestions = _calculate_formatting(parsed)

    assert score == 100
    assert suggestions == []
