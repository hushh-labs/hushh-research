# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""90-day encrypted chat attachment staging and O(1) One Files promotion."""

from __future__ import annotations

import base64
import hashlib
import mimetypes
import secrets
import time
from typing import TYPE_CHECKING, Any, Literal

from hushh_mcp.services.pod_object_version import ABSENT

from .contracts import CHUNK_BYTES, FilesRefused, display_name, identifier

if TYPE_CHECKING:
    from .library import FilesLibrary

# Deterministic reserved 32-hex parent sentinel so staged chat blobs live in
# the same AES-GCM encrypted pod object store without appearing in root Files
# listings until the owner explicitly promotes them with the Save-to-Files tick.
CHAT_STAGING_PARENT_ID = "0000000000000000000000000000c4a7"

MAX_CHAT_ATTACHMENTS_PER_TURN = 10
MAX_CHAT_ATTACHMENT_BYTES = 50 * 1024 * 1024  # 50 MB per file
MAX_CHAT_TURN_TOTAL_BYTES = 100 * 1024 * 1024  # 100 MB per turn
CHAT_STAGING_RETENTION_DAYS = 90
CHAT_STAGING_RETENTION_MS = CHAT_STAGING_RETENTION_DAYS * 24 * 60 * 60 * 1000

AttachmentLane = Literal["perception", "workspace"]
AttachmentSource = Literal[
    "camera",
    "photos",
    "device",
    "one_files",
    "google_drive",
    "generated",
    "core_files",
    "personal_wiki",
    "wiki",
    "memory",
]
StagingScope = Literal["chat_attachment", "generated_deliverable"]

_PERCEPTION_MIME_PREFIXES = ("image/", "audio/")
_PERCEPTION_EXACT_MIMES = frozenset({"application/pdf"})
_WORKSPACE_EXACT_MIMES = frozenset(
    {
        "text/csv",
        "text/plain",
        "text/markdown",
        "text/tab-separated-values",
        "text/html",
        "text/xml",
        "application/json",
        "application/xml",
        "application/zip",
        "application/x-zip-compressed",
        "application/vnd.ms-excel",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        "application/yaml",
        "text/yaml",
        "application/x-yaml",
        "application/javascript",
        "text/javascript",
        "application/typescript",
        "text/x-python",
    }
)
_WORKSPACE_EXTENSIONS = frozenset(
    {
        ".csv",
        ".tsv",
        ".xlsx",
        ".xls",
        ".json",
        ".jsonl",
        ".md",
        ".markdown",
        ".txt",
        ".yaml",
        ".yml",
        ".xml",
        ".html",
        ".docx",
        ".pptx",
        ".zip",
        ".py",
        ".ts",
        ".tsx",
        ".js",
        ".jsx",
        ".sql",
        ".sh",
        ".swift",
        ".kt",
        ".go",
        ".rs",
        ".java",
        ".log",
    }
)
_BLOCKED_EXTENSIONS = frozenset(
    {
        ".exe",
        ".dll",
        ".msi",
        ".dmg",
        ".pkg",
        ".app",
        ".bat",
        ".cmd",
        ".com",
        ".scr",
        ".pif",
        ".vbs",
        ".ps1",
        ".elf",
        ".so",
        ".dylib",
    }
)
_BLOCKED_MIMES = frozenset(
    {
        "application/x-msdownload",
        "application/x-dosexec",
        "application/x-executable",
        "application/x-mach-binary",
        "application/x-apple-diskimage",
        "application/vnd.microsoft.portable-executable",
    }
)


def _file_extension(filename: str) -> str:
    lower = filename.strip().lower()
    dot = lower.rfind(".")
    return lower[dot:] if dot > 0 else ""


def normalize_mime_type(mime_type: str | None, filename: str) -> str:
    raw = (mime_type or "").split(";", 1)[0].strip().lower()
    if raw and raw != "application/octet-stream":
        return raw
    guessed, _ = mimetypes.guess_type(filename)
    if guessed:
        return guessed.lower()
    ext = _file_extension(filename)
    _ext_map = {
        ".md": "text/markdown",
        ".markdown": "text/markdown",
        ".jsonl": "application/json",
        ".yaml": "application/yaml",
        ".yml": "application/yaml",
        ".ts": "application/typescript",
        ".tsx": "application/typescript",
        ".js": "text/javascript",
        ".jsx": "text/javascript",
        ".py": "text/x-python",
        ".sql": "text/x-sql",
        ".sh": "text/x-shellscript",
        ".swift": "text/x-swift",
        ".kt": "text/x-kotlin",
        ".go": "text/x-go",
        ".rs": "text/x-rust",
        ".java": "text/x-java-source",
        ".log": "text/plain",
        ".xml": "application/xml",
        ".html": "text/html",
        ".svg": "image/svg+xml",
    }
    if ext in _ext_map:
        return _ext_map[ext]
    return raw or "application/octet-stream"


def classify_attachment_lane(mime_type: str | None, filename: str) -> AttachmentLane:
    """Route media/PDFs to native Perception Lane and structured files to Workspace Lane."""
    safe_name = display_name(filename)
    ext = _file_extension(safe_name)
    mime = normalize_mime_type(mime_type, safe_name)
    if ext in _BLOCKED_EXTENSIONS or mime in _BLOCKED_MIMES:
        raise FilesRefused("CHAT_ATTACHMENT_TYPE_UNSUPPORTED", 415)
    if mime == "image/svg+xml" or ext == ".svg":
        return "workspace"
    if mime in _PERCEPTION_EXACT_MIMES or any(
        mime.startswith(prefix) for prefix in _PERCEPTION_MIME_PREFIXES
    ):
        return "perception"
    if mime in _WORKSPACE_EXACT_MIMES or mime.startswith("text/") or ext in _WORKSPACE_EXTENSIONS:
        return "workspace"
    raise FilesRefused("CHAT_ATTACHMENT_TYPE_UNSUPPORTED", 415)


def is_staged_entry_expired(entry: dict[str, Any], *, now_ms: int | None = None) -> bool:
    staging = entry.get("chatStaging")
    if not isinstance(staging, dict) or staging.get("promoted") is True:
        return False
    expires_at = staging.get("expiresAt")
    if not isinstance(expires_at, int):
        return False
    current = int(time.time() * 1000) if now_ms is None else now_ms
    return current >= expires_at


async def create_staged_attachment(
    library: FilesLibrary,
    *,
    name: str,
    mime_type: str,
    size: int,
    request_id: str,
    thread_id: str = "",
    source: AttachmentSource = "device",
    scope: StagingScope = "chat_attachment",
) -> dict[str, Any]:
    """Create a 90-day encrypted staged attachment entry inside the owner's Files store."""
    safe_name = display_name(name)
    if type(size) is not int or size <= 0 or size > MAX_CHAT_ATTACHMENT_BYTES:
        raise FilesRefused(
            "CHAT_ATTACHMENT_SIZE_INVALID", 413 if size > MAX_CHAT_ATTACHMENT_BYTES else 400
        )
    normalized_mime = normalize_mime_type(mime_type, safe_name)
    lane = classify_attachment_lane(normalized_mime, safe_name)
    file_id = hashlib.sha256(f"{library.owner}:chat-staging:{request_id}".encode()).hexdigest()[:32]
    if await library.is_tombstoned(file_id):
        raise FilesRefused("FILES_TOMBSTONED", 410)
    path = library._path(file_id)
    try:
        existing, _ = await library._read(path)
    except FilesRefused as exc:
        if exc.status != 404:
            raise
    else:
        existing_staging = existing.get("chatStaging") or {}
        if (
            existing.get("name"),
            existing.get("size"),
            existing_staging.get("mimeType"),
            existing_staging.get("lane"),
        ) != (safe_name, size, normalized_mime, lane):
            raise FilesRefused("FILES_IDEMPOTENCY_CONFLICT", 409)
        return {**library.public(existing), "chunkBytes": CHUNK_BYTES}

    now_ms = int(time.time() * 1000)
    expires_at = now_ms + CHAT_STAGING_RETENTION_MS
    entry = {
        "id": file_id,
        "name": safe_name,
        "originalName": safe_name,
        "parent": CHAT_STAGING_PARENT_ID,
        "initialParent": CHAT_STAGING_PARENT_ID,
        "kind": "file",
        "size": size,
        "received": 0,
        "chunks": 0,
        "receivedHash": "00" * 32,
        "state": "uploading",
        "revision": 1,
        "updatedAt": now_ms,
        "format": 1,
        "contentKey": base64.b64encode(secrets.token_bytes(32)).decode(),
        "history": [],
        "automaticConsentRevision": None,
        "chatStaging": {
            "scope": scope,
            "threadId": thread_id[:128],
            "mimeType": normalized_mime,
            "lane": lane,
            "source": source,
            "createdAt": now_ms,
            "expiresAt": expires_at,
            "retentionDays": CHAT_STAGING_RETENTION_DAYS,
            "promoted": False,
        },
    }
    await library._index(CHAT_STAGING_PARENT_ID, file_id)
    await library._write(path, entry, ABSENT)
    return {**library.public(entry), "chunkBytes": CHUNK_BYTES}


async def read_attachment_bytes(
    library: FilesLibrary,
    file_id: str,
    *,
    max_bytes: int = MAX_CHAT_ATTACHMENT_BYTES,
) -> tuple[dict[str, Any], bytes]:
    """Read and decrypt a ready staged attachment or One Files entry for the owner."""
    safe_id = identifier(file_id)
    if await library.is_tombstoned(safe_id):
        raise FilesRefused("FILES_TOMBSTONED", 410)
    entry, _ = await library._read(library._path(safe_id))
    if entry.get("kind") != "file" or entry.get("state") != "ready":
        raise FilesRefused("CHAT_ATTACHMENT_NOT_READY", 409)
    if is_staged_entry_expired(entry):
        raise FilesRefused("CHAT_ATTACHMENT_EXPIRED", 410)
    size = int(entry.get("size") or 0)
    if size <= 0 or size > max_bytes:
        raise FilesRefused("CHAT_ATTACHMENT_SIZE_INVALID", 413)
    chunks = int(entry.get("chunks") or 0)
    buf = bytearray()
    for idx in range(chunks):
        part = await library.read_chunk(safe_id, idx)
        if len(buf) + len(part) > max_bytes:
            raise FilesRefused("CHAT_ATTACHMENT_SIZE_INVALID", 413)
        buf.extend(part)
    return library.public(entry), bytes(buf)


async def write_generated_deliverable(
    library: FilesLibrary,
    *,
    name: str,
    mime_type: str,
    data: bytes,
    thread_id: str,
    message_id: str = "",
    request_id: str | None = None,
) -> dict[str, Any]:
    """Encrypt and stage an agent-generated deliverable (PDF, CSV, Markdown) for 90 days."""
    if not data or len(data) > MAX_CHAT_ATTACHMENT_BYTES:
        raise FilesRefused(
            "CHAT_ATTACHMENT_SIZE_INVALID", 413 if len(data) > MAX_CHAT_ATTACHMENT_BYTES else 400
        )
    req_id = request_id or f"deliverable-{secrets.token_hex(12)}"
    created = await create_staged_attachment(
        library,
        name=name,
        mime_type=mime_type,
        size=len(data),
        request_id=req_id,
        thread_id=thread_id,
        source="generated",
        scope="generated_deliverable",
    )
    file_id = str(created["id"])
    offset = 0
    chunk_idx = 0
    while offset < len(data):
        chunk = data[offset : offset + CHUNK_BYTES]
        await library.put_chunk(file_id, chunk_idx, chunk)
        offset += len(chunk)
        chunk_idx += 1
    completed = await library.complete(file_id)
    if message_id:
        path = library._path(file_id)
        entry, generation = await library._read(path)
        staging = dict(entry.get("chatStaging") or {})
        staging["messageId"] = message_id[:128]
        entry["chatStaging"] = staging
        entry["revision"] = int(entry["revision"]) + 1
        entry["updatedAt"] = int(time.time() * 1000)
        await library._write(path, entry, generation)
        completed = library.public(entry)
    return dict(completed)


async def promote_staged_attachment(
    library: FilesLibrary,
    file_id: str,
    *,
    target_parent: str = "root",
    thread_id: str = "",
    message_id: str = "",
) -> dict[str, Any]:
    """O(1) promotion from 90-day encrypted chat staging into permanent One Files."""
    safe_id = identifier(file_id)
    if await library.is_tombstoned(safe_id):
        raise FilesRefused("FILES_TOMBSTONED", 410)
    if target_parent != "root":
        identifier(target_parent)
    await library._parent(target_parent, safe_id)
    path = library._path(safe_id)
    entry, generation = await library._read(path)
    if entry.get("kind") != "file" or entry.get("state") != "ready":
        raise FilesRefused("CHAT_ATTACHMENT_NOT_READY", 409)
    if is_staged_entry_expired(entry):
        raise FilesRefused("CHAT_ATTACHMENT_EXPIRED", 410)

    now_ms = int(time.time() * 1000)
    staging = dict(entry.get("chatStaging") or {})
    if entry.get("parent") != CHAT_STAGING_PARENT_ID and staging.get("promoted") is True:
        return {
            **library.public(entry),
            "promoted": True,
            "alreadyPromoted": True,
        }

    provenance = {
        "threadId": (thread_id or str(staging.get("threadId") or ""))[:128],
        "messageId": (message_id or str(staging.get("messageId") or ""))[:128],
        "promotedAt": now_ms,
        "originScope": str(staging.get("scope") or "chat_attachment"),
    }
    staging["promoted"] = True
    staging["promotedAt"] = now_ms
    staging["expiresAt"] = None
    entry["chatStaging"] = staging
    entry["chatProvenance"] = provenance
    if entry.get("parent") == CHAT_STAGING_PARENT_ID:
        await library._index(target_parent, safe_id)
        entry["parent"] = target_parent
    entry["revision"] = int(entry["revision"]) + 1
    entry["updatedAt"] = now_ms
    await library._write(path, entry, generation)
    return {
        **library.public(entry),
        "promoted": True,
        "alreadyPromoted": False,
    }


async def unpromote_staged_attachment(
    library: FilesLibrary,
    file_id: str,
    *,
    thread_id: str = "",
    message_id: str = "",
) -> dict[str, Any]:
    """O(1) undo of Save-to-Files: move a promoted attachment back into 90-day chat staging."""
    safe_id = identifier(file_id)
    if await library.is_tombstoned(safe_id):
        raise FilesRefused("FILES_TOMBSTONED", 410)
    path = library._path(safe_id)
    entry, generation = await library._read(path)
    if entry.get("kind") != "file" or entry.get("state") != "ready":
        raise FilesRefused("CHAT_ATTACHMENT_NOT_READY", 409)

    raw_staging = entry.get("chatStaging")
    if not isinstance(raw_staging, dict):
        raise FilesRefused("CHAT_ATTACHMENT_NOT_STAGED", 409)
    if is_staged_entry_expired(entry):
        raise FilesRefused("CHAT_ATTACHMENT_EXPIRED", 410)

    staging = dict(raw_staging)
    if entry.get("parent") == CHAT_STAGING_PARENT_ID and staging.get("promoted") is False:
        return {
            **library.public(entry),
            "promoted": False,
            "unpromoted": True,
            "alreadyUnpromoted": True,
        }

    now_ms = int(time.time() * 1000)
    expires_at = now_ms + CHAT_STAGING_RETENTION_MS
    staging["promoted"] = False
    staging.pop("promotedAt", None)
    staging["unpromotedAt"] = now_ms
    staging["expiresAt"] = expires_at
    staging["retentionDays"] = CHAT_STAGING_RETENTION_DAYS
    if thread_id and not staging.get("threadId"):
        staging["threadId"] = thread_id[:128]
    if message_id and not staging.get("messageId"):
        staging["messageId"] = message_id[:128]

    entry["chatStaging"] = staging
    entry.pop("chatProvenance", None)
    if entry.get("parent") != CHAT_STAGING_PARENT_ID:
        await library._index(CHAT_STAGING_PARENT_ID, safe_id)
        entry["parent"] = CHAT_STAGING_PARENT_ID
    entry["revision"] = int(entry["revision"]) + 1
    entry["updatedAt"] = now_ms
    await library._write(path, entry, generation)
    return {
        **library.public(entry),
        "promoted": False,
        "unpromoted": True,
        "alreadyUnpromoted": False,
    }
