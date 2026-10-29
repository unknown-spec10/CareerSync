import json
import logging
from typing import Optional

from ..config import settings

logger = logging.getLogger(__name__)


def create_parse_task(applicant_id: str, applicant_dir: str) -> Optional[str]:
    """Enqueue resume parse work to Google Cloud Tasks.

    Lazy-imports google.cloud.tasks_v2 so the dependency stays optional for
    local/dev environments. Builds a fully-qualified queue path and an HTTP
    POST to ``{CLOUD_TASKS_TARGET_URL}/internal/parse`` with JSON body
    ``{"applicant_id": ..., "applicant_dir": ...}``.

    If ``CLOUD_TASKS_SECRET`` is non-empty, adds header ``X-Internal-Token``
    with that value. Uses OIDC token with
    ``service_account_email=CLOUD_TASKS_SERVICE_ACCOUNT`` and
    ``audience=CLOUD_TASKS_TARGET_URL``.
    """
    try:
        from google.cloud import tasks_v2  # type: ignore
    except Exception as exc:
        logger.error("google.cloud.tasks_v2 is not available: %s", exc)
        return None

    try:
        client = tasks_v2.CloudTasksClient()

        project = settings.CLOUD_TASKS_PROJECT
        location = settings.CLOUD_TASKS_LOCATION
        queue = settings.CLOUD_TASKS_QUEUE
        target_url = settings.CLOUD_TASKS_TARGET_URL
        service_account_email = settings.CLOUD_TASKS_SERVICE_ACCOUNT
        secret = settings.CLOUD_TASKS_SECRET

        if not project or not target_url:
            logger.error(
                "Cloud Tasks not configured: missing CLOUD_TASKS_PROJECT or CLOUD_TASKS_TARGET_URL"
            )
            return None

        parent = client.queue_path(project, location, queue)

        body = {"applicant_id": applicant_id, "applicant_dir": applicant_dir}
        payload = json.dumps(body).encode("utf-8")

        headers = {"Content-Type": "application/json"}
        if secret:
            headers["X-Internal-Token"] = secret

        task = {
            "http_request": {
                "http_method": tasks_v2.HttpMethod.POST,
                "url": f"{target_url.rstrip('/')}/internal/parse",
                "headers": headers,
                "body": payload,
            }
        }

        if service_account_email:
            oidc_token = tasks_v2.OidcToken(
                service_account_email=service_account_email,
                audience=target_url,
            )
            task["http_request"]["oidc_token"] = oidc_token

        response = client.create_task(request={"parent": parent, "task": task})
        task_name = getattr(response, "name", None)
        if task_name:
            logger.info("Created Cloud Task: %s", task_name)
            return task_name
        logger.info("Created Cloud Task (name unknown)")
        return task_name
    except Exception as exc:
        logger.error("Failed to create Cloud Task for parse: %s", exc)
        return None
