"""Second factor: time-based codes (RFC 6238) and one-time recovery codes."""

from __future__ import annotations

import hashlib
import io
import secrets

import pyotp
import segno
from sqlalchemy import delete, or_, select, update

from neuroptra import clock
from neuroptra.db import Session
from neuroptra.models import RecoveryCode, User
from neuroptra.security.keys import MasterKeys

ISSUER = "NeurOptra"
STEP_SECONDS = 30
RECOVERY_CODES = 10
# No letters that look like digits. Fifteen characters are 74 bits, out of reach for guessing.
_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ"


def _context(user_id: str) -> str:
    return f"totp:{user_id}"


def begin_enrollment(user: User, keys: MasterKeys) -> tuple[str, str]:
    """Stores a pending secret and returns it with its otpauth:// address."""
    secret = pyotp.random_base32(32)
    user.totp_key_id, user.totp_pending = keys.seal(secret.encode(), _context(user.id))
    if user.totp_secret is not None:
        # Both columns share one key id, so keep them under the same key
        user.totp_secret = keys.seal(_open(user.totp_secret, user, keys), _context(user.id))[1]
    return secret, pyotp.TOTP(secret).provisioning_uri(name=user.email, issuer_name=ISSUER)


def _open(sealed: bytes, user: User, keys: MasterKeys) -> bytes:
    assert user.totp_key_id is not None
    return keys.open(user.totp_key_id, sealed, _context(user.id))


def rewrap_secrets(db: Session, keys: MasterKeys, *, limit: int = 200) -> int:
    """Moves the secrets of up to ``limit`` accounts to the current master key."""
    users = db.scalars(
        select(User)
        .where(User.totp_key_id != keys.current_id)
        .order_by(User.id)
        .limit(limit)
        .with_for_update(of=User)
    ).all()
    for user in users:
        for column in ("totp_secret", "totp_pending"):
            if (sealed := getattr(user, column)) is not None:
                setattr(user, column, keys.seal(_open(sealed, user, keys), _context(user.id))[1])
        user.totp_key_id = keys.current_id
    return len(users)


def qr_svg(uri: str) -> str:
    buffer = io.BytesIO()
    segno.make(uri, error="m").save(buffer, kind="svg", scale=4, border=2, xmldecl=False, light="#fff")
    return buffer.getvalue().decode()


def _matching_step(secret: str, code: str) -> int | None:
    """The time step the code belongs to, allowing one step of clock drift either way."""
    totp = pyotp.TOTP(secret)
    now = int(clock.timestamp()) // STEP_SECONDS
    for step in (now, now - 1, now + 1):
        if secrets.compare_digest(totp.at(step * STEP_SECONDS), code):
            return step
    return None


def verify_code(db: Session, user: User, code: str, keys: MasterKeys, *, pending: bool = False) -> bool:
    """Checks a six-digit code and uses it up: the same code is refused from then on."""
    sealed = user.totp_pending if pending else user.totp_secret
    digits = "".join(code.split())
    if sealed is None or len(digits) != 6 or not digits.isascii() or not digits.isdigit():
        return False
    step = _matching_step(_open(sealed, user, keys).decode(), digits)
    if step is None:
        return False
    # The condition in the UPDATE decides between two requests with the same code
    claimed = db.execute(
        update(User)
        .where(User.id == user.id, or_(User.totp_last_step.is_(None), User.totp_last_step < step))
        .values(totp_last_step=step)
        .execution_options(synchronize_session=False)
    )
    if claimed.rowcount != 1:
        return False
    user.totp_last_step = step
    return True


def _hash_recovery_code(user_id: str, code: str) -> str:
    plain = "".join(character for character in code.upper() if character.isalnum())
    return hashlib.sha256(f"{user_id}:{plain}".encode()).hexdigest()


def replace_recovery_codes(db: Session, user: User) -> list[str]:
    """Creates a new set. This is the only time the codes exist in readable form."""
    db.execute(delete(RecoveryCode).where(RecoveryCode.user_id == user.id))
    codes = []
    for _ in range(RECOVERY_CODES):
        raw = "".join(secrets.choice(_ALPHABET) for _ in range(15))
        codes.append(f"{raw[:5]}-{raw[5:10]}-{raw[10:]}")
        db.add(RecoveryCode(user_id=user.id, code_hash=_hash_recovery_code(user.id, raw)))
    return codes


def use_recovery_code(db: Session, user: User, code: str) -> bool:
    used = db.execute(
        update(RecoveryCode)
        .where(
            RecoveryCode.user_id == user.id,
            RecoveryCode.code_hash == _hash_recovery_code(user.id, code),
            RecoveryCode.used_at.is_(None),
        )
        .values(used_at=clock.utcnow())
        .execution_options(synchronize_session=False)
    )
    return used.rowcount == 1


def unused_recovery_codes(db: Session, user: User) -> int:
    query = select(RecoveryCode.id).where(RecoveryCode.user_id == user.id, RecoveryCode.used_at.is_(None))
    return len(db.scalars(query).all())


def disable(db: Session, user: User) -> None:
    user.totp_secret = user.totp_pending = user.totp_key_id = user.mfa_enabled_at = None
    db.execute(delete(RecoveryCode).where(RecoveryCode.user_id == user.id))
