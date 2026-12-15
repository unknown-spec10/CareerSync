import logging

from ...resume.profile_view import skill_names
from ..embedder import Embedder

logger = logging.getLogger(__name__)


def build_job_skills_payload(job) -> str:
    """Build the canonical required-skills text used as the job-skills embedding payload."""
    return ", ".join(skill_names(job.required_skills))


class SemanticScorer:
    """Tier 2: Semantic Skill Matching via Embeddings.

    Exposes cosine similarity matching between a user's skills and a job's required skills.
    Applicant skill embeddings are persisted to applicant_embeddings (suffix='_skills')
    so repeated recommendation runs reuse the cached vector (no recompute after first run).
    Raises GeminiEmbeddingUnavailable (legacy name) only if the local model fails,
    allowing ranking.py to fall back to TF-IDF.
    """

    def __init__(self, embedder: Embedder):
        self.embedder = embedder

    def score(self, user_skills: list, job, applicant=None) -> float:
        """Score semantic overlap between user skills and job required skills.

        Args:
            user_skills: List of skill dicts or strings from parsed resume.
            job:         SQLAlchemy Job ORM object.
            applicant:   SQLAlchemy Applicant ORM object. When provided, the skill
                         embedding is persisted to DB for reuse on future runs.
        """
        user_skill_names = skill_names(user_skills)

        if not user_skill_names:
            return 0.0

        user_skills_text = ", ".join(user_skill_names)
        instruction = "Represent this skill set for semantic similarity matching:"

        # Use persistent applicant cache when applicant object is available
        if applicant is not None:
            user_vector = self.embedder.get_applicant_embedding(
                applicant=applicant,
                text=user_skills_text,
                suffix="_skills",
                instruction=instruction,
            )
        else:
            # Fallback: embed on-the-fly (no caching — avoids DB dependency)
            user_vector = self.embedder.embed(user_skills_text, instruction=instruction)

        # Get or compute cached job embedding vector
        job_vector = self.embedder.get_job_embedding(job.id, build_job_skills_payload, job)

        similarity = self.embedder.cosine_similarity(user_vector, job_vector)
        return min(1.0, max(0.0, float(similarity)))
