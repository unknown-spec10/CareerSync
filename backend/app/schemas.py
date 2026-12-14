"""  
Pydantic models for API request/response schemas
"""
from pydantic import BaseModel, ConfigDict, EmailStr, Field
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
    name: Optional[str]
    phone: Optional[str] = None
    profile_picture_url: Optional[str] = None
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
    location_state: Optional[str] = None
    work_type: str  # remote, on-site, hybrid
    min_experience_years: float = 0
    min_cgpa: Optional[float] = None
    required_skills: Optional[List[dict]] = None
    optional_skills: Optional[List[dict]] = None
    expires_at: Optional[datetime] = None


class JobUpdate(BaseModel):
    title: Optional[str] = None
    description: Optional[str] = None
    location_city: Optional[str] = None
    location_state: Optional[str] = None
    work_type: Optional[str] = None
    min_experience_years: Optional[float] = None
    min_cgpa: Optional[float] = None
    required_skills: Optional[List[dict]] = None
    optional_skills: Optional[List[dict]] = None
    expires_at: Optional[datetime] = None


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
    cover_letter: Optional[str] = None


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
    notes: Optional[str] = None


# Human review schemas
class HumanReviewCreate(BaseModel):
    applicant_id: int
    field: str
    original_value: str
    corrected_value: str
    reason: Optional[str] = None


class HumanReviewResponse(BaseModel):
    id: int
    applicant_id: int
    field: str
    original_value: str
    corrected_value: str
    reviewer_id: Optional[int]
    reason: Optional[str]
    created_at: datetime
    
    model_config = ConfigDict(from_attributes=True)


# Search and filter schemas
class AdvancedSearchRequest(BaseModel):
    query: Optional[str] = None
    entity_type: str  # 'job' or 'applicant'
    filters: Optional[dict] = None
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
    reason: Optional[str] = None


class MarksheetUpload(BaseModel):
    twelfth_percentage: float
    twelfth_board: str
    twelfth_subjects: List[str]
    location: Optional[str] = None
    preferences: Optional[str] = None


# ============================================================
# INTERVIEW & ASSESSMENT SCHEMAS
# ============================================================

class InterviewSessionCreate(BaseModel):
    """Request to start a new interview session"""
    session_type: str = Field(..., pattern="^(technical|hr|behavioral|mixed)$")
    session_mode: Optional[str] = Field("full", pattern="^(full|micro)$")  # NEW: full or micro
    difficulty_level: Optional[str] = Field("medium", pattern="^(easy|medium|hard)$")
    focus_skills: Optional[List[str]] = None  # ["Python", "DSA"]
    

class InterviewSessionResponse(BaseModel):
    """Interview session details"""
    id: int
    applicant_id: int
    session_type: str
    difficulty_level: str
    focus_skills: Optional[List[str]]
    started_at: datetime
    completed_at: Optional[datetime]
    duration_seconds: Optional[int]
    status: str
    overall_score: Optional[float]
    technical_score: Optional[float]
    communication_score: Optional[float]
    problem_solving_score: Optional[float]
    skill_scores: Optional[Dict[str, float]]
    ai_feedback: Optional[Dict[str, Any]]
    skill_gap_analysis: Optional[Dict[str, str]]
    recommended_resources: Optional[List[Dict[str, Any]]]
    question_count: Optional[int] = None
    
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
    options: Optional[List[str]]  # For MCQ
    starter_code: Optional[str]  # For coding
    max_score: float
    skills_tested: Optional[List[str]]
    
    model_config = ConfigDict(from_attributes=True)


class AnswerSubmit(BaseModel):
    """Submit an answer to a question"""
    question_id: int
    answer_text: Optional[str] = None  # For short answer/theory
    code_submitted: Optional[str] = None  # For coding
    selected_option: Optional[str] = None  # For MCQ
    time_taken_seconds: Optional[int] = None


class AnswerEvaluation(BaseModel):
    """AI evaluation of an answer"""
    answer_id: int
    question_id: int
    is_correct: Optional[bool]
    score: float
    max_score: float
    ai_evaluation: Optional[Dict[str, Any]]
    strengths: Optional[List[str]]
    weaknesses: Optional[List[str]]
    improvement_suggestions: Optional[str]
    
    model_config = ConfigDict(from_attributes=True)


class SessionCompleteRequest(BaseModel):
    """Request to complete and finalize a session"""
    generate_learning_path: bool = True


class SessionCompleteResponse(BaseModel):
    """Response after completing a session"""
    session: InterviewSessionResponse
    learning_path_id: Optional[int] = None
    should_retake: bool = False  # If score is old
    message: str


class SkillAssessmentCreate(BaseModel):
    """Start a skill assessment"""
    skill_name: str
    assessment_type: str = Field("mcq", pattern="^(mcq|coding|mixed)$")
    difficulty_level: Optional[str] = Field("medium", pattern="^(easy|medium|hard)$")


class SkillAssessmentResponse(BaseModel):
    """Skill assessment results"""
    id: int
    applicant_id: int
    skill_name: str
    assessment_type: str
    total_questions: int
    correct_answers: int
    score_percentage: float
    proficiency: Optional[str]
    time_taken_seconds: Optional[int]
    skill_breakdown: Optional[Dict[str, float]]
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
    week: Optional[Union[int, str]] = None
    skill_focus: Optional[str] = None
    action: Optional[str] = None
    why_recommended: Optional[str] = None
    what_it_achieves: Optional[str] = None
    video: Optional[Dict[str, Any]] = None

    model_config = ConfigDict(extra="allow")


class LearningPathResponse(BaseModel):
    """Personalized learning path"""
    id: int
    applicant_id: int
    job_id: Optional[int] = None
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
    # Soft-delete bookkeeping is on the row, not inside `skill_gaps`. The list page
    # splits active vs. trash on these and computes the 30-day countdown from
    # `deleted_at`.
    is_deleted: bool = False
    deleted_at: Optional[datetime] = None
    already_exists: Optional[bool] = None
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
    skill_gaps: Dict[str, Any]
    priority_skills: Optional[List[str]]
    status: str
    progress_percentage: float
    is_deleted: bool = False
    deleted_at: Optional[datetime] = None
    created_at: datetime

    model_config = ConfigDict(from_attributes=True)


class InterviewHistoryResponse(BaseModel):
    """Interview session history for an applicant"""
    sessions: List[InterviewSessionResponse]
    total_sessions: int
    latest_score: Optional[float]
    average_score: Optional[float]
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
    session_mode: Optional[str] = None
    difficulty_level: str
    status: str
    started_at: datetime
    ends_at: Optional[datetime]
    completed_at: Optional[datetime]
    duration_seconds: Optional[int]
    credits_used: int
    websocket_url: Optional[str] = None

    model_config = ConfigDict(from_attributes=True)


class LiveInterviewEndRequest(BaseModel):
    """Payload used to close a live interview session and persist optional notes."""
    user_transcript: Optional[str] = None
    model_transcript: Optional[str] = None
    notes: Optional[Dict[str, Any]] = None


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


# ============================================================
# STUDENT PROFILE SCHEMAS
# ============================================================

class SkillItem(BaseModel):
    """Individual skill with proficiency"""
    name: str
    proficiency: Optional[str] = None  # beginner, intermediate, advanced, expert
    years_of_experience: Optional[float] = None


class EducationItem(BaseModel):
    """Education entry"""
    institution: str
    degree: Optional[str] = None
    branch: Optional[str] = None
    cgpa: Optional[float] = None
    start_year: Optional[int] = None
    end_year: Optional[int] = None
    description: Optional[str] = None


class ExperienceItem(BaseModel):
    """Work experience entry"""
    company: str
    role: str
    start_date: Optional[str] = None
    end_date: Optional[str] = None
    description: Optional[str] = None
    technologies: Optional[List[str]] = None


class ProjectItem(BaseModel):
    """Project entry"""
    name: str
    description: Optional[str] = None
    technologies: Optional[List[str]] = None
    link: Optional[str] = None
    start_date: Optional[str] = None
    end_date: Optional[str] = None


class CertificationItem(BaseModel):
    """Certification entry"""
    name: str
    issuer: Optional[str] = None
    issue_date: Optional[str] = None
    expiry_date: Optional[str] = None
    credential_id: Optional[str] = None
    link: Optional[str] = None


class ProfileUpdate(BaseModel):
    """Student profile update request"""
    display_name: Optional[str] = None
    email: Optional[EmailStr] = None
    phone: Optional[str] = None
    location_city: Optional[str] = None
    location_state: Optional[str] = None
    linkedin_url: Optional[str] = None
    github_url: Optional[str] = None
    portfolio_url: Optional[str] = None
    skills: Optional[List[SkillItem]] = None
    education: Optional[List[EducationItem]] = None
    experience: Optional[List[ExperienceItem]] = None
    projects: Optional[List[ProjectItem]] = None
    certifications: Optional[List[CertificationItem]] = None
    bio: Optional[str] = None


class ProfileResponse(BaseModel):
    """Student profile response"""
    id: int
    user_id: int
    display_name: Optional[str]
    email: Optional[str]
    phone: Optional[str]
    location_city: Optional[str]
    location_state: Optional[str]
    linkedin_url: Optional[str]
    github_url: Optional[str]
    portfolio_url: Optional[str]
    skills: Optional[List[Dict[str, Any]]]
    education: Optional[List[Dict[str, Any]]]
    experience: Optional[List[Dict[str, Any]]]
    projects: Optional[List[Dict[str, Any]]]
    certifications: Optional[List[Dict[str, Any]]]
    bio: Optional[str]
    created_at: datetime
    updated_at: Optional[datetime]
    
    model_config = ConfigDict(from_attributes=True)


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


