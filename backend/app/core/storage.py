import logging
import os
import shutil
import threading
import time
from collections import OrderedDict
from pathlib import Path
from typing import Any

from ..config import resolve_storage_path, settings
from .interfaces import FileStorage

logger = logging.getLogger(__name__)
_CACHE_INIT_LOCK = threading.Lock()


class StorageObjectTooLarge(Exception):
    """Raised by ``read_bytes_limited`` when an object exceeds the byte budget."""


class LocalFileStorage(FileStorage):
    """Local filesystem implementation of FileStorage."""

    def __init__(self, base_path: str = None):
        if base_path is not None:
            self.base_path = resolve_storage_path(base_path)
        else:
            self.base_path = resolve_storage_path(settings.FILE_STORAGE_PATH)
        self.base_path.mkdir(parents=True, exist_ok=True)

    def _get_absolute_path(self, path: str) -> Path:
        # Convert remote/relative key to a local absolute path. ``relative_to`` is
        # component-aware: a string startswith check would accept a sibling whose
        # name merely begins with the root (``/data/raw_files_evil`` for
        # ``/data/raw_files``).
        abs_path = Path(self.base_path / path).resolve()
        try:
            abs_path.relative_to(self.base_path)
        except ValueError:
            raise ValueError(f"Path traversal detected: {path}")
        return abs_path

    def upload_file(self, local_path: str, remote_path: str, is_public: bool = False) -> str:
        dest_path = self._get_absolute_path(remote_path)
        dest_path.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(local_path, dest_path)
        return remote_path

    def upload_fileobj(self, fileobj, remote_path: str, is_public: bool = False) -> str:
        dest_path = self._get_absolute_path(remote_path)
        dest_path.parent.mkdir(parents=True, exist_ok=True)
        # Handle file upload objects
        if hasattr(fileobj, "seek"):
            fileobj.seek(0)

        with open(dest_path, "wb") as f:
            if hasattr(fileobj, "read"):
                # Handle standard file-like object or Starlette UploadFile
                content = fileobj.read()
                if isinstance(content, str):
                    content = content.encode("utf-8")
                f.write(content)
            else:
                f.write(fileobj)
        return remote_path

    def download_file(self, remote_path: str, local_path: str) -> None:
        src_path = self._get_absolute_path(remote_path)
        if not src_path.exists():
            raise FileNotFoundError(f"File not found in local storage: {remote_path}")
        Path(local_path).parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src_path, local_path)

    def delete_file(self, remote_path: str) -> None:
        file_path = self._get_absolute_path(remote_path)
        if file_path.exists() and file_path.is_file():
            file_path.unlink()

    def read_bytes(self, remote_path: str):
        path = self._get_absolute_path(remote_path)
        if not path.exists() or not path.is_file():
            return None
        return path.read_bytes()

    def read_bytes_limited(self, remote_path: str, max_bytes: int):
        """Read an object only when its size is within ``max_bytes``."""
        path = self._get_absolute_path(remote_path)
        if not path.exists() or not path.is_file():
            return None
        if path.stat().st_size > max_bytes:
            raise StorageObjectTooLarge(remote_path)
        return path.read_bytes()

    def healthcheck(self):
        """Verify the storage path exists and can be written to right now."""
        path = self.base_path
        try:
            if not path.exists():
                logger.warning("Local storage healthcheck failed: missing path %s", path)
                return False, "storage unavailable"
            probe = path / ".health-probe"
            probe.write_text("ok", encoding="utf-8")
            probe.unlink(missing_ok=True)
            mounted = os.path.ismount(path)
            # A path under the gcsfuse mount that is no longer a mountpoint is
            # container-local storage: writable, but everything is lost on restart.
            logger.debug(
                "Local storage healthcheck ok: %s (%s)",
                path,
                "mountpoint" if mounted else "plain directory",
            )
            return True, "ok"
        except Exception as exc:  # noqa: BLE001
            logger.error("Local storage healthcheck failed for %s: %s", path, exc)
            return False, "storage unavailable"

    def get_file_url(self, remote_path: str, expires_in: int = 900) -> str:
        # For local backend, return file URL or absolute path string
        # Since it's a web API, we can route it through /static or return the key
        return f"/static/{remote_path}"

    def list_files(self, prefix: str) -> list[str]:
        target_dir = self._get_absolute_path(prefix)
        if not target_dir.exists():
            return []

        files = []
        if target_dir.is_file():
            # If the path matches exactly a file
            return [prefix]

        for root, _, filenames in os.walk(target_dir):
            for filename in filenames:
                full_path = Path(root) / filename
                rel_path = full_path.relative_to(self.base_path)
                files.append(str(rel_path).replace("\\", "/"))
        return files


class GCSFileStorage(FileStorage):
    """Google Cloud Storage (GCS) implementation of FileStorage."""

    _SIGNED_URL_CACHE_MAX_ENTRIES = 1024

    def __init__(self):
        try:
            from google.cloud import storage as gcs
        except ImportError:
            raise ImportError(
                "google-cloud-storage is required for GCS storage backend. "
                "Install it using 'pip install google-cloud-storage'."
            )

        self.bucket_name = settings.GCS_BUCKET_NAME
        client_kwargs = {}
        if settings.GCS_PROJECT_ID:
            client_kwargs["project"] = settings.GCS_PROJECT_ID

        self.gcs_client = gcs.Client(**client_kwargs)
        self.bucket = self.gcs_client.bucket(self.bucket_name)
        self._ensure_cache_state()

    def _ensure_cache_state(self) -> None:
        """Lazily initialize cache and lock state (supports __new__-based test instances)."""
        if getattr(self, "_cache_lock", None) is not None:
            return
        with _CACHE_INIT_LOCK:
            if getattr(self, "_cache_lock", None) is None:
                self._cache_lock = threading.Lock()
            if getattr(self, "_signed_url_cache", None) is None:
                self._signed_url_cache: OrderedDict[tuple[int, str, int], tuple[str, float]] = (
                    OrderedDict()
                )
            if not hasattr(self, "_signing_creds"):
                self._signing_creds: Any = None
            if not hasattr(self, "_auth_request"):
                self._auth_request: Any = None

    def _get_signing_credentials(self) -> Any:
        """Return cached default credentials, refreshing only when missing a token or expired."""
        from google import auth as google_auth
        from google.auth.transport import requests as google_requests

        self._ensure_cache_state()
        with self._cache_lock:
            creds = self._signing_creds
            auth_request = self._auth_request

        if creds is None:
            creds, _ = google_auth.default()
            with self._cache_lock:
                if self._signing_creds is None:
                    self._signing_creds = creds
                else:
                    creds = self._signing_creds

        needs_refresh = not getattr(creds, "token", None) or bool(getattr(creds, "expired", False))
        if needs_refresh:
            if auth_request is None:
                auth_request = google_requests.Request()
                with self._cache_lock:
                    if self._auth_request is None:
                        self._auth_request = auth_request
                    else:
                        auth_request = self._auth_request
            creds.refresh(auth_request)

        return creds

    def _get_cached_signed_url(self, cache_key: tuple[int, str, int]) -> str | None:
        self._ensure_cache_state()
        now = time.monotonic()
        with self._cache_lock:
            entry = self._signed_url_cache.get(cache_key)
            if entry is None:
                return None
            url, deadline = entry
            if now < deadline:
                self._signed_url_cache.move_to_end(cache_key)
                return url
            del self._signed_url_cache[cache_key]
            return None

    def _set_cached_signed_url(
        self,
        cache_key: tuple[int, str, int],
        url: str,
        expires_in: int,
    ) -> None:
        ttl = min(expires_in // 3, max(0, expires_in - 60))
        if ttl <= 0:
            return
        self._ensure_cache_state()
        deadline = time.monotonic() + ttl
        with self._cache_lock:
            self._signed_url_cache[cache_key] = (url, deadline)
            self._signed_url_cache.move_to_end(cache_key)
            while len(self._signed_url_cache) > self._SIGNED_URL_CACHE_MAX_ENTRIES:
                self._signed_url_cache.popitem(last=False)

    def _invalidate_signed_url(self, remote_path: str) -> None:
        self._ensure_cache_state()
        with self._cache_lock:
            stale_keys = [key for key in self._signed_url_cache if key[1] == remote_path]
            for key in stale_keys:
                del self._signed_url_cache[key]

    def upload_file(self, local_path: str, remote_path: str, is_public: bool = False) -> str:
        import mimetypes

        blob = self.bucket.blob(remote_path)
        content_type, _ = mimetypes.guess_type(remote_path)
        if content_type:
            blob.content_type = content_type

        try:
            blob.upload_from_filename(local_path)
            self._invalidate_signed_url(remote_path)
            if is_public:
                try:
                    blob.make_public()
                except Exception as acl_err:
                    logger.info(f"GCS make_public skipped or failed: {acl_err}")
            return remote_path
        except Exception as e:
            logger.error(f"GCS upload_file error: {e}")
            raise

    def upload_fileobj(self, fileobj, remote_path: str, is_public: bool = False) -> str:
        import io
        import mimetypes

        blob = self.bucket.blob(remote_path)
        content_type, _ = mimetypes.guess_type(remote_path)
        if content_type:
            blob.content_type = content_type

        try:
            if hasattr(fileobj, "seek"):
                fileobj.seek(0)
            file_bytes = fileobj.read()
        except Exception as read_err:
            logger.warning(f"Could not read fileobj into memory: {read_err}")
            file_bytes = None

        try:
            if file_bytes is not None:
                blob.upload_from_file(io.BytesIO(file_bytes))
            else:
                blob.upload_from_file(fileobj)
            self._invalidate_signed_url(remote_path)

            if is_public:
                try:
                    blob.make_public()
                except Exception as acl_err:
                    logger.info(f"GCS make_public skipped or failed: {acl_err}")
            return remote_path
        except Exception as e:
            logger.error(f"GCS upload_fileobj error: {e}")
            raise

    def download_file(self, remote_path: str, local_path: str) -> None:
        Path(local_path).parent.mkdir(parents=True, exist_ok=True)
        try:
            blob = self.bucket.blob(remote_path)
            blob.download_to_filename(local_path)
        except Exception as e:
            logger.error(f"GCS download_file error: {e}")
            raise

    def delete_file(self, remote_path: str) -> None:
        try:
            blob = self.bucket.blob(remote_path)
            blob.delete()
            self._invalidate_signed_url(remote_path)
        except Exception as e:
            logger.error(f"GCS delete_file error: {e}")
            raise

    def get_file_url(self, remote_path: str, expires_in: int = 900) -> str:
        """Short-lived signed URL via the same explicit credentials as ``signed_url``.

        Resume objects are private: falling back to a public bucket URL when
        signing fails would hand out a direct object path that must never be
        public. Signing failures therefore surface as ``None`` (or a raised
        error), never as a URL (H9).
        """
        return self.signed_url(remote_path, expires_in=expires_in)

    def read_bytes(self, remote_path: str):
        from google.cloud.exceptions import NotFound

        try:
            return self.bucket.blob(remote_path).download_as_bytes()
        except NotFound:
            return None
        except Exception as exc:  # noqa: BLE001
            logger.error("GCS read_bytes failed for %s: %s", remote_path, exc)
            return None

    def read_bytes_limited(self, remote_path: str, max_bytes: int):
        """Read an object without downloading more than ``max_bytes`` into memory."""
        from google.cloud.exceptions import NotFound

        try:
            blob = self.bucket.blob(remote_path)
            blob.reload()
            if blob.size is not None and blob.size > max_bytes:
                raise StorageObjectTooLarge(remote_path)
            if blob.size is None:
                # Unknown size: request one extra byte so an oversized object is detected.
                data = blob.download_as_bytes(start=0, end=max_bytes)
            else:
                data = blob.download_as_bytes()
            if len(data) > max_bytes:
                raise StorageObjectTooLarge(remote_path)
            return data
        except NotFound:
            return None
        except StorageObjectTooLarge:
            raise
        except Exception as exc:  # noqa: BLE001
            logger.error("GCS read_bytes_limited failed for %s: %s", remote_path, exc)
            return None

    def healthcheck(self):
        """Verify the bucket is readable with the current credentials.

        Uses a one-object listing rather than bucket metadata: the runtime
        account holds object permissions, not storage.buckets.get, and a probe
        that needs a permission the app never uses would report a healthy
        deployment as broken.
        """
        try:
            next(iter(self.bucket.list_blobs(max_results=1)), None)
            logger.debug("GCS storage healthcheck ok: bucket %s readable", self.bucket_name)
            return True, "ok"
        except Exception as exc:  # noqa: BLE001
            logger.error(
                "GCS storage healthcheck failed for bucket %s: %s",
                self.bucket_name,
                exc,
            )
            return False, "storage unavailable"

    def signed_url(self, remote_path: str, expires_in: int = 900) -> str | None:
        """Short-lived direct URL, or None when the object is missing or signing fails."""
        from datetime import timedelta

        cache_key = (id(self.bucket), remote_path, expires_in)
        cached = self._get_cached_signed_url(cache_key)
        if cached is not None:
            return cached

        blob = self.bucket.blob(remote_path)
        try:
            if not blob.exists():
                return None
            # Workload/service-account credentials from the metadata server carry
            # a token but no private key, so the signature has to come from the
            # IAM SignBlob API: pass the identity and its access token explicitly.
            creds = self._get_signing_credentials()
            sa_email = getattr(creds, "service_account_email", None)
            url = blob.generate_signed_url(
                expiration=timedelta(seconds=expires_in),
                version="v4",
                service_account_email=sa_email,
                access_token=creds.token,
            )
        except Exception as exc:  # noqa: BLE001
            logger.info("signed URL unavailable for %s: %s", remote_path, exc)
            return None

        if url:
            self._set_cached_signed_url(cache_key, url, expires_in)
        return url

    def list_files(self, prefix: str) -> list[str]:
        try:
            blobs = self.gcs_client.list_blobs(self.bucket_name, prefix=prefix)
            return [b.name for b in blobs if not b.name.endswith("/")]
        except Exception as e:
            logger.error(f"GCS list_files error: {e}")
            raise


_storage_client: FileStorage | None = None


def get_storage_client() -> FileStorage:
    """Return the configured active storage client (process-wide Singleton).

    The singleton is shared by request handlers and bounded export/parse worker
    threads. Backends must tolerate concurrent reads: LocalFileStorage performs
    per-call stat/read, while GCSFileStorage relies on the thread-safe GCS client
    and guards its signed-URL cache with ``_cache_lock``.
    """
    global _storage_client
    if _storage_client is None:
        backend = (settings.STORAGE_BACKEND or "local").lower()
        if backend == "gcs":
            logger.info("Initializing GCS File Storage client")
            _storage_client = GCSFileStorage()
        else:
            logger.info("Initializing Local File Storage client")
            _storage_client = LocalFileStorage()
    return _storage_client


import tempfile
from contextlib import contextmanager


@contextmanager
def get_local_directory(applicant_id: str):
    """
    Context manager that yields a local directory path containing the applicant's files.
    If storage backend is GCS, it downloads files to a temporary directory and cleans it up on exit.
    If local, it returns the local directory path.
    """
    storage = get_storage_client()
    base_data_root = resolve_storage_path(settings.FILE_STORAGE_PATH)
    backend = (settings.STORAGE_BACKEND or "local").lower()

    if backend == "gcs":
        with tempfile.TemporaryDirectory() as temp_dir:
            prefix = f"resumes/{applicant_id}/"
            logger.info(
                f"Downloading files from {backend.upper()} prefix {prefix} to temporary local directory {temp_dir}"
            )
            try:
                files = storage.list_files(prefix)
                for f in files:
                    filename = os.path.basename(f)
                    if filename:
                        dest = os.path.join(temp_dir, filename)
                        storage.download_file(f, dest)
            except Exception as e:
                logger.error(
                    f"Failed to download files from {backend.upper()} for applicant {applicant_id}: {e}"
                )
            yield temp_dir
    else:
        # Check resumes/app_id path format, then fallback to legacy app_id path format
        new_path = base_data_root / "resumes" / applicant_id
        legacy_path = base_data_root / applicant_id
        if new_path.exists():
            yield str(new_path)
        elif legacy_path.exists():
            yield str(legacy_path)
        else:
            yield str(new_path)
