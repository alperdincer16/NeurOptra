"""The first schema.

Revision: 0001
Replaces: nothing
Created: 2026-12-27 22:28:58.648313
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision = "0001"
down_revision = None
branch_labels = None
depends_on = None

JSON = sa.JSON().with_variant(postgresql.JSONB(), "postgresql")

# The program never changes an audit entry. These make the database refuse it, whoever asks.
_APPEND_ONLY = {
    "sqlite": [
        f"""
        CREATE TRIGGER audit_entries_refuse_{event.lower()} BEFORE {event} ON audit_entries
        BEGIN SELECT RAISE(ABORT, 'The audit trail cannot be changed.'); END
        """
        for event in ("UPDATE", "DELETE")
    ],
    "postgresql": [
        """
        CREATE FUNCTION refuse_audit_change() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'The audit trail cannot be changed.'; END $$
        """,
        """
        CREATE TRIGGER audit_entries_refuse_change BEFORE UPDATE OR DELETE ON audit_entries
        FOR EACH ROW EXECUTE FUNCTION refuse_audit_change()
        """,
        """
        CREATE TRIGGER audit_entries_refuse_truncate BEFORE TRUNCATE ON audit_entries
        FOR EACH STATEMENT EXECUTE FUNCTION refuse_audit_change()
        """,
    ],
}


def upgrade() -> None:
    op.create_table(
        "audit_chains",
        sa.Column("chain", sa.String(length=48), nullable=False),
        sa.Column("length", sa.BigInteger(), nullable=False),
        sa.Column("last_hash", sa.String(length=64), nullable=False),
        sa.Column("key_id", sa.String(length=20), nullable=False),
        sa.Column("seal", sa.String(length=64), nullable=False),
        sa.PrimaryKeyConstraint("chain", name=op.f("pk_audit_chains")),
    )
    op.create_table(
        "audit_entries",
        sa.Column("id", sa.String(length=32), nullable=False),
        sa.Column("chain", sa.String(length=48), nullable=False),
        sa.Column("seq", sa.BigInteger(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("user_id", sa.String(length=32), nullable=True),
        sa.Column("action", sa.String(length=60), nullable=False),
        sa.Column("resource_type", sa.String(length=30), nullable=False),
        sa.Column("resource_id", sa.String(length=64), nullable=True),
        sa.Column("case_id", sa.String(length=32), nullable=True),
        sa.Column("ip", sa.String(length=64), nullable=True),
        sa.Column("detail", sa.Text(), nullable=False),
        sa.Column("key_id", sa.String(length=20), nullable=False),
        sa.Column("previous_hash", sa.String(length=64), nullable=False),
        sa.Column("hash", sa.String(length=64), nullable=False),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_audit_entries")),
        sa.UniqueConstraint("chain", "seq", name=op.f("uq_audit_entries_chain_seq")),
    )
    op.create_index(
        op.f("ix_audit_entries_case_id_created_at"), "audit_entries", ["case_id", "created_at"], unique=False
    )
    op.create_index(
        op.f("ix_audit_entries_chain_action_seq"), "audit_entries", ["chain", "action", "seq"], unique=False
    )
    op.create_index(
        op.f("ix_audit_entries_chain_user_id_seq"), "audit_entries", ["chain", "user_id", "seq"], unique=False
    )
    op.create_table(
        "institutions",
        sa.Column("id", sa.String(length=32), nullable=False),
        sa.Column("name", sa.String(length=200), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("idle_timeout_minutes", sa.Integer(), nullable=False),
        sa.Column("require_mfa", sa.Boolean(), nullable=False),
        sa.Column("allow_external_sharing", sa.Boolean(), nullable=False),
        sa.Column("max_share_days", sa.Integer(), nullable=True),
        sa.Column("archived_retention_days", sa.Integer(), nullable=True),
        sa.Column("force_deidentification", sa.Boolean(), nullable=False),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_institutions")),
    )
    op.create_table(
        "login_attempts",
        sa.Column("id", sa.String(length=32), nullable=False),
        sa.Column("account", sa.String(length=64), nullable=False),
        sa.Column("ip", sa.String(length=64), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_login_attempts")),
    )
    op.create_index(
        op.f("ix_login_attempts_account_created_at"),
        "login_attempts",
        ["account", "created_at"],
        unique=False,
    )
    op.create_index(
        op.f("ix_login_attempts_ip_created_at"), "login_attempts", ["ip", "created_at"], unique=False
    )
    op.create_table(
        "outbox",
        sa.Column("id", sa.String(length=32), nullable=False),
        sa.Column("to", sa.String(length=320), nullable=False),
        sa.Column("subject", sa.String(length=300), nullable=False),
        sa.Column("body", sa.Text(), nullable=False),
        sa.Column("link", sa.Text(), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_outbox")),
    )
    op.create_index(op.f("ix_outbox_created_at"), "outbox", ["created_at"], unique=False)
    op.create_table(
        "users",
        sa.Column("id", sa.String(length=32), nullable=False),
        sa.Column("email", sa.String(length=320), nullable=False),
        sa.Column("full_name", sa.String(length=200), nullable=False),
        sa.Column("title", sa.String(length=100), nullable=True),
        sa.Column("specialty", sa.String(length=100), nullable=True),
        sa.Column("role", sa.String(length=20), nullable=False),
        sa.Column("institution_id", sa.String(length=32), nullable=True),
        sa.Column("password_hash", sa.String(length=255), nullable=False),
        sa.Column("email_verified_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("disabled_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("totp_secret", sa.LargeBinary(), nullable=True),
        sa.Column("totp_pending", sa.LargeBinary(), nullable=True),
        sa.Column("totp_key_id", sa.String(length=20), nullable=True),
        sa.Column("totp_last_step", sa.BigInteger(), nullable=True),
        sa.Column("mfa_enabled_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("preferences", JSON, nullable=False),
        sa.Column("last_login_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.ForeignKeyConstraint(
            ["institution_id"], ["institutions.id"], name=op.f("fk_users_institution_id_institutions")
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_users")),
        sa.UniqueConstraint("email", name=op.f("uq_users_email")),
    )
    op.create_index(op.f("ix_users_institution_id"), "users", ["institution_id"], unique=False)
    op.create_table(
        "cases",
        sa.Column("id", sa.String(length=32), nullable=False),
        sa.Column("owner_id", sa.String(length=32), nullable=False),
        sa.Column("case_identifier", sa.String(length=100), nullable=False),
        sa.Column("name", sa.String(length=200), nullable=False),
        sa.Column("contains_phi", sa.Boolean(), nullable=False),
        sa.Column("pathology", sa.String(length=200), nullable=True),
        sa.Column("region", sa.String(length=30), nullable=True),
        sa.Column("procedure", sa.String(length=200), nullable=True),
        sa.Column("notes", sa.Text(), nullable=True),
        sa.Column("tags", JSON, nullable=False),
        sa.Column("status", sa.String(length=10), nullable=False),
        sa.Column("archived_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("is_sample", sa.Boolean(), nullable=False),
        sa.Column("reference_series_id", sa.String(length=32), nullable=True),
        sa.Column("thumbnail_blob_id", sa.String(length=32), nullable=True),
        sa.Column("thumbnail_type", sa.String(length=20), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("deleted_at", sa.DateTime(timezone=True), nullable=True),
        sa.ForeignKeyConstraint(["owner_id"], ["users.id"], name=op.f("fk_cases_owner_id_users")),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_cases")),
    )
    op.create_index(
        op.f("ix_cases_owner_id_status_updated_at"),
        "cases",
        ["owner_id", "status", "updated_at"],
        unique=False,
    )
    op.create_index(op.f("ix_cases_status_archived_at"), "cases", ["status", "archived_at"], unique=False)
    op.create_table(
        "email_tokens",
        sa.Column("id", sa.String(length=32), nullable=False),
        sa.Column("user_id", sa.String(length=32), nullable=False),
        sa.Column("purpose", sa.String(length=20), nullable=False),
        sa.Column("token_hash", sa.String(length=64), nullable=False),
        sa.Column("payload", JSON, nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("used_at", sa.DateTime(timezone=True), nullable=True),
        sa.ForeignKeyConstraint(
            ["user_id"], ["users.id"], name=op.f("fk_email_tokens_user_id_users"), ondelete="CASCADE"
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_email_tokens")),
        sa.UniqueConstraint("token_hash", name=op.f("uq_email_tokens_token_hash")),
    )
    op.create_index(op.f("ix_email_tokens_user_id"), "email_tokens", ["user_id"], unique=False)
    op.create_table(
        "invitations",
        sa.Column("id", sa.String(length=32), nullable=False),
        sa.Column("institution_id", sa.String(length=32), nullable=False),
        sa.Column("email", sa.String(length=320), nullable=False),
        sa.Column("role", sa.String(length=20), nullable=False),
        sa.Column("token_hash", sa.String(length=64), nullable=False),
        sa.Column("created_by", sa.String(length=32), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("accepted_at", sa.DateTime(timezone=True), nullable=True),
        sa.ForeignKeyConstraint(["created_by"], ["users.id"], name=op.f("fk_invitations_created_by_users")),
        sa.ForeignKeyConstraint(
            ["institution_id"], ["institutions.id"], name=op.f("fk_invitations_institution_id_institutions")
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_invitations")),
        sa.UniqueConstraint("token_hash", name=op.f("uq_invitations_token_hash")),
    )
    op.create_index(op.f("ix_invitations_institution_id"), "invitations", ["institution_id"], unique=False)
    op.create_table(
        "recovery_codes",
        sa.Column("id", sa.String(length=32), nullable=False),
        sa.Column("user_id", sa.String(length=32), nullable=False),
        sa.Column("code_hash", sa.String(length=64), nullable=False),
        sa.Column("used_at", sa.DateTime(timezone=True), nullable=True),
        sa.ForeignKeyConstraint(
            ["user_id"], ["users.id"], name=op.f("fk_recovery_codes_user_id_users"), ondelete="CASCADE"
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_recovery_codes")),
    )
    op.create_index(op.f("ix_recovery_codes_user_id"), "recovery_codes", ["user_id"], unique=False)
    op.create_table(
        "sessions",
        sa.Column("id", sa.String(length=32), nullable=False),
        sa.Column("user_id", sa.String(length=32), nullable=False),
        sa.Column("token_hash", sa.String(length=64), nullable=False),
        sa.Column("mfa_passed", sa.Boolean(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("last_seen", sa.DateTime(timezone=True), nullable=False),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("ip", sa.String(length=64), nullable=True),
        sa.Column("user_agent", sa.String(length=300), nullable=True),
        sa.ForeignKeyConstraint(
            ["user_id"], ["users.id"], name=op.f("fk_sessions_user_id_users"), ondelete="CASCADE"
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_sessions")),
        sa.UniqueConstraint("token_hash", name=op.f("uq_sessions_token_hash")),
    )
    op.create_index(op.f("ix_sessions_user_id"), "sessions", ["user_id"], unique=False)
    op.create_table(
        "blobs",
        sa.Column("id", sa.String(length=32), nullable=False),
        sa.Column("case_id", sa.String(length=32), nullable=False),
        sa.Column("kind", sa.String(length=20), nullable=False),
        sa.Column("encoding", sa.String(length=10), nullable=True),
        sa.Column("size", sa.BigInteger(), nullable=False),
        sa.Column("stored_size", sa.BigInteger(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.ForeignKeyConstraint(
            ["case_id"], ["cases.id"], name=op.f("fk_blobs_case_id_cases"), ondelete="CASCADE"
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_blobs")),
    )
    op.create_index(op.f("ix_blobs_case_id_kind"), "blobs", ["case_id", "kind"], unique=False)
    op.create_table(
        "case_keys",
        sa.Column("case_id", sa.String(length=32), nullable=False),
        sa.Column("master_key_id", sa.String(length=20), nullable=False),
        sa.Column("wrapped_key", sa.LargeBinary(), nullable=False),
        sa.Column("uid_salt", sa.LargeBinary(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.ForeignKeyConstraint(
            ["case_id"], ["cases.id"], name=op.f("fk_case_keys_case_id_cases"), ondelete="CASCADE"
        ),
        sa.PrimaryKeyConstraint("case_id", name=op.f("pk_case_keys")),
    )
    op.create_index(op.f("ix_case_keys_master_key_id"), "case_keys", ["master_key_id"], unique=False)
    op.create_table(
        "case_user_state",
        sa.Column("case_id", sa.String(length=32), nullable=False),
        sa.Column("user_id", sa.String(length=32), nullable=False),
        sa.Column("last_opened_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("access_logged_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("workspace", JSON, nullable=True),
        sa.ForeignKeyConstraint(
            ["case_id"], ["cases.id"], name=op.f("fk_case_user_state_case_id_cases"), ondelete="CASCADE"
        ),
        sa.ForeignKeyConstraint(
            ["user_id"], ["users.id"], name=op.f("fk_case_user_state_user_id_users"), ondelete="CASCADE"
        ),
        sa.PrimaryKeyConstraint("case_id", "user_id", name=op.f("pk_case_user_state")),
    )
    op.create_index(op.f("ix_case_user_state_user_id"), "case_user_state", ["user_id"], unique=False)
    op.create_table(
        "comments",
        sa.Column("id", sa.String(length=32), nullable=False),
        sa.Column("case_id", sa.String(length=32), nullable=False),
        sa.Column("user_id", sa.String(length=32), nullable=False),
        sa.Column("body", sa.Text(), nullable=False),
        sa.Column("anchor", JSON, nullable=True),
        sa.Column("resolved", sa.Boolean(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.ForeignKeyConstraint(
            ["case_id"], ["cases.id"], name=op.f("fk_comments_case_id_cases"), ondelete="CASCADE"
        ),
        sa.ForeignKeyConstraint(["user_id"], ["users.id"], name=op.f("fk_comments_user_id_users")),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_comments")),
    )
    op.create_index(
        op.f("ix_comments_case_id_created_at"), "comments", ["case_id", "created_at"], unique=False
    )
    op.create_table(
        "jobs",
        sa.Column("id", sa.String(length=32), nullable=False),
        sa.Column("case_id", sa.String(length=32), nullable=False),
        sa.Column("created_by", sa.String(length=32), nullable=True),
        sa.Column("kind", sa.String(length=12), nullable=False),
        sa.Column("status", sa.String(length=10), nullable=False),
        sa.Column("progress", sa.Double(), nullable=False),
        sa.Column("stage", sa.String(length=200), nullable=False),
        sa.Column("params", JSON, nullable=False),
        sa.Column("result", JSON, nullable=True),
        sa.Column("error", sa.Text(), nullable=True),
        sa.Column("cancel_requested", sa.Boolean(), nullable=False),
        sa.Column("attempts", sa.Integer(), nullable=False),
        sa.Column("worker", sa.String(length=100), nullable=True),
        sa.Column("heartbeat_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
        sa.ForeignKeyConstraint(
            ["case_id"], ["cases.id"], name=op.f("fk_jobs_case_id_cases"), ondelete="CASCADE"
        ),
        sa.ForeignKeyConstraint(["created_by"], ["users.id"], name=op.f("fk_jobs_created_by_users")),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_jobs")),
    )
    op.create_index(op.f("ix_jobs_case_id_created_at"), "jobs", ["case_id", "created_at"], unique=False)
    op.create_index(op.f("ix_jobs_status_heartbeat_at"), "jobs", ["status", "heartbeat_at"], unique=False)
    op.create_table(
        "plans",
        sa.Column("id", sa.String(length=32), nullable=False),
        sa.Column("case_id", sa.String(length=32), nullable=False),
        sa.Column("name", sa.String(length=200), nullable=False),
        sa.Column("description", sa.Text(), nullable=True),
        sa.Column("approach", sa.String(length=200), nullable=True),
        sa.Column("parent_plan_id", sa.String(length=32), nullable=True),
        sa.Column("parent_stage_id", sa.String(length=100), nullable=True),
        sa.Column("revision", sa.Integer(), nullable=False),
        sa.Column("stage_count", sa.Integer(), nullable=False),
        sa.Column("is_preferred", sa.Boolean(), server_default=sa.false(), nullable=False),
        sa.Column("created_by", sa.String(length=32), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
        sa.ForeignKeyConstraint(
            ["case_id"], ["cases.id"], name=op.f("fk_plans_case_id_cases"), ondelete="CASCADE"
        ),
        sa.ForeignKeyConstraint(["created_by"], ["users.id"], name=op.f("fk_plans_created_by_users")),
        sa.ForeignKeyConstraint(
            ["parent_plan_id"], ["plans.id"], name=op.f("fk_plans_parent_plan_id_plans"), ondelete="SET NULL"
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_plans")),
    )
    op.create_index(op.f("ix_plans_case_id"), "plans", ["case_id"], unique=False)
    op.create_index(op.f("ix_plans_parent_plan_id"), "plans", ["parent_plan_id"], unique=False)
    op.create_index(
        "uq_plans_preferred",
        "plans",
        ["case_id"],
        unique=True,
        sqlite_where=sa.text("is_preferred"),
        postgresql_where=sa.text("is_preferred"),
    )
    op.create_table(
        "shares",
        sa.Column("id", sa.String(length=32), nullable=False),
        sa.Column("case_id", sa.String(length=32), nullable=False),
        sa.Column("user_id", sa.String(length=32), nullable=False),
        sa.Column("permission", sa.String(length=10), nullable=False),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("created_by", sa.String(length=32), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.CheckConstraint("permission IN ('view', 'edit')", name=op.f("ck_shares_permission")),
        sa.ForeignKeyConstraint(
            ["case_id"], ["cases.id"], name=op.f("fk_shares_case_id_cases"), ondelete="CASCADE"
        ),
        sa.ForeignKeyConstraint(["created_by"], ["users.id"], name=op.f("fk_shares_created_by_users")),
        sa.ForeignKeyConstraint(
            ["user_id"], ["users.id"], name=op.f("fk_shares_user_id_users"), ondelete="CASCADE"
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_shares")),
        sa.UniqueConstraint("case_id", "user_id", name=op.f("uq_shares_case_id_user_id")),
    )
    op.create_index(op.f("ix_shares_user_id"), "shares", ["user_id"], unique=False)
    op.create_table(
        "uploads",
        sa.Column("id", sa.String(length=32), nullable=False),
        sa.Column("case_id", sa.String(length=32), nullable=False),
        sa.Column("created_by", sa.String(length=32), nullable=True),
        sa.Column("status", sa.String(length=12), nullable=False),
        sa.Column("chunk_size", sa.Integer(), nullable=False),
        sa.Column("options", JSON, nullable=False),
        sa.Column("job_id", sa.String(length=32), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
        sa.ForeignKeyConstraint(
            ["case_id"], ["cases.id"], name=op.f("fk_uploads_case_id_cases"), ondelete="CASCADE"
        ),
        sa.ForeignKeyConstraint(["created_by"], ["users.id"], name=op.f("fk_uploads_created_by_users")),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_uploads")),
    )
    op.create_index(op.f("ix_uploads_case_id"), "uploads", ["case_id"], unique=False)
    op.create_index(op.f("ix_uploads_status_expires_at"), "uploads", ["status", "expires_at"], unique=False)
    op.create_table(
        "plan_versions",
        sa.Column("plan_id", sa.String(length=32), nullable=False),
        sa.Column("revision", sa.Integer(), nullable=False),
        sa.Column("stage_count", sa.Integer(), nullable=False),
        sa.Column("data", sa.LargeBinary(), nullable=False),
        sa.Column("created_by", sa.String(length=32), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.ForeignKeyConstraint(["created_by"], ["users.id"], name=op.f("fk_plan_versions_created_by_users")),
        sa.ForeignKeyConstraint(
            ["plan_id"], ["plans.id"], name=op.f("fk_plan_versions_plan_id_plans"), ondelete="CASCADE"
        ),
        sa.PrimaryKeyConstraint("plan_id", "revision", name=op.f("pk_plan_versions")),
    )
    op.create_table(
        "series",
        sa.Column("id", sa.String(length=32), nullable=False),
        sa.Column("case_id", sa.String(length=32), nullable=False),
        sa.Column("modality", sa.String(length=10), nullable=False),
        sa.Column("sequence", sa.String(length=10), nullable=False),
        sa.Column("sequence_source", sa.String(length=10), nullable=False),
        sa.Column("description", sa.Text(), nullable=False),
        sa.Column("source_format", sa.String(length=10), nullable=False),
        sa.Column("nx", sa.Integer(), nullable=False),
        sa.Column("ny", sa.Integer(), nullable=False),
        sa.Column("nz", sa.Integer(), nullable=False),
        sa.Column("frames", sa.Integer(), nullable=False),
        sa.Column("spacing", JSON, nullable=False),
        sa.Column("affine", JSON, nullable=False),
        sa.Column("to_world", JSON, nullable=False),
        sa.Column("dtype", sa.String(length=10), nullable=False),
        sa.Column("unit", sa.String(length=20), nullable=False),
        sa.Column("intensity", JSON, nullable=False),
        sa.Column("display_window", JSON, nullable=False),
        sa.Column("acquisition_plane", sa.String(length=10), nullable=False),
        sa.Column("num_files", sa.Integer(), nullable=False),
        sa.Column("size_bytes", sa.BigInteger(), nullable=False),
        sa.Column("warnings", JSON, nullable=False),
        sa.Column("deidentified", sa.Boolean(), nullable=False),
        sa.Column("details", JSON, nullable=False),
        sa.Column("frame_of_reference_uid", sa.String(length=128), nullable=True),
        sa.Column("study_uid", sa.String(length=128), nullable=True),
        sa.Column("series_uid", sa.String(length=128), nullable=True),
        sa.Column("derived_from", sa.String(length=32), nullable=True),
        sa.Column("registration_id", sa.String(length=32), nullable=True),
        sa.Column("originals_blob_id", sa.String(length=32), nullable=True),
        sa.Column("thumbnail_blob_id", sa.String(length=32), nullable=True),
        sa.Column("created_by", sa.String(length=32), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.ForeignKeyConstraint(
            ["case_id"], ["cases.id"], name=op.f("fk_series_case_id_cases"), ondelete="CASCADE"
        ),
        sa.ForeignKeyConstraint(["created_by"], ["users.id"], name=op.f("fk_series_created_by_users")),
        sa.ForeignKeyConstraint(
            ["derived_from"], ["series.id"], name=op.f("fk_series_derived_from_series"), ondelete="SET NULL"
        ),
        sa.ForeignKeyConstraint(
            ["originals_blob_id"], ["blobs.id"], name=op.f("fk_series_originals_blob_id_blobs")
        ),
        sa.ForeignKeyConstraint(
            ["thumbnail_blob_id"], ["blobs.id"], name=op.f("fk_series_thumbnail_blob_id_blobs")
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_series")),
    )
    op.create_index(op.f("ix_series_case_id_created_at"), "series", ["case_id", "created_at"], unique=False)
    op.create_index(op.f("ix_series_derived_from"), "series", ["derived_from"], unique=False)
    op.create_index(op.f("ix_series_originals_blob_id"), "series", ["originals_blob_id"], unique=False)
    op.create_index(op.f("ix_series_thumbnail_blob_id"), "series", ["thumbnail_blob_id"], unique=False)
    op.create_table(
        "tractograms",
        sa.Column("id", sa.String(length=32), nullable=False),
        sa.Column("case_id", sa.String(length=32), nullable=False),
        sa.Column("name", sa.String(length=200), nullable=False),
        sa.Column("source_format", sa.String(length=5), nullable=False),
        sa.Column("color", sa.String(length=9), nullable=False),
        sa.Column("streamline_count", sa.Integer(), nullable=False),
        sa.Column("point_count", sa.Integer(), nullable=False),
        sa.Column("length_mm", JSON, nullable=False),
        sa.Column("blob_id", sa.String(length=32), nullable=False),
        sa.Column("created_by", sa.String(length=32), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.ForeignKeyConstraint(["blob_id"], ["blobs.id"], name=op.f("fk_tractograms_blob_id_blobs")),
        sa.ForeignKeyConstraint(
            ["case_id"], ["cases.id"], name=op.f("fk_tractograms_case_id_cases"), ondelete="CASCADE"
        ),
        sa.ForeignKeyConstraint(["created_by"], ["users.id"], name=op.f("fk_tractograms_created_by_users")),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_tractograms")),
    )
    op.create_index(op.f("ix_tractograms_blob_id"), "tractograms", ["blob_id"], unique=False)
    op.create_index(op.f("ix_tractograms_case_id"), "tractograms", ["case_id"], unique=False)
    op.create_table(
        "upload_files",
        sa.Column("id", sa.String(length=32), nullable=False),
        sa.Column("upload_id", sa.String(length=32), nullable=False),
        sa.Column("position", sa.Integer(), nullable=False),
        sa.Column("name", sa.Text(), nullable=False),
        sa.Column("size", sa.BigInteger(), nullable=False),
        sa.Column("chunks", sa.Integer(), nullable=False),
        sa.ForeignKeyConstraint(
            ["upload_id"], ["uploads.id"], name=op.f("fk_upload_files_upload_id_uploads"), ondelete="CASCADE"
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_upload_files")),
        sa.UniqueConstraint("upload_id", "position", name=op.f("uq_upload_files_upload_id_position")),
    )
    op.create_table(
        "registrations",
        sa.Column("id", sa.String(length=32), nullable=False),
        sa.Column("case_id", sa.String(length=32), nullable=False),
        sa.Column("moving_series_id", sa.String(length=32), nullable=False),
        sa.Column("fixed_series_id", sa.String(length=32), nullable=False),
        sa.Column("mode", sa.String(length=12), nullable=False),
        sa.Column("matrix", JSON, nullable=False),
        sa.Column("metric", JSON, nullable=False),
        sa.Column("inverse_consistency_mm", sa.Double(), nullable=True),
        sa.Column("overlap_fraction", sa.Double(), nullable=False),
        sa.Column("quality", sa.String(length=10), nullable=False),
        sa.Column("checks", JSON, nullable=False),
        sa.Column("status", sa.String(length=12), nullable=False),
        sa.Column("resampled_series_id", sa.String(length=32), nullable=True),
        sa.Column("created_by", sa.String(length=32), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.ForeignKeyConstraint(
            ["case_id"], ["cases.id"], name=op.f("fk_registrations_case_id_cases"), ondelete="CASCADE"
        ),
        sa.ForeignKeyConstraint(["created_by"], ["users.id"], name=op.f("fk_registrations_created_by_users")),
        sa.ForeignKeyConstraint(
            ["fixed_series_id"],
            ["series.id"],
            name=op.f("fk_registrations_fixed_series_id_series"),
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(
            ["moving_series_id"],
            ["series.id"],
            name=op.f("fk_registrations_moving_series_id_series"),
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(
            ["resampled_series_id"],
            ["series.id"],
            name=op.f("fk_registrations_resampled_series_id_series"),
            ondelete="SET NULL",
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_registrations")),
    )
    op.create_index(op.f("ix_registrations_case_id"), "registrations", ["case_id"], unique=False)
    op.create_index(
        op.f("ix_registrations_fixed_series_id"), "registrations", ["fixed_series_id"], unique=False
    )
    op.create_index(
        op.f("ix_registrations_moving_series_id"), "registrations", ["moving_series_id"], unique=False
    )
    op.create_index(
        op.f("ix_registrations_resampled_series_id"), "registrations", ["resampled_series_id"], unique=False
    )
    op.create_table(
        "segmentations",
        sa.Column("id", sa.String(length=32), nullable=False),
        sa.Column("case_id", sa.String(length=32), nullable=False),
        sa.Column("series_id", sa.String(length=32), nullable=False),
        sa.Column("name", sa.String(length=200), nullable=False),
        sa.Column("structure", sa.String(length=64), nullable=False),
        sa.Column("color", sa.String(length=9), nullable=False),
        sa.Column("review_status", sa.String(length=12), nullable=False),
        sa.Column("reviewed_by", sa.String(length=32), nullable=True),
        sa.Column("reviewed_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("algorithm", JSON, nullable=True),
        sa.Column("confidence", JSON, nullable=True),
        sa.Column("limitations", JSON, nullable=False),
        sa.Column("version", sa.Integer(), nullable=False),
        sa.Column("created_by", sa.String(length=32), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
        sa.ForeignKeyConstraint(
            ["case_id"], ["cases.id"], name=op.f("fk_segmentations_case_id_cases"), ondelete="CASCADE"
        ),
        sa.ForeignKeyConstraint(["created_by"], ["users.id"], name=op.f("fk_segmentations_created_by_users")),
        sa.ForeignKeyConstraint(
            ["reviewed_by"], ["users.id"], name=op.f("fk_segmentations_reviewed_by_users")
        ),
        sa.ForeignKeyConstraint(
            ["series_id"], ["series.id"], name=op.f("fk_segmentations_series_id_series"), ondelete="CASCADE"
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_segmentations")),
    )
    op.create_index(
        op.f("ix_segmentations_case_id_created_at"), "segmentations", ["case_id", "created_at"], unique=False
    )
    op.create_index(op.f("ix_segmentations_series_id"), "segmentations", ["series_id"], unique=False)
    op.create_table(
        "series_frames",
        sa.Column("series_id", sa.String(length=32), nullable=False),
        sa.Column("frame", sa.Integer(), nullable=False),
        sa.Column("blob_id", sa.String(length=32), nullable=False),
        sa.ForeignKeyConstraint(["blob_id"], ["blobs.id"], name=op.f("fk_series_frames_blob_id_blobs")),
        sa.ForeignKeyConstraint(
            ["series_id"], ["series.id"], name=op.f("fk_series_frames_series_id_series"), ondelete="CASCADE"
        ),
        sa.PrimaryKeyConstraint("series_id", "frame", name=op.f("pk_series_frames")),
    )
    op.create_index(op.f("ix_series_frames_blob_id"), "series_frames", ["blob_id"], unique=False)
    op.create_table(
        "upload_chunks",
        sa.Column("file_id", sa.String(length=32), nullable=False),
        sa.Column("chunk_index", sa.Integer(), nullable=False),
        sa.Column("blob_id", sa.String(length=32), nullable=False),
        sa.Column("sha256", sa.String(length=64), nullable=False),
        sa.ForeignKeyConstraint(["blob_id"], ["blobs.id"], name=op.f("fk_upload_chunks_blob_id_blobs")),
        sa.ForeignKeyConstraint(
            ["file_id"],
            ["upload_files.id"],
            name=op.f("fk_upload_chunks_file_id_upload_files"),
            ondelete="CASCADE",
        ),
        sa.PrimaryKeyConstraint("file_id", "chunk_index", name=op.f("pk_upload_chunks")),
    )
    op.create_index(op.f("ix_upload_chunks_blob_id"), "upload_chunks", ["blob_id"], unique=False)
    op.create_table(
        "meshes",
        sa.Column("id", sa.String(length=32), nullable=False),
        sa.Column("case_id", sa.String(length=32), nullable=False),
        sa.Column("plan_id", sa.String(length=32), nullable=True),
        sa.Column("parent_mesh_id", sa.String(length=32), nullable=True),
        sa.Column("segmentation_id", sa.String(length=32), nullable=True),
        sa.Column("name", sa.String(length=200), nullable=False),
        sa.Column("structure", sa.String(length=64), nullable=False),
        sa.Column("group_name", sa.String(length=64), nullable=False),
        sa.Column("color", sa.String(length=9), nullable=False),
        sa.Column("opacity", sa.Double(), nullable=False),
        sa.Column("origin", sa.String(length=12), nullable=False),
        sa.Column("original_version_id", sa.String(length=32), nullable=False),
        sa.Column("current_version_id", sa.String(length=32), nullable=False),
        sa.Column("source_method", sa.String(length=12), nullable=True),
        sa.Column("source_mask_sha256", sa.String(length=64), nullable=True),
        sa.Column("source_to_world", JSON, nullable=True),
        sa.Column("created_by", sa.String(length=32), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("deleted_at", sa.DateTime(timezone=True), nullable=True),
        sa.ForeignKeyConstraint(
            ["case_id"], ["cases.id"], name=op.f("fk_meshes_case_id_cases"), ondelete="CASCADE"
        ),
        sa.ForeignKeyConstraint(["created_by"], ["users.id"], name=op.f("fk_meshes_created_by_users")),
        sa.ForeignKeyConstraint(
            ["parent_mesh_id"],
            ["meshes.id"],
            name=op.f("fk_meshes_parent_mesh_id_meshes"),
            ondelete="SET NULL",
        ),
        sa.ForeignKeyConstraint(["plan_id"], ["plans.id"], name=op.f("fk_meshes_plan_id_plans")),
        sa.ForeignKeyConstraint(
            ["segmentation_id"],
            ["segmentations.id"],
            name=op.f("fk_meshes_segmentation_id_segmentations"),
            ondelete="SET NULL",
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_meshes")),
    )
    op.create_index(op.f("ix_meshes_case_id_plan_id"), "meshes", ["case_id", "plan_id"], unique=False)
    op.create_index(op.f("ix_meshes_parent_mesh_id"), "meshes", ["parent_mesh_id"], unique=False)
    op.create_index(op.f("ix_meshes_plan_id"), "meshes", ["plan_id"], unique=False)
    op.create_index(op.f("ix_meshes_segmentation_id"), "meshes", ["segmentation_id"], unique=False)
    op.create_table(
        "segmentation_versions",
        sa.Column("segmentation_id", sa.String(length=32), nullable=False),
        sa.Column("version", sa.Integer(), nullable=False),
        sa.Column("method", sa.String(length=12), nullable=False),
        sa.Column("voxel_count", sa.BigInteger(), nullable=False),
        sa.Column("volume_ml", sa.Double(), nullable=False),
        sa.Column("sha256", sa.String(length=64), nullable=False),
        sa.Column("quality", JSON, nullable=True),
        sa.Column("edited_fraction", sa.Double(), nullable=True),
        sa.Column("note", sa.Text(), nullable=True),
        sa.Column("blob_id", sa.String(length=32), nullable=False),
        sa.Column("created_by", sa.String(length=32), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.ForeignKeyConstraint(
            ["blob_id"], ["blobs.id"], name=op.f("fk_segmentation_versions_blob_id_blobs")
        ),
        sa.ForeignKeyConstraint(
            ["created_by"], ["users.id"], name=op.f("fk_segmentation_versions_created_by_users")
        ),
        sa.ForeignKeyConstraint(
            ["segmentation_id"],
            ["segmentations.id"],
            name=op.f("fk_segmentation_versions_segmentation_id_segmentations"),
            ondelete="CASCADE",
        ),
        sa.PrimaryKeyConstraint("segmentation_id", "version", name=op.f("pk_segmentation_versions")),
    )
    op.create_index(
        op.f("ix_segmentation_versions_blob_id"), "segmentation_versions", ["blob_id"], unique=False
    )
    op.create_table(
        "mesh_versions",
        sa.Column("id", sa.String(length=32), nullable=False),
        sa.Column("case_id", sa.String(length=32), nullable=False),
        sa.Column("mesh_id", sa.String(length=32), nullable=False),
        sa.Column("number", sa.Integer(), nullable=False),
        sa.Column("kind", sa.String(length=10), nullable=False),
        sa.Column("label", sa.String(length=200), nullable=False),
        sa.Column("plan_id", sa.String(length=32), nullable=True),
        sa.Column("parent_version_id", sa.String(length=32), nullable=True),
        sa.Column("sha256", sa.String(length=64), nullable=False),
        sa.Column("vertex_count", sa.Integer(), nullable=False),
        sa.Column("triangle_count", sa.Integer(), nullable=False),
        sa.Column("volume_ml", sa.Double(), nullable=True),
        sa.Column("area_cm2", sa.Double(), nullable=False),
        sa.Column("watertight", sa.Boolean(), nullable=False),
        sa.Column("manifold", sa.Boolean(), nullable=False),
        sa.Column("bounds", JSON, nullable=False),
        sa.Column("quality", JSON, nullable=False),
        sa.Column("deviation", JSON, nullable=True),
        sa.Column("geometry_blob_id", sa.String(length=32), nullable=False),
        sa.Column("preview_blob_id", sa.String(length=32), nullable=True),
        sa.Column("created_by", sa.String(length=32), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.CheckConstraint("kind IN ('original', 'edited', 'simulated')", name=op.f("ck_mesh_versions_kind")),
        sa.ForeignKeyConstraint(
            ["case_id"], ["cases.id"], name=op.f("fk_mesh_versions_case_id_cases"), ondelete="CASCADE"
        ),
        sa.ForeignKeyConstraint(["created_by"], ["users.id"], name=op.f("fk_mesh_versions_created_by_users")),
        sa.ForeignKeyConstraint(
            ["geometry_blob_id"], ["blobs.id"], name=op.f("fk_mesh_versions_geometry_blob_id_blobs")
        ),
        sa.ForeignKeyConstraint(
            ["mesh_id"], ["meshes.id"], name=op.f("fk_mesh_versions_mesh_id_meshes"), ondelete="CASCADE"
        ),
        sa.ForeignKeyConstraint(
            ["parent_version_id"],
            ["mesh_versions.id"],
            name=op.f("fk_mesh_versions_parent_version_id_mesh_versions"),
            ondelete="SET NULL",
        ),
        sa.ForeignKeyConstraint(
            ["plan_id"], ["plans.id"], name=op.f("fk_mesh_versions_plan_id_plans"), ondelete="SET NULL"
        ),
        sa.ForeignKeyConstraint(
            ["preview_blob_id"], ["blobs.id"], name=op.f("fk_mesh_versions_preview_blob_id_blobs")
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_mesh_versions")),
        sa.UniqueConstraint("mesh_id", "number", name=op.f("uq_mesh_versions_mesh_id_number")),
    )
    op.create_index(op.f("ix_mesh_versions_case_id"), "mesh_versions", ["case_id"], unique=False)
    op.create_index(
        op.f("ix_mesh_versions_geometry_blob_id"), "mesh_versions", ["geometry_blob_id"], unique=False
    )
    op.create_index(
        op.f("ix_mesh_versions_mesh_id_sha256"), "mesh_versions", ["mesh_id", "sha256"], unique=False
    )
    op.create_index(
        op.f("ix_mesh_versions_parent_version_id"), "mesh_versions", ["parent_version_id"], unique=False
    )
    op.create_index(op.f("ix_mesh_versions_plan_id"), "mesh_versions", ["plan_id"], unique=False)
    op.create_index(
        op.f("ix_mesh_versions_preview_blob_id"), "mesh_versions", ["preview_blob_id"], unique=False
    )
    op.create_table(
        "plan_geometry",
        sa.Column("plan_id", sa.String(length=32), nullable=False),
        sa.Column("mesh_version_id", sa.String(length=32), nullable=False),
        sa.ForeignKeyConstraint(
            ["mesh_version_id"],
            ["mesh_versions.id"],
            name=op.f("fk_plan_geometry_mesh_version_id_mesh_versions"),
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(
            ["plan_id"], ["plans.id"], name=op.f("fk_plan_geometry_plan_id_plans"), ondelete="CASCADE"
        ),
        sa.PrimaryKeyConstraint("plan_id", "mesh_version_id", name=op.f("pk_plan_geometry")),
    )
    op.create_index(
        op.f("ix_plan_geometry_mesh_version_id"), "plan_geometry", ["mesh_version_id"], unique=False
    )
    for statement in _APPEND_ONLY[op.get_context().dialect.name]:
        op.execute(statement)


def downgrade() -> None:
    op.drop_index(op.f("ix_plan_geometry_mesh_version_id"), table_name="plan_geometry")
    op.drop_table("plan_geometry")
    op.drop_index(op.f("ix_mesh_versions_preview_blob_id"), table_name="mesh_versions")
    op.drop_index(op.f("ix_mesh_versions_plan_id"), table_name="mesh_versions")
    op.drop_index(op.f("ix_mesh_versions_parent_version_id"), table_name="mesh_versions")
    op.drop_index(op.f("ix_mesh_versions_mesh_id_sha256"), table_name="mesh_versions")
    op.drop_index(op.f("ix_mesh_versions_geometry_blob_id"), table_name="mesh_versions")
    op.drop_index(op.f("ix_mesh_versions_case_id"), table_name="mesh_versions")
    op.drop_table("mesh_versions")
    op.drop_index(op.f("ix_segmentation_versions_blob_id"), table_name="segmentation_versions")
    op.drop_table("segmentation_versions")
    op.drop_index(op.f("ix_meshes_segmentation_id"), table_name="meshes")
    op.drop_index(op.f("ix_meshes_plan_id"), table_name="meshes")
    op.drop_index(op.f("ix_meshes_parent_mesh_id"), table_name="meshes")
    op.drop_index(op.f("ix_meshes_case_id_plan_id"), table_name="meshes")
    op.drop_table("meshes")
    op.drop_index(op.f("ix_upload_chunks_blob_id"), table_name="upload_chunks")
    op.drop_table("upload_chunks")
    op.drop_index(op.f("ix_series_frames_blob_id"), table_name="series_frames")
    op.drop_table("series_frames")
    op.drop_index(op.f("ix_segmentations_series_id"), table_name="segmentations")
    op.drop_index(op.f("ix_segmentations_case_id_created_at"), table_name="segmentations")
    op.drop_table("segmentations")
    op.drop_index(op.f("ix_registrations_resampled_series_id"), table_name="registrations")
    op.drop_index(op.f("ix_registrations_moving_series_id"), table_name="registrations")
    op.drop_index(op.f("ix_registrations_fixed_series_id"), table_name="registrations")
    op.drop_index(op.f("ix_registrations_case_id"), table_name="registrations")
    op.drop_table("registrations")
    op.drop_table("upload_files")
    op.drop_index(op.f("ix_tractograms_case_id"), table_name="tractograms")
    op.drop_index(op.f("ix_tractograms_blob_id"), table_name="tractograms")
    op.drop_table("tractograms")
    op.drop_index(op.f("ix_series_thumbnail_blob_id"), table_name="series")
    op.drop_index(op.f("ix_series_originals_blob_id"), table_name="series")
    op.drop_index(op.f("ix_series_derived_from"), table_name="series")
    op.drop_index(op.f("ix_series_case_id_created_at"), table_name="series")
    op.drop_table("series")
    op.drop_table("plan_versions")
    op.drop_index(op.f("ix_uploads_status_expires_at"), table_name="uploads")
    op.drop_index(op.f("ix_uploads_case_id"), table_name="uploads")
    op.drop_table("uploads")
    op.drop_index(op.f("ix_shares_user_id"), table_name="shares")
    op.drop_table("shares")
    op.drop_index(
        "uq_plans_preferred",
        table_name="plans",
        sqlite_where=sa.text("is_preferred"),
        postgresql_where=sa.text("is_preferred"),
    )
    op.drop_index(op.f("ix_plans_parent_plan_id"), table_name="plans")
    op.drop_index(op.f("ix_plans_case_id"), table_name="plans")
    op.drop_table("plans")
    op.drop_index(op.f("ix_jobs_status_heartbeat_at"), table_name="jobs")
    op.drop_index(op.f("ix_jobs_case_id_created_at"), table_name="jobs")
    op.drop_table("jobs")
    op.drop_index(op.f("ix_comments_case_id_created_at"), table_name="comments")
    op.drop_table("comments")
    op.drop_index(op.f("ix_case_user_state_user_id"), table_name="case_user_state")
    op.drop_table("case_user_state")
    op.drop_index(op.f("ix_case_keys_master_key_id"), table_name="case_keys")
    op.drop_table("case_keys")
    op.drop_index(op.f("ix_blobs_case_id_kind"), table_name="blobs")
    op.drop_table("blobs")
    op.drop_index(op.f("ix_sessions_user_id"), table_name="sessions")
    op.drop_table("sessions")
    op.drop_index(op.f("ix_recovery_codes_user_id"), table_name="recovery_codes")
    op.drop_table("recovery_codes")
    op.drop_index(op.f("ix_invitations_institution_id"), table_name="invitations")
    op.drop_table("invitations")
    op.drop_index(op.f("ix_email_tokens_user_id"), table_name="email_tokens")
    op.drop_table("email_tokens")
    op.drop_index(op.f("ix_cases_status_archived_at"), table_name="cases")
    op.drop_index(op.f("ix_cases_owner_id_status_updated_at"), table_name="cases")
    op.drop_table("cases")
    op.drop_index(op.f("ix_users_institution_id"), table_name="users")
    op.drop_table("users")
    op.drop_index(op.f("ix_outbox_created_at"), table_name="outbox")
    op.drop_table("outbox")
    op.drop_index(op.f("ix_login_attempts_ip_created_at"), table_name="login_attempts")
    op.drop_index(op.f("ix_login_attempts_account_created_at"), table_name="login_attempts")
    op.drop_table("login_attempts")
    op.drop_table("institutions")
    op.drop_index(op.f("ix_audit_entries_chain_user_id_seq"), table_name="audit_entries")
    op.drop_index(op.f("ix_audit_entries_chain_action_seq"), table_name="audit_entries")
    op.drop_index(op.f("ix_audit_entries_case_id_created_at"), table_name="audit_entries")
    op.drop_table("audit_entries")
    op.drop_table("audit_chains")
    if op.get_context().dialect.name == "postgresql":
        op.execute("DROP FUNCTION refuse_audit_change()")
