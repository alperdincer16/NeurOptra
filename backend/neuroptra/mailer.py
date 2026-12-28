"""Outgoing email.

Sending never delays or fails a request: messages are handed over after the transaction is
committed and delivered in the background. Development installations without an SMTP server
keep them in the ``outbox`` table instead, where ``GET /api/dev/outbox`` shows them.
"""

from __future__ import annotations

import logging
import smtplib
import ssl
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from email.message import EmailMessage
from email.utils import formatdate, make_msgid, parseaddr
from typing import Protocol
from urllib.parse import quote

from sqlalchemy import delete, select

from neuroptra import clock
from neuroptra.config import Settings
from neuroptra.db import Database
from neuroptra.models import OutboxEmail

log = logging.getLogger(__name__)

_OUTBOX_LIMIT = 200


@dataclass(frozen=True, slots=True)
class Email:
    to: str
    subject: str
    body: str
    link: str | None = None


class Mailer(Protocol):
    available: bool

    def send(self, email: Email) -> None: ...

    def close(self) -> None: ...


class OutboxMailer:
    available = True

    def __init__(self, db: Database) -> None:
        self._db = db

    def send(self, email: Email) -> None:
        with self._db.write() as db:
            db.add(
                OutboxEmail(
                    to=email.to,
                    subject=email.subject,
                    body=email.body,
                    link=email.link,
                    created_at=clock.utcnow(),
                )
            )
            db.flush()
            old = select(OutboxEmail.id).order_by(OutboxEmail.created_at.desc()).offset(_OUTBOX_LIMIT)
            db.execute(
                delete(OutboxEmail).where(OutboxEmail.id.in_(db.scalars(old).all())),
                execution_options={"synchronize_session": False},
            )

    def close(self) -> None:
        return None


class SmtpMailer:
    available = True
    _ATTEMPTS = 4

    def __init__(self, settings: Settings) -> None:
        self._settings = settings
        self._pool = ThreadPoolExecutor(max_workers=2, thread_name_prefix="mail")

    def send(self, email: Email) -> None:
        self._pool.submit(self._deliver, email)

    def send_now(self, email: Email) -> None:
        """Raises OSError or SMTPException when the server does not take it."""
        self._transmit(self._message(email))

    def _message(self, email: Email) -> EmailMessage:
        message = EmailMessage()
        message["From"] = self._settings.mail_from
        message["To"] = email.to
        message["Subject"] = " ".join(email.subject.split())
        message["Date"] = formatdate()
        domain = parseaddr(self._settings.mail_from)[1].partition("@")[2] or "localhost"
        message["Message-ID"] = make_msgid(domain=domain)
        message["Auto-Submitted"] = "auto-generated"
        message.set_content(email.body)
        return message

    def _deliver(self, email: Email) -> None:
        for attempt in range(1, self._ATTEMPTS + 1):
            try:
                self.send_now(email)
            except (OSError, smtplib.SMTPException) as exc:
                log.warning("Email attempt %d of %d failed: %s", attempt, self._ATTEMPTS, type(exc).__name__)
                if attempt < self._ATTEMPTS:
                    time.sleep(2.0**attempt)
            else:
                return
        log.error("An email could not be delivered (%s)", email.subject)

    def _transmit(self, message: EmailMessage) -> None:
        settings, context = self._settings, ssl.create_default_context()
        if settings.smtp_security == "tls":
            server = smtplib.SMTP_SSL(settings.smtp_host, settings.smtp_port, timeout=20, context=context)
        else:
            server = smtplib.SMTP(settings.smtp_host, settings.smtp_port, timeout=20)
        with server:
            if settings.smtp_security == "starttls":
                server.starttls(context=context)
            if settings.smtp_username:
                server.login(settings.smtp_username, settings.smtp_password.get_secret_value())
            server.send_message(message)

    def close(self) -> None:
        self._pool.shutdown(wait=True)


class NoMailer:
    """Production without SMTP. Requests that depend on email are refused before they get here."""

    available = False

    def send(self, email: Email) -> None:
        log.error("An email was not sent because no SMTP server is configured (%s)", email.subject)

    def close(self) -> None:
        return None


def create_mailer(settings: Settings, db: Database) -> Mailer:
    if settings.smtp_configured:
        return SmtpMailer(settings)
    return OutboxMailer(db) if settings.dev_outbox_enabled else NoMailer()


# --------------------------------------------------------------------------------- messages


class Messages:
    """The texts. They never contain a name typed in by the person who asked for the email,
    because that person may not be the one who receives it."""

    _FOOTER = "\n\nNeurOptra is for research and education only. It is not a medical device.\n"

    def __init__(self, public_origin: str) -> None:
        self._origin = public_origin

    def _link(self, path: str, parameter: str, token: str) -> str:
        return f"{self._origin}{path}?{parameter}={quote(token)}"

    def _email(self, to: str, subject: str, body: str, link: str | None = None) -> Email:
        return Email(to, subject, body + self._FOOTER, link)

    def test(self, to: str) -> Email:
        return self._email(
            to,
            "Test message from NeurOptra",
            f"The NeurOptra server at {self._origin} can send email. No action is needed.",
        )

    def verify_address(self, to: str, token: str, hours: int) -> Email:
        link = self._link("/verify-email", "token", token)
        return self._email(
            to,
            "Confirm your email address for NeurOptra",
            "Someone, hopefully you, created a NeurOptra account with this email address.\n\n"
            f"Confirm the address to activate the account:\n{link}\n\n"
            f"The link works once and expires after {hours} hours. If you did not create an account, "
            "ignore this email. Without the confirmation the account cannot be used.",
            link,
        )

    def already_registered(self, to: str) -> Email:
        link = f"{self._origin}/login"
        return self._email(
            to,
            "You already have a NeurOptra account",
            "Someone tried to create a NeurOptra account with this email address, but you already have "
            f"one. Nothing was changed.\n\nSign in here:\n{link}\n\n"
            f"If you forgot your password, choose a new one here:\n{self._origin}/forgot-password\n\n"
            "If this was not you, no action is needed.",
            link,
        )

    def reset_password(self, to: str, token: str, minutes: int) -> Email:
        link = self._link("/reset-password", "token", token)
        return self._email(
            to,
            "Choose a new NeurOptra password",
            f"Use this link to choose a new password:\n{link}\n\n"
            f"The link works once and expires after {minutes} minutes. All devices will be signed out. "
            "If you did not ask for this, ignore this email. Your password stays as it is.",
            link,
        )

    def password_changed(self, to: str) -> Email:
        return self._email(
            to,
            "Your NeurOptra password was changed",
            "The password of your NeurOptra account was just changed and other devices were signed out.\n\n"
            f"If this was not you, choose a new password at once:\n{self._origin}/forgot-password",
        )

    def mfa_enabled(self, to: str) -> Email:
        """Also to an owner who can no longer sign in, because somebody else did this with their own phone."""
        return self._email(
            to,
            "Two-factor authentication was turned on",
            "Two-factor authentication was just turned on for your NeurOptra account. From now on, signing "
            "in needs a code from the authenticator app that was set up, or one of the recovery codes.\n\n"
            "If this was not you, somebody used your account. An administrator of your institution, or the "
            "person who runs the server, can remove the second factor. Then change your password at once:\n"
            f"{self._origin}/forgot-password",
        )

    def mfa_disabled(self, to: str) -> Email:
        return self._email(
            to,
            "Two-factor authentication was turned off",
            "Two-factor authentication was just turned off for your NeurOptra account.\n\n"
            "If this was not you, change your password at once and turn it on again:\n"
            f"{self._origin}/forgot-password",
        )

    def recovery_code_used(self, to: str, left: int) -> Email:
        return self._email(
            to,
            "A recovery code was used to sign in",
            "Someone signed in to your NeurOptra account with one of your recovery codes. "
            f"{left} of them {'is' if left == 1 else 'are'} left.\n\n"
            f"If this was not you, change your password at once:\n{self._origin}/forgot-password",
        )

    def cases_transferred(self, to: str, count: int) -> Email:
        return self._email(
            to,
            "Your NeurOptra cases were transferred",
            f"An administrator of your institution transferred {count} of your cases to another member.\n\n"
            "If you did not expect this, ask the administrators of your institution.",
        )

    def case_shared(self, to: str, owner: str) -> Email:
        """Says who by the address that this person confirmed, and nothing about the case."""
        link = f"{self._origin}/cases"
        return self._email(
            to,
            "A case was shared with you on NeurOptra",
            f"{owner} shared a case with you on NeurOptra. You find it in your list of cases:\n{link}\n\n"
            "This email says nothing about the case, because email is not protected the way the case is. "
            "If you do not need the access, you can end it on the page of the case, under Sharing.",
            link,
        )

    def invitation(self, to: str, token: str, days: int) -> Email:
        """Names no institution: its name was typed in by whoever registered it, and the person who
        gets the email may not know them."""
        link = self._link("/accept-invite", "token", token)
        return self._email(
            to,
            "Invitation to join an institution on NeurOptra",
            "You are invited to join an institution on NeurOptra. The page behind the link names it and "
            "your role.\n\n"
            f"Accept the invitation here:\n{link}\n\n"
            f"The link expires after {days} days. If you already have an individual NeurOptra account "
            "with this address, open the link and enter your current password, and a code if the account "
            "has a second factor, to move the account there.",
            link,
        )
