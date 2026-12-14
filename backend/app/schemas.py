"""  
Pydantic models for API request/response schemas
"""
from pydantic import BaseModel, ConfigDict, EmailStr, Field, field_validator, model_validator
from typing import Optional, List, Dict, Any, Union
from datetime import datetime
from enum import Enum
# Auth schemas
class UserRole(str, Enum):
    STUDENT = "student"
    EMPLOYER = "employer"
    ADMIN = "admin"


class UserRegister(BaseModel):
    email: EmailStr
    password: str = Field(..., min_length=8)
    name: str
    role: UserRole
    phone: Optional[str] = None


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
    name: Optional[str]
    phone: Optional[str] = None
    profile_picture_url: Optional[str] = None
    role: str
    is_active: bool
    is_verified: bool
    created_at: datetime
    
    model_config = ConfigDict(from_attributes=True)


# Job application schemas
class JobApplicationCreate(BaseModel):
    job_id: int
    cover_letter: Optional[str] = None


class JobApplicationResponse(BaseModel):
    id: int
    applicant_id: int
    job_id: int
    status: str
    applied_at: datetime
    
    model_config = ConfigDict(from_attributes=True)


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
    week: Optional[Union[int, str]] = None
    skill_focus: Optional[str] = None
    action: Optional[str] = None
    why_recommended: Optional[str] = None
    what_it_achieves: Optional[str] = None
    video: Optional[Dict[str, Any]] = None

    model_config = ConfigDict(extra="allow")


class LearningPathProgressUpdate(BaseModel):
    """Toggle or set completion state for a single item in a learning path."""
    item_key: str = Field(..., min_length=1, max_length=64)
    completed: Optional[bool] = None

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


class LearningPathResponse(BaseModel):
    """Personalized learning path"""
    id: int
    applicant_id: int
    job_id: Optional[int] = None
    title: Optional[str] = None
    generated_from: str
    # Interview sessions use UUIDs, and learning_paths.source_session_id is a
    # String(36) holding one. It was typed int here, which made every
    # interview-generated path fail response validation with `int_parsing`.
    source_session_id: Optional[str]
    # Provenance of the paid payload, persisted on the row at generation time so
    # the detail GET reports the same value the POST returned.
    generation_source: str = "llm_generated"
    skill_gaps: Dict[str, Any]
    recommended_courses: Optional[List[Dict[str, Any]]]
    recommended_projects: Optional[List[Dict[str, Any]]]
    practice_problems: Optional[List[Dict[str, Any]]]
    topics_outline: Optional[List[RoadmapStage]]
    priority_skills: Optional[List[str]]
    status: str
    progress_percentage: float
    completed_items: List[str] = Field(default_factory=list)
    # Soft-delete bookkeeping is on the row, not inside `skill_gaps`. The list page
    # splits active vs. trash on these and computes the 30-day countdown from
    # `deleted_at`.
    is_deleted: bool = False
    deleted_at: Optional[datetime] = None
    already_exists: Optional[bool] = None
    created_at: datetime
    updated_at: datetime

    @field_validator("completed_items", mode="before")
    @classmethod
    def _default_completed_items(cls, value: Any) -> List[str]:
        if value is None:
            return []
        return list(value)

    @model_validator(mode="after")
    def _ensure_display_title(self) -> "LearningPathResponse":
        if not self.title or not self.title.strip():
            from .learning.paths import build_default_title
            self.title = build_default_title(
                self.priority_skills, self.skill_gaps, path_id=self.id
            )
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
    title: Optional[str] = None
    skill_gaps: Dict[str, Any]
    priority_skills: Optional[List[str]]
    status: str
    progress_percentage: float
    is_deleted: bool = False
    deleted_at: Optional[datetime] = None
    created_at: datetime

    @model_validator(mode="after")
    def _ensure_display_title(self) -> "LearningPathSummary":
        if not self.title or not self.title.strip():
            from .learning.paths import build_default_title
            self.title = build_default_title(
                self.priority_skills, self.skill_gaps, path_id=self.id
            )
        return self

    model_config = ConfigDict(from_attributes=True)


# ============================================================
# CREDIT SYSTEM SCHEMAS
# ============================================================

class CreditAccountResponse(BaseModel):
    """Credit account summary"""
    current_credits: int
    weekly_limit: int
    is_premium: bool
    next_refill_days: int
    next_refill_hours: int
    next_refill_at: str
    usage_today: Dict[str, int]
    usage_this_week: Dict[str, int]
    limits: Dict[str, int]
    costs: Dict[str, int]


class CreditTransactionResponse(BaseModel):
    """Credit transaction log entry"""
    id: int
    transaction_type: str
    amount: int
    balance_after: int
    activity_type: Optional[str]
    description: Optional[str]
    created_at: datetime
    
    model_config = ConfigDict(from_attributes=True)


class AdminCreditAdjustment(BaseModel):
    """Admin request to adjust user credits"""
    applicant_id: int
    amount: int = Field(..., ge=-1000, le=1000)  # +/- 1000 max
    reason: str = Field(..., min_length=10, max_length=255)


class StudentPersonalInfoInput(BaseModel):
    """Editable personal details stored in LLMParsedRecord.normalized.personal."""
    name: Optional[str] = Field(None, max_length=200)
    email: Optional[str] = Field(None, max_length=255)
    phone: Optional[str] = Field(None, max_length=32)
    location: Optional[str] = Field(None, max_length=200)


class StudentEducationEntry(BaseModel):
    """Education item stored in LLMParsedRecord.normalized.education."""
    institution: str = Field(..., min_length=1, max_length=200)
    degree: Optional[str] = Field(None, max_length=200)
    field: Optional[str] = Field(None, max_length=200)
    start_date: Optional[str] = Field(None, max_length=64)
    end_date: Optional[str] = Field(None, max_length=64)
    cgpa: Optional[Union[str, float]] = None
    grade: Optional[str] = Field(None, max_length=64)
    description: Optional[str] = Field(None, max_length=1000)

    model_config = ConfigDict(extra="allow")


class StudentExperienceEntry(BaseModel):
    """Experience item stored in LLMParsedRecord.normalized.experience."""
    title: str = Field(..., min_length=1, max_length=200)
    company: str = Field(..., min_length=1, max_length=200)
    start_date: Optional[str] = Field(None, max_length=64)
    end_date: Optional[str] = Field(None, max_length=64)
    description: Optional[str] = Field(None, max_length=2000)
    responsibilities: Optional[List[str]] = None

    model_config = ConfigDict(extra="allow")


class StudentProfileUpdateRequest(BaseModel):
    """Inline edit and manual onboarding payload for PATCH /api/student/profile."""
    personal: Optional[StudentPersonalInfoInput] = None
    skills: Optional[List[Union[str, Dict[str, Any]]]] = None
    education: Optional[List[StudentEducationEntry]] = None
    experience: Optional[List[StudentExperienceEntry]] = None
    projects: Optional[List[Dict[str, Any]]] = None
    certifications: Optional[List[Union[str, Dict[str, Any]]]] = None
    summary: Optional[str] = Field(None, max_length=3000)


class StudentProfileResponse(BaseModel):
    """Response model for student profile reads and writes."""
    applicant_id: Optional[str] = None
    id: Optional[int] = None
    display_name: Optional[str] = None
    skills: List[Any] = Field(default_factory=list)
    education: List[Dict[str, Any]] = Field(default_factory=list)
    experience: List[Dict[str, Any]] = Field(default_factory=list)
    projects: List[Dict[str, Any]] = Field(default_factory=list)
    certifications: List[Any] = Field(default_factory=list)
    jee_rank: Optional[Any] = None
    summary: Optional[str] = None
    personal_info: Dict[str, Any] = Field(default_factory=dict)
    resume_filename: Optional[str] = None
    profile_picture_url: Optional[str] = None
    llm_provenance: Optional[Dict[str, Any]] = None
    parse_status: Optional[str] = None
    needs_review: bool = False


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
    status: Optional[str] = None
    is_dismissed: bool
    saved_count: int
