"""Accounts, sessions and institutions."""

from __future__ import annotations

from datetime import datetime
from typing import Annotated, Any, Literal

from email_validator import SPECIAL_USE_DOMAIN_NAMES, EmailNotValidError, validate_email
from pydantic import AfterValidator, Field, StringConstraints

from neuroptra.schemas.common import Id, Line, Model, PersonName, PersonWithEmail, Role
from neuroptra.security.sessions import AuthStatus

# Names that never exist on the public internet are real mail domains inside hospital networks
for _name in ("local", "localhost", "test"):
    if _name in SPECIAL_USE_DOMAIN_NAMES:
        SPECIAL_USE_DOMAIN_NAMES.remove(_name)


def _address(value: str) -> str:
    """Normalized and lower case."""
    try:
        address = validate_email(value.strip(), check_deliverability=False, globally_deliverable=False)
    except EmailNotValidError:
        raise ValueError("Enter a valid email address.") from None
    return address.normalized.lower()


def _address_or_text(value: str) -> str:
    """For signing in: a malformed address is a wrong one, not a different kind of error."""
    try:
        return _address(value)
    except ValueError:
        return value.replace("\0", " ").strip().lower()


Email = Annotated[str, StringConstraints(max_length=254), AfterValidator(_address)]
# Not cleaned or trimmed: a password is exactly what was typed
Password = Annotated[str, StringConstraints(min_length=1, max_length=1024)]
Token = Annotated[str, StringConstraints(min_length=1, max_length=200)]
Code = Annotated[str, StringConstraints(min_length=1, max_length=64)]
Short = Annotated[Line, StringConstraints(max_length=100, strip_whitespace=True)]
Workplace = Annotated[Line, StringConstraints(max_length=200, strip_whitespace=True)]


class InstitutionRef(Model):
    id: str
    name: str


class UserOut(Model):
    id: str
    email: str
    full_name: str
    title: str | None
    specialty: str | None
    affiliation: str | None
    role: Role
    institution: InstitutionRef | None
    email_verified: bool
    mfa_enabled: bool
    created_at: datetime


class AuthState(Model):
    status: AuthStatus
    user: UserOut | None
    csrf_token: str | None
    idle_timeout_seconds: int
    expires_at: datetime | None
    # Whether anybody can create an account here, for the pages that offer it
    registration: Literal["open", "invitation"]


class RegisterIn(Model):
    email: Email
    password: Password
    full_name: PersonName
    account_type: Literal["individual", "institutional"] = "individual"
    institution_name: PersonName | None = None
    invite_token: Token | None = None
    # With an invitation for an account that uses two-factor authentication
    code: Code | None = None


class TokenIn(Model):
    token: Token


class EmailIn(Model):
    email: Email


class LoginIn(Model):
    email: Annotated[str, StringConstraints(max_length=320), AfterValidator(_address_or_text)]
    password: Password


class CodeIn(Model):
    code: Code


class ResetPasswordIn(Model):
    token: Token
    password: Password


class InvitationInfo(Model):
    email: str
    institution_name: str
    role: Role
    expires_at: datetime
    # After how many days the institution deletes archived cases, also those that somebody brings along
    archived_retention_days: int | None


class AccountPatch(Model):
    full_name: PersonName | None = None
    title: Short | None = None
    specialty: Short | None = None
    affiliation: Workplace | None = None


class PasswordChange(Model):
    current_password: Password
    new_password: Password


class MfaSetupIn(Model):
    # Needed, except right after signing in where an institution requires the second factor
    password: Password | None = None


class MfaSetup(Model):
    secret: str
    otpauth_uri: str
    qr_svg: str


class MfaDisableIn(Model):
    password: Password
    code: Code


class RecoveryCodes(Model):
    recovery_codes: list[str]


class MfaConfirmed(RecoveryCodes):
    auth: AuthState


class SessionOut(Model):
    id: str
    created_at: datetime
    last_seen: datetime
    ip: str | None
    user_agent: str | None
    current: bool


class CaseStorage(Model):
    case_id: str
    name: str
    bytes: int


class StorageUsage(Model):
    used_bytes: int
    quota_bytes: int
    by_case: list[CaseStorage]


# ------------------------------------------------------------------------------- institution


class InstitutionSettings(Model):
    idle_timeout_minutes: Annotated[int, Field(ge=5, le=240)] = 30
    require_mfa: bool = False
    allow_external_sharing: bool = False
    max_share_days: Annotated[int, Field(ge=1, le=3650)] | None = None
    archived_retention_days: Annotated[int, Field(ge=1, le=36500)] | None = None
    force_deidentification: bool = False


class InstitutionOut(Model):
    id: str
    name: str
    created_at: datetime
    member_count: int
    case_count: int
    storage_bytes: int
    settings: InstitutionSettings


class MemberOut(UserOut):
    disabled: bool
    last_login_at: datetime | None
    case_count: int


class MemberPatch(Model):
    role: Role | None = None
    disabled: bool | None = None


class TransferIn(Model):
    to_user_id: Id


class Transferred(Model):
    transferred: int


class InvitationIn(Model):
    email: Email
    role: Role


class InvitationOut(Model):
    id: str
    email: str
    role: Role
    expires_at: datetime
    created_at: datetime


class AuditEntryOut(Model):
    id: str
    created_at: datetime
    user: PersonWithEmail | None
    action: str
    resource_type: str
    resource_id: str | None
    case_id: str | None
    ip: str | None
    detail: dict[str, Any]
    people: dict[str, str]  # the names of those whom the details mention, by identifier


class AuditVerification(Model):
    ok: bool
    checked: int
    first_broken_id: str | None


class OutboxEmailOut(Model):
    id: str
    to: str
    subject: str
    body: str
    link: str | None
    created_at: datetime
