"""The single accessor for ``normalized`` — the parser's structured resume output.

``normalized`` is the boundary between `backend/app/resume/` and every consumer, but nothing
declares its shape, so each consumer guessed a different set of key names. The rule-based
parser writes exactly:

    personal, education, experience, skills, projects, certifications, awards,
    languages_spoken, publications, volunteer, jee_rank

Readers were asking for ``target_role``, ``objective.target_role``, ``total_experience``,
``work_experience_years``, ``experience_years``, ``desired_role`` and ``work_experience``, and
for ``projects[].title`` rather than ``projects[].name``. None of those exist, so every
candidate scored as ``"junior"`` and every target role silently defaulted to
"Software Developer", regardless of the resume.

Everything that needs a field from ``normalized`` should call this module. When the parser
adds a section, add the accessor here — not an inline ``.get()`` in each caller.

Accepts the normalized dict itself, an ``LLMParsedRecord`` (anything with a ``.normalized``
attribute) or an ORM ``Applicant`` (anything with a ``.parsed_record``), so no caller has to
unwrap the record by hand.
"""

from __future__ import annotations

import datetime
import re
from typing import Any

from ..core.role_taxonomy import DEFAULT_ROLE, resolve_role

# A resume with no dated experience is "junior"; the bands match what the interview and
# learning-path prompts already assumed before this module existed.
_JUNIOR_MAX_YEARS = 2.0
_MID_MAX_YEARS = 5.0

_MONTHS = {
    "jan": 1,
    "feb": 2,
    "mar": 3,
    "apr": 4,
    "may": 5,
    "jun": 6,
    "jul": 7,
    "aug": 8,
    "sep": 9,
    "sept": 9,
    "oct": 10,
    "nov": 11,
    "dec": 12,
}
_OPEN_ENDED = {"present", "current", "now", "ongoing", "today", ""}


def normalized_of(record: Any) -> dict[str, Any]:
    """Return the normalized dict from a record, an applicant row or a dict; never None."""
    if record is None:
        return {}
    if isinstance(record, dict):
        inner = record.get("normalized")
        return inner if isinstance(inner, dict) else record
    parsed = getattr(record, "parsed_record", None)
    source = parsed if parsed is not None else record
    normalized = getattr(source, "normalized", None)
    return normalized if isinstance(normalized, dict) else {}


def personal(record: Any) -> dict[str, Any]:
    """The ``personal`` block, tolerating the legacy ``personal_info`` key.

    The rule-based parser writes ``personal``; older rows wrote ``personal_info``. Preferring
    one and falling back to the other is this module's job, not every consumer's.
    """
    normalized = normalized_of(record)
    for key in ("personal", "personal_info"):
        value = normalized.get(key)
        if isinstance(value, dict) and value:
            return value
    return {}


def _entries(record: Any, key: str) -> list[dict]:
    value = normalized_of(record).get(key)
    if not isinstance(value, list):
        return []
    return [entry for entry in value if isinstance(entry, dict)]


def skill_entries(record: Any) -> list[Any]:
    """The raw ``skills`` list: dicts, strings and junk preserved; always a list.

    The single place that knows the key name. Consumers that need the original entries (the
    profile API serializer, embedding payloads) call this; consumers that need names call
    :func:`skills`.
    """
    value = normalized_of(record).get("skills")
    return list(value) if isinstance(value, list) else []


def skill_names(entries: Any) -> list[str]:
    """Skill names from a raw skill list, in resume order; unusable entries are dropped.

    The single place that knows a skill entry is either ``{"name": ...}`` or a bare string.
    De-duplication is a policy of :func:`skills`, not of this helper.
    """
    names: list[str] = []
    for entry in entries or []:
        if entry is None:
            continue
        name = entry.get("name", "") if isinstance(entry, dict) else str(entry)
        name = str(name or "").strip()
        if name:
            names.append(name)
    return names


def skills(record: Any) -> list[str]:
    """Skill names, in resume order, deduplicated (case-insensitive)."""
    names: list[str] = []
    seen = set()
    for name in skill_names(skill_entries(record)):
        if name.lower() not in seen:
            seen.add(name.lower())
            names.append(name)
    return names


def default_job_preferences() -> dict[str, Any]:
    """Empty job preferences payload with canonical keys."""
    return {
        "target_roles": [],
        "preferred_locations": [],
        "work_types": [],
        "experience_tiers": [],
        "visa_sponsorship": False,
        "min_salary": None,
    }


def _clean_str_list(values: Any) -> list[str]:
    if not isinstance(values, list):
        return []
    out: list[str] = []
    seen: set[str] = set()
    for item in values:
        text = str(item or "").strip()
        if text and text.lower() not in seen:
            seen.add(text.lower())
            out.append(text)
    return out


def job_preferences(record: Any) -> dict[str, Any]:
    """Structured job preferences from an Applicant row or dict, with legacy fallback."""
    prefs = default_job_preferences()
    if record is None:
        return prefs

    raw_prefs = (
        record.get("job_preferences")
        if isinstance(record, dict)
        else getattr(record, "job_preferences", None)
    )
    has_structured = isinstance(raw_prefs, dict)
    if has_structured:
        prefs["target_roles"] = _clean_str_list(raw_prefs.get("target_roles"))
        prefs["preferred_locations"] = _clean_str_list(raw_prefs.get("preferred_locations"))
        prefs["work_types"] = [w.lower() for w in _clean_str_list(raw_prefs.get("work_types"))]
        prefs["experience_tiers"] = [
            t.lower() for t in _clean_str_list(raw_prefs.get("experience_tiers"))
        ]
        prefs["visa_sponsorship"] = bool(raw_prefs.get("visa_sponsorship"))
        raw_salary = raw_prefs.get("min_salary")
        if isinstance(raw_salary, str) and raw_salary.strip():
            prefs["min_salary"] = raw_salary.strip()
        elif isinstance(raw_salary, (int, float)):
            prefs["min_salary"] = str(raw_salary)

    if not has_structured:
        legacy_locs = (
            record.get("preferred_locations")
            if isinstance(record, dict)
            else getattr(record, "preferred_locations", None)
        )
        prefs["preferred_locations"] = _clean_str_list(legacy_locs)

    return prefs


def preferred_locations(record: Any) -> list[str]:
    """Explicitly saved preferred locations (empty when none configured)."""
    return list(job_preferences(record)["preferred_locations"])


def target_roles(record: Any) -> list[str]:
    """Explicitly saved target roles (empty when none configured)."""
    return list(job_preferences(record)["target_roles"])


def work_types(record: Any) -> list[str]:
    """Explicitly saved work arrangements (remote, hybrid, on-site)."""
    return list(job_preferences(record)["work_types"])


def experience_tiers(record: Any) -> list[str]:
    """Explicitly saved experience tiers (intern, fresher, early_career, experienced)."""
    return list(job_preferences(record)["experience_tiers"])


def visa_sponsorship(record: Any) -> bool:
    """Whether the candidate requires employer-sponsored work authorization."""
    return bool(job_preferences(record)["visa_sponsorship"])


def location(record: Any) -> str | None:
    """Where the candidate is: ``personal.location``, else the applicant row's city/state."""
    value = personal(record).get("location")
    if isinstance(value, str) and value.strip():
        return value.strip()
    city = str(getattr(record, "location_city", "") or "").strip()
    state = str(getattr(record, "location_state", "") or "").strip()
    return ", ".join(part for part in (city, state) if part) or None


def experience(record: Any) -> list[dict]:
    """Experience entries (``company``, ``title``, ``responsibilities``, dates)."""
    return _entries(record, "experience")


def projects(record: Any) -> list[dict]:
    return _entries(record, "projects")


def education(record: Any) -> list[dict]:
    return _entries(record, "education")


def project_names(record: Any) -> list[str]:
    return [str(entry.get("name")).strip() for entry in projects(record) if entry.get("name")]


def work_history(record: Any, limit: int = 4) -> list[str]:
    """``"Company — Title"`` lines for the most recent roles the parser found."""
    lines = []
    for entry in experience(record)[:limit]:
        company = str(entry.get("company") or "").strip()
        title = str(entry.get("title") or "").strip()
        if company and title:
            lines.append(f"{company} — {title}")
        elif company or title:
            lines.append(company or title)
    return lines


def target_role(record: Any) -> str:
    """The canonical role the candidate is aiming at.

    Precedence is unchanged: explicit target role, objective target role, the most recent
    experience title, then the personal headline. Every candidate is classified through
    :func:`app.core.role_taxonomy.resolve_role`, and the first *recognised* (non-default)
    result wins; if none match, :data:`~app.core.role_taxonomy.DEFAULT_ROLE` is returned.

    Raw resume text is never returned: a title such as "Backend Developer Intern — ibArts
    (Aug 2026 — Present)" yields "Backend Developer", so employer names and dates cannot be
    interpolated into a prompt by any consumer of this accessor.
    """
    normalized = normalized_of(record)
    explicit_roles = target_roles(record)
    if explicit_roles:
        for role in explicit_roles:
            resolved = resolve_role(role)
            if resolved != DEFAULT_ROLE:
                return resolved
        return DEFAULT_ROLE

    candidates: list[str] = []

    explicit = normalized.get("target_role")
    if isinstance(explicit, str) and explicit.strip():
        candidates.append(explicit.strip())

    objective = normalized.get("objective")
    if isinstance(objective, dict):
        nested = objective.get("target_role")
        if isinstance(nested, str) and nested.strip():
            candidates.append(nested.strip())

    for entry in experience(record):
        title = entry.get("title")
        if isinstance(title, str) and title.strip():
            candidates.append(title.strip())

    personal_info = personal(record)
    headline = personal_info.get("headline") or personal_info.get("role")
    if isinstance(headline, str) and headline.strip():
        candidates.append(headline.strip())

    for candidate in candidates:
        resolved = resolve_role(candidate)
        if resolved != DEFAULT_ROLE:
            return resolved
    return DEFAULT_ROLE


def _parse_year_month(text: Any) -> tuple[int, int | None] | None:
    """Parse a date fragment into ``(year, month)``.

    ``month`` is ``None`` when the text carries no month, so callers can decide what a bare
    year means (January for a start, December for an end).
    """
    if text is None:
        return None
    value = str(text).strip().lower()
    if value in _OPEN_ENDED:
        return None
    month_match = re.search(r"\b([a-z]{3,4})\.?\s+((?:19|20)\d{2})\b", value)
    if month_match and month_match.group(1)[:3] in _MONTHS:
        return int(month_match.group(2)), _MONTHS[month_match.group(1)[:3]]
    year_match = re.search(r"\b((?:19|20)\d{2})\b", value)
    if not year_match:
        return None
    year = int(year_match.group(1))

    # Only accept a month number that is a separate token, so "2020" yields month=None.
    month_match = re.search(r"\b(1[0-2]|0?[1-9])[/-](?:19|20)\d{2}\b", value) or re.search(
        r"\b(?:19|20)\d{2}[/-](1[0-2]|0?[1-9])\b", value
    )
    month = int(month_match.group(1)) if month_match else None
    return year, month


def _months_between(start: tuple[int, int], end: tuple[int, int]) -> int:
    return max(0, (end[0] - start[0]) * 12 + (end[1] - start[1]))


def years_experience(record: Any, now: datetime.date | None = None) -> float:
    """Total professional experience in years.

    Prefers an explicit numeric field if the record carries one; otherwise derives it from
    the dated experience entries, treating an open-ended role as running to today. Overlapping
    roles are not de-duplicated — the parser does not emit enough structure to do it honestly.
    """
    normalized = normalized_of(record)
    for key in ("total_experience", "work_experience_years", "experience_years"):
        raw = normalized.get(key)
        if raw is None or raw == "":
            continue
        match = re.search(r"\d+(?:\.\d+)?", str(raw))
        if match:
            return round(float(match.group(0)), 1)

    today = now or datetime.date.today()
    current = (today.year, today.month)
    total_months = 0
    for entry in experience(record):
        start = _parse_year_month(entry.get("start_date"))
        if start is None:
            continue
        start_ym = (start[0], start[1] or 1)

        end_raw = entry.get("end_date")
        end = _parse_year_month(end_raw)
        if end is None:
            if end_raw is None or str(end_raw).strip().lower() in _OPEN_ENDED:
                end_ym = current  # an entry with no end date is ongoing
            else:
                end_ym = (start_ym[0], 12)  # unparseable: assume it lasted the year
        else:
            end_ym = (end[0], end[1] or 12)  # a bare year means "to December"
        total_months += _months_between(start_ym, end_ym)
    return round(total_months / 12.0, 1)


def effective_experience_years(record: Any, now: datetime.date | None = None) -> float:
    """Years to gate and score with: dated duration, else one year per role.

    ``years_experience`` is the honest number and is preferred whenever at least one
    entry carries a parseable start date. Resumes whose experience entries have no
    dates at all (common in older parses and in the golden fixtures) would otherwise
    read as zero years and lose every mid-level role, so they fall back to the legacy
    "one entry ≈ one year" estimate.

    Mixed resumes use the dated total; undated extra roles are ignored rather than
    guessed at, matching ``years_experience``'s documented limitation.
    """
    dated = years_experience(record, now=now)
    if dated > 0:
        return dated
    return float(len(experience(record)))


def experience_level(record: Any, now: datetime.date | None = None) -> str:
    """``"junior"`` (<2y), ``"mid-level"`` (<5y) or ``"senior"``, from dated experience.

    Deliberately keeps ``years_experience`` (dated only) rather than the scoring
    fallback in :func:`effective_experience_years`: this level drives interview
    difficulty and study-plan depth, where counting undated roles as years would
    over-level a fresher with several internships.
    """
    years = years_experience(record, now=now)
    if years < _JUNIOR_MAX_YEARS:
        return "junior"
    if years < _MID_MAX_YEARS:
        return "mid-level"
    return "senior"


def summary_fields(record: Any) -> dict[str, Any]:
    """Convenience bundle for prompt builders and the retrieval/ranking gates."""
    parsed_personal = personal(record)
    prefs = job_preferences(record)
    return {
        "name": str(parsed_personal.get("name") or ""),
        "target_role": target_role(record),
        "target_roles": list(prefs["target_roles"]),
        "experience_years": years_experience(record),
        "effective_experience_years": effective_experience_years(record),
        "experience_level": experience_level(record),
        "experience_tiers": list(prefs["experience_tiers"]),
        "location": location(record),
        "preferred_locations": list(prefs["preferred_locations"]),
        "work_types": list(prefs["work_types"]),
        "visa_sponsorship": bool(prefs["visa_sponsorship"]),
        "skills": skills(record),
        "experience_items": experience(record),
        "projects": project_names(record),
        "work_experience": work_history(record),
        "education": education(record),
        "certifications": normalized_of(record).get("certifications") or [],
    }
