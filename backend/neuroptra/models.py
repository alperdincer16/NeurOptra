"""Database tables.

Rows describe; pixels, masks, meshes and source files live encrypted in the blob store and
are referenced through :class:`Blob`. Everything that belongs to a case is removed with it
by foreign keys, except the audit trail, which refers to cases by value on purpose.
"""

from __future__ import annotations

from datetime import datetime
from typing import Any

from sqlalchemy import (
    BigInteger,
    CheckConstraint,
    ForeignKey,
    Index,
    LargeBinary,
    String,
    Text,
    UniqueConstraint,
    false,
    text,
)
from sqlalchemy.orm import Mapped, mapped_column, relationship

from neuroptra import clock
from neuroptra.db import Base, JsonColumn, UtcDateTime, new_id

Id = String(32)
Hash = String(64)  # SHA-256 in hexadecimal
Json = dict[str, Any]


def _pk() -> Mapped[str]:
    return mapped_column(Id, primary_key=True, default=new_id)


def _case_fk(*, index: bool = True) -> Mapped[str]:
    return mapped_column(Id, ForeignKey("cases.id", ondelete="CASCADE"), index=index)


def _user_fk() -> Mapped[str | None]:
    return mapped_column(Id, ForeignKey("users.id"))


def _created() -> Mapped[datetime]:
    return mapped_column(UtcDateTime, default=clock.utcnow)


# ------------------------------------------------------------------------ people and sessions


class Institution(Base):
    __tablename__ = "institutions"

    id: Mapped[str] = _pk()
    name: Mapped[str] = mapped_column(String(200))
    created_at: Mapped[datetime] = _created()
    idle_timeout_minutes: Mapped[int] = mapped_column(default=30)
    require_mfa: Mapped[bool] = mapped_column(default=False)
    allow_external_sharing: Mapped[bool] = mapped_column(default=False)
    max_share_days: Mapped[int | None]
    archived_retention_days: Mapped[int | None]
    force_deidentification: Mapped[bool] = mapped_column(default=False)


class User(Base):
    __tablename__ = "users"

    id: Mapped[str] = _pk()
    email: Mapped[str] = mapped_column(String(320), unique=True)  # normalized, lower case
    full_name: Mapped[str] = mapped_column(String(200))
    title: Mapped[str | None] = mapped_column(String(100))
    specialty: Mapped[str | None] = mapped_column(String(100))
    # Where the person says they work. Rights come only from institution_id
    affiliation: Mapped[str | None] = mapped_column(String(200))
    role: Mapped[str] = mapped_column(String(20))
    institution_id: Mapped[str | None] = mapped_column(Id, ForeignKey("institutions.id"), index=True)
    password_hash: Mapped[str] = mapped_column(String(255))
    email_verified_at: Mapped[datetime | None] = mapped_column(UtcDateTime)
    disabled_at: Mapped[datetime | None] = mapped_column(UtcDateTime)
    # TOTP secrets are sealed with the master key, see security/totp.py
    totp_secret: Mapped[bytes | None] = mapped_column(LargeBinary)
    totp_pending: Mapped[bytes | None] = mapped_column(LargeBinary)
    totp_key_id: Mapped[str | None] = mapped_column(String(20))
    totp_last_step: Mapped[int | None] = mapped_column(BigInteger)
    mfa_enabled_at: Mapped[datetime | None] = mapped_column(UtcDateTime)
    preferences: Mapped[Json] = mapped_column(JsonColumn, default=dict)
    last_login_at: Mapped[datetime | None] = mapped_column(UtcDateTime)
    created_at: Mapped[datetime] = _created()

    institution: Mapped[Institution | None] = relationship(lazy="joined")

    @property
    def mfa_enabled(self) -> bool:
        return self.mfa_enabled_at is not None

    @property
    def active(self) -> bool:
        return self.disabled_at is None and self.email_verified_at is not None


class RecoveryCode(Base):
    __tablename__ = "recovery_codes"

    id: Mapped[str] = _pk()
    user_id: Mapped[str] = mapped_column(Id, ForeignKey("users.id", ondelete="CASCADE"), index=True)
    code_hash: Mapped[str] = mapped_column(Hash)
    used_at: Mapped[datetime | None] = mapped_column(UtcDateTime)


class UserSession(Base):
    __tablename__ = "sessions"

    id: Mapped[str] = _pk()
    user_id: Mapped[str] = mapped_column(Id, ForeignKey("users.id", ondelete="CASCADE"), index=True)
    token_hash: Mapped[str] = mapped_column(Hash, unique=True)
    mfa_passed: Mapped[bool] = mapped_column(default=False)
    created_at: Mapped[datetime] = _created()
    last_seen: Mapped[datetime] = mapped_column(UtcDateTime, default=clock.utcnow)
    expires_at: Mapped[datetime] = mapped_column(UtcDateTime)  # absolute limit
    ip: Mapped[str | None] = mapped_column(String(64))
    user_agent: Mapped[str | None] = mapped_column(String(300))


class EmailToken(Base):
    """A single-use link sent by email. ``payload`` holds what the link will put into effect."""

    __tablename__ = "email_tokens"

    id: Mapped[str] = _pk()
    user_id: Mapped[str] = mapped_column(Id, ForeignKey("users.id", ondelete="CASCADE"), index=True)
    purpose: Mapped[str] = mapped_column(String(20))  # verify | reset
    token_hash: Mapped[str] = mapped_column(Hash, unique=True)
    payload: Mapped[Json | None] = mapped_column(JsonColumn)
    created_at: Mapped[datetime] = _created()
    expires_at: Mapped[datetime] = mapped_column(UtcDateTime)
    used_at: Mapped[datetime | None] = mapped_column(UtcDateTime)


class Invitation(Base):
    __tablename__ = "invitations"

    id: Mapped[str] = _pk()
    institution_id: Mapped[str] = mapped_column(Id, ForeignKey("institutions.id"), index=True)
    email: Mapped[str] = mapped_column(String(320))
    role: Mapped[str] = mapped_column(String(20))
    token_hash: Mapped[str] = mapped_column(Hash, unique=True)
    created_by: Mapped[str | None] = _user_fk()
    created_at: Mapped[datetime] = _created()
    expires_at: Mapped[datetime] = mapped_column(UtcDateTime)
    accepted_at: Mapped[datetime | None] = mapped_column(UtcDateTime)

    institution: Mapped[Institution] = relationship(lazy="joined")


class LoginAttempt(Base):
    """Failed sign-ins inside the lockout window. ``account`` is a keyed hash, not an address."""

    __tablename__ = "login_attempts"
    __table_args__ = (
        Index(None, "account", "created_at"),
        Index(None, "ip", "created_at"),
    )

    id: Mapped[str] = _pk()
    account: Mapped[str] = mapped_column(Hash)
    ip: Mapped[str] = mapped_column(String(64))
    created_at: Mapped[datetime] = _created()


class OutboxEmail(Base):
    """Email of development installations without an SMTP server."""

    __tablename__ = "outbox"

    id: Mapped[str] = _pk()
    to: Mapped[str] = mapped_column(String(320))
    subject: Mapped[str] = mapped_column(String(300))
    body: Mapped[str] = mapped_column(Text)
    link: Mapped[str | None] = mapped_column(Text)
    created_at: Mapped[datetime] = mapped_column(UtcDateTime, default=clock.utcnow, index=True)


# ------------------------------------------------------------------------------------- cases


class Case(Base):
    __tablename__ = "cases"
    __table_args__ = (
        Index(None, "owner_id", "status", "updated_at"),
        Index(None, "status", "archived_at"),
    )

    id: Mapped[str] = _pk()
    owner_id: Mapped[str] = mapped_column(Id, ForeignKey("users.id"))
    case_identifier: Mapped[str] = mapped_column(String(100))
    name: Mapped[str] = mapped_column(String(200))
    contains_phi: Mapped[bool] = mapped_column(default=False)
    pathology: Mapped[str | None] = mapped_column(String(200))
    region: Mapped[str | None] = mapped_column(String(30))
    procedure: Mapped[str | None] = mapped_column(String(200))
    notes: Mapped[str | None] = mapped_column(Text)
    tags: Mapped[list[str]] = mapped_column(JsonColumn, default=list)
    status: Mapped[str] = mapped_column(String(10), default="active")
    archived_at: Mapped[datetime | None] = mapped_column(UtcDateTime)
    is_sample: Mapped[bool] = mapped_column(default=False)
    reference_series_id: Mapped[str | None] = mapped_column(Id)  # no foreign key: it would be circular
    # Set when somebody saved a picture of their own; otherwise the reference series provides one
    thumbnail_blob_id: Mapped[str | None] = mapped_column(Id)
    thumbnail_type: Mapped[str | None] = mapped_column(String(20))
    created_at: Mapped[datetime] = _created()
    updated_at: Mapped[datetime] = mapped_column(UtcDateTime, default=clock.utcnow)
    # Set in the same transaction that destroys the key. Hidden from then on, even if the
    # process dies before the files and rows are gone.
    deleted_at: Mapped[datetime | None] = mapped_column(UtcDateTime)

    owner: Mapped[User] = relationship(lazy="joined")


class CaseKey(Base):
    """The data key that encrypts all files of a case, wrapped by a master key."""

    __tablename__ = "case_keys"

    case_id: Mapped[str] = mapped_column(Id, ForeignKey("cases.id", ondelete="CASCADE"), primary_key=True)
    master_key_id: Mapped[str] = mapped_column(String(20), index=True)
    wrapped_key: Mapped[bytes] = mapped_column(LargeBinary)
    # Salt for de-identified UIDs, encrypted with the data key
    uid_salt: Mapped[bytes] = mapped_column(LargeBinary)
    created_at: Mapped[datetime] = _created()


class CaseUserState(Base):
    """What one person last did in a case: visits and the arrangement of their workspace."""

    __tablename__ = "case_user_state"

    case_id: Mapped[str] = mapped_column(Id, ForeignKey("cases.id", ondelete="CASCADE"), primary_key=True)
    user_id: Mapped[str] = mapped_column(
        Id, ForeignKey("users.id", ondelete="CASCADE"), primary_key=True, index=True
    )
    last_opened_at: Mapped[datetime | None] = mapped_column(UtcDateTime)
    access_logged_at: Mapped[datetime | None] = mapped_column(UtcDateTime)
    workspace: Mapped[Json | None] = mapped_column(JsonColumn)


class Share(Base):
    __tablename__ = "shares"
    __table_args__ = (
        UniqueConstraint("case_id", "user_id"),
        CheckConstraint("permission IN ('view', 'edit')", name="permission"),
    )

    id: Mapped[str] = _pk()
    case_id: Mapped[str] = _case_fk(index=False)
    user_id: Mapped[str] = mapped_column(Id, ForeignKey("users.id", ondelete="CASCADE"), index=True)
    permission: Mapped[str] = mapped_column(String(10))
    expires_at: Mapped[datetime | None] = mapped_column(UtcDateTime)
    created_by: Mapped[str | None] = _user_fk()
    created_at: Mapped[datetime] = _created()

    user: Mapped[User] = relationship(foreign_keys=[user_id], lazy="joined")


class Comment(Base):
    __tablename__ = "comments"
    __table_args__ = (Index(None, "case_id", "created_at"),)

    id: Mapped[str] = _pk()
    case_id: Mapped[str] = _case_fk(index=False)
    user_id: Mapped[str] = mapped_column(Id, ForeignKey("users.id"))
    body: Mapped[str] = mapped_column(Text)
    anchor: Mapped[Json | None] = mapped_column(JsonColumn)
    resolved: Mapped[bool] = mapped_column(default=False)
    created_at: Mapped[datetime] = _created()

    user: Mapped[User] = relationship(lazy="joined")


class Blob(Base):
    """An encrypted file. ``size`` counts the bytes before encryption, ``stored_size`` after."""

    __tablename__ = "blobs"
    __table_args__ = (Index(None, "case_id", "kind"),)

    id: Mapped[str] = _pk()
    case_id: Mapped[str] = _case_fk(index=False)
    kind: Mapped[str] = mapped_column(String(20))
    encoding: Mapped[str | None] = mapped_column(String(10))  # gzip, or null for stored as is
    size: Mapped[int] = mapped_column(BigInteger)
    stored_size: Mapped[int] = mapped_column(BigInteger)
    created_at: Mapped[datetime] = _created()


# ----------------------------------------------------------------------- uploads and jobs


class Upload(Base):
    __tablename__ = "uploads"
    __table_args__ = (Index(None, "status", "expires_at"),)

    id: Mapped[str] = _pk()
    case_id: Mapped[str] = _case_fk()
    created_by: Mapped[str | None] = _user_fk()
    status: Mapped[str] = mapped_column(String(12), default="receiving")
    chunk_size: Mapped[int]
    options: Mapped[Json] = mapped_column(JsonColumn)
    job_id: Mapped[str | None] = mapped_column(Id)
    created_at: Mapped[datetime] = _created()
    expires_at: Mapped[datetime] = mapped_column(UtcDateTime)

    # Loaded only where it is used: a study has thousands of files, and each arriving chunk
    # looks at the upload
    files: Mapped[list[UploadFile]] = relationship(order_by="UploadFile.position", viewonly=True)


class UploadFile(Base):
    __tablename__ = "upload_files"
    __table_args__ = (UniqueConstraint("upload_id", "position"),)

    id: Mapped[str] = _pk()
    upload_id: Mapped[str] = mapped_column(Id, ForeignKey("uploads.id", ondelete="CASCADE"))
    position: Mapped[int]
    name: Mapped[str] = mapped_column(Text)
    size: Mapped[int] = mapped_column(BigInteger)
    chunks: Mapped[int]


class UploadChunk(Base):
    __tablename__ = "upload_chunks"

    file_id: Mapped[str] = mapped_column(
        Id, ForeignKey("upload_files.id", ondelete="CASCADE"), primary_key=True
    )
    index: Mapped[int] = mapped_column("chunk_index", primary_key=True)
    blob_id: Mapped[str] = mapped_column(Id, ForeignKey("blobs.id"), index=True)
    sha256: Mapped[str] = mapped_column(Hash)


class Job(Base):
    __tablename__ = "jobs"
    __table_args__ = (
        Index(None, "case_id", "created_at"),
        Index(None, "status", "heartbeat_at"),
    )

    id: Mapped[str] = _pk()
    case_id: Mapped[str] = _case_fk(index=False)
    created_by: Mapped[str | None] = _user_fk()
    kind: Mapped[str] = mapped_column(String(12))
    status: Mapped[str] = mapped_column(String(10), default="queued")
    progress: Mapped[float] = mapped_column(default=0.0)
    stage: Mapped[str] = mapped_column(String(200), default="Waiting to start")
    params: Mapped[Json] = mapped_column(JsonColumn, default=dict)
    result: Mapped[Json | None] = mapped_column(JsonColumn)
    error: Mapped[str | None] = mapped_column(Text)
    cancel_requested: Mapped[bool] = mapped_column(default=False)
    attempts: Mapped[int] = mapped_column(default=0)
    worker: Mapped[str | None] = mapped_column(String(100))
    heartbeat_at: Mapped[datetime | None] = mapped_column(UtcDateTime)
    created_at: Mapped[datetime] = _created()
    updated_at: Mapped[datetime] = mapped_column(UtcDateTime, default=clock.utcnow)


# ------------------------------------------------------------------------------------ images


class Series(Base):
    __tablename__ = "series"
    __table_args__ = (Index(None, "case_id", "created_at"),)

    id: Mapped[str] = _pk()
    case_id: Mapped[str] = _case_fk(index=False)
    modality: Mapped[str] = mapped_column(String(10))
    sequence: Mapped[str] = mapped_column(String(10))
    sequence_source: Mapped[str] = mapped_column(String(10))
    description: Mapped[str] = mapped_column(Text, default="")
    source_format: Mapped[str] = mapped_column(String(10))
    nx: Mapped[int]
    ny: Mapped[int]
    nz: Mapped[int]
    frames: Mapped[int] = mapped_column(default=1)
    spacing: Mapped[list[float]] = mapped_column(JsonColumn)
    affine: Mapped[list[list[float]]] = mapped_column(JsonColumn)
    to_world: Mapped[list[list[float]]] = mapped_column(JsonColumn)
    dtype: Mapped[str] = mapped_column(String(10))
    unit: Mapped[str] = mapped_column(String(20), default="")
    intensity: Mapped[Json] = mapped_column(JsonColumn)
    window: Mapped[Json] = mapped_column("display_window", JsonColumn)
    acquisition_plane: Mapped[str] = mapped_column(String(10))
    num_files: Mapped[int] = mapped_column(default=0)
    size_bytes: Mapped[int] = mapped_column(BigInteger)
    warnings: Mapped[list[Json]] = mapped_column(JsonColumn, default=list)
    deidentified: Mapped[bool] = mapped_column(default=False)
    details: Mapped[Json] = mapped_column(JsonColumn, default=dict)  # "metadata" in the API
    frame_of_reference_uid: Mapped[str | None] = mapped_column(String(128))
    study_uid: Mapped[str | None] = mapped_column(String(128))
    series_uid: Mapped[str | None] = mapped_column(String(128))
    derived_from: Mapped[str | None] = mapped_column(
        Id, ForeignKey("series.id", ondelete="SET NULL"), index=True
    )
    registration_id: Mapped[str | None] = mapped_column(Id)
    originals_blob_id: Mapped[str | None] = mapped_column(Id, ForeignKey("blobs.id"), index=True)
    thumbnail_blob_id: Mapped[str | None] = mapped_column(Id, ForeignKey("blobs.id"), index=True)
    created_by: Mapped[str | None] = _user_fk()
    created_at: Mapped[datetime] = _created()

    @property
    def dims(self) -> tuple[int, int, int]:
        return self.nx, self.ny, self.nz

    @property
    def voxels(self) -> int:
        return self.nx * self.ny * self.nz


class SeriesFrame(Base):
    """One time point of a series, stored gzip-compressed the way it is served."""

    __tablename__ = "series_frames"

    series_id: Mapped[str] = mapped_column(Id, ForeignKey("series.id", ondelete="CASCADE"), primary_key=True)
    frame: Mapped[int] = mapped_column(primary_key=True)
    blob_id: Mapped[str] = mapped_column(Id, ForeignKey("blobs.id"), index=True)


class Registration(Base):
    __tablename__ = "registrations"

    id: Mapped[str] = _pk()
    case_id: Mapped[str] = _case_fk()
    moving_series_id: Mapped[str] = mapped_column(Id, ForeignKey("series.id", ondelete="CASCADE"), index=True)
    fixed_series_id: Mapped[str] = mapped_column(Id, ForeignKey("series.id", ondelete="CASCADE"), index=True)
    mode: Mapped[str] = mapped_column(String(12))
    matrix: Mapped[list[list[float]]] = mapped_column(JsonColumn)
    metric: Mapped[Json] = mapped_column(JsonColumn)
    inverse_consistency_mm: Mapped[float | None]
    overlap_fraction: Mapped[float]
    quality: Mapped[str] = mapped_column(String(10))
    checks: Mapped[list[Json]] = mapped_column(JsonColumn, default=list)
    status: Mapped[str] = mapped_column(String(12), default="unreviewed")
    resampled_series_id: Mapped[str | None] = mapped_column(
        Id, ForeignKey("series.id", ondelete="SET NULL"), index=True
    )
    created_by: Mapped[str | None] = _user_fk()
    created_at: Mapped[datetime] = _created()


# ---------------------------------------------------------------- segmentations and surfaces


class Segmentation(Base):
    __tablename__ = "segmentations"
    __table_args__ = (Index(None, "case_id", "created_at"),)

    id: Mapped[str] = _pk()
    case_id: Mapped[str] = _case_fk(index=False)
    series_id: Mapped[str] = mapped_column(Id, ForeignKey("series.id", ondelete="CASCADE"), index=True)
    name: Mapped[str] = mapped_column(String(200))
    structure: Mapped[str] = mapped_column(String(64))
    color: Mapped[str] = mapped_column(String(9))
    review_status: Mapped[str] = mapped_column(String(12), default="unreviewed")
    reviewed_by: Mapped[str | None] = _user_fk()
    reviewed_at: Mapped[datetime | None] = mapped_column(UtcDateTime)
    algorithm: Mapped[Json | None] = mapped_column(JsonColumn)
    confidence: Mapped[Json | None] = mapped_column(JsonColumn)
    limitations: Mapped[list[str]] = mapped_column(JsonColumn, default=list)
    # The current version; its row in segmentation_versions holds the mask and the volume
    version: Mapped[int] = mapped_column(default=1)
    created_by: Mapped[str | None] = _user_fk()
    created_at: Mapped[datetime] = _created()
    updated_at: Mapped[datetime] = mapped_column(UtcDateTime, default=clock.utcnow)

    reviewer: Mapped[User | None] = relationship(foreign_keys=[reviewed_by], lazy="joined")


class SegmentationVersion(Base):
    __tablename__ = "segmentation_versions"

    segmentation_id: Mapped[str] = mapped_column(
        Id, ForeignKey("segmentations.id", ondelete="CASCADE"), primary_key=True
    )
    version: Mapped[int] = mapped_column(primary_key=True)
    method: Mapped[str] = mapped_column(String(12))
    voxel_count: Mapped[int] = mapped_column(BigInteger)
    volume_ml: Mapped[float]
    sha256: Mapped[str] = mapped_column(Hash)  # of the raw mask
    quality: Mapped[Json | None] = mapped_column(JsonColumn)
    edited_fraction: Mapped[float | None]
    note: Mapped[str | None] = mapped_column(Text)
    blob_id: Mapped[str] = mapped_column(Id, ForeignKey("blobs.id"), index=True)
    created_by: Mapped[str | None] = _user_fk()
    created_at: Mapped[datetime] = _created()

    author: Mapped[User | None] = relationship(lazy="joined")


class Mesh(Base):
    __tablename__ = "meshes"
    __table_args__ = (Index(None, "case_id", "plan_id"),)

    id: Mapped[str] = _pk()
    case_id: Mapped[str] = _case_fk(index=False)
    plan_id: Mapped[str | None] = mapped_column(Id, ForeignKey("plans.id"), index=True)
    parent_mesh_id: Mapped[str | None] = mapped_column(
        Id, ForeignKey("meshes.id", ondelete="SET NULL"), index=True
    )
    segmentation_id: Mapped[str | None] = mapped_column(
        Id, ForeignKey("segmentations.id", ondelete="SET NULL"), index=True
    )
    name: Mapped[str] = mapped_column(String(200))
    structure: Mapped[str] = mapped_column(String(64))
    group: Mapped[str] = mapped_column("group_name", String(64), default="")
    color: Mapped[str] = mapped_column(String(9))
    opacity: Mapped[float] = mapped_column(default=1.0)
    origin: Mapped[str] = mapped_column(String(12))  # imaging | imported | simulation
    original_version_id: Mapped[str] = mapped_column(Id)
    current_version_id: Mapped[str] = mapped_column(Id)
    # What the surface was last built from, whichever version is current. Each version keeps in its
    # quality what it was built from itself, see services/builds.py.
    source_method: Mapped[str | None] = mapped_column(String(12))
    source_mask_sha256: Mapped[str | None] = mapped_column(Hash)
    source_to_world: Mapped[list[list[float]] | None] = mapped_column(JsonColumn)
    # Only the owner of the case may change this reconstruction. Steps of plans are not concerned.
    owner_only: Mapped[bool] = mapped_column(default=False, server_default=false())
    # The version that somebody has approved although it is not the one built from the approved mask
    reviewed_version_id: Mapped[str | None] = mapped_column(Id)
    reviewed_by: Mapped[str | None] = _user_fk()
    reviewed_at: Mapped[datetime | None] = mapped_column(UtcDateTime)
    created_by: Mapped[str | None] = _user_fk()
    created_at: Mapped[datetime] = _created()
    updated_at: Mapped[datetime] = mapped_column(UtcDateTime, default=clock.utcnow)
    # Out of use, but there for the plans that show it. The cleanup removes it once none does.
    deleted_at: Mapped[datetime | None] = mapped_column(UtcDateTime)

    reviewer: Mapped[User | None] = relationship(foreign_keys=[reviewed_by], lazy="joined")


class MeshVersion(Base):
    """Immutable geometry."""

    __tablename__ = "mesh_versions"
    __table_args__ = (
        UniqueConstraint("mesh_id", "number"),
        Index(None, "mesh_id", "sha256"),
        CheckConstraint("kind IN ('original', 'edited', 'simulated')", name="kind"),
    )

    id: Mapped[str] = _pk()
    case_id: Mapped[str] = _case_fk()
    mesh_id: Mapped[str] = mapped_column(Id, ForeignKey("meshes.id", ondelete="CASCADE"))
    number: Mapped[int]
    kind: Mapped[str] = mapped_column(String(10))
    label: Mapped[str] = mapped_column(String(200))
    plan_id: Mapped[str | None] = mapped_column(Id, ForeignKey("plans.id", ondelete="SET NULL"), index=True)
    parent_version_id: Mapped[str | None] = mapped_column(
        Id, ForeignKey("mesh_versions.id", ondelete="SET NULL"), index=True
    )
    sha256: Mapped[str] = mapped_column(Hash)
    vertex_count: Mapped[int]
    triangle_count: Mapped[int]
    volume_ml: Mapped[float | None]
    area_cm2: Mapped[float]
    watertight: Mapped[bool]
    manifold: Mapped[bool]
    bounds: Mapped[list[list[float]]] = mapped_column(JsonColumn)
    quality: Mapped[Json] = mapped_column(JsonColumn, default=dict)
    deviation: Mapped[Json | None] = mapped_column(JsonColumn)
    geometry_blob_id: Mapped[str] = mapped_column(Id, ForeignKey("blobs.id"), index=True)
    preview_blob_id: Mapped[str | None] = mapped_column(Id, ForeignKey("blobs.id"), index=True)
    created_by: Mapped[str | None] = _user_fk()
    created_at: Mapped[datetime] = _created()

    author: Mapped[User | None] = relationship(lazy="joined")


class Tractogram(Base):
    __tablename__ = "tractograms"

    id: Mapped[str] = _pk()
    case_id: Mapped[str] = _case_fk()
    name: Mapped[str] = mapped_column(String(200))
    source_format: Mapped[str] = mapped_column(String(5))
    color: Mapped[str] = mapped_column(String(9))
    streamline_count: Mapped[int]
    point_count: Mapped[int]
    length_mm: Mapped[Json] = mapped_column(JsonColumn)
    blob_id: Mapped[str] = mapped_column(Id, ForeignKey("blobs.id"), index=True)
    created_by: Mapped[str | None] = _user_fk()
    created_at: Mapped[datetime] = _created()


# ------------------------------------------------------------------------------------- plans


class Plan(Base):
    __tablename__ = "plans"
    __table_args__ = (
        # At most one preferred plan per case
        Index(
            "uq_plans_preferred",
            "case_id",
            unique=True,
            sqlite_where=text("is_preferred"),
            postgresql_where=text("is_preferred"),
        ),
    )

    id: Mapped[str] = _pk()
    case_id: Mapped[str] = _case_fk()
    name: Mapped[str] = mapped_column(String(200))
    description: Mapped[str | None] = mapped_column(Text)
    approach: Mapped[str | None] = mapped_column(String(200))
    parent_plan_id: Mapped[str | None] = mapped_column(
        Id, ForeignKey("plans.id", ondelete="SET NULL"), index=True
    )
    parent_stage_id: Mapped[str | None] = mapped_column(String(100))
    revision: Mapped[int] = mapped_column(default=1)
    stage_count: Mapped[int]
    is_preferred: Mapped[bool] = mapped_column(default=False, server_default=false())
    created_by: Mapped[str] = mapped_column(Id, ForeignKey("users.id"))
    created_at: Mapped[datetime] = _created()
    updated_at: Mapped[datetime] = mapped_column(UtcDateTime, default=clock.utcnow)

    author: Mapped[User] = relationship(lazy="joined")


class PlanVersion(Base):
    """Every saved state of a plan, including the current one."""

    __tablename__ = "plan_versions"

    plan_id: Mapped[str] = mapped_column(Id, ForeignKey("plans.id", ondelete="CASCADE"), primary_key=True)
    revision: Mapped[int] = mapped_column(primary_key=True)
    stage_count: Mapped[int]
    data: Mapped[bytes] = mapped_column(LargeBinary)  # zlib-compressed JSON
    created_by: Mapped[str | None] = _user_fk()
    created_at: Mapped[datetime] = _created()

    author: Mapped[User | None] = relationship(lazy="joined")


class PlanGeometry(Base):
    """Which geometry a plan refers to in any of its revisions. Such geometry is never deleted.

    A row can outlive the revision it was written for; services/removal.py takes care of that.
    """

    __tablename__ = "plan_geometry"

    plan_id: Mapped[str] = mapped_column(Id, ForeignKey("plans.id", ondelete="CASCADE"), primary_key=True)
    mesh_version_id: Mapped[str] = mapped_column(
        Id, ForeignKey("mesh_versions.id", ondelete="CASCADE"), primary_key=True, index=True
    )


# ------------------------------------------------------------------------------- audit trail


class AuditEntry(Base):
    """One link of a hash chain. The migration adds triggers that refuse changes and deletions."""

    __tablename__ = "audit_entries"
    __table_args__ = (
        UniqueConstraint("chain", "seq"),
        Index(None, "chain", "action", "seq"),
        Index(None, "chain", "user_id", "seq"),
        Index(None, "case_id", "created_at"),
    )

    id: Mapped[str] = _pk()
    chain: Mapped[str] = mapped_column(String(48))
    seq: Mapped[int] = mapped_column(BigInteger)
    created_at: Mapped[datetime] = mapped_column(UtcDateTime)
    user_id: Mapped[str | None] = mapped_column(Id)
    action: Mapped[str] = mapped_column(String(60))
    resource_type: Mapped[str] = mapped_column(String(30))
    resource_id: Mapped[str | None] = mapped_column(String(64))
    case_id: Mapped[str | None] = mapped_column(Id)
    ip: Mapped[str | None] = mapped_column(String(64))
    detail: Mapped[str] = mapped_column(Text)  # canonical JSON, hashed exactly as stored
    key_id: Mapped[str] = mapped_column(String(20))
    previous_hash: Mapped[str] = mapped_column(Hash)
    hash: Mapped[str] = mapped_column(Hash)


class AuditChain(Base):
    """The end of each chain, authenticated so that cutting off entries is noticed."""

    __tablename__ = "audit_chains"

    chain: Mapped[str] = mapped_column(String(48), primary_key=True)
    length: Mapped[int] = mapped_column(BigInteger, default=0)
    last_hash: Mapped[str] = mapped_column(Hash)
    key_id: Mapped[str] = mapped_column(String(20))
    seal: Mapped[str] = mapped_column(Hash)
