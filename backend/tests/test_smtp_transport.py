"""SMTP transport contract: Gmail STARTTLS on 587, with an ordered handshake.

``test_p1_dedup_owners.py`` patches ``_smtp_send`` itself, so the transport
arguments and call order had no guard. These tests patch only the stdlib SMTP
class and record what the real sender does with it.
"""

from __future__ import annotations

import sys
from email.mime.text import MIMEText
from pathlib import Path
from unittest.mock import MagicMock, call, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from app import email_verification  # noqa: E402


def test_smtp_send_uses_gmail_starttls_with_ordered_handshake():
    server = MagicMock(name="smtp-server")
    msg = MIMEText("body")

    with patch.object(email_verification.smtplib, "SMTP") as smtp_cls:
        smtp_cls.return_value.__enter__.return_value = server
        email_verification._smtp_send(msg, "bot@example.com", "app-password")

    smtp_cls.assert_called_once_with("smtp.gmail.com", 587, timeout=20)
    assert server.mock_calls == [
        call.ehlo(),
        call.starttls(),
        call.ehlo(),
        call.login("bot@example.com", "app-password"),
        call.send_message(msg),
    ]


def test_send_reaches_the_recorded_transport(monkeypatch):
    monkeypatch.setattr(email_verification.settings, "GMAIL_USER", "bot@example.com")
    monkeypatch.setattr(email_verification.settings, "GMAIL_APP_PASSWORD", "app-password")
    server = MagicMock(name="smtp-server")

    with patch.object(email_verification.smtplib, "SMTP") as smtp_cls:
        smtp_cls.return_value.__enter__.return_value = server
        ok = email_verification._send(
            "Subject",
            "<p>hi</p>",
            to_email="user@example.com",
            text="hi",
            what="verification code",
        )

    assert ok is True
    smtp_cls.assert_called_once_with("smtp.gmail.com", 587, timeout=20)
    assert [c[0] for c in server.mock_calls] == [
        "ehlo",
        "starttls",
        "ehlo",
        "login",
        "send_message",
    ]
    assert server.send_message.call_args.args[0]["To"] == "user@example.com"


def _html_part(msg):
    for part in msg.walk():
        if part.get_content_type() == "text/html":
            return part.get_payload(decode=True).decode("utf-8")
    raise AssertionError("no text/html part in message")


def test_verification_and_reset_mail_escape_the_display_name(monkeypatch):
    """Display names are stored raw, so both senders must escape at the HTML sink."""
    monkeypatch.setattr(email_verification.settings, "GMAIL_USER", "bot@example.com")
    monkeypatch.setattr(email_verification.settings, "GMAIL_APP_PASSWORD", "app-password")
    sent = []
    monkeypatch.setattr(
        email_verification,
        "_smtp_send",
        lambda msg, u, p: sent.append(msg),
    )
    hostile_name = "<img src=x onerror=alert(1)>"

    assert email_verification.send_verification_code_email(
        "user@example.com",
        "123456",
        hostile_name,
    )
    assert email_verification.send_password_reset_code_email(
        "user@example.com",
        "123456",
        hostile_name,
    )

    assert len(sent) == 2
    for msg in sent:
        body = _html_part(msg)
        assert "<img src=x onerror=alert(1)>" not in body
        assert "&lt;img src=x onerror=alert(1)&gt;" in body
