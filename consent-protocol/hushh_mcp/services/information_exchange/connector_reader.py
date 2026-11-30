# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Unified on-demand read-only connector reader across Shared, Sandbox, BYOC, and Puppy.

Uses ``pod_drive.transport_for`` (5-tool MCP interface over REST) so Private Pod / BYOC /
Puppy owners read strictly via their pod-sealed OAuth login while legacy Shared owners use
the hub transport. Holds zero DB connections during Google I/O and bounds read concurrency.
"""

from __future__ import annotations

import asyncio
import hashlib
import logging
import random
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Any

from hushh_mcp.services.external_connector_google_oauth import DriveOAuthError
from hushh_mcp.services.pod_drive import transport_for

from .contracts import (
    MAX_EXCERPT_BYTES,
    MAX_PDF_BYTES,
    MAX_READ_CONCURRENCY,
    CandidateDocument,
    ExchangeError,
)

logger = logging.getLogger(__name__)

_RETRYABLE_STATUS_CODES = frozenset({403, 429, 500, 502, 503, 504})
_RETRYABLE_CODES = frozenset({"rate_limited", "quota_exceeded", "transient_provider_error"})
_DEFAULT_MAX_ATTEMPTS = 4
_DEFAULT_BASE_DELAY_SECONDS = 0.35
_DEFAULT_MAX_DELAY_SECONDS = 4.0


@dataclass(frozen=True)
class ReaderPage:
    """One bounded page of candidate files with resumable pagination checkpoint."""

    candidates: list[CandidateDocument]
    next_page_token: str | None
    scanned_count: int
    capped_count: int


def _default_hub_transport() -> Any:
    from hushh_mcp.services.google_drive_rest_transport import get_google_drive_rest_transport

    return get_google_drive_rest_transport()


def _is_rate_limit_error(exc: Exception) -> bool:
    status = getattr(exc, "status_code", None) or getattr(exc, "status", None)
    code = str(getattr(exc, "code", "") or "").lower()
    if status in _RETRYABLE_STATUS_CODES and (status != 403 or "rate" in code or "quota" in code):
        return True
    return code in _RETRYABLE_CODES


async def _call_with_backoff(
    operation: Callable[[], Awaitable[Any]],
    *,
    max_attempts: int = _DEFAULT_MAX_ATTEMPTS,
    base_delay: float = _DEFAULT_BASE_DELAY_SECONDS,
    sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
    jitter: Callable[[float, float], float] = random.uniform,
) -> Any:
    attempt = 0
    while True:
        attempt += 1
        try:
            return await operation()
        except Exception as exc:  # noqa: BLE001 - narrow retry decision below
            if attempt >= max_attempts or not _is_rate_limit_error(exc):
                raise
            cap = min(_DEFAULT_MAX_DELAY_SECONDS, base_delay * (2 ** (attempt - 1)))
            delay = jitter(cap * 0.5, cap)
            logger.info(
                "information_exchange.reader_backoff attempt=%s delay_s=%.2f err=%s",
                attempt,
                delay,
                type(exc).__name__,
            )
            await sleep(delay)


def _normalize_excerpt(raw: str | bytes | None) -> tuple[str | None, bool]:
    if raw is None:
        return None, False
    if isinstance(raw, bytes):
        data = raw[:MAX_EXCERPT_BYTES]
        return data.decode("utf-8", errors="replace"), len(raw) > MAX_EXCERPT_BYTES
    encoded = raw.encode("utf-8", errors="replace")
    if len(encoded) <= MAX_EXCERPT_BYTES:
        return raw, False
    return encoded[:MAX_EXCERPT_BYTES].decode("utf-8", errors="ignore"), True


def _extract_file_entries(payload: dict[str, Any]) -> tuple[list[dict[str, Any]], str | None]:
    files = payload.get("files") or payload.get("items") or []
    if not isinstance(files, list):
        files = []
    next_token = payload.get("nextPageToken") or payload.get("next_page_token")
    token_str = str(next_token) if isinstance(next_token, str) and next_token.strip() else None
    return [entry for entry in files if isinstance(entry, dict)], token_str


def _safe_int(value: Any) -> int:
    try:
        parsed = int(value)
    except (TypeError, ValueError):
        return 0
    return max(0, parsed)


class ConnectorReader:
    """Stateless, bounded read-only connector reader (zero DB connections held during I/O)."""

    def __init__(
        self,
        *,
        transport_resolver: Callable[[str], Any] | None = None,
        max_concurrency: int = MAX_READ_CONCURRENCY,
        sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
        jitter: Callable[[float, float], float] = random.uniform,
    ) -> None:
        self._transport_resolver = transport_resolver
        self._max_concurrency = max(1, min(max_concurrency, MAX_READ_CONCURRENCY))
        self._sleep = sleep
        self._jitter = jitter

    def _resolve_transport(self, owner_user_id: str) -> Any:
        if self._transport_resolver is not None:
            return self._transport_resolver(owner_user_id)
        return transport_for(owner_user_id, _default_hub_transport)

    async def _invoke_tool(
        self,
        transport: Any,
        owner_user_id: str,
        tool_name: str,
        arguments: dict[str, Any],
    ) -> dict[str, Any]:
        async def _call() -> Any:
            if hasattr(transport, "call_tool"):
                return await transport.call_tool(
                    user_id=owner_user_id,
                    tool_name=tool_name,
                    arguments=arguments,
                )
            method = getattr(transport, tool_name, None)
            if method is None:
                raise ExchangeError("connector_tool_unavailable", status=503)
            return await method(owner_user_id, arguments)

        try:
            result = await _call_with_backoff(_call, sleep=self._sleep, jitter=self._jitter)
        except DriveOAuthError as exc:
            status = int(getattr(exc, "status_code", 401) or 401)
            code = str(getattr(exc, "code", "reconnect_required") or "reconnect_required")
            raise ExchangeError(code, status=status) from None
        except ExchangeError:
            raise
        except Exception as exc:  # noqa: BLE001
            raise ExchangeError(
                "connector_read_failed", status=502, detail=type(exc).__name__
            ) from None

        if getattr(result, "is_error", False):
            raise ExchangeError("connector_tool_error", status=502)
        payload = getattr(result, "payload", result)
        return payload if isinstance(payload, dict) else {}

    async def _read_single_candidate(
        self,
        sem: asyncio.Semaphore,
        transport: Any,
        owner_user_id: str,
        entry: dict[str, Any],
    ) -> CandidateDocument | None:
        file_id = str(entry.get("id") or entry.get("fileId") or "").strip()
        name = str(entry.get("name") or entry.get("title") or "").strip()
        mime_type = str(entry.get("mimeType") or "application/octet-stream").strip()
        if not file_id or not name:
            return None

        async with sem:
            meta = await self._invoke_tool(
                transport, owner_user_id, "get_file_metadata", {"fileId": file_id}
            )
            size_bytes = _safe_int(meta.get("size") or entry.get("size"))
            if size_bytes > MAX_PDF_BYTES:
                return None

            content_payload = await self._invoke_tool(
                transport,
                owner_user_id,
                "read_file_content",
                {"fileId": file_id, "maxBytes": MAX_EXCERPT_BYTES},
            )

        raw_text = (
            content_payload.get("text")
            or content_payload.get("content")
            or content_payload.get("excerpt")
        )
        excerpt, truncated = _normalize_excerpt(raw_text)
        raw_bytes = content_payload.get("rawBytes")
        sha256: str | None = None
        if isinstance(raw_bytes, bytes):
            if len(raw_bytes) > MAX_PDF_BYTES:
                return None
            sha256 = hashlib.sha256(raw_bytes).hexdigest()
            size_bytes = len(raw_bytes)
        elif (
            isinstance(content_payload.get("sha256"), str) and len(content_payload["sha256"]) == 64
        ):
            sha256 = content_payload["sha256"].lower()
        elif excerpt:
            sha256 = hashlib.sha256(excerpt.encode("utf-8")).hexdigest()

        return CandidateDocument(
            file_id=file_id[:256],
            name=name[:255],
            mime_type=mime_type[:160],
            size_bytes=min(size_bytes, MAX_PDF_BYTES),
            modified_time=(
                str(meta.get("modifiedTime") or entry.get("modifiedTime") or "")[:64] or None
            ),
            source_revision=(
                str(meta.get("headRevisionId") or meta.get("version") or "")[:200] or None
            ),
            source_sha256=sha256,
            excerpt_text=excerpt,
            truncated=bool(truncated or content_payload.get("truncated")),
        )

    async def search_and_inspect(
        self,
        *,
        owner_user_id: str,
        query: str,
        page_token: str | None = None,
        max_candidates: int = 10,
    ) -> ReaderPage:
        """Search connected Drive on demand and read bounded candidate excerpts concurrently."""
        transport = self._resolve_transport(owner_user_id)
        bounded_limit = max(1, min(max_candidates, 25))
        search_args: dict[str, Any] = {"query": query.strip(), "pageSize": bounded_limit}
        if page_token:
            search_args["pageToken"] = page_token

        tool = "search_files" if query.strip() else "list_recent_files"
        if tool == "list_recent_files":
            search_args.pop("query", None)

        payload = await self._invoke_tool(transport, owner_user_id, tool, search_args)
        entries, next_token = _extract_file_entries(payload)
        capped = entries[:bounded_limit]
        sem = asyncio.Semaphore(self._max_concurrency)

        results = await asyncio.gather(
            *(
                self._read_single_candidate(sem, transport, owner_user_id, entry)
                for entry in capped
            ),
            return_exceptions=False,
        )
        candidates = [doc for doc in results if doc is not None]
        return ReaderPage(
            candidates=candidates,
            next_page_token=next_token,
            scanned_count=len(entries),
            capped_count=len(capped) - len(candidates),
        )
