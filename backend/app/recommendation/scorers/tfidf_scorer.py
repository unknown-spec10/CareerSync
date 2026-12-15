import logging
import re

import numpy as np

from ...resume.profile_view import skill_names

logger = logging.getLogger(__name__)


class TfidfScorer:
    """Tier 1: TF-IDF Weighted Skill Matching.

    Scores how important matched skills are in the job text compared to the general corpus of jobs.
    Always runs locally without external API dependencies.
    """

    def __init__(self) -> None:
        self.vectorizer = None
        self.tfidf_matrix = None
        self.row_sums: np.ndarray | None = None
        self.job_id_to_index: dict[int, int] = {}
        self.feature_names = []

    def build_corpus(self, jobs: list) -> None:
        """Construct the corpus TF-IDF representation across all approved jobs."""
        if not jobs:
            logger.warning("No jobs available to build TF-IDF corpus.")
            return

        # Imported here, not at module scope: the router's module-level import
        # graph reaches this scorer through `retrieval`, and scikit-learn is
        # ~1.9 s of a cold start that only a generation request needs.
        from sklearn.feature_extraction.text import TfidfVectorizer

        documents = []
        self.job_id_to_index = {}

        for idx, job in enumerate(jobs):
            self.job_id_to_index[job.id] = idx

            # Collect required and optional skills
            req_skills = skill_names(job.required_skills)
            opt_skills = skill_names(getattr(job, "optional_skills", None))

            skills_text = " ".join(req_skills + opt_skills)
            doc_content = f"{job.title or ''} {job.description or ''} {skills_text}"
            documents.append(doc_content.lower())

        try:
            self.vectorizer = TfidfVectorizer(stop_words="english")
            self.tfidf_matrix = self.vectorizer.fit_transform(documents).tocsr()
            self.row_sums = np.asarray(self.tfidf_matrix.sum(axis=1), dtype=np.float64).ravel()
            self.feature_names = self.vectorizer.get_feature_names_out()
            logger.info(
                f"Built TF-IDF corpus: {len(jobs)} jobs, {len(self.feature_names)} features."
            )
        except Exception as e:
            logger.error(f"Failed to build TF-IDF corpus: {e}", exc_info=True)
            self.vectorizer = None
            self.tfidf_matrix = None
            self.row_sums = None

    def _matched_column_indices(self, user_skills: list) -> list[int]:
        """Extract unique user skill tokens that exist in the corpus vocabulary."""
        user_tokens: set[str] = set()
        for name in skill_names(user_skills):
            user_tokens.update(re.findall(r"\b\w+\b", name.lower()))

        if not user_tokens:
            return []

        vocab = self.vectorizer.vocabulary_
        return [vocab[token] for token in user_tokens if token in vocab]

    def score(self, user_skills: list, job_id: int) -> float:
        """Calculate the TF-IDF matching score between user skills and a specific job."""
        if (
            not self.vectorizer
            or self.tfidf_matrix is None
            or self.row_sums is None
            or job_id not in self.job_id_to_index
        ):
            return 0.0

        job_idx = self.job_id_to_index[job_id]
        total_job_weight = float(self.row_sums[job_idx])
        if total_job_weight == 0.0:
            return 0.0

        col_indices = self._matched_column_indices(user_skills)
        if not col_indices:
            return 0.0

        row_start = self.tfidf_matrix.indptr[job_idx]
        row_end = self.tfidf_matrix.indptr[job_idx + 1]
        row_cols = self.tfidf_matrix.indices[row_start:row_end]
        row_data = self.tfidf_matrix.data[row_start:row_end]
        col_set = set(col_indices)
        matched_weight = sum(
            float(weight) for col, weight in zip(row_cols, row_data) if col in col_set
        )

        score = matched_weight / total_job_weight
        return min(1.0, max(0.0, float(score)))

    def score_many(self, user_skills: list, job_ids: list[int]) -> list[float]:
        """Calculate TF-IDF matching scores for a batch of jobs in one sparse pass."""
        if not job_ids:
            return []

        if not self.vectorizer or self.tfidf_matrix is None or self.row_sums is None:
            return [0.0] * len(job_ids)

        col_indices = self._matched_column_indices(user_skills)
        if not col_indices:
            return [0.0] * len(job_ids)

        query_vec = np.zeros(self.tfidf_matrix.shape[1], dtype=np.float64)
        query_vec[col_indices] = 1.0
        matched_weights = np.asarray(self.tfidf_matrix @ query_vec, dtype=np.float64).ravel()

        scores_all = np.zeros(self.row_sums.shape[0], dtype=np.float64)
        nonzero = self.row_sums > 0.0
        np.divide(matched_weights, self.row_sums, out=scores_all, where=nonzero)
        np.clip(scores_all, 0.0, 1.0, out=scores_all)

        job_id_to_index = self.job_id_to_index
        return [
            float(scores_all[job_id_to_index[job_id]]) if job_id in job_id_to_index else 0.0
            for job_id in job_ids
        ]
