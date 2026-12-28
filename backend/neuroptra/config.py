"""Configuration from environment variables with the prefix ``NEUROPTRA_``.

Development works without any configuration: keys are generated once into the ignored
directory ``var`` and everything else has a local default. Production has no
defaults for anything that protects or locates patient data. :func:`load_settings` raises
:class:`ConfigurationError` with the complete list of problems instead of starting unsafely.
"""

from __future__ import annotations

import base64
import binascii
import json
import os
import secrets
from functools import cached_property
from ipaddress import IPv4Network, IPv6Network, ip_network
from pathlib import Path
from typing import Annotated, Any, Literal
from urllib.parse import urlsplit

from pydantic import BeforeValidator, Field, SecretStr, ValidationError
from pydantic_settings import BaseSettings, SettingsConfigDict

BACKEND_DIR = Path(__file__).resolve().parent.parent
# Local files belong next to the source code, or to where the program runs if it was installed
_IN_SOURCE_TREE = (BACKEND_DIR / "pyproject.toml").is_file()
DEFAULT_VAR_DIR = (BACKEND_DIR if _IN_SOURCE_TREE else Path.cwd()) / "var"
DEV_KEY_FILE = "dev-keys.json"
DEV_PUBLIC_URL = "http://localhost:3000"

MIB = 1024 * 1024
GIB = 1024 * MIB

Environment = Literal["development", "test", "production"]


class ConfigurationError(Exception):
    """The process must not start with this configuration. The message says what to change."""


# Container tools pass a variable that nobody set as an empty text. As a path that would be the
# current directory, where the files of a container are lost when it is replaced.
_EMPTY_IS_UNSET = BeforeValidator(lambda value: None if value == "" else value)
OptionalPath = Annotated[Path | None, _EMPTY_IS_UNSET]
OptionalText = Annotated[str | None, _EMPTY_IS_UNSET]


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_prefix="NEUROPTRA_", extra="ignore", frozen=True)

    env: Environment = "development"

    # ---- keys. "previous" values are comma separated and only used to read old data
    secret_key: SecretStr = SecretStr("")
    secret_key_previous: SecretStr = SecretStr("")
    master_key: SecretStr = SecretStr("")
    master_key_previous: SecretStr = SecretStr("")

    # ---- locations
    public_url: str = ""
    database_url: SecretStr = SecretStr("")
    var_dir: Annotated[Path, BeforeValidator(lambda value: value or DEFAULT_VAR_DIR)] = DEFAULT_VAR_DIR
    storage_backend: Literal["local", "s3"] = "local"
    storage_dir: OptionalPath = None
    work_dir: OptionalPath = None
    s3_bucket: str = ""
    s3_prefix: str = ""
    s3_region: OptionalText = None
    s3_endpoint_url: OptionalText = None
    s3_access_key_id: SecretStr = SecretStr("")
    s3_secret_access_key: SecretStr = SecretStr("")

    # ---- background jobs
    job_backend: Literal["inline", "thread", "celery"] = "thread"
    job_threads: int = Field(default=2, ge=1, le=64)
    redis_url: SecretStr = SecretStr("")
    job_heartbeat_seconds: float = Field(default=10, gt=0)
    job_stale_seconds: float = Field(default=90, gt=0)
    job_max_attempts: int = Field(default=2, ge=1)
    job_max_minutes: float = Field(default=180, gt=0)

    # ---- AI models. Read by the imaging library, see engine.configure
    models_dir: OptionalPath = None
    models_python: OptionalPath = None  # None: the interpreter this process runs with

    # ---- email
    smtp_host: str = ""
    smtp_port: int = 587
    smtp_username: str = ""
    smtp_password: SecretStr = SecretStr("")
    smtp_security: Literal["starttls", "tls", "none"] = "starttls"
    mail_from: str = "NeurOptra <no-reply@localhost>"

    # ---- accounts and sessions
    # "invitation": only somebody with an invitation of an institution can create an account
    registration: Literal["open", "invitation"] = "open"
    session_idle_minutes: int = Field(default=30, ge=5, le=240)
    session_absolute_hours: float = Field(default=12, gt=0, le=24)
    login_max_failures_per_account: int = Field(default=5, ge=1)
    login_max_failures_per_address: int = Field(default=30, ge=1)
    login_window_minutes: int = Field(default=15, ge=1)
    # Unauthenticated account requests never answer faster than this, so that their duration
    # says nothing about whether an account exists.
    auth_floor_ms: int = Field(default=350, ge=0)
    argon2_time_cost: int = Field(default=3, ge=1)
    argon2_memory_kib: int = Field(default=64 * 1024, ge=8)
    argon2_parallelism: int = Field(default=4, ge=1)
    trusted_proxies: str = ""  # comma-separated addresses or networks whose X-Forwarded-For counts

    # ---- limits
    storage_quota_gb: float = Field(default=100, gt=0)
    upload_chunk_mb: int = Field(default=8, ge=1, le=64)
    upload_max_files: int = Field(default=20_000, ge=1)
    upload_max_file_gb: float = Field(default=8, gt=0)
    upload_max_total_gb: float = Field(default=20, gt=0)
    upload_expiry_hours: int = Field(default=24, ge=1)
    max_volume_mb: int = Field(default=2048, ge=1)
    max_geometry_mb: int = Field(default=512, ge=1)

    # ---- operation
    # Whether the API process deletes archived cases when the period their institution has set is
    # over. Turn it off to run "python -m neuroptra.cli retention" on a schedule of your own.
    retention_automatic: bool = True
    log_level: Literal["DEBUG", "INFO", "WARNING", "ERROR"] = "INFO"
    log_format: Literal["auto", "json", "text"] = "auto"
    db_pool_size: int = Field(default=10, ge=1)

    # -------------------------------------------------------------- derived values

    @property
    def is_production(self) -> bool:
        return self.env == "production"

    @property
    def secure_cookies(self) -> bool:
        return self.env != "development"

    @property
    def smtp_configured(self) -> bool:
        return bool(self.smtp_host)

    @property
    def dev_outbox_enabled(self) -> bool:
        return self.env in ("development", "test") and not self.smtp_configured

    @cached_property
    def sqlalchemy_url(self) -> str:
        """The database URL with the driver this project installs."""
        url = self.database_url.get_secret_value()
        for scheme in ("postgres://", "postgresql://"):
            if url.startswith(scheme):
                return "postgresql+psycopg://" + url.removeprefix(scheme)
        return url

    @cached_property
    def public_origin(self) -> str:
        return self.public_url.rstrip("/")

    @cached_property
    def master_key_bytes(self) -> bytes:
        return decode_master_key(self.master_key.get_secret_value())

    @cached_property
    def previous_master_keys(self) -> list[bytes]:
        return [decode_master_key(value) for value in _split(self.master_key_previous.get_secret_value())]

    @cached_property
    def previous_secret_keys(self) -> list[bytes]:
        return [value.encode() for value in _split(self.secret_key_previous.get_secret_value())]

    @cached_property
    def trusted_proxy_networks(self) -> list[IPv4Network | IPv6Network]:
        return [ip_network(value, strict=False) for value in _split(self.trusted_proxies)]

    @cached_property
    def local_storage_dir(self) -> Path:
        return self.storage_dir or self.var_dir / "storage"

    @cached_property
    def private_work_dir(self) -> Path:
        """Parent of the per-job directories that hold plaintext for as long as a job runs."""
        return self.work_dir or self.var_dir / "work"

    @property
    def upload_chunk_bytes(self) -> int:
        return self.upload_chunk_mb * MIB

    @property
    def storage_quota_bytes(self) -> int:
        return int(self.storage_quota_gb * GIB)

    @property
    def max_geometry_bytes(self) -> int:
        return self.max_geometry_mb * MIB


def _split(value: str) -> list[str]:
    return [part.strip() for part in value.split(",") if part.strip()]


def decode_master_key(value: str) -> bytes:
    """A master key is 32 random bytes in base64, standard or URL-safe."""
    text = value.strip().replace("-", "+").replace("_", "/")
    try:
        key = base64.b64decode(text + "=" * (-len(text) % 4), validate=True)
    except (binascii.Error, ValueError) as exc:
        raise ConfigurationError("The master key is not valid base64.") from exc
    if len(key) != 32:
        raise ConfigurationError(f"The master key must decode to 32 bytes, not {len(key)}.")
    return key


def generate_secret_key() -> str:
    return secrets.token_urlsafe(48)


def generate_master_key() -> str:
    return base64.b64encode(secrets.token_bytes(32)).decode()


# ------------------------------------------------------------------------- development keys


def _development_keys(var_dir: Path) -> dict[str, str]:
    """Reads the local key file, creating it once. Safe when several processes start together."""
    path = var_dir / DEV_KEY_FILE
    var_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    if not path.exists():
        content = json.dumps(
            {
                "note": "Development only. Deleting this file makes local case data unreadable.",
                "secret_key": generate_secret_key(),
                "master_key": generate_master_key(),
            },
            indent=2,
        )
        # Written completely under a private name first, then published without overwriting.
        draft = var_dir / f".{DEV_KEY_FILE}.{os.getpid()}.{secrets.token_hex(4)}"
        descriptor = os.open(draft, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(descriptor, "w", encoding="utf-8") as file:
            file.write(content)
        try:
            os.link(draft, path)
        except FileExistsError:
            pass  # another process was first; its keys win
        finally:
            draft.unlink()
    keys: dict[str, str] = json.loads(path.read_text(encoding="utf-8"))
    return keys


# ------------------------------------------------------------------------- production checks

_PLACEHOLDERS = ("change", "replace", "example", "placeholder", "secret-key", "insecure", "your-")
_GENERATE = "Generate one with: python -m neuroptra.cli generate-keys"


def _secret_key_problem(value: str) -> str | None:
    if not value:
        return f"NEUROPTRA_SECRET_KEY is not set. {_GENERATE}"
    if any(word in value.lower() for word in _PLACEHOLDERS):
        return f"NEUROPTRA_SECRET_KEY still holds a placeholder. {_GENERATE}"
    if len(value) < 32 or len(set(value)) < 12:
        return f"NEUROPTRA_SECRET_KEY must be at least 32 random characters. {_GENERATE}"
    return None


def _master_key_problem(value: str) -> str | None:
    if not value:
        return f"NEUROPTRA_MASTER_KEY is not set. Without it no case can be encrypted. {_GENERATE}"
    try:
        key = decode_master_key(value)
    except ConfigurationError as exc:
        return f"NEUROPTRA_MASTER_KEY: {exc} {_GENERATE}"
    if len(set(key)) < 16:
        return f"NEUROPTRA_MASTER_KEY is not random. {_GENERATE}"
    return None


def _production_problems(settings: Settings) -> list[str]:
    secret, master = settings.secret_key.get_secret_value(), settings.master_key.get_secret_value()
    problems = [_secret_key_problem(secret), _master_key_problem(master)]

    dev_file = settings.var_dir / DEV_KEY_FILE
    if dev_file.exists():
        try:
            dev_keys = json.loads(dev_file.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            dev_keys = {}
        if (secret and secret == dev_keys.get("secret_key")) or (
            master and master == dev_keys.get("master_key")
        ):
            problems.append(f"The keys are the development keys from {dev_file}. {_GENERATE}")

    url = settings.sqlalchemy_url
    if not url:
        problems.append(
            "NEUROPTRA_DATABASE_URL is not set. Example: postgresql://neuroptra:password@db:5432/neuroptra"
        )
    elif not url.startswith("postgresql+psycopg://"):
        problems.append("NEUROPTRA_DATABASE_URL must point to PostgreSQL. SQLite is for development only.")

    if not settings.public_url:
        problems.append(
            "NEUROPTRA_PUBLIC_URL is not set. It is the address people open, such as https://plan.example.org"
        )
    else:
        parts = urlsplit(settings.public_url)
        if parts.scheme != "https" or not parts.hostname:
            problems.append(
                "NEUROPTRA_PUBLIC_URL must start with https://. The session cookie is only sent over "
                "encrypted connections."
            )

    if settings.storage_backend == "local" and settings.storage_dir is None:
        problems.append(
            "NEUROPTRA_STORAGE_DIR is not set. Point it at a persistent volume, or use "
            "NEUROPTRA_STORAGE_BACKEND=s3 with NEUROPTRA_S3_BUCKET."
        )
    if settings.job_backend == "inline":
        problems.append(
            "NEUROPTRA_JOB_BACKEND=inline runs imaging jobs inside web requests and is for tests. "
            "Use celery, or thread for a single process."
        )
    return [problem for problem in problems if problem]


def _general_problems(settings: Settings, *, runs_jobs: bool) -> list[str]:
    problems: list[str] = []
    if settings.storage_backend == "s3" and not settings.s3_bucket:
        problems.append("NEUROPTRA_S3_BUCKET is not set although NEUROPTRA_STORAGE_BACKEND=s3.")
    if settings.job_backend == "celery" and not settings.redis_url.get_secret_value():
        problems.append("NEUROPTRA_REDIS_URL is not set although NEUROPTRA_JOB_BACKEND=celery.")
    if settings.models_dir is not None and not settings.models_dir.is_dir():
        problems.append(f"NEUROPTRA_MODELS_DIR: There is no directory {settings.models_dir}.")
    python = settings.models_python if runs_jobs else None
    if python is not None and not (python.is_file() and os.access(python, os.X_OK)):
        problems.append(
            f"NEUROPTRA_MODELS_PYTHON: {python} cannot be executed. Give the full path of a Python "
            "interpreter, such as /opt/models/venv/bin/python."
        )
    if settings.job_stale_seconds < 3 * settings.job_heartbeat_seconds:
        problems.append(
            "NEUROPTRA_JOB_STALE_SECONDS must be at least three times NEUROPTRA_JOB_HEARTBEAT_SECONDS."
        )
    try:
        _ = settings.trusted_proxy_networks
    except ValueError as exc:
        problems.append(f"NEUROPTRA_TRUSTED_PROXIES: {exc}.")
    try:
        _ = settings.previous_master_keys
    except ConfigurationError as exc:
        problems.append(f"NEUROPTRA_MASTER_KEY_PREVIOUS: {exc}")
    return problems


def _env_files() -> tuple[Path, ...]:
    """``.env`` in the repository or in the backend; real environment variables win."""
    explicit = os.environ.get("NEUROPTRA_ENV_FILE")
    if explicit is not None:
        return (Path(explicit),) if explicit else ()
    if not _IN_SOURCE_TREE:
        return (Path.cwd() / ".env",)
    return (BACKEND_DIR.parent / ".env", BACKEND_DIR / ".env")


def load_settings(*, worker: bool = False, **overrides: Any) -> Settings:
    """Reads and checks the configuration. ``overrides`` take precedence; tests use them.

    ``worker``: this process runs jobs for others. What only jobs need may be missing elsewhere.
    """
    env_files = () if overrides.get("env") == "test" else _env_files()
    try:
        settings = Settings(_env_file=env_files, **overrides)  # type: ignore[call-arg]
    except ValidationError as exc:
        lines = [
            f"NEUROPTRA_{'_'.join(str(part) for part in error['loc']).upper()}: {error['msg']}"
            for error in exc.errors(include_input=False, include_url=False)
        ]
        raise ConfigurationError(_report(lines)) from None

    problems = _general_problems(settings, runs_jobs=worker or settings.job_backend != "celery")
    if settings.is_production:
        problems = _production_problems(settings) + problems
    else:
        defaults: dict[str, Any] = {}
        if not settings.secret_key.get_secret_value() or not settings.master_key.get_secret_value():
            keys = _development_keys(settings.var_dir)
            for name in ("secret_key", "master_key"):
                if not getattr(settings, name).get_secret_value():
                    defaults[name] = SecretStr(keys[name])
        if not settings.database_url.get_secret_value():
            settings.var_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
            defaults["database_url"] = SecretStr(f"sqlite:///{settings.var_dir / 'neuroptra.sqlite3'}")
        if not settings.public_url:
            defaults["public_url"] = DEV_PUBLIC_URL
        if defaults:
            settings = settings.model_copy(update=defaults)
    if problems:
        raise ConfigurationError(_report(problems))
    return settings


def _report(problems: list[str]) -> str:
    return "NeurOptra cannot start with this configuration:\n" + "\n".join(f"  - {p}" for p in problems)
