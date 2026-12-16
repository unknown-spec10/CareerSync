import logging
import re
from collections import Counter
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from ..core.time import utcnow
from . import profile_view

logger = logging.getLogger(__name__)


# Per-engine cache for the market baseline: (engine id, limit) -> (monotonic time, skills).
# Purely an optimisation — losing it on a cold start costs one query, nothing else.
_MARKET_SKILL_CACHE: dict = {}
_MARKET_SKILL_TTL_SECONDS = 600


def _as_text(value: Any) -> str:
    """Coerce a parsed field to text.

    The parser writes free text in more than one shape: ``experience[].responsibilities`` is
    a list of bullet strings (``extractors.py``), while older records and fixtures use a plain
    string. Treating a list as prose raised ``AttributeError: 'list' object has no attribute
    'split'`` inside the scorecard, so every field the scorer reads as text goes through this.
    """
    if value is None:
        return ""
    if isinstance(value, str):
        return value
    if isinstance(value, dict):
        parts = value.values()
    elif isinstance(value, (list, tuple)):
        parts = value
    else:
        return str(value)
    return " ".join(part for part in (_as_text(item).strip() for item in parts) if part)


def _experience_text(entry: dict) -> str:
    """Return an experience entry's text from whichever key the producer used.

    ``extractors.py`` writes ``responsibilities``; older records and fixtures use
    ``description``. Reading only one of them scored every real resume as having no
    bullets and no metrics.
    """
    if not isinstance(entry, dict):
        return ""
    return _as_text(entry.get("responsibilities")) or _as_text(entry.get("description"))


def _project_link(entry: dict) -> str:
    """Return a project's link from whichever key the producer used (``url`` or ``link``)."""
    if not isinstance(entry, dict):
        return ""
    return _as_text(entry.get("url")) or _as_text(entry.get("link"))


_WORD_RE = re.compile(r"[a-z0-9]+")
# A bullet is a line-leading token, not a hyphen anywhere in prose: "post-mortem"
# is a word, not a list item. Multiline descriptions must be scanned line by line.
_BULLET_LINE_RE = re.compile(r"^\s*[-•*▪◦]\s")


def _tokens(text: str) -> tuple[str, ...]:
    """Normalized word tokens: punctuation separates, it never joins words."""
    return tuple(_WORD_RE.findall(str(text or "").lower()))


def _keyword_matches(required: str, candidate: str) -> bool:
    """Word-boundary skill equality, replacing a bare bidirectional substring test.

    ``go in "django"`` used to score a Django resume as knowing Go (and
    ``git`` matched ``digit``). Compare normalized tokens instead: exact
    equality, a multi-word phrase appearing as a complete token run, or an
    exact single token of at least four characters. Short tokens never match
    as a fragment of a longer word.
    """
    req = _tokens(required)
    cand = _tokens(candidate)
    if not req or not cand:
        return False
    if req == cand:
        return True
    if len(req) > 1:
        width = len(req)
        return any(cand[i : i + width] == req for i in range(len(cand) - width + 1))
    return len(req[0]) >= 4 and req[0] in cand


def _market_top_skills(db: Session, limit: int = 20) -> list:
    """Most-demanded skills across publicly visible jobs.

    The baseline used when a scorecard is generated without a target job. Reading every
    active job's ``required_skills`` JSON is a few megabytes of payload, so the ranking is
    cached per engine for ten minutes and rebuilt when it expires.
    """
    import time

    from ..db.helpers import active_job_criteria
    from ..db.jobs import Job

    cache_key = (id(db.get_bind()), limit)
    cached = _MARKET_SKILL_CACHE.get(cache_key)
    now = time.monotonic()
    if cached and (now - cached[0]) < _MARKET_SKILL_TTL_SECONDS:
        return list(cached[1])

    counts: Counter = Counter()
    rows = db.scalars(select(Job.required_skills).where(*active_job_criteria(utcnow()))).all()
    for skills in rows:
        for name in profile_view.skill_names(skills):
            counts[name.lower()] += 1

    top = [name for name, _count in counts.most_common(limit)]
    _MARKET_SKILL_CACHE[cache_key] = (now, top)
    return list(top)


def score_resume(parsed_data: dict, job_skills: list = None, db: Session = None) -> dict:
    """Calculate a deterministic ATS score (0-100) and structured suggestions for a parsed resume.

    Weights:
    - keyword_match: 35%
    - completeness: 20%
    - formatting: 15%
    - experience_depth: 20%
    - contact_info: 10%
    """
    scores = {}
    suggestions = []

    # 1. Keyword match (35%)
    scores["keyword_match"], keyword_suggestions = _calculate_keyword_match(
        parsed_data, job_skills, db
    )
    suggestions.extend(keyword_suggestions)

    # 2. Section completeness (20%)
    scores["completeness"], completeness_suggestions = _calculate_completeness(parsed_data)
    suggestions.extend(completeness_suggestions)

    # 3. Formatting (15%)
    scores["formatting"], formatting_suggestions = _calculate_formatting(parsed_data)
    suggestions.extend(formatting_suggestions)

    # 4. Experience depth (20%)
    scores["experience_depth"], experience_suggestions = _calculate_experience_depth(parsed_data)
    suggestions.extend(experience_suggestions)

    # 5. Contact info (10%)
    scores["contact_info"], contact_suggestions = _calculate_contact_info(parsed_data)
    suggestions.extend(contact_suggestions)

    # Calculate weighted average
    total_score = round(
        (scores["keyword_match"] * 0.35)
        + (scores["completeness"] * 0.20)
        + (scores["formatting"] * 0.15)
        + (scores["experience_depth"] * 0.20)
        + (scores["contact_info"] * 0.10)
    )

    return {
        "total": min(100, max(0, total_score)),
        "breakdown": scores,
        "suggestions": suggestions[:6],  # Return top 6 actionable suggestions
    }


def _calculate_keyword_match(
    parsed_data: dict, job_skills: list = None, db: Session = None
) -> tuple:
    """Compare parsed skills against target job skills or dynamic market demand baseline."""
    suggestions = []
    # Handle list of dicts/strings for resume skills
    resume_skills_set = {
        name.lower() for name in profile_view.skill_names(profile_view.skill_entries(parsed_data))
    }

    target_skills = []
    is_job_specific = False

    if job_skills:
        is_job_specific = True
        target_skills = [name.lower() for name in profile_view.skill_names(job_skills)]
    elif db:
        # Market demand baseline: the top skills across active jobs. Scanning
        # every active job's required_skills is ~2 MB of row payload, so the
        # derived ranking is cached for 10 minutes instead of recomputed on
        # every dashboard load.
        try:
            target_skills = _market_top_skills(db)
        except Exception as exc:
            # A database failure is not an empty market: say so, then use the
            # static fallback below. Swallowing it silently made a broken query
            # indistinguishable from a healthy one with no jobs.
            logger.warning("Market baseline query failed; using static fallback skills: %s", exc)
            target_skills = []

    # Fallback default canonical list if no job or market database skills exist
    if not target_skills:
        target_skills = [
            "python",
            "javascript",
            "react",
            "sql",
            "git",
            "docker",
            "fastapi",
            "html",
            "css",
        ]

    matched_skills = []
    missing_skills = []

    for req in target_skills:
        matched = False
        # Compare normalized word tokens on boundaries, never bare substrings:
        # "go" must not match "django", nor "git" match "digital logic".
        for cand in resume_skills_set:
            if _keyword_matches(req, cand):
                matched = True
                matched_skills.append(req)
                break
        if not matched:
            missing_skills.append(req)

    total_req = len(target_skills)
    if total_req > 0:
        score = (len(matched_skills) / total_req) * 100.0
    else:
        score = 100.0

    score = min(100.0, score)

    # Suggestions based on missing keywords
    if missing_skills:
        missing_display = ", ".join([s.title() for s in missing_skills[:3]])
        if is_job_specific:
            suggestions.append(
                f"Add key technical skills required by this job description: {missing_display}."
            )
        else:
            suggestions.append(
                f"Improve your general market value by adding in-demand tech keywords: {missing_display}."
            )
    else:
        suggestions.append(
            "Excellent keyword coverage! Your skills perfectly match the target profile."
        )

    return round(score), suggestions


def _calculate_completeness(parsed_data: dict) -> tuple:
    """Verify presence of core resume sections (Summary, Education, Experience, Skills)."""
    suggestions = []
    points = 0

    # 1. Summary
    has_summary = bool(parsed_data.get("summary")) or bool(
        profile_view.personal(parsed_data).get("summary")
    )
    if has_summary:
        points += 25
    else:
        suggestions.append(
            "Add a professional summary or profile overview at the beginning of your resume."
        )

    # 2. Education
    # The owner returns only dict entries, and [] for a missing section or a non-list body —
    # the "absent" answer the old isinstance(list) guard gave.
    education = profile_view.education(parsed_data)
    if len(education) > 0:
        points += 25
    else:
        suggestions.append(
            "Add an 'Education' section detailing your degrees, institution names, and graduation years."
        )

    # 3. Experience
    experience = profile_view.experience(parsed_data)
    if len(experience) > 0:
        points += 25
    else:
        suggestions.append(
            "Add an 'Experience' or 'Work History' section listing your relevant roles and responsibilities."
        )

    # 4. Skills
    skills = profile_view.skill_entries(parsed_data)
    if len(skills) > 0:
        points += 25
    else:
        suggestions.append("Add a dedicated 'Skills' section listing your technical competencies.")

    return points, suggestions


def _calculate_formatting(parsed_data: dict) -> tuple:
    """Assess resume formatting parseability (clean descriptions, bullet points, standard layouts)."""
    suggestions = []
    score = 100

    # Heuristic 1: Check for extremely long unstructured text blocks (suggesting lack of clean lists/bullets)
    exp_list = profile_view.experience(parsed_data)
    has_bullets = False
    has_long_blocks = False

    for exp in exp_list:
        desc = _experience_text(exp)
        # Only a line-leading token is a bullet. A substring search credited
        # hyphenated words ("post-mortem") as bullets, so a dense paragraph could
        # score 100 formatting instead of 80.
        entry_has_bullets = any(_BULLET_LINE_RE.match(line) for line in desc.splitlines())
        if entry_has_bullets:
            has_bullets = True
        if len(desc.split()) > 100 and not entry_has_bullets:
            has_long_blocks = True

    if has_long_blocks:
        score -= 20
        suggestions.append(
            "Structure your experience descriptions with bullet points instead of dense paragraphs for easier scanning."
        )
    elif not has_bullets and len(exp_list) > 0:
        score -= 10
        suggestions.append("Use standard bullet point lists in your work history sections.")

    # Heuristic 2: Standard dates formatting
    has_proper_dates = True
    for exp in exp_list:
        start = _as_text(exp.get("start_date"))
        end = _as_text(exp.get("end_date"))
        if not re.search(r"\b(?:19|20)\d{2}\b", start) and not re.search(
            r"\b(?:19|20)\d{2}\b", end
        ):
            has_proper_dates = False
            break

    if not has_proper_dates and len(exp_list) > 0:
        score -= 15
        suggestions.append(
            "Ensure your employment dates include the year (e.g., '2022' or 'YYYY') so ATS checkers can compute tenure."
        )

    # Heuristic 3: Check for empty/missing project URLs or links
    proj_list = profile_view.projects(parsed_data)
    missing_links = False
    for p in proj_list:
        if not _project_link(p):
            missing_links = True
            break

    if missing_links and len(proj_list) > 0:
        score -= 10
        suggestions.append(
            "Include clickable GitHub or live URL links to your key projects to prove real-world impact."
        )

    return max(50, score), suggestions


def _calculate_experience_depth(parsed_data: dict) -> tuple:
    """Measure if candidate quantifies achievements with numbers, percentages, or money metrics."""
    suggestions = []
    exp_list = profile_view.experience(parsed_data)

    if not exp_list:
        return 50, [
            "Add professional or internship experience to show practical application of skills."
        ]

    metric_roles = 0
    for exp in exp_list:
        desc = _experience_text(exp)
        # Regex to scan for metrics: percentages, dollar/rupee sums, numbers of users, scale, counts
        has_metrics = bool(
            re.search(
                r"\b\d+(?:\s*%|\+)?\b|\$\s*\d+|\b\d+\s*(?:million|percent|USD|INR|developers|users|clients|projects|team|employees)\b",
                desc,
                re.IGNORECASE,
            )
        )
        if has_metrics:
            metric_roles += 1

    score = (metric_roles / len(exp_list)) * 100.0
    score = min(100.0, score)

    if score < 50.0:
        suggestions.append(
            "Quantify your achievements! Add metrics like '%' increased, revenue saved, or team scale managed (e.g. 'boosted efficiency by 20%')."
        )
    else:
        suggestions.append(
            "Great job of quantifying impact with performance metrics in your roles!"
        )

    return round(score), suggestions


def _calculate_contact_info(parsed_data: dict) -> tuple:
    """Verify presence of core contact details (Email, Phone, Location, Socials)."""
    suggestions = []
    points = 0

    personal = profile_view.personal(parsed_data)

    # Email
    email = personal.get("email") or parsed_data.get("email")
    if email and "@" in str(email):
        points += 35
    else:
        suggestions.append("Include your contact email address directly on your resume.")

    # Phone
    phone = personal.get("phone") or parsed_data.get("phone")
    if phone:
        points += 30
    else:
        suggestions.append("Include a working mobile phone number.")

    # Location
    location = (
        personal.get("location") or parsed_data.get("location") or parsed_data.get("location_city")
    )
    if location:
        points += 15
    else:
        suggestions.append("State your location (City, State) to clear up any relocations query.")

    # Socials/Portfolio (GitHub or LinkedIn). A bare "git" substring matched
    # "digital"/"legitimate" and awarded 20 points for no profile at all.
    # Prefer the parser's explicit fields, then real domain names in prose.
    social_fields = ("github_url", "linkedin_url", "portfolio_url")
    has_social = any(_as_text(personal.get(field)).strip() for field in social_fields)
    if not has_social:
        prose = (str(personal) + " " + str(parsed_data.get("summary", ""))).lower()
        has_social = bool(
            re.search(r"\b(?:github\.com|linkedin\.com)\b", prose)
            or re.search(r"\bportfolio\b", prose)
        )

    if has_social:
        points += 20
    else:
        suggestions.append(
            "Add a link to your LinkedIn or GitHub profile to provide online credibility."
        )

    return points, suggestions
