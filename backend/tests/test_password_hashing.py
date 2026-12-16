"""Unit tests for direct bcrypt password hashing in app.auth."""

import sys
from pathlib import Path

import bcrypt
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.auth import OAUTH_PASSWORD_SENTINEL, get_password_hash, verify_password


def test_get_password_hash_format_and_verification():
    hashed = get_password_hash("s3cur3-passw0rd!")
    assert hashed.startswith("$2b$12$")
    assert verify_password("s3cur3-passw0rd!", hashed) is True
    assert verify_password("wrong-password", hashed) is False


def test_verify_password_accepts_existing_bcrypt_2b_hash():
    # Pre-generated $2b$12$ hash (identical format to passlib + bcrypt 3.2.2).
    legacy_hash = bcrypt.hashpw(b"legacy-user-pass", bcrypt.gensalt(rounds=12)).decode("utf-8")
    assert legacy_hash.startswith("$2b$12$")
    assert verify_password("legacy-user-pass", legacy_hash) is True
    assert verify_password("not-legacy-user-pass", legacy_hash) is False


def test_password_over_72_utf8_bytes_truncates_compatibly():
    prefix_72 = "a" * 72
    long_password = prefix_72 + "extra-suffix-beyond-72-bytes"

    hashed = get_password_hash(long_password)
    assert hashed.startswith("$2b$12$")
    # Same long password verifies without raising ValueError.
    assert verify_password(long_password, hashed) is True
    # Matches the 72-byte prefix (same truncation semantics as legacy bcrypt/passlib).
    assert verify_password(prefix_72, hashed) is True
    # Different suffix after byte 72 also matches the same 72-byte prefix.
    assert verify_password(prefix_72 + "different-suffix", hashed) is True
    # Difference inside the first 72 bytes fails verification.
    assert verify_password("b" + "a" * 71, hashed) is False


def test_multibyte_unicode_password_straddling_72_byte_boundary():
    # 70 ASCII bytes + 4-byte emoji = 74 UTF-8 bytes (straddles byte 72).
    pw = "x" * 70 + "\U0001f680"
    assert len(pw.encode("utf-8")) == 74

    hashed = get_password_hash(pw)
    assert hashed.startswith("$2b$12$")
    assert verify_password(pw, hashed) is True
    assert verify_password("x" * 70, hashed) is False

    # Pure multi-byte CJK password (> 72 UTF-8 bytes: 30 chars * 3 bytes = 90 bytes).
    cjk_pw = "\u5bc6\u7801" * 15
    assert len(cjk_pw.encode("utf-8")) == 90
    cjk_hash = get_password_hash(cjk_pw)
    assert verify_password(cjk_pw, cjk_hash) is True
    assert verify_password(cjk_pw[:24], cjk_hash) is True  # 24 * 3 = 72 bytes
    assert verify_password("\u5bc6" * 30, cjk_hash) is False


def test_verify_password_rejects_oauth_sentinel():
    assert verify_password("anything", OAUTH_PASSWORD_SENTINEL) is False
    assert verify_password(OAUTH_PASSWORD_SENTINEL, OAUTH_PASSWORD_SENTINEL) is False


@pytest.mark.parametrize(
    "bad_hash",
    [
        "",
        "not-a-bcrypt-hash",
        "$2b$12$short",
        "$argon2id$v=19$m=65536,t=3,p=4$fake$hash",
        None,
    ],
)
def test_verify_password_rejects_malformed_hashes(bad_hash):
    assert verify_password("some-password", bad_hash) is False  # type: ignore[arg-type]
