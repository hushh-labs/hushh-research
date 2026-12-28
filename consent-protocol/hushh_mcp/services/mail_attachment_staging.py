"""Files the owner attaches to a reply, held privately in the pod until the email goes out.

The owner picks a file in the Review draft dialog. The browser sends its bytes to the owner's own
pod, which keeps them here, in this process's memory, and nowhere else: never on disk, never in
Drive, never in the sealed log, never in a prompt. The proposal that the owner reviews names the
files by id, name, type, size and SHA-256 only. When the owner confirms, the bytes are taken from
here, checked against that digest and attached to the one MIME message.

An email the owner schedules for later is the one exception: ``mail_scheduled_files`` keeps its files
sealed in the owner's own storage until then.

Everything is bounded and expires:

* a file is at most `MAX_FILE_BYTES`, a message carries at most `MAX_MESSAGE_FILES` files and
  `MAX_MESSAGE_BYTES` in all (Gmail takes the message as one base64 JSON request, so the cap is
  conservative on purpose);
* the pod holds at most `MAX_STAGED_FILES` files and `MAX_STAGED_BYTES` for all owners together;
* a file is dropped when the email is sent, when the owner removes it, after `TTL_SECONDS`, and
  when the process restarts (nothing survives it).

The pod runs one worker (see `Dockerfile.pod`), so one process-wide store is one store. Nothing in
an error carries a file name or any bytes: refusals are authored codes only.
"""

from __future__ import annotations

import hashlib
import mimetypes
import re
import secrets
import threading
import time
from collections.abc import Callable, Iterable, Sequence
from dataclasses import dataclass

MAX_FILE_BYTES = 3 * 1024 * 1024
MAX_MESSAGE_BYTES = 3 * 1024 * 1024
MAX_MESSAGE_FILES = 10
MAX_STAGED_FILES = 40
MAX_STAGED_BYTES = 32 * 1024 * 1024
TTL_SECONDS = 6 * 3600
MAX_NAME_CHARS = 120

# Gmail refuses these as attachments, so the owner learns it before reviewing, not after sending.
BLOCKED_EXTENSIONS = frozenset(
    {
        "ade", "adp", "apk", "appx", "bat", "cab", "chm", "cmd", "com", "cpl", "dll", "dmg",
        "exe", "hta", "ins", "iso", "isp", "jar", "js", "jse", "lib", "lnk", "mde", "msc",
        "msi", "msix", "msp", "mst", "nsh", "pif", "ps1", "scr", "sct", "shb", "sys", "vb",
        "vbe", "vbs", "vxd", "wsc", "wsf", "wsh",
    }
)  # fmt: skip
_ID = re.compile(r"^att_[A-Za-z0-9_-]{24}$")
_MIME = re.compile(r"^[a-z0-9][a-z0-9!#$&^_.+-]{0,62}/[a-z0-9][a-z0-9!#$&^_.+-]{0,62}$")
_DIGEST = re.compile(r"^[a-f0-9]{64}$")
_UNSAFE = re.compile(r"[\x00-\x1f\x7f\\/:*?\"<>|]+")


class AttachmentRefused(Exception):
    """An authored refusal: a code and an HTTP status, never a name or a byte."""

    def __init__(self, code: str, status: int = 422) -> None:
        super().__init__(code)
        self.code = code
        self.status = status


@dataclass(frozen=True)
class StagedAttachment:
    """What the owner reviews: no bytes."""

    id: str
    name: str
    mime: str
    size: int
    sha256: str

    def public(self) -> dict[str, object]:
        return {
            "id": self.id,
            "name": self.name,
            "mime": self.mime,
            "size": self.size,
            "sha256": self.sha256,
        }


@dataclass(frozen=True)
class _Held:
    owner: str
    meta: StagedAttachment
    content: bytes
    expires: float


def clean_name(value: str) -> str:
    """A file name safe to put in a header: no path, no control characters, bounded."""
    name = _UNSAFE.sub(" ", str(value or "").replace(chr(0x202E), "")).strip(" .")
    name = " ".join(name.split())
    if len(name) > MAX_NAME_CHARS:
        stem, dot, ext = name.rpartition(".")
        keep = MAX_NAME_CHARS - len(ext) - 1 if dot and 0 < len(ext) <= 12 else MAX_NAME_CHARS
        name = (stem[:keep] + "." + ext) if dot and 0 < len(ext) <= 12 else name[:MAX_NAME_CHARS]
    return name


def _extensions(name: str) -> list[str]:
    return [part.lower() for part in name.split(".")[1:]]


def clean_mime(declared: str, name: str) -> str:
    kind = str(declared or "").split(";", 1)[0].strip().lower()
    if _MIME.fullmatch(kind) and not kind.startswith(("multipart/", "message/")):
        return kind
    guessed, _ = mimetypes.guess_type(name)
    return guessed or "application/octet-stream"


def admissible(name: str, content: bytes) -> str:
    """The clean name of a file One can send, or why it cannot."""
    clean = clean_name(name)
    if not clean:
        raise AttachmentRefused("GMAIL_ATTACHMENT_INVALID")
    if any(ext in BLOCKED_EXTENSIONS for ext in _extensions(clean)):
        raise AttachmentRefused("GMAIL_ATTACHMENT_TYPE_REFUSED")
    if not content:
        raise AttachmentRefused("GMAIL_ATTACHMENT_EMPTY")
    if len(content) > MAX_FILE_BYTES:
        raise AttachmentRefused("GMAIL_ATTACHMENT_TOO_LARGE", 413)
    return clean


class AttachmentStaging:
    def __init__(self, *, clock: Callable[[], float] = time.monotonic) -> None:
        self._clock = clock
        self._lock = threading.Lock()
        self._held: dict[str, _Held] = {}

    def _sweep(self) -> None:
        now = self._clock()
        for key in [key for key, item in self._held.items() if item.expires <= now]:
            del self._held[key]

    def stage(
        self, *, owner: str, name: str, declared_mime: str, content: bytes
    ) -> StagedAttachment:
        clean = admissible(name, content)
        meta = StagedAttachment(
            id="att_" + secrets.token_urlsafe(18),
            name=clean,
            mime=clean_mime(declared_mime, clean),
            size=len(content),
            sha256=hashlib.sha256(content).hexdigest(),
        )
        with self._lock:
            self._sweep()
            mine = [item for item in self._held.values() if item.owner == owner]
            if (
                len(self._held) >= MAX_STAGED_FILES
                or sum(len(item.content) for item in self._held.values()) + len(content)
                > MAX_STAGED_BYTES
                or len(mine) >= MAX_STAGED_FILES // 2
            ):
                raise AttachmentRefused("GMAIL_ATTACHMENT_STORE_FULL", 503)
            self._held[meta.id] = _Held(owner, meta, content, self._clock() + TTL_SECONDS)
        return meta

    def check(self, *, owner: str, refs: Sequence[dict[str, object]]) -> list[StagedAttachment]:
        """The reviewed list, each one still held, still this owner's, still the same bytes."""
        return [held.meta for held in self._resolve(owner, refs)]

    def take(
        self, *, owner: str, refs: Sequence[dict[str, object]]
    ) -> list[tuple[str, str, bytes]]:
        """(name, mime, bytes) for exactly the reviewed files, or a refusal. Keeps them held."""
        return [
            (held.meta.name, held.meta.mime, held.content) for held in self._resolve(owner, refs)
        ]

    def _resolve(self, owner: str, refs: Sequence[dict[str, object]]) -> list[_Held]:
        if not isinstance(refs, Sequence) or isinstance(refs, str | bytes):
            raise AttachmentRefused("GMAIL_ATTACHMENT_INVALID")
        if len(refs) > MAX_MESSAGE_FILES:
            raise AttachmentRefused("GMAIL_ATTACHMENT_TOO_MANY")
        found: list[_Held] = []
        seen: set[str] = set()
        with self._lock:
            self._sweep()
            for ref in refs:
                key = ref.get("id") if isinstance(ref, dict) else None
                if not isinstance(key, str) or not _ID.fullmatch(key) or key in seen:
                    raise AttachmentRefused("GMAIL_ATTACHMENT_INVALID")
                seen.add(key)
                item = self._held.get(key)
                if item is None or item.owner != owner:
                    raise AttachmentRefused("GMAIL_ATTACHMENT_EXPIRED", 409)
                digest = ref.get("sha256")
                if (
                    not isinstance(digest, str)
                    or not _DIGEST.fullmatch(digest)
                    or digest != item.meta.sha256
                    or hashlib.sha256(item.content).hexdigest() != digest
                    or ref.get("size") != item.meta.size
                ):
                    raise AttachmentRefused("GMAIL_ATTACHMENT_CHANGED", 409)
                found.append(item)
        if sum(item.meta.size for item in found) > MAX_MESSAGE_BYTES:
            raise AttachmentRefused("GMAIL_ATTACHMENT_TOO_LARGE", 413)
        return found

    def discard(self, *, owner: str, ids: Iterable[str]) -> int:
        removed = 0
        with self._lock:
            for key in ids:
                item = self._held.get(key) if isinstance(key, str) else None
                if item is not None and item.owner == owner:
                    del self._held[key]
                    removed += 1
            self._sweep()
        return removed

    def held_count(self) -> int:
        with self._lock:
            self._sweep()
            return len(self._held)


_STAGING = AttachmentStaging()


def attachment_staging() -> AttachmentStaging:
    return _STAGING


__all__ = [
    "AttachmentRefused",
    "AttachmentStaging",
    "MAX_FILE_BYTES",
    "MAX_MESSAGE_BYTES",
    "MAX_MESSAGE_FILES",
    "StagedAttachment",
    "admissible",
    "attachment_staging",
    "clean_mime",
    "clean_name",
]
