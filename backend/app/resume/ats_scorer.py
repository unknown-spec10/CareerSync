import re
import datetime
from collections import Counter
from sqlalchemy.orm import Session

from . import profile_view


# Per-engine cache for the market baseline: (engine id, limit) -> (monotonic time, skills).
# Purely an optimisation — losing it on a cold start costs one query, nothing else.
_MARKET_SKILL_CACHE: dict = {}
_MARKET_SKILL_TTL_SECONDS = 600


def _experience_text(entry: dict) -> str:
    """Return an experience entry's text from whichever key the producer used.

    ``extractors.py`` writes ``responsibilities``; older records and fixtures use
    ``description``. Reading only one of them scored every real resume as having no
    bullets and no metrics.
    """
    if not isinstance(entry, dict):
        return ""
    return entry.get("responsibilities") or entry.get("description") or ""


def _project_link(entry: dict) -> str:
    """Return a project's link from whichever key the producer used (``url`` or ``link``)."""
    if not isinstance(entry, dict):
        return ""
    return entry.get("url") or entry.get("link") or ""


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
    rows = (
        db.query(Job.required_skills)
        .filter(*active_job_criteria(datetime.datetime.utcnow()))
        .all()
    )
    for (skills,) in rows:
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
    scores["keyword_match"], keyword_suggestions = _calculate_keyword_match(parsed_data, job_skills, db)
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
        (scores["keyword_match"] * 0.35) +
        (scores["completeness"] * 0.20) +
        (scores["formatting"] * 0.15) +
        (scores["experience_depth"] * 0.20) +
        (scores["contact_info"] * 0.10)
    )

    return {
        "total": min(100, max(0, total_score)),
        "breakdown": scores,
        "suggestions": suggestions[:6]  # Return top 6 actionable suggestions
    }


def _calculate_keyword_match(parsed_data: dict, job_skills: list = None, db: Session = None) -> tuple:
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
        except Exception:
            target_skills = []

    # Fallback default canonical list if no job or market database skills exist
    if not target_skills:
        target_skills = ["python", "javascript", "react", "sql", "git", "docker", "fastapi", "html", "css"]

    matched_skills = []
    missing_skills = []

    for req in target_skills:
        matched = False
        # Keyword matching (supports exact and substring matching for robust normalization)
        for cand in resume_skills_set:
            if req == cand or req in cand or cand in req:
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
            suggestions.append(f"Add key technical skills required by this job description: {missing_display}.")
        else:
            suggestions.append(f"Improve your general market value by adding in-demand tech keywords: {missing_display}.")
    else:
        suggestions.append("Excellent keyword coverage! Your skills perfectly match the target profile.")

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
        suggestions.append("Add a professional summary or profile overview at the beginning of your resume.")

    # 2. Education
    # The owner returns only dict entries, and [] for a missing section or a non-list body —
    # the "absent" answer the old isinstance(list) guard gave.
    education = profile_view.education(parsed_data)
    if len(education) > 0:
        points += 25
    else:
        suggestions.append("Add an 'Education' section detailing your degrees, institution names, and graduation years.")

    # 3. Experience
    experience = profile_view.experience(parsed_data)
    if len(experience) > 0:
        points += 25
    else:
        suggestions.append("Add an 'Experience' or 'Work History' section listing your relevant roles and responsibilities.")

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
        # Check if description uses common list bullet characters
        if any(char in desc for char in ("•", "-", "*", "▪", "◦")):
            has_bullets = True
        if len(desc.split()) > 100 and not any(char in desc for char in ("•", "-", "*")):
            has_long_blocks = True

    if has_long_blocks:
        score -= 20
        suggestions.append("Structure your experience descriptions with bullet points instead of dense paragraphs for easier scanning.")
    elif not has_bullets and len(exp_list) > 0:
        score -= 10
        suggestions.append("Use standard bullet point lists in your work history sections.")

    # Heuristic 2: Standard dates formatting
    has_proper_dates = True
    for exp in exp_list:
        start = str(exp.get("start_date") or "")
        end = str(exp.get("end_date") or "")
        if not re.search(r'\b(?:19|20)\d{2}\b', start) and not re.search(r'\b(?:19|20)\d{2}\b', end):
            has_proper_dates = False
            break

    if not has_proper_dates and len(exp_list) > 0:
        score -= 15
        suggestions.append("Ensure your employment dates include the year (e.g., '2022' or 'YYYY') so ATS checkers can compute tenure.")

    # Heuristic 3: Check for empty/missing project URLs or links
    proj_list = profile_view.projects(parsed_data)
    missing_links = False
    for p in proj_list:
        if not _project_link(p):
            missing_links = True
            break
            
    if missing_links and len(proj_list) > 0:
        score -= 10
        suggestions.append("Include clickable GitHub or live URL links to your key projects to prove real-world impact.")

    return max(50, score), suggestions


def _calculate_experience_depth(parsed_data: dict) -> tuple:
    """Measure if candidate quantifies achievements with numbers, percentages, or money metrics."""
    suggestions = []
    exp_list = profile_view.experience(parsed_data)
    
    if not exp_list:
        return 50, ["Add professional or internship experience to show practical application of skills."]

    metric_roles = 0
    for exp in exp_list:
        desc = _experience_text(exp)
        # Regex to scan for metrics: percentages, dollar/rupee sums, numbers of users, scale, counts
        has_metrics = bool(re.search(
            r'\b\d+(?:\s*%|\+)?\b|\$\s*\d+|\b\d+\s*(?:million|percent|USD|INR|developers|users|clients|projects|team|employees)\b', 
            desc, 
            re.IGNORECASE
        ))
        if has_metrics:
            metric_roles += 1

    score = (metric_roles / len(exp_list)) * 100.0
    score = min(100.0, score)

    if score < 50.0:
        suggestions.append("Quantify your achievements! Add metrics like '%' increased, revenue saved, or team scale managed (e.g. 'boosted efficiency by 20%').")
    else:
        suggestions.append("Great job of quantifying impact with performance metrics in your roles!")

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
    location = personal.get("location") or parsed_data.get("location") or parsed_data.get("location_city")
    if location:
        points += 15
    else:
        suggestions.append("State your location (City, State) to clear up any relocations query.")

    # Socials/Portfolio (GitHub or LinkedIn)
    social_keywords = ["github.com", "linkedin.com", "portfolio", "git", "linkedin", "github"]
    has_social = False
    
    # Scan personal info and summary for social keywords
    personal_str = str(personal).lower()
    summary_str = str(parsed_data.get("summary", "")).lower()
    
    if any(keyword in personal_str or keyword in summary_str for keyword in social_keywords):
        has_social = True
        
    if has_social:
        points += 20
    else:
        suggestions.append("Add a link to your LinkedIn or GitHub profile to provide online credibility.")

    return points, suggestions
