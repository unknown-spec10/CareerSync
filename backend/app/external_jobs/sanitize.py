"""URL validation and HTML sanitization for ingested ATS job content."""

from __future__ import annotations

import html
import re
from html.parser import HTMLParser
from urllib.parse import urlparse

import nh3

ALLOWED_TAGS = {
    "p",
    "br",
    "ul",
    "ol",
    "li",
    "strong",
    "em",
    "b",
    "i",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "a",
    "table",
    "thead",
    "tbody",
    "tfoot",
    "tr",
    "th",
    "td",
    "caption",
}
ALLOWED_ATTRIBUTES = {
    "a": {"href", "title"},
    "th": {"scope", "colspan", "rowspan"},
    "td": {"colspan", "rowspan"},
}
VALID_TH_SCOPES = {"col", "row", "colgroup", "rowgroup"}
URL_SCHEMES = {"http", "https", "mailto"}

_BLOCK_TAGS = {
    "p",
    "div",
    "br",
    "li",
    "ul",
    "ol",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "table",
    "thead",
    "tbody",
    "tfoot",
    "caption",
    "tr",
    "section",
    "article",
}


def _filter_attribute(tag: str, attr: str, value: str) -> str | None:
    """Restrict table header scope and span attributes to valid values."""
    if tag == "th" and attr == "scope":
        normalized = value.strip().lower()
        return normalized if normalized in VALID_TH_SCOPES else None
    if tag in ("th", "td") and attr in ("colspan", "rowspan"):
        stripped = value.strip()
        if stripped.isascii() and stripped.isdigit() and len(stripped) <= 4:
            span = int(stripped)
            if 1 <= span <= 1000:
                return str(span)
        return None
    return value


def is_valid_apply_url(url: str | None) -> bool:
    """Allow only absolute http(s) URLs; reject javascript:, data:, relative links."""
    if not url or not isinstance(url, str):
        return False
    candidate = url.strip()
    if not candidate or any(ch.isspace() for ch in candidate):
        return False
    try:
        parsed = urlparse(candidate)
    except ValueError:
        return False
    return parsed.scheme.lower() in ("http", "https") and bool(parsed.netloc)


class _TextExtractor(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.parts: list[str] = []
        self._row_has_cell = False

    def handle_starttag(self, tag: str, attrs) -> None:
        if tag == "tr":
            self._row_has_cell = False
            self.parts.append("\n")
        elif tag in ("th", "td"):
            if self._row_has_cell:
                self.parts.append(" | ")
            self._row_has_cell = True
        elif tag in _BLOCK_TAGS:
            self.parts.append("\n")

    def handle_endtag(self, tag: str) -> None:
        if tag == "tr":
            self._row_has_cell = False
            self.parts.append("\n")
        elif tag in _BLOCK_TAGS:
            self.parts.append("\n")

    def handle_data(self, data: str) -> None:
        if data:
            self.parts.append(data)


def html_to_text(value: str | None) -> str:
    """Plain text from HTML, preserving rough block separation."""
    if not value:
        return ""
    parser = _TextExtractor()
    try:
        parser.feed(str(value))
        parser.close()
    except Exception:
        # Malformed markup still yields a conservative escaped-stripped text.
        return re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", html.unescape(str(value)))).strip()
    text = "".join(parser.parts)
    text = html.unescape(text).replace("\xa0", " ")
    lines = [re.sub(r"[ \t]+", " ", line).strip() for line in text.splitlines()]
    return "\n".join(line for line in lines if line).strip()


def sanitize_description_html(raw_html: str | None) -> str:
    """Sanitize ATS HTML to the safe formatting allowlist."""
    if not raw_html:
        return ""
    try:
        return nh3.clean(
            str(raw_html),
            tags=ALLOWED_TAGS,
            attributes=ALLOWED_ATTRIBUTES,
            attribute_filter=_filter_attribute,
            url_schemes=URL_SCHEMES,
            link_rel="noopener noreferrer",
        )
    except Exception:
        # nh3 is a hard security boundary; if it fails, do not pass raw HTML onward.
        return ""


def sanitize_description(raw_html: str | None) -> tuple[str, str]:
    """Return ``(safe_html, plain_text)`` for a raw ATS description."""
    safe_html = sanitize_description_html(raw_html)
    return safe_html, html_to_text(safe_html)
