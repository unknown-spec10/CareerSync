"""POST /api/interview/transcribe — Groq STT fallback for voice input.

Migrated verbatim (behaviour unchanged) from the legacy interview package
at Phase 5 cutover so browsers without SpeechRecognition keep a working
voice path. Mounted on the legacy ``/api/interview`` prefix by router.py.
"""

import logging

from fastapi import APIRouter, Depends, File, HTTPException, UploadFile

from ..auth import require_role
from ..config import settings
from ..core.llm_router import llm_router

logger = logging.getLogger(__name__)

# Own prefix (like every other feature router) so the mounted path is
# /api/interview/transcribe; router.py includes this router directly.
router = APIRouter(prefix="/api/interview", tags=["Live Interview"])


@router.post("/transcribe")
def transcribe_audio(
    audio: UploadFile = File(...),
    current_user=Depends(require_role("student")),
):
    """
    Transcribe raw microphone audio chunks into text using the configured
    STT provider (MODEL_STT_PROVIDER / MODEL_STT_NAME).
    Requires STT credentials (GROQ_API_KEY); missing keys raise a clear
    configuration error at call time (no silent mock transcripts).
    """
    # STT requires credentials: fail loudly instead of serving a mock transcript.
    if not settings.GROQ_API_KEY:
        logger.warning("STT requested without GROQ_API_KEY configured")
        raise HTTPException(
            status_code=503,
            detail="Speech-to-text is not configured (GROQ_API_KEY missing).",
        )

    audio_bytes = audio.file.read()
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
        transcript = llm_router.transcribe_audio(audio_bytes, filename)
        return {"transcript": transcript, "mock": False}
    except Exception as e:
        logger.error(f"STT transcription failed: {e}")
        raise HTTPException(status_code=500, detail=f"Transcription failed: {str(e)}")
