"""Pure classification helpers for external job postings.

No database, network, or settings side effects live here so every rule can be
unit-tested against fixture strings.
"""

from __future__ import annotations

import re

INDIA_LOCATION_RE = re.compile(
    r"\b(india|bengaluru|bangalore|hyderabad|pune|gurugram|gurgaon|noida|"
    r"mumbai|navi mumbai|chennai|kolkata|ahmedabad|delhi|new delhi|ncr|"
    r"kochi|jaipur|indore|chandigarh|thiruvananthapuram|coimbatore)\b",
    re.IGNORECASE,
)
_INDIA_DESCRIPTION_RE = re.compile(r"\b(india|ist)\b", re.IGNORECASE)
_GENERIC_LOCATION_RE = re.compile(
    r"^(remote(?:\s*[-–—]\s*global)?|apac|global|anywhere|worldwide)$",
    re.IGNORECASE,
)

_SENIOR_TITLE_RE = re.compile(
    r"\b(senior|staff|principal|lead|manager|director|vp|vice president|"
    r"head of|architect|distinguished|fellow|iii|iv|l5|l6|associate director|"
    r"associate vp)\b|\bsr\.?(?=\s|$)",
    re.IGNORECASE,
)
_SENIOR_DESCRIPTION_RE = re.compile(
    r"\b(?:[4-9]|[1-9][0-9])\s*\+\s*(?:years?|yrs?)\b|"
    r"\b(?:minimum|min\.?|at least|requires?|requirement[^.\n]{0,24})\s*"
    r"(?:of\s*)?(?:[4-9]|[1-9][0-9])\+?\s*(?:years?|yrs?)\b",
    re.IGNORECASE,
)
_INTERN_RE = re.compile(r"\b(intern|internship|co-op|summer analyst|apprentice)\b", re.IGNORECASE)
_FRESHER_TITLE_RE = re.compile(
    r"\b(fresher|new grad|graduate|trainee|entry[\s-]?level|campus|"
    r"university grad|sde[\s-]?1|sde[\s-]?i|swe[\s-]?1|junior|associate)\b|"
    r"\bjr\.?(?=\s|$)",
    re.IGNORECASE,
)
_FRESHER_DESCRIPTION_RE = re.compile(
    r"\b(0[\s-]?to[\s-]?[12]|0[\s-]?-[\s-]?[12]\s*years?|"
    r"fresh graduate|recent graduate)\b",
    re.IGNORECASE,
)
_EARLY_CAREER_DESCRIPTION_RE = re.compile(
    r"\b(1\s*(?:-|–|—|to)\s*3|2\s*(?:-|–|—|to)\s*3)\s*(?:years?|yrs?)\b",
    re.IGNORECASE,
)

_EXPERIENCE_RANGE_RE = re.compile(
    r"(?<!\d)(\d{1,2})\s*(?:-|–|—|to)\s*\d{1,2}\s*\+?\s*(?:years?|yrs?)\b",
    re.IGNORECASE,
)
_EXPERIENCE_PLUS_RE = re.compile(r"(?<!\d)(\d{1,2})\s*\+\s*(?:years?|yrs?)\b", re.IGNORECASE)
_EXPERIENCE_MIN_RE = re.compile(
    r"\b(?:minimum|min\.?|at least|requires?|requirement[^.\n]{0,24})\s*"
    r"(?:of\s*)?(\d{1,2})\+?\s*(?:years?|yrs?)\b",
    re.IGNORECASE,
)
_EXPERIENCE_OF_RE = re.compile(
    r"(?<!\d)(\d{1,2})\s*(?:years?|yrs?)\s+(?:of\s+)?"
    r"(?:relevant\s+|professional\s+|work\s+|industry\s+)?experience\b",
    re.IGNORECASE,
)

_OPTIONAL_HEADING_RE = re.compile(
    r"^\s*(?:#+\s*)?(?:nice\s+to\s+have|preferred(?:\s+qualifications)?|"
    r"good\s+to\s+have|bonus(?:\s+points)?|great\s+to\s+have|plus(?:es)?)\b",
    re.IGNORECASE,
)
_REQUIRED_HEADING_RE = re.compile(
    r"^\s*(?:#+\s*)?(?:requirements?|required|must[\s-]?have|basic\s+qualifications|"
    r"minimum\s+qualifications|qualifications|what\s+you(?:'ll| will)?\s+do|"
    r"responsibilities|about\s+the\s+role|who\s+you\s+are)\b",
    re.IGNORECASE,
)

_FALLBACK_TIER_YEARS = {
    "intern": 0,
    "fresher": 0,
    "early_career": 1,
    "experienced": 4,
    "unknown": 0,
}


def is_india_location(locations: list[str], description_text: str) -> bool:
    """True when a posting's locations are India-eligible.

    Explicit India locations always win. Generic boards such as "Remote",
    "APAC", or "Remote - Global" require the description to mention India/IST.
    "Indiana" and "Indianapolis" do not match because every token is bounded.
    """
    location_strings = [
        str(loc or "").strip() for loc in (locations or []) if str(loc or "").strip()
    ]
    if any(INDIA_LOCATION_RE.search(loc) for loc in location_strings):
        return True

    generic = any(_GENERIC_LOCATION_RE.match(loc) for loc in location_strings)
    if generic and description_text and _INDIA_DESCRIPTION_RE.search(description_text):
        return True
    return False


def classify_experience_tier(title: str, description_text: str) -> str:
    """Classify a posting into the five-value experience vocabulary."""
    title = str(title or "")
    description_text = str(description_text or "")

    if _INTERN_RE.search(title):
        return "intern"
    if _SENIOR_TITLE_RE.search(title) or _SENIOR_DESCRIPTION_RE.search(description_text):
        return "experienced"
    if _FRESHER_TITLE_RE.search(title) or _FRESHER_DESCRIPTION_RE.search(description_text):
        return "fresher"
    if _EARLY_CAREER_DESCRIPTION_RE.search(description_text):
        return "early_career"
    if title.strip():
        return "early_career"
    return "unknown"


def extract_min_experience_years(title: str, description_text: str, tier: str) -> float:
    """Read an explicit minimum year requirement, then fall back to the tier.

    Ranges use their lower bound ("1-3 years" -> 1) and senior classifications
    are a floor of four years so a senior role mentioning "2+ years of Docker"
    cannot slip below the experienced gate.
    """
    text = str(description_text or "")
    candidates: list[tuple[int, int]] = []
    for regex, value_group in (
        (_EXPERIENCE_RANGE_RE, 1),
        (_EXPERIENCE_MIN_RE, 1),
        (_EXPERIENCE_PLUS_RE, 1),
        (_EXPERIENCE_OF_RE, 1),
    ):
        for match in regex.finditer(text):
            try:
                value = int(match.group(value_group))
            except (TypeError, ValueError):
                continue
            if 0 <= value <= 20:
                candidates.append((match.start(), value))

    extracted: int | None = None
    if candidates:
        candidates.sort(key=lambda item: item[0])
        extracted = candidates[0][1]

    if extracted is None:
        extracted = _FALLBACK_TIER_YEARS.get(str(tier or "unknown"), 0)

    if str(tier or "") == "experienced":
        return float(max(extracted, 4))
    return float(extracted)


def split_required_optional_text(description_text: str) -> tuple[str, str]:
    """Split a description into required/optional text at common headings.

    Everything after an optional heading ("Nice to have", "Preferred", "Bonus",
    ...) goes into optional until a required heading starts again.
    """
    required_lines: list[str] = []
    optional_lines: list[str] = []
    in_optional = False
    for line in str(description_text or "").splitlines():
        if _OPTIONAL_HEADING_RE.match(line):
            in_optional = True
            optional_lines.append(line)
            continue
        if _REQUIRED_HEADING_RE.match(line):
            in_optional = False
            required_lines.append(line)
            continue
        (optional_lines if in_optional else required_lines).append(line)
    return "\n".join(required_lines), "\n".join(optional_lines)


def dedupe_skills(required: list[str], optional: list[str]) -> tuple[list[str], list[str]]:
    """Deduplicate skills case-insensitively; required wins over optional."""
    seen: set[str] = set()
    req_out: list[str] = []
    opt_out: list[str] = []
    for skill in required or []:
        key = str(skill or "").strip().lower()
        if key and key not in seen:
            seen.add(key)
            req_out.append(str(skill).strip())
    for skill in optional or []:
        key = str(skill or "").strip().lower()
        if key and key not in seen:
            seen.add(key)
            opt_out.append(str(skill).strip())
    return req_out, opt_out
