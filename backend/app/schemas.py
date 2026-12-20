"""
Pydantic models for API request/response schemas
"""

from datetime import UTC, date, datetime
from enum import StrEnum
from typing import Any, Literal
from urllib.parse import urlparse

from pydantic import BaseModel, ConfigDict, EmailStr, Field, field_validator, model_validator


# Auth schemas
class UserRole(StrEnum):
    STUDENT = "student"
    EMPLOYER = "employer"
    ADMIN = "admin"


class UserRegister(BaseModel):
    email: EmailStr
    password: str = Field(..., min_length=8)
    name: str
    role: UserRole
    phone: str | None = None


class Token(BaseModel):
    access_token: str
    token_type: str = "bearer"
    user: dict


class VerifyCodeRequest(BaseModel):
    email: EmailStr
    code: str = Field(..., min_length=4, max_length=16)


class UserResponse(BaseModel):
    id: int
    email: str
    pending_email: str | None = None
    name: str | None
    phone: str | None = None
    profile_picture_url: str | None = None
    role: str
    is_active: bool
    is_verified: bool
    has_password: bool = True
    created_at: datetime

    model_config = ConfigDict(from_attributes=True)


class EmailChangeRequest(BaseModel):
    """Request to start a verified primary email change."""

    model_config = ConfigDict(extra="forbid")

    new_email: str = Field(..., min_length=3, max_length=255)
    current_password: str | None = Field(default=None, max_length=256)


class EmailChangeConfirmRequest(BaseModel):
    """6-digit verification code confirming a pending primary email change."""

    model_config = ConfigDict(extra="forbid")

    code: str = Field(..., min_length=1, max_length=16)


class UserRegisterResponse(UserResponse):
    verification_email_sent: bool = True


class AccountDeleteRequest(BaseModel):
    """Explicit re-authentication payload for self-service account deletion."""

    model_config = ConfigDict(extra="forbid")

    password: str | None = Field(default=None, max_length=256)
    confirm_email: str | None = Field(default=None, max_length=255)
    confirmation_phrase: str | None = Field(default=None, max_length=64)


class AccountDeletionCancelRequest(BaseModel):
    """Token from the emailed cancellation link for a scheduled deletion."""

    model_config = ConfigDict(extra="forbid")

    token: str = Field(min_length=1, max_length=256)


# Job application schemas
class JobApplicationCreate(BaseModel):
    job_id: int | None = None
    cover_letter: str | None = None
    upload_id: int | None = None

    @field_validator("cover_letter")
    @classmethod
    def _normalize_cover_letter(cls, value: str | None) -> str | None:
        if value is None:
            return None
        cleaned = value.strip()
        if len(cleaned) > 5000:
            raise ValueError("Cover letter must be 5000 characters or fewer")
        return cleaned or None


STUDENT_APPLICATION_STATUSES = (
    "applied",
    "under_review",
    "shortlisted",
    "interviewing",
    "offered",
    "accepted",
    "declined",
    "rejected",
    "withdrawn",
)

StudentApplicationStatus = Literal[
    "applied",
    "under_review",
    "shortlisted",
    "interviewing",
    "offered",
    "accepted",
    "declined",
    "rejected",
    "withdrawn",
]


def _normalize_optional_text(value: str | None, *, max_length: int, label: str) -> str | None:
    if value is None:
        return None
    cleaned = value.strip()
    if not cleaned:
        return None
    if len(cleaned) > max_length:
        raise ValueError(f"{label} must be {max_length} characters or fewer")
    return cleaned


def _normalize_required_text(value: str | None, *, max_length: int, label: str) -> str | None:
    if value is None:
        return None
    cleaned = " ".join(value.split()).strip()
    if not cleaned:
        raise ValueError(f"{label} must not be blank")
    if len(cleaned) > max_length:
        raise ValueError(f"{label} must be {max_length} characters or fewer")
    return cleaned


def _validate_external_url(value: str | None) -> str | None:
    if value is None:
        return None
    cleaned = value.strip()
    if not cleaned:
        return None
    if len(cleaned) > 1000:
        raise ValueError("External URL must be 1000 characters or fewer")
    parsed = urlparse(cleaned)
    if parsed.scheme.lower() not in ("http", "https") or not parsed.netloc:
        raise ValueError("External URL must use http:// or https://")
    return cleaned


def _parse_optional_interview_date(value: Any) -> datetime | None:
    if value is None:
        return None
    if isinstance(value, datetime):
        if value.tzinfo is not None:
            return value.astimezone(UTC).replace(tzinfo=None)
        return value
    if isinstance(value, str):
        cleaned = value.strip()
        if not cleaned:
            return None
        if len(cleaned) == 10 and cleaned[4] == "-" and cleaned[7] == "-":
            return datetime.strptime(cleaned, "%Y-%m-%d")
        parsed = datetime.fromisoformat(cleaned.replace("Z", "+00:00"))
        if parsed.tzinfo is not None:
            return parsed.astimezone(UTC).replace(tzinfo=None)
        return parsed
    return value


class JobApplicationResponse(BaseModel):
    id: int
    applicant_id: int | None = None
    user_id: int | None = None
    job_id: int | None = None
    upload_id: int | None = None
    cover_letter: str | None = None
    status: str
    notes: str | None = None
    clicked_at: datetime | None = None
    applied_at: datetime | None = None

    model_config = ConfigDict(from_attributes=True)


class _ExternalApplicationFieldsMixin:
    """Shared field validators for external application create and student update schemas."""

    @field_validator("external_title")
    @classmethod
    def _validate_title(cls, value: str | None) -> str | None:
        return _normalize_required_text(value, max_length=255, label="Job title")

    @field_validator("external_company")
    @classmethod
    def _validate_company(cls, value: str | None) -> str | None:
        return _normalize_required_text(value, max_length=255, label="Company name")

    @field_validator("external_url")
    @classmethod
    def _validate_url(cls, value: str | None) -> str | None:
        return _validate_external_url(value)

    @field_validator("salary_range")
    @classmethod
    def _validate_salary(cls, value: str | None) -> str | None:
        return _normalize_optional_text(value, max_length=120, label="Salary range")

    @field_validator("student_notes")
    @classmethod
    def _validate_notes(cls, value: str | None) -> str | None:
        return _normalize_optional_text(value, max_length=5000, label="Student notes")

    @field_validator("cover_letter")
    @classmethod
    def _validate_cover_letter(cls, value: str | None) -> str | None:
        return _normalize_optional_text(value, max_length=5000, label="Cover letter")

    @field_validator("interview_date", mode="before")
    @classmethod
    def _validate_interview_date(cls, value: Any) -> datetime | None:
        return _parse_optional_interview_date(value)


class ExternalJobApplicationCreate(_ExternalApplicationFieldsMixin, BaseModel):
    """Create a student-tracked external job application (no internal Job row)."""

    external_title: str = Field(..., min_length=1, max_length=255)
    external_company: str = Field(..., min_length=1, max_length=255)
    status: StudentApplicationStatus = "applied"
    external_url: str | None = None
    salary_range: str | None = None
    interview_date: datetime | None = None
    student_notes: str | None = None
    cover_letter: str | None = None


class StudentApplicationUpdate(_ExternalApplicationFieldsMixin, BaseModel):
    """Partial update for student tracking fields and external job metadata."""

    status: StudentApplicationStatus | None = None
    interview_date: datetime | None = None
    salary_range: str | None = None
    student_notes: str | None = None
    external_title: str | None = None
    external_company: str | None = None
    external_url: str | None = None
    cover_letter: str | None = None


CoverLetterTone = Literal["professional", "enthusiastic", "concise"]
CoverLetterLength = Literal["short", "medium", "detailed"]


class CoverLetterGenerateRequest(BaseModel):
    """Request payload for inline AI cover letter generation."""

    job_id: int | None = None
    job_title: str | None = None
    company_name: str | None = None
    job_description: str | None = None
    tone: CoverLetterTone = "professional"
    length: CoverLetterLength = "medium"
    idempotency_key: str | None = Field(default=None, max_length=128)

    @field_validator("tone", "length", mode="before")
    @classmethod
    def _normalize_preset(cls, value: Any) -> Any:
        if isinstance(value, str):
            return value.strip().lower()
        return value

    @field_validator("job_title")
    @classmethod
    def _validate_job_title(cls, value: str | None) -> str | None:
        return _normalize_optional_text(value, max_length=255, label="Job title")

    @field_validator("company_name")
    @classmethod
    def _validate_company_name(cls, value: str | None) -> str | None:
        return _normalize_optional_text(value, max_length=255, label="Company name")

    @field_validator("job_description")
    @classmethod
    def _validate_job_description(cls, value: str | None) -> str | None:
        return _normalize_optional_text(value, max_length=5000, label="Job description")

    @model_validator(mode="after")
    def _validate_role_context(self) -> "CoverLetterGenerateRequest":
        if self.job_id is None and (not self.job_title or not self.company_name):
            raise ValueError("Provide either job_id or both job_title and company_name")
        return self


class CoverLetterGenerateResponse(BaseModel):
    """Generated cover letter draft and updated credit balance."""

    cover_letter: str
    tone: CoverLetterTone
    length: CoverLetterLength
    credits_charged: int
    credits_remaining: int


# Resume library schemas
class ResumeItemResponse(BaseModel):
    """Single active resume entry in the student's multi-resume library."""

    id: int
    label: str
    file_name: str
    is_primary: bool
    created_at: str | None = None
    application_count: int = 0


class ResumeListResponse(BaseModel):
    """List of active resumes for the current student."""

    resumes: list[ResumeItemResponse] = Field(default_factory=list)
    total: int = 0
    max_resumes: int = 10


class ResumeUpdateRequest(BaseModel):
    """Rename a resume label and/or mark it as the primary resume."""

    label: str | None = Field(None, min_length=1, max_length=120)
    is_primary: bool | None = None

    @field_validator("label")
    @classmethod
    def _validate_label(cls, value: str | None) -> str | None:
        if value is None:
            return None
        cleaned = " ".join(value.split()).strip()
        if not cleaned:
            raise ValueError("Resume label must not be blank")
        if len(cleaned) > 120:
            raise ValueError("Resume label must be 120 characters or fewer")
        return cleaned


class ResumeDeleteResponse(BaseModel):
    """Outcome of deleting or soft-archiving a resume."""

    status: str = "ok"
    deleted_id: int
    archived: bool = False
    new_primary_id: int | None = None


# ============================================================
# LEARNING PATH SCHEMAS
# ============================================================


class RoadmapStage(BaseModel):
    """One stage of the generated week-by-week roadmap.

    This is the shape ``app.learning.prompts.assemble_curriculum`` produces (after
    the generator hydrates its V*/P* refs) and persists into
    ``learning_paths.topics_outline``.

    ``week`` stays a union rather than an int: the prompt template writes "Week 3",
    while the offline fallback and some older rows store a bare integer. Coercing one
    into the other would either fail validation or silently rewrite paid content.
    Extra keys are allowed because a row generated before this model existed can hold
    a legacy topic tree (``topic``/``subtopics``) which the detail route must keep
    serving unchanged.
    """

    week: int | str | None = None
    skill_focus: str | None = None
    action: str | None = None
    why_recommended: str | None = None
    what_it_achieves: str | None = None
    video: dict[str, Any] | None = None

    model_config = ConfigDict(extra="allow")


class LearningPathProgressUpdate(BaseModel):
    """Toggle or set completion state for a single item in a learning path."""

    item_key: str = Field(..., min_length=1, max_length=64)
    completed: bool | None = None

    @field_validator("item_key")
    @classmethod
    def _strip_item_key(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("item_key must not be blank")
        return cleaned


class LearningPathTitleUpdate(BaseModel):
    """Rename a learning path title."""

    title: str = Field(..., min_length=1, max_length=160)

    @field_validator("title")
    @classmethod
    def _validate_title(cls, value: str) -> str:
        cleaned = " ".join(value.split()).strip()
        if not cleaned:
            raise ValueError("Title must not be blank")
        if len(cleaned) > 160:
            raise ValueError("Title must be 160 characters or fewer")
        return cleaned


_CANONICAL_STUDY_DAYS = ("mon", "tue", "wed", "thu", "fri", "sat", "sun")
_STUDY_DAY_ALIASES: dict[str, str] = {
    "mon": "mon",
    "monday": "mon",
    "tue": "tue",
    "tues": "tue",
    "tuesday": "tue",
    "wed": "wed",
    "wednesday": "wed",
    "thu": "thu",
    "thur": "thu",
    "thurs": "thu",
    "thursday": "thu",
    "fri": "fri",
    "friday": "fri",
    "sat": "sat",
    "saturday": "sat",
    "sun": "sun",
    "sunday": "sun",
}


def _normalize_study_days(value: list[str] | None) -> list[str] | None:
    if value is None:
        return None
    normalized: set[str] = set()
    for raw in value:
        token = str(raw or "").strip().lower()
        if not token:
            continue
        canonical = _STUDY_DAY_ALIASES.get(token)
        if canonical is None:
            raise ValueError(f"Unsupported study day: {raw!r}")
        normalized.add(canonical)
    if not normalized:
        return None
    return [day for day in _CANONICAL_STUDY_DAYS if day in normalized]


def _validate_target_completion_date(value: date | None) -> date | None:
    if value is not None and value < datetime.now(UTC).date():
        raise ValueError("Target completion date cannot be in the past")
    return value


class LearningPathScheduleUpdate(BaseModel):
    """Set or update target completion date, preferred study days, and weekly study hours."""

    target_completion_date: date | None = None
    weekly_study_hours: int | None = Field(None, ge=1, le=60)
    preferred_study_days: list[str] | None = None

    @field_validator("target_completion_date")
    @classmethod
    def _validate_target_date(cls, value: date | None) -> date | None:
        return _validate_target_completion_date(value)

    @field_validator("preferred_study_days")
    @classmethod
    def _validate_study_days(cls, value: list[str] | None) -> list[str] | None:
        return _normalize_study_days(value)


class MatchedInterviewSkill(BaseModel):
    """Live mock interview scenario matched deterministically to a learning path skill."""

    skill: str
    level: str | None = None
    problem_slug: str
    problem_title: str
    mode: str
    difficulty: str
    duration_sec: int
    matched_skills: list[str] = Field(default_factory=list)
    verified: bool = False


class LearningPathGenerateRequest(BaseModel):
    """Request payload for standalone learning path generation (manual or job mode)."""

    job_id: int | None = Field(None, gt=0)
    target_role: str | None = Field(None, max_length=120)
    experience_level: Literal["junior", "mid-level", "senior"] | None = None
    focus_skills: list[str] | None = None
    idempotency_key: str | None = Field(None, max_length=128)
    target_completion_date: date | None = None
    weekly_study_hours: int | None = Field(None, ge=1, le=60)
    preferred_study_days: list[str] | None = None

    @field_validator("target_completion_date")
    @classmethod
    def _validate_target_date(cls, value: date | None) -> date | None:
        return _validate_target_completion_date(value)

    @field_validator("preferred_study_days")
    @classmethod
    def _validate_preferred_study_days(cls, value: list[str] | None) -> list[str] | None:
        return _normalize_study_days(value)

    @field_validator("idempotency_key")
    @classmethod
    def _normalize_idempotency_key(cls, value: str | None) -> str | None:
        if value is None:
            return None
        cleaned = value.strip()
        return cleaned or None

    @field_validator("focus_skills")
    @classmethod
    def _normalize_focus_skills(cls, value: list[str] | None) -> list[str] | None:
        if value is None:
            return None
        cleaned: list[str] = []
        seen: set[str] = set()
        for raw in value:
            skill = " ".join(str(raw or "").split()).strip()
            if not skill:
                continue
            if len(skill) > 80:
                raise ValueError("Each focus skill must be 80 characters or fewer")
            if (
                "@" in skill
                or "://" in skill
                or any(token in skill for token in ("<", ">", "{", "}", "`"))
            ):
                raise ValueError("Focus skills must be skill names, not contact details or markup")
            key = skill.casefold()
            if key not in seen:
                seen.add(key)
                cleaned.append(skill)
        if len(cleaned) > 5:
            raise ValueError("Select at most 5 focus skills")
        return cleaned

    @model_validator(mode="after")
    def _reject_mixed_job_and_manual_fields(self):
        if self.job_id is not None and any(
            value is not None
            for value in (self.target_role, self.experience_level, self.focus_skills)
        ):
            raise ValueError("Provide either job_id or manual goal fields, not both")
        return self


class LearningPathResponse(BaseModel):
    """Personalized learning path"""

    id: int
    applicant_id: int
    job_id: int | None = None
    title: str | None = None
    generated_from: str
    # Interview sessions use UUIDs, and learning_paths.source_session_id is a
    # String(36) holding one. It was typed int here, which made every
    # interview-generated path fail response validation with `int_parsing`.
    source_session_id: str | None
    # Provenance of the paid payload, persisted on the row at generation time so
    # the detail GET reports the same value the POST returned.
    generation_source: str = "llm_generated"
    skill_gaps: dict[str, Any]
    recommended_courses: list[dict[str, Any]] | None
    recommended_projects: list[dict[str, Any]] | None
    practice_problems: list[dict[str, Any]] | None
    topics_outline: list[RoadmapStage] | None
    priority_skills: list[str] | None
    status: str
    progress_percentage: float
    completed_items: list[str] = Field(default_factory=list)
    target_completion_date: date | None = None
    weekly_study_hours: int | None = None
    preferred_study_days: list[str] | None = None
    pacing_status: Literal["on_track", "behind", "ahead"] | None = None
    milestone_due_dates: dict[str, str] = Field(default_factory=dict)
    matched_interviews: list[MatchedInterviewSkill] = Field(default_factory=list)
    # Soft-delete bookkeeping is on the row, not inside `skill_gaps`. The list page
    # splits active vs. trash on these and computes the 30-day countdown from
    # `deleted_at`.
    is_deleted: bool = False
    deleted_at: datetime | None = None
    already_exists: bool | None = None
    created_at: datetime
    updated_at: datetime

    @field_validator("completed_items", mode="before")
    @classmethod
    def _default_completed_items(cls, value: Any) -> list[str]:
        if value is None:
            return []
        return list(value)

    @model_validator(mode="after")
    def _ensure_display_title(self) -> "LearningPathResponse":
        if not self.title or not self.title.strip():
            from .learning.paths import build_default_title

            self.title = build_default_title(self.priority_skills, self.skill_gaps, path_id=self.id)
        return self

    model_config = ConfigDict(from_attributes=True)


class LearningPathSummary(BaseModel):
    """List projection for ``GET /api/learning-paths/applicant/{applicant_id}``.

    The four generated documents (``topics_outline``, ``recommended_courses``,
    ``recommended_projects``, ``practice_problems``) dominate a row and are only
    rendered by the detail page, which fetches ``LearningPathResponse`` by id.
    The trash split and countdown read the top-level ``is_deleted``/``deleted_at``
    columns (they used to be smuggled through ``skill_gaps``).
    """

    id: int
    title: str | None = None
    skill_gaps: dict[str, Any]
    priority_skills: list[str] | None
    status: str
    progress_percentage: float
    is_deleted: bool = False
    deleted_at: datetime | None = None
    created_at: datetime

    @model_validator(mode="after")
    def _ensure_display_title(self) -> "LearningPathSummary":
        if not self.title or not self.title.strip():
            from .learning.paths import build_default_title

            self.title = build_default_title(self.priority_skills, self.skill_gaps, path_id=self.id)
        return self

    model_config = ConfigDict(from_attributes=True)


# ============================================================
# CREDIT SYSTEM SCHEMAS
# ============================================================


class CreditPackOption(BaseModel):
    """Configured one-time credit pack available for purchase"""

    id: str
    label: str
    credits: int
    price_display: str | None = None


class CreditAccountResponse(BaseModel):
    """Credit account summary"""

    current_credits: int
    weekly_limit: int
    is_premium: bool
    next_refill_days: int
    next_refill_hours: int
    next_refill_at: str
    daily_reset_at: str | None = None
    usage_today: dict[str, int]
    usage_this_week: dict[str, int]
    limits: dict[str, int]
    costs: dict[str, int]
    checkout_enabled: bool = False
    portal_enabled: bool = False
    demo_switching_enabled: bool = False
    subscription_status: str | None = None
    credit_packs: list[CreditPackOption] = Field(default_factory=list)


class CreditTransactionResponse(BaseModel):
    """Credit transaction log entry"""

    id: int
    transaction_type: str
    amount: int
    balance_after: int
    activity_type: str | None
    description: str | None
    created_at: datetime

    model_config = ConfigDict(from_attributes=True)


class CreditTransactionLedgerItem(CreditTransactionResponse):
    """Credit transaction log entry with optional billing receipt link"""

    receipt_url: str | None = None


class CreditTransactionSummary(BaseModel):
    """Server-aggregated lifetime totals across the account's full credit ledger"""

    total_spent: int = 0
    total_refilled: int = 0
    total_bonuses: int = 0
    total_refunded: int = 0


class CreditTransactionLedgerResponse(BaseModel):
    """Paginated credit transaction ledger with server-side lifetime totals"""

    items: list[CreditTransactionLedgerItem]
    total_count: int
    skip: int
    limit: int
    has_more: bool
    summary: CreditTransactionSummary


class BillingCheckoutRequest(BaseModel):
    """Request to create a hosted Stripe Checkout session"""

    mode: Literal["subscription", "payment"] = "subscription"
    pack_id: str | None = Field(default=None, max_length=64)


class BillingSessionResponse(BaseModel):
    """Hosted Stripe Checkout or Customer Portal redirect session"""

    url: str
    session_id: str


class AdminCreditAdjustment(BaseModel):
    """Admin request to adjust user credits"""

    applicant_id: int
    amount: int = Field(..., ge=-1000, le=1000)  # +/- 1000 max
    reason: str = Field(..., min_length=10, max_length=255)


class StudentPersonalInfoInput(BaseModel):
    """Editable personal details stored in LLMParsedRecord.normalized.personal."""

    name: str | None = Field(None, max_length=200)
    email: str | None = Field(None, max_length=255)
    phone: str | None = Field(None, max_length=32)
    location: str | None = Field(None, max_length=200)


class StudentEducationEntry(BaseModel):
    """Education item stored in LLMParsedRecord.normalized.education.

    ``institution`` is optional at the schema layer because parsed resume rows
    can carry legacy entries without one; the route still rejects a new or
    explicitly blank institution.
    """

    institution: str | None = Field(None, max_length=200)
    degree: str | None = Field(None, max_length=200)
    field: str | None = Field(None, max_length=200)
    start_date: str | None = Field(None, max_length=64)
    end_date: str | None = Field(None, max_length=64)
    cgpa: str | float | None = None
    grade: str | None = Field(None, max_length=64)
    description: str | None = Field(None, max_length=1000)

    model_config = ConfigDict(extra="allow")


class StudentExperienceEntry(BaseModel):
    """Experience item stored in LLMParsedRecord.normalized.experience.

    ``title`` and ``company`` are optional at the schema layer because parsed
    resume rows can carry legacy entries with a null company; the route still
    rejects a new or explicitly blank title/company.
    """

    title: str | None = Field(None, max_length=200)
    company: str | None = Field(None, max_length=200)
    start_date: str | None = Field(None, max_length=64)
    end_date: str | None = Field(None, max_length=64)
    description: str | None = Field(None, max_length=2000)
    responsibilities: list[str] | None = Field(None, max_length=30)

    model_config = ConfigDict(extra="allow")


VALID_WORK_TYPES = ("remote", "hybrid", "on-site")
VALID_EXPERIENCE_TIERS = ("intern", "fresher", "early_career", "experienced")


class StudentJobPreferencesInput(BaseModel):
    """Structured job preferences persisted on Applicant.job_preferences."""

    target_roles: list[str] = Field(default_factory=list, max_length=10)
    preferred_locations: list[str] = Field(default_factory=list, max_length=20)
    work_types: list[str] = Field(default_factory=list, max_length=3)
    experience_tiers: list[str] = Field(default_factory=list, max_length=4)
    visa_sponsorship: bool = False
    min_salary: str | None = Field(None, max_length=100)

    @field_validator("work_types")
    @classmethod
    def _validate_work_types(cls, value: list[str]) -> list[str]:
        cleaned: list[str] = []
        seen: set[str] = set()
        for raw in value:
            norm = str(raw or "").strip().lower()
            if norm == "onsite":
                norm = "on-site"
            if norm not in VALID_WORK_TYPES:
                raise ValueError(
                    f"Unsupported work_type '{raw}'. Allowed: {', '.join(VALID_WORK_TYPES)}"
                )
            if norm not in seen:
                seen.add(norm)
                cleaned.append(norm)
        return cleaned

    @field_validator("experience_tiers")
    @classmethod
    def _validate_experience_tiers(cls, value: list[str]) -> list[str]:
        cleaned: list[str] = []
        seen: set[str] = set()
        for raw in value:
            norm = str(raw or "").strip().lower().replace(" ", "_")
            if norm not in VALID_EXPERIENCE_TIERS:
                raise ValueError(
                    f"Unsupported experience_tier '{raw}'. "
                    f"Allowed: {', '.join(VALID_EXPERIENCE_TIERS)}"
                )
            if norm not in seen:
                seen.add(norm)
                cleaned.append(norm)
        return cleaned


class StudentProfileUpdateRequest(BaseModel):
    """Inline edit and manual onboarding payload for PATCH /api/student/profile."""

    personal: StudentPersonalInfoInput | None = None
    job_preferences: StudentJobPreferencesInput | None = None
    skills: list[str | dict[str, Any]] | None = Field(None, max_length=100)
    education: list[StudentEducationEntry] | None = Field(None, max_length=20)
    experience: list[StudentExperienceEntry] | None = Field(None, max_length=30)
    projects: list[dict[str, Any]] | None = Field(None, max_length=30)
    certifications: list[str | dict[str, Any]] | None = Field(None, max_length=30)
    summary: str | None = Field(None, max_length=3000)


class StudentProfileResponse(BaseModel):
    """Response model for student profile reads and writes."""

    applicant_id: str | None = None
    id: int | None = None
    display_name: str | None = None
    skills: list[Any] = Field(default_factory=list)
    education: list[dict[str, Any]] = Field(default_factory=list)
    experience: list[dict[str, Any]] = Field(default_factory=list)
    projects: list[dict[str, Any]] = Field(default_factory=list)
    certifications: list[Any] = Field(default_factory=list)
    jee_rank: Any | None = None
    summary: str | None = None
    personal_info: dict[str, Any] = Field(default_factory=dict)
    job_preferences: dict[str, Any] = Field(
        default_factory=lambda: {
            "target_roles": [],
            "preferred_locations": [],
            "work_types": [],
            "experience_tiers": [],
            "visa_sponsorship": False,
            "min_salary": None,
        }
    )
    resume_filename: str | None = None
    primary_resume_id: int | None = None
    profile_picture_url: str | None = None
    llm_provenance: dict[str, Any] | None = None
    parse_status: str | None = None
    parse_updated_at: str | None = None
    needs_review: bool = False
    recommendations_refresh_needed: bool = False


VALID_RESUME_SECTION_KEYS = (
    "summary",
    "skills",
    "experience",
    "projects",
    "education",
    "certifications",
)


class ResumeGenerateOverrides(BaseModel):
    """Optional per-version section overrides for tailored PDF generation."""

    personal: StudentPersonalInfoInput | None = None
    summary: str | None = Field(None, max_length=3000)
    skills: list[str | dict[str, Any]] | None = Field(None, max_length=100)
    education: list[StudentEducationEntry] | None = Field(None, max_length=20)
    experience: list[StudentExperienceEntry] | None = Field(None, max_length=30)
    projects: list[dict[str, Any]] | None = Field(None, max_length=30)
    certifications: list[str | dict[str, Any]] | None = Field(None, max_length=30)
    section_order: list[str] | None = Field(None, max_length=6)

    @field_validator("section_order")
    @classmethod
    def _validate_section_order(cls, value: list[str] | None) -> list[str] | None:
        if value is None:
            return None
        allowed = set(VALID_RESUME_SECTION_KEYS)
        cleaned: list[str] = []
        seen: set[str] = set()
        for raw_key in value:
            key = str(raw_key or "").strip().lower()
            if key not in allowed:
                raise ValueError(
                    f"Unsupported section '{raw_key}'. Must be one of: "
                    f"{', '.join(VALID_RESUME_SECTION_KEYS)}"
                )
            if key in seen:
                raise ValueError(f"Duplicate section '{key}' in section_order")
            seen.add(key)
            cleaned.append(key)
        return cleaned

    @field_validator(
        "personal",
        "skills",
        "education",
        "experience",
        "projects",
        "certifications",
        mode="before",
    )
    @classmethod
    def _bound_override_items(cls, value):
        if value is None:
            return None

        def check(item, depth=0):
            if depth > 4:
                raise ValueError("Override content is nested too deeply")
            if isinstance(item, str):
                if len(item) > 2000:
                    raise ValueError("Override text exceeds 2000 characters")
            elif isinstance(item, dict):
                if len(item) > 50:
                    raise ValueError("Override object has too many fields")
                for key, nested in item.items():
                    if len(str(key)) > 100:
                        raise ValueError("Override field name is too long")
                    check(nested, depth + 1)
            elif isinstance(item, list):
                if len(item) > 200:
                    raise ValueError("Override list has too many items")
                for nested in item:
                    check(nested, depth + 1)
            elif item is not None and not isinstance(item, (int, float, bool)):
                raise ValueError("Unsupported override value type")

        check(value)
        return value


class ResumeGenerateRequest(BaseModel):
    """Request payload for POST /api/student/resumes/generate."""

    template: str = Field("classic", max_length=32)
    label: str | None = Field(None, max_length=120)
    file_name: str | None = Field(None, max_length=120)
    set_as_primary: bool | None = None
    overrides: ResumeGenerateOverrides | None = None

    @field_validator("template")
    @classmethod
    def _validate_template(cls, value: str) -> str:
        cleaned = (value or "classic").strip().lower()
        if cleaned not in {"classic", "technical", "clean_modern"}:
            raise ValueError("Template must be one of: classic, technical, clean_modern")
        return cleaned

    @field_validator("label")
    @classmethod
    def _normalize_label(cls, value: str | None) -> str | None:
        if value is None:
            return None
        cleaned = " ".join(value.split()).strip()
        return cleaned or None


class LinkedInImportResponse(BaseModel):
    """Response payload for POST /api/student/resumes/import-linkedin."""

    status: str = "ok"
    profile: StudentProfileResponse
    imported_sections: list[str] = Field(default_factory=list)
    generated_resume: ResumeItemResponse | None = None


# Recommendation triage schemas
class RecommendationSaveRequest(BaseModel):
    """Toggle saved/bookmarked state on a job recommendation."""

    is_saved: bool


class RecommendationDismissRequest(BaseModel):
    """Set or clear dismissed state on a job recommendation."""

    dismissed: bool


class RecommendationTriageResponse(BaseModel):
    """Persisted triage state returned after save/dismiss mutations."""

    job_id: int
    is_saved: bool
    status: str | None = None
    is_dismissed: bool
    saved_count: int
