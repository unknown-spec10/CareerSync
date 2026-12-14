"""AI Guru for live sessions: cumulative candidate_profile from debriefs.

Adapted from the old interview/ai_guru.py with the same output contract
(the ``candidate_profile`` JSON the AiGuruPage renders) and the same
transaction discipline (read phase committed before the provider call, short
write transaction after). The latest session's evidence is the debrief
payload + transcript tail instead of per-answer grades. Returns None (and
persists nothing) when the provider is unavailable — never a fake profile.
"""
import json
import logging
from typing import Optional

from sqlalchemy.orm import Session as DBSession

from ..core.llm_router import llm_router
from ..core.role_taxonomy import resolve_role
from ..core.time import utcnow
from ..db import Applicant, LiveDebrief, LiveSession, LiveTurn
from .adapters import debrief_missing_concepts, debrief_weak_skills
from .evaluation import parse_json_object
from .problems import role_skills

logger = logging.getLogger(__name__)

AI_GURU_PROMPT = """You are analyzing the technical live interview performance of a candidate to build a living, cumulative model of their strengths, weaknesses, role readiness, and technical growth.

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
6. In 'technical_skills', map specific skills evaluated (e.g. "Problem Solving", "Code Quality", "Communication", "AI Collaboration"). For each:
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
) -> Optional[dict]:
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


def generate_live_ai_guru_profile(
    applicant_id: int, db: DBSession, latest_session_id: Optional[str] = None
) -> Optional[dict]:
    """Regenerate the cumulative profile from READY live sessions.

    Called on demand by GET /ai-guru (serialized per applicant via
    ``ai_guru_locks``) when the stored profile is missing or older than the
    newest scored session. Best-effort: returns None on provider failure so
    the caller can fall back to any existing profile.
    """
    try:
        applicant = db.query(Applicant).filter_by(id=applicant_id).first()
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
            db.query(LiveSession)
            .filter(
                LiveSession.applicant_id == applicant_id,
                LiveSession.status == "ready",
                LiveSession.overall_score.isnot(None),
            )
            .order_by(LiveSession.created_at.asc())
            .all()
        )
        if not sessions:
            logger.warning("Live AI Guru: no READY scored sessions for applicant %d", applicant_id)
            return None

        latest = next((s for s in sessions if s.id == latest_session_id), sessions[-1])
        past_sessions = [s for s in sessions if s.id != latest.id]

        debrief_row = db.get(LiveDebrief, latest.id)
        payload = (debrief_row.payload or {}) if debrief_row else {}
        transcript = (
            db.query(LiveTurn)
            .filter(LiveTurn.session_id == latest.id)
            .order_by(LiveTurn.id)
            .all()
        )
        convo = "\n".join(
            f"{'Candidate' if t.role == 'candidate' else 'Interviewer'}: {t.text}" for t in transcript
        )

        latest_session_data = {
            "session_id": latest.id,
            "problem": latest.problem.title if latest.problem else latest.problem_id,
            "difficulty": latest.problem.difficulty if latest.problem else None,
            # Mode and role shape what the debrief graded: a discussion round
            # says nothing about code quality, and a role says which stack the
            # candidate was measured against.
            "mode": latest.mode or "coding",
            "role": (latest.role_context or {}).get("title") if latest.role_context else latest.role_title,
            "role_skills": role_skills(latest.role_context),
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

        applicant_row = db.query(Applicant).filter_by(id=applicant_id).first()
        if not applicant_row:
            logger.error("Live AI Guru: Applicant %d disappeared before the profile write", applicant_id)
            db.rollback()
            return None
        applicant_row.candidate_profile = profile_json
        db.commit()
        return profile_json
    except Exception:
        logger.exception("Live AI Guru generation failed for applicant %s", applicant_id)
        db.rollback()
        return None
