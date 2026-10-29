"""Parse-task dispatch: Cloud Tasks first, in-process BackgroundTasks as fallback."""

import logging
from typing import Optional

from fastapi import BackgroundTasks

from ..config import settings

logger = logging.getLogger(__name__)


def dispatch_parse_task(
    applicant_id: str,
    applicant_dir: str,
    background_tasks: Optional[BackgroundTasks] = None,
) -> str:
    """Queue a resume parse and return the task id reported to the client.

    Cloud Tasks is used when ``CLOUD_TASKS_ENABLED`` is set (production: the
    parse must run inside a real request, otherwise Cloud Run throttles the CPU
    once the upload response is sent). Any dispatch failure falls back to the
    in-process path so an upload never fails because the queue is unavailable.
    """
    if settings.CLOUD_TASKS_ENABLED:
        try:
            from .cloud_tasks import create_parse_task

            task_name = create_parse_task(applicant_id, applicant_dir)
            if task_name:
                logger.info("Queued parse task via Cloud Tasks for applicant %s", applicant_id)
                return task_name
            logger.warning("Cloud Tasks returned no task for %s; falling back", applicant_id)
        except Exception as exc:
            logger.warning(
                "Cloud Tasks dispatch failed for %s: %s; falling back to BackgroundTasks",
                applicant_id,
                exc,
            )

    from ..embedding_tasks import parse_resume_task

    if background_tasks is None:
        raise RuntimeError("parse queue unavailable and no BackgroundTasks to fall back to")
    background_tasks.add_task(parse_resume_task, applicant_id, applicant_dir)
    logger.info("Queued parse task via BackgroundTasks for applicant %s", applicant_id)
    return applicant_id
