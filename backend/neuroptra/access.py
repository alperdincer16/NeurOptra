"""Who may do what with a case. The only place where this is decided.

* The owner may do everything.
* A share grants viewing or editing until it expires, and only as long as the policy of the
  owner's institution permits sharing with that person.
* The role ``viewer`` never changes anything, whatever else applies.
* The role ``admin`` gives no access to cases at all.
* An archived case stays as it is for everybody, until its owner makes it active again.
"""

from __future__ import annotations

from typing import Any, Literal

from sqlalchemy import ColumnElement, Select, and_, or_, select
from sqlalchemy.orm import aliased

from neuroptra import clock
from neuroptra.db import Session
from neuroptra.errors import forbidden
from neuroptra.models import Case, Institution, Share, User

Permission = Literal["owner", "edit", "view"]
# "contribute" is for what everybody who sees a case may do except the role "viewer": to comment
# on it and to make a copy
Need = Literal["owner", "edit", "contribute", "view"]
_RANK: dict[str, int] = {"view": 1, "contribute": 1, "edit": 2, "owner": 3}
READ_ONLY_ROLE = "viewer"


def share_applies(user: User) -> ColumnElement[bool]:
    """Join condition: a share of this case with this person that is in force right now."""
    owner, policy = aliased(User), aliased(Institution)
    permitted = (
        select(owner.id)
        .outerjoin(policy, policy.id == owner.institution_id)
        .where(
            owner.id == Case.owner_id,
            or_(
                owner.institution_id.is_(None),
                owner.institution_id == user.institution_id,
                policy.allow_external_sharing.is_(True),
            ),
        )
    )
    return and_(
        Share.case_id == Case.id,
        Share.user_id == user.id,
        or_(Share.expires_at.is_(None), Share.expires_at > clock.utcnow()),
        permitted.exists(),
    )


def visible_cases(user: User) -> Select[Any]:
    """Selects ``(Case, permission of the share or None)`` for every case the person may see."""
    return (
        select(Case, Share.permission)
        .outerjoin(Share, share_applies(user))
        .where(
            Case.deleted_at.is_(None),
            or_(Case.owner_id == user.id, Share.id.is_not(None)),
        )
    )


def permission_of(user: User, case: Case, shared: str | None) -> Permission:
    if user.role == READ_ONLY_ROLE:
        return "view"
    if case.owner_id == user.id:
        return "owner"
    return "edit" if shared == "edit" else "view"


def find_case(db: Session, user: User, case_id: str) -> tuple[Case, Permission] | None:
    row = db.execute(visible_cases(user).where(Case.id == case_id)).first()
    if row is None:
        return None
    case, shared = row
    return case, permission_of(user, case, shared)


def check_permission(user: User, permission: Permission, need: Need) -> None:
    """Raises 403 for a person who can see the case but not do this."""
    if user.role == READ_ONLY_ROLE and need != "view":
        raise forbidden(
            "Your role allows viewing cases, not changing them. Ask an administrator for another role.",
            "read_only_role",
        )
    if _RANK[permission] >= _RANK[need]:
        return
    if need == "owner":
        raise forbidden("Only the owner of the case can do this.", "owner_only")
    raise forbidden(
        "This case is shared with you for viewing only. Ask its owner for permission to edit.",
        "view_only",
    )


def refuse_archived(case: Case) -> None:
    """For everything that needs the right to edit and changes the case."""
    if case.status == "archived":
        # 403 and not 409: the workstation takes every 409 for a change that somebody else has saved
        raise forbidden("This case is archived. Move it back to active to change it.", "case_archived")


def refuse_read_only_role(user: User) -> None:
    """For actions that need no particular case, such as creating one."""
    if user.role == READ_ONLY_ROLE:
        raise forbidden(
            "Your role allows viewing cases, not creating them. Ask an administrator for another role.",
            "read_only_role",
        )


def external_sharing_allowed(owner: User, grantee: User) -> bool:
    if owner.institution is None or owner.institution_id == grantee.institution_id:
        return True
    return owner.institution.allow_external_sharing
