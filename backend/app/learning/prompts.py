"""Learning-path prompt text and JSON repair.

Extracted from :mod:`app.learning.generator` (P1-10) with no behaviour change.
Both chat-provider calls of the learning-path pipeline live here: the
search-query generator and the path-structuring call, together with the
shared JSON repair (:func:`parse_json_payload`) and their template fallbacks.
"""
import json
import logging
from typing import Any, Dict, List

from ..core.llm_router import llm_router
from ..interview.prompts import LEARNING_PATH_QUERY_GENERATION_PROMPT

logger = logging.getLogger(__name__)


LEARNING_PATH_STRUCTURE_PROMPT = """You are building a personalized learning path for a student.

Student context:
- Target role: {target_role}
- Experience: {experience_level}
- Weak skills: {weak_skills}
- Missing concepts: {missing_concepts}

YouTube videos found:
{video_context}

Generate a complete learning path JSON with these exact keys:
- skill_gaps: object mapping skill -> "weak" or "moderate"
- priority_skills: top 3 skills to focus on, ordered by priority
- roadmap_stages: array of stages. Include EXACT key names: week, skill_focus, action, why_recommended, what_it_achieves, and optionally video (which MUST use ONLY the video objects provided above in the context! Do NOT invent video IDs or URLs. If no video is available for a skill, omit the video field entirely). In 'why_recommended', explain why this conceptual milestone/video is recommended for their target career/skill gaps. In 'what_it_achieves', explain what concrete capability or skill understanding they will achieve upon completion.
- practice_problems: array of compact practice problems. Include exact keys: title, platform, difficulty, url.
- recommended_projects: array of projects. Include exact keys: title, description, skills_practiced (array).

Respond ONLY with valid JSON. No markdown fences (e.g. no ```json), no explanations.
"""


def parse_json_payload(content: str) -> Any:
    """Repair a chat-provider reply into Python data.

    Providers occasionally wrap JSON in markdown fences despite the prompt.
    The historical repair is preserved exactly: when the reply starts with a
    fence, take the fenced section and drop a leading ``json`` marker, then
    parse. Malformed output raises (``json.JSONDecodeError``/``ValueError``);
    callers fall back to their templates.
    """
    raw = (content or "").strip()
    if raw.startswith("```"):
        raw = raw.split("```")[1]
        if raw.startswith("json"):
            raw = raw[4:]
    raw = raw.strip()
    return json.loads(raw)


def generate_search_queries(
    weak_skills: List[str],
    missing_concepts: str,
    target_role: str,
    experience_level: str,
    groq_client: Any = None
) -> List[Dict[str, Any]]:
    """
    One chat-provider call. Prompt instructs: respond ONLY with a JSON array, no markdown, no preamble.
    """
    try:
        prompt = LEARNING_PATH_QUERY_GENERATION_PROMPT.format(
            weak_skills=", ".join(weak_skills),
            target_role=target_role,
            experience_level=experience_level,
            missing_concepts=missing_concepts
        )

        res = llm_router.generate_chat_completion(
            messages=[{"role": "user", "content": prompt}],
            provider=None,
            capability="chat",
            temperature=0.2,
            max_tokens=800
        )
        queries = parse_json_payload(res["content"])
        if isinstance(queries, list):
            return queries
        return []
    except Exception as e:
        logger.error("Error generating search queries via chat provider: %s", e)
        # Fallback template-based query builder
        fallback = []
        for skill in weak_skills:
            fallback.append({
                "skill": skill,
                "query": f"{skill} full tutorial for beginners 2024",
                "priority": "high"
            })
        return fallback


def build_learning_path_json(
    weak_skills: List[str],
    filtered_videos_by_skill: Dict[str, List[Dict[str, Any]]],
    target_role: str,
    experience_level: str,
    missing_concepts: str,
    groq_client: Any = None
) -> Dict[str, Any]:
    """
    One chat-provider call. Structuring complete path JSON with exact key fields.
    """
    try:
        # Prepare context by taking top 2 candidate videos per skill
        clean_context = {}
        for skill, v_list in filtered_videos_by_skill.items():
            clean_context[skill] = [
                {
                    "video_id": v.get("video_id"),
                    "title": v.get("title"),
                    "channel_title": v.get("channel_title") or v.get("channel") or "",
                    "thumbnail_url": v.get("thumbnail_url") or v.get("thumbnail") or "",
                    "url": v.get("url") or f"https://www.youtube.com/watch?v={v.get('video_id')}",
                    "duration_minutes": v.get("duration_minutes", 0)
                }
                for v in v_list[:2]
            ]

        prompt = LEARNING_PATH_STRUCTURE_PROMPT.format(
            target_role=target_role,
            experience_level=experience_level,
            weak_skills=", ".join(weak_skills),
            missing_concepts=missing_concepts,
            video_context=json.dumps(clean_context, indent=2),
        )
        res = llm_router.generate_chat_completion(
            messages=[{"role": "user", "content": prompt}],
            provider=None,
            capability="chat",
            temperature=0.3,
            max_tokens=1500
        )
        path_data = parse_json_payload(res["content"])
        # The prompt asks for a JSON object; a list (e.g. a stray query array or
        # a provider returning the wrong shape) must fall back to the template
        # instead of crashing the orchestrator on subscripting.
        if not isinstance(path_data, dict):
            raise ValueError(
                f"learning path response must be a JSON object, got {type(path_data).__name__}"
            )
        return path_data
    except Exception as e:
        logger.error("Error building learning path JSON: %s", e)
        # Muted fallback payload structure
        stages = []
        for i, skill in enumerate(weak_skills):
            stage = {
                "week": f"Week {i+1}",
                "skill_focus": skill,
                "action": f"Master core syntax and paradigms in {skill}.",
                "why_recommended": f"Focusing on {skill} is critical because technical mastery in this domain forms the foundation for professional developer roles.",
                "what_it_achieves": f"You will achieve core architectural understanding and practical implementation confidence in {skill} concepts."
            }
            if skill in filtered_videos_by_skill and filtered_videos_by_skill[skill]:
                v = filtered_videos_by_skill[skill][0]
                stage["video"] = {
                    "video_id": v.get("video_id"),
                    "title": v.get("title"),
                    "channel_title": v.get("channel_title") or v.get("channel") or "",
                    "thumbnail_url": v.get("thumbnail_url") or v.get("thumbnail") or "",
                    "url": v.get("url") or f"https://www.youtube.com/watch?v={v.get('video_id')}",
                    "duration_minutes": v.get("duration_minutes", 0)
                }
            stages.append(stage)

        return {
            "skill_gaps": {skill: "weak" for skill in weak_skills},
            "priority_skills": weak_skills[:3],
            "roadmap_stages": stages,
            "practice_problems": [
                {"title": f"Solve easy problems in {weak_skills[0]}", "platform": "LeetCode", "difficulty": "Easy", "url": "https://leetcode.com"}
            ],
            "recommended_projects": [
                {"title": f"{weak_skills[0]} Starter Project", "description": "Apply week concepts in a clean application.", "skills_practiced": [weak_skills[0]]}
            ],
            "source": "llm_generated",
        }
