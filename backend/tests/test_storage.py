import io
import os
import tempfile
from pathlib import Path
from unittest.mock import MagicMock, patch

import pytest

from app.config import settings
from app.core.storage import LocalFileStorage, get_local_directory, get_storage_client


@pytest.fixture(autouse=True)
def reset_storage_singleton():
    import app.core.storage as storage_mod

    storage_mod._storage_client = None
    yield
    storage_mod._storage_client = None


def test_get_storage_client_default():
    # Test that we get a local client by default
    with patch.object(settings, "STORAGE_BACKEND", "local"):
        client = get_storage_client()
        assert isinstance(client, LocalFileStorage)


def test_local_file_storage_lifecycle():
    with tempfile.TemporaryDirectory() as temp_root:
        storage = LocalFileStorage(base_path=temp_root)

        # 1. Test upload_fileobj
        content = b"hello local storage"
        fileobj = io.BytesIO(content)
        remote_path = "resumes/app_test1/resume.pdf"

        storage.upload_fileobj(fileobj, remote_path)

        # Check that file was written locally
        local_filepath = Path(temp_root) / remote_path
        assert local_filepath.exists()
        assert local_filepath.read_bytes() == content

        # 2. Test list_files
        files = storage.list_files("resumes/app_test1")
        assert len(files) == 1
        assert files[0] == remote_path

        # 3. Test download_file
        with tempfile.NamedTemporaryFile(delete=False) as tf:
            tf_path = tf.name

        try:
            storage.download_file(remote_path, tf_path)
            assert Path(tf_path).read_bytes() == content
        finally:
            if os.path.exists(tf_path):
                os.remove(tf_path)

        # 4. Test delete_file
        storage.delete_file(remote_path)
        assert not local_filepath.exists()
        assert len(storage.list_files("resumes/app_test1")) == 0


@patch("google.cloud.storage.Client")
def test_gcs_file_storage_lifecycle(mock_gcs_client_cls):
    from app.core.storage import GCSFileStorage

    mock_gcs_client = MagicMock()
    mock_gcs_client_cls.return_value = mock_gcs_client
    mock_bucket = MagicMock()
    mock_gcs_client.bucket.return_value = mock_bucket

    with (
        patch.object(settings, "STORAGE_BACKEND", "gcs"),
        patch.object(settings, "GCS_BUCKET_NAME", "my-test-bucket"),
    ):
        storage = GCSFileStorage()

        # 1. Test upload_fileobj
        content = b"hello gcs storage"
        fileobj = io.BytesIO(content)
        remote_path = "resumes/app_test2/resume.pdf"
        mock_blob = MagicMock()
        mock_bucket.blob.return_value = mock_blob

        storage.upload_fileobj(fileobj, remote_path, is_public=False)

        mock_bucket.blob.assert_called_with(remote_path)
        assert mock_blob.upload_from_file.called
        assert mock_blob.content_type == "application/pdf"

        # 2. Test list_files
        mock_item = MagicMock()
        mock_item.name = "resumes/app_test2/resume.pdf"
        mock_gcs_client.list_blobs.return_value = [mock_item]
        files = storage.list_files("resumes/app_test2/")
        assert files == ["resumes/app_test2/resume.pdf"]
        mock_gcs_client.list_blobs.assert_called_with("my-test-bucket", prefix="resumes/app_test2/")

        # 3. Test download_file
        with tempfile.NamedTemporaryFile(delete=False) as tf:
            tf_path = tf.name
        try:
            storage.download_file(remote_path, tf_path)
            mock_blob.download_to_filename.assert_called_with(tf_path)
        finally:
            if os.path.exists(tf_path):
                os.remove(tf_path)

        # 4. Test delete_file
        storage.delete_file(remote_path)
        mock_blob.delete.assert_called_once()


def test_local_upload_rejects_parent_traversal_and_leaves_parent_untouched(tmp_path):
    """A direct storage test: the confinement check must run before any write."""
    root = tmp_path / "storage"
    root.mkdir()
    outside = tmp_path / "escape.txt"
    outside.write_text("untouched")
    storage = LocalFileStorage(base_path=str(root))

    with pytest.raises(ValueError, match="Path traversal detected"):
        storage.upload_fileobj(io.BytesIO(b"escaped"), "../escape.txt")

    assert outside.read_text() == "untouched"
    assert not (root / "escape.txt").exists()


@patch("google.cloud.storage.Client")
def test_gcs_upload_uses_exact_key_and_guessed_content_type(mock_gcs_client_cls):
    from app.core.storage import GCSFileStorage

    bucket = MagicMock()
    mock_gcs_client_cls.return_value.bucket.return_value = bucket
    blob = MagicMock()
    bucket.blob.return_value = blob

    with (
        patch.object(settings, "STORAGE_BACKEND", "gcs"),
        patch.object(settings, "GCS_BUCKET_NAME", "my-test-bucket"),
    ):
        storage = GCSFileStorage()
        key = "avatars/17/me.png"
        payload = b"png-bytes"
        assert storage.upload_fileobj(io.BytesIO(payload), key) == key

    bucket.blob.assert_called_once_with(key)
    assert blob.content_type == "image/png"
    assert blob.upload_from_file.call_args.args[0].read() == payload


@patch("google.cloud.storage.Client")
def test_get_local_directory_gcs(mock_gcs_client_cls):
    from app.core.storage import GCSFileStorage

    mock_gcs_client = MagicMock()
    mock_gcs_client_cls.return_value = mock_gcs_client
    mock_bucket = MagicMock()
    mock_gcs_client.bucket.return_value = mock_bucket

    # Mock listing files
    mock_item1 = MagicMock()
    mock_item1.name = "resumes/app_test3/resume.pdf"
    mock_item2 = MagicMock()
    mock_item2.name = "resumes/app_test3/metadata.json"
    mock_gcs_client.list_blobs.return_value = [mock_item1, mock_item2]

    # Track downloaded files
    downloaded = []

    def mock_download(remote_path, local_path):
        downloaded.append((remote_path, local_path))
        with open(local_path, "wb") as f:
            f.write(b"content")

    with (
        patch.object(settings, "STORAGE_BACKEND", "gcs"),
        patch.object(settings, "GCS_BUCKET_NAME", "my-test-bucket"),
        patch.object(
            GCSFileStorage,
            "download_file",
            autospec=True,
            side_effect=lambda self, remote, local: mock_download(remote, local),
        ),
    ):
        with get_local_directory("app_test3") as local_dir:
            assert Path(local_dir).exists()
            assert (Path(local_dir) / "resume.pdf").exists()
            assert (Path(local_dir) / "metadata.json").exists()
            assert len(downloaded) == 2
            assert downloaded[0][0] == "resumes/app_test3/resume.pdf"
            assert downloaded[1][0] == "resumes/app_test3/metadata.json"

        # Verify that temp folder was cleaned up on exit
        assert not Path(local_dir).exists()


def test_no_duplicate_storage_path_helpers():
    import app.core.storage as storage_mod
    import app.routers.deps as deps_mod
    import app.routers.misc as misc_mod

    for mod in (storage_mod, deps_mod, misc_mod):
        for attr in ("_get_repo_root", "_resolve_storage_path", "_resolve_storage_path_root"):
            assert not hasattr(mod, attr), f"{mod.__name__} should not define {attr}"


def test_storage_path_resolution_relative_consistency(tmp_path, monkeypatch):
    import subprocess
    import sys

    import app.routers.deps as deps_mod
    import app.routers.misc as misc_mod
    from app.config import get_repo_root, resolve_storage_path

    repo_root = get_repo_root()
    assert (repo_root / "backend").is_dir()
    assert resolve_storage_path("./data/raw_files") == (repo_root / "data" / "raw_files").resolve()
    assert deps_mod.resolve_storage_path is resolve_storage_path
    assert deps_mod.DATA_ROOT == resolve_storage_path(settings.FILE_STORAGE_PATH)

    target_dir = (tmp_path / "rel_storage").resolve()
    avatar_file = target_dir / "avatars" / "1" / "avatar.png"
    avatar_file.parent.mkdir(parents=True)
    avatar_file.write_bytes(b"\x89PNG\r\n\x1a\nfakepng")

    try:
        rel_path = os.path.relpath(target_dir, repo_root)
    except ValueError:
        # On Windows tmp_path can live on a different drive than the repo;
        # a relative path cannot cross drives.
        pytest.skip("temp directory and repository are on different drives")
    assert not Path(rel_path).is_absolute()

    assert resolve_storage_path(rel_path) == target_dir
    assert LocalFileStorage(base_path=rel_path).base_path == target_dir

    monkeypatch.setattr(settings, "STORAGE_BACKEND", "local")
    monkeypatch.setattr(settings, "FILE_STORAGE_PATH", rel_path)
    assert LocalFileStorage().base_path == target_dir

    response = misc_mod.serve_static_file("avatars/1/avatar.png", current_user=object())
    assert Path(response.path).resolve() == avatar_file

    # Verify fresh module startup (config + deps.DATA_ROOT) resolves relative FILE_STORAGE_PATH
    # under the repository root without mutating in-process module globals.
    env = os.environ.copy()
    env["FILE_STORAGE_PATH"] = rel_path
    env.setdefault("CI_SKIP_DB_VALIDATION", "true")
    env.setdefault("SECRET_KEY", "test_secret_key_at_least_32_characters_long_for_signing_jwt")
    proc = subprocess.run(
        [
            sys.executable,
            "-c",
            "from app.config import settings; from app.routers.deps import DATA_ROOT; "
            "print(settings.FILE_STORAGE_PATH); print(DATA_ROOT)",
        ],
        cwd=str(repo_root / "backend"),
        env=env,
        capture_output=True,
        text=True,
        check=True,
    )
    lines = [line.strip() for line in proc.stdout.strip().splitlines()]
    assert Path(lines[-2]).resolve() == target_dir
    assert Path(lines[-1]).resolve() == target_dir


def test_storage_path_resolution_absolute_consistency(tmp_path, monkeypatch):
    import subprocess
    import sys

    import app.routers.deps as deps_mod
    import app.routers.misc as misc_mod
    from app.config import get_repo_root, resolve_storage_path

    repo_root = get_repo_root()
    target_dir = (tmp_path / "abs_storage").resolve()
    avatar_file = target_dir / "avatars" / "2" / "avatar.png"
    avatar_file.parent.mkdir(parents=True)
    avatar_file.write_bytes(b"\x89PNG\r\n\x1a\nfakepng")

    abs_path = str(target_dir)
    assert resolve_storage_path(abs_path) == target_dir
    assert LocalFileStorage(base_path=abs_path).base_path == target_dir
    assert deps_mod.resolve_storage_path is resolve_storage_path

    monkeypatch.setattr(settings, "STORAGE_BACKEND", "local")
    monkeypatch.setattr(settings, "FILE_STORAGE_PATH", abs_path)
    assert LocalFileStorage().base_path == target_dir

    response = misc_mod.serve_static_file("avatars/2/avatar.png", current_user=object())
    assert Path(response.path).resolve() == avatar_file

    env = os.environ.copy()
    env["FILE_STORAGE_PATH"] = abs_path
    env.setdefault("CI_SKIP_DB_VALIDATION", "true")
    env.setdefault("SECRET_KEY", "test_secret_key_at_least_32_characters_long_for_signing_jwt")
    proc = subprocess.run(
        [
            sys.executable,
            "-c",
            "from app.config import settings; from app.routers.deps import DATA_ROOT; "
            "print(settings.FILE_STORAGE_PATH); print(DATA_ROOT)",
        ],
        cwd=str(repo_root / "backend"),
        env=env,
        capture_output=True,
        text=True,
        check=True,
    )
    lines = [line.strip() for line in proc.stdout.strip().splitlines()]
    assert Path(lines[-2]).resolve() == target_dir
    assert Path(lines[-1]).resolve() == target_dir


def _make_gcs_storage_double(monkeypatch, *, clock=None, existing_keys=None):
    """Build a GCSFileStorage backed by fake bucket/blob/credentials with call counters."""
    import google.auth as google_auth
    from google.auth.transport import requests as google_requests

    from app.core import storage as storage_mod

    counts = {
        "exists": 0,
        "default": 0,
        "refresh": 0,
        "request_init": 0,
        "generate_signed_url": 0,
    }
    present = set(existing_keys if existing_keys is not None else ())
    sign_seq = [0]

    class FakeCreds:
        service_account_email = "svc@example.iam.gserviceaccount.com"

        def __init__(self):
            self.token = None
            self.expired = False
            self.refresh_requests = []

        def refresh(self, request):
            counts["refresh"] += 1
            self.refresh_requests.append(request)
            self.token = f"tok-{counts['refresh']}"
            self.expired = False

    creds = FakeCreds()

    class FakeRequest:
        def __init__(self):
            counts["request_init"] += 1

    class FakeBlob:
        def __init__(self, path):
            self.path = path
            self.content_type = None

        def exists(self):
            counts["exists"] += 1
            return self.path in present

        def generate_signed_url(self, **kwargs):
            counts["generate_signed_url"] += 1
            sign_seq[0] += 1
            return (
                f"https://signed.example/{self.path}"
                f"?v={sign_seq[0]}&tok={kwargs['access_token']}"
                f"&exp={int(kwargs['expiration'].total_seconds())}"
            )

        def upload_from_filename(self, local_path):
            present.add(self.path)

        def upload_from_file(self, fileobj):
            present.add(self.path)

        def delete(self):
            present.discard(self.path)

    class FakeBucket:
        def blob(self, path):
            return FakeBlob(path)

    def fake_default():
        counts["default"] += 1
        return creds, "proj"

    monkeypatch.setattr(google_auth, "default", fake_default)
    monkeypatch.setattr(google_requests, "Request", FakeRequest)
    if clock is not None:
        monkeypatch.setattr(storage_mod.time, "monotonic", clock)

    gcs = storage_mod.GCSFileStorage.__new__(storage_mod.GCSFileStorage)
    gcs.bucket_name = "test-bucket"
    gcs.bucket = FakeBucket()
    return gcs, creds, counts, present


def test_gcs_signed_url_reuses_credentials_across_distinct_keys(monkeypatch):
    gcs, creds, counts, _ = _make_gcs_storage_double(
        monkeypatch,
        existing_keys={"avatars/1/me.jpg", "resumes/1/cv.pdf"},
    )

    url1 = gcs.signed_url("avatars/1/me.jpg", expires_in=900)
    url2 = gcs.signed_url("resumes/1/cv.pdf", expires_in=900)

    assert url1 is not None and "avatars/1/me.jpg" in url1
    assert url2 is not None and "resumes/1/cv.pdf" in url2
    assert counts["default"] == 1
    assert counts["refresh"] == 1
    assert counts["request_init"] == 1
    assert counts["exists"] == 2
    assert counts["generate_signed_url"] == 2
    assert creds.token == "tok-1"


def test_gcs_signed_url_refreshes_credentials_only_when_expired(monkeypatch):
    now = [1000.0]
    gcs, creds, counts, _ = _make_gcs_storage_double(
        monkeypatch,
        clock=lambda: now[0],
        existing_keys={"avatars/1/me.jpg", "avatars/2/me.jpg"},
    )

    url1 = gcs.signed_url("avatars/1/me.jpg", expires_in=900)
    assert "tok-1" in url1
    assert counts["default"] == 1
    assert counts["refresh"] == 1
    assert counts["request_init"] == 1

    # Simulate credential expiry before signing a cold key
    creds.expired = True
    url2 = gcs.signed_url("avatars/2/me.jpg", expires_in=900)
    assert "tok-2" in url2
    assert counts["default"] == 1
    assert counts["refresh"] == 2
    # Same Request transport instance is reused across refreshes
    assert counts["request_init"] == 1
    assert creds.refresh_requests[0] is creds.refresh_requests[1]


def test_gcs_signed_url_cache_hit_and_ttl_expiry(monkeypatch):
    now = [100.0]
    gcs, _, counts, _ = _make_gcs_storage_double(
        monkeypatch,
        clock=lambda: now[0],
        existing_keys={"avatars/1/me.jpg"},
    )

    # expires_in=900 -> TTL = min(300, 840) = 300s
    url_initial = gcs.signed_url("avatars/1/me.jpg", expires_in=900)
    assert url_initial is not None

    # Still valid at t=399.9s (299.9s elapsed < 300s TTL)
    now[0] = 399.9
    url_cached = gcs.signed_url("avatars/1/me.jpg", expires_in=900)
    assert url_cached == url_initial
    assert counts["exists"] == 1
    assert counts["generate_signed_url"] == 1

    # Expired at t=400.0s (300.0s elapsed >= 300s TTL)
    now[0] = 400.0
    url_refreshed = gcs.signed_url("avatars/1/me.jpg", expires_in=900)
    assert url_refreshed != url_initial
    assert counts["exists"] == 2
    assert counts["generate_signed_url"] == 2
    # Credentials were still valid and reused
    assert counts["default"] == 1
    assert counts["refresh"] == 1


def test_gcs_signed_url_never_caches_missing_objects_or_short_ttls(monkeypatch):
    now = [50.0]
    gcs, _, counts, present = _make_gcs_storage_double(
        monkeypatch,
        clock=lambda: now[0],
        existing_keys={"short/file.pdf"},
    )

    # Missing object returns None and is never cached
    assert gcs.signed_url("avatars/missing.jpg", expires_in=900) is None
    assert gcs.signed_url("avatars/missing.jpg", expires_in=900) is None
    assert counts["exists"] == 2
    assert counts["generate_signed_url"] == 0

    # Once object exists, signing succeeds immediately
    present.add("avatars/missing.jpg")
    assert gcs.signed_url("avatars/missing.jpg", expires_in=900) is not None
    assert counts["exists"] == 3
    assert counts["generate_signed_url"] == 1

    # expires_in <= 60 produces TTL 0 and is not cached
    u1 = gcs.signed_url("short/file.pdf", expires_in=60)
    u2 = gcs.signed_url("short/file.pdf", expires_in=60)
    assert u1 != u2
    assert counts["generate_signed_url"] == 3


def test_gcs_signed_url_invalidated_on_upload_and_delete(monkeypatch, tmp_path):
    now = [200.0]
    gcs, _, counts, _ = _make_gcs_storage_double(
        monkeypatch,
        clock=lambda: now[0],
        existing_keys={"avatars/1/me.jpg", "resumes/1/cv.pdf"},
    )

    # Populate cache for both keys (including multiple expires_in values for avatars/1/me.jpg)
    avatar_900_v1 = gcs.signed_url("avatars/1/me.jpg", expires_in=900)
    avatar_600_v1 = gcs.signed_url("avatars/1/me.jpg", expires_in=600)
    resume_v1 = gcs.signed_url("resumes/1/cv.pdf", expires_in=900)

    # 1. upload_fileobj invalidates all cached TTL variants for that remote_path only
    gcs.upload_fileobj(io.BytesIO(b"new-avatar"), "avatars/1/me.jpg")
    avatar_900_v2 = gcs.signed_url("avatars/1/me.jpg", expires_in=900)
    avatar_600_v2 = gcs.signed_url("avatars/1/me.jpg", expires_in=600)
    assert avatar_900_v2 != avatar_900_v1
    assert avatar_600_v2 != avatar_600_v1
    # Unrelated key remains cached
    before_resume_calls = counts["generate_signed_url"]
    assert gcs.signed_url("resumes/1/cv.pdf", expires_in=900) == resume_v1
    assert counts["generate_signed_url"] == before_resume_calls

    # 2. upload_file invalidates the uploaded key
    local_file = tmp_path / "avatar.jpg"
    local_file.write_bytes(b"disk-avatar")
    gcs.upload_file(str(local_file), "avatars/1/me.jpg")
    avatar_900_v3 = gcs.signed_url("avatars/1/me.jpg", expires_in=900)
    assert avatar_900_v3 != avatar_900_v2

    # 3. delete_file invalidates the deleted key so subsequent signed_url sees missing object
    gcs.delete_file("avatars/1/me.jpg")
    assert gcs.signed_url("avatars/1/me.jpg", expires_in=900) is None


def test_gcs_signed_url_cache_evicts_oldest_when_bounded(monkeypatch):
    now = [10.0]
    gcs, _, counts, _ = _make_gcs_storage_double(
        monkeypatch,
        clock=lambda: now[0],
        existing_keys={"k1", "k2", "k3"},
    )
    monkeypatch.setattr(gcs, "_SIGNED_URL_CACHE_MAX_ENTRIES", 2)

    u1 = gcs.signed_url("k1", expires_in=900)
    u2 = gcs.signed_url("k2", expires_in=900)
    # Touch k1 so k2 becomes least-recently-used
    assert gcs.signed_url("k1", expires_in=900) == u1
    # Inserting k3 evicts k2
    _ = gcs.signed_url("k3", expires_in=900)
    assert counts["generate_signed_url"] == 3

    # k1 is still cached; k2 was evicted and must re-sign
    assert gcs.signed_url("k1", expires_in=900) == u1
    assert counts["generate_signed_url"] == 3
    u2_again = gcs.signed_url("k2", expires_in=900)
    assert u2_again != u2
    assert counts["generate_signed_url"] == 4


def test_gcs_signed_url_regression_zero_network_hops_on_repeat_calls(monkeypatch):
    """Regression: repeated signed_url/get_file_url calls drop from 3 network hops to 0."""
    now = [500.0]
    gcs, _, counts, _ = _make_gcs_storage_double(
        monkeypatch,
        clock=lambda: now[0],
        existing_keys={"avatars/42/me.jpg"},
    )

    first = gcs.get_file_url("avatars/42/me.jpg", expires_in=900)
    assert first is not None
    assert counts["exists"] == 1
    assert counts["default"] == 1
    assert counts["refresh"] == 1
    assert counts["generate_signed_url"] == 1

    # 10 repeated requests within TTL must execute zero network hops
    for step in range(1, 11):
        now[0] = 500.0 + step * 10
        assert gcs.signed_url("avatars/42/me.jpg", expires_in=900) == first
        assert gcs.get_file_url("avatars/42/me.jpg", expires_in=900) == first

    assert counts["exists"] == 1
    assert counts["default"] == 1
    assert counts["refresh"] == 1
    assert counts["generate_signed_url"] == 1
