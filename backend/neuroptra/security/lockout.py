"""Limits guessing: failures per account and per client address in a sliding window.

An attempt is recorded and committed *before* the password is checked and removed again when
it was right. Checking first and recording later would let parallel requests slip past.
Unknown accounts are counted the same way, so a lock says nothing about whether one exists.
"""

from __future__ import annotations

import ipaddress
from datetime import datetime, timedelta

from sqlalchemy import ColumnElement, delete, func, select

from neuroptra import clock
from neuroptra.db import Database, Session
from neuroptra.errors import ApiError
from neuroptra.models import LoginAttempt
from neuroptra.security.keys import SigningKeys


def _origin(ip: str | None) -> str:
    """What counts as one address. A single IPv6 connection has 2^64 of them, so these count as one."""
    try:
        address = ipaddress.ip_address(ip or "")
    except ValueError:
        return ip or "unknown"
    if isinstance(address, ipaddress.IPv4Address):
        return str(address)
    if address.ipv4_mapped is not None:
        return str(address.ipv4_mapped)
    return str(ipaddress.ip_network((address, 64), strict=False))


class Lockout:
    def __init__(
        self, db: Database, keys: SigningKeys, *, per_account: int, per_address: int, window_minutes: int
    ) -> None:
        self._db = db
        self._keys = keys
        self._per_account = per_account
        self._per_address = per_address
        self._window = timedelta(minutes=window_minutes)

    def _key(self, account: str) -> str:
        return self._keys.mac("login-attempts", account.encode())

    def begin(self, account: str, ip: str | None, *, codes: bool = False) -> None:
        """Counts an attempt. Raises 429 when the account or the address has used up its share.

        ``codes``: the attempt is one with a code of the second factor. Those have a count of their own.
        """
        now = clock.utcnow()
        attempt = LoginAttempt(account=self._key(account), ip=_origin(ip), created_at=now)
        with self._db.write() as db:
            db.execute(delete(LoginAttempt).where(LoginAttempt.created_at <= now - self._window))
            db.add(attempt)
        with self._db.write() as db:
            of_account = LoginAttempt.account == attempt.account
            by_account = self._locked_until(db, of_account, self._per_account, now)
            by_address = self._locked_until(db, LoginAttempt.ip == attempt.ip, self._per_address, now)
            retry_at = max((end for end in (by_account, by_address) if end is not None), default=None)
            if retry_at is None:
                return
            # Attempts during a lock do not prolong it
            db.execute(delete(LoginAttempt).where(LoginAttempt.id == attempt.id))
        seconds = max(1, int((retry_at - now).total_seconds()) + 1)
        minutes = (seconds + 59) // 60
        # A new password only ends the count of wrong passwords for the account
        other = ", or reset your password." if by_address is None and not codes else "."
        raise ApiError(
            429,
            "locked",
            f"Too many failed attempts. Try again in {minutes} minute{'s' if minutes > 1 else ''}{other}",
            headers={"Retry-After": str(seconds)},
        )

    def _locked_until(
        self, db: Session, condition: ColumnElement[bool], limit: int, now: datetime
    ) -> datetime | None:
        recent = (LoginAttempt.created_at > now - self._window, condition)
        count = db.scalar(select(func.count()).select_from(LoginAttempt).where(*recent)) or 0
        if count <= limit:
            return None
        # Free again when so many of them have left the window that one more attempt fits
        blocking = db.scalars(
            select(LoginAttempt.created_at)
            .where(*recent)
            .order_by(LoginAttempt.created_at.desc())
            .offset(limit)
            .limit(1)
        ).first()
        return (blocking or now) + self._window

    def succeed(self, db: Session, account: str) -> None:
        """The person proved who they are: forget the failures of this account."""
        db.execute(delete(LoginAttempt).where(LoginAttempt.account == self._key(account)))
