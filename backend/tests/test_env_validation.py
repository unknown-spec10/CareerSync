"""
P0.2 configuration-hardening regression tests.

Covers validate_env():
- APP_ENV=production requires SECRET_KEY >= 32 chars (hard failure)
- development tolerates weak secrets (warning only)
- RENDER presence forces production behaviour regardless of APP_ENV
"""

import ast
import hashlib
import json
import os
import re
import shutil
import subprocess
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
    # API stays on Docker Hub; the web image is the only Artifact Registry image.
    assert '-t "${DH_USER}/${API_IMAGE}:${TAG}"' in script
    assert 'API_IMAGE_REF="${DH_USER}/${API_IMAGE}@${API_DIGEST}"' in script
    assert '-t "${AR_BASE}/web:${TAG}"' in script
    assert 'WEB_IMAGE_REF="${AR_BASE}/web@${WEB_DIGEST}"' in script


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


@pytest.mark.parametrize(
    ("urls_changed", "api_image_ref"),
    [
        (
            False,
            "deepdocker2023/careersync-api@sha256:" + "a" * 64,
        ),
        (
            True,
            "docker.io/deepdocker2023/careersync-api@sha256:" + "b" * 64,
        ),
    ],
    ids=["unchanged-urls-short-ref", "changed-urls-dockerio-ref"],
)
def test_deploy_script_deploy_only_smoke(
    tmp_path: Path, urls_changed: bool, api_image_ref: str
) -> None:
    """Execute deploy/cloudrun/deploy.sh --deploy-only with stub gcloud and curl binaries."""
    bash = shutil.which("bash")
    if not bash:
        pytest.skip("bash is required to run deploy/cloudrun/deploy.sh")
    if sys.platform == "win32":
        probe = subprocess.run([bash, "-c", "true"], capture_output=True, text=True, check=False)
        if probe.returncode != 0:
            pytest.skip("POSIX bash is not available on this Windows host")

    repo_root = Path(__file__).resolve().parents[2]
    generated_dir = repo_root / "deploy" / "cloudrun" / ".generated"
    existed_before = generated_dir.exists()
    existing_entries = set(generated_dir.iterdir()) if existed_before else set()

    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    gcloud_log = tmp_path / "gcloud.log"
    state_dir = tmp_path / "state"
    state_dir.mkdir()

    stub_gcloud = bin_dir / "gcloud"
    stub_gcloud.write_text(
        """#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "$STUB_GCLOUD_LOG"

cmd_str="$*"
service=""
format=""
args=("$@")
for ((i=0; i<${#args[@]}; i++)); do
  case "${args[$i]}" in
    --format=*) format="${args[$i]#--format=}" ;;
    --format) format="${args[$((i+1))]}" ;;
  esac
done

if [ "${args[0]:-}" = "run" ] && [ "${args[1]:-}" = "deploy" ]; then
  service="${args[2]}"
  count_file="${STUB_STATE_DIR}/deploy_count_${service}"
  count=0
  if [ -f "$count_file" ]; then
    count="$(cat "$count_file")"
  fi
  count=$((count + 1))
  printf '%s' "$count" > "$count_file"
  touch "${STUB_STATE_DIR}/deployed_${service}"
  exit 0
fi

if [ "${args[0]:-}" = "run" ] && [ "${args[1]:-}" = "services" ] && [ "${args[2]:-}" = "update-traffic" ]; then
  exit 0
fi

if [ "${args[0]:-}" = "run" ] && [ "${args[1]:-}" = "revisions" ] && [ "${args[2]:-}" = "describe" ]; then
  case "$format" in
    *"status.conditions[?type='Ready'].status"*)
      echo "True"
      ;;
    *)
      echo "unexpected revision describe format: ${format} (${cmd_str})" >&2
      exit 1
      ;;
  esac
  exit 0
fi

if [ "${args[0]:-}" = "run" ] && [ "${args[1]:-}" = "services" ] && [ "${args[2]:-}" = "describe" ]; then
  service="${args[3]}"
  case "$format" in
    *"latestCreatedRevisionName"*)
      count_file="${STUB_STATE_DIR}/deploy_count_${service}"
      count=1
      if [ -f "$count_file" ]; then
        count="$(cat "$count_file")"
      fi
      printf '%s-%05d\n' "$service" "$count"
      ;;
    *"status.traffic[?tag="*)
      echo "https://canary-${service}.example.run.app"
      ;;
    *"status.traffic[?percent=="*)
      echo "${service}-00000"
      ;;
    *"status.url"*)
      if [ "${STUB_URLS_CHANGED}" = "true" ] && [ ! -f "${STUB_STATE_DIR}/deployed_${service}" ]; then
        echo "https://old-${service}.example.run.app"
      else
        echo "https://${service}.example.run.app"
      fi
      ;;
    *)
      echo "unexpected describe format: ${format} (${cmd_str})" >&2
      exit 1
      ;;
  esac
  exit 0
fi

echo "unexpected gcloud command: ${cmd_str}" >&2
exit 1
""",
        encoding="utf-8",
    )
    stub_gcloud.chmod(0o755)

    stub_curl = bin_dir / "curl"
    stub_curl.write_text("#!/usr/bin/env bash\nprintf '200'\n", encoding="utf-8")
    stub_curl.chmod(0o755)

    tag = f"smoke-{'changed' if urls_changed else 'unchanged'}"
    project = "test-project-123"
    region = "us-central1"
    web_digest = "sha256:" + "c" * 64
    web_image_ref = f"{region}-docker.pkg.dev/{project}/careersync/web@{web_digest}"
    expected_api_digest = api_image_ref.rsplit("@", 1)[1]

    env = os.environ.copy()
    env.update(
        {
            "PATH": f"{bin_dir}{os.pathsep}{env.get('PATH', '')}",
            "PROJECT": project,
            "REGION": region,
            "TAG": tag,
            "API_IMAGE_REF": api_image_ref,
            "WEB_IMAGE_REF": web_image_ref,
            "STUB_GCLOUD_LOG": str(gcloud_log),
            "STUB_STATE_DIR": str(state_dir),
            "STUB_URLS_CHANGED": "true" if urls_changed else "false",
        }
    )

    try:
        result = subprocess.run(
            [bash, "deploy/cloudrun/deploy.sh", "--deploy-only"],
            cwd=repo_root,
            env=env,
            capture_output=True,
            text=True,
            check=False,
        )
        assert result.returncode == 0, (
            f"deploy.sh failed (rc={result.returncode}):\n"
            f"STDOUT:\n{result.stdout}\nSTDERR:\n{result.stderr}"
        )

        gcloud_calls = gcloud_log.read_text(encoding="utf-8").splitlines()
        assert gcloud_calls, "expected stub gcloud to be invoked"
        for call in gcloud_calls:
            assert f"--project {project}" in call, f"gcloud call missing --project: {call}"

        update_calls = [c for c in gcloud_calls if c.startswith("run services update ")]
        assert not update_calls, f"unexpected ungated run services update calls: {update_calls}"

        revision_describe_calls = [
            c for c in gcloud_calls if c.startswith("run revisions describe ")
        ]
        assert revision_describe_calls, "expected run revisions describe calls"
        for call in revision_describe_calls:
            assert "status.conditions[?type='Ready'].status" in call, (
                f"revision readiness check must filter on type='Ready': {call}"
            )
            assert "status.conditions[0]" not in call, (
                f"revision readiness check must not poll index 0: {call}"
            )

        api_deploy_calls = [c for c in gcloud_calls if c.startswith("run deploy careersync-api ")]
        expected_api_deploys = 2 if urls_changed else 1
        assert len(api_deploy_calls) == expected_api_deploys, (
            f"expected {expected_api_deploys} gated API deploy call(s), got {api_deploy_calls}"
        )
        for call in api_deploy_calls:
            assert "--no-traffic" in call, f"API deploy call missing --no-traffic: {call}"
            assert "--max-instances 1" in call, f"API deploy call missing --max-instances 1: {call}"
        if urls_changed:
            assert "--tag apiurl" in api_deploy_calls[1], (
                f"URL-change API deploy should use distinct apiurl canary tag: {api_deploy_calls[1]}"
            )

        manifest_path = generated_dir / f"release-{tag}.json"
        checksum_path = generated_dir / f"release-{tag}.json.sha256"
        assert manifest_path.is_file(), f"missing manifest: {manifest_path}"
        assert checksum_path.is_file(), f"missing checksum: {checksum_path}"

        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        assert manifest["release_tag"] == tag
        assert manifest["project"] == project
        assert manifest["region"] == region
        assert manifest["services"]["api"] == {
            "service": "careersync-api",
            "image_tag": f"{api_image_ref.split('@', 1)[0]}:{tag}",
            "image_digest": expected_api_digest,
            "image_ref": api_image_ref,
            "revision": "careersync-api-00002" if urls_changed else "careersync-api-00001",
            "url": "https://careersync-api.example.run.app",
        }
        assert manifest["services"]["web"] == {
            "service": "careersync-web",
            "image_tag": f"{web_image_ref.split('@', 1)[0]}:{tag}",
            "image_digest": web_digest,
            "image_ref": web_image_ref,
            "revision": "careersync-web-00001",
            "url": "https://careersync-web.example.run.app",
        }

        expected_sha = hashlib.sha256(manifest_path.read_bytes()).hexdigest()
        checksum_line = checksum_path.read_text(encoding="utf-8").strip()
        assert checksum_line.split()[0] == expected_sha
        assert checksum_line.split()[-1] == manifest_path.name
        assert "Done." in result.stdout
        assert f"deploy/cloudrun/.generated/release-{tag}.json" in result.stdout
    finally:
        if generated_dir.exists():
            for entry in generated_dir.iterdir():
                if entry not in existing_entries:
                    if entry.is_dir():
                        shutil.rmtree(entry)
                    else:
                        entry.unlink()
            if not existed_before and not any(generated_dir.iterdir()):
                generated_dir.rmdir()
