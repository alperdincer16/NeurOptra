"""The two root keys and what is derived from them.

* The **master key** encrypts: it wraps the data key of every case and the TOTP secrets.
* The **secret key** authenticates: audit chain, CSRF tokens, lookup hashes.

Both are identified by a fingerprint that is stored next to everything they produced, so old
data stays readable while a key is being replaced.
"""

from __future__ import annotations

import hashlib
import hmac
import os
from collections.abc import Sequence

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.hashes import SHA256
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

_NONCE_BYTES = 12


class UnknownKeyError(Exception):
    """Data refers to a key that is not configured any more."""


class SealError(Exception):
    """Sealed data was changed or belongs to a different context."""


def fingerprint(key: bytes) -> str:
    return hashlib.sha256(b"neuroptra/key-id\0" + key).hexdigest()[:16]


def derive(key: bytes, purpose: str, *, salt: bytes | None = None) -> bytes:
    """An independent 256-bit key for one purpose."""
    return HKDF(algorithm=SHA256(), length=32, salt=salt, info=f"neuroptra/{purpose}".encode()).derive(key)


class MasterKeys:
    """Seals small secrets with AES-256-GCM under the current master key."""

    def __init__(self, current: bytes, previous: Sequence[bytes] = ()) -> None:
        self.current_id = fingerprint(current)
        self._ciphers = {fingerprint(key): AESGCM(derive(key, "wrap")) for key in (*previous, current)}

    def seal(self, plaintext: bytes, context: str) -> tuple[str, bytes]:
        """Returns the key id and the sealed bytes. Opening requires the same context."""
        nonce = os.urandom(_NONCE_BYTES)
        cipher = self._ciphers[self.current_id]
        return self.current_id, nonce + cipher.encrypt(nonce, plaintext, self._bind(self.current_id, context))

    def open(self, key_id: str, sealed: bytes, context: str) -> bytes:
        cipher = self._ciphers.get(key_id)
        if cipher is None:
            raise UnknownKeyError(
                f"Master key {key_id} is needed but not configured. Add it to NEUROPTRA_MASTER_KEY_PREVIOUS."
            )
        try:
            return cipher.decrypt(sealed[:_NONCE_BYTES], sealed[_NONCE_BYTES:], self._bind(key_id, context))
        except InvalidTag as exc:
            raise SealError("Sealed data is damaged or does not belong here.") from exc

    @staticmethod
    def _bind(key_id: str, context: str) -> bytes:
        return f"neuroptra/seal/v1\0{key_id}\0{context}".encode()


class SigningKeys:
    """HMAC-SHA256 under keys derived from the secret key, one per purpose."""

    def __init__(self, current: bytes, previous: Sequence[bytes] = ()) -> None:
        self.current_id = fingerprint(current)
        self._roots = {fingerprint(key): key for key in (*previous, current)}
        self._derived: dict[tuple[str, str], bytes] = {}

    def knows(self, key_id: str) -> bool:
        return key_id in self._roots

    def mac(self, purpose: str, message: bytes, key_id: str | None = None) -> str:
        key_id = key_id or self.current_id
        key = self._derived.get((key_id, purpose))
        if key is None:
            root = self._roots.get(key_id)
            if root is None:
                raise UnknownKeyError(
                    f"Secret key {key_id} is needed but not configured. "
                    "Add it to NEUROPTRA_SECRET_KEY_PREVIOUS."
                )
            key = self._derived[key_id, purpose] = derive(root, purpose)
        return hmac.new(key, message, hashlib.sha256).hexdigest()

    def matches(self, purpose: str, message: bytes, mac: str) -> bool:
        return hmac.compare_digest(self.mac(purpose, message).encode(), mac.encode())
