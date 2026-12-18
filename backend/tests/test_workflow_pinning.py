"""Tests for ``backend/scripts/check_workflow_pinning.py``."""

from __future__ import annotations

import importlib.util
import sys
from pathlib import Path

import pytest

BACKEND_ROOT = Path(__file__).resolve().parents[1]
SCRIPT_PATH = BACKEND_ROOT / "scripts" / "check_workflow_pinning.py"


def _load_checker():
    if not SCRIPT_PATH.exists():
        pytest.fail(f"workflow pinning checker is missing: {SCRIPT_PATH}")
    spec = importlib.util.spec_from_file_location("check_workflow_pinning_under_test", SCRIPT_PATH)
    assert spec and spec.loader, "cannot load check_workflow_pinning"
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


checker = _load_checker()


def test_repo_workflows_pass_pinning_check() -> None:
    """All repository workflows must satisfy the SHA-pinning policy."""
    violations = checker.check()
    assert not violations, "\n".join(v.format() for v in violations)


def test_rejects_unpinned_major_tag(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    """A workflow using `actions/checkout@v4` must fail with file, line, and fix guidance."""
    wf = tmp_path / "bad.yml"
    wf.write_text(
        "name: Bad\n"
        "jobs:\n"
        "  test:\n"
        "    runs-on: ubuntu-latest\n"
        "    steps:\n"
        "      - uses: actions/checkout@v4\n",
        encoding="utf-8",
    )

    exit_code = checker.main([str(wf)])
    captured = capsys.readouterr()
    assert exit_code == 1
    assert f"{wf.as_posix()}:6:" in captured.err
    assert "actions/checkout@v4" in captured.err
    assert "40-character commit SHA" in captured.err


def test_allows_pinned_sha_and_local_reusable_workflows(tmp_path: Path) -> None:
    """Pinned 40-char SHAs, quoted SHAs, local `./` refs, and `run: |` text must pass."""
    wf = tmp_path / "good.yml"
    wf.write_text(
        "name: Good\n"
        "jobs:\n"
        "  reusable:\n"
        "    uses: ./.github/workflows/_verify-backend.yml\n"
        "  test:\n"
        "    runs-on: ubuntu-latest\n"
        "    steps:\n"
        "      - uses: actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683 # v4.2.2\n"
        '      - uses: "actions/cache@0057852bfaa89a56745cba8c7296529d2fc39830"\n'
        "      - name: Local action\n"
        "        uses: ./local/action\n"
        "      - name: Script mentioning uses\n"
        "        run: |\n"
        "          echo 'uses: actions/checkout@v4'\n",
        encoding="utf-8",
    )

    assert checker.check([wf], repo_root=tmp_path) == []


def test_release_login_action_must_be_pinned_like_any_other_action(tmp_path: Path) -> None:
    """release-cloudrun.yml gets no unpinned-action exception."""
    workflows = tmp_path / ".github" / "workflows"
    workflows.mkdir(parents=True)
    wf = workflows / "release-cloudrun.yml"
    wf.write_text(
        "jobs:\n"
        "  build:\n"
        "    steps:\n"
        "      - uses: docker/login-action@v4\n"
        "      - uses: actions/checkout@4.2.2\n",
        encoding="utf-8",
    )

    violations = checker.check([wf], repo_root=tmp_path)
    assert len(violations) == 2
    assert violations[0].line == 4
    assert violations[0].uses == "docker/login-action@v4"
    assert violations[1].uses == "actions/checkout@4.2.2"
