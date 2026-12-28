"""Where encrypted files are kept: a local directory or an S3-compatible bucket.

Backends only ever see ciphertext. A key becomes visible with its complete content or not
at all.
"""

from __future__ import annotations

import io
import os
import re
import secrets
import shutil
import stat
from collections.abc import Iterable, Iterator
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Protocol

from neuroptra.config import Settings

_KEY = re.compile(r"[a-z0-9]+(/[a-z0-9]+)*")
_READ_BYTES = 1024 * 1024


class BlobMissingError(Exception):
    """The database refers to a file that is not in the store."""


def _check(key: str) -> str:
    """Keys are built from identifiers; anything else is a programming error, not user input."""
    if not _KEY.fullmatch(key):
        raise ValueError("Invalid storage key")
    return key


class BlobStore(Protocol):
    name: str

    def put(self, key: str, parts: Iterable[bytes]) -> int:
        """Stores a stream and returns its size."""

    def open(self, key: str) -> Iterator[bytes]:
        """Raises :class:`BlobMissingError` right away, not at the first chunk."""

    def delete(self, key: str) -> None:
        """Deleting something that is not there is fine."""

    def delete_prefix(self, prefix: str) -> int: ...

    def list(self, prefix: str) -> Iterator[tuple[str, datetime]]:
        """Keys below a prefix with the time they were written."""

    def discard_drafts(self, before: datetime) -> None:
        """Removes what processes were writing that died before the given time."""

    def check(self) -> None:
        """Raises when the store cannot be written to."""


class LocalStore:
    name = "local"

    def __init__(self, root: Path, *, durable: bool = True) -> None:
        self._root = root
        self._durable = durable
        root.mkdir(parents=True, exist_ok=True, mode=0o700)

    def _path(self, key: str) -> Path:
        return self._root / _check(key)

    def put(self, key: str, parts: Iterable[bytes]) -> int:
        path = self._path(key)
        path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        draft = path.with_name(f".{path.name}.{secrets.token_hex(6)}")
        size = 0
        try:
            descriptor = os.open(draft, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(descriptor, "wb") as file:
                for part in parts:
                    size += file.write(part)
                if self._durable:
                    file.flush()
                    os.fsync(file.fileno())
            os.replace(draft, path)
        except BaseException:
            draft.unlink(missing_ok=True)
            raise
        if self._durable:
            directory = os.open(path.parent, os.O_RDONLY)
            try:
                os.fsync(directory)
            finally:
                os.close(directory)
        return size

    def open(self, key: str) -> Iterator[bytes]:
        try:
            file = self._path(key).open("rb")
        except FileNotFoundError as exc:
            raise BlobMissingError(key) from exc
        return self._read(file)

    @staticmethod
    def _read(file: io.BufferedReader) -> Iterator[bytes]:
        with file:
            while part := file.read(_READ_BYTES):
                yield part

    def delete(self, key: str) -> None:
        self._path(key).unlink(missing_ok=True)

    def delete_prefix(self, prefix: str) -> int:
        directory = self._path(prefix)
        if not directory.is_dir():
            return 0
        count = sum(1 for item in directory.rglob("*") if item.is_file())
        shutil.rmtree(directory)
        return count

    @staticmethod
    def _files(directory: Path) -> Iterator[tuple[Path, datetime]]:
        for path in sorted(directory.rglob("*")):
            try:
                info = path.stat()
            except FileNotFoundError:
                continue  # its case was deleted in the meantime
            if stat.S_ISREG(info.st_mode):
                yield path, datetime.fromtimestamp(info.st_mtime, UTC)

    def list(self, prefix: str) -> Iterator[tuple[str, datetime]]:
        for path, written in self._files(self._path(prefix)):
            if not path.name.startswith("."):
                yield path.relative_to(self._root).as_posix(), written

    def discard_drafts(self, before: datetime) -> None:
        for path, written in self._files(self._root):
            if path.name.startswith(".") and written < before:
                path.unlink(missing_ok=True)

    def check(self) -> None:
        probe = self._root / f".probe-{secrets.token_hex(4)}"
        probe.write_bytes(b"")
        probe.unlink()


class _StreamReader(io.RawIOBase):
    """Presents an iterator of byte strings as the file object boto3 wants to upload."""

    def __init__(self, parts: Iterable[bytes]) -> None:
        self._parts = iter(parts)
        self._rest = memoryview(b"")
        self.size = 0

    def readable(self) -> bool:
        return True

    def readinto(self, buffer: Any) -> int:
        while not self._rest:
            part = next(self._parts, None)
            if part is None:
                return 0
            self._rest = memoryview(part)
        count = min(len(buffer), len(self._rest))
        buffer[:count] = self._rest[:count]
        self._rest = self._rest[count:]
        self.size += count
        return count


class S3Store:
    name = "s3"

    def __init__(self, client: Any, bucket: str, prefix: str = "") -> None:
        self._client = client
        self._bucket = bucket
        self._prefix = f"{prefix.strip('/')}/" if prefix.strip("/") else ""

    def _full(self, key: str) -> str:
        return self._prefix + _check(key)

    def put(self, key: str, parts: Iterable[bytes]) -> int:
        reader = _StreamReader(parts)
        # Uploads in parts of 8 MB when the stream is longer than that. S3 publishes the
        # object only after the last part.
        self._client.upload_fileobj(io.BufferedReader(reader, _READ_BYTES), self._bucket, self._full(key))
        return reader.size

    def open(self, key: str) -> Iterator[bytes]:
        try:
            body = self._client.get_object(Bucket=self._bucket, Key=self._full(key))["Body"]
        except self._client.exceptions.ClientError as exc:
            if exc.response.get("Error", {}).get("Code") in ("NoSuchKey", "404"):
                raise BlobMissingError(key) from exc
            raise
        return self._read(body)

    @staticmethod
    def _read(body: Any) -> Iterator[bytes]:
        try:
            yield from body.iter_chunks(_READ_BYTES)
        finally:
            body.close()

    def delete(self, key: str) -> None:
        self._client.delete_object(Bucket=self._bucket, Key=self._full(key))

    def _objects(self, prefix: str) -> Iterator[dict[str, Any]]:
        pages = self._client.get_paginator("list_objects_v2").paginate(
            Bucket=self._bucket, Prefix=self._full(prefix) + "/"
        )
        for page in pages:
            yield from page.get("Contents", ())

    def delete_prefix(self, prefix: str) -> int:
        keys = [item["Key"] for item in self._objects(prefix)]
        for start in range(0, len(keys), 1000):
            batch = [{"Key": key} for key in keys[start : start + 1000]]
            result = self._client.delete_objects(
                Bucket=self._bucket, Delete={"Objects": batch, "Quiet": True}
            )
            if result.get("Errors"):
                raise OSError(f"{len(result['Errors'])} objects could not be deleted from the bucket")
        return len(keys)

    def list(self, prefix: str) -> Iterator[tuple[str, datetime]]:
        for item in self._objects(prefix):
            yield item["Key"].removeprefix(self._prefix), item["LastModified"]

    def discard_drafts(self, before: datetime) -> None:
        """Left to a lifecycle rule of the bucket, see docs/DEPLOYMENT.md."""

    def check(self) -> None:
        self._client.head_bucket(Bucket=self._bucket)


def create_store(settings: Settings) -> BlobStore:
    if settings.storage_backend == "local":
        return LocalStore(settings.local_storage_dir, durable=settings.is_production)
    try:
        import boto3
        from botocore.config import Config
    except ImportError as exc:
        raise RuntimeError("S3 storage needs the 's3' extra: pip install 'neuroptra[s3]'") from exc
    client = boto3.client(
        "s3",
        region_name=settings.s3_region,
        endpoint_url=settings.s3_endpoint_url,
        aws_access_key_id=settings.s3_access_key_id.get_secret_value() or None,
        aws_secret_access_key=settings.s3_secret_access_key.get_secret_value() or None,
        config=Config(
            retries={"max_attempts": 5, "mode": "standard"},
            # Many S3-compatible servers reject the newer default checksums; integrity is
            # already covered by the authenticated encryption.
            request_checksum_calculation="when_required",
            response_checksum_validation="when_required",
        ),
    )
    return S3Store(client, settings.s3_bucket, settings.s3_prefix)
