"""Everything a process needs, built once from the settings: API, worker, CLI and tests alike."""

from __future__ import annotations

import os
import secrets
import socket
from typing import TYPE_CHECKING, Any

from neuroptra import audit, engine
from neuroptra.config import Settings
from neuroptra.db import Database, Session
from neuroptra.mailer import Email, Messages, create_mailer
from neuroptra.models import Case, User
from neuroptra.security.keys import MasterKeys, SigningKeys
from neuroptra.security.lockout import Lockout
from neuroptra.security.passwords import Passwords
from neuroptra.security.sessions import Sessions
from neuroptra.storage.backends import create_store
from neuroptra.storage.workdir import WorkArea

if TYPE_CHECKING:
    from neuroptra.jobs.runner import JobRunner


class Runtime:
    def __init__(self, settings: Settings) -> None:
        self.settings = settings
        self.process_id = f"{socket.gethostname()[:40]}-{os.getpid()}-{secrets.token_hex(4)}"
        self.db = Database(settings.sqlalchemy_url, pool_size=settings.db_pool_size)
        self.store = create_store(settings)
        self.work = WorkArea(settings.private_work_dir)
        self.master_keys = MasterKeys(settings.master_key_bytes, settings.previous_master_keys)
        self.signing_keys = SigningKeys(
            settings.secret_key.get_secret_value().encode(), settings.previous_secret_keys
        )
        self.passwords = Passwords(
            time_cost=settings.argon2_time_cost,
            memory_kib=settings.argon2_memory_kib,
            parallelism=settings.argon2_parallelism,
        )
        self.sessions = Sessions(settings, self.signing_keys)
        self.lockout = Lockout(
            self.db,
            self.signing_keys,
            per_account=settings.login_max_failures_per_account,
            per_address=settings.login_max_failures_per_address,
            window_minutes=settings.login_window_minutes,
        )
        self.mailer = create_mailer(settings, self.db)
        self.messages = Messages(settings.public_origin)
        self._runner: JobRunner | None = None
        engine.configure(settings)

    @property
    def runner(self) -> JobRunner:
        if self._runner is None:
            from neuroptra.jobs.runner import create_runner  # imports the job handlers

            self._runner = create_runner(self)
        return self._runner

    def close(self) -> None:
        if self._runner is not None:
            self._runner.close()
        self.mailer.close()
        self.work.close()
        self.db.dispose()

    # ------------------------------------------------------------------------ conveniences

    def send_after_commit(self, db: Session, email: Email) -> None:
        db.after_commit(lambda: self.mailer.send(email))

    def audit(
        self,
        db: Session,
        action: str,
        *,
        user: User | None = None,
        case: Case | None = None,
        resource_type: str,
        resource_id: str | None = None,
        ip: str | None = None,
        detail: dict[str, Any] | None = None,
    ) -> None:
        """Records an event with the current transaction.

        Events about a case belong to the chain of its owner's institution, also when a person
        from elsewhere caused them; all others belong to the acting person's.
        """
        audit.record(
            db,
            self.signing_keys,
            action,
            chain=audit.chain_of(case.owner if case is not None else user),
            user_id=user.id if user is not None else None,
            resource_type=resource_type,
            resource_id=resource_id,
            case_id=case.id if case is not None else None,
            ip=ip,
            detail=detail,
        )
