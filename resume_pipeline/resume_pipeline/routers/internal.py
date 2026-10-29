import logging
from typing import Any, Dict

from fastapi import APIRouter, HTTPException, Request, status
from fastapi.responses import JSONResponse
from starlette.concurrency import run_in_threadpool

from ..config import settings

logger = logging.getLogger(__name__)

router = APIRouter(include_in_schema=False)


@router.post("/internal/parse")
async def internal_parse(request: Request, payload: Dict[str, Any]):
    # Cloud Tasks is the only intended caller. With the feature disabled the
    # route does not exist at all: local dev parses via BackgroundTasks, so an
    # unauthenticated parse trigger must never be reachable on a public URL.
    if not settings.CLOUD_TASKS_ENABLED:
        raise HTTPException(status_code=404, detail="Not found")

    applicant_id = payload.get("applicant_id")
    applicant_dir = payload.get("applicant_dir")

    if not isinstance(applicant_id, str) or not applicant_id:
        raise HTTPException(status_code=400, detail="applicant_id required")
    if not isinstance(applicant_dir, str) or not applicant_dir:
        raise HTTPException(status_code=400, detail="applicant_dir required")

    authorized = False

    # Check shared secret header first if configured
    secret = settings.CLOUD_TASKS_SECRET
    if secret:
        token_header = request.headers.get("x-internal-token") or request.headers.get(
            "X-Internal-Token"
        )
        if token_header and token_header == secret:
            authorized = True

    # Google OIDC bearer token from Cloud Tasks, when no shared secret matched
    if not authorized:
        auth_header = request.headers.get("authorization") or request.headers.get(
            "Authorization"
        )
        if auth_header and auth_header.lower().startswith("bearer "):
            bearer_token = auth_header.split(" ", 1)[1]
            try:
                from google.oauth2 import id_token  # type: ignore
                from google.auth.transport import requests as google_requests  # type: ignore

                audience = settings.CLOUD_TASKS_TARGET_URL or None
                # verify_oauth2_token expects request for some cases; pass Request()
                try:
                    id_token.verify_oauth2_token(
                        bearer_token, google_requests.Request(), audience=audience
                    )
                    authorized = True
                except Exception:
                    authorized = False
            except Exception:
                # OIDC lib unavailable, rely on shared secret only
                authorized = False

    if not authorized:
        raise HTTPException(status_code=401, detail="Unauthorized")

    try:
        from ..embedding_tasks import parse_resume_task

        result = await run_in_threadpool(parse_resume_task, applicant_id, applicant_dir)
        return {"status": "ok", "applicant_id": applicant_id, "result": result}
    except Exception:
        logger.exception("Internal parse failed for %s", applicant_id)
        return JSONResponse(
            status_code=500,
            content={"status": "error", "message": "Internal parse failed"},
        )
