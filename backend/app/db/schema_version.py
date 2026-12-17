"""The single source of truth for the Alembic head the app expects.

The application never imports Alembic. It reads ``alembic_version`` and compares
it with this constant; the container entrypoint is the only place that runs
migrations. ``tests/test_alembic_migrations.py`` parses the revision files and
fails if this constant drifts from the actual head.
"""

SCHEMA_HEAD = "0013"

# The baseline every pre-Alembic database was converged to by
# ``ensure_schema_shims``. The bootstrap stamps this revision first, then runs
# the later migrations, so a legacy file receives every table/column added since.
SCHEMA_BASELINE = "0001"

# The tables that baseline (and the baked/replicated demo file) contains. A
# legacy database missing any of these is partial and must not be stamped;
# tables introduced by later migrations (e.g. unrecognized_skills_queue) are
# created by the upgrade that follows the stamp, so they are deliberately absent.
SCHEMA_BASELINE_TABLES = frozenset(
    {
        "applicant_embeddings",
        "applicants",
        "audit_logs",
        "canonical_skills",
        "credit_accounts",
        "credit_transactions",
        "credit_usage_stats",
        "employers",
        "human_reviews",
        "interview_answers",
        "interview_questions",
        "interview_sessions",
        "job_applications",
        "job_embeddings",
        "job_embeddings_cache",
        "job_metadata",
        "job_recommendations",
        "jobs",
        "learning_paths",
        "llm_parsed_records",
        "rate_limit_state",
        "security_attempts",
        "system_configurations",
        "uploads",
        "user_feedback",
        "users",
    }
)
