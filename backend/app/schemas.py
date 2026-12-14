"""  
Pydantic models for API request/response schemas
"""
from pydantic import BaseModel, ConfigDict, EmailStr, Field
from typing import Any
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
    phone: str | None = None


class UserLogin(BaseModel):
    email: EmailStr
    password: str


class Token(BaseModel):
    access_token: str
    token_type: str = "bearer"
    user: dict


class VerifyCodeRequest(BaseModel):
    email: EmailStr
    code: str = Field(..., min_length=4, max_length=16)


class ResendCodeRequest(BaseModel):
    email: EmailStr


class UserResponse(BaseModel):
    id: int
    email: str
    name: str | None
    phone: str | None = None
    profile_picture_url: str | None = None
    role: str
    is_active: bool
    is_verified: bool
    created_at: datetime
    
    model_config = ConfigDict(from_attributes=True)


# Job posting schemas
class JobCreate(BaseModel):
    title: str
    description: str
    location_city: str
    location_state: str | None = None
    work_type: str  # remote, on-site, hybrid
    min_experience_years: float = 0
    min_cgpa: float | None = None
    required_skills: list[dict] | None = None
    optional_skills: list[dict] | None = None
    expires_at: datetime | None = None


class JobUpdate(BaseModel):
    title: str | None = None
    description: str | None = None
    location_city: str | None = None
    location_state: str | None = None
    work_type: str | None = None
    min_experience_years: float | None = None
    min_cgpa: float | None = None
    required_skills: list[dict] | None = None
    optional_skills: list[dict] | None = None
    expires_at: datetime | None = None


class JobResponse(BaseModel):
    id: int
    title: str
    description: str
    location_city: str
    work_type: str
    status: str
    created_at: datetime
    
    model_config = ConfigDict(from_attributes=True)


# Job application schemas
class JobApplicationCreate(BaseModel):
    job_id: int
    cover_letter: str | None = None


class JobApplicationResponse(BaseModel):
    id: int
    applicant_id: int
    job_id: int
    status: str
    applied_at: datetime
    
    model_config = ConfigDict(from_attributes=True)


# Application status update schemas
class ApplicationStatusUpdate(BaseModel):
    status: str
    notes: str | None = None


# Human review schemas
class HumanReviewCreate(BaseModel):
    applicant_id: int
    field: str
    original_value: str
    corrected_value: str
    reason: str | None = None


class HumanReviewResponse(BaseModel):
    id: int
    applicant_id: int
    field: str
    original_value: str
    corrected_value: str
    reviewer_id: int | None
    reason: str | None
    created_at: datetime
    
    model_config = ConfigDict(from_attributes=True)


# Search and filter schemas
class AdvancedSearchRequest(BaseModel):
    query: str | None = None
    entity_type: str  # 'job' or 'applicant'
    filters: dict | None = None
    use_semantic: bool = False
    limit: int = 20


class EmbeddingCreate(BaseModel):
    applicant_id: int
    vector_type: str  # 'resume_summary', 'skills', 'full_resume'
    force_regenerate: bool = False
    applied_at: datetime
    
    model_config = ConfigDict(from_attributes=True)


# Admin approval schemas
class ApprovalAction(BaseModel):
    action: str  # approve or reject
    reason: str | None = None


class MarksheetUpload(BaseModel):
    twelfth_percentage: float
    twelfth_board: str
    twelfth_subjects: list[str]
    location: str | None = None
    preferences: str | None = None


# ============================================================
# INTERVIEW & ASSESSMENT SCHEMAS
# ============================================================

class InterviewSessionCreate(BaseModel):
    """Request to start a new interview session"""
    session_type: str = Field(..., pattern="^(technical|hr|behavioral|mixed)$")
    session_mode: str | None = Field("full", pattern="^(full|micro)$")  # NEW: full or micro
    difficulty_level: str | None = Field("medium", pattern="^(easy|medium|hard)$")
    focus_skills: list[str] | None = None  # ["Python", "DSA"]
    

class InterviewSessionResponse(BaseModel):
    """Interview session details"""
    id: int
    applicant_id: int
    session_type: str
    difficulty_level: str
    focus_skills: list[str] | None
    started_at: datetime
    completed_at: datetime | None
    duration_seconds: int | None
    status: str
    overall_score: float | None
    technical_score: float | None
    communication_score: float | None
    problem_solving_score: float | None
    skill_scores: dict[str, float] | None
    ai_feedback: dict[str, Any] | None
    skill_gap_analysis: dict[str, str] | None
    recommended_resources: list[dict[str, Any]] | None
    question_count: int | None = None
    
    model_config = ConfigDict(from_attributes=True)


class QuestionResponse(BaseModel):
    """Interview question details"""
    id: int
    session_id: int
    question_order: int
    question_type: str
    question_text: str
    difficulty: str
    category: str
    options: list[str] | None  # For MCQ
    starter_code: str | None  # For coding
    max_score: float
    skills_tested: list[str] | None
    
    model_config = ConfigDict(from_attributes=True)


class AnswerSubmit(BaseModel):
    """Submit an answer to a question"""
    question_id: int
    answer_text: str | None = None  # For short answer/theory
    code_submitted: str | None = None  # For coding
    selected_option: str | None = None  # For MCQ
    time_taken_seconds: int | None = None


class AnswerEvaluation(BaseModel):
    """AI evaluation of an answer"""
    answer_id: int
    question_id: int
    is_correct: bool | None
    score: float
    max_score: float
    ai_evaluation: dict[str, Any] | None
    strengths: list[str] | None
    weaknesses: list[str] | None
    improvement_suggestions: str | None
    
    model_config = ConfigDict(from_attributes=True)


class SessionCompleteRequest(BaseModel):
    """Request to complete and finalize a session"""
    generate_learning_path: bool = True


class SessionCompleteResponse(BaseModel):
    """Response after completing a session"""
    session: InterviewSessionResponse
    learning_path_id: int | None = None
    should_retake: bool = False  # If score is old
    message: str


class SkillAssessmentCreate(BaseModel):
    """Start a skill assessment"""
    skill_name: str
    assessment_type: str = Field("mcq", pattern="^(mcq|coding|mixed)$")
    difficulty_level: str | None = Field("medium", pattern="^(easy|medium|hard)$")


class SkillAssessmentResponse(BaseModel):
    """Skill assessment results"""
    id: int
    applicant_id: int
    skill_name: str
    assessment_type: str
    total_questions: int
    correct_answers: int
    score_percentage: float
    proficiency: str | None
    time_taken_seconds: int | None
    skill_breakdown: dict[str, float] | None
    completed_at: datetime
    
    model_config = ConfigDict(from_attributes=True)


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


class LearningPathResponse(BaseModel):
    """Personalized learning path"""
    id: int
    applicant_id: int
    job_id: int | None = None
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
    # Soft-delete bookkeeping is on the row, not inside `skill_gaps`. The list page
    # splits active vs. trash on these and computes the 30-day countdown from
    # `deleted_at`.
    is_deleted: bool = False
    deleted_at: datetime | None = None
    already_exists: bool | None = None
    created_at: datetime
    updated_at: datetime
    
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
    skill_gaps: dict[str, Any]
    priority_skills: list[str] | None
    status: str
    progress_percentage: float
    is_deleted: bool = False
    deleted_at: datetime | None = None
    created_at: datetime

    model_config = ConfigDict(from_attributes=True)


class InterviewHistoryResponse(BaseModel):
    """Interview session history for an applicant"""
    sessions: list[InterviewSessionResponse]
    total_sessions: int
    latest_score: float | None
    average_score: float | None
    sessions_today: int
    can_start_new: bool  # Based on credit & rate limits
    needs_retake: bool  # If latest > 6 months old


class LiveInterviewStartRequest(BaseModel):
    """Request payload to start a live interview session."""
    session_type: str = Field("technical", pattern="^(technical|hr|behavioral|mixed)$")
    difficulty_level: str = Field("medium", pattern="^(easy|medium|hard)$")
    session_mode: str = Field("full", pattern="^(full|micro)$")


class LiveInterviewSessionResponse(BaseModel):
    """Live session metadata returned when creating or fetching a session."""
    id: int
    applicant_id: int
    session_type: str
    session_mode: str | None = None
    difficulty_level: str
    status: str
    started_at: datetime
    ends_at: datetime | None
    completed_at: datetime | None
    duration_seconds: int | None
    credits_used: int
    websocket_url: str | None = None

    model_config = ConfigDict(from_attributes=True)


class LiveInterviewEndRequest(BaseModel):
    """Payload used to close a live interview session and persist optional notes."""
    user_transcript: str | None = None
    model_transcript: str | None = None
    notes: dict[str, Any] | None = None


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
    usage_today: dict[str, int]
    usage_this_week: dict[str, int]
    limits: dict[str, int]
    costs: dict[str, int]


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


class AdminCreditAdjustment(BaseModel):
    """Admin request to adjust user credits"""
    applicant_id: int
    amount: int = Field(..., ge=-1000, le=1000)  # +/- 1000 max
    reason: str = Field(..., min_length=10, max_length=255)


# ============================================================
# STUDENT PROFILE SCHEMAS
# ============================================================

class SkillItem(BaseModel):
    """Individual skill with proficiency"""
    name: str
    proficiency: str | None = None  # beginner, intermediate, advanced, expert
    years_of_experience: float | None = None


class EducationItem(BaseModel):
    """Education entry"""
    institution: str
    degree: str | None = None
    branch: str | None = None
    cgpa: float | None = None
    start_year: int | None = None
    end_year: int | None = None
    description: str | None = None


class ExperienceItem(BaseModel):
    """Work experience entry"""
    company: str
    role: str
    start_date: str | None = None
    end_date: str | None = None
    description: str | None = None
    technologies: list[str] | None = None


class ProjectItem(BaseModel):
    """Project entry"""
    name: str
    description: str | None = None
    technologies: list[str] | None = None
    link: str | None = None
    start_date: str | None = None
    end_date: str | None = None


class CertificationItem(BaseModel):
    """Certification entry"""
    name: str
    issuer: str | None = None
    issue_date: str | None = None
    expiry_date: str | None = None
    credential_id: str | None = None
    link: str | None = None


class ProfileUpdate(BaseModel):
    """Student profile update request"""
    display_name: str | None = None
    email: EmailStr | None = None
    phone: str | None = None
    location_city: str | None = None
    location_state: str | None = None
    linkedin_url: str | None = None
    github_url: str | None = None
    portfolio_url: str | None = None
    skills: list[SkillItem] | None = None
    education: list[EducationItem] | None = None
    experience: list[ExperienceItem] | None = None
    projects: list[ProjectItem] | None = None
    certifications: list[CertificationItem] | None = None
    bio: str | None = None


class ProfileResponse(BaseModel):
    """Student profile response"""
    id: int
    user_id: int
    display_name: str | None
    email: str | None
    phone: str | None
    location_city: str | None
    location_state: str | None
    linkedin_url: str | None
    github_url: str | None
    portfolio_url: str | None
    skills: list[dict[str, Any]] | None
    education: list[dict[str, Any]] | None
    experience: list[dict[str, Any]] | None
    projects: list[dict[str, Any]] | None
    certifications: list[dict[str, Any]] | None
    bio: str | None
    created_at: datetime
    updated_at: datetime | None
    
    model_config = ConfigDict(from_attributes=True)

