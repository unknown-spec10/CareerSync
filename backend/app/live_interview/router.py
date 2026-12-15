"""Live-interview router aggregator (thin).

Sessions/lifecycle routes and turn/copilot SSE routes live under
``/api/live-interview``. Two legacy-path aliases ride along at cutover:
``GET /api/interview/ai-guru`` (second decorated wrapper in sessions.py)
and ``POST /api/interview/transcribe`` (transcribe.py, own prefix). The
learning-path trigger stays on the legacy prefix inside
app.learning.router.
"""

from fastapi import APIRouter

from .sessions import legacy_ai_guru_router
from .sessions import router as sessions_router
from .transcribe import router as transcribe_router
from .turns import router as turns_router

router = APIRouter()
router.include_router(sessions_router)
router.include_router(turns_router)
router.include_router(legacy_ai_guru_router)
router.include_router(transcribe_router)

__all__ = [
    "router",
    "sessions_router",
    "turns_router",
    "legacy_ai_guru_router",
    "transcribe_router",
]
