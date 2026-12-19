"""Static guard enforcing bounded ``timeout-minutes`` on GitHub Actions jobs."""

from __future__ import annotations

from pathlib import Path
from typing import NamedTuple

import pytest
import yaml

REPO_ROOT = Path(__file__).resolve().parents[2]
WORKFLOWS_DIR = REPO_ROOT / ".github" / "workflows"
MIN_TIMEOUT_MINUTES = 1
MAX_TIMEOUT_MINUTES = 60


class TimeoutViolation(NamedTuple):
    path: Path
    job_id: str
    reason: str

    def format(self, repo_root: Path = REPO_ROOT) -> str:
        display_path = _relative_posix(self.path, repo_root)
        return (
            f"{display_path}: job '{self.job_id}' {self.reason} — "
            f"set an integer 'timeout-minutes' between {MIN_TIMEOUT_MINUTES} "
            f"and {MAX_TIMEOUT_MINUTES}."
        )


def _relative_posix(path: Path, repo_root: Path) -> str:
    try:
        return path.resolve().relative_to(repo_root.resolve()).as_posix()
    except ValueError:
        return path.as_posix()


def collect_workflow_files(workflows_dir: Path = WORKFLOWS_DIR) -> list[Path]:
    """Return sorted `.yml` and `.yaml` workflow files under ``workflows_dir``."""
    if not workflows_dir.is_dir():
        return []
    return sorted(
        p for p in workflows_dir.iterdir() if p.is_file() and p.suffix in {".yml", ".yaml"}
    )


def check_workflow_file(path: Path) -> list[TimeoutViolation]:
    """Verify every executable job (`runs-on` without `uses`) defines a bounded integer timeout."""
    data = yaml.safe_load(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        return [TimeoutViolation(path=path, job_id="<workflow>", reason="has no YAML mapping")]

    jobs = data.get("jobs")
    if not isinstance(jobs, dict):
        return [TimeoutViolation(path=path, job_id="<workflow>", reason="has no 'jobs' mapping")]

    violations: list[TimeoutViolation] = []
    for job_id, job_config in jobs.items():
        if not isinstance(job_config, dict):
            continue
        if "uses" in job_config or "runs-on" not in job_config:
            continue

        if "timeout-minutes" not in job_config:
            violations.append(
                TimeoutViolation(
                    path=path, job_id=str(job_id), reason="is missing 'timeout-minutes'"
                )
            )
            continue

        timeout = job_config["timeout-minutes"]
        if isinstance(timeout, bool) or not isinstance(timeout, int):
            violations.append(
                TimeoutViolation(
                    path=path,
                    job_id=str(job_id),
                    reason=f"has non-integer 'timeout-minutes' ({timeout!r})",
                )
            )
            continue

        if not (MIN_TIMEOUT_MINUTES <= timeout <= MAX_TIMEOUT_MINUTES):
            violations.append(
                TimeoutViolation(
                    path=path,
                    job_id=str(job_id),
                    reason=(
                        f"has out-of-range 'timeout-minutes' ({timeout}); "
                        f"must be between {MIN_TIMEOUT_MINUTES} and {MAX_TIMEOUT_MINUTES}"
                    ),
                )
            )

    return violations


def check_workflows(paths: list[Path] | None = None) -> list[TimeoutViolation]:
    """Check all given workflow files (or all repository workflows by default)."""
    workflow_files = paths if paths is not None else collect_workflow_files()
    violations: list[TimeoutViolation] = []
    for path in workflow_files:
        violations.extend(check_workflow_file(path))
    return violations


def test_repo_workflows_define_bounded_job_timeouts() -> None:
    """Every executable job in `.github/workflows/` must define a bounded `timeout-minutes`."""
    workflow_files = collect_workflow_files()
    assert workflow_files, f"No workflow files found under {WORKFLOWS_DIR}"
    violations = check_workflows(workflow_files)
    assert not violations, "\n".join(v.format() for v in violations)


def test_rejects_missing_timeout_minutes(tmp_path: Path) -> None:
    """An executable job omitting `timeout-minutes` fails with path, job name, and fix guidance."""
    wf = tmp_path / "missing-timeout.yml"
    wf.write_text(
        "name: Missing timeout\n"
        "jobs:\n"
        "  lint:\n"
        "    runs-on: ubuntu-latest\n"
        "    steps:\n"
        "      - run: echo ok\n",
        encoding="utf-8",
    )

    violations = check_workflows([wf])
    assert len(violations) == 1
    message = violations[0].format(repo_root=tmp_path)
    assert "missing-timeout.yml" in message
    assert "lint" in message
    assert "timeout-minutes" in message
    assert f"between {MIN_TIMEOUT_MINUTES} and {MAX_TIMEOUT_MINUTES}" in message


@pytest.mark.parametrize("raw_timeout", ['"15"', "15.5", "true", "null"])
def test_rejects_non_integer_timeout_minutes(tmp_path: Path, raw_timeout: str) -> None:
    """Non-integer `timeout-minutes` values (string, float, bool, null) must fail."""
    wf = tmp_path / "non-int-timeout.yml"
    wf.write_text(
        "name: Non-int timeout\n"
        "jobs:\n"
        "  test:\n"
        "    runs-on: ubuntu-latest\n"
        f"    timeout-minutes: {raw_timeout}\n"
        "    steps:\n"
        "      - run: echo ok\n",
        encoding="utf-8",
    )

    violations = check_workflows([wf])
    assert len(violations) == 1
    assert violations[0].job_id == "test"
    assert "non-integer" in violations[0].reason


@pytest.mark.parametrize("raw_timeout", ["0", "-5", "61", "360"])
def test_rejects_out_of_range_timeout_minutes(tmp_path: Path, raw_timeout: str) -> None:
    """Zero, negative, and excessive (> 60) `timeout-minutes` values must fail."""
    wf = tmp_path / "excessive-timeout.yml"
    wf.write_text(
        "name: Excessive timeout\n"
        "jobs:\n"
        "  deploy:\n"
        "    runs-on: ubuntu-latest\n"
        f"    timeout-minutes: {raw_timeout}\n"
        "    steps:\n"
        "      - run: echo ok\n",
        encoding="utf-8",
    )

    violations = check_workflows([wf])
    assert len(violations) == 1
    assert violations[0].job_id == "deploy"
    assert "out-of-range" in violations[0].reason


def test_allows_valid_executable_and_reusable_caller_jobs(tmp_path: Path) -> None:
    """Executable jobs with timeouts in 1..60 and reusable workflow callers must pass."""
    wf = tmp_path / "valid.yaml"
    wf.write_text(
        "name: Valid\n"
        "jobs:\n"
        "  caller:\n"
        "    uses: ./.github/workflows/_verify-backend.yml\n"
        "  fast:\n"
        "    runs-on: ubuntu-latest\n"
        "    timeout-minutes: 1\n"
        "    steps:\n"
        "      - run: echo ok\n"
        "  slow:\n"
        "    runs-on: ubuntu-latest\n"
        "    timeout-minutes: 60\n"
        "    steps:\n"
        "      - run: echo ok\n",
        encoding="utf-8",
    )

    assert check_workflows([wf]) == []
