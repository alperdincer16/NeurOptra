"""Shares and comments (docs/API.md section 13)."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter
from sqlalchemy import select

from neuroptra import clock
from neuroptra.api import bodies
from neuroptra.db import new_id
from neuroptra.deps import (
    CaseContext,
    CaseContribute,
    CaseOwner,
    CaseView,
    CommentChange,
    ShareOwner,
    ShareView,
)
from neuroptra.errors import forbidden, invalid
from neuroptra.models import Comment, Plan, Share
from neuroptra.schemas.cases import (
    CommentAnchor,
    CommentIn,
    CommentOut,
    CommentPatch,
    ShareGiven,
    ShareIn,
    ShareOut,
    SharePatch,
)
from neuroptra.schemas.common import PersonRef
from neuroptra.services import sharing

router = APIRouter()


def _who(share: Share) -> dict[str, Any]:
    """With the address, because the person may be unknown to those who read the audit trail."""
    return {"user_id": share.user_id, "email": share.user.email}


def _terms(share: Share) -> dict[str, Any]:
    return {
        **_who(share),
        "permission": share.permission,
        "expires_at": share.expires_at.isoformat(timespec="seconds") if share.expires_at else None,
    }


@router.get("/cases/{case_id}/shares", tags=["Sharing"])
def list_shares(ctx: CaseView) -> list[ShareOut]:
    return [sharing.present(share, ctx.case.owner) for share in sharing.list_of(ctx.db, ctx.case.id)]


@router.post("/cases/{case_id}/shares", status_code=201, tags=["Sharing"])
def share_case(body: ShareIn, ctx: CaseOwner) -> ShareGiven:
    person_id = sharing.find_grantee(ctx.rt, ctx.case, body, ctx.ip)
    share, new = sharing.grant(ctx.db, ctx.lock_case(), ctx.user, person_id, body)
    told = new and sharing.tell(ctx.rt, ctx.db, ctx.case, share)
    ctx.audit("share.created", "share", share.id, _terms(share))
    return ShareGiven(**dict(sharing.present(share, ctx.case.owner)), notified=told)


@router.patch("/shares/{share_id}", tags=["Sharing"])
def update_share(body: SharePatch, ctx: ShareOwner) -> ShareOut:
    values = bodies.sent(body, required=("permission",))
    share = ctx.lock()
    if "permission" in values:
        share.permission = values["permission"]
        sharing.limit_end(share, ctx.case)
    if "expires_at" in values:
        sharing.change_end(share, ctx.case, values["expires_at"])
    ctx.audit("share.updated", "share", share.id, _terms(share))
    ctx.db.flush()
    return sharing.present(share, ctx.case.owner)


@router.delete("/shares/{share_id}", status_code=204, tags=["Sharing"])
def revoke_share(ctx: ShareView) -> None:
    """The owner can end any share, everybody else only their own."""
    if ctx.item.user_id != ctx.user.id:
        ctx.require("owner")
    share = ctx.lock()
    ctx.audit("share.deleted", "share", share.id, _who(share))
    ctx.db.delete(share)


# -------------------------------------------------------------------------------- comments


def _present(comment: Comment) -> CommentOut:
    author = comment.user
    return CommentOut(
        id=comment.id,
        user=PersonRef(id=author.id, full_name=author.full_name),
        body=comment.body,
        anchor=comment.anchor,
        resolved=comment.resolved,
        created_at=comment.created_at,
    )


def _anchor(ctx: CaseContext, wanted: CommentAnchor | None) -> dict[str, Any] | None:
    if wanted is None:
        return None
    if wanted.plan_id is not None:
        plan = ctx.db.get(Plan, wanted.plan_id)
        if plan is None or plan.case_id != ctx.case.id:
            raise invalid("This case has no such plan.", field="anchor.plan_id")
    return wanted.model_dump(exclude_none=True, mode="json") or None


@router.get("/cases/{case_id}/comments", tags=["Comments"])
def list_comments(ctx: CaseView) -> list[CommentOut]:
    query = select(Comment).where(Comment.case_id == ctx.case.id)
    return [_present(item) for item in ctx.db.scalars(query.order_by(Comment.created_at, Comment.id))]


@router.post("/cases/{case_id}/comments", status_code=201, tags=["Comments"])
def create_comment(body: CommentIn, ctx: CaseContribute) -> CommentOut:
    comment = Comment(
        id=new_id(),
        case_id=ctx.case.id,
        user_id=ctx.user.id,
        user=ctx.user,
        body=body.body,
        anchor=_anchor(ctx, body.anchor),
        resolved=False,
        created_at=clock.utcnow(),
    )
    ctx.db.add(comment)
    ctx.audit("comment.created", "comment", comment.id)
    return _present(comment)


@router.patch("/comments/{comment_id}", tags=["Comments"])
def update_comment(body: CommentPatch, ctx: CommentChange) -> CommentOut:
    """Everybody can mark a comment as resolved."""
    values = bodies.sent(body, required=("body", "resolved"))
    comment = ctx.lock()
    if "body" in values and comment.user_id != ctx.user.id:
        raise forbidden("Only the person who wrote a comment can change its text.", "not_the_author")
    if fields := sorted(name for name, value in values.items() if getattr(comment, name) != value):
        for name in fields:
            setattr(comment, name, values[name])
        ctx.audit("comment.updated", "comment", comment.id, {"fields": fields})
        ctx.db.flush()
    return _present(comment)


@router.delete("/comments/{comment_id}", status_code=204, tags=["Comments"])
def delete_comment(ctx: CommentChange) -> None:
    if ctx.item.user_id != ctx.user.id:
        ctx.require("owner")
    comment = ctx.lock()
    ctx.db.delete(comment)
    ctx.audit("comment.deleted", "comment", comment.id, {"author_id": comment.user_id})
