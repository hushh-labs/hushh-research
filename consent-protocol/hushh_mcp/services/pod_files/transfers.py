"""Resumable immutable chunks; the library owns encryption and authority."""

from __future__ import annotations

import base64
import hashlib
import hmac
import time
from typing import TYPE_CHECKING, Any

from hushh_mcp.services.pod_object_version import ABSENT

from .contracts import CHUNK_BYTES, FilesRefused

if TYPE_CHECKING:
    from .library import FilesLibrary


async def put_chunk(library: FilesLibrary, file_id: str, index: int, data: bytes) -> dict[str, Any]:
    if await library.is_tombstoned(file_id):
        raise FilesRefused("FILES_TOMBSTONED", 410)
    path = library._path(file_id)
    entry, generation = await library._read(path)
    if type(index) is not int or index < 0 or not 0 < len(data) <= CHUNK_BYTES:
        raise FilesRefused("FILES_INVALID_CHUNK", 400)
    if entry["state"] != "uploading" or index > entry["chunks"]:
        raise FilesRefused("FILES_UPLOAD_NOT_WRITABLE")
    expected = min(CHUNK_BYTES, entry["size"] - index * CHUNK_BYTES)
    if len(data) != expected:
        raise FilesRefused("FILES_CHUNK_SIZE_MISMATCH", 400)
    chunk_path = f"chunks/{file_id}/{index:012d}.bin"
    key = base64.b64decode(entry["contentKey"])
    await library.check()
    stored = await library.store.get(chunk_path)
    if stored is None:
        sealed = library._seal(chunk_path, data, key)
        await library.store.put_if_generation(chunk_path, sealed, ABSENT)
        stored = await library.store.get(chunk_path)
    if stored is None or not hmac.compare_digest(
        hashlib.sha256(library._open(chunk_path, stored, key)).digest(),
        hashlib.sha256(data).digest(),
    ):
        raise FilesRefused("FILES_CHUNK_RETRY_CONFLICT")
    if index < entry["chunks"]:
        return library.public(entry)
    entry["receivedHash"] = hashlib.sha256(
        bytes.fromhex(entry["receivedHash"]) + hashlib.sha256(data).digest()
    ).hexdigest()
    entry.update(
        received=entry["received"] + len(data),
        chunks=index + 1,
        revision=entry["revision"] + 1,
        updatedAt=int(time.time() * 1000),
    )
    await library._write(path, entry, generation)
    return library.public(entry)


async def complete(library: FilesLibrary, file_id: str) -> dict[str, Any]:
    if await library.is_tombstoned(file_id):
        raise FilesRefused("FILES_TOMBSTONED", 410)
    path = library._path(file_id)
    entry, generation = await library._read(path)
    if entry["state"] == "ready":
        return library.public(entry)
    if entry["state"] != "uploading" or entry["received"] != entry["size"]:
        raise FilesRefused("FILES_UPLOAD_INCOMPLETE")
    entry.update(state="ready", revision=entry["revision"] + 1, updatedAt=int(time.time() * 1000))
    await library._write(path, entry, generation)
    return library.public(entry)


def _chunk_path(file_id: str, index: int, content_version: int = 0) -> str:
    if content_version > 0:
        return f"chunks/{file_id}/v{content_version:06d}-{index:012d}.bin"
    return f"chunks/{file_id}/{index:012d}.bin"


async def read_chunk(library: FilesLibrary, file_id: str, index: int) -> bytes:
    if await library.is_tombstoned(file_id):
        raise FilesRefused("FILES_TOMBSTONED", 410)
    entry, _ = await library._read(library._path(file_id))
    if entry["state"] != "ready" or entry["kind"] != "file" or not 0 <= index < entry["chunks"]:
        raise FilesRefused("FILES_CHUNK_UNAVAILABLE", 404)
    await library._parent(entry["parent"])
    content_version = int(entry.get("contentVersion") or 0)
    path = _chunk_path(file_id, index, content_version)
    await library.check()
    blob = await library.store.get(path)
    if blob is None:
        raise FilesRefused("FILES_INTEGRITY_FAILURE")
    await library.check()
    return library._open(path, blob, base64.b64decode(entry["contentKey"]))


async def replace_content(
    library: FilesLibrary,
    file_id: str,
    *,
    revision: int,
    data: bytes,
) -> dict[str, Any]:
    """Atomically write a new immutable content version for a bounded ready text file."""
    if len(data) > CHUNK_BYTES:
        raise FilesRefused("FILES_CHUNK_TOO_LARGE", 413)
    if await library.is_tombstoned(file_id):
        raise FilesRefused("FILES_TOMBSTONED", 410)
    path = library._path(file_id)
    entry, generation = await library._read(path)
    if entry["revision"] != revision:
        raise FilesRefused("FILES_REVISION_CONFLICT")
    if entry["kind"] != "file" or entry["state"] != "ready":
        raise FilesRefused("FILES_NOT_READY", 409)
    await library._parent(entry["parent"], file_id)

    previous_version = int(entry.get("contentVersion") or 0)
    next_version = previous_version + 1
    before = {
        "size": entry["size"],
        "received": entry["received"],
        "chunks": entry["chunks"],
        "receivedHash": entry["receivedHash"],
        "contentVersion": previous_version,
    }
    key = base64.b64decode(entry["contentKey"])
    if data:
        chunk_path = _chunk_path(file_id, 0, next_version)
        await library.check()
        sealed = library._seal(chunk_path, data, key)
        if await library.store.put_if_generation(chunk_path, sealed, ABSENT) is None:
            raise FilesRefused("FILES_REVISION_CONFLICT")
        new_hash = hashlib.sha256(
            bytes.fromhex("00" * 32) + hashlib.sha256(data).digest()
        ).hexdigest()
        new_chunks = 1
    else:
        new_hash = "00" * 32
        new_chunks = 0

    entry["history"] = (entry.get("history", []) + [before])[-20:]
    entry.update(
        size=len(data),
        received=len(data),
        chunks=new_chunks,
        receivedHash=new_hash,
        contentVersion=next_version,
        revision=revision + 1,
        updatedAt=int(time.time() * 1000),
    )
    await library._write(path, entry, generation)
    return library.public(entry)
