"""Password hashing (Argon2id) and the password policy of docs/API.md section 3."""

from __future__ import annotations

import re
import threading
from functools import lru_cache
from itertools import pairwise
from pathlib import Path

from argon2 import PasswordHasher
from argon2.exceptions import InvalidHashError, VerificationError
from argon2.low_level import Type

MIN_LENGTH = 12
MAX_LENGTH = 256
_COMMON_FILE = Path(__file__).with_name("common_passwords.txt")
# "p@55w0rd" is as common as "password"
_LEET = str.maketrans("@431!05$7", "aaeiiosst")
_AROUND = re.compile(r"^[\W\d_]+|[\W\d_]+$")
_AFTER = re.compile(r"[\W\d_]+$")


class Passwords:
    """Hashes and verifies. Limits how many hashes run at once because each needs much memory."""

    def __init__(self, *, time_cost: int, memory_kib: int, parallelism: int, concurrent: int = 4) -> None:
        self._hasher = PasswordHasher(
            time_cost=time_cost, memory_cost=memory_kib, parallelism=parallelism, type=Type.ID
        )
        self._slots = threading.BoundedSemaphore(concurrent)
        self._decoy = self._hasher.hash("a password nobody has")

    def hash(self, password: str) -> str:
        with self._slots:
            return self._hasher.hash(password)

    def verify(self, password_hash: str | None, password: str) -> bool:
        """With ``None`` for an unknown account it does the same work and returns False."""
        with self._slots:
            try:
                self._hasher.verify(password_hash or self._decoy, password[:4096])
            except (VerificationError, InvalidHashError):
                return False
        return password_hash is not None

    def needs_rehash(self, password_hash: str) -> bool:
        return self._hasher.check_needs_rehash(password_hash)


@lru_cache(maxsize=1)
def _common() -> frozenset[str]:
    """The bundled list, plus its words without the digits and punctuation around them."""
    lines = _COMMON_FILE.read_text(encoding="utf-8").splitlines()
    entries = {line.strip() for line in lines if line.strip() and not line.startswith("#")}
    cores = (_AROUND.sub("", entry) for entry in entries)
    return frozenset(entries | {core for core in cores if len(core) >= 5})


def _is_common(password: str) -> bool:
    """Also catches the usual decorations: "P@ssw0rd2026!!" is still "password"."""
    lowered = password.lower()
    shapes = {lowered, _AFTER.sub("", lowered), _AROUND.sub("", lowered)}
    shapes |= {shape.translate(_LEET) for shape in shapes}
    return not shapes.isdisjoint(_common())


def _is_pattern(password: str) -> bool:
    """A short unit repeated ("abcabcabcabc") or a straight run ("abcdefghijkl")."""
    text = password.lower()
    for period in range(1, 5):
        if text == (text[:period] * len(text))[: len(text)]:
            return True
    steps = {ord(b) - ord(a) for a, b in pairwise(text)}
    return steps in ({1}, {-1})


def policy_problem(password: str, email: str) -> str | None:
    """What is wrong with a new password, as a sentence for the user, or None."""
    if len(password) < MIN_LENGTH:
        return f"Use at least {MIN_LENGTH} characters."
    if len(password) > MAX_LENGTH:
        return f"Use at most {MAX_LENGTH} characters."
    local_part = email.partition("@")[0].lower()
    if len(local_part) >= 3 and local_part in password.lower():
        return "The password must not contain the first part of your email address."
    if _is_common(password) or _is_pattern(password):
        return "This password is too common or too predictable. Choose something harder to guess."
    return None
