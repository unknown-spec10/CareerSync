"""
P0.2 configuration-hardening regression tests.

Covers validate_env():
- APP_ENV=production requires SECRET_KEY >= 32 chars (hard failure)
- development tolerates weak secrets (warning only)
- RENDER presence forces production behaviour regardless of APP_ENV
"""

import ast
import re
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.config import settings
from app.routers.deps import validate_env


@pytest.fixture(autouse=True)
def _restore_settings():
    saved = {
        k: getattr(settings, k) for k in ("SECRET_KEY", "PG_HOST", "PG_USER", "PG_DB", "APP_ENV")
    }
    yield
    for k, v in saved.items():
        setattr(settings, k, v)


def _configure(pg=True):
    if pg:
        settings.PG_HOST = "localhost"
        settings.PG_USER = "postgres"
        settings.PG_DB = "testdb"


def test_production_requires_strong_secret(monkeypatch):
    _configure()
    settings.APP_ENV = "production"
    settings.SECRET_KEY = "too-short"
    with pytest.raises(RuntimeError, match="SECRET_KEY"):
        validate_env()


def test_development_allows_weak_secret(monkeypatch):
    _configure()
    settings.APP_ENV = "development"
    settings.SECRET_KEY = "short-but-dev-only"
    validate_env()  # should not raise


def test_render_forces_production_behaviour(monkeypatch):
    _configure()
    settings.APP_ENV = "development"  # even if misconfigured as dev...
    settings.SECRET_KEY = ""
    monkeypatch.setenv("RENDER", "1")
    with pytest.raises(RuntimeError, match="SECRET_KEY"):
        validate_env()


def test_production_with_strong_secret_passes(monkeypatch):
    _configure()
    settings.APP_ENV = "production"
    settings.SECRET_KEY = "x" * 48
    validate_env()  # should not raise


def test_entrypoint_required_secrets_match_the_cloud_run_deploy():
    """GCP_PROJECT mode must not demand secrets the deploy never mounts."""
    backend = Path(__file__).resolve().parents[1]
    tree = ast.parse((backend / "docker-entrypoint.py").read_text(encoding="utf-8"))
    required = None
    for node in tree.body:
        if (
            isinstance(node, ast.AnnAssign)
            and isinstance(node.target, ast.Name)
            and node.target.id == "REQUIRED_SECRETS"
        ):
            required = tuple(ast.literal_eval(node.value))
    assert required is not None, "REQUIRED_SECRETS is no longer a literal tuple"

    secrets_file = backend.parent / "deploy" / "cloudrun" / "secrets.list"
    mounted = tuple(
        line.split("#", 1)[0].strip()
        for line in secrets_file.read_text(encoding="utf-8").splitlines()
        if line.split("#", 1)[0].strip()
    )

    assert len(required) == 9 and set(required) == set(mounted), (
        f"entrypoint requires {required}, deploy mounts {mounted}"
    )
    assert "PG_PASSWORD" not in required and "ADMIN_EMAIL" not in required, (
        "the demo has no Postgres and passes ADMIN_EMAIL as plain env config"
    )


# ---------------------------------------------------------------------------
# Non-negotiable 6: one API instance, SQLite on /tmp. The web service is a
# separate Cloud Run service and its larger pool must never be read as the
# API's limit — a second API instance would restore a second copy of the DB.
# ---------------------------------------------------------------------------


def _deploy_script() -> str:
    path = Path(__file__).resolve().parents[2] / "deploy" / "cloudrun" / "deploy.sh"
    return path.read_text(encoding="utf-8")


def _deploy_block(script: str, service_var: str) -> str:
    """The `deploy_traffic_gated "$SERVICE" …` call for one service only."""
    lines = script.splitlines()
    start = next(
        (
            index
            for index, line in enumerate(lines)
            if f'deploy_traffic_gated "${service_var}"' in line
        ),
        None,
    )
    assert start is not None, f"no deploy call for {service_var}"
    end = next(
        (
            index
            for index in range(start + 1, len(lines))
            if lines[index].startswith(("log ", "API_URL=", "WEB_URL=", "# ---"))
        ),
        len(lines),
    )
    return "\n".join(lines[start:end])


def _max_instances(block: str) -> int:
    matches = re.findall(r"--max-instances[ =]+(\d+)", block)
    assert len(matches) == 1, f"expected exactly one --max-instances in block: {matches}"
    return int(matches[0])


def test_api_service_runs_exactly_one_instance():
    api = _deploy_block(_deploy_script(), "API_SERVICE")
    assert _max_instances(api) == 1, api
    assert "--min-instances 0" in api, api
    assert "--env-vars-file" in api and "--set-secrets" in api, api


def test_web_service_pool_is_not_taken_for_the_apis():
    script = _deploy_script()
    api = _deploy_block(script, "API_SERVICE")
    web = _deploy_block(script, "WEB_SERVICE")
    assert _max_instances(web) == 3, web
    assert _max_instances(api) != _max_instances(web)
    # A copy/paste that deployed the web image as the API would lose the flag entirely.
    assert 'deploy_traffic_gated "$API_SERVICE" "$API_IMAGE_REF"' in api
    assert 'deploy_traffic_gated "$WEB_SERVICE" "$WEB_IMAGE_REF"' in web
    # Both API and web images are built and pushed to Artifact Registry with provenance and SBOM.
    assert '-t "${AR_BASE}/api:${TAG}"' in script
    assert 'API_IMAGE_REF="${AR_BASE}/api@${API_DIGEST}"' in script
    assert '-t "${AR_BASE}/web:${TAG}"' in script
    assert 'WEB_IMAGE_REF="${AR_BASE}/web@${WEB_DIGEST}"' in script
    assert "DH_USER" not in script
    assert "DOCKERHUB_" not in script


def test_release_workflow_pins_all_actions_and_attests_api_in_artifact_registry():
    workflow = (
        Path(__file__).resolve().parents[2] / ".github" / "workflows" / "release-cloudrun.yml"
    ).read_text(encoding="utf-8")

    uses_refs = re.findall(r"^\s*-?\s*uses:\s*([^\s#]+)", workflow, re.M)
    assert uses_refs, "expected at least one uses: action in release-cloudrun.yml"
    for ref in uses_refs:
        assert re.fullmatch(r"[^@]+@[0-9a-f]{40}", ref), (
            f"action reference must pin a 40-character commit SHA, got {ref!r}"
        )

    assert "docker/login-action" not in workflow
    assert "DOCKERHUB_TOKEN" not in workflow
    assert "DOCKERHUB_USERNAME" not in workflow
    assert "docker.io" not in workflow

    match = re.search(r"^  build-api:\n(.*?)(?=^  build-web:)", workflow, re.M | re.S)
    assert match, "build-api job not found in release-cloudrun.yml"
    build_api = match.group(1)

    assert "google-github-actions/auth@" in build_api
    assert "google-github-actions/setup-gcloud@" in build_api
    assert "${GCP_REGION}-docker.pkg.dev/${GCP_PROJECT_ID}/${AR_REPO}/api" in build_api
    assert 'gcloud auth configure-docker "$REGISTRY" --quiet' in build_api
    assert "docker/build-push-action@" in build_api
    assert "provenance: true" in build_api
    assert "sbom: true" in build_api
    assert "actions/attest-build-provenance@" in build_api
    assert "push-to-registry: true" in build_api


def test_sqlite_database_path_is_under_tmp():
    config = (
        Path(__file__).resolve().parents[2] / "deploy" / "cloudrun" / "config.demo.yaml"
    ).read_text(encoding="utf-8")
    match = re.search(r'^SQLITE_PATH: "([^"]+)"', config, re.M)
    assert match, "the API env config no longer sets SQLITE_PATH"
    path = match.group(1)
    assert path.startswith("/tmp/"), f"SQLite must live in /tmp, got {path!r}"
    assert re.search(r'^DB_BACKEND: "sqlite"', config, re.M), "API is not the SQLite profile"
    script = _deploy_script()
    assert "CONFIG_FILE=${CONFIG_FILE:-deploy/cloudrun/config.demo.yaml}" in script
