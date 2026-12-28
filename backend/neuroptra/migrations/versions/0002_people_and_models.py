"""Where a person says they work; who may change a model, and who has approved a corrected one.

Revision: 0002
Replaces: 0001
Created: 2026-12-28 15:40:00
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "0002"
down_revision = "0001"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("users", sa.Column("affiliation", sa.String(length=200), nullable=True))
    op.add_column("meshes", sa.Column("owner_only", sa.Boolean(), server_default=sa.false(), nullable=False))
    op.add_column("meshes", sa.Column("reviewed_version_id", sa.String(length=32), nullable=True))
    reviewer = sa.ForeignKey("users.id", name=op.f("fk_meshes_reviewed_by_users"))
    # SQLite can only add a foreign key together with its column
    op.add_column(
        "meshes",
        sa.Column("reviewed_by", sa.String(length=32), reviewer, nullable=True),
        inline_references=True,
    )
    op.add_column("meshes", sa.Column("reviewed_at", sa.DateTime(timezone=True), nullable=True))


def downgrade() -> None:
    for column in ("reviewed_at", "reviewed_by", "reviewed_version_id", "owner_only"):
        op.drop_column("meshes", column)
    op.drop_column("users", "affiliation")
