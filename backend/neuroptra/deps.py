"""Request dependencies: the signed-in person, the resource in the path and the request body.

Routers never load a resource by its id themselves. They declare one of the guards at the end
of this module, for example::

    @router.get("/series/{series_id}")
    def read(series: SeriesView) -> SeriesOut: ...

A guard finds the resource through its case, answers 404 when the person may not see it and 403
when they may not do this with it. ``api/protection.py`` refuses to start the application when a
route with a path parameter has no guard for it.
"""

from __future__ import annotations

import ipaddress
from collections.abc import Callable, Iterable, Iterator
from dataclasses import dataclass
from datetime import timedelta
from functools import cached_property
from inspect import Parameter, Signature
from typing import Annotated, Any, Generic, TypeVar

from fastapi import Depends, Path, Request
from sqlalchemy import select

from neuroptra import clock
from neuroptra.access import Need, Permission, check_permission, find_case, refuse_archived
from neuroptra.db import Base, Session, insert_if_absent, lock_row
from neuroptra.errors import ApiError, forbidden, not_found
from neuroptra.models import (
    Blob,
    Case,
    CaseUserState,
    Comment,
    Invitation,
    Job,
    Mesh,
    MeshVersion,
    Plan,
    Registration,
    Segmentation,
    Series,
    Share,
    Tractogram,
    Upload,
    User,
    UserSession,
)
from neuroptra.runtime import Runtime
from neuroptra.security.sessions import COOKIE, AuthStatus, auth_status
from neuroptra.storage.vault import CaseKeyDestroyedError, CaseVault, open_vault

SAFE_METHODS = frozenset({"GET", "HEAD", "OPTIONS"})
# Opening a case is written to the audit trail once per person and period, not per request
ACCESS_LOG_INTERVAL = timedelta(minutes=15)
_LAST_CHECK = "neuroptra.last_check"  # in Session.info


# --------------------------------------------------------------------- process and database


def get_runtime(request: Request) -> Runtime:
    runtime: Runtime = request.app.state.runtime
    return runtime


RuntimeDep = Annotated[Runtime, Depends(get_runtime)]


def get_db(request: Request, rt: RuntimeDep) -> Iterator[Session]:
    """One session per request. It commits before the response is sent, so a client that has its
    answer can rely on it, and an error while committing still becomes an error response."""
    session = rt.db.session(write=request.method not in SAFE_METHODS)
    try:
        yield session
        if (last_check := session.info.pop(_LAST_CHECK, None)) is not None:
            session.flush()
            last_check()
        session.commit()
    except BaseException:
        session.rollback()
        raise
    finally:
        session.close()


DbSession = Annotated[Session, Depends(get_db, scope="function")]


# ------------------------------------------------------------------------------- the person


def client_ip(request: Request, rt: Runtime) -> str | None:
    """The peer address, or what a trusted proxy says it is.

    X-Forwarded-For is read from the right: every entry was added by the hop after it, so the
    first address that is not one of our proxies is the last one we can believe.
    """
    if request.client is None:
        return None
    address = request.client.host
    networks = rt.settings.trusted_proxy_networks
    if not networks:
        return address
    hops = ",".join(request.headers.getlist("x-forwarded-for")).split(",")
    for hop in reversed([hop.strip() for hop in hops if hop.strip()]):
        try:
            current, candidate = ipaddress.ip_address(address), ipaddress.ip_address(hop)
        except ValueError:
            break
        if not any(current in network for network in networks):
            break
        address = str(candidate)
    return address


def is_background(request: Request) -> bool:
    return request.headers.get("x-background") == "1"


@dataclass(slots=True)
class Principal:
    """The person behind a request and the session they use."""

    user: User
    session: UserSession
    status: AuthStatus
    token: str
    ip: str | None


def _cookie_header(value: str, settings_secure: bool, *, max_age: int | None = None) -> str:
    parts = [f"{COOKIE}={value}", "Path=/", "HttpOnly", "SameSite=Strict"]
    if settings_secure:
        parts.append("Secure")
    if max_age is not None:
        parts.append(f"Max-Age={max_age}")
    return "; ".join(parts)


def session_cookie(rt: Runtime, token: str) -> str:
    """No Max-Age: the browser forgets it when it closes, the server decides when it expires."""
    return _cookie_header(token, rt.settings.secure_cookies)


def expired_cookie(rt: Runtime) -> str:
    return _cookie_header("", rt.settings.secure_cookies, max_age=0)


def get_principal(request: Request, rt: RuntimeDep, db: DbSession) -> Principal | None:
    """The person of a live session in any state, or None. Checks the CSRF token on writes."""
    token = request.cookies.get(COOKIE)
    if not token:
        return None
    found = rt.sessions.find(db, token)
    db.commit()  # nothing below, and no request body, is waited for inside a transaction
    if found is None:
        request.state.session_ended = True
        return None
    session, user = found
    request.state.user_id = user.id
    if request.method not in SAFE_METHODS and not rt.sessions.csrf_matches(
        token, request.headers.get("x-csrf-token", "")
    ):
        raise forbidden("The request could not be verified. Reload the page and try again.", "csrf_failed")
    if not is_background(request) and rt.sessions.needs_touch(session):
        with rt.db.write() as other:
            rt.sessions.touch(other, session)
    return Principal(user, session, auth_status(user, session), token, client_ip(request, rt))


MaybePrincipal = Annotated[Principal | None, Depends(get_principal)]


def require_session(request: Request, rt: RuntimeDep, principal: MaybePrincipal) -> Principal:
    """Any live session, also one that still waits for its second factor."""
    if principal is not None:
        return principal
    if getattr(request.state, "session_ended", False):
        raise ApiError(
            401,
            "session_expired",
            "Your session has ended. Sign in again to continue.",
            headers={"Set-Cookie": expired_cookie(rt)},
        )
    raise ApiError(401, "not_authenticated", "Sign in to continue.")


def require_signed_in(principal: Annotated[Principal, Depends(require_session)]) -> Principal:
    if principal.status == "mfa_required":
        raise ApiError(401, "mfa_required", "Enter the code of your authenticator app to finish signing in.")
    if principal.status == "mfa_enrollment_required":
        raise ApiError(
            401,
            "mfa_enrollment_required",
            "Your institution requires two-factor authentication. Set it up to continue.",
        )
    return principal


AnySession = Annotated[Principal, Depends(require_session)]
SignedIn = Annotated[Principal, Depends(require_signed_in)]


def require_admin(principal: SignedIn) -> Principal:
    if principal.user.role != "admin" or principal.user.institution_id is None:
        raise forbidden("Only administrators of an institution can do this.", "admin_only")
    return principal


Administrator = Annotated[Principal, Depends(require_admin)]


# ------------------------------------------------------------------------------- cases


class CaseContext:
    """One request's access to one case. Services take it instead of an id."""

    def __init__(
        self,
        rt: Runtime,
        db: Session,
        principal: Principal,
        case: Case,
        permission: Permission,
        *,
        active: bool = False,
    ) -> None:
        """``active``: the request is only carried out if the case is not archived."""
        self.rt = rt
        self.db = db
        self.principal = principal
        self.user = principal.user
        self.ip = principal.ip
        self.case = case
        self.permission = permission
        self._active = active
        if active:
            # The case can be archived while the request is being handled, and a route that only starts
            # a job does not lock it. So it is looked at once more at the very end.
            db.info[_LAST_CHECK] = self.lock_case

    def require(self, need: Need) -> None:
        check_permission(self.user, self.permission, need)

    def lock_case(self) -> Case:
        """The case as it is now, held until the transaction ends.

        Whatever changes a case locks it before anything else. Changes to one case then happen
        one after the other and never wait for each other in a circle.
        """
        case = lock_row(self.db, Case, self.case.id)
        if case is None or case.deleted_at is not None:
            raise not_found("case")
        if self._active:
            refuse_archived(case)
        return case

    @cached_property
    def vault(self) -> CaseVault:
        try:
            # In a unit of its own: reading and writing files must not hold a transaction open
            with self.rt.db.read() as db:
                return open_vault(db, self.rt.store, self.rt.master_keys, self.case.id)
        except CaseKeyDestroyedError:
            raise not_found("case") from None

    def storing(self) -> CaseVault:
        """The vault, for writing. What it stores is removed again when the transaction fails.

        Store files before the first statement of the transaction, because it takes time.
        """
        vault = self.vault
        self.db.after_rollback(vault.discard)
        self.db.after_commit(vault.keep)
        return vault

    def write_blob(self, kind: str, content: bytes | Iterable[bytes], *, compress: bool = False) -> Blob:
        """Stores an encrypted file and adds its row. Flush before adding rows that refer to it."""
        blob = self.storing().write(kind, content, compress=compress)
        self.db.add(blob)
        return blob

    def audit(
        self,
        action: str,
        resource_type: str,
        resource_id: str | None = None,
        detail: dict[str, Any] | None = None,
    ) -> None:
        self.rt.audit(
            self.db,
            action,
            user=self.user,
            case=self.case,
            resource_type=resource_type,
            resource_id=resource_id,
            ip=self.ip,
            detail=detail,
        )

    def audit_reading(
        self, action: str, resource_type: str, resource_id: str, detail: dict[str, Any] | None = None
    ) -> None:
        """The same for requests that only read, whose own transaction cannot write."""
        self.db.commit()
        with self.rt.db.write() as db:
            self.rt.audit(
                db,
                action,
                user=self.user,
                case=self.case,
                resource_type=resource_type,
                resource_id=resource_id,
                ip=self.ip,
                detail=detail,
            )

    def touch(self) -> None:
        """Moves the case to the top of "recently changed"."""
        self.case.updated_at = clock.utcnow()


M = TypeVar("M", bound=Base)


class ItemContext(CaseContext, Generic[M]):
    item: M
    what: str

    def lock(self) -> M:
        """The case and the item as they are now. For check-then-change."""
        self.lock_case()
        item: Any = lock_row(self.db, type(self.item), self.item.id)  # type: ignore[attr-defined]
        if item is None or getattr(item, "deleted_at", None) is not None:
            raise not_found(self.what)
        self.item = item
        return self.item


def lock_user_state(db: Session, case_id: str, user_id: str) -> CaseUserState:
    """The row about this person in this case, created when needed and locked until commit."""
    insert_if_absent(db, CaseUserState, case_id=case_id, user_id=user_id)
    state = lock_row(db, CaseUserState, (case_id, user_id))
    if state is None:
        raise not_found("case")  # deleted in this very moment
    return state


def _log_access(rt: Runtime, principal: Principal, case: Case) -> None:
    """Writes "somebody used this case" to the audit trail, whichever route they came through."""
    now = clock.utcnow()
    key = (case.id, principal.user.id)
    with rt.db.read() as db:
        state = db.get(CaseUserState, key)
        if state and state.access_logged_at and now - state.access_logged_at < ACCESS_LOG_INTERVAL:
            return
    with rt.db.write() as db:
        state = lock_user_state(db, *key)
        if state.access_logged_at and now - state.access_logged_at < ACCESS_LOG_INTERVAL:
            return  # a parallel request was faster
        state.access_logged_at = now
        rt.audit(
            db,
            "case.accessed",
            user=principal.user,
            case=case,
            resource_type="case",
            resource_id=case.id,
            ip=principal.ip,
        )


def _open_case(
    rt: Runtime,
    db: Session,
    principal: Principal,
    case_id: str,
    need: Need,
    what: str,
    *,
    active: bool = False,
    log: bool = True,
) -> tuple[Case, Permission]:
    found = find_case(db, principal.user, case_id)
    db.commit()
    if found is None:
        raise not_found(what)
    case, permission = found
    check_permission(principal.user, permission, need)
    if active:
        refuse_archived(case)
    if log:
        _log_access(rt, principal, case)
    return case, permission


def _with_signature(guard: Callable[..., Any], param: str, **more: Any) -> Callable[..., Any]:
    """Gives a guard the path parameter it checks, for FastAPI and for the protection check.
    ``more`` is what else it needs to know about the request."""
    wanted = {"rt": RuntimeDep, "db": DbSession, "principal": SignedIn, **more}
    wanted[param] = Annotated[str, Path()]
    guard.__signature__ = Signature(  # type: ignore[attr-defined]
        [Parameter(name, Parameter.KEYWORD_ONLY, annotation=kind) for name, kind in wanted.items()]
    )
    guard.guards = param  # type: ignore[attr-defined]
    return guard


def _changes_case(request: Request, need: Need) -> bool:
    """Some requests need the right to edit but only read, such as the list of unfinished uploads."""
    return need == "edit" and request.method not in SAFE_METHODS


def _case(need: Need, *, log: bool = True, archived: bool = False) -> Any:
    """``archived``: the route decides itself what it does with an archived case."""

    def guard(request: Request, rt: Runtime, db: Session, principal: Principal, case_id: str) -> CaseContext:
        active = _changes_case(request, need) and not archived
        case, permission = _open_case(rt, db, principal, case_id, need, "case", active=active, log=log)
        return CaseContext(rt, db, principal, case, permission, active=active)

    return Depends(_with_signature(guard, "case_id", request=Request))


def _item(
    model: type[M], param: str, need: Need, what: str, *, archived: frozenset[str] = frozenset()
) -> Any:
    """A guard for something that belongs to a case, addressed by its own id.

    ``archived``: the methods that an archived case allows as well.
    """

    def guard(
        request: Request, rt: Runtime, db: Session, principal: Principal, **path: str
    ) -> ItemContext[M]:
        item: Any = db.get(model, path[param])
        if item is None or getattr(item, "deleted_at", None) is not None:
            raise not_found(what)
        active = _changes_case(request, need) and request.method not in archived
        case, permission = _open_case(rt, db, principal, item.case_id, need, what, active=active)
        context: ItemContext[M] = ItemContext(rt, db, principal, case, permission, active=active)
        context.item, context.what = item, what
        return context

    return Depends(_with_signature(guard, param, request=Request))


CaseView = Annotated[CaseContext, _case("view")]
# For what a list shows about a case. Somebody who sees the list has not opened every case in it, and
# the audit trail must not say so
CaseListed = Annotated[CaseContext, _case("view", log=False)]
CaseContribute = Annotated[CaseContext, _case("contribute")]
# Everything that needs the right to edit and is not just a read is refused while a case is archived
CaseEdit = Annotated[CaseContext, _case("edit")]
# Except its own fields, because its status is one of them
CaseFields = Annotated[CaseContext, _case("edit", archived=True)]
CaseOwner = Annotated[CaseContext, _case("owner")]

# Canceling an upload adds nothing to the case, and its parts would take up storage for another day
UploadEdit = Annotated[
    ItemContext[Upload], _item(Upload, "upload_id", "edit", "upload", archived=frozenset({"DELETE"}))
]
JobView = Annotated[ItemContext[Job], _item(Job, "job_id", "view", "job")]
JobEdit = Annotated[ItemContext[Job], _item(Job, "job_id", "edit", "job")]

SeriesView = Annotated[ItemContext[Series], _item(Series, "series_id", "view", "series")]
SeriesEdit = Annotated[ItemContext[Series], _item(Series, "series_id", "edit", "series")]
RegistrationEdit = Annotated[
    ItemContext[Registration], _item(Registration, "registration_id", "edit", "registration")
]

SegmentationView = Annotated[
    ItemContext[Segmentation], _item(Segmentation, "segmentation_id", "view", "segmentation")
]
SegmentationEdit = Annotated[
    ItemContext[Segmentation], _item(Segmentation, "segmentation_id", "edit", "segmentation")
]

MeshView = Annotated[ItemContext[Mesh], _item(Mesh, "mesh_id", "view", "mesh")]
MeshEdit = Annotated[ItemContext[Mesh], _item(Mesh, "mesh_id", "edit", "mesh")]
MeshVersionView = Annotated[
    ItemContext[MeshVersion], _item(MeshVersion, "mesh_version_id", "view", "mesh version")
]
TractogramView = Annotated[ItemContext[Tractogram], _item(Tractogram, "tractogram_id", "view", "tractogram")]
TractogramEdit = Annotated[ItemContext[Tractogram], _item(Tractogram, "tractogram_id", "edit", "tractogram")]

PlanView = Annotated[ItemContext[Plan], _item(Plan, "plan_id", "view", "plan")]
PlanEdit = Annotated[ItemContext[Plan], _item(Plan, "plan_id", "edit", "plan")]

ShareView = Annotated[ItemContext[Share], _item(Share, "share_id", "view", "share")]
ShareOwner = Annotated[ItemContext[Share], _item(Share, "share_id", "owner", "share")]
CommentChange = Annotated[ItemContext[Comment], _item(Comment, "comment_id", "contribute", "comment")]


# ------------------------------------------------------------- the institution and the account


def _own_session() -> Any:
    def guard(rt: Runtime, db: Session, principal: Principal, session_id: str) -> UserSession:
        session = db.get(UserSession, session_id)
        db.commit()
        if session is None or session.user_id != principal.user.id:
            raise not_found("session")
        return session

    return Depends(_with_signature(guard, "session_id"))


def _member() -> Any:
    def guard(rt: Runtime, db: Session, principal: Principal, user_id: str) -> User:
        admin = principal.user
        member = db.get(User, user_id) if admin.role == "admin" and admin.institution_id else None
        db.commit()
        if member is None or member.institution_id != admin.institution_id:
            raise not_found("member")
        return member

    return Depends(_with_signature(guard, "user_id"))


def _invitation() -> Any:
    def guard(rt: Runtime, db: Session, principal: Principal, invitation_id: str) -> Invitation:
        admin = principal.user
        invitation = None
        if admin.role == "admin" and admin.institution_id:
            query = select(Invitation).where(
                Invitation.id == invitation_id, Invitation.institution_id == admin.institution_id
            )
            invitation = db.scalars(query).first()
        db.commit()
        if invitation is None:
            raise not_found("invitation")
        return invitation

    return Depends(_with_signature(guard, "invitation_id"))


OwnSession = Annotated[UserSession, _own_session()]
Member = Annotated[User, _member()]
OwnInvitation = Annotated[Invitation, _invitation()]
