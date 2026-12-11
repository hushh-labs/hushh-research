"""Bounded multi-file HTTP download capture (up to 10 files, 50 MB each), with
chunked encrypted pod chat_staging and owner-controlled promotion into Files.

No website refetch, plaintext file, model payload or second storage authority.
Browser terminal cleanup discards any unstaged attachment not saved by the owner.
"""

from __future__ import annotations

import asyncio
import hashlib
import hmac
from email.message import Message
from pathlib import PurePosixPath
from urllib.parse import unquote, urlsplit
from uuid import uuid4

from pydantic import Field

from .contracts import BrowserRefused, BrowserResponse, StrictContract

MAX_BROWSER_DOWNLOADS = 10
MAX_BROWSER_DOWNLOAD_BYTES = 50 * 1024 * 1024

_INLINE_DOCUMENT_MIMES: dict[str, tuple[bytes, str]] = {
    "application/pdf": (b"%PDF-", "document.pdf"),
    "application/zip": (b"PK\x03\x04", "archive.zip"),
    "application/x-zip-compressed": (b"PK\x03\x04", "archive.zip"),
    "application/vnd.ms-excel": (b"\xd0\xcf\x11\xe0", "spreadsheet.xls"),
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": (
        b"PK\x03\x04",
        "spreadsheet.xlsx",
    ),
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": (
        b"PK\x03\x04",
        "document.docx",
    ),
    "application/vnd.openxmlformats-officedocument.presentationml.presentation": (
        b"PK\x03\x04",
        "presentation.pptx",
    ),
}


def is_download_response_headers(headers: tuple[tuple[str, str], ...]) -> bool:
    """Return True when HTTP response headers indicate an attachment or inline document."""
    disposition_values = [v for n, v in headers if n.lower() == "content-disposition"]
    if len(disposition_values) == 1:
        header = Message()
        header["Content-Disposition"] = disposition_values[0]
        if header.get_content_disposition() == "attachment":
            return True
    content_types = [
        v.split(";", 1)[0].strip().lower() for n, v in headers if n.lower() == "content-type"
    ]
    return any(ct in _INLINE_DOCUMENT_MIMES for ct in content_types)


class BrowserDownloadOffer(StrictContract):
    download_id: str = Field(pattern=r"^[a-f0-9]{32}$")
    name: str = Field(min_length=1, max_length=255, repr=False)
    size: int = Field(ge=0, le=MAX_BROWSER_DOWNLOAD_BYTES)
    sha256: str = Field(pattern=r"^[a-f0-9]{64}$")
    mime_type: str = Field(default="application/octet-stream", min_length=1, max_length=128)
    staged_file_id: str | None = Field(default=None, pattern=r"^[a-f0-9]{32}$")


class BrowserDownloads:
    def __init__(self) -> None:
        self._offers: dict[str, BrowserDownloadOffer] = {}
        self._data: dict[str, bytes] = {}
        self._receipts: dict[str, dict] = {}
        self._terms: dict[str, tuple[str, str]] = {}
        self._lock = asyncio.Lock()

    @property
    def offers(self) -> tuple[BrowserDownloadOffer, ...]:
        return tuple(
            offer
            for download_id, offer in self._offers.items()
            if download_id not in self._receipts
        )

    def capture(
        self, response: BrowserResponse, *, source_url: str | None = None
    ) -> BrowserResponse:
        if not 200 <= response.status < 300:
            return response
        disposition_values = [v for n, v in response.headers if n.lower() == "content-disposition"]
        content_types = [v for n, v in response.headers if n.lower() == "content-type"]
        if len(disposition_values) > 1:
            raise BrowserRefused("BROWSER_DOWNLOAD_INVALID")

        header = Message()
        is_attachment = False
        if disposition_values:
            header["Content-Disposition"] = disposition_values[0]
            is_attachment = header.get_content_disposition() == "attachment"

        normalized_cts = [ct.split(";", 1)[0].strip().lower() for ct in content_types]
        inline_doc_default: str | None = None
        inline_doc_ext: str | None = None
        for ct in normalized_cts:
            spec = _INLINE_DOCUMENT_MIMES.get(ct)
            if spec is not None and response.body.startswith(spec[0]):
                inline_doc_default = spec[1]
                dot = spec[1].rfind(".")
                inline_doc_ext = spec[1][dot:] if dot > 0 else None
                break

        if not is_attachment and inline_doc_default is None:
            return response
        if len(response.body) > MAX_BROWSER_DOWNLOAD_BYTES:
            raise BrowserRefused("BROWSER_RESPONSE_TOO_LARGE")
        active_unsaved = len(self.offers)
        if active_unsaved >= MAX_BROWSER_DOWNLOADS or len(self._offers) >= MAX_BROWSER_DOWNLOADS:
            raise BrowserRefused("BROWSER_DOWNLOAD_LIMIT")

        from hushh_mcp.services.pod_files.chat_staging import normalize_mime_type
        from hushh_mcp.services.pod_files.contracts import display_name

        default_name = inline_doc_default or "download"
        url_candidate: str | None = None
        if source_url:
            raw_leaf = unquote(PurePosixPath(urlsplit(source_url).path).name).strip()
            if raw_leaf and raw_leaf not in {".", ".."}:
                if inline_doc_ext is None or raw_leaf.lower().endswith(inline_doc_ext):
                    url_candidate = raw_leaf
        raw_name = (
            (header.get_filename() if disposition_values else None) or url_candidate or default_name
        )
        name = raw_name
        try:
            display_name(name)
        except Exception:
            if url_candidate and name != url_candidate:
                try:
                    display_name(url_candidate)
                    name = url_candidate
                except Exception:
                    name = default_name
            else:
                name = default_name

        primary_ct = normalized_cts[0] if normalized_cts else None
        resolved_mime = normalize_mime_type(primary_ct, name)
        download_id = uuid4().hex
        offer = BrowserDownloadOffer(
            download_id=download_id,
            name=name,
            size=len(response.body),
            sha256=hashlib.sha256(response.body).hexdigest(),
            mime_type=resolved_mime[:128],
        )
        self._offers[download_id] = offer
        self._data[download_id] = response.body
        # The worker receives only a capture acknowledgement. Chromium never
        # writes a download artifact or receives the attachment's bytes.
        return BrowserResponse(
            status=204,
            headers=tuple((n, v) for n, v in response.headers if n.lower() == "set-cookie"),
            body=b"",
            download_id=download_id,
        )

    async def stage_pending(
        self,
        *,
        library=None,
        thread_id: str = "",
        check=None,
    ) -> tuple[BrowserDownloadOffer, ...]:
        """Stream captured downloads into chunked encrypted pod chat_staging (50 MB / file)
        and evict raw bytes from volatile pod RAM while keeping offers promotable in O(1)."""
        from hushh_mcp.services.pod_files.chat_staging import (
            classify_attachment_lane,
            write_generated_deliverable,
        )
        from hushh_mcp.services.pod_files.contracts import FilesRefused
        from hushh_mcp.services.pod_files.runtime import files_access, operation

        async with self._lock:
            pending_ids = [
                did
                for did, offer in self._offers.items()
                if did not in self._receipts
                and offer.staged_file_id is None
                and did in self._data
                and offer.size > 0
            ]
            if not pending_ids:
                return self.offers

            async def _stage_with_library(lib) -> None:
                for did in pending_ids:
                    offer = self._offers.get(did)
                    raw = self._data.get(did)
                    if offer is None or raw is None or offer.staged_file_id is not None:
                        continue
                    try:
                        classify_attachment_lane(offer.mime_type, offer.name)
                    except FilesRefused:
                        # Arbitrary binary blobs stay memory-only until owner Save.
                        continue
                    staged = await write_generated_deliverable(
                        lib,
                        name=offer.name,
                        mime_type=offer.mime_type,
                        data=raw,
                        thread_id=thread_id,
                        request_id=f"browser-stage-{did}",
                    )
                    staged_id = str(staged.get("id") or "")
                    if len(staged_id) == 32:
                        self._offers[did] = offer.model_copy(update={"staged_file_id": staged_id})
                        self._data.pop(did, None)

            if library is not None:
                await _stage_with_library(library)
            elif check is not None:
                try:
                    with files_access(check, manage=check):
                        async with operation() as lib:
                            async with operation(mutation=True):
                                await _stage_with_library(lib)
                except Exception:
                    # Fallback cleanly to in-memory bytes if Files runtime is not bound.
                    pass
            return self.offers

    @staticmethod
    async def _read_verified_sha256(library, file_id: str, total_size: int) -> str:
        from hushh_mcp.services.pod_files.contracts import CHUNK_BYTES

        hasher = hashlib.sha256()
        if total_size <= 0:
            return hasher.hexdigest()
        chunk_count = (total_size + CHUNK_BYTES - 1) // CHUNK_BYTES
        read_total = 0
        for idx in range(chunk_count):
            part = await library.read_chunk(file_id, idx)
            read_total += len(part)
            hasher.update(part)
        if read_total != total_size:
            raise BrowserRefused("BROWSER_DOWNLOAD_INTEGRITY_FAILED")
        return hasher.hexdigest()

    async def save(
        self, download_id: str, *, name: str, parent: str, check, record_created=None
    ) -> dict:
        from hushh_mcp.services.pod_files.chat_staging import promote_staged_attachment
        from hushh_mcp.services.pod_files.completion import complete_upload
        from hushh_mcp.services.pod_files.contracts import CHUNK_BYTES
        from hushh_mcp.services.pod_files.runtime import files_access, operation

        async with self._lock:
            await check()
            offer = self._offers.get(download_id)
            if offer is None:
                raise BrowserRefused("BROWSER_DOWNLOAD_UNAVAILABLE")
            prior_terms = self._terms.get(download_id)
            if prior_terms is not None and prior_terms != (name, parent):
                raise BrowserRefused("BROWSER_DOWNLOAD_DESTINATION_CHANGED")
            self._terms[download_id] = (name, parent)
            existing_receipt = self._receipts.get(download_id)
            if existing_receipt is not None:
                return dict(existing_receipt)

            data = self._data.get(download_id)
            with files_access(check, manage=check):
                async with operation() as library:
                    if offer.staged_file_id is not None and name == offer.name:
                        # O(1) encrypted promotion from chat_staging into permanent One Files.
                        async with operation(mutation=True):
                            promoted = await promote_staged_attachment(
                                library,
                                offer.staged_file_id,
                                target_parent=parent,
                            )
                            file_id = str(promoted["id"])
                            if record_created is not None:
                                record_created(
                                    {
                                        "file_id": file_id,
                                        "bytes": offer.size,
                                        "sha256": offer.sha256,
                                        "verified": False,
                                    }
                                )

                        async def verify_promoted() -> None:
                            actual_sha = await self._read_verified_sha256(
                                library, file_id, offer.size
                            )
                            if not hmac.compare_digest(actual_sha, offer.sha256):
                                raise BrowserRefused("BROWSER_DOWNLOAD_INTEGRITY_FAILED")

                        completed = await complete_upload(
                            library,
                            file_id,
                            mutation=operation(mutation=True),
                            verify=verify_promoted,
                        )
                        await check()
                        receipt = {
                            "file_id": file_id,
                            "sha256": offer.sha256,
                            "bytes": offer.size,
                            "verified": True,
                        }
                        if "organization" in completed:
                            receipt["organization"] = completed["organization"]
                        self._receipts[download_id] = receipt
                        self._data.pop(download_id, None)
                        return dict(receipt)

                    if data is None and offer.staged_file_id is not None:
                        from hushh_mcp.services.pod_files.chat_staging import read_attachment_bytes

                        _, data = await read_attachment_bytes(library, offer.staged_file_id)

                    async with operation(mutation=True):
                        entry = await library.create(
                            name=name,
                            parent=parent,
                            size=offer.size,
                            request_id="browser-download-" + download_id,
                        )
                        if record_created is not None:
                            record_created(
                                {
                                    "file_id": entry["id"],
                                    "bytes": offer.size,
                                    "sha256": offer.sha256,
                                    "verified": False,
                                }
                            )
                        if entry["state"] != "ready":
                            if data is None:
                                raise BrowserRefused("BROWSER_DOWNLOAD_UNAVAILABLE")
                            if data:
                                offset = 0
                                chunk_idx = 0
                                while offset < len(data):
                                    chunk = data[offset : offset + CHUNK_BYTES]
                                    await library.put_chunk(entry["id"], chunk_idx, chunk)
                                    offset += len(chunk)
                                    chunk_idx += 1

                    async def verify() -> None:
                        actual_sha = await self._read_verified_sha256(
                            library, entry["id"], offer.size
                        )
                        if not hmac.compare_digest(actual_sha, offer.sha256):
                            raise BrowserRefused("BROWSER_DOWNLOAD_INTEGRITY_FAILED")

                    completed = await complete_upload(
                        library, entry["id"], mutation=operation(mutation=True), verify=verify
                    )
                    await check()
                    receipt = {
                        "file_id": entry["id"],
                        "sha256": offer.sha256,
                        "bytes": offer.size,
                        "verified": True,
                    }
                    if "organization" in completed:
                        receipt["organization"] = completed["organization"]
                    self._receipts[download_id] = receipt
                    self._data.pop(download_id, None)
                    return dict(receipt)

    def clear(self) -> None:
        self._data.clear()
        self._receipts.clear()
        self._offers.clear()
        self._terms.clear()
