from typing import Annotated, Literal

from pydantic import BaseModel, Field

# --- Session lifecycle -----------------------------------------------------


class CreateSession(BaseModel):
    problem_slug: str = Field(default="rate-limiter", max_length=128)
    language: str = Field(default="python", max_length=64)
    # Free-text role input is accepted in any length and sanitised server-side
    # (control characters stripped, title capped at 80, skills at 10 x 40) so a
    # pasted job title is not rejected with a 422 the UI cannot explain.
    job_id: int | None = None
    role_title: str | None = None
    role_skills: list[str] | None = None


class RoleOut(BaseModel):
    source: str  # job | resume | manual
    title: str
    company: str | None = None
    job_id: int | None = None
    skills: list[str] = []


class ProblemOut(BaseModel):
    id: str
    title: str
    statement: str
    difficulty: str
    mode: str = "coding"


class SessionCreated(BaseModel):
    session_id: str
    status: str
    duration_sec: int
    language: str
    problem: ProblemOut
    initial_code: dict[str, str]
    mode: str = "coding"
    role: RoleOut | None = None
    # False while no runner is configured (Phase 1): the UI hides Run.
    execution_enabled: bool = False


# --- Telemetry events (POST /events, batched) ------------------------------


class CodeSnapshotEvent(BaseModel):
    type: Literal["CODE_SNAPSHOT"]
    code: str = Field(default="", max_length=100_000)
    language: str = Field(default="", max_length=64)
    # Real clients send things like "+3 -1 lines"; cap keeps a hostile or
    # buggy client from parking megabytes in every event/notepad row.
    diff_summary: str = Field(default="", max_length=1_000)


class AiAssistUsedEvent(BaseModel):
    type: Literal["AI_ASSIST_USED"]
    prompt: str = Field(default="", max_length=8_000)
    response_summary: str = Field(default="", max_length=1_000)
    pasted: bool = False
    ts: str = Field(default="", max_length=64)


SessionEventPayload = Annotated[
    CodeSnapshotEvent | AiAssistUsedEvent,
    Field(discriminator="type"),
]


class EventBatch(BaseModel):
    # Each event becomes a DB insert — cap the batch so one request can't fan
    # out into an unbounded write.
    events: list[SessionEventPayload] = Field(max_length=200)


# --- Interviewer / copilot turns --------------------------------------------


class BargeIn(BaseModel):
    """Candidate cut the interviewer off mid-speech. interrupted_turn_id is
    the DB id (as str) emitted on that turn's turn_complete event."""

    interrupted_turn_id: str = Field(max_length=64)
    heard_text: str = Field(max_length=8_000)


class TurnRequest(BaseModel):
    trigger: Literal["USER_MESSAGE", "IDLE_TRIGGER", "FAILURE_TRIGGER"] = "USER_MESSAGE"
    text: str = Field(default="", max_length=8_000)
    current_code: str | None = Field(default=None, max_length=100_000)
    client_ts: str = Field(default="", max_length=64)
    barge_in: BargeIn | None = None


class CopilotRequest(BaseModel):
    prompt: str = Field(max_length=8_000)
    current_code: str | None = Field(default=None, max_length=100_000)


class ExecuteRequest(BaseModel):
    code: str = Field(max_length=100_000)
    language: str = Field(default="", max_length=64)  # falls back to the session's current language


class EndRequest(BaseModel):
    final_code: str | None = Field(default=None, max_length=100_000)


# --- Debrief payload (Plan §5.2) -------------------------------------------


class RubricItem(BaseModel):
    score: float
    max: int = 5
    summary: str = ""


class KeyMoment(BaseModel):
    id: str
    timestamp: str
    headline: str
    code_diff: str = ""
    note: str = ""


class StudyPlanItem(BaseModel):
    title: str
    detail: str


class DebriefPayload(BaseModel):
    executive_summary: str
    rubric: dict[str, RubricItem]
    key_moments: list[KeyMoment]
    study_plan: list[StudyPlanItem]


# --- AI Guru coaching ------------------------------------------------------


class AiGuruCoachTurn(BaseModel):
    role: Literal["user", "assistant"]
    text: str = Field(max_length=4_000)


class AiGuruCoachRequest(BaseModel):
    question: str = Field(min_length=1, max_length=2_000)
    history: list[AiGuruCoachTurn] = Field(default_factory=list, max_length=12)
