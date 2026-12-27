"""Chunked authenticated encryption of files.

Layout of an encrypted file::

    header   magic "NPEB", u8 version, 3 reserved bytes, u32 chunk size, 32 bytes salt
    chunk 0  AES-256-GCM(plaintext of `chunk size` bytes) + 16 byte tag
    ...
    chunk n  the last one, shorter or empty

Every file has its own key, derived from the case's data key, the random salt and the
identity of the file, so the chunk number can serve as nonce without ever repeating. Chunk
number, last-chunk flag, header and identity are authenticated with each chunk. Chunks can
therefore not be reordered, dropped, cut off at the end, or moved to another file or case,
and files of any size are processed with one chunk in memory.
"""

from __future__ import annotations

import os
import struct
from collections.abc import Iterable, Iterator

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from neuroptra.security.keys import derive

MAGIC = b"NPEB"
VERSION = 1
CHUNK_BYTES = 1024 * 1024
TAG_BYTES = 16
_HEADER = struct.Struct(">4sB3xI32s")
HEADER_BYTES = _HEADER.size
_NONCE = struct.Struct(">3xBQ")
_AAD_SUFFIX = struct.Struct(">BQ")


class CorruptBlobError(Exception):
    """The stored file is damaged, incomplete or not the one that was asked for."""


class _Cipher:
    def __init__(self, data_key: bytes, identity: str, header: bytes) -> None:
        *_, salt = _HEADER.unpack(header)
        self._aead = AESGCM(derive(data_key, f"blob/v1/{identity}", salt=salt))
        self._aad = header + identity.encode() + b"\0"

    def encrypt(self, index: int, last: bool, plaintext: bytes) -> bytes:
        return self._aead.encrypt(
            _NONCE.pack(last, index), plaintext, self._aad + _AAD_SUFFIX.pack(last, index)
        )

    def decrypt(self, index: int, last: bool, ciphertext: bytes) -> bytes:
        try:
            return self._aead.decrypt(
                _NONCE.pack(last, index), ciphertext, self._aad + _AAD_SUFFIX.pack(last, index)
            )
        except InvalidTag as exc:
            raise CorruptBlobError("A stored file failed its integrity check.") from exc


def rechunk(parts: Iterable[bytes], size: int) -> Iterator[bytes]:
    """Regroups a byte stream into pieces of exactly ``size`` bytes; the last may be shorter."""
    buffer = bytearray()
    for part in parts:
        view = memoryview(part)
        position = 0
        while position < len(view):
            if not buffer and len(view) - position >= size:
                yield bytes(view[position : position + size])
                position += size
                continue
            taken = view[position : position + size - len(buffer)]
            buffer += taken
            position += len(taken)
            if len(buffer) == size:
                yield bytes(buffer)
                buffer.clear()
    if buffer:
        yield bytes(buffer)


def encrypt_stream(
    parts: Iterable[bytes], data_key: bytes, identity: str, *, chunk_bytes: int = CHUNK_BYTES
) -> Iterator[bytes]:
    header = _HEADER.pack(MAGIC, VERSION, chunk_bytes, os.urandom(32))
    cipher = _Cipher(data_key, identity, header)
    yield header
    # One chunk is held back because only the end of the stream tells which one is the last
    held, index = None, 0
    for chunk in rechunk(parts, chunk_bytes):
        if held is not None:
            yield cipher.encrypt(index, False, held)
            index += 1
        held = chunk
    yield cipher.encrypt(index, True, held or b"")


def decrypt_stream(parts: Iterable[bytes], data_key: bytes, identity: str) -> Iterator[bytes]:
    """Yields only authenticated plaintext. Raises at the first chunk that does not verify."""
    source = iter(parts)
    buffer = bytearray()
    while len(buffer) < HEADER_BYTES:
        part = next(source, None)
        if part is None:
            raise CorruptBlobError("A stored file is incomplete.")
        buffer += part
    header = bytes(buffer[:HEADER_BYTES])
    magic, version, chunk_bytes, _ = _HEADER.unpack(header)
    if magic != MAGIC or version != VERSION or not 0 < chunk_bytes <= 64 * CHUNK_BYTES:
        raise CorruptBlobError("A stored file has an unknown format.")
    cipher = _Cipher(data_key, identity, header)

    def remaining() -> Iterator[bytes]:
        yield bytes(buffer[HEADER_BYTES:])
        yield from source

    held, index = None, 0
    for chunk in rechunk(remaining(), chunk_bytes + TAG_BYTES):
        if held is not None:
            yield cipher.decrypt(index, False, held)
            index += 1
        held = chunk
    if held is None:
        raise CorruptBlobError("A stored file is incomplete.")
    yield cipher.decrypt(index, True, held)
