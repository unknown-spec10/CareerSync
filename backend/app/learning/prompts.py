"""Learning-path prompt text and JSON repair.

The pipeline makes two chat-provider calls on the happy path:

1. :func:`diagnose_objectives` — a compact digest of the actual interview
   debrief in, 3–4 concrete learning objectives out (each carrying two
   YouTube queries and LeetCode tag/difficulty hints). A provider failure
   degrades to :func:`deterministic_objectives`, built in Python from the
   same digest, so retrieval and assembly can still run.
2. :func:`assemble_curriculum` — the objectives plus scored candidate cards
   (videos ``V1..``, problems ``P1..``) in, a week-by-week curriculum picking
   resources by ref out. The caller hydrates/validates the refs and, on a
   parseable-but-invalid reply, gets exactly one repair retry with the
   validation error fed back (:func:`assemble_curriculum`'s
   ``repair_feedback``). An unparseable reply raises
   :class:`ProviderOutputUnavailable` immediately — no template is ever
   substituted for a paid artefact.

``skill_gaps`` is deliberately *not* model output any more: the generator
computes it deterministically from the debrief rubric scores.
"""

import json
import logging
import re
from typing import Any

from ..core import llm_json
from ..core.llm_router import llm_router
from ..core.role_taxonomy import resolve_role

logger = logging.getLogger(__name__)


class ProviderOutputUnavailable(RuntimeError):
    """The assembly provider produced no usable (parseable) learning-path JSON.

    A paid generation must carry real model output or abort: a template is never
    served in its place. The generator propagates this before any write or charge, and
    the router answers 502 with a fixed public detail (never the provider's raw text).
    """


_PROVIDER_OUTPUT_MESSAGE = "The learning path could not be generated right now. Please try again."

_MAX_OBJECTIVES = 4
_DIFFICULTIES = ("Easy", "Medium", "Hard")
_HABIT_RUBRIC_KEYS = frozenset({"communication", "ai_collaboration"})


def parse_json_payload(content: str) -> Any:
    """Repair a chat-provider reply into Python data.

    Delegates to :func:`app.core.llm_json.parse_json_payload` so markdown
    fences and surrounding prose are stripped consistently. Malformed or
    truncated output raises ``json.JSONDecodeError``/``ValueError``; the
    assembly caller aborts on it.
    """
    return llm_json.parse_json_payload(content)


# ---------------------------------------------------------------------------
# Call #1 — diagnose concrete objectives from the debrief digest
# ---------------------------------------------------------------------------

LEARNING_PATH_DIAGNOSE_PROMPT = """You are diagnosing concrete learning objectives for a student after a mock coding interview.

Student context:
- Target role: {target_role}
- Experience level: {experience_level}

Interview debrief digest (JSON):
{digest_json}

Output exactly 3 to 4 concrete learning objectives (fewer only if the digest genuinely contains less evidence). An objective is a specific behaviour to learn — e.g. "check empty input and boundary cases before writing loop logic" — never a broad rubric label like "Code Quality".

If the student scored at or above 0.6 on every rubric dimension, switch to level-up mode: aim the objectives at their lowest relative dimensions and at harder, interview-ready depth, instead of inventing weaknesses they do not have.

For each objective provide:
- "title": the concrete objective, one short sentence fragment.
- "evidence": the specific digest evidence it comes from (a rubric summary, key moment, or study-plan item), paraphrased briefly.
- "youtube_queries": exactly two specific search queries, [primary, backup]. Make each specific enough to find a focused tutorial (e.g. "python binary search edge cases tutorial"), not just the topic name.
- "leetcode_tags": topic tags for practice problems (e.g. ["array", "hash table"]). Use [] for a pure communication/AI-collaboration habit with no natural problem tag.
- "leetcode_difficulty_hint": "Easy", "Medium", "Hard", or null.
- "kind": "coding" for a technical gap, or "habit_drill" when the gap is pure communication or AI collaboration (no code concept to learn).

Do NOT emit skill_gaps — that map is computed deterministically from the rubric scores by the caller.

Respond ONLY with a valid JSON object, no markdown fences, no explanations:
{{"objectives": [{{"title": "...", "evidence": "...", "youtube_queries": ["...", "..."], "leetcode_tags": ["..."], "leetcode_difficulty_hint": "Medium", "kind": "coding"}}]}}
"""


def _clean_str(value: Any, limit: int) -> str:
    return str(value or "").strip()[:limit]


def _extract_queries(item: dict[str, Any], title: str) -> list[str]:
    """Normalise the [primary, backup] YouTube queries of one objective."""
    raw = item.get("youtube_queries")
    queries: list[str] = []
    if isinstance(raw, dict):
        raw = [raw.get("primary"), raw.get("backup")]
    if isinstance(raw, str):
        raw = [raw]
    if isinstance(raw, list):
        for entry in raw:
            query = _clean_str(entry, 200)
            if query and query not in queries:
                queries.append(query)
    if not queries:
        single = _clean_str(item.get("query"), 200)
        if single:
            queries.append(single)
    short_title = title[:80]
    if not queries:
        queries.append(f"{short_title} tutorial")
    if len(queries) == 1:
        backup = f"{short_title} explained"
        queries.append(backup if backup != queries[0] else f"{queries[0]} for beginners")
    return queries[:2]


def _normalise_objectives(raw: Any) -> list[dict[str, Any]]:
    """Validate/normalise a diagnose reply into the internal objective shape.

    Objective ids (``O1``…) are assigned here, in reply order, so refs the
    assembly call makes can be checked against a map Python owns. Malformed
    entries are skipped; callers fall back deterministically when nothing
    usable survives.
    """
    items: list[Any] = []
    if isinstance(raw, dict) and isinstance(raw.get("objectives"), list):
        items = raw["objectives"]
    elif isinstance(raw, list):
        items = raw
    objectives: list[dict[str, Any]] = []
    seen_titles = set()
    for item in items:
        if not isinstance(item, dict):
            continue
        title = _clean_str(item.get("title") or item.get("objective"), 200)
        if not title or title.lower() in seen_titles:
            continue
        seen_titles.add(title.lower())
        hint = item.get("leetcode_difficulty_hint")
        hint = _clean_str(hint, 16).capitalize() if isinstance(hint, str) else ""
        kind = _clean_str(item.get("kind"), 32).lower()
        if item.get("is_coding") is False:
            kind = "habit_drill"
        tags: list[str] = []
        raw_tags = item.get("leetcode_tags")
        if isinstance(raw_tags, list):
            for tag in raw_tags:
                cleaned = _clean_str(tag, 60)
                if cleaned and cleaned not in tags:
                    tags.append(cleaned)
        objectives.append(
            {
                "id": f"O{len(objectives) + 1}",
                "title": title,
                "evidence": _clean_str(item.get("evidence"), 500),
                "youtube_queries": _extract_queries(item, title),
                "leetcode_tags": tags,
                "leetcode_difficulty_hint": hint if hint in _DIFFICULTIES else None,
                "kind": "habit_drill"
                if kind in ("habit_drill", "habit", "non-coding", "non_coding")
                else "coding",
            }
        )
        if len(objectives) >= _MAX_OBJECTIVES:
            break
    return objectives


def _title_tags(title: str) -> list[str]:
    words = [
        word
        for word in re.findall(r"[a-z0-9+#]+", title.lower())
        if len(word) > 2 and word not in {"and", "the", "for", "with", "before", "after"}
    ]
    tags: list[str] = []
    for word in words:
        if word not in tags:
            tags.append(word)
    return tags[:5]


def deterministic_objectives(
    digest: dict[str, Any],
    experience_level: str,
) -> list[dict[str, Any]]:
    """Objectives built in Python from the digest — the Call #1 fallback.

    Priority order mirrors the diagnosis the model would make: weakest rubric
    summaries first, then study-plan items, then key-moment headlines, then
    the remaining (stronger) rubric summaries so a level-up student still gets
    depth objectives aimed at their lowest relative dimensions.
    """
    hint_by_level = {"junior": "Easy", "mid-level": "Medium", "senior": "Hard"}
    hint = hint_by_level.get(experience_level, "Easy")

    entries: list[dict[str, Any]] = []  # {title, evidence, kind}

    def add(title: str, evidence: str, kind: str = "coding") -> None:
        title = _clean_str(title, 200)
        if not title or len(entries) >= _MAX_OBJECTIVES:
            return
        if any(e["title"].lower() == title.lower() for e in entries):
            return
        entries.append({"title": title, "evidence": _clean_str(evidence, 500), "kind": kind})

    rubric = [r for r in (digest.get("rubric") or []) if isinstance(r, dict)]
    for row in rubric:
        if row.get("fraction", 1.0) < 0.6 and _clean_str(row.get("summary"), 400):
            kind = "habit_drill" if row.get("key") in _HABIT_RUBRIC_KEYS else "coding"
            add(
                row["summary"],
                f"{row.get('label', '')} ({row.get('score')}/{row.get('max')}): {row['summary']}",
                kind,
            )
    for plan_item in digest.get("study_plan") or []:
        if isinstance(plan_item, dict):
            add(plan_item.get("title", ""), plan_item.get("detail") or plan_item.get("title", ""))
    for moment in digest.get("key_moments") or []:
        if isinstance(moment, dict):
            add(moment.get("headline", ""), moment.get("note") or moment.get("headline", ""))
    for row in rubric:  # level-up / fill: strongest remaining evidence, weakest first
        if _clean_str(row.get("summary"), 400):
            kind = "habit_drill" if row.get("key") in _HABIT_RUBRIC_KEYS else "coding"
            add(
                row["summary"],
                f"{row.get('label', '')} ({row.get('score')}/{row.get('max')}): {row['summary']}",
                kind,
            )
    if not entries:
        add(
            "Software Engineering Core fundamentals",
            _clean_str(digest.get("executive_summary"), 500)
            or "No detailed debrief evidence available.",
        )

    objectives: list[dict[str, Any]] = []
    for entry in entries:
        title = entry["title"]
        short_title = title[:80]
        objectives.append(
            {
                "id": f"O{len(objectives) + 1}",
                "title": title,
                "evidence": entry["evidence"],
                "youtube_queries": [
                    f"{short_title} tutorial",
                    f"{short_title} explained for beginners",
                ],
                "leetcode_tags": _title_tags(title),
                "leetcode_difficulty_hint": hint,
                "kind": entry["kind"],
            }
        )
    return objectives


def diagnose_objectives(
    digest: dict[str, Any],
    target_role: str,
    experience_level: str,
) -> list[dict[str, Any]]:
    """LLM Call #1: the debrief digest in, concrete objectives out.

    On any provider/parse failure — or a reply with no usable objective — the
    deterministic fallback built from the same digest is returned, so the
    retrieval and assembly stages can still run. Never raises for provider
    reasons.
    """
    try:
        prompt = LEARNING_PATH_DIAGNOSE_PROMPT.format(
            target_role=resolve_role(target_role),
            experience_level=experience_level,
            digest_json=json.dumps(digest, indent=2)[:12000],
        )
        res = llm_router.generate_chat_completion(
            messages=[{"role": "user", "content": prompt}],
            provider=None,
            capability="chat",
            temperature=0.2,
            max_tokens=1200,
            response_format={"type": "json_object"},
        )
        objectives = _normalise_objectives(parse_json_payload(res["content"]))
        if objectives:
            return objectives
        logger.warning(
            "Diagnose reply carried no usable objective; using the deterministic fallback."
        )
    except Exception as e:
        logger.warning(
            "Diagnose call failed (%s); using the deterministic fallback.", type(e).__name__
        )
    return deterministic_objectives(digest, experience_level)


LEARNING_PATH_GOAL_DIAGNOSE_PROMPT = """You are diagnosing concrete learning objectives for a student building a targeted study roadmap without a prior mock interview.

Student context:
- Target role: {target_role}
- Experience level: {experience_level}
- Source: {source}

Target focus skills (JSON):
{focus_skills_json}

Output 3 to 4 concrete learning objectives (or one per focus skill if fewer than 3 skills were provided) that directly cover the student's target focus skills for this role and experience level. Each objective must be a specific, practical capability to build — never a vague label.

For each objective provide:
- "title": the concrete objective, one short sentence fragment.
- "evidence": a brief explanation of why this skill matters for a {experience_level} {target_role}.
- "youtube_queries": exactly two specific search queries, [primary, backup]. Make each specific enough to find a focused tutorial (e.g. "sql query optimization indexing tutorial"), not just the topic name.
- "leetcode_tags": topic tags for practice problems (e.g. ["dynamic programming", "array"]). Use [] for a non-algorithmic or habit topic with no natural problem tag.
- "leetcode_difficulty_hint": "Easy", "Medium", "Hard", or null.
- "kind": "coding" for a technical skill, or "habit_drill" for a pure communication/collaboration habit.

Do NOT emit skill_gaps — that map is computed deterministically by the caller.

Respond ONLY with a valid JSON object, no markdown fences, no explanations:
{{"objectives": [{{"title": "...", "evidence": "...", "youtube_queries": ["...", "..."], "leetcode_tags": ["..."], "leetcode_difficulty_hint": "Medium", "kind": "coding"}}]}}
"""


def deterministic_goal_objectives(
    focus_skills: list[str],
    target_role: str,
    experience_level: str,
) -> list[dict[str, Any]]:
    """Objectives built in Python from target focus skills — Call #1 fallback for standalone paths."""
    canonical_role = resolve_role(target_role)
    hint_by_level = {"junior": "Easy", "mid-level": "Medium", "senior": "Hard"}
    hint = hint_by_level.get(experience_level, "Medium")

    cleaned_skills: list[str] = []
    seen: set[str] = set()
    for raw in focus_skills:
        skill = _clean_str(raw, 80)
        if skill and skill.lower() not in seen:
            seen.add(skill.lower())
            cleaned_skills.append(skill)
        if len(cleaned_skills) >= _MAX_OBJECTIVES:
            break

    if not cleaned_skills:
        cleaned_skills = [f"{canonical_role} Core Fundamentals"]

    objectives: list[dict[str, Any]] = []
    for index, skill in enumerate(cleaned_skills, start=1):
        title = f"Build practical fluency in {skill}"
        objectives.append(
            {
                "id": f"O{index}",
                "title": title,
                "evidence": f"Selected focus skill for {experience_level} {canonical_role} preparation.",
                "youtube_queries": [
                    f"{skill} {canonical_role.lower()} tutorial",
                    f"{skill} interview preparation explained",
                ],
                "leetcode_tags": _title_tags(skill),
                "leetcode_difficulty_hint": hint,
                "kind": "coding",
            }
        )
    return objectives


def diagnose_goal_objectives(
    focus_skills: list[str],
    target_role: str,
    experience_level: str,
    *,
    source: str = "manual",
) -> list[dict[str, Any]]:
    """LLM Call #1 for standalone (manual or job-linked) learning paths.

    Classifies ``target_role`` through :func:`resolve_role` before constructing
    the prompt so arbitrary caller text or PII can never reach the model. Falls
    back deterministically on any provider/parse failure.
    """
    canonical_role = resolve_role(target_role)
    try:
        prompt = LEARNING_PATH_GOAL_DIAGNOSE_PROMPT.format(
            target_role=canonical_role,
            experience_level=experience_level,
            source="missing required skills from a target job"
            if source == "job"
            else "student-selected focus skills",
            focus_skills_json=json.dumps(focus_skills[:5], indent=2),
        )
        res = llm_router.generate_chat_completion(
            messages=[{"role": "user", "content": prompt}],
            provider=None,
            capability="chat",
            temperature=0.2,
            max_tokens=1200,
            response_format={"type": "json_object"},
        )
        objectives = _normalise_objectives(parse_json_payload(res["content"]))
        if objectives:
            return objectives
        logger.warning(
            "Goal diagnose reply carried no usable objective; using the deterministic fallback."
        )
    except Exception as e:
        logger.warning(
            "Goal diagnose call failed (%s); using the deterministic fallback.", type(e).__name__
        )
    return deterministic_goal_objectives(focus_skills, canonical_role, experience_level)


# ---------------------------------------------------------------------------
# Call #2 — grounded curriculum assembly over retrieved candidates
# ---------------------------------------------------------------------------

LEARNING_PATH_ASSEMBLE_PROMPT = """You are designing a personalized learning curriculum for a student after a mock coding interview. You are given concrete learning objectives and shortlists of real retrieved resources (videos V1.., problems P1..). Build the curriculum by picking resources by ref — semantic fit is your judgement: read the titles, channels, durations, descriptions and tags.

Student context:
- Target role: {target_role}
- Experience level: {experience_level}

Learning objectives (JSON):
{objectives_json}

Video candidates (JSON):
{video_candidates_json}

Practice problem candidates (JSON):
{problem_candidates_json}
{repair_section}
Generate a JSON object with exactly these keys:
- "roadmap_stages": one stage per learning objective, in the same order, Week 1..N. Each stage has exactly: "week", "objective_ref" (the objective id, e.g. "O1"), "title", "skill_focus", "action", "why_recommended", "what_it_achieves", "video_ref", "problems".
  - "title" is a 3-6 word label naming what the week builds ("Merge intervals end-to-end", "Async scheduling foundations"). It is the heading rendered on the stage card: never a sentence, never a list of clauses. "skill_focus" stays the full sentence describing the focus in this student's context.
  - "video_ref" MUST be a candidate ref (e.g. "V4") or null. Pick null when no retrieved video truly fits the stage — an honest stage with no video is better than a loosely related one. Never invent a video id or URL. Never reuse a ref across stages.
  - "problems" is a list of {{"problem_ref": "P2", "practice_focus": "one line tying this problem to the student's gap"}} picked from the candidates, or [] when no candidate fits. Never reuse a ref across stages. For a habit-drill objective (communication / AI collaboration), you may still assign a problem as a practice vehicle and use practice_focus to prescribe the drill, e.g. narrating constraints, brute-force complexity and two edge cases aloud for four minutes before writing code — but only from the candidates listed above; when that list is empty, "problems" must be [].
- "recommended_projects": 1 to 2 tightly scoped builds anchored to the student's target role and top two objectives. Each has "title", "description" (including concrete acceptance criteria), and "skills_practiced" (array of strings). NO URLs anywhere in projects.
{availability_section}
Do NOT emit skill_gaps, priority_skills, practice_problems or recommended_courses — the caller derives/hydrates those.

Respond ONLY with valid JSON. No markdown fences, no explanations.
"""


def assemble_curriculum(
    objectives: list[dict[str, Any]],
    video_candidates: list[dict[str, Any]],
    problem_candidates: list[dict[str, Any]],
    target_role: str,
    experience_level: str,
    repair_feedback: str | None = None,
) -> Any:
    """LLM Call #2: objectives + candidate cards in, curriculum JSON out.

    Returns the parsed reply as-is (shape validation and ref hydration are
    the generator's job, so a parseable-but-invalid reply can be sent back
    once as repair feedback). Only a provider failure or an *unparseable*
    reply raises :class:`ProviderOutputUnavailable`.
    """
    # An empty candidate list has no refs to pick — say so as an explicit rule
    # (overriding the generic V4/P2 examples above) instead of letting the
    # shape pressure of the schema talk the model into inventing "V1"/"P1"
    # and burning the single repair pass on an impossible correction. This
    # covers the no-YouTube-key path, an empty LeetCode pool, and objectives
    # that are all habit drills with no problem candidates.
    availability_lines: list[str] = []
    if not video_candidates:
        availability_lines.append(
            '- The video candidate list is EMPTY: every stage\'s "video_ref" MUST be null. '
            'There are no V-refs to pick — never invent one, not even "V1".'
        )
    if not problem_candidates:
        availability_lines.append(
            '- The practice problem candidate list is EMPTY: every stage\'s "problems" MUST be []. '
            'There are no P-refs to pick — never invent one, not even "P1". This applies to '
            "habit-drill objectives too: no problem vehicle can be assigned when the list is empty."
        )
    availability_section = ""
    if availability_lines:
        availability_section = (
            "\nCandidate availability — these rules override the generic ref examples above:\n"
            + "\n".join(availability_lines)
            + "\n"
        )

    if not video_candidates and not problem_candidates:
        ref_instruction = (
            "Set every video_ref to null and every problems list to [] — both candidate "
            "lists are empty, so no ref exists to use."
        )
    elif not video_candidates:
        ref_instruction = (
            "Set every video_ref to null — the video candidate list is empty. "
            "Problem refs must still come from the candidate list."
        )
    elif not problem_candidates:
        ref_instruction = (
            "Set every problems list to [] — the problem candidate list is empty. "
            "Video refs must still come from the candidate list."
        )
    else:
        ref_instruction = "Keep every video_ref/problem_ref a ref from the candidate lists above."

    repair_section = ""
    if repair_feedback:
        repair_section = (
            "\nYour previous reply failed validation:\n"
            f"{repair_feedback}\n"
            "Return a corrected, complete JSON object that fixes exactly that. "
            f"{ref_instruction}\n"
        )
    try:
        prompt = LEARNING_PATH_ASSEMBLE_PROMPT.format(
            target_role=resolve_role(target_role),
            experience_level=experience_level,
            objectives_json=json.dumps(
                [
                    {
                        "id": obj.get("id"),
                        "title": obj.get("title"),
                        "evidence": obj.get("evidence"),
                        "kind": obj.get("kind"),
                        "leetcode_tags": obj.get("leetcode_tags"),
                        "leetcode_difficulty_hint": obj.get("leetcode_difficulty_hint"),
                    }
                    for obj in objectives
                ],
                indent=2,
            ),
            video_candidates_json=json.dumps(video_candidates, indent=2),
            problem_candidates_json=json.dumps(problem_candidates, indent=2),
            availability_section=availability_section,
            repair_section=repair_section,
        )
        res = llm_router.generate_chat_completion(
            messages=[{"role": "user", "content": prompt}],
            provider=None,
            capability="chat",
            temperature=0.3,
            max_tokens=3000,
            response_format={"type": "json_object"},
        )
        return parse_json_payload(res["content"])
    except Exception as e:
        # Log the exception type only: a provider's raw reply is never echoed to the
        # client or persisted. No template substitution for a paid artefact.
        logger.error("Learning path assembly failed (%s); aborting.", type(e).__name__)
        raise ProviderOutputUnavailable(_PROVIDER_OUTPUT_MESSAGE) from e
