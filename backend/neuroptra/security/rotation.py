"""Replacing the master key.

1. Put the new key into NEUROPTRA_MASTER_KEY and the old one into NEUROPTRA_MASTER_KEY_PREVIOUS.
2. Restart the API and every worker. From then on whatever is new uses the new key.
3. Run ``python -m neuroptra.cli rotate-master-key``. It can be interrupted and repeated.
4. Remove the old key from the configuration. Keep it apart for as long as there are backups of
   the database from before the change, because they can only be read with it.

Files are not encrypted again. Only the data keys that protect them are, and the secrets of
the second factors.
"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass

from neuroptra import audit
from neuroptra.db import Session
from neuroptra.runtime import Runtime
from neuroptra.security import totp
from neuroptra.security.keys import MasterKeys
from neuroptra.storage.vault import rewrap_case_keys


@dataclass(frozen=True, slots=True)
class Rotation:
    cases: int
    second_factors: int


def _all(rt: Runtime, rewrap: Callable[[Session, MasterKeys], int]) -> int:
    total = 0
    while True:
        with rt.db.write() as db:
            count = rewrap(db, rt.master_keys)
        if not count:
            return total
        total += count


def rotate_master_key(rt: Runtime) -> Rotation:
    done = Rotation(cases=_all(rt, rewrap_case_keys), second_factors=_all(rt, totp.rewrap_secrets))
    if done.cases or done.second_factors:
        with rt.db.write() as db:
            detail = {"cases": done.cases, "second_factors": done.second_factors, "by": "command line"}
            audit.record(
                db,
                rt.signing_keys,
                "system.master_key_rotated",
                chain=audit.PLATFORM,
                resource_type="master_key",
                resource_id=rt.master_keys.current_id,
                detail=detail,
            )
    return done
