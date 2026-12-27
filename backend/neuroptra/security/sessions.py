"""Server-side sessions behind an opaque cookie (docs/API.md section 3).

The browser holds a random token, the database its hash. The CSRF token is derived from the
session token, so it never needs to be stored and changes whenever the session is rotated.
"""

from __future__ import annotations

from datetime import datetime, timedelta
from typing import Literal

from sqlalchemy import delete, select, update

from neuroptra import clock
from neuroptra.config import Settings
from neuroptra.db import Session
from neuroptra.models import User, UserSession
from neuroptra.security.keys import SigningKeys
from neuroptra.security.tokens import hash_token, new_token

COOKIE = "np_session"
# last_seen is not written more often than this. The idle limit is extended by the same
# amount so that nobody is signed out earlier than promised.
SEEN_GRANULARITY = timedelta(seconds=15)

AuthStatus = Literal["anonymous", "mfa_required", "mfa_enrollment_required", "authenticated"]


def auth_status(user: User, session: UserSession) -> AuthStatus:
    """Evaluated on every request: a new institution policy or factor applies to open sessions."""
    if user.mfa_enabled:
        return "authenticated" if session.mfa_passed else "mfa_required"
    if user.institution is not None and user.institution.require_mfa:
        return "mfa_enrollment_required"
    return "authenticated"


class Sessions:
    def __init__(self, settings: Settings, keys: SigningKeys) -> None:
        self._default_idle = timedelta(minutes=settings.session_idle_minutes)
        self._absolute = timedelta(hours=settings.session_absolute_hours)
        self._keys = keys

    def idle_timeout(self, user: User | None) -> timedelta:
        if user is None or user.institution is None:
            return self._default_idle
        return timedelta(minutes=user.institution.idle_timeout_minutes)

    def csrf_token(self, token: str) -> str:
        return self._keys.mac("csrf", token.encode())

    def csrf_matches(self, token: str, presented: str) -> bool:
        return self._keys.matches("csrf", token.encode(), presented)

    def start(
        self, db: Session, user: User, *, ip: str | None, user_agent: str | None
    ) -> tuple[UserSession, str]:
        """A new session with a new token. Never continues one the browser brought along."""
        token, now = new_token(), clock.utcnow()
        session = UserSession(
            user_id=user.id,
            token_hash=hash_token(token),
            mfa_passed=False,
            created_at=now,
            last_seen=now,
            expires_at=now + self._absolute,
            ip=ip,
            user_agent=user_agent[:300] if user_agent else None,
        )
        db.add(session)
        return session, token

    def rotate(self, session: UserSession) -> str:
        """Replaces the token after the session gained rights. The old one is worthless at once."""
        token = new_token()
        session.token_hash = hash_token(token)
        return token

    def find(self, db: Session, token: str) -> tuple[UserSession, User] | None:
        """The live session of a token. None for unknown, expired and disabled ones alike."""
        row = db.execute(
            select(UserSession, User)
            .join(User, User.id == UserSession.user_id)
            .where(UserSession.token_hash == hash_token(token))
        ).first()
        if row is None:
            return None
        session, user = row
        now = clock.utcnow()
        if user.disabled_at is not None or now >= session.expires_at or now > self._idle_limit(session, user):
            return None
        return session, user

    def _idle_limit(self, session: UserSession, user: User) -> datetime:
        return session.last_seen + self.idle_timeout(user) + SEEN_GRANULARITY

    @staticmethod
    def needs_touch(session: UserSession) -> bool:
        return clock.utcnow() - session.last_seen >= SEEN_GRANULARITY

    @staticmethod
    def touch(db: Session, session: UserSession) -> None:
        now = clock.utcnow()
        db.execute(
            update(UserSession)
            .where(UserSession.id == session.id, UserSession.last_seen < now)
            .values(last_seen=now)
            .execution_options(synchronize_session=False)
        )

    @staticmethod
    def end(db: Session, session_id: str) -> None:
        db.execute(delete(UserSession).where(UserSession.id == session_id))

    @staticmethod
    def end_all(db: Session, user_id: str, *, keep: str | None = None) -> int:
        """Signs a person out everywhere, except in the session ``keep``."""
        query = delete(UserSession).where(UserSession.user_id == user_id)
        if keep is not None:
            query = query.where(UserSession.id != keep)
        return db.execute(query).rowcount

    def purge(self, db: Session) -> int:
        """Removes sessions past their absolute limit; idle ones cannot outlive it either."""
        return db.execute(delete(UserSession).where(UserSession.expires_at <= clock.utcnow())).rowcount

    def list_active(self, db: Session, user: User) -> list[UserSession]:
        now = clock.utcnow()
        oldest = now - self.idle_timeout(user) - SEEN_GRANULARITY
        return list(
            db.scalars(
                select(UserSession)
                .where(
                    UserSession.user_id == user.id,
                    UserSession.expires_at > now,
                    UserSession.last_seen >= oldest,
                )
                .order_by(UserSession.last_seen.desc())
            )
        )
