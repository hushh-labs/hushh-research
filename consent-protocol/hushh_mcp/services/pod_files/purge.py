"""Delete a trashed Files entry for good, on every storage backend the library uses.

Order is chosen so an interruption can never make the file readable again:

1. Compare-and-swap the entry into a ``purging`` tombstone that no longer holds
   the content key, the name, or the history. From this write on, every chunk is
   undecryptable and every reader treats the entry as gone.
2. Remove descendants (folders), every content chunk version, and index hints.
3. Remove the tombstone itself, then write a receipt that holds no file names.

A retry on a ``purging`` tombstone resumes at step 2. A retry after step 3
finds nothing and returns an already-complete receipt. Every storage call goes
through ``library.check()``, so only the agent copy that holds write authority
can purge, and account erasure keeps its own separate path.
"""

from __future__ import annotations

import hashlib
import json
import time
from typing import TYPE_CHECKING, Any

from hushh_mcp.services.pod_object_version import ABSENT

from .contracts import FilesRefused, identifier

if TYPE_CHECKING:
    from .library import FilesLibrary

PURGING = "purging"
_MAX_DEPTH = 256
_PAGE = 100


def _tombstone(entry: dict[str, Any]) -> dict[str, Any]:
    parents = {str(entry.get("parent") or "root"), str(entry.get("initialParent") or "root")}
    for previous in entry.get("history") or ():
        if isinstance(previous, dict) and previous.get("parent"):
            parents.add(str(previous["parent"]))
    return {
        "id": entry["id"],
        "kind": entry["kind"],
        "parent": entry["parent"],
        "state": PURGING,
        "name": "",
        "originalName": "",
        "size": 0,
        "received": 0,
        "chunks": 0,
        "receivedHash": "00" * 32,
        "history": [],
        "purgeParents": sorted(parents),
        "revision": int(entry["revision"]) + 1,
        "updatedAt": int(time.time() * 1000),
    }


async def _delete(library: FilesLibrary, key: str) -> int:
    await library.check()
    return 1 if await library.store.delete(key) else 0


async def _first_page(library: FilesLibrary, prefix: str, previous: list[str]) -> list[str]:
    """The next keys still listed under a prefix, or ``[]`` once none remain.

    Object stores may answer an empty page that still carries a cursor, so only
    an empty page without one means the prefix is clear. Seeing the same page
    again after deleting it means storage is not removing it: stop and let a
    later try finish, instead of looping.
    """
    cursor = ""
    while True:
        await library.check()
        keys, following = await library.store.list_page(prefix, cursor, _PAGE)
        if keys:
            if keys == previous:
                raise FilesRefused("FILES_STORAGE_UNAVAILABLE", 503)
            return keys
        if not following or following == cursor:
            return []
        cursor = following


async def _drain(library: FilesLibrary, prefix: str) -> int:
    removed = 0
    keys: list[str] = []
    while keys := await _first_page(library, prefix, keys):
        for key in keys:
            removed += await _delete(library, key)
    return removed


async def _remove(
    library: FilesLibrary, tomb: dict[str, Any], depth: int, tally: dict[str, int]
) -> None:
    if depth > _MAX_DEPTH:
        raise FilesRefused("FILES_FOLDER_DEPTH_LIMIT", 400)
    file_id = identifier(tomb["id"])
    if tomb["kind"] == "folder":
        prefix = f"folders/{file_id}"
        keys: list[str] = []
        while keys := await _first_page(library, prefix, keys):
            for key in keys:
                child_id = key.rsplit("/", 1)[-1].removesuffix(".bin")
                await _purge_child(library, file_id, child_id, depth, tally)
                tally["objects"] += await _delete(library, key)
    tally["objects"] += await _drain(library, f"chunks/{file_id}")
    for parent in tomb.get("purgeParents") or (tomb["parent"],):
        tally["objects"] += await _delete(library, f"folders/{parent}/{file_id}.bin")
    tally["objects"] += await _delete(library, library._path(file_id))
    tally["files" if tomb["kind"] == "file" else "folders"] += 1


async def _purge_child(
    library: FilesLibrary, folder_id: str, child_id: str, depth: int, tally: dict[str, int]
) -> None:
    try:
        child, generation = await library._read(library._path(identifier(child_id)))
    except FilesRefused as exc:
        if exc.status == 404:
            return  # hint for an entry that is already gone
        raise
    if child.get("parent") != folder_id:
        return  # stale hint; the entry now lives elsewhere and is not ours to delete
    if child.get("state") != PURGING:
        child = _tombstone(child)
        await library._write(library._path(child_id), child, generation)
    await _remove(library, child, depth + 1, tally)


def _receipt_id(owner: str, file_id: str) -> str:
    return hashlib.sha256(f"files-purge:{owner}:{file_id}".encode()).hexdigest()[:32]


async def purge(library: FilesLibrary, file_id: str, *, revision: int) -> dict[str, Any]:
    """Permanently delete one trashed entry (a folder takes its contents with it)."""
    file_id = identifier(file_id)
    receipt_id = _receipt_id(library.owner, file_id)
    receipt_path = f"receipts/purge/{receipt_id}.bin"
    path = library._path(file_id)
    try:
        entry, generation = await library._read(path)
    except FilesRefused as exc:
        if exc.status != 404:
            raise
        await library.check()
        sealed = await library.store.get(receipt_path)
        if sealed is not None:
            return {**json.loads(library._open(receipt_path, sealed)), "alreadyComplete": True}
        # Nothing left to remove (or never existed): repeating is harmless.
        return {
            "receiptId": receipt_id,
            "operation": "purge",
            "files": 0,
            "folders": 0,
            "objectsRemoved": 0,
            "alreadyComplete": True,
        }
    if entry.get("state") != PURGING:
        if entry["revision"] != revision:
            raise FilesRefused("FILES_REVISION_CONFLICT")
        if entry.get("state") != "trashed":
            raise FilesRefused("FILES_NOT_TRASHED", 409)
        entry = _tombstone(entry)
        await library._write(path, entry, generation)
    tally = {"files": 0, "folders": 0, "objects": 0}
    await _remove(library, entry, 0, tally)
    receipt = {
        "receiptId": receipt_id,
        "operation": "purge",
        "files": tally["files"],
        "folders": tally["folders"],
        "objectsRemoved": tally["objects"],
        "completedAt": int(time.time() * 1000),
    }
    await library.check()
    blob = library._seal(receipt_path, json.dumps(receipt, separators=(",", ":")).encode())
    await library.store.put_if_generation(receipt_path, blob, ABSENT)
    return receipt
