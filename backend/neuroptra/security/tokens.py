"""Random bearer tokens. The database only ever sees their SHA-256."""

from __future__ import annotations

import hashlib
import secrets


def new_token() -> str:
    """256 random bits, URL-safe."""
    return secrets.token_urlsafe(32)


def hash_token(token: str) -> str:
    # A plain hash is enough: the input has full entropy, there is nothing to guess.
    return hashlib.sha256(token.encode()).hexdigest()
