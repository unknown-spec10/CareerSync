"""
Email verification utilities
"""

import html as _html
import logging
import secrets
import smtplib
from datetime import datetime, timedelta
from email.mime.multipart import MIMEMultipart
from email.mime.text import MIMEText

from .config import settings
from .core.time import utcnow

logger = logging.getLogger(__name__)


def generate_verification_code(length: int = 6, digits_only: bool = True) -> str:
    """Generate a short verification code (default 6 digits)."""
    if digits_only:
        # Ensure first digit isn't zero for UX
        first = secrets.choice("123456789")
        rest = "".join(secrets.choice("0123456789") for _ in range(max(0, length - 1)))
        return first + rest
    alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"  # exclude ambiguous chars
    return "".join(secrets.choice(alphabet) for _ in range(length))


def _smtp_send(msg, gmail_user: str, gmail_password: str) -> None:
    """Deliver a message through Gmail over STARTTLS on 587.

    Port 465 (implicit TLS) is blocked on the production VM — connections hang
    until timeout — while 587 is reachable. STARTTLS on 587 is also what Gmail
    recommends for new integrations, so it is the only path used here.
    """
    with smtplib.SMTP("smtp.gmail.com", 587, timeout=20) as server:
        server.ehlo()
        server.starttls()
        server.ehlo()
        server.login(gmail_user, gmail_password)
        server.send_message(msg)


def _send(
    subject: str,
    html: str,
    *,
    to_email: str,
    text: str,
    what: str,
) -> bool:
    """Deliver one multipart email through Gmail, reporting failure as ``False``.

    One owner for the credential check, the MIME envelope and the failure handling
    the three notifications below used to repeat. ``what`` only names the message in
    the log line, so each sender keeps its historical wording and return value.
    """
    try:
        gmail_user = settings.GMAIL_USER
        gmail_password = settings.GMAIL_APP_PASSWORD

        if not gmail_user or not gmail_password:
            logger.error("Gmail credentials not configured in environment")
            return False

        msg = MIMEMultipart("alternative")
        msg["Subject"] = subject
        msg["From"] = f"Career Guidance <{gmail_user}>"
        msg["To"] = to_email

        msg.attach(MIMEText(text, "plain"))
        msg.attach(MIMEText(html, "html"))

        _smtp_send(msg, gmail_user, gmail_password)
        return True
    except Exception as e:
        logger.error("Failed to send %s to %s: %s", what, to_email, e, exc_info=True)
        return False


def send_verification_code_email(to_email: str, code: str, user_name: str) -> bool:
    """Send a verification CODE email via Gmail SMTP."""
    # Display names are stored raw (only <script> is blocked on write), so the
    # name interpolated into HTML below must be escaped here, at the sink.
    user_name = _html.escape(user_name)
    ttl_min = settings.VERIFICATION_CODE_TTL_MINUTES or 30

    html = f"""
    <html>
        <body style="font-family: Arial, sans-serif; line-height: 1.6; color: #333;">
            <div style="max-width: 600px; margin: 0 auto; padding: 20px;">
                <h2 style="color: #6366f1;">Verify your email</h2>
                <p>Hello {user_name},</p>
                <p>Use the verification code below to complete your registration:</p>
                <div style="text-align: center; margin: 30px 0;">
                    <div style="display: inline-block; padding: 14px 24px; font-size: 24px; letter-spacing: 6px; font-weight: 700; background: #f3f4f6; border-radius: 8px; border: 1px solid #e5e7eb;">
                        {code}
                    </div>
                </div>
                <p style="color: #666; font-size: 14px;">This code expires in {ttl_min} minutes.</p>
                <hr style="border: none; border-top: 1px solid #eee; margin: 20px 0;">
                <p style="color: #999; font-size: 12px;">If you didn't create an account, please ignore this email.</p>
            </div>
        </body>
    </html>
    """

    text = f"""
    Your verification code is: {code}

    This code expires in {ttl_min} minutes.
    """

    if not _send(
        "Your Career Guidance Verification Code",
        html,
        to_email=to_email,
        text=text,
        what="verification code",
    ):
        return False

    logger.info("Verification code email sent to %s", to_email)
    return True


def send_password_reset_code_email(
    to_email: str, code: str, user_name: str, ttl_minutes: int | None = None
) -> bool:
    """Send a password reset CODE email via Gmail SMTP.

    ``ttl_minutes`` is the TTL the caller actually stored with the code (10 by
    default for resets), not the longer verification-code TTL.
    """
    user_name = _html.escape(user_name)  # stored raw; escape at the HTML sink
    ttl_min = ttl_minutes or settings.PASSWORD_RESET_CODE_TTL_MINUTES or 10

    html = f"""
    <html>
        <body style="font-family: Arial, sans-serif; line-height: 1.6; color: #333;">
            <div style="max-width: 600px; margin: 0 auto; padding: 20px;">
                <h2 style="color: #6366f1;">Password Reset Request</h2>
                <p>Hello {user_name},</p>
                <p>You requested a password reset for your Career Guidance account. Use the code below to reset your password:</p>
                <div style="text-align: center; margin: 30px 0;">
                    <div style="display: inline-block; padding: 14px 24px; font-size: 24px; letter-spacing: 6px; font-weight: 700; background: #fef3c7; border-radius: 8px; border: 1px solid #fbbf24;">
                        {code}
                    </div>
                </div>
                <p style="color: #666; font-size: 14px;">This code expires in {ttl_min} minutes.</p>
                <p style="color: #dc2626; font-size: 14px; font-weight: 600;">⚠️ If you didn't request this password reset, please ignore this email and ensure your account is secure.</p>
                <hr style="border: none; border-top: 1px solid #eee; margin: 20px 0;">
                <p style="color: #999; font-size: 12px;">For security reasons, never share this code with anyone.</p>
            </div>
        </body>
    </html>
    """

    text = f"""
    Password Reset Request

    Hello {user_name},

    You requested a password reset for your Career Guidance account.

    Your reset code is: {code}

    This code expires in {ttl_min} minutes.

    If you didn't request this password reset, please ignore this email and ensure your account is secure.
    """

    if not _send(
        "Your Career Guidance Password Reset Code",
        html,
        to_email=to_email,
        text=text,
        what="password reset code",
    ):
        return False

    logger.info("Password reset code email sent to %s", to_email)
    return True


def send_account_deletion_scheduled_email(
    to_email: str,
    user_name: str,
    cancel_url: str,
    scheduled_for: datetime,
    grace_days: int = 7,
) -> bool:
    """Email a cancellation link for a pending scheduled account deletion."""
    safe_name = _html.escape(user_name or "there")
    safe_url = _html.escape(cancel_url, quote=True)
    deadline = scheduled_for.strftime("%Y-%m-%d %H:%M UTC")

    html = f"""
    <html>
        <body style="font-family: Arial, sans-serif; line-height: 1.6; color: #333;">
            <div style="max-width: 600px; margin: 0 auto; padding: 20px;">
                <h2 style="color: #dc2626;">Your account is scheduled for deletion</h2>
                <p>Hello {safe_name},</p>
                <p>Your CareerSync account has been deactivated and is scheduled for permanent
                deletion on <strong>{deadline}</strong> (a {grace_days}-day grace period).</p>
                <p>If this was a mistake, cancel the deletion before then:</p>
                <p style="margin: 24px 0;">
                    <a href="{safe_url}" style="display: inline-block; padding: 12px 20px; background: #6366f1; color: #ffffff; text-decoration: none; border-radius: 8px; font-weight: 600;">Cancel account deletion</a>
                </p>
                <p style="color: #666; font-size: 14px;">Or paste this link into your browser:<br>
                <span style="word-break: break-all;">{safe_url}</span></p>
                <hr style="border: none; border-top: 1px solid #eee; margin: 20px 0;">
                <p style="color: #999; font-size: 12px;">If you did not request this, cancel the
                deletion using the link above and change your password.</p>
            </div>
        </body>
    </html>
    """

    text = f"""
    Hello {user_name or "there"},

    Your CareerSync account has been deactivated and is scheduled for permanent deletion on {deadline} (a {grace_days}-day grace period).

    If this was a mistake, cancel the deletion before then:
    {cancel_url}

    If you did not request this, cancel the deletion and change your password.
    """

    if not _send(
        "Your CareerSync account is scheduled for deletion",
        html,
        to_email=to_email,
        text=text,
        what="account deletion cancellation link",
    ):
        return False

    logger.info("Account deletion cancellation email sent to %s", to_email)
    return True


def send_email_change_code_email(
    to_email: str, code: str, user_name: str, ttl_minutes: int | None = None
) -> bool:
    """Send a 6-digit verification code to a user's pending new email address."""
    safe_name = _html.escape(user_name or "there")
    ttl_min = ttl_minutes or settings.EMAIL_CHANGE_CODE_TTL_MINUTES or 15

    html = f"""
    <html>
        <body style="font-family: Arial, sans-serif; line-height: 1.6; color: #333;">
            <div style="max-width: 600px; margin: 0 auto; padding: 20px;">
                <h2 style="color: #022448;">Verify your new email address</h2>
                <p>Hello {safe_name},</p>
                <p>Use the 6-digit verification code below in Security &amp; Account to switch your CareerSync primary email address:</p>
                <div style="text-align: center; margin: 30px 0;">
                    <div style="display: inline-block; padding: 14px 24px; font-size: 24px; letter-spacing: 6px; font-weight: 700; background: #eff4ff; border-radius: 8px; border: 1px solid #c4c6cf;">
                        {code}
                    </div>
                </div>
                <p style="color: #666; font-size: 14px;">This code expires in {ttl_min} minutes.</p>
                <hr style="border: none; border-top: 1px solid #eee; margin: 20px 0;">
                <p style="color: #999; font-size: 12px;">If you did not request this email change, you can safely ignore this message.</p>
            </div>
        </body>
    </html>
    """

    text = f"""
    Verify your new CareerSync email address

    Hello {user_name or "there"},

    Use the 6-digit verification code below in Security & Account to switch your CareerSync primary email address:

    {code}

    This code expires in {ttl_min} minutes.

    If you did not request this email change, you can safely ignore this message.
    """

    if not _send(
        "Verify your new CareerSync email address",
        html,
        to_email=to_email,
        text=text,
        what="email change verification code",
    ):
        return False

    logger.info("Email change verification code sent to %s", to_email)
    return True


def send_email_change_notice_email(to_email: str, new_email: str, user_name: str) -> bool:
    """Send a security notice to the current email address when an email change is requested."""
    safe_name = _html.escape(user_name or "there")
    safe_new_email = _html.escape(new_email)

    html = f"""
    <html>
        <body style="font-family: Arial, sans-serif; line-height: 1.6; color: #333;">
            <div style="max-width: 600px; margin: 0 auto; padding: 20px;">
                <h2 style="color: #022448;">Email change requested</h2>
                <p>Hello {safe_name},</p>
                <p>We received a request to change the primary email address on your CareerSync account to <strong>{safe_new_email}</strong>.</p>
                <p>Your current email address will remain active until the 6-digit verification code sent to the new inbox is confirmed.</p>
                <p style="color: #dc2626; font-size: 14px; font-weight: 600;">If you did not request this change, sign in to CareerSync, cancel the pending request in Security &amp; Account, and change your password immediately.</p>
                <hr style="border: none; border-top: 1px solid #eee; margin: 20px 0;">
                <p style="color: #999; font-size: 12px;">CareerSync Account Security</p>
            </div>
        </body>
    </html>
    """

    text = f"""
    Email change requested

    Hello {user_name or "there"},

    We received a request to change the primary email address on your CareerSync account to {new_email}.

    Your current email address will remain active until the 6-digit verification code sent to the new inbox is confirmed.

    If you did not request this change, sign in to CareerSync, cancel the pending request in Security & Account, and change your password immediately.
    """

    if not _send(
        "Security notice: CareerSync email change requested",
        html,
        to_email=to_email,
        text=text,
        what="email change security notice",
    ):
        return False

    logger.info("Email change security notice sent to %s", to_email)
    return True


def is_code_expired(created_at: datetime, ttl_minutes: int = 30) -> bool:
    """Check if verification code has expired"""
    expiry_time = created_at + timedelta(minutes=ttl_minutes)
    return utcnow() > expiry_time
