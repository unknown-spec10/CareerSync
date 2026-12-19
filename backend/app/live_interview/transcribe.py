"""POST /api/interview/transcribe — Groq STT fallback for voice input.

Migrated verbatim (behaviour unchanged) from the legacy interview package
at Phase 5 cutover so browsers without SpeechRecognition keep a working
voice path. Mounted on the legacy ``/api/interview`` prefix by router.py.
"""

import logging
from typing import Annotated

from fastapi import APIRouter, Depends, File, HTTPException, Request, UploadFile
from fastapi.concurrency import run_in_threadpool

from ..auth import require_role
from ..config import MAX_FILE_SIZE_MB, settings
from ..core.llm_router import llm_router
from ..db import User
from ..routers.deps import rate_limit, validate_file_size

logger = logging.getLogger(__name__)

# Own prefix (like every other feature router) so the mounted path is
# /api/interview/transcribe; router.py includes this router directly.
router = APIRouter(prefix="/api/interview", tags=["Live Interview"])

TRANSCRIBE_RATE_LIMIT_MAX_REQUESTS = 8
TRANSCRIBE_RATE_LIMIT_WINDOW_SECONDS = 60


@router.post("/transcribe")
async def transcribe_audio(
    request: Request,
    audio: Annotated[UploadFile, File()],
    current_user: Annotated[User, Depends(require_role("student"))],
):
    """
    Transcribe raw microphone audio chunks into text using the configured
    STT provider (MODEL_STT_PROVIDER / MODEL_STT_NAME).
    Requires STT credentials (GROQ_API_KEY); missing keys raise a clear
    configuration error at call time (no silent mock transcripts).
    """
    rate_limit(
        request,
        max_requests=TRANSCRIBE_RATE_LIMIT_MAX_REQUESTS,
        window=TRANSCRIBE_RATE_LIMIT_WINDOW_SECONDS,
        key=f"user:{current_user.id}",
    )

    await validate_file_size(audio, MAX_FILE_SIZE_MB)

    # STT requires credentials: fail loudly instead of serving a mock transcript.
    if not settings.GROQ_API_KEY:
        logger.warning("STT requested without GROQ_API_KEY configured")
        raise HTTPException(
            status_code=503,
            detail="Voice transcription is not configured right now. Please type your response instead.",
        )

    audio_bytes = await audio.read()
    if not audio_bytes:
        raise HTTPException(status_code=400, detail="Empty audio file uploaded.")

    try:
        incoming_filename = audio.filename or "audio.webm"
        ext = "webm"
        if "." in incoming_filename:
            parts = incoming_filename.rsplit(".", 1)
            ext = parts[1].split(";")[0].strip().lower()

        allowed_exts = {"flac", "mp3", "mp4", "mpeg", "mpga", "m4a", "ogg", "opus", "wav", "webm"}
        if ext not in allowed_exts:
            ext = "webm"

        filename = f"audio.{ext}"
        transcript = await run_in_threadpool(llm_router.transcribe_audio, audio_bytes, filename)
        return {"transcript": transcript, "mock": False}
    except HTTPException:
        raise
    except Exception as e:
        logger.error("STT transcription failed: %s", e)
        raise HTTPException(
            status_code=500,
            detail="Transcription failed. Please try again.",
        )
