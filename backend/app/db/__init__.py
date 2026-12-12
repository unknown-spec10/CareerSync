"""Database package — domain-split ORM models sharing a single ``Base``.

Drop-in replacement for the legacy ``resume_pipeline/db.py`` god-module.
Every name previously importable from ``app.db`` is re-exported
here, so all existing importers keep working unchanged::

    from app.db import User
    from app.db import Base, SessionLocal, engine, init_db, active_job_criteria

Layout:
    base.py          Base, vector-column helpers, embedding dims
    core.py          User, Applicant, Upload, Employer, AuditLog, SecurityAttempt, SystemConfiguration
    jobs.py          Job, JobMetadata, JobRecommendation, JobApplication,
                     JobEmbedding, JobEmbeddingsCache, UserFeedback, HumanReview
    resume_models.py LLMParsedRecord, ApplicantEmbedding, CanonicalSkill
    interview.py     InterviewSession, InterviewQuestion, InterviewAnswer, LearningPath
    credits.py       CreditAccount, CreditTransaction, CreditUsageStats
    helpers.py       engine, SessionLocal, init_db, active_job_criteria
    schema_version.py  SCHEMA_HEAD and the pre-Alembic baseline table set
    alembic_bootstrap.py  one-time convergence/stamp + upgrade for legacy files
"""

from .base import (
    Base,
    _TolerantVector,
    _PGVECTOR_AVAILABLE,
    _vector_column,
    LOCAL_EMBEDDING_DIM,
)
from .core import (
    User,
    Applicant,
    Upload,
    Employer,
    AuditLog,
    SecurityAttempt,
    SystemConfiguration,
)
from .jobs import (
    Job,
    JobMetadata,
    JobRecommendation,
    JobApplication,
    JobEmbedding,
    JobEmbeddingsCache,
    UserFeedback,
    HumanReview,
)
from .resume_models import (
    LLMParsedRecord,
    ApplicantEmbedding,
    CanonicalSkill,
    UnrecognizedSkillQueue,
)
from .interview import (
    InterviewSession,
    InterviewQuestion,
    InterviewAnswer,
    LearningPath,
)
from .live_interview import (
    LiveDebrief,
    LiveProblem,
    LiveSession,
    LiveSessionEvent,
    LiveTurn,
)
from .credits import (
    CreditAccount,
    CreditTransaction,
    CreditUsageStats,
)
from .helpers import (
    engine,
    SessionLocal,
    init_db,
    active_job_criteria,
)
from .rate_limit import LlmCallBudget, RateLimitState

__all__ = [
    # base
    "Base",
    "_TolerantVector",
    "_PGVECTOR_AVAILABLE",
    "_vector_column",
    "LOCAL_EMBEDDING_DIM",
    # core
    "User",
    "Applicant",
    "Upload",
    "Employer",
    "AuditLog",
    "SecurityAttempt",
    "SystemConfiguration",
    # jobs
    "Job",
    "JobMetadata",
    "JobRecommendation",
    "JobApplication",
    "JobEmbedding",
    "JobEmbeddingsCache",
    "UserFeedback",
    "HumanReview",
    # resume_models
    "LLMParsedRecord",
    "ApplicantEmbedding",
    "CanonicalSkill",
    "UnrecognizedSkillQueue",
    # interview
    "InterviewSession",
    "InterviewQuestion",
    "InterviewAnswer",
    "LearningPath",
    # live interview (Cadence engine)
    "LiveProblem",
    "LiveSession",
    "LiveTurn",
    "LiveSessionEvent",
    "LiveDebrief",
    # credits
    "CreditAccount",
    "CreditTransaction",
    "CreditUsageStats",
    # rate limit
    "RateLimitState",
    "LlmCallBudget",
    # helpers
    "engine",
    "SessionLocal",
    "init_db",
    "active_job_criteria",
]
