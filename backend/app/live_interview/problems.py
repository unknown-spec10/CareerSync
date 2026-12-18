"""Live-interview bank: an ordered registry over a file-backed catalog.

Each item's *content* lives as real files under ``bank/<slug>/``. A coding
problem ships ``statement.md``, ``starter.{py,js,cpp}`` and
``harness.{py,js,cpp}``; a discussion scenario ships only ``statement.md`` —
there is no editor and no runner in that mode, so starter/harness files would
be dead weight. Everything is loaded once at import, so a missing file fails
loudly at boot instead of serving a half-seeded bank.

This module keeps only what must stay reviewable code:

- the ordered metadata registry (title/difficulty/duration/mode/families/skills
  per slug — the seed and the lobby iterate it, and its order is the tie-break
  order of the ranking);
- the case-ID contract every coding harness must emit;
- the role taxonomy the ranking speaks (families, aliases, catalog);
- the resume-side difficulty bands shared with the learning path.

Adding an item = one registry line, one ``bank/<slug>/`` directory, and (for
coding) one ``CASE_IDS`` entry. No schema change, no route change.
"""

import re
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path

from ..db.live_interview import DEFAULT_DURATION_SEC

BANK_DIR = Path(__file__).parent / "bank"

CODING = "coding"
DISCUSSION = "discussion"
BEHAVIORAL = "behavioral"
MODES = (CODING, DISCUSSION, BEHAVIORAL)


def _read(relative: Path) -> str:
    """One bank file's content; a missing file is a boot-stopping defect."""
    path = BANK_DIR / relative
    try:
        return path.read_text(encoding="utf-8")
    except FileNotFoundError:
        raise FileNotFoundError(
            f"problem bank file missing: {path} — every registry slug must ship "
            "the files its mode declares (coding: statement + starters + harnesses + references; "
            "discussion: statement + reference; behavioral: statement only)"
        ) from None


def _parse_reference_md(raw: str) -> dict[str, str | None]:
    """Extract optional leading YAML-style metadata lines and the Markdown guide body."""
    text = raw.lstrip("\ufeff")
    meta: dict[str, str] = {}
    body = text
    if text.startswith("---\n") or text.startswith("---\r\n"):
        lines = text.splitlines()
        end_idx = None
        for i in range(1, len(lines)):
            if lines[i].strip() == "---":
                end_idx = i
                break
        if end_idx is not None:
            for line in lines[1:end_idx]:
                if ":" not in line:
                    continue
                key, value = line.split(":", 1)
                meta[key.strip()] = value.strip()
            body = "\n".join(lines[end_idx + 1 :]).lstrip("\n")
    return {
        "time_complexity": meta.get("time_complexity") or None,
        "space_complexity": meta.get("space_complexity") or None,
        "summary": meta.get("summary") or None,
        "edge_cases": meta.get("edge_cases") or None,
        "guide_markdown": body.strip(),
    }


@dataclass(frozen=True)
class ProblemSpec:
    title: str
    difficulty: str
    duration_sec: int
    mode: str
    role_families: tuple[str, ...]
    skills: tuple[str, ...]


# Dict order is the bank's canonical order and the ranking's tie-break order;
# durations are the phase machine's clock (it scales the phases to each item's
# duration_sec).
_REGISTRY: dict[str, ProblemSpec] = {
    "rate-limiter": ProblemSpec(
        "Design a Sliding-Window Rate Limiter",
        "medium",
        DEFAULT_DURATION_SEC,
        CODING,
        ("backend", "platform"),
        ("apis", "rate-limiting", "throttling", "gateways", "quotas", "concurrency"),
    ),
    "lru-cache": ProblemSpec(
        "Design an LRU Cache",
        "medium",
        DEFAULT_DURATION_SEC,
        CODING,
        ("backend", "platform"),
        ("caching", "cache", "redis", "in-memory", "hashing"),
    ),
    "merge-intervals": ProblemSpec(
        "Merge Overlapping Intervals",
        "medium",
        DEFAULT_DURATION_SEC,
        CODING,
        ("generalist", "data"),
        ("intervals", "scheduling", "calendars", "sorting"),
    ),
    "word-frequency": ProblemSpec(
        "Top Words in Text",
        "easy",
        1800,
        CODING,
        ("data", "generalist"),
        ("text", "strings", "tokenization", "parsing"),
    ),
    "bracket-validation": ProblemSpec(
        "Bracket Sequence Validation",
        "easy",
        1800,
        CODING,
        ("generalist", "platform"),
        ("parsers", "compilers", "validation", "strings"),
    ),
    "top-k-stream": ProblemSpec(
        "Top-K Items in a Stream",
        "medium",
        DEFAULT_DURATION_SEC,
        CODING,
        ("data", "ml"),
        ("streaming", "kafka", "spark", "analytics", "ranking"),
    ),
    "event-bus": ProblemSpec(
        "Pub/Sub Event Bus with Error Isolation",
        "medium",
        DEFAULT_DURATION_SEC,
        CODING,
        ("frontend", "fullstack"),
        ("events", "pubsub", "react", "javascript", "typescript", "dom"),
    ),
    "build-order": ProblemSpec(
        "Build Order from Dependencies",
        "medium",
        DEFAULT_DURATION_SEC,
        CODING,
        ("platform", "sre"),
        ("dependencies", "kubernetes", "docker", "devops", "deployment", "pipelines"),
    ),
    "ttl-lru-cache": ProblemSpec(
        "LRU Cache with TTL Eviction",
        "hard",
        DEFAULT_DURATION_SEC,
        CODING,
        ("backend", "platform"),
        ("ttl", "eviction", "expiry", "caching", "redis"),
    ),
    "preemptive-scheduler": ProblemSpec(
        "Preemptive Priority Scheduler Timeline",
        "hard",
        DEFAULT_DURATION_SEC,
        CODING,
        ("platform", "sre"),
        ("schedulers", "concurrency", "priorities", "deadlines", "celery"),
    ),
    "streaming-median": ProblemSpec(
        "Running Median of a Stream",
        "hard",
        DEFAULT_DURATION_SEC,
        CODING,
        ("data", "ml"),
        ("statistics", "percentiles", "streaming", "analytics"),
    ),
    "top-customers": ProblemSpec(
        "Top Customers by Revenue",
        "medium",
        DEFAULT_DURATION_SEC,
        CODING,
        ("data", "backend"),
        ("sql", "joins", "databases", "reporting", "orm"),
    ),
    "ring-buffer": ProblemSpec(
        "Fixed-Capacity Ring Buffer",
        "medium",
        DEFAULT_DURATION_SEC,
        CODING,
        ("platform", "sre"),
        ("buffers", "memory", "fixed-capacity", "firmware", "embedded"),
    ),
    # Discussion scenarios: same phase machine, no editor, no runner. Families
    # are expressed in this module's closed vocabulary (ai-ml -> ml,
    # devops -> platform, product-engineering -> fullstack).
    "notification-webhook-system": ProblemSpec(
        "Design a Reliable Webhook Delivery System",
        "medium",
        DEFAULT_DURATION_SEC,
        DISCUSSION,
        ("backend", "platform", "fullstack"),
        ("apis", "queues", "distributed-systems", "databases", "reliability", "security"),
    ),
    "rag-pipeline-architecture": ProblemSpec(
        "Design an Enterprise RAG Pipeline",
        "medium",
        DEFAULT_DURATION_SEC,
        DISCUSSION,
        ("ml", "data", "backend"),
        ("llm", "rag", "search", "data-pipelines", "evaluation"),
    ),
    "realtime-dashboard-architecture": ProblemSpec(
        "Design a Real-Time Operations Dashboard",
        "medium",
        DEFAULT_DURATION_SEC,
        DISCUSSION,
        ("frontend", "fullstack"),
        ("react", "websockets", "sse", "state-management", "performance", "browser"),
    ),
    "production-latency-incident": ProblemSpec(
        "Triage a Tail-Latency Production Incident",
        "medium",
        DEFAULT_DURATION_SEC,
        DISCUSSION,
        ("sre", "platform", "backend", "generalist"),
        ("debugging", "observability", "databases", "caching", "incident-response", "networking"),
    ),
    # Behavioral (STAR) scenarios: same phase machine, no editor, no runner, no whiteboard.
    "cross-functional-roadmap-conflict": ProblemSpec(
        "Resolve a Cross-Functional Roadmap Conflict",
        "medium",
        1800,
        BEHAVIORAL,
        ("generalist", "fullstack", "backend", "frontend", "platform"),
        (
            "conflict-resolution",
            "stakeholder-alignment",
            "influence",
            "priorities",
            "trade-offs",
            "communication",
        ),
    ),
    "leading-under-ambiguity": ProblemSpec(
        "Lead a High-Stakes Initiative Under Ambiguity",
        "medium",
        1800,
        BEHAVIORAL,
        ("generalist", "backend", "platform", "ml", "data"),
        (
            "leadership",
            "ownership",
            "prioritization",
            "ambiguity",
            "decision-making",
            "requirements",
        ),
    ),
    "recovering-from-a-failure": ProblemSpec(
        "Recover from a Major Project or Production Failure",
        "medium",
        1800,
        BEHAVIORAL,
        ("sre", "platform", "backend", "generalist", "data"),
        (
            "failure-recovery",
            "accountability",
            "ownership",
            "reflection",
            "postmortem",
            "resilience",
        ),
    ),
    "resolving-team-conflict": ProblemSpec(
        "Navigate a Disagreement with a Teammate or Manager",
        "easy",
        1800,
        BEHAVIORAL,
        ("generalist", "frontend", "fullstack", "backend"),
        ("conflict", "communication", "collaboration", "empathy", "feedback", "negotiation"),
    ),
    "prioritizing-competing-deadlines": ProblemSpec(
        "Prioritize Competing Deadlines with Limited Resources",
        "easy",
        1800,
        BEHAVIORAL,
        ("generalist", "data", "frontend", "fullstack", "ml"),
        (
            "prioritization",
            "priorities",
            "trade-offs",
            "time-management",
            "requirements",
            "execution",
        ),
    ),
    "mentoring-and-raising-the-bar": ProblemSpec(
        "Mentor a Teammate and Raise the Team's Bar",
        "medium",
        1800,
        BEHAVIORAL,
        ("backend", "frontend", "fullstack", "platform", "generalist"),
        ("mentoring", "coaching", "leadership", "growth", "feedback", "teamwork"),
    ),
}


def _load_problem(slug: str, spec: ProblemSpec) -> dict:
    reference_solution: dict | None = None
    starter_code: dict[str, str] = {}
    if spec.mode in (CODING, DISCUSSION):
        reference_meta = _parse_reference_md(_read(Path(slug) / "reference.md"))
        reference_code: dict[str, str] = {}
        if spec.mode == CODING:
            starter_code = {
                "python": _read(Path(slug) / "starter.py"),
                "javascript": _read(Path(slug) / "starter.js"),
                "cpp": _read(Path(slug) / "starter.cpp"),
            }
            reference_code = {
                "python": _read(Path(slug) / "reference.py"),
                "javascript": _read(Path(slug) / "reference.js"),
                "cpp": _read(Path(slug) / "reference.cpp"),
            }
        reference_solution = {
            **reference_meta,
            "code": reference_code,
        }
    return {
        "title": spec.title,
        "difficulty": spec.difficulty,
        "duration_sec": spec.duration_sec,
        "mode": spec.mode,
        "role_families": list(spec.role_families),
        "skills": list(spec.skills),
        "statement": _read(Path(slug) / "statement.md"),
        "starter_code": starter_code,
        "reference_solution": reference_solution,
    }


# Same shape the seed and the API consume: slug -> title/statement/difficulty/
# duration_sec/mode/role_families/skills/starter_code.
PROBLEMS: dict[str, dict] = {slug: _load_problem(slug, spec) for slug, spec in _REGISTRY.items()}

# Exact case suites for host-side result validation. Every language harness for
# a coding problem must emit these IDs once each, in any order. Discussion
# scenarios have no harness and no case contract.
CASE_IDS: dict[str, list[str]] = {
    "rate-limiter": [
        "basic_burst",
        "sliding_eviction",
        "rejects_not_stored",
        "stress_20k_ops",
    ],
    "lru-cache": [
        "basic_eviction",
        "update_refreshes",
        "get_refreshes",
        "capacity_one",
        "stress_20k_ops",
    ],
    "merge-intervals": [
        "overlapping_pair",
        "touching_merges",
        "unsorted_input",
        "contained_dropped",
        "empty_input",
        "single_point",
        "stress_5k_intervals",
    ],
    "word-frequency": [
        "basic_counts",
        "ties_alpha_order",
        "normalization",
        "empty_input",
    ],
    "bracket-validation": [
        "mixed_nested",
        "wrong_closing_order",
        "unmatched_brackets",
        "ignores_other_chars",
    ],
    "top-k-stream": [
        "basic_ranking",
        "ties_alpha",
        "late_comer_rises",
        "growing_counts",
        "stress_20k_observes",
    ],
    "event-bus": [
        "ordered_delivery",
        "error_isolation",
        "unsubscribe_stops_calls",
        "once_auto_removes",
        "unknown_event_zero",
    ],
    "build-order": [
        "linear_chain",
        "alphabetical_tiebreak",
        "cycle_returns_empty",
        "diamond_dependencies",
        "stress_3k_edges",
    ],
    "ttl-lru-cache": [
        "basic_ttl_miss",
        "lru_evicts_least_recent",
        "expired_frees_slot",
        "put_refreshes_ttl_and_recency",
        "capacity_one",
        "stress_20k_ops",
    ],
    "preemptive-scheduler": [
        "single_task_segment",
        "priority_preempts",
        "tie_earlier_then_alpha",
        "idle_gap_skipped",
        "stress_2k_units",
    ],
    "streaming-median": [
        "odd_median",
        "even_median",
        "running_median",
        "duplicates_and_negatives",
        "stress_20k_observes",
    ],
    "top-customers": [
        "basic_join",
        "ties_alpha",
        "unknown_items_dropped",
        "empty_input",
    ],
    "ring-buffer": [
        "fifo_order",
        "full_push_rejected",
        "wrap_around",
        "interleaved_ops",
        "empty_pop_miss",
        "stress_100k_ops",
    ],
}


def harness_for(slug: str) -> dict:
    """Per-language harness sources plus expected case IDs (coding only)."""
    if PROBLEMS[slug]["mode"] != CODING:
        return {}
    base = Path(slug)
    return {
        "python": _read(base / "harness.py"),
        "javascript": _read(base / "harness.js"),
        "cpp": _read(base / "harness.cpp"),
        "case_ids": CASE_IDS[slug],
    }


# ---------------------------------------------------------------------------
# Role taxonomy and ranking
#
# Explicit tags, not substrings: every bank item declares the role families it
# belongs to and the core skills it exercises. A role is scored against those
# tags, and the reason string is built from the tags that actually matched —
# when nothing matches, the result says so instead of inventing a stack.
# ---------------------------------------------------------------------------

ROLE_FAMILIES = ("backend", "frontend", "fullstack", "data", "ml", "platform", "sre", "generalist")

# Whole tokens that place a role (title + skills) in a family.
FAMILY_ALIASES: dict[str, tuple[str, ...]] = {
    "backend": ("backend", "server", "service", "services", "api", "apis", "microservices"),
    "frontend": ("frontend", "react", "vue", "angular", "nextjs", "svelte", "ui", "css", "dom"),
    "fullstack": ("fullstack", "web", "developer"),
    "data": ("data", "analytics", "sql", "etl", "warehouse", "database", "databases", "pandas"),
    "ml": ("ml", "machine", "learning", "ai", "llm", "nlp", "embeddings", "rag"),
    "platform": ("platform", "infra", "infrastructure", "devops", "cloud", "kubernetes", "docker"),
    "sre": ("sre", "reliability", "observability", "incident", "incidents", "oncall"),
}

# Quick-pick roles for the lobby. Skills are the tags the ranking matches on,
# so a catalog choice is as honest as a job posting's skill list.
ROLE_CATALOG: dict[str, dict] = {
    "Backend Engineer": {
        "role_families": ["backend", "platform"],
        "skills": [
            "apis",
            "databases",
            "caching",
            "queues",
            "concurrency",
            "reliability",
            "distributed-systems",
        ],
    },
    "Frontend Engineer": {
        "role_families": ["frontend"],
        "skills": [
            "react",
            "javascript",
            "typescript",
            "css",
            "rendering",
            "websockets",
            "performance",
        ],
    },
    "Full-Stack Engineer": {
        "role_families": ["fullstack", "backend", "frontend"],
        "skills": ["apis", "react", "databases", "javascript", "state-management"],
    },
    "Data Engineer": {
        "role_families": ["data"],
        "skills": ["sql", "etl", "streaming", "databases", "pipelines", "data-pipelines"],
    },
    "ML / AI Engineer": {
        "role_families": ["ml", "data"],
        "skills": ["llm", "rag", "embeddings", "retrieval", "search", "evaluation"],
    },
    "Platform / DevOps Engineer": {
        "role_families": ["platform", "sre"],
        "skills": [
            "kubernetes",
            "docker",
            "deployment",
            "dependencies",
            "observability",
            "networking",
            "reliability",
        ],
    },
    "Site Reliability Engineer": {
        "role_families": ["sre", "platform"],
        "skills": [
            "incidents",
            "incident-response",
            "observability",
            "latency",
            "debugging",
            "schedulers",
            "deadlines",
        ],
    },
    "Product Manager": {
        "role_families": ["generalist"],
        "skills": ["priorities", "requirements", "trade-offs"],
    },
}

_TOKEN_RE = re.compile(r"[a-z0-9]+")

# The role-context shape has one accessor, the same way parsed records have
# `profile_view`: `skills` is also a resume section key, and a repo-wide guard
# forbids naming that key by hand outside `profile_view`.
ROLE_SKILLS_KEY = "skills"


def role_skills(role: dict | None) -> list[str]:
    """The staged skill tags of a role context (job, resume or manual)."""
    if not role:
        return []
    raw = role.get(ROLE_SKILLS_KEY) or []
    if isinstance(raw, str):
        return [raw]
    return [str(skill) for skill in raw]


def _tokens(text: str) -> set[str]:
    """Lowercase whole tokens with a plural fold ("apis" -> "api")."""
    tokens = set(_TOKEN_RE.findall(str(text or "").lower()))
    for token in list(tokens):
        if token.endswith("s") and len(token) > 3:
            tokens.add(token[:-1])
    return tokens


def _stems(text: str) -> set[str]:
    """One canonical form per token, for whole-tag matching.

    Skill tags are compared as *complete* tags, not by any shared token: a
    resume that says "data structures" must not claim a match on the tag
    "data-pipelines". Both sides go through the same stemmer, so "APIs" and
    "apis", "dependencies" and "dependency" still line up.
    """
    stems: set[str] = set()
    for token in _TOKEN_RE.findall(str(text or "").lower()):
        if token.endswith("ies") and len(token) > 4:
            stems.add(token[:-3] + "y")
        elif token.endswith("ses") and len(token) > 4:
            stems.add(token[:-2])
        elif token.endswith("s") and len(token) > 3:
            stems.add(token[:-1])
        else:
            stems.add(token)
    return stems


def infer_families(role_title: str, skills: Sequence[str] = ()) -> list[str]:
    """Best-effort families from a free-text role and its skill tags.

    Explicit ``role_families`` on a role context win; this is only the fallback
    for a title + skills pair.
    """
    tokens = _tokens(" ".join([str(role_title or ""), *[str(s) for s in skills or ()]]))
    found = [family for family, aliases in FAMILY_ALIASES.items() if tokens.intersection(aliases)]
    return found


def _role_view(role: dict | None) -> tuple[set[str], set[str]]:
    """(families, skill tokens) for a role context or a bare role title."""
    if not role:
        return set(), set()
    title = str(role.get("title") or role.get("role_title") or "")
    skills = [skill for skill in role_skills(role) if skill.strip()]
    explicit = role.get("role_families") or role.get("families") or []
    families = set(explicit) if explicit else set(infer_families(title, skills))
    skill_tokens: set[str] = set()
    for skill in skills:
        skill_tokens |= _stems(skill)
    return families, skill_tokens


_DISPLAY_NAMES = {
    "apis": "APIs",
    "ai": "AI",
    "cicd": "CI/CD",
    "css": "CSS",
    "dom": "DOM",
    "etl": "ETL",
    "llm": "LLMs",
    "ml": "ML",
    "nlp": "NLP",
    "orm": "ORM",
    "rag": "RAG",
    "rtos": "RTOS",
    "sql": "SQL",
    "ttl": "TTL",
}


def _humanize(skill: str) -> str:
    text = str(skill)
    return _DISPLAY_NAMES.get(text, text.replace("-", " "))


def rank_problems(role: dict | None, *, mode: str | None = None) -> list[dict]:
    """Rank bank items against a role, best first, with honest reasons.

    Score = 2 for a family match + 2 per matched skill (at most three skills
    counted), ties broken by the registry order above. No tags matched ->
    ``match_strength: "general"`` and the canonical order, never a fabricated
    stack. ``mode`` filters to one interview mode; both are returned by
    default so the lobby can show what the other mode offers.
    """
    if mode is not None and mode not in MODES:
        raise ValueError(f"unknown interview mode {mode!r}")
    families, skill_tokens = _role_view(role)
    title = str((role or {}).get("title") or (role or {}).get("role_title") or "")
    title_tokens = _tokens(title)
    ranked: list[dict] = []
    for index, (slug, spec) in enumerate(_REGISTRY.items()):
        if mode is not None and spec.mode != mode:
            continue
        matched_families = sorted(
            family
            for family in spec.role_families
            if family in families or title_tokens.intersection(FAMILY_ALIASES.get(family, ()))
        )
        matched_skills = [
            skill for skill in spec.skills if (tag := _stems(skill)) and tag <= skill_tokens
        ][:3]
        score = (2 if matched_families else 0) + 2 * len(matched_skills)
        if score:
            reason = ", ".join(_humanize(s) for s in matched_skills)
            family_label = matched_families[0] if matched_families else ""
            if spec.mode == BEHAVIORAL:
                if reason and family_label:
                    why = (
                        f"{family_label.capitalize()} role — behavioral practice covering {reason}."
                    )
                elif reason:
                    why = f"Behavioral practice covering {reason}."
                else:
                    why = f"{family_label.capitalize()} role — STAR behavioral practice for this track."
            elif reason and family_label:
                why = f"{family_label.capitalize()} role — its stack includes {reason}."
            elif reason:
                why = f"Its stack includes {reason}."
            else:
                why = f"{family_label.capitalize()} role — systems-level practice for this track."
        else:
            matched_families = []
            why = "No stack tags matched — this is from the general practice set."
        ranked.append(
            {
                "id": slug,
                "title": spec.title,
                "difficulty": spec.difficulty,
                "duration_sec": spec.duration_sec,
                "mode": spec.mode,
                "matched_families": matched_families,
                "matched_skills": matched_skills,
                "score": score,
                "match_strength": "role" if score else "general",
                "why": why,
                "_order": index,
            }
        )
    ranked.sort(key=lambda row: (-row["score"], row["_order"]))
    for row in ranked:
        row.pop("_order", None)
    return ranked


_BEHAVIORAL_ROLE_HINTS = frozenset(
    {
        "product",
        "design",
        "designer",
        "program",
        "project",
        "marketing",
        "sales",
        "operations",
        "recruiter",
        "people",
        "customer",
        "success",
        "analyst",
    }
)


def recommended_mode(role: dict | None) -> str:
    """The mode the lobby should preselect for a role.

    Engineering roles default to coding. Non-engineering roles with explicit
    system-design stack tags default to discussion. Explicit product/design/
    non-engineering role titles recommend behavioral; missing, unknown or
    untagged roles keep the existing discussion fallback.
    """
    families, skill_tokens = _role_view(role)
    engineering = {"backend", "frontend", "fullstack", "data", "ml", "platform", "sre"}
    if families & engineering:
        return CODING
    if skill_tokens and any(row["matched_skills"] for row in rank_problems(role, mode=DISCUSSION)):
        return DISCUSSION
    title = str((role or {}).get("title") or (role or {}).get("role_title") or "").strip()
    if title and _tokens(title) & _BEHAVIORAL_ROLE_HINTS:
        return BEHAVIORAL
    return DISCUSSION


def best_problem_for_role(role: dict | None, *, mode: str = CODING) -> str | None:
    """Top ranked slug for a role, or None when no *skill* tag matched.

    Family-only matches are deliberately not a suggestion: "Data Analyst" with
    a spreadsheet skill would otherwise claim a family fit it cannot justify.
    The ranking still exposes those rows (with a reason), the hint does not.
    """
    if not role:
        return None
    for row in rank_problems(role, mode=mode):
        if row["matched_skills"]:
            return row["id"]
    return None


# Resume-side difficulty bands — the SAME rule the learning path applies to
# its LeetCode pool (app/learning/discovery.py: junior Easy; mid-level
# Easy+Medium; senior Medium+Hard), restated here in the live bank's
# lowercase difficulty vocabulary so both features speak one language.
RESUME_HINT_BANDS: dict[str, tuple[str, ...]] = {
    "mid-level": ("easy", "medium"),
    "senior": ("medium", "hard"),
}
DEFAULT_RESUME_HINT_BAND: tuple[str, ...] = ("easy",)


def problem_in_band(experience_level: str, slug: str) -> bool:
    """True when `slug`'s difficulty is served to this experience band.

    An unknown level (no parsed record, or a new level name) keeps the
    easy-only default, matching the learning path's historical default.
    """
    allowed = RESUME_HINT_BANDS.get(str(experience_level), DEFAULT_RESUME_HINT_BAND)
    return PROBLEMS[slug]["difficulty"] in allowed
