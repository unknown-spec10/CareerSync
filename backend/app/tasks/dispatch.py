"""Parse-task dispatch for the demo profile: in-process ``BackgroundTasks`` only.

Cloud Tasks was removed with the demo cut. This runtime is a single Cloud Run instance
whose CPU is throttled once a response has been sent, so asynchronous work has to happen
either inside a request or through the explicit ``POST /parse/{applicant_id}`` path.
There is no external queue to fall back to, and no queue to configure.
"""

import logging
from typing import Optional

from fastapi import BackgroundTasks

logger = logging.getLogger(__name__)


def dispatch_parse_task(
    applicant_id: str,
    applicant_dir: str,
    background_tasks: Optional[BackgroundTasks] = None,
) -> str:
    """Schedule a resume parse and return the identifier reported to the client.

    The task runs as a FastAPI background task, which on Cloud Run only completes while
    the request is still being served. That is why the deployed service sets
    ``ASYNC_PARSE_ENABLED=false`` and parses inline instead; the background path is for
    local development, where the process outlives the response.
    """
    from ..embedding_tasks import parse_resume_task

    if background_tasks is None:
        raise RuntimeError("no BackgroundTasks available to schedule the parse")
    background_tasks.add_task(parse_resume_task, applicant_id, applicant_dir)
    logger.info("Queued parse task via BackgroundTasks for applicant %s", applicant_id)
    return applicant_id
