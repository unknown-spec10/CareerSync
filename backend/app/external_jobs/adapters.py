"""ATS board adapters: fetch public JSON feeds and normalize postings."""

from __future__ import annotations

import asyncio
import datetime
import html
import json
import logging
import re
from dataclasses import dataclass, field
from typing import Any

import httpx

from ..core.time import utcnow
from .sanitize import html_to_text, is_valid_apply_url, sanitize_description

logger = logging.getLogger(__name__)

USER_AGENT = "CareerSync-demo external job board sync (public ATS feeds)"
REQUEST_TIMEOUT_SECONDS = 15.0
MAX_RETRIES = 2


class AdapterError(RuntimeError):
    """Fetch, HTTP, or payload-parse failure for one ATS board."""


@dataclass
class NormalizedJob:
    external_job_id: str
    title: str
    department: str | None = None
    locations: list[str] = field(default_factory=list)
    workplace_type: str = "unknown"
    apply_url: str = ""
    description_html: str | None = None
    description_text: str | None = None
    compensation_text: str | None = None
    posted_at: datetime.datetime | None = None


def _trim(value: Any, limit: int) -> str | None:
    if value is None:
        return None
    text = re.sub(r"\s+", " ", str(value)).strip()
    return text[:limit] if text else None


def _dedupe_strings(values: list[Any]) -> list[str]:
    out: list[str] = []
    seen: set[str] = set()
    for value in values:
        if isinstance(value, dict):
            value = value.get("name") or value.get("location") or ""
        text = re.sub(r"\s+", " ", str(value or "")).strip()
        key = text.casefold()
        if text and key not in seen:
            seen.add(key)
            out.append(text)
    return out


def _parse_datetime(value: Any) -> datetime.datetime | None:
    if value is None or value == "":
        return None
    try:
        if isinstance(value, (int, float)) or (isinstance(value, str) and value.isdigit()):
            number = float(value)
            if number > 10_000_000_000:  # Unix milliseconds
                number /= 1000.0
            return datetime.datetime.fromtimestamp(number, tz=datetime.UTC).replace(tzinfo=None)
        text = str(value).strip()
        if text.endswith("Z"):
            text = text[:-1] + "+00:00"
        parsed = datetime.datetime.fromisoformat(text)
        if parsed.tzinfo is not None:
            parsed = parsed.astimezone(datetime.UTC).replace(tzinfo=None)
        return parsed
    except (TypeError, ValueError, OSError, OverflowError):
        return None


def normalize_workplace_type(value: Any) -> str:
    raw = str(value or "").strip().lower().replace("_", "").replace("-", "").replace(" ", "")
    if raw == "remote":
        return "remote"
    if raw == "hybrid":
        return "hybrid"
    if raw in ("onsite", "office", "inoffice"):
        return "onsite"
    return "unknown"


def _infer_workplace_type(locations: list[str], explicit: Any = None) -> str:
    mapped = normalize_workplace_type(explicit)
    if mapped != "unknown":
        return mapped
    joined = " ".join(locations).lower()
    if re.search(r"\bremote\b", joined):
        return "remote"
    if re.search(r"\bhybrid\b", joined):
        return "hybrid"
    if re.search(r"\bon[\s-]?site\b", joined):
        return "onsite"
    return "unknown"


def canonical_work_type(workplace_type: str | None) -> str | None:
    """Map the external workplace vocabulary to canonical Job.work_type values."""
    mapped = normalize_workplace_type(workplace_type)
    return {"remote": "remote", "hybrid": "hybrid", "onsite": "on-site"}.get(mapped)


def _description_pair(raw_html: Any = None, raw_plain: Any = None) -> tuple[str | None, str | None]:
    html_input = str(raw_html or "").strip()
    plain_input = str(raw_plain or "").strip()
    if not html_input and plain_input:
        html_input = (
            "<p>" + "<br>".join(html.escape(line) for line in plain_input.splitlines()) + "</p>"
        )
    if not html_input:
        return None, plain_input or None
    safe_html, extracted_text = sanitize_description(html_input)
    text = extracted_text or plain_input or None
    return safe_html or None, text


def parse_greenhouse(payload: Any) -> list[NormalizedJob]:
    if not isinstance(payload, dict):
        raise AdapterError("Greenhouse payload is not an object")
    raw_jobs = payload.get("jobs") or []
    if not isinstance(raw_jobs, list):
        raise AdapterError("Greenhouse payload has no jobs list")
    out: list[NormalizedJob] = []
    for item in raw_jobs:
        if not isinstance(item, dict):
            continue
        apply_url = str(item.get("absolute_url") or "").strip()
        if not is_valid_apply_url(apply_url) or item.get("id") is None:
            continue
        location = item.get("location") or {}
        locations = _dedupe_strings(
            [location.get("name") if isinstance(location, dict) else location]
            + [o.get("name") for o in (item.get("offices") or []) if isinstance(o, dict)]
        )
        departments = item.get("departments") or []
        department = (
            _trim(departments[0].get("name"), 255)
            if departments and isinstance(departments[0], dict)
            else None
        )
        raw_content = item.get("content")
        if isinstance(raw_content, str):
            raw_content = html.unescape(raw_content)
        desc_html, desc_text = _description_pair(raw_content)
        posted = _parse_datetime(item.get("updated_at") or item.get("first_published"))
        out.append(
            NormalizedJob(
                external_job_id=str(item.get("id")),
                title=_trim(item.get("title"), 255) or "Untitled role",
                department=department,
                locations=locations,
                workplace_type=_infer_workplace_type(locations),
                apply_url=apply_url,
                description_html=desc_html,
                description_text=desc_text,
                posted_at=posted,
            )
        )
    return out


def _lever_description(item: dict[str, Any]) -> tuple[str | None, str | None]:
    html_parts: list[str] = []
    plain_parts: list[str] = []
    for key in ("description",):
        if item.get(key):
            html_parts.append(str(item[key]))
    if item.get("descriptionPlain"):
        plain_parts.append(str(item["descriptionPlain"]))
    for section in item.get("lists") or []:
        if not isinstance(section, dict):
            continue
        heading = str(section.get("text") or "").strip()
        content = str(section.get("content") or "").strip()
        if heading:
            html_parts.append(f"<h3>{html.escape(heading)}</h3>")
            plain_parts.append(heading)
        if content:
            html_parts.append(content)
        if section.get("contentPlain"):
            plain_parts.append(str(section["contentPlain"]))
    if item.get("additional"):
        html_parts.append(str(item["additional"]))
    if item.get("additionalPlain"):
        plain_parts.append(str(item["additionalPlain"]))
    raw_html = "\n".join(part for part in html_parts if part)
    raw_plain = "\n".join(part for part in plain_parts if part)
    if not raw_html and raw_plain:
        # Lever sometimes supplies only plain description sections.
        raw_html = raw_plain
    safe_html, extracted = _description_pair(raw_html, raw_plain)
    return safe_html, extracted or html_to_text(raw_plain) or None


def parse_lever(payload: Any) -> list[NormalizedJob]:
    if not isinstance(payload, list):
        raise AdapterError("Lever payload is not a list")
    out: list[NormalizedJob] = []
    for item in payload:
        if not isinstance(item, dict):
            continue
        apply_url = str(item.get("applyUrl") or item.get("hostedUrl") or "").strip()
        if not is_valid_apply_url(apply_url) or item.get("id") is None:
            continue
        categories = item.get("categories") or {}
        locations = _dedupe_strings(
            [categories.get("location")] + list(categories.get("allLocations") or [])
        )
        workplace = _infer_workplace_type(locations, item.get("workplaceType"))
        desc_html, desc_text = _lever_description(item)
        posted = _parse_datetime(item.get("createdAt"))
        out.append(
            NormalizedJob(
                external_job_id=str(item.get("id")),
                title=_trim(item.get("text"), 255) or "Untitled role",
                department=_trim(categories.get("team") or categories.get("department"), 255),
                locations=locations,
                workplace_type=workplace,
                apply_url=apply_url,
                description_html=desc_html,
                description_text=desc_text,
                compensation_text=_trim(
                    item.get("salaryRangeSummary") or item.get("compensation"), 512
                ),
                posted_at=posted,
            )
        )
    return out


def parse_ashby(payload: Any) -> list[NormalizedJob]:
    if not isinstance(payload, dict):
        raise AdapterError("Ashby payload is not an object")
    raw_jobs = payload.get("jobs") or []
    if not isinstance(raw_jobs, list):
        raise AdapterError("Ashby payload has no jobs list")
    out: list[NormalizedJob] = []
    for item in raw_jobs:
        if not isinstance(item, dict):
            continue
        if item.get("isListed") is False:
            continue
        apply_url = str(item.get("applyUrl") or item.get("jobUrl") or "").strip()
        if not is_valid_apply_url(apply_url):
            continue
        external_id = item.get("id")
        if external_id is None:
            external_id = apply_url
        locations = _dedupe_strings(
            [item.get("location")]
            + [
                s.get("location")
                for s in (item.get("secondaryLocations") or [])
                if isinstance(s, dict)
            ]
        )
        workplace = normalize_workplace_type(item.get("workplaceType"))
        if workplace == "unknown":
            workplace = _infer_workplace_type(locations)
        compensation = item.get("compensation")
        comp_text = None
        if isinstance(compensation, dict):
            comp_text = _trim(
                compensation.get("compensationTierSummary")
                or compensation.get("summary")
                or compensation.get("compensationTierSummaryText"),
                512,
            )
        elif compensation:
            comp_text = _trim(compensation, 512)
        desc_html, desc_text = _description_pair(
            item.get("descriptionHtml"), item.get("descriptionPlain")
        )
        department = item.get("department")
        if isinstance(department, dict):
            department = department.get("name")
        out.append(
            NormalizedJob(
                external_job_id=str(external_id),
                title=_trim(item.get("title"), 255) or "Untitled role",
                department=_trim(department, 255),
                locations=locations,
                workplace_type=workplace,
                apply_url=apply_url,
                description_html=desc_html,
                description_text=desc_text,
                compensation_text=comp_text,
                posted_at=_parse_datetime(item.get("publishedAt")),
            )
        )
    return out


def build_board_url(ats_type: str, board_token: str, region_hint: str | None = None) -> str:
    if ats_type == "greenhouse":
        return f"https://boards-api.greenhouse.io/v1/boards/{board_token}/jobs?content=true"
    if ats_type == "lever":
        host = "api.eu.lever.co" if region_hint == "eu" else "api.lever.co"
        return f"https://{host}/v0/postings/{board_token}?mode=json"
    if ats_type == "ashby":
        return (
            f"https://api.ashbyhq.com/posting-api/job-board/{board_token}?includeCompensation=true"
        )
    raise AdapterError(f"Unsupported ats_type: {ats_type}")


def _parse_payload(ats_type: str, payload: Any) -> list[NormalizedJob]:
    if ats_type == "greenhouse":
        return parse_greenhouse(payload)
    if ats_type == "lever":
        return parse_lever(payload)
    if ats_type == "ashby":
        return parse_ashby(payload)
    raise AdapterError(f"Unsupported ats_type: {ats_type}")


async def _get_with_retry(
    client: httpx.AsyncClient,
    url: str,
    *,
    max_retries: int = MAX_RETRIES,
    backoff_base: float = 1.0,
) -> httpx.Response:
    last_response: httpx.Response | None = None
    for attempt in range(max_retries + 1):
        try:
            response = await client.get(url)
        except httpx.HTTPError as exc:
            raise AdapterError(f"request failed: {type(exc).__name__}") from exc
        last_response = response
        if response.status_code not in (429, 500, 502, 503, 504):
            return response
        if attempt >= max_retries:
            return response
        await asyncio.sleep(backoff_base * (2**attempt))
    if last_response is None:
        raise AdapterError("request failed without a response")
    return last_response


def _decode_and_parse_response(ats_type: str, response: httpx.Response) -> list[NormalizedJob]:
    try:
        payload = response.json()
    except (ValueError, json.JSONDecodeError) as exc:
        raise AdapterError("invalid JSON response") from exc
    return _parse_payload(ats_type, payload)


async def fetch_board(
    client: httpx.AsyncClient,
    ats_type: str,
    board_token: str,
    region_hint: str | None = None,
    *,
    max_retries: int = MAX_RETRIES,
    backoff_base: float = 1.0,
) -> list[NormalizedJob]:
    """Fetch and normalize one board; raise AdapterError on any failure."""
    url = build_board_url(ats_type, board_token, region_hint)
    response = await _get_with_retry(
        client, url, max_retries=max_retries, backoff_base=backoff_base
    )
    # Lever boards sometimes live on the EU cluster even without a region hint.
    if ats_type == "lever" and response.status_code == 404 and region_hint != "eu":
        eu_url = build_board_url(ats_type, board_token, "eu")
        eu_response = await _get_with_retry(
            client, eu_url, max_retries=max_retries, backoff_base=backoff_base
        )
        if eu_response.status_code == 200:
            response = eu_response
    if response.status_code != 200:
        raise AdapterError(f"HTTP {response.status_code}")
    return await asyncio.to_thread(_decode_and_parse_response, ats_type, response)


async def fetch_board_safe(
    client: httpx.AsyncClient,
    ats_type: str,
    board_token: str,
    region_hint: str | None = None,
    *,
    max_retries: int = MAX_RETRIES,
    backoff_base: float = 1.0,
) -> tuple[list[NormalizedJob] | None, str | None]:
    """Return ``(jobs, None)`` or ``(None, error)`` without leaking exception text."""
    try:
        jobs = await fetch_board(
            client,
            ats_type,
            board_token,
            region_hint,
            max_retries=max_retries,
            backoff_base=backoff_base,
        )
        return jobs, None
    except AdapterError as exc:
        return None, str(exc)
    except Exception as exc:  # noqa: BLE001 - one board must not abort the batch
        logger.exception("Unexpected board fetch failure for %s/%s", ats_type, board_token)
        return None, f"unexpected error: {type(exc).__name__}"


def make_client() -> httpx.AsyncClient:
    return httpx.AsyncClient(
        timeout=httpx.Timeout(REQUEST_TIMEOUT_SECONDS),
        follow_redirects=True,
        headers={"User-Agent": USER_AGENT},
    )


def utcnow_naive() -> datetime.datetime:
    return utcnow()
