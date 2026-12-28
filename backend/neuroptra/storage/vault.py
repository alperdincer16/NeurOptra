"""The encrypted files of one case.

Each case has its own random data key. The database stores it wrapped by the master key and
nothing else can decrypt the files, so removing that one row makes every copy of them unreadable,
also those in backups. Only an older backup of the database still contains the row.

A vault writes files before the rows that refer to them are committed. It remembers what it
wrote; whoever uses it calls :meth:`CaseVault.discard` when those rows never arrive.
"""

from __future__ import annotations

import os
import zlib
from collections.abc import Callable, Iterable, Iterator

from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from sqlalchemy import delete, select

from neuroptra.db import Session, new_id
from neuroptra.models import Blob, CaseKey
from neuroptra.security.keys import MasterKeys
from neuroptra.storage.backends import BlobStore
from neuroptra.storage.crypto import CorruptBlobError, decrypt_stream, encrypt_stream

GZIP = 31  # zlib window bits for the gzip container
_LEVEL = 4  # images get no smaller above this level, but take two to five times as long
_PIECE = 1024 * 1024


class CaseKeyDestroyedError(Exception):
    """The case was deleted; nothing in it can be read any more."""


def gzip_stream(parts: Iterable[bytes], level: int = _LEVEL) -> Iterator[bytes]:
    """Deterministic: the same input always gives the same bytes."""
    compressor = zlib.compressobj(level, zlib.DEFLATED, GZIP)
    for part in parts:
        view = memoryview(part).cast("B")
        for start in range(0, len(view), _PIECE):
            if piece := compressor.compress(view[start : start + _PIECE]):
                yield piece
    yield compressor.flush()


def case_prefix(case_id: str) -> str:
    return f"cases/{case_id}"


def _storage_key(case_id: str, blob_id: str) -> str:
    return f"{case_prefix(case_id)}/{blob_id}"


def remove_blobs(db: Session, store: BlobStore, case_id: str, blob_ids: Iterable[str | None]) -> None:
    """Deletes rows now and their files once the transaction is committed. Needs no key."""
    ids = [blob_id for blob_id in blob_ids if blob_id]
    for start in range(0, len(ids), 500):
        part = ids[start : start + 500]
        db.execute(
            delete(Blob)
            .where(Blob.id.in_(part), Blob.case_id == case_id)
            .execution_options(synchronize_session=False)
        )

    def delete_files() -> None:
        for blob_id in ids:
            store.delete(_storage_key(case_id, blob_id))

    db.after_commit(delete_files)


class CaseVault:
    def __init__(self, store: BlobStore, case_id: str, data_key: bytes) -> None:
        self.case_id = case_id
        self._store = store
        self._data_key = data_key
        self._created: list[Blob] = []
        # Called between two pieces of a file that is written. Jobs stop there by raising.
        self.checkpoint: Callable[[], None] | None = None

    def _key(self, blob_id: str) -> str:
        return _storage_key(self.case_id, blob_id)

    # -------------------------------------------------------------------------- writing

    def write(self, kind: str, content: bytes | Iterable[bytes], *, compress: bool = False) -> Blob:
        """Encrypts and stores a file. The returned row still has to be added to a session."""
        parts: Iterable[bytes] = [content] if isinstance(content, (bytes, bytearray, memoryview)) else content
        if compress:
            parts = gzip_stream(parts)
        blob = Blob(id=new_id(), case_id=self.case_id, kind=kind, encoding="gzip" if compress else None)
        size = 0

        def counted() -> Iterator[bytes]:
            nonlocal size
            for part in parts:
                if self.checkpoint is not None:
                    self.checkpoint()
                size += len(part)
                yield part

        # Registered first: a half-written file of an S3 upload must be cleaned up as well
        self._created.append(blob)
        blob.stored_size = self._store.put(
            self._key(blob.id), encrypt_stream(counted(), self._data_key, self._identity(blob.id))
        )
        blob.size = size
        return blob

    def discard(self) -> None:
        """Removes everything this vault wrote."""
        for blob in self._created:
            self._store.delete(self._key(blob.id))
        self._created.clear()

    def keep(self) -> None:
        """The rows are committed: the files are no longer this vault's to discard."""
        self._created.clear()

    def remove(self, db: Session, blob_ids: Iterable[str | None]) -> None:
        remove_blobs(db, self._store, self.case_id, blob_ids)

    # -------------------------------------------------------------------------- reading

    def _identity(self, blob_id: str) -> str:
        return f"{self.case_id}/{blob_id}"

    def open(self, blob_id: str) -> Iterator[bytes]:
        """The file as stored: compressed when the blob says so."""
        return decrypt_stream(self._store.open(self._key(blob_id)), self._data_key, self._identity(blob_id))

    def read(self, blob: Blob, *, size: int | None = None) -> bytearray:
        """The uncompressed content. Give the size when it is known to avoid a second copy."""
        parts = self.open(blob.id)
        if blob.encoding == "gzip":
            parts = _gunzip(parts)
        if size is None:
            content = bytearray()
            for part in parts:
                content += part
            return content
        content = bytearray(size)
        view, position = memoryview(content), 0
        for part in parts:
            end = position + len(part)
            if end > size:
                raise CorruptBlobError("A stored file is longer than expected.")
            view[position:end] = part
            position = end
        if position != size:
            raise CorruptBlobError("A stored file is shorter than expected.")
        return content


def _gunzip(parts: Iterable[bytes]) -> Iterator[bytes]:
    decompressor = zlib.decompressobj(GZIP)
    try:
        for part in parts:
            data = decompressor.decompress(part, _PIECE)
            while data:
                yield data
                data = decompressor.decompress(decompressor.unconsumed_tail, _PIECE)
        if rest := decompressor.flush():
            yield rest
    except zlib.error as exc:
        raise CorruptBlobError("A stored file cannot be decompressed.") from exc
    if not decompressor.eof:
        raise CorruptBlobError("A stored file is incomplete.")


# ------------------------------------------------------------------------------- key handling


def _context(case_id: str) -> str:
    return f"case-key:{case_id}"


def _seal_salt(data_key: bytes, salt: bytes) -> bytes:
    nonce = os.urandom(12)
    return nonce + AESGCM(data_key).encrypt(nonce, salt, b"neuroptra/uid-salt")


def new_case_key(
    store: BlobStore, keys: MasterKeys, case_id: str, *, uid_salt: bytes | None = None
) -> tuple[CaseKey, CaseVault]:
    """A random key for a new case. The files can be written before the row is inserted."""
    data_key = os.urandom(32)
    key_id, wrapped = keys.seal(data_key, _context(case_id))
    row = CaseKey(
        case_id=case_id,
        master_key_id=key_id,
        wrapped_key=wrapped,
        uid_salt=_seal_salt(data_key, uid_salt or os.urandom(32)),
    )
    return row, CaseVault(store, case_id, data_key)


def _unwrap(db: Session, keys: MasterKeys, case_id: str) -> tuple[CaseKey, bytes]:
    row = db.get(CaseKey, case_id, populate_existing=True)
    if row is None:
        raise CaseKeyDestroyedError(case_id)
    return row, keys.open(row.master_key_id, row.wrapped_key, _context(case_id))


def open_vault(db: Session, store: BlobStore, keys: MasterKeys, case_id: str) -> CaseVault:
    _, data_key = _unwrap(db, keys, case_id)
    return CaseVault(store, case_id, data_key)


def read_uid_salt(db: Session, keys: MasterKeys, case_id: str) -> bytes:
    row, data_key = _unwrap(db, keys, case_id)
    return AESGCM(data_key).decrypt(row.uid_salt[:12], row.uid_salt[12:], b"neuroptra/uid-salt")


def rewrap_case_keys(db: Session, keys: MasterKeys, *, limit: int = 200) -> int:
    """Moves up to ``limit`` data keys to the current master key. Files are not touched."""
    rows = db.scalars(
        select(CaseKey)
        .where(CaseKey.master_key_id != keys.current_id)
        .order_by(CaseKey.case_id)
        .limit(limit)
        .with_for_update()
    ).all()
    for row in rows:
        data_key = keys.open(row.master_key_id, row.wrapped_key, _context(row.case_id))
        row.master_key_id, row.wrapped_key = keys.seal(data_key, _context(row.case_id))
    return len(rows)
