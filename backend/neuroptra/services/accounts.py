"""Accounts: registering, confirming the address, signing in, passwords and the second factor.

Strangers must not learn whether an address has an account. The answers to them are therefore
the same in both cases, the same password hashing is done in both cases, and ``api/auth.py``
holds every answer back until a fixed time has passed.

Functions that check a password or a code count the attempt first and in a transaction of its
own. They need a request session without an open transaction, which is what guards leave behind.
"""

from __future__ import annotations

import logging
from dataclasses import dataclass
from datetime import timedelta
from typing import Any

from sqlalchemy import delete, func, select, update

from neuroptra import audit, clock
from neuroptra.db import Session, insert_if_absent, lock_row, new_id
from neuroptra.errors import ApiError, conflict, forbidden, invalid
from neuroptra.models import Case, EmailToken, Institution, Invitation, User, UserSession
from neuroptra.runtime import Runtime
from neuroptra.schemas.accounts import AuthState, InstitutionRef, RegisterIn, UserOut
from neuroptra.security import totp
from neuroptra.security.passwords import policy_problem
from neuroptra.security.sessions import auth_status
from neuroptra.security.tokens import hash_token, new_token

log = logging.getLogger(__name__)

VERIFY_HOURS = 48
RESET_MINUTES = 60
INVITATION_DAYS = 7
# So that nobody can fill somebody else's mailbox by registering or resetting in a loop
MAILS_PER_HOUR = 3
# How long after signing in a required second factor is set up without the password again
ENROLLMENT_MINUTES = 10

REGISTERED = (
    "Check your email for a link to confirm the address. If the address already has an account, "
    "the email says so instead."
)
NOT_CORRECT = "The email address or the password is not correct."
MAIL_ON_ITS_WAY = "If an account with this address is waiting for confirmation, a new link is on its way."
RESET_ON_ITS_WAY = "If there is an account with this address, a link to choose a new password is on its way."


# --------------------------------------------------------------------------------- responses


def present(user: User) -> UserOut:
    institution = user.institution
    return UserOut(
        id=user.id,
        email=user.email,
        full_name=user.full_name,
        title=user.title,
        specialty=user.specialty,
        affiliation=user.affiliation,
        role=user.role,  # type: ignore[arg-type]
        institution=InstitutionRef(id=institution.id, name=institution.name) if institution else None,
        email_verified=user.email_verified_at is not None,
        mfa_enabled=user.mfa_enabled,
        created_at=user.created_at,
    )


def anonymous(rt: Runtime) -> AuthState:
    return AuthState(
        status="anonymous",
        user=None,
        csrf_token=None,
        idle_timeout_seconds=int(rt.sessions.idle_timeout(None).total_seconds()),
        expires_at=None,
        registration=rt.settings.registration,
    )


def auth_state(rt: Runtime, user: User, session: UserSession, token: str) -> AuthState:
    status = auth_status(user, session)
    return AuthState(
        status=status,
        # Before the second factor is checked, the password alone reveals nothing about the account
        user=None if status == "mfa_required" else present(user),
        csrf_token=rt.sessions.csrf_token(token),
        idle_timeout_seconds=int(rt.sessions.idle_timeout(user).total_seconds()),
        expires_at=session.expires_at,
        registration=rt.settings.registration,
    )


# ----------------------------------------------------------------------------------- helpers


def find(db: Session, email: str, *, lock: bool = False) -> User | None:
    query = select(User).where(User.email == email)
    if lock:
        query = query.with_for_update(of=User).execution_options(populate_existing=True)
    return db.scalars(query).first()


def require_mail(rt: Runtime) -> None:
    if not rt.mailer.available:
        raise ApiError(
            503,
            "email_unavailable",
            "This server cannot send email at the moment. Ask your administrator to set up the mail server.",
        )


def check_new_password(password: str, email: str, *, field: str = "password") -> None:
    if problem := policy_problem(password, email):
        raise invalid(problem, field=field, code="weak_password")


def _email_token(
    db: Session, user_id: str, purpose: str, lifetime: timedelta, payload: dict[str, Any] | None = None
) -> str | None:
    """A new link, or None when this address got enough of them within the last hour."""
    now = clock.utcnow()
    recent = select(func.count()).where(
        EmailToken.user_id == user_id,
        EmailToken.purpose == purpose,
        EmailToken.created_at > now - timedelta(hours=1),
    )
    if (db.scalar(recent) or 0) >= MAILS_PER_HOUR:
        return None
    token = new_token()
    db.add(
        EmailToken(
            user_id=user_id,
            purpose=purpose,
            token_hash=hash_token(token),
            payload=payload,
            created_at=now,
            expires_at=now + lifetime,
        )
    )
    return token


def _take_token(db: Session, token: str, purpose: str) -> EmailToken:
    """The unused, unexpired link with this token, locked so that it can be used only once."""
    query = select(EmailToken).where(EmailToken.token_hash == hash_token(token))
    query = query.where(EmailToken.purpose == purpose).with_for_update()
    row = db.scalars(query.execution_options(populate_existing=True)).first()
    if row is None or row.used_at is not None or row.expires_at <= clock.utcnow():
        raise ApiError(
            400,
            "invalid_token",
            "This link was used before or has expired. Request a new one.",
        )
    return row


# ------------------------------------------------------------------------------ registration


def register(rt: Runtime, db: Session, body: RegisterIn, ip: str | None) -> str:
    """Creates an unconfirmed account and sends the link. Says the same for known addresses."""
    if rt.settings.registration == "invitation":
        # The same for every address, also an invited one: an invitation is accepted with its link
        raise forbidden(
            "This server creates accounts by invitation only. Ask the administrator of your institution "
            "to invite you.",
            "invitation_required",
        )
    if body.account_type == "institutional" and not body.institution_name:
        raise invalid("Enter the name of your institution.", field="institution_name")
    check_new_password(body.password, body.email)
    require_mail(rt)
    password_hash = rt.passwords.hash(body.password)  # also when it turns out not to be needed

    # Two parallel registrations of one address end up at the same row
    insert_if_absent(
        db,
        User,
        id=new_id(),
        email=body.email,
        full_name=body.full_name,
        role="surgeon",
        password_hash=password_hash,
        preferences={},
        created_at=clock.utcnow(),
    )
    user = find(db, body.email, lock=True)
    assert user is not None
    if user.email_verified_at is not None:
        if _email_token(db, user.id, "notice", timedelta(hours=1)):
            rt.send_after_commit(db, rt.messages.already_registered(user.email))
        return REGISTERED

    # The link carries what was typed in with it. Whoever confirms the address gets exactly the
    # account they asked for, not one prepared by somebody else who used the address first.
    user.full_name, user.password_hash = body.full_name, password_hash
    institution = body.institution_name if body.account_type == "institutional" else None
    payload = {"full_name": body.full_name, "password_hash": password_hash, "institution_name": institution}
    if token := _email_token(db, user.id, "verify", timedelta(hours=VERIFY_HOURS), payload):
        rt.send_after_commit(db, rt.messages.verify_address(user.email, token, VERIFY_HOURS))
        rt.audit(
            db,
            "auth.registered",
            user=user,
            resource_type="user",
            resource_id=user.id,
            ip=ip,
            detail={"account": body.account_type},
        )
    return REGISTERED


def _latest_registration(db: Session, user: User) -> dict[str, Any]:
    query = select(EmailToken.payload).where(EmailToken.user_id == user.id, EmailToken.purpose == "verify")
    return db.scalars(query.order_by(EmailToken.created_at.desc()).limit(1)).first() or {}


def _activate(rt: Runtime, db: Session, user: User, registration: dict[str, Any], ip: str | None) -> None:
    """The person has shown that the address is theirs. Creates their institution if they asked for one."""
    user.email_verified_at = clock.utcnow()
    if name := registration.get("institution_name"):
        institution = Institution(id=new_id(), name=name, created_at=clock.utcnow())
        db.add(institution)
        db.flush()
        user.institution, user.institution_id, user.role = institution, institution.id, "admin"
        db.flush()
        rt.audit(
            db,
            "institution.created",
            user=user,
            resource_type="institution",
            resource_id=institution.id,
            ip=ip,
        )
    rt.audit(db, "auth.verified", user=user, resource_type="user", resource_id=user.id, ip=ip)


def verify_address(rt: Runtime, db: Session, token: str, ip: str | None) -> str:
    done = "Your email address is confirmed. You can sign in now."
    used = select(EmailToken.user_id).where(
        EmailToken.token_hash == hash_token(token),
        EmailToken.purpose == "verify",
        EmailToken.used_at.is_not(None),
    )
    confirmed = select(User.id).where(User.id.in_(used), User.email_verified_at.is_not(None))
    if db.scalar(confirmed) is not None:
        return done  # clicked twice
    row = _take_token(db, token, "verify")
    user = lock_row(db, User, row.user_id)
    assert user is not None
    registration = row.payload or {}
    _forget_links(db, user.id, "verify", used=row)
    if user.email_verified_at is None:
        user.full_name = registration["full_name"]
        user.password_hash = registration["password_hash"]
        _activate(rt, db, user, registration, ip)
        # Sign-ins before this moment were answered like wrong passwords and counted like them
        rt.lockout.succeed(db, user.email)
    return done


def _forget_links(db: Session, user_id: str, purpose: str, *, used: EmailToken | None = None) -> None:
    """Makes all links of a kind worthless, and marks the one that was used."""
    query = delete(EmailToken).where(EmailToken.user_id == user_id, EmailToken.purpose == purpose)
    if used is not None:
        used.used_at, used.payload = clock.utcnow(), None
        query = query.where(EmailToken.id != used.id)
    db.execute(query)


def resend_verification(rt: Runtime, email: str) -> None:
    """Runs after the response was sent, so the duration tells nothing."""
    with rt.db.write() as db:
        user = find(db, email, lock=True)
        if user is None or user.email_verified_at is not None:
            return
        registration = _latest_registration(db, user) or {
            "full_name": user.full_name,
            "password_hash": user.password_hash,
        }
        if token := _email_token(db, user.id, "verify", timedelta(hours=VERIFY_HOURS), registration):
            rt.send_after_commit(db, rt.messages.verify_address(user.email, token, VERIFY_HOURS))


# ------------------------------------------------------------------------------- invitations


def find_invitation(db: Session, token: str, *, lock: bool = False) -> Invitation:
    query = select(Invitation).where(Invitation.token_hash == hash_token(token))
    if lock:
        query = query.with_for_update(of=Invitation).execution_options(populate_existing=True)
    invitation = db.scalars(query).first()
    if invitation is None or invitation.accepted_at is not None or invitation.expires_at <= clock.utcnow():
        raise ApiError(
            404,
            "invalid_invitation",
            "This invitation was used, withdrawn or has expired. Ask the administrator who invited you "
            "for a new one.",
        )
    return invitation


def accept_invitation(rt: Runtime, db: Session, body: RegisterIn, ip: str | None) -> str:
    """Joins an institution with a new account, or moves an individual account there.

    Whoever holds the link received it at the invited address, so the address is confirmed and
    it is no secret for them that it already has an account. Moving an account takes what
    signing in to it takes: its password and, where it has one, its second factor.
    """
    assert body.invite_token is not None
    invitation = find_invitation(db, body.invite_token)
    known = find(db, invitation.email)
    db.commit()
    if body.email != invitation.email:
        raise invalid(
            "This invitation was sent to another address. Use the address that received it.", field="email"
        )
    second_factor_passed = False
    if known is not None and known.email_verified_at is not None:
        _check_can_move(known, invitation)
        # From here on this is a sign-in and counts like one
        rt.lockout.begin(known.email, ip)
        if not rt.passwords.verify(known.password_hash, body.password):
            _log_failure(rt, "auth.login_failed", known, ip, {"reason": "invitation"})
            raise conflict(
                "account_exists",
                "There is already an account with this address. Enter its current password to move it to "
                f"{invitation.institution.name}, or reset the password first if you forgot it.",
            )
        if known.mfa_enabled:
            # As at every sign-in, the password alone does not open an account with a second factor.
            # Its new administrator could otherwise turn the second factor off for whoever moved it.
            with rt.db.write() as other:
                rt.lockout.succeed(other, known.email)  # the code has a counter of its own
            if body.code is None:
                raise invalid(
                    "This account uses two-factor authentication. Enter a code from your authenticator "
                    "app, or a recovery code, to move it.",
                    field="code",
                    code="invalid_code",
                )
            _check_code(rt, db, known, body.code, ip)
            second_factor_passed = True
        password_hash = known.password_hash
    else:
        check_new_password(body.password, invitation.email)
        password_hash = rt.passwords.hash(body.password)

    invitation = find_invitation(db, body.invite_token, lock=True)
    if known is not None:
        _restart_retention(db, known.id)  # before the account is locked: a case always comes first
    insert_if_absent(
        db,
        User,
        id=new_id(),
        email=invitation.email,
        full_name=body.full_name,
        role=invitation.role,
        password_hash=password_hash,
        preferences={},
        created_at=clock.utcnow(),
    )
    user = find(db, invitation.email, lock=True)
    assert user is not None
    if user.email_verified_at is None:
        user.full_name, user.password_hash = body.full_name, password_hash
        user.email_verified_at = clock.utcnow()
        _forget_links(db, user.id, "verify")
        rt.lockout.succeed(db, user.email)
        message = "Your account is ready. You can sign in now."
    elif user.password_hash != password_hash or (user.mfa_enabled and not second_factor_passed):
        raise conflict("account_exists", "The account changed in the meantime. Try again.")
    else:
        _check_can_move(user, invitation)
        rt.lockout.succeed(db, user.email)
        message = f"Your account now belongs to {invitation.institution.name}. You can sign in now."
    user.institution, user.institution_id = invitation.institution, invitation.institution_id
    user.role = invitation.role
    invitation.accepted_at = clock.utcnow()
    db.flush()
    rt.audit(
        db,
        "institution.member_joined",
        user=user,
        resource_type="user",
        resource_id=user.id,
        ip=ip,
        detail={"role": user.role},
    )
    return message


def _restart_retention(db: Session, user_id: str) -> None:
    """The institution may delete archived cases after some days. For the cases that somebody brings
    along, these days begin when they join: what they archived long ago would be gone within the hour,
    before they know of the rule."""
    db.execute(
        update(Case)
        .where(Case.owner_id == user_id, Case.status == "archived", Case.deleted_at.is_(None))
        .values(archived_at=clock.utcnow())
        .execution_options(synchronize_session=False)
    )


def _check_can_move(user: User, invitation: Invitation) -> None:
    if user.institution_id == invitation.institution_id:
        raise conflict("already_member", "This account already belongs to the institution. Just sign in.")
    if user.institution_id is not None:
        raise conflict(
            "other_institution",
            "This account belongs to another institution. Ask its administrator to transfer your cases, "
            "and use another address for the new institution.",
        )


# ----------------------------------------------------------------------------------- sign-in


def _log_failure(
    rt: Runtime, action: str, user: User | None, ip: str | None, detail: dict[str, Any] | None = None
) -> None:
    """In a transaction of its own, because the one of the request will be rolled back."""
    with rt.db.write() as db:
        rt.audit(
            db,
            action,
            user=user,
            resource_type="user",
            resource_id=user.id if user else None,
            ip=ip,
            detail=detail,
        )


@dataclass(slots=True)
class SignedInSession:
    user: User
    session: UserSession
    token: str


def sign_in(
    rt: Runtime, db: Session, email: str, password: str, *, ip: str | None, user_agent: str | None
) -> SignedInSession:
    rt.lockout.begin(email, ip)
    user = find(db, email)
    db.commit()  # hashing takes a while; no transaction should wait for it
    if not rt.passwords.verify(user.password_hash if user else None, password):
        # An unknown address could be a mistyped password, so only a keyed hash of it is kept
        detail = None if user else {"account": rt.signing_keys.mac("audit-account", email.encode())[:16]}
        _log_failure(rt, "auth.login_failed", user, ip, detail)
        raise ApiError(401, "invalid_credentials", NOT_CORRECT)
    assert user is not None
    if user.email_verified_at is None:
        # Anybody can register an address with a password of their own and try it here. If the
        # answer told an unconfirmed address apart, the other answer would mean "this address has
        # an account". So it is the answer for a wrong password, and it counts like one.
        _log_failure(rt, "auth.login_refused", user, ip, {"reason": "email_not_verified"})
        raise ApiError(401, "invalid_credentials", NOT_CORRECT)
    new_hash = rt.passwords.hash(password) if rt.passwords.needs_rehash(user.password_hash) else None
    if refusal := _refusal(user):
        with rt.db.write() as other:
            rt.lockout.succeed(other, email)
        _log_failure(rt, "auth.login_refused", user, ip, {"reason": refusal.code})
        raise refusal
    rt.lockout.succeed(db, email)
    if new_hash:
        user.password_hash = new_hash
    session, token = rt.sessions.start(db, user, ip=ip, user_agent=user_agent)
    status = auth_status(user, session)
    if status != "mfa_required":
        user.last_login_at = clock.utcnow()
    rt.audit(
        db,
        "auth.login",
        user=user,
        resource_type="user",
        resource_id=user.id,
        ip=ip,
        detail={"second_factor": "requested"} if status == "mfa_required" else None,
    )
    return SignedInSession(user, session, token)


def _refusal(user: User) -> ApiError | None:
    """What somebody who knows the password of a confirmed account is told when it cannot be used."""
    if user.disabled_at is not None:
        return forbidden(
            "This account was disabled. Ask the administrator of your institution.", "account_disabled"
        )
    return None


def _check_code(rt: Runtime, db: Session, user: User, code: str, ip: str | None) -> bool:
    """Checks a code of the app or a recovery code. Returns whether it was a recovery code."""
    account = f"mfa:{user.id}"
    rt.lockout.begin(account, ip, codes=True)
    recovery = False
    if not totp.verify_code(db, user, code, rt.master_keys):
        recovery = totp.use_recovery_code(db, user, code)
        if not recovery:
            db.commit()  # nothing was changed; ends the transaction before another one starts
            _log_failure(rt, "auth.second_factor_failed", user, ip)
            raise invalid(
                "This code is not correct. Codes change every 30 seconds and work only once.",
                field="code",
                code="invalid_code",
            )
    rt.lockout.succeed(db, account)
    if recovery:
        left = totp.unused_recovery_codes(db, user)
        rt.send_after_commit(db, rt.messages.recovery_code_used(user.email, left))
    return recovery


def pass_second_factor(
    rt: Runtime, db: Session, user: User, session: UserSession, code: str, ip: str | None
) -> str:
    """Completes a sign-in. The session gains rights, so it gets a new token."""
    recovery = _check_code(rt, db, user, code, ip)
    session.mfa_passed = True
    user.last_login_at = clock.utcnow()
    token = rt.sessions.rotate(session)
    rt.audit(
        db,
        "auth.second_factor_passed",
        user=user,
        resource_type="user",
        resource_id=user.id,
        ip=ip,
        detail={"method": "recovery_code" if recovery else "app"},
    )
    return token


# -------------------------------------------------------------------------------- passwords


def confirm_password(
    rt: Runtime, db: Session, user: User, password: str, ip: str | None, *, field: str
) -> None:
    """For changes that somebody at an unattended screen must not be able to make."""
    rt.lockout.begin(user.email, ip)
    if not rt.passwords.verify(user.password_hash, password):
        _log_failure(rt, "auth.password_refused", user, ip)
        raise invalid("This is not your current password.", field=field, code="invalid_password")
    with rt.db.write() as other:
        rt.lockout.succeed(other, user.email)


def change_password(
    rt: Runtime, db: Session, user: User, session: UserSession, current: str, new: str, ip: str | None
) -> None:
    confirm_password(rt, db, user, current, ip, field="current_password")
    check_new_password(new, user.email, field="new_password")
    if new == current:
        raise invalid("The new password is the same as the current one.", field="new_password")
    password_hash = rt.passwords.hash(new)
    user.password_hash = password_hash
    _forget_links(db, user.id, "reset")
    ended = rt.sessions.end_all(db, user.id, keep=session.id)
    rt.audit(
        db,
        "auth.password_changed",
        user=user,
        resource_type="user",
        resource_id=user.id,
        ip=ip,
        detail={"sessions_ended": ended},
    )
    rt.send_after_commit(db, rt.messages.password_changed(user.email))


def request_reset(rt: Runtime, email: str, ip: str | None) -> None:
    """Runs after the response was sent, so the duration tells nothing."""
    with rt.db.write() as db:
        user = find(db, email, lock=True)
        if user is None or user.disabled_at is not None:
            return
        if token := _email_token(db, user.id, "reset", timedelta(minutes=RESET_MINUTES)):
            rt.send_after_commit(db, rt.messages.reset_password(user.email, token, RESET_MINUTES))
            rt.audit(
                db,
                "auth.password_reset_requested",
                user=user,
                resource_type="user",
                resource_id=user.id,
                ip=ip,
            )


def reset_password(rt: Runtime, db: Session, token: str, password: str, ip: str | None) -> None:
    row = _take_token(db, token, "reset")
    user = db.get_one(User, row.user_id)
    db.commit()
    check_new_password(password, user.email)  # keeps the link valid when the password is refused
    password_hash = rt.passwords.hash(password)
    row = _take_token(db, token, "reset")
    user = lock_row(db, User, row.user_id)
    assert user is not None
    _forget_links(db, user.id, "reset", used=row)
    user.password_hash = password_hash
    if user.email_verified_at is None:  # receiving the email confirms the address as well
        _activate(rt, db, user, _latest_registration(db, user), ip)
    _forget_links(db, user.id, "verify")
    rt.sessions.end_all(db, user.id)
    rt.lockout.succeed(db, user.email)
    rt.audit(db, "auth.password_reset", user=user, resource_type="user", resource_id=user.id, ip=ip)
    rt.send_after_commit(db, rt.messages.password_changed(user.email))


# ---------------------------------------------------------------------------- second factor


def begin_mfa(
    rt: Runtime, db: Session, user: User, session: UserSession, password: str | None, ip: str | None
) -> tuple[str, str]:
    """A new secret and its otpauth:// address. Nothing changes until a code confirms it.

    Takes the password, because an open session at an unattended screen must not be enough to
    turn the second factor on with somebody else's phone: the owner would be locked out. Only
    whoever signed in a moment ago, and can do nothing else before a required second factor is
    set up, is not asked for the password again.
    """
    if user.mfa_enabled:
        # Otherwise an open session would be enough to lock the owner out with another phone
        raise conflict(
            "mfa_already_enabled",
            "Two-factor authentication is already on. To use another phone, turn it off first and set it "
            "up again.",
        )
    just_signed_in = clock.utcnow() - session.created_at <= timedelta(minutes=ENROLLMENT_MINUTES)
    if not (just_signed_in and auth_status(user, session) == "mfa_enrollment_required"):
        if password is None:
            raise invalid("Enter your password to set up two-factor authentication.", field="password")
        confirm_password(rt, db, user, password, ip, field="password")
    return totp.begin_enrollment(user, rt.master_keys)


def confirm_mfa(
    rt: Runtime, db: Session, user: User, session: UserSession, code: str, ip: str | None
) -> tuple[list[str], str]:
    """Turns the second factor on. Returns the recovery codes and the new session token."""
    account = f"mfa:{user.id}"
    rt.lockout.begin(account, ip, codes=True)
    if user.mfa_enabled or user.totp_pending is None:
        raise conflict("no_pending_setup", "Start the setup of two-factor authentication again.")
    if not totp.verify_code(db, user, code, rt.master_keys, pending=True):
        raise invalid(
            "This code is not correct. Check that the clock of your phone is right, and enter the code "
            "the app shows now.",
            field="code",
            code="invalid_code",
        )
    user.totp_secret, user.totp_pending = user.totp_pending, None
    user.mfa_enabled_at = clock.utcnow()
    if user.last_login_at is None:  # an institution required this before the first sign-in was complete
        user.last_login_at = clock.utcnow()
    codes = totp.replace_recovery_codes(db, user)
    session.mfa_passed = True
    token = rt.sessions.rotate(session)
    rt.lockout.succeed(db, account)
    rt.audit(db, "auth.second_factor_enabled", user=user, resource_type="user", resource_id=user.id, ip=ip)
    rt.send_after_commit(db, rt.messages.mfa_enabled(user.email))
    return codes, token


def disable_mfa(rt: Runtime, db: Session, user: User, password: str, code: str, ip: str | None) -> None:
    if user.institution is not None and user.institution.require_mfa:
        raise forbidden(
            "Your institution requires two-factor authentication, so it cannot be turned off. To use "
            "another phone, ask your administrator.",
            "mfa_required_by_institution",
        )
    if not user.mfa_enabled:
        raise conflict("mfa_not_enabled", "Two-factor authentication is not turned on.")
    confirm_password(rt, db, user, password, ip, field="password")
    _check_code(rt, db, user, code, ip)
    totp.disable(db, user)
    db.execute(update(UserSession).where(UserSession.user_id == user.id).values(mfa_passed=False))
    rt.audit(db, "auth.second_factor_disabled", user=user, resource_type="user", resource_id=user.id, ip=ip)
    rt.send_after_commit(db, rt.messages.mfa_disabled(user.email))


def remove_second_factor(rt: Runtime, db: Session, user: User) -> None:
    """For a locked account whose owner lost phone and recovery codes. Whoever calls this makes
    sure that it is asked for by them, and records it."""
    totp.disable(db, user)
    rt.sessions.end_all(db, user.id)
    if rt.mailer.available:
        rt.send_after_commit(db, rt.messages.mfa_disabled(user.email))


def replace_recovery_codes(rt: Runtime, db: Session, user: User, code: str, ip: str | None) -> list[str]:
    if not user.mfa_enabled:
        raise conflict("mfa_not_enabled", "Two-factor authentication is not turned on.")
    _check_code(rt, db, user, code, ip)
    codes = totp.replace_recovery_codes(db, user)
    rt.audit(db, "auth.recovery_codes_replaced", user=user, resource_type="user", resource_id=user.id, ip=ip)
    return codes


# ------------------------------------------------------------------------- the command line


def _audit_operator(
    rt: Runtime, db: Session, action: str, user: User, resource: tuple[str, str], **detail: Any
) -> None:
    """Whoever works on the server itself is not signed in, so the entry names no account."""
    audit.record(
        db,
        rt.signing_keys,
        action,
        chain=audit.chain_of(user),
        resource_type=resource[0],
        resource_id=resource[1],
        detail=detail | {"by": "command line"},
    )


def create_admin(
    rt: Runtime,
    db: Session,
    *,
    email: str,
    full_name: str,
    password: str,
    institution_name: str | None = None,
    institution_id: str | None = None,
    same_name: bool = False,
) -> User:
    """An administrator for a new institution, or for one that has none any more.

    The account can be used at once: whoever has access to the server vouches for the address.
    """
    check_new_password(password, email)
    password_hash = rt.passwords.hash(password)
    created = clock.utcnow()
    insert_if_absent(
        db,
        User,
        id=new_id(),
        email=email,
        full_name=full_name,
        role="admin",
        password_hash=password_hash,
        preferences={},
        created_at=created,
    )
    user = find(db, email, lock=True)
    assert user is not None
    if user.email_verified_at is not None:
        raise conflict("account_exists", "There is already an account with this address. Use another one.")

    if institution_id is not None:
        institution = db.get(Institution, institution_id)
        if institution is None:
            raise ApiError(404, "not_found", "There is no institution with this id.")
    else:
        assert institution_name is not None
        alike = select(Institution).where(func.lower(Institution.name) == institution_name.lower())
        known = db.scalars(alike.order_by(Institution.created_at)).all()
        if known and not same_name:
            ids = ", ".join(item.id for item in known)
            raise conflict(
                "institution_exists",
                f"There is already an institution with this name (id {ids}). Anyone can register one, so "
                "check whose it is before you give it an administrator.",
            )
        institution = Institution(id=new_id(), name=institution_name, created_at=created)
        db.add(institution)
        db.flush()

    user.full_name, user.password_hash, user.email_verified_at = full_name, password_hash, created
    user.institution, user.institution_id, user.role = institution, institution.id, "admin"
    _forget_links(db, user.id, "verify")
    db.flush()
    if institution_id is None:
        _audit_operator(rt, db, "institution.created", user, ("institution", institution.id))
    _audit_operator(rt, db, "institution.member_joined", user, ("user", user.id), role="admin")
    return user


def reset_second_factor(rt: Runtime, db: Session, email: str) -> bool:
    """For somebody who lost phone and recovery codes. Returns whether it was turned on."""
    user = find(db, email, lock=True)
    if user is None:
        raise ApiError(404, "not_found", "There is no account with this address.")
    if not user.mfa_enabled:
        return False
    remove_second_factor(rt, db, user)
    _audit_operator(rt, db, "auth.second_factor_disabled", user, ("user", user.id))
    return True


def replace_password(rt: Runtime, db: Session, email: str, password: str) -> None:
    """For somebody who forgot it on a server that cannot send mail. The second factor stays."""
    check_new_password(password, email)
    password_hash = rt.passwords.hash(password)
    user = find(db, email, lock=True)
    if user is None or user.email_verified_at is None:
        raise ApiError(404, "not_found", "There is no account with this address.")
    user.password_hash = password_hash
    _forget_links(db, user.id, "reset")
    ended = rt.sessions.end_all(db, user.id)
    rt.lockout.succeed(db, user.email)
    _audit_operator(rt, db, "auth.password_reset", user, ("user", user.id), sessions_ended=ended)
    rt.send_after_commit(db, rt.messages.password_changed(user.email))


# --------------------------------------------------------------------------------- cleanup


def purge(db: Session) -> None:
    """Removes links nobody can use any more and accounts whose address was never confirmed."""
    now = clock.utcnow()
    unconfirmed = select(User.id).where(User.email_verified_at.is_(None))
    db.execute(
        delete(EmailToken)
        .where(EmailToken.expires_at <= now - timedelta(days=1), EmailToken.user_id.not_in(unconfirmed))
        .execution_options(synchronize_session=False)
    )
    db.execute(
        delete(User)
        .where(User.email_verified_at.is_(None), User.created_at <= now - timedelta(days=7))
        .execution_options(synchronize_session=False)
    )
    db.execute(
        delete(Invitation)
        .where(Invitation.expires_at <= now - timedelta(days=30))
        .execution_options(synchronize_session=False)
    )
