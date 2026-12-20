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
    _PGVECTOR_AVAILABLE,
    LOCAL_EMBEDDING_DIM,
    Base,
    _TolerantVector,
    _vector_column,
)
from .core import (
    Applicant,
    AuditLog,
    Employer,
    SecurityAttempt,
    SystemConfiguration,
    Upload,
    User,
)
from .credits import (
    CreditAccount,
    CreditTransaction,
    CreditUsageStats,
)
from .external import ExternalJobSource, TrackedCompany
from .helpers import (
    SessionLocal,
    active_job_criteria,
    engine,
    init_db,
    setup_ci_schema,
)
from .interview import (
    InterviewAnswer,
    InterviewQuestion,
    InterviewSession,
    LearningPath,
)
from .jobs import (
    HumanReview,
    Job,
    JobAlertNotification,
    JobApplication,
    JobEmbedding,
    JobEmbeddingsCache,
    JobMetadata,
    JobRecommendation,
    SavedSearch,
    UserFeedback,
)
from .live_interview import (
    AiGuruCoachMessage,
    LiveDebrief,
    LiveProblem,
    LiveSession,
    LiveSessionEvent,
    LiveTurn,
)
from .rate_limit import LlmCallBudget, RateLimitState
from .resume_models import (
    ApplicantEmbedding,
    CanonicalSkill,
    LLMParsedRecord,
    UnrecognizedSkillQueue,
)

# Every model module above is imported and registered on Base.metadata now.
setup_ci_schema()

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
    "SavedSearch",
    "JobAlertNotification",
    # external jobs
    "TrackedCompany",
    "ExternalJobSource",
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
    "AiGuruCoachMessage",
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
