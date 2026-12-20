"""AI Guru for live sessions: cumulative candidate_profile from debriefs.

Adapted from the old interview/ai_guru.py with the same output contract
(the ``candidate_profile`` JSON the AiGuruPage renders) and the same
transaction discipline (read phase committed before the provider call, short
write transaction after). The latest session's evidence is the debrief
payload + transcript tail instead of per-answer grades. Returns None (and
persists nothing) when the provider is unavailable — never a fake profile.
"""

import datetime
import json
import logging
import re
from collections.abc import Sequence
from dataclasses import dataclass

from sqlalchemy import select
from sqlalchemy.orm import Session as DBSession

from ..core.llm_router import llm_router
from ..core.role_taxonomy import resolve_role
from ..core.time import utcnow
from ..db import Applicant, LiveDebrief, LiveProblem, LiveSession, LiveTurn
from .adapters import (
    RUBRIC_LABELS,
    STRONG_RUBRIC_FRACTION,
    WEAK_RUBRIC_FRACTION,
    debrief_missing_concepts,
    debrief_weak_skills,
)
from .evaluation import parse_json_object, required_rubric
from .problems import BEHAVIORAL, CODING, DISCUSSION, PROBLEMS, rank_problems, role_skills

logger = logging.getLogger(__name__)

AI_GURU_PROMPT = """You are analyzing the live interview performance of a candidate (coding, system-design discussion, and behavioral STAR formats) to build a living, cumulative model of their strengths, weaknesses, role readiness, and growth.

Inputs provided:
1. Candidate Resume details: {resume_context}
2. Previous cumulative AI profile JSON (if any): {current_profile_json}
3. The latest completed live interview debrief (rubric scores and summaries, key moments, study plan, weak areas, and a transcript excerpt): {latest_session_data}
4. High-level summaries of all past sessions: {past_sessions_summary}

Your objective:
Generate an updated, cumulative candidate profile JSON. It MUST merge previous knowledge with the latest session data to paint a comprehensive, text-based and score-based trajectory of the candidate.

Strictest Rules for JSON Output:
1. Return ONLY valid JSON. No markdown boxes, no backticks (```json ... ```), no introductory or concluding text.
2. In 'summary', write a high-level behavioural profile of the candidate that captures their actual persona: how they explain technical concepts (conceptual vs. system design), how they handle time pressure, their communication strengths, and how their style shifts under probing.
3. In 'strengths', list 3-5 bulleted technical and behavioral strengths.
4. In 'weaknesses', list 3-5 technical gaps or behavioral habits needing improvement (e.g. struggles under time pressure, lacks examples in code design).
5. In 'answer_patterns', perform an in-depth behavioral analysis focusing on:
   - 'explanation_depth': Does the candidate provide surface-level or detailed answers?
   - 'example_coverage': Do they give concrete examples or keep answers abstract?
   - 'time_pressure': How do they perform under pressure?
   - 'context_assumption': Do they explain things clearly or assume too much pre-existing context?
6. In 'technical_skills', map specific skills evaluated (e.g. "Problem Solving", "Code Quality", "Communication", "AI Collaboration", "STAR Story Structure", "Ownership & Impact", "Reflection & Growth"). For each:
   - 'level': "Strong" | "Good" | "Moderate" | "Needs Work"
   - 'score_history': list of average scores (0.0 to 1.0) across all sessions where it was tested, in chronological order.
   - 'trend_summary': a one-sentence summary of their trajectory for this skill.
7. In 'role_readiness', output a percentage score (0 to 100) indicating suitability for:
   - 'junior': percentage
   - 'mid_level': percentage
   - 'senior': percentage
   - 'verdict': a 1-2 sentence overall summary of which role tier they are ready for and where the gaps lie.

Do NOT emit 'sessions_count', 'last_updated' or any other provenance field: the
server derives those from the interview rows and overwrites anything you send,
so guessing them only puts a wrong date on the page.

Expected JSON Structure:
{{
  "summary": "...",
  "strengths": ["...", "...", "..."],
  "weaknesses": ["...", "...", "..."],
  "answer_patterns": {{
    "explanation_depth": "...",
    "example_coverage": "...",
    "time_pressure": "...",
    "context_assumption": "..."
  }},
  "technical_skills": {{
    "SkillName": {{
      "level": "...",
      "score_history": [0.35, 0.62, 0.85],
      "trend_summary": "..."
    }}
  }},
  "role_readiness": {{
    "junior": 85,
    "mid_level": 60,
    "senior": 25,
    "verdict": "..."
  }}
}}
"""


def _evaluate_with_llm(
    resume_context: str,
    current_profile_json: str,
    latest_session_data: str,
    past_sessions_summary: str,
) -> dict | None:
    prompt = AI_GURU_PROMPT.format(
        resume_context=resume_context,
        current_profile_json=current_profile_json,
        latest_session_data=latest_session_data,
        past_sessions_summary=past_sessions_summary,
    )
    try:
        res = llm_router.generate_chat_completion(
            messages=[{"role": "user", "content": prompt}],
            provider=None,
            capability="chat",
            temperature=0.3,
            # 1500 truncated the live prompt's profile JSON mid-object in
            # the real run (invalid JSON, profile never persisted). 4000
            # matches the debrief budget; parse_json_object tolerates
            # fences/wrapping on top.
            max_tokens=4000,
            response_format={"type": "json_object"},
        )
        return parse_json_object(res["content"])
    except Exception as err:
        logger.error("Live AI Guru: Failed to generate profile via LLMRouter: %s", err)
        return None


@dataclass(frozen=True, slots=True)
class ScoredSessionSummary:
    """Scalar projection of a READY scored LiveSession row (omits session notepad/role_context)."""

    id: str
    problem_id: str
    mode: str | None
    overall_score: float | None
    completed_at: datetime.datetime | None
    created_at: datetime.datetime
    role_title: str | None
    problem_title: str | None = None
    debrief_payload: dict | None = None


def fetch_scored_session_summaries(db: DBSession, applicant_id: int) -> list[ScoredSessionSummary]:
    """Chronological list (oldest first) of projected READY scored live sessions."""
    rows = db.execute(
        select(
            LiveSession.id,
            LiveSession.problem_id,
            LiveSession.mode,
            LiveSession.overall_score,
            LiveSession.completed_at,
            LiveSession.created_at,
            LiveSession.role_title,
            LiveProblem.title.label("problem_title"),
            LiveDebrief.payload.label("debrief_payload"),
        )
        .outerjoin(LiveProblem, LiveProblem.id == LiveSession.problem_id)
        .outerjoin(LiveDebrief, LiveDebrief.session_id == LiveSession.id)
        .where(
            LiveSession.applicant_id == applicant_id,
            LiveSession.status == "ready",
            LiveSession.overall_score.isnot(None),
        )
        .order_by(LiveSession.completed_at.asc(), LiveSession.created_at.asc())
    ).all()
    return [
        ScoredSessionSummary(
            id=row.id,
            problem_id=row.problem_id,
            mode=row.mode,
            overall_score=row.overall_score,
            completed_at=row.completed_at,
            created_at=row.created_at,
            role_title=row.role_title,
            problem_title=row.problem_title,
            debrief_payload=row.debrief_payload if isinstance(row.debrief_payload, dict) else None,
        )
        for row in rows
    ]


def generate_live_ai_guru_profile(
    applicant_id: int,
    db: DBSession,
    latest_session_id: str | None = None,
    scored_sessions: Sequence[ScoredSessionSummary | LiveSession] | None = None,
) -> dict | None:
    """Regenerate the cumulative profile from READY live sessions.

    Called at debrief finalize (best-effort: the caller logs and continues
    on None) and by GET /ai-guru when no profile exists yet.
    """
    try:
        applicant = db.scalars(select(Applicant).where(Applicant.id == applicant_id)).first()
        if not applicant:
            logger.error("Live AI Guru: Applicant %d not found", applicant_id)
            return None

        from ..resume.profile_view import summary_fields

        fields = summary_fields(applicant.parsed_record)
        resume_context = {
            "name": applicant.display_name or fields["name"] or "Candidate",
            "location": f"{applicant.location_city or ''}, {applicant.location_state or ''}",
            "target_role": resolve_role(fields["target_role"]),
            "experience_years": fields["experience_years"],
            "skills": fields["skills"],
            "projects": fields["projects"],
        }

        sessions = (
            list(scored_sessions)
            if scored_sessions is not None
            else fetch_scored_session_summaries(db, applicant_id)
        )
        if not sessions:
            logger.warning("Live AI Guru: no READY scored sessions for applicant %d", applicant_id)
            return None

        latest = next((s for s in sessions if s.id == latest_session_id), sessions[-1])
        past_sessions = [s for s in sessions if s.id != latest.id]

        latest_details = db.execute(
            select(
                LiveSession.role_context,
                LiveProblem.title.label("problem_title"),
                LiveProblem.difficulty.label("problem_difficulty"),
            )
            .outerjoin(LiveProblem, LiveProblem.id == LiveSession.problem_id)
            .where(LiveSession.id == latest.id)
            .limit(1)
        ).first()
        latest_role_context = latest_details.role_context if latest_details else None
        latest_problem_title = (
            latest_details.problem_title
            if latest_details and latest_details.problem_title is not None
            else latest.problem_id
        )
        latest_problem_difficulty = latest_details.problem_difficulty if latest_details else None

        debrief_row = db.get(LiveDebrief, latest.id)
        payload = (debrief_row.payload or {}) if debrief_row else {}
        transcript = db.scalars(
            select(LiveTurn).where(LiveTurn.session_id == latest.id).order_by(LiveTurn.id)
        ).all()
        convo = "\n".join(
            f"{'Candidate' if t.role == 'candidate' else 'Interviewer'}: {t.text}"
            for t in transcript
        )

        latest_session_data = {
            "session_id": latest.id,
            "problem": latest_problem_title,
            "difficulty": latest_problem_difficulty,
            # Mode and role shape what the debrief graded: a discussion round
            # says nothing about code quality, and a role says which stack the
            # candidate was measured against.
            "mode": latest.mode or "coding",
            "role": (latest_role_context or {}).get("title")
            if latest_role_context
            else latest.role_title,
            "role_skills": role_skills(latest_role_context),
            "overall_score": latest.overall_score,
            "executive_summary": payload.get("executive_summary"),
            "rubric": payload.get("rubric"),
            "weak_skills": debrief_weak_skills(payload),
            "missing_concepts": debrief_missing_concepts(payload),
            "key_moments": payload.get("key_moments"),
            "study_plan": payload.get("study_plan"),
            "transcript_excerpt": convo[-6000:],
        }
        past_summary = [
            {
                "session_id": s.id,
                "date": (s.completed_at or s.created_at).isoformat(),
                "overall_score": s.overall_score,
                "mode": s.mode or "coding",
                "role": s.role_title,
            }
            for s in past_sessions
        ]
        previous_profile = applicant.candidate_profile or {}

        # End the read transaction before the provider call (see the old
        # ai_guru.py step 5b for why pinning SQLite through it is a defect).
        db.commit()

        if not llm_router.is_chat_available():
            logger.info("Live AI Guru: LLM unavailable. Skipping profile generation.")
            return None
        profile_json = _evaluate_with_llm(
            resume_context=json.dumps(resume_context),
            current_profile_json=json.dumps(previous_profile),
            latest_session_data=json.dumps(latest_session_data),
            past_sessions_summary=json.dumps(past_summary),
        )
        if not profile_json:
            logger.warning("Live AI Guru: chat-provider call failed or returned None.")
            return None

        # Provenance is server truth, never model output. The provider used to
        # be asked to increment `sessions_count` and stamp `last_updated`; it
        # copied the previous date and incremented a counter the demo seed had
        # planted, so the page said "last analyzed June" forever.
        profile_json["sessions_count"] = len(sessions)
        profile_json["last_updated"] = utcnow().isoformat()
        profile_json["generated_from_session_id"] = latest.id

        applicant_row = db.scalars(select(Applicant).where(Applicant.id == applicant_id)).first()
        if not applicant_row:
            logger.error(
                "Live AI Guru: Applicant %d disappeared before the profile write", applicant_id
            )
            db.rollback()
            return None
        applicant_row.candidate_profile = profile_json
        db.commit()
        return profile_json
    except Exception:
        logger.exception("Live AI Guru generation failed for applicant %s", applicant_id)
        db.rollback()
        return None


_BEHAVIORAL_TOKEN_WORDS = frozenset(
    {
        "star",
        "behavioral",
        "behavioural",
        "leadership",
        "conflict",
        "ownership",
        "stakeholder",
        "mentor",
        "mentoring",
        "coaching",
        "influence",
        "ambiguity",
        "storytelling",
        "teamwork",
        "collaboration",
    }
)
_BEHAVIORAL_PHRASES = (
    "prioritiz",
    "cross-functional",
    "cross functional",
    "star method",
    "star format",
    "star interview",
    "star story",
)


def _has_behavioral_keyword(lower: str) -> bool:
    """Whole-token behavioral match; never substring-match 'star' in 'start'."""
    tokens = set(re.findall(r"[a-z0-9]+", lower))
    if tokens & _BEHAVIORAL_TOKEN_WORDS:
        return True
    return any(phrase in lower for phrase in _BEHAVIORAL_PHRASES)


_BEHAVIORAL_KEYWORD_SLUGS: tuple[tuple[tuple[str, ...], str], ...] = (
    (
        ("roadmap", "cross-functional", "stakeholder", "influence", "alignment"),
        "cross-functional-roadmap-conflict",
    ),
    (("ambigu", "leadership", "initiative", "decision", "ownership"), "leading-under-ambiguity"),
    (
        ("failure", "mistake", "postmortem", "accountability", "reflection", "recover"),
        "recovering-from-a-failure",
    ),
    (
        ("conflict", "disagree", "teammate", "manager", "pushback", "communication"),
        "resolving-team-conflict",
    ),
    (
        ("prioritiz", "deadline", "competing", "scope", "resource"),
        "prioritizing-competing-deadlines",
    ),
    (("mentor", "coach", "growth", "feedback", "teamwork", "bar"), "mentoring-and-raising-the-bar"),
)

_DISCUSSION_KEYWORDS = (
    "system design",
    "architecture",
    "distributed",
    "scalab",
    "scaling",
    "partition",
    "failure mode",
    "reliability",
    "webhook",
    "observability",
    "latency",
    "incident",
    "rag",
    "dashboard",
    "trade-off",
    "tradeoff",
)

_WEAKNESS_KEYWORD_SLUGS: tuple[tuple[tuple[str, ...], str], ...] = (
    (("edge case", "boundary", "validation", "input", "parser", "bracket"), "bracket-validation"),
    (("interval", "schedul", "overlap", "sort"), "merge-intervals"),
    (("cache", "evict", "ttl", "expir", "redis", "lru"), "lru-cache"),
    (("rate limit", "throttl", "quota", "concurren", "window"), "rate-limiter"),
    (("stream", "heap", "median", "top-k", "top k", "rank"), "top-k-stream"),
    (("event", "pubsub", "pub/sub", "frontend", "react", "dom"), "event-bus"),
    (("dependenc", "graph", "topological", "build", "pipeline"), "build-order"),
    (("sql", "query", "join", "database", "revenue"), "top-customers"),
    (("buffer", "ring", "memory", "capacity", "embedded"), "ring-buffer"),
    (("string", "text", "token", "frequency", "time pressure", "pacing"), "word-frequency"),
)

_FALLBACK_PRACTICE_SLUGS: tuple[str, ...] = (
    "rate-limiter",
    "lru-cache",
    "merge-intervals",
    "bracket-validation",
    "notification-webhook-system",
)


def _prefer_unused_slug(ranked: list[dict], used_slugs: set[str]) -> str | None:
    """Pick the best-ranked problem slug that has not already been suggested."""
    for row in ranked:
        if row["id"] in PROBLEMS and row["id"] not in used_slugs:
            return row["id"]
    return None


def _match_practice_slug(weakness: str, used_slugs: set[str], fallback_index: int) -> str:
    """Deterministically map a weakness description to a problem slug in PROBLEMS."""
    lower = weakness.lower()

    if _has_behavioral_keyword(lower):
        ranked_behavioral = rank_problems(
            {"title": weakness, "skills": [weakness]}, mode=BEHAVIORAL
        )
        if ranked_behavioral and ranked_behavioral[0]["score"] > 0:
            chosen = _prefer_unused_slug(ranked_behavioral, used_slugs)
            if chosen:
                return chosen
        for keywords, slug in _BEHAVIORAL_KEYWORD_SLUGS:
            if slug in PROBLEMS and slug not in used_slugs and any(kw in lower for kw in keywords):
                return slug

    if any(kw in lower for kw in _DISCUSSION_KEYWORDS):
        ranked_discussion = rank_problems(
            {"title": weakness, "skills": [weakness]}, mode=DISCUSSION
        )
        if ranked_discussion and ranked_discussion[0]["score"] > 0:
            chosen = _prefer_unused_slug(ranked_discussion, used_slugs)
            if chosen:
                return chosen
        for row in ranked_discussion:
            if row["id"] in PROBLEMS and row["id"] not in used_slugs:
                return row["id"]
        if ranked_discussion:
            return ranked_discussion[0]["id"]

    # Generic weaknesses should not be pulled into behavioral practice merely
    # because a STAR scenario happens to share a skill tag (e.g. "Communication").
    ranked = [
        row
        for row in rank_problems({"title": weakness, "skills": [weakness]})
        if row.get("mode") != BEHAVIORAL
    ]
    if ranked and ranked[0]["score"] > 0:
        chosen = _prefer_unused_slug(ranked, used_slugs)
        if chosen:
            return chosen

    for keywords, slug in _WEAKNESS_KEYWORD_SLUGS:
        if slug in PROBLEMS and slug not in used_slugs and any(kw in lower for kw in keywords):
            return slug

    for offset in range(len(_FALLBACK_PRACTICE_SLUGS)):
        candidate = _FALLBACK_PRACTICE_SLUGS[
            (fallback_index + offset) % len(_FALLBACK_PRACTICE_SLUGS)
        ]
        if candidate in PROBLEMS and candidate not in used_slugs:
            return candidate
    return next(iter(PROBLEMS))


def build_practice_links(weaknesses: list[str]) -> list[dict]:
    """Build deterministic practice links for each weakness string."""
    links: list[dict] = []
    used: set[str] = set()
    for idx, raw in enumerate(weaknesses or []):
        weakness = str(raw or "").strip()
        if not weakness:
            continue
        slug = _match_practice_slug(weakness, used, idx)
        used.add(slug)
        problem = PROBLEMS[slug]
        mode = problem.get("mode") or CODING
        links.append(
            {
                "weakness": weakness,
                "problem_slug": slug,
                "problem_title": problem["title"],
                "mode": mode,
                "url": f"/dashboard/interview?problem={slug}&mode={mode}",
            }
        )
    return links


def build_session_links(
    scored_sessions: Sequence[ScoredSessionSummary | LiveSession],
) -> list[dict]:
    """Build chronological debrief links from scored READY session summaries or rows."""
    links: list[dict] = []
    for s in scored_sessions:
        completed = s.completed_at or s.created_at
        links.append(
            {
                "session_id": s.id,
                "problem_id": s.problem_id,
                "mode": s.mode or CODING,
                "overall_score": s.overall_score,
                "completed_at": completed.isoformat() if completed else None,
                "url": f"/dashboard/interview/results/{s.id}",
            }
        )
    return links


def _normalize_skill_name(name: str) -> str:
    return re.sub(r"[^a-z0-9]+", " ", name.lower()).strip()


_CANONICAL_RUBRIC_LOOKUP: dict[str, str] = {}
for _rubric_key, _rubric_label in RUBRIC_LABELS.items():
    _CANONICAL_RUBRIC_LOOKUP[_rubric_key] = _rubric_key
    _CANONICAL_RUBRIC_LOOKUP[_normalize_skill_name(_rubric_key)] = _rubric_key
    _CANONICAL_RUBRIC_LOOKUP[_normalize_skill_name(_rubric_label)] = _rubric_key


def _canonical_rubric_key(skill_name: str) -> str | None:
    raw = (skill_name or "").strip()
    if not raw:
        return None
    lower = raw.lower()
    if lower in _CANONICAL_RUBRIC_LOOKUP:
        return _CANONICAL_RUBRIC_LOOKUP[lower]
    return _CANONICAL_RUBRIC_LOOKUP.get(_normalize_skill_name(raw))


def _level_from_score(score: float) -> str:
    if score >= STRONG_RUBRIC_FRACTION:
        return "Strong"
    if score >= 0.7:
        return "Good"
    if score >= WEAK_RUBRIC_FRACTION:
        return "Moderate"
    return "Needs Work"


def _resolve_problem_title(session: ScoredSessionSummary | LiveSession) -> str:
    title = getattr(session, "problem_title", None)
    if title:
        return str(title)
    catalog = PROBLEMS.get(session.problem_id)
    if catalog and catalog.get("title"):
        return str(catalog["title"])
    return session.problem_id


def build_skill_trajectories(
    scored_sessions: Sequence[ScoredSessionSummary | LiveSession],
) -> dict[str, dict]:
    """Derive chronological per-rubric-skill score entries from persisted LiveDebrief payloads."""
    trajectories: dict[str, dict] = {}
    for session in scored_sessions:
        payload = getattr(session, "debrief_payload", None)
        if not isinstance(payload, dict):
            continue
        rubric = payload.get("rubric")
        if not isinstance(rubric, dict):
            continue

        mode = session.mode or CODING
        completed = session.completed_at or session.created_at
        completed_iso = completed.isoformat() if completed else None
        problem_title = _resolve_problem_title(session)
        debrief_url = f"/dashboard/interview/results/{session.id}"

        for rubric_key in required_rubric(mode):
            item = rubric.get(rubric_key)
            if not isinstance(item, dict):
                continue
            raw_score = item.get("score")
            raw_max = item.get("max", 5)
            if raw_score is None:
                continue
            try:
                score_val = float(raw_score)
                max_val = float(5 if raw_max is None else raw_max)
            except (TypeError, ValueError):
                continue
            if max_val <= 0:
                continue
            normalized = round(max(0.0, min(1.0, score_val / max_val)), 4)

            bucket = trajectories.setdefault(
                rubric_key,
                {
                    "label": RUBRIC_LABELS.get(rubric_key, rubric_key.replace("_", " ").title()),
                    "rubric_key": rubric_key,
                    "modes": [],
                    "score_history": [],
                    "entries": [],
                },
            )
            if mode not in bucket["modes"]:
                bucket["modes"].append(mode)
            bucket["score_history"].append(normalized)
            bucket["entries"].append(
                {
                    "score": normalized,
                    "session_id": session.id,
                    "mode": mode,
                    "problem_title": problem_title,
                    "completed_at": completed_iso,
                    "url": debrief_url,
                }
            )
    return trajectories


def enrich_technical_skills(
    technical_skills: dict | None,
    scored_sessions: Sequence[ScoredSessionSummary | LiveSession],
) -> dict:
    """Ground technical_skills scores and debrief links in persisted debrief rubrics
    without mutating the input dict. Preserves LLM level and trend_summary."""
    trajectories = build_skill_trajectories(scored_sessions)
    enriched: dict[str, dict] = {}
    consumed: set[str] = set()

    for skill_name, raw_data in (technical_skills or {}).items():
        skill_data = dict(raw_data) if isinstance(raw_data, dict) else {}
        rubric_key = _canonical_rubric_key(skill_name)
        if rubric_key and rubric_key in trajectories and rubric_key not in consumed:
            traj = trajectories[rubric_key]
            consumed.add(rubric_key)
            display_name = traj["label"] if skill_name.lower() == rubric_key else skill_name
            skill_data["score_history"] = list(traj["score_history"])
            skill_data["entries"] = [dict(entry) for entry in traj["entries"]]
            skill_data["rubric_key"] = rubric_key
            skill_data["modes"] = list(traj["modes"])
            enriched[display_name] = skill_data
        else:
            if isinstance(skill_data.get("score_history"), list):
                skill_data["score_history"] = list(skill_data["score_history"])
            enriched[skill_name] = skill_data

    for rubric_key, traj in trajectories.items():
        if rubric_key in consumed:
            continue
        latest_score = traj["score_history"][-1]
        enriched[traj["label"]] = {
            "level": _level_from_score(latest_score),
            "score_history": list(traj["score_history"]),
            "entries": [dict(entry) for entry in traj["entries"]],
            "rubric_key": rubric_key,
            "modes": list(traj["modes"]),
        }

    return enriched


AI_GURU_COACH_SYSTEM = """You are AI Guru, a concise, practical technical interview coach inside CareerSync.
Ground every answer in the candidate's cumulative AI Guru profile, latest mock interview debrief, and parsed resume context below.
If the candidate has no completed mock interviews yet (empty profile and debrief), give role-grounded interview prep advice tailored to their resume context (target role, skills, projects, experience) without inventing mock session scores or debrief facts.
If neither mock interviews nor a parsed resume are available, give concise general technical interview prep advice and invite them to upload a resume or start a mock interview.
Give concrete, actionable habits, checklists, or drill ideas tailored to their actual context.
Keep answers focused (2-5 short bullet points or 1-2 tight paragraphs). Never invent session scores or facts not present in the context.

CANDIDATE RESUME CONTEXT:
{resume_context_json}

CANDIDATE AI GURU PROFILE:
{profile_json}

LATEST MOCK INTERVIEW DEBRIEF:
{latest_debrief_json}
"""

AI_GURU_COACH_MAX_HISTORY = 6


def answer_ai_guru_question(
    applicant_id: int,
    db: DBSession,
    question: str,
    history: list[dict[str, str]] | None = None,
) -> str | None:
    """Answer a coaching question grounded in the candidate's AI Guru profile,
    latest scored debrief, and parsed resume context. Releases the DB
    transaction before the LLM call."""
    applicant = db.scalars(select(Applicant).where(Applicant.id == applicant_id).limit(1)).first()
    if not applicant:
        return None

    from ..resume.profile_view import summary_fields

    fields = summary_fields(applicant.parsed_record)
    resume_context = {
        "has_resume": applicant.parsed_record is not None,
        "name": applicant.display_name or fields["name"] or "Candidate",
        "location": f"{applicant.location_city or ''}, {applicant.location_state or ''}".strip(
            ", "
        ),
        "target_role": resolve_role(fields["target_role"]),
        "experience_years": fields["experience_years"],
        "experience_level": fields["experience_level"],
        "skills": fields["skills"],
        "projects": fields["projects"],
    }

    profile = dict(applicant.candidate_profile or {})
    latest = db.execute(
        select(
            LiveSession.id,
            LiveSession.problem_id,
            LiveSession.mode,
            LiveSession.overall_score,
            LiveProblem.title.label("problem_title"),
        )
        .outerjoin(LiveProblem, LiveProblem.id == LiveSession.problem_id)
        .where(
            LiveSession.applicant_id == applicant_id,
            LiveSession.status == "ready",
            LiveSession.overall_score.isnot(None),
        )
        .order_by(LiveSession.completed_at.desc(), LiveSession.created_at.desc())
        .limit(1)
    ).first()
    latest_debrief_data: dict = {}
    if latest is not None:
        debrief_row = db.get(LiveDebrief, latest.id)
        payload = (debrief_row.payload or {}) if debrief_row else {}
        latest_debrief_data = {
            "session_id": latest.id,
            "problem": latest.problem_title or latest.problem_id,
            "mode": latest.mode or CODING,
            "overall_score": latest.overall_score,
            "executive_summary": payload.get("executive_summary"),
            "rubric": payload.get("rubric"),
            "study_plan": payload.get("study_plan"),
        }

    # End the read transaction before calling the LLM provider.
    db.commit()

    if not llm_router.is_chat_available():
        logger.info("AI Guru coach: LLM unavailable.")
        return None

    system_prompt = AI_GURU_COACH_SYSTEM.format(
        resume_context_json=json.dumps(resume_context)[:3000],
        profile_json=json.dumps(profile)[:6000],
        latest_debrief_json=json.dumps(latest_debrief_data)[:4000],
    )
    messages: list[dict[str, str]] = [{"role": "system", "content": system_prompt}]
    for turn in (history or [])[-AI_GURU_COACH_MAX_HISTORY:]:
        role = turn.get("role")
        text = (turn.get("text") or "").strip()
        if role in ("user", "assistant") and text:
            messages.append({"role": role, "content": text})
    messages.append({"role": "user", "content": question.strip()})

    try:
        res = llm_router.generate_chat_completion(
            messages=messages,
            provider=None,
            capability="chat",
            temperature=0.5,
            max_tokens=800,
        )
        content = (res.get("content") or "").strip()
        return content or None
    except Exception as err:
        logger.error("AI Guru coach: Failed to generate reply via LLMRouter: %s", err)
        return None
