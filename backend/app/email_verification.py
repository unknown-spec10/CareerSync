"""
Email verification utilities
"""
import smtplib
import secrets
from email.mime.text import MIMEText
from email.mime.multipart import MIMEMultipart
from datetime import datetime, timedelta
import logging
from .config import settings
from .core.time import utcnow

logger = logging.getLogger(__name__)


def generate_verification_token() -> str:
    """Generate a secure random verification token"""
    return secrets.token_urlsafe(32)


def generate_verification_code(length: int = 6, digits_only: bool = True) -> str:
    """Generate a short verification code (default 6 digits)."""
    if digits_only:
        # Ensure first digit isn't zero for UX
        first = secrets.choice("123456789")
        rest = ''.join(secrets.choice("0123456789") for _ in range(max(0, length - 1)))
        return first + rest
    alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"  # exclude ambiguous chars
    return ''.join(secrets.choice(alphabet) for _ in range(length))


def _smtp_send(msg, gmail_user: str, gmail_password: str) -> None:
    """Deliver a message through Gmail over STARTTLS on 587.

    Port 465 (implicit TLS) is blocked on the production VM — connections hang
    until timeout — while 587 is reachable. STARTTLS on 587 is also what Gmail
    recommends for new integrations, so it is the only path used here.
    """
    with smtplib.SMTP('smtp.gmail.com', 587, timeout=20) as server:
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

        msg = MIMEMultipart('alternative')
        msg['Subject'] = subject
        msg['From'] = f"Career Guidance <{gmail_user}>"
        msg['To'] = to_email

        msg.attach(MIMEText(text, 'plain'))
        msg.attach(MIMEText(html, 'html'))

        _smtp_send(msg, gmail_user, gmail_password)
        return True
    except Exception as e:
        logger.error("Failed to send %s to %s: %s", what, to_email, e, exc_info=True)
        return False


def send_verification_email(to_email: str, verification_token: str, user_name: str) -> bool:
    """Send verification email via Gmail SMTP"""
    # Create verification link
    frontend_url = settings.FRONTEND_URL or "http://localhost:5173"
    verification_link = f"{frontend_url}/verify-email?token={verification_token}"

    # HTML email body
    html = f"""
    <html>
        <body style="font-family: Arial, sans-serif; line-height: 1.6; color: #333;">
            <div style="max-width: 600px; margin: 0 auto; padding: 20px;">
                <h2 style="color: #6366f1;">Welcome to Career Guidance Platform!</h2>
                <p>Hello {user_name},</p>
                <p>Thank you for registering with Career Guidance. Please verify your email address to complete your registration.</p>
                <div style="text-align: center; margin: 30px 0;">
                    <a href="{verification_link}" 
                       style="background-color: #6366f1; color: white; padding: 12px 30px; text-decoration: none; border-radius: 5px; display: inline-block;">
                        Verify Email Address
                    </a>
                </div>
                <p style="color: #666; font-size: 14px;">
                    Or copy and paste this link in your browser:<br>
                    <a href="{verification_link}" style="color: #6366f1;">{verification_link}</a>
                </p>
                <p style="color: #666; font-size: 14px;">
                    This link will expire in 24 hours.
                </p>
                <hr style="border: none; border-top: 1px solid #eee; margin: 20px 0;">
                <p style="color: #999; font-size: 12px;">
                    If you didn't create an account, please ignore this email.
                </p>
            </div>
        </body>
    </html>
    """

    # Plain text fallback
    text = f"""
    Welcome to Career Guidance Platform!

    Hello {user_name},

    Thank you for registering with Career Guidance. Please verify your email address by clicking the link below:

    {verification_link}

    This link will expire in 24 hours.

    If you didn't create an account, please ignore this email.
    """

    if not _send(
        'Verify Your Career Guidance Account',
        html,
        to_email=to_email,
        text=text,
        what="verification email",
    ):
        return False

    logger.info("Verification email sent to %s", to_email)
    return True


def send_verification_code_email(to_email: str, code: str, user_name: str) -> bool:
    """Send a verification CODE email via Gmail SMTP."""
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
        'Your Career Guidance Verification Code',
        html,
        to_email=to_email,
        text=text,
        what="verification code",
    ):
        return False

    logger.info("Verification code email sent to %s", to_email)
    return True


def send_password_reset_code_email(to_email: str, code: str, user_name: str) -> bool:
    """Send a password reset CODE email via Gmail SMTP."""
    ttl_min = settings.VERIFICATION_CODE_TTL_MINUTES or 30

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
        'Your Career Guidance Password Reset Code',
        html,
        to_email=to_email,
        text=text,
        what="password reset code",
    ):
        return False

    logger.info("Password reset code email sent to %s", to_email)
    return True


def is_code_expired(created_at: datetime, ttl_minutes: int = 30) -> bool:
    """Check if verification code has expired"""
    expiry_time = created_at + timedelta(minutes=ttl_minutes)
    return utcnow() > expiry_time
