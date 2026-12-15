"""`normalized` is a contract; `profile_view` is its only reader.

The rule-based parser emits exactly `personal, education, experience, skills, projects,
certifications, awards, languages_spoken, publications, volunteer, jee_rank`. Four consumers
instead asked for `target_role`, `objective.target_role`, `total_experience`,
`work_experience_years`, `experience_years`, `desired_role`, `work_experience` and
`projects[].title` — none of which exist. The consequence was not a crash: **every candidate
was scored "junior" and every target role defaulted to "Software Developer"**, whatever the
resume said.

These tests pin the accessor and the derived values, and check that the consumers agree with it.
"""

from __future__ import annotations

import datetime
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from app.resume import profile_view  # noqa: E402

FIXED_NOW = datetime.date(2025, 1, 1)


def _record(**normalized):
    """A parser-shaped record: the exact sections `rule_parser` writes, nothing else."""
    base = {
        "personal": {"name": "Ada Lovelace"},
        "education": [{"institution": "University", "degree": "BSc", "year": "2018"}],
        "experience": [],
        "skills": [],
        "projects": [],
        "certifications": [],
        "awards": [],
        "languages_spoken": [],
        "publications": [],
        "volunteer": [],
        "jee_rank": None,
    }
    base.update(normalized)
    return base


def _role(**overrides):
    role = {
        "company": "Acme",
        "title": "Software Engineer",
        "start_date": "2019-01",
        "end_date": "2024-01",
        "responsibilities": "built things",
    }
    role.update(overrides)
    return role


# --------------------------------------------------------------- shape tolerance


def test_skills_accept_dicts_strings_and_junk():
    record = _record(
        skills=[
            {"name": "Python"},
            "SQL",
            {"name": "python"},
            {"nope": 1},
            "",
            None,
            {"name": " React "},
        ]
    )
    assert profile_view.skills(record) == ["Python", "SQL", "React"]


def test_accessors_tolerate_missing_and_wrong_types():
    assert profile_view.skills({}) == []
    assert profile_view.experience({"experience": "not-a-list"}) == []
    assert profile_view.normalized_of(None) == {}
    assert profile_view.target_role(None) == "General"
    assert profile_view.years_experience(None) == 0.0
    assert profile_view.experience_level(None) == "junior"


def test_it_accepts_an_orm_record():
    """Real callers pass an `LLMParsedRecord`, not a dict."""

    class Record:
        normalized = _record(experience=[_role()])

    assert profile_view.target_role(Record()) == "Software Engineer"
    assert profile_view.years_experience(Record(), now=FIXED_NOW) == 5.0


# --------------------------------------------------------------- target role


def test_target_role_falls_back_to_the_most_recent_title():
    record = _record(
        experience=[
            _role(company="New", title="Senior Backend Engineer"),
            _role(company="Old", title="Junior Developer"),
        ]
    )
    # Roles are classified into the closed taxonomy; the employer/title text is
    # never returned to a prompt builder.
    assert profile_view.target_role(record) == "Backend Developer"


def test_an_explicit_target_role_wins():
    record = _record(target_role="Data Scientist", experience=[_role()])
    assert profile_view.target_role(record) == "Data Scientist"


def test_target_role_defaults_to_general_when_nothing_is_known():
    assert profile_view.target_role(_record()) == "General"


# --------------------------------------------------------------- experience years


@pytest.mark.parametrize(
    "start,end,expected",
    [
        ("2019-01", "2024-01", 5.0),  # exactly five years
        ("2018-01", "2020-01", 2.0),  # exactly two
        ("2020-01", "2020-07", 0.5),  # six months
        ("2020", "2020", 0.9),  # a single year reads as Jan–Dec
        ("May 2021", "May 2023", 2.0),  # month names
    ],
)
def test_years_experience_from_dates(start, end, expected):
    record = _record(experience=[_role(start_date=start, end_date=end)])
    assert profile_view.years_experience(record, now=FIXED_NOW) == expected


def test_open_ended_roles_run_to_today():
    record = _record(experience=[_role(start_date="2024-01", end_date="Present")])
    assert profile_view.years_experience(record, now=FIXED_NOW) == 1.0


def test_roles_are_summed():
    record = _record(
        experience=[
            _role(start_date="2016-01", end_date="2018-01"),
            _role(start_date="2020-01", end_date="2022-01"),
        ]
    )
    assert profile_view.years_experience(record, now=FIXED_NOW) == 4.0


def test_an_explicit_numeric_field_wins_over_dates():
    record = _record(total_experience="6 years", experience=[_role()])
    assert profile_view.years_experience(record, now=FIXED_NOW) == 6.0


# --------------------------------------------------------------- seniority band


@pytest.mark.parametrize(
    "years,level",
    [
        (0, "junior"),
        (1.9, "junior"),
        (2.0, "mid-level"),
        (4.9, "mid-level"),
        (5.0, "senior"),
        (12.0, "senior"),
    ],
)
def test_experience_level_bands(years, level):
    record = _record(total_experience=years)
    assert profile_view.experience_level(record) == level


def test_an_undated_resume_is_junior_not_an_error():
    record = _record(experience=[{"company": "Acme", "title": "Dev"}])
    assert profile_view.years_experience(record) == 0.0
    assert profile_view.experience_level(record) == "junior"


# --------------------------------------------------------------- consumers agree


def test_summary_fields_bundles_everything_prompt_builders_ask_for():
    record = _record(
        skills=[{"name": "Python"}],
        projects=[{"name": "Compiler", "url": "https://x"}],
        experience=[_role(company="Acme", title="Backend Engineer")],
    )
    fields = profile_view.summary_fields(record)
    assert fields["name"] == "Ada Lovelace"
    assert fields["target_role"] == "Backend Developer"
    assert fields["skills"] == ["Python"]
    assert fields["projects"] == ["Compiler"]
    assert fields["work_experience"] == ["Acme — Backend Engineer"]
    assert fields["experience_level"] == "senior"


def test_summary_fields_is_the_prompt_context_shape():
    """`summary_fields` is the prompt builders' input (AI Guru, learning);
    it must read the accessor, not guess keys. (The retired interview
    session-context builder used the same accessor; this pins the survivor.)"""
    record = _record(
        experience=[_role(company="Acme", title="Platform Engineer")],
        projects=[{"name": "Compiler"}],
    )

    context = profile_view.summary_fields(record)

    assert context["target_role"] == "General"  # "Platform Engineer" is outside the taxonomy
    assert context["experience_years"] == 5.0
    assert context["projects"] == ["Compiler"]
    assert context["work_experience"] == ["Acme — Platform Engineer"]
    assert isinstance(context["education"], list)
