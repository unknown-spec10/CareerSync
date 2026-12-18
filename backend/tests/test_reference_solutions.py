"""Verify curated reference solutions across the entire live-interview bank.

Every coding problem's ``reference.{py,js,cpp}`` is executed against its
corresponding ``harness.{py,js,cpp}`` and must pass every case in ``CASE_IDS``.
Every problem (coding and discussion) must also load a non-empty reference guide.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

from app.live_interview.problems import (
    BANK_DIR,
    BEHAVIORAL,
    CASE_IDS,
    CODING,
    DISCUSSION,
    PROBLEMS,
    harness_for,
)

CODING_SLUGS = [slug for slug, spec in PROBLEMS.items() if spec["mode"] == CODING]
DISCUSSION_SLUGS = [slug for slug, spec in PROBLEMS.items() if spec["mode"] == DISCUSSION]
BEHAVIORAL_SLUGS = [slug for slug, spec in PROBLEMS.items() if spec["mode"] == BEHAVIORAL]


@pytest.mark.parametrize("slug", [*CODING_SLUGS, *DISCUSSION_SLUGS])
def test_reference_metadata_loaded(slug: str) -> None:
    spec = PROBLEMS[slug]
    ref = spec["reference_solution"]
    assert ref["guide_markdown"].strip(), f"{slug}: empty reference guide"
    assert ref["summary"], f"{slug}: missing reference summary"
    if spec["mode"] == CODING:
        assert ref["time_complexity"], f"{slug}: missing time_complexity"
        assert ref["space_complexity"], f"{slug}: missing space_complexity"
        assert ref["edge_cases"], f"{slug}: missing edge_cases"
        assert set(ref["code"]) == {"python", "javascript", "cpp"}
        for lang, src in ref["code"].items():
            assert src.strip(), f"{slug}: empty reference.{lang}"
    else:
        assert ref["code"] == {}


def test_behavioral_slugs_do_not_expose_reference_solutions() -> None:
    assert BEHAVIORAL_SLUGS
    for slug in BEHAVIORAL_SLUGS:
        assert PROBLEMS[slug]["reference_solution"] is None
        assert not (BANK_DIR / slug / "reference.md").exists()


def _run_harness(slug: str, lang: str, workdir: Path) -> dict:
    harness = harness_for(slug)[lang]
    solution = PROBLEMS[slug]["reference_solution"]["code"][lang]
    result_path = workdir / "result.json"
    env = {**os.environ, "CADENCE_RESULT_PATH": str(result_path)}

    if lang == "python":
        solution_file = workdir / "solution.py"
        harness_file = workdir / "harness.py"
        solution_file.write_text(solution, encoding="utf-8")
        patched_harness = harness.replace(
            'solution_path = "/work/solution.py"',
            f"solution_path = {str(solution_file)!r}",
        )
        harness_file.write_text(patched_harness, encoding="utf-8")
        proc = subprocess.run(
            [sys.executable, str(harness_file)],
            cwd=workdir,
            env=env,
            capture_output=True,
            text=True,
            timeout=30,
        )
        assert proc.returncode == 0, f"{slug} (python) exited {proc.returncode}: {proc.stderr}"
    elif lang == "javascript":
        node = shutil.which("node")
        if not node:
            pytest.skip("node runtime is not installed on this host")
        (workdir / "solution.js").write_text(solution, encoding="utf-8")
        harness_file = workdir / "harness.js"
        harness_file.write_text(harness, encoding="utf-8")
        proc = subprocess.run(
            [node, str(harness_file)],
            cwd=workdir,
            env=env,
            capture_output=True,
            text=True,
            timeout=30,
        )
        assert proc.returncode == 0, f"{slug} (javascript) exited {proc.returncode}: {proc.stderr}"
    elif lang == "cpp":
        if os.name == "nt":
            pytest.skip("C++ harnesses use POSIX unsetenv; verified on Linux CI")
        gxx = shutil.which("g++")
        if not gxx:
            pytest.skip("g++ compiler is not installed on this host")
        (workdir / "solution.cpp").write_text(solution, encoding="utf-8")
        harness_file = workdir / "harness.cpp"
        harness_file.write_text(harness, encoding="utf-8")
        binary = workdir / ("harness_bin.exe" if os.name == "nt" else "harness_bin")
        compile_proc = subprocess.run(
            [gxx, "-std=c++17", "-O2", str(harness_file), "-o", str(binary)],
            cwd=workdir,
            capture_output=True,
            text=True,
            timeout=30,
        )
        assert compile_proc.returncode == 0, (
            f"{slug} (cpp) failed to compile:\n{compile_proc.stderr}"
        )
        proc = subprocess.run(
            [str(binary)],
            cwd=workdir,
            env=env,
            capture_output=True,
            text=True,
            timeout=30,
        )
        assert proc.returncode == 0, f"{slug} (cpp) exited {proc.returncode}: {proc.stderr}"
    else:
        raise ValueError(f"unsupported language {lang!r}")

    assert result_path.exists(), f"{slug} ({lang}) did not write CADENCE_RESULT_PATH"
    return json.loads(result_path.read_text(encoding="utf-8"))


@pytest.mark.parametrize("lang", ["python", "javascript", "cpp"])
@pytest.mark.parametrize("slug", CODING_SLUGS)
def test_coding_reference_passes_all_harness_cases(slug: str, lang: str, tmp_path: Path) -> None:
    expected_ids = CASE_IDS[slug]
    result = _run_harness(slug, lang, tmp_path)
    cases = result.get("cases", [])
    failing = [c for c in cases if not c.get("passed")]
    assert not failing, f"{slug} ({lang}) failed cases: {failing}"
    assert result["failed"] == 0
    assert result["passed"] == len(expected_ids)
    assert {c["name"] for c in cases} == set(expected_ids)


def test_every_bank_directory_ships_reference_files() -> None:
    assert len(CODING_SLUGS) == 13
    assert len(DISCUSSION_SLUGS) == 4
    assert len(BEHAVIORAL_SLUGS) == 6
    for slug in CODING_SLUGS:
        base = BANK_DIR / slug
        for filename in ("reference.md", "reference.py", "reference.js", "reference.cpp"):
            assert (base / filename).is_file(), f"missing {base / filename}"
    for slug in DISCUSSION_SLUGS:
        base = BANK_DIR / slug
        assert (base / "reference.md").is_file(), f"missing {base / 'reference.md'}"
