"""OCR is bounded for a 2 GiB container.

``ocr_scanned_pages`` used to call ``convert_from_path(pdf_path, dpi=300)`` with no page
range, so every page of a long scan was rendered into memory at once, and concurrent
scanned uploads multiplied that. The bounds under test:

* at most ``MAX_OCR_PAGES`` pages are processed per document;
* each page is rendered on its own (``first_page``/``last_page``) and released before the
  next, so peak memory is one frame rather than the whole document;
* ``OCR_CONCURRENCY`` scans may run at once; a third waits on the module semaphore.
"""

from __future__ import annotations

import sys
import threading
import time
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.resume import preprocess_ocr  # noqa: E402
from app.resume.preprocess_ocr import (  # noqa: E402
    MAX_OCR_PAGES,
    OCR_CONCURRENCY,
    ocr_scanned_pages,
)


class _FakeImage:
    """Stands in for a pdf2image ``PIL.Image``."""

    def __init__(self, page_no: int):
        self.page_no = page_no
        self.closed = False

    def save(self, path: str, fmt: str) -> None:  # noqa: ARG002
        Path(path).write_bytes(b"fake-png")

    def close(self) -> None:
        self.closed = True


@pytest.fixture()
def rendered(monkeypatch):
    """Record every render request and every image object handed out."""
    calls: list = []
    images: list = []

    def fake_convert(path, dpi=None, first_page=None, last_page=None):
        calls.append((first_page, last_page, dpi))
        image = _FakeImage(first_page)
        images.append(image)
        return [image]

    monkeypatch.setattr(preprocess_ocr, "convert_from_path", fake_convert)
    monkeypatch.setattr(
        preprocess_ocr,
        "ocr_image_file",
        lambda path: ("page text", 0.9, "rapidocr"),
    )
    return {"calls": calls, "images": images}


def test_the_bounds_are_the_documented_values():
    assert MAX_OCR_PAGES == 5
    assert OCR_CONCURRENCY == 2


def test_at_most_five_pages_are_processed(rendered):
    result = ocr_scanned_pages("scan.pdf")

    assert len(rendered["calls"]) == MAX_OCR_PAGES
    assert sorted(result.pages) == [1, 2, 3, 4, 5]


def test_a_long_requested_list_is_capped(rendered):
    result = ocr_scanned_pages("scan.pdf", page_nos=list(range(1, 40)))

    assert len(rendered["calls"]) == MAX_OCR_PAGES
    assert sorted(result.pages) == [1, 2, 3, 4, 5]


def test_pages_are_rendered_one_at_a_time(rendered):
    ocr_scanned_pages("scan.pdf", page_nos=[3, 7])

    # One call per requested page, each with an explicit single-page range. A call
    # without a range would render the whole document.
    assert rendered["calls"] == [(3, 3, 300), (7, 7, 300)]


def test_every_rendered_frame_is_closed(rendered):
    ocr_scanned_pages("scan.pdf")

    assert len(rendered["images"]) == MAX_OCR_PAGES
    assert all(image.closed for image in rendered["images"])


def test_concurrent_scans_queue_on_the_semaphore(monkeypatch):
    active = 0
    peak = 0
    lock = threading.Lock()

    def fake_convert(path, dpi=None, first_page=None, last_page=None):
        return [_FakeImage(first_page)]

    def fake_ocr(path):
        nonlocal active, peak
        with lock:
            active += 1
            peak = max(peak, active)
        try:
            time.sleep(0.05)
            return ("text", 0.9, "rapidocr")
        finally:
            with lock:
                active -= 1

    monkeypatch.setattr(preprocess_ocr, "convert_from_path", fake_convert)
    monkeypatch.setattr(preprocess_ocr, "ocr_image_file", fake_ocr)

    threads = [
        threading.Thread(target=ocr_scanned_pages, args=(f"scan-{i}.pdf",)) for i in range(4)
    ]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=10)

    assert all(not thread.is_alive() for thread in threads)
    assert peak <= OCR_CONCURRENCY, f"{peak} scans ran at once, cap is {OCR_CONCURRENCY}"
