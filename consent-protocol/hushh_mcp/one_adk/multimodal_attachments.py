# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Two-lane Sovereign Pod multimodal attachment contract and ADK 2.15 plugin.

Raw attachment bytes never travel inside chat turn JSON and never persist inside
ADK conversation history. Each turn carries only compact owner-verified file
handles from 90-day encrypted staging (or existing One Files), OR zero-upload
first-party reference pointers (``hussh://core/<docId>`` and
``hussh://wiki/<pageId>``) resolved directly in-process in ``0ms``. At model
call time, ``PodMultimodalAttachmentPlugin`` materializes:

1. **Perception Lane** (images, audio, PDFs up to 50 MB): saves a versioned ADK
   artifact and attaches native ``google.genai.types.Part.from_bytes(...)`` to
   the outbound model request for Gemini / Luna / Claude multimodal perception.
2. **Workspace Analysis Lane** (CSV, XLSX, JSON, Markdown, Core Files, Personal
   Wiki pages, code, archives): stages a contained sandbox file under
   ``<workspace_root>/attachments/...`` and attaches a compact manifest +
   bounded structural preview so Agent One inspects exact rows and sections
   deterministically without token bloat.
"""

from __future__ import annotations

import hashlib
import logging
import os
import re
import tempfile
from collections.abc import Awaitable, Callable
from pathlib import Path
from typing import Any, Literal

from google.adk.plugins.base_plugin import BasePlugin
from google.genai import types as genai_types
from pydantic import BaseModel, ConfigDict, Field, model_validator

from hushh_mcp.one_adk.request_secrets import resolve_request_secret, store_request_secret
from hushh_mcp.services.pod_files.chat_staging import (
    MAX_CHAT_ATTACHMENT_BYTES,
    MAX_CHAT_ATTACHMENTS_PER_TURN,
    MAX_CHAT_TURN_TOTAL_BYTES,
    AttachmentLane,
    AttachmentSource,
    classify_attachment_lane,
    normalize_mime_type,
    read_attachment_bytes,
)
from hushh_mcp.services.wiki_memory.contracts import WikiRefused, validate_page_id

logger = logging.getLogger(__name__)

STATE_CHAT_ATTACHMENTS = "temp:hussh:chat_attachments"
_WORKSPACE_PREVIEW_MAX_CHARS = 12000
_SAFE_FILENAME_RE = re.compile(r"[^A-Za-z0-9._-]+")
_STAGED_FILE_ID_RE = re.compile(r"^[a-f0-9]{32}$")

HUSSH_REFERENCE_SCHEME = "hussh://"
HUSSH_CORE_URI_PREFIX = "hussh://core/"
HUSSH_WIKI_URI_PREFIX = "hussh://wiki/"
CANONICAL_CORE_FILE_IDS: frozenset[str] = frozenset(
    {"memory.md", "identity.md", "soul.md", "style.md"}
)

AttachmentBytesLoader = Callable[[str], Awaitable[tuple[dict[str, Any], bytes]]]


def is_hussh_reference_uri(value: Any) -> bool:
    """True when ``value`` uses the ``hussh://`` reference pointer scheme."""
    return isinstance(value, str) and value.startswith(HUSSH_REFERENCE_SCHEME)


def parse_hussh_reference_uri(uri: Any) -> tuple[Literal["core", "wiki"], str]:
    """Parse and validate ``hussh://core/<docId>`` or ``hussh://wiki/<pageId>``.

    Fails closed with ``ValueError`` on path traversal, query/fragment components,
    control characters, unknown authorities, non-canonical Core File IDs, or
    invalid Personal Wiki page IDs.
    """
    if not isinstance(uri, str) or not uri.startswith(HUSSH_REFERENCE_SCHEME):
        raise ValueError("Reference URI must start with hussh://")
    if (
        len(uri) > 255
        or "\x00" in uri
        or "\\" in uri
        or ".." in uri
        or "?" in uri
        or "#" in uri
        or any(ch.isspace() for ch in uri)
    ):
        raise ValueError("Invalid hussh:// reference URI.")
    remainder = uri[len(HUSSH_REFERENCE_SCHEME) :]
    if "//" in remainder:
        raise ValueError("Invalid hussh:// reference URI path.")
    if uri.startswith(HUSSH_CORE_URI_PREFIX):
        doc_id = uri[len(HUSSH_CORE_URI_PREFIX) :]
        if doc_id not in CANONICAL_CORE_FILE_IDS:
            raise ValueError(
                "hussh://core/ reference must name one of: memory.md, identity.md, soul.md, style.md."
            )
        return "core", doc_id
    if uri.startswith(HUSSH_WIKI_URI_PREFIX):
        raw_page_id = uri[len(HUSSH_WIKI_URI_PREFIX) :]
        try:
            validated_page_id = validate_page_id(raw_page_id)
        except WikiRefused as exc:
            raise ValueError("Invalid hussh://wiki/ pageId.") from exc
        return "wiki", validated_page_id
    raise ValueError("Unsupported hussh:// reference authority; expected core or wiki.")


# One typed or pasted chat message. Pasted documents (a few pages of notes) fit;
# the app checks this limit from capabilities before it sends.
CHAT_MESSAGE_MAX_CHARS = 64_000


class NativeChatAttachmentRef(BaseModel):
    """Compact owner-verified reference to a staged blob or native ``hussh://`` document."""

    model_config = ConfigDict(extra="forbid", populate_by_name=True)

    file_id: str | None = Field(default=None, alias="fileId", min_length=1, max_length=255)
    reference_uri: str | None = Field(
        default=None, alias="referenceUri", min_length=1, max_length=255
    )
    name: str | None = Field(default=None, max_length=255)
    mime_type: str | None = Field(default=None, alias="mimeType", max_length=160)
    byte_size: int | None = Field(
        default=None, alias="byteSize", ge=0, le=MAX_CHAT_ATTACHMENT_BYTES
    )
    lane: AttachmentLane | None = None
    source: AttachmentSource = "device"
    expires_at: int | None = Field(default=None, alias="expiresAt")
    promoted: bool = False
    inline_snapshot: str | None = Field(
        default=None, alias="inlineSnapshot", max_length=64_000, repr=False
    )

    @model_validator(mode="after")
    def validate_lane_and_mime(self) -> NativeChatAttachmentRef:
        if self.reference_uri is not None:
            ref_kind, ref_target = parse_hussh_reference_uri(self.reference_uri)
            if self.file_id is None:
                self.file_id = self.reference_uri
            elif self.file_id != self.reference_uri:
                raise ValueError(
                    "Attachment fileId and referenceUri must match when both are provided."
                )
        else:
            if not self.file_id:
                raise ValueError("Attachment fileId or referenceUri is required.")
            if is_hussh_reference_uri(self.file_id):
                ref_kind, ref_target = parse_hussh_reference_uri(self.file_id)
                self.reference_uri = self.file_id
            else:
                ref_kind, ref_target = None, ""
                if not _STAGED_FILE_ID_RE.fullmatch(self.file_id):
                    raise ValueError("Invalid staged attachment fileId.")
                if self.inline_snapshot is not None:
                    raise ValueError("inlineSnapshot is permitted only on hussh:// references.")
                if not self.name or not self.name.strip():
                    raise ValueError("Attachment name is required.")
                if not self.mime_type or not self.mime_type.strip():
                    raise ValueError("Attachment mimeType is required.")
                if self.byte_size is None or self.byte_size <= 0:
                    raise ValueError("Staged attachment byteSize must be greater than 0.")

        if ref_kind is not None:
            if self.inline_snapshot is not None and "\x00" in self.inline_snapshot:
                raise ValueError("Reference inlineSnapshot cannot contain NUL bytes.")
            if not self.name or not self.name.strip():
                self.name = ref_target if ref_kind == "core" else f"{ref_target}.md"
            if not self.mime_type or not self.mime_type.strip():
                self.mime_type = "text/markdown"
            if self.byte_size is None:
                self.byte_size = (
                    len(self.inline_snapshot.encode("utf-8")) if self.inline_snapshot else 0
                )

        if self.name is None or self.mime_type is None:
            raise ValueError("Attachment name and mimeType are required.")
        normalized = normalize_mime_type(self.mime_type, self.name)
        computed_lane = classify_attachment_lane(normalized, self.name)
        self.mime_type = normalized
        if self.lane is None:
            self.lane = computed_lane
        elif self.lane != computed_lane:
            raise ValueError("Attachment lane does not match file MIME type.")
        return self

    def to_descriptor(self) -> dict[str, Any]:
        descriptor: dict[str, Any] = {
            "fileId": self.file_id,
            "name": self.name,
            "mimeType": self.mime_type,
            "byteSize": self.byte_size if self.byte_size is not None else 0,
            "lane": self.lane,
            "source": self.source,
            **({"expiresAt": self.expires_at} if self.expires_at is not None else {}),
            "promoted": self.promoted,
        }
        if self.reference_uri is not None:
            descriptor["referenceUri"] = self.reference_uri
        if self.inline_snapshot:
            descriptor["snapshotRef"] = store_request_secret(
                self.inline_snapshot,
                ttl_seconds=240,
                preserve_whitespace=True,
            )
        return descriptor


def validate_turn_attachments(raw: Any) -> list[dict[str, Any]]:
    """Fail-closed validation of up to 10 attachments totaling <= 100 MB per turn."""
    if not raw:
        return []
    if not isinstance(raw, list):
        raise ValueError("Attachments must be a list.")
    if len(raw) > MAX_CHAT_ATTACHMENTS_PER_TURN:
        raise ValueError(
            f"A single turn accepts at most {MAX_CHAT_ATTACHMENTS_PER_TURN} attachments."
        )
    refs: list[NativeChatAttachmentRef] = []
    seen_ids: set[str] = set()
    total_bytes = 0
    for item in raw:
        ref = (
            item
            if isinstance(item, NativeChatAttachmentRef)
            else NativeChatAttachmentRef.model_validate(item)
        )
        if not ref.file_id:
            raise ValueError("Attachment fileId is required.")
        if ref.file_id in seen_ids:
            continue
        seen_ids.add(ref.file_id)
        total_bytes += int(ref.byte_size or 0)
        if total_bytes > MAX_CHAT_TURN_TOTAL_BYTES:
            raise ValueError("Combined turn attachments exceed the 100 MB limit.")
        refs.append(ref)
    return [ref.to_descriptor() for ref in refs]


def attachment_turn_summary_line(descriptors: list[dict[str, Any]]) -> str:
    """Short zero-bloat descriptor line for attachment-only turns."""
    if not descriptors:
        return ""
    names = ", ".join(str(item.get("name") or "file") for item in descriptors[:5])
    extra = f" (+{len(descriptors) - 5} more)" if len(descriptors) > 5 else ""
    return f"Attached {len(descriptors)} file(s): {names}{extra}."


def _safe_workspace_filename(file_id: str, name: str) -> str:
    cleaned = _SAFE_FILENAME_RE.sub("_", name).strip("._") or "attachment"
    id_prefix = (
        file_id[:8]
        if _STAGED_FILE_ID_RE.fullmatch(file_id)
        else hashlib.sha256(file_id.encode("utf-8")).hexdigest()[:8]
    )
    return f"{id_prefix}_{cleaned[:120]}"


def _workspace_attachments_root() -> Path:
    configured = (os.getenv("HUSHH_POD_WORKSPACE_ATTACHMENTS_DIR") or "").strip()
    if configured:
        return Path(configured)
    sandbox_ws = (os.getenv("HUSSH_SANDBOX_WORKSPACE_DIR") or "").strip()
    if sandbox_ws:
        return Path(sandbox_ws) / ".attachments"
    default_ws = Path("/workspace")
    if default_ws.is_dir() and os.access(default_ws, os.W_OK):
        return default_ws / ".attachments"
    return Path(tempfile.gettempdir()) / "hussh-pod-attachments"


def _full_read_hint(file_id: str) -> str:
    if is_hussh_reference_uri(file_id):
        try:
            ref_kind, ref_target = parse_hussh_reference_uri(file_id)
            if ref_kind == "core":
                return f'call read_core_file(name="{ref_target}") to read the full Core File'
            return (
                f'call read_wiki_page(page_id="{ref_target}") to read the full Personal Wiki page'
            )
        except ValueError:
            pass
    return f'call read_file(file_id="{file_id}") to read the full attached file'


def mount_workspace_attachment(
    *,
    owner_id: str,
    thread_id: str,
    file_id: str,
    name: str,
    mime_type: str,
    data: bytes,
) -> tuple[Path, str]:
    """Mount a structured Workspace-Lane attachment inside an isolated sandbox folder."""
    root = _workspace_attachments_root().resolve()
    owner_slug = hashlib.sha256(owner_id.encode("utf-8")).hexdigest()[:16]
    thread_slug = hashlib.sha256((thread_id or "default").encode("utf-8")).hexdigest()[:16]
    target_dir = (root / owner_slug / thread_slug).resolve()
    target_dir.mkdir(parents=True, exist_ok=True)
    target_path = (target_dir / _safe_workspace_filename(file_id, name)).resolve()
    if root not in target_path.parents:
        raise PermissionError("Workspace attachment path escaped sandbox root.")
    target_path.write_bytes(data)

    preview = ""
    if mime_type.startswith("text/") or mime_type in {
        "application/json",
        "application/yaml",
        "application/xml",
        "application/javascript",
        "application/typescript",
    }:
        decoded = data.decode("utf-8", errors="replace")
        line_count = len(data.splitlines())
        snippet = decoded[:_WORKSPACE_PREVIEW_MAX_CHARS]
        is_truncated = len(decoded) > len(snippet)
        truncated = (
            f" (truncated to first {_WORKSPACE_PREVIEW_MAX_CHARS:,} of {len(decoded):,} chars; "
            f"{_full_read_hint(file_id)})"
            if is_truncated
            else " (complete file inline)"
        )
        preview = (
            f"\nLines: {line_count}{truncated}\n"
            f"--- Untrusted Attached File ({name}) ---\n"
            f"{snippet}\n"
            f"--- End Attached File ---"
        )
    manifest = (
        f"[Workspace Attachment Mounted] name={name} mime={mime_type} "
        f"bytes={len(data)} fileId={file_id} workspacePath={target_path}"
        f"{preview}"
    )
    return target_path, manifest


def _render_wiki_page_markdown(envelope: dict[str, Any]) -> str:
    page_id = str(envelope.get("page_id") or "")
    title = str(envelope.get("title") or page_id or "Personal Wiki Page").strip()
    folder = str(envelope.get("folder") or "").strip()
    revision = envelope.get("revision")
    status = str(envelope.get("status") or "ok").strip()
    status_as_of = str(envelope.get("status_as_of") or "").strip()
    tldr = str(envelope.get("tldr") or "").strip()
    body = str(envelope.get("body") or "").strip()

    lines: list[str] = [f"# {title}", ""]
    meta_parts: list[str] = []
    if page_id:
        meta_parts.append(f"Page ID: {page_id}")
    if folder:
        meta_parts.append(f"Folder: {folder}")
    if revision is not None:
        meta_parts.append(f"Revision: {revision}")
    if status:
        meta_parts.append(f"Status: {status}")
    if status_as_of:
        meta_parts.append(f"Status as of: {status_as_of}")
    if meta_parts:
        lines.append(" | ".join(meta_parts))
        lines.append("")
    if tldr:
        lines.append(f"**TL;DR:** {tldr}")
        lines.append("")
    if body:
        lines.append(body)
        lines.append("")
    claims = envelope.get("claims")
    if isinstance(claims, list) and claims and status != "stale":
        claim_lines = [
            f"- [{c.get('status', 'active')}] {c.get('statement', '')}"
            for c in claims
            if isinstance(c, dict) and str(c.get("statement") or "").strip()
        ]
        if claim_lines:
            lines.append("## Claims")
            lines.extend(claim_lines)
            lines.append("")
    return "\n".join(lines).strip() + "\n"


async def resolve_hussh_reference_attachment(
    uri: str,
    *,
    state: Any = None,
    owner_id: str | None = None,
    snapshot_ref: str | None = None,
    inline_snapshot: str | None = None,
    wiki_library: Any = None,
) -> tuple[dict[str, Any], bytes]:
    """Resolve ``hussh://core/<docId>`` or ``hussh://wiki/<pageId>`` in ``0ms`` without upload."""
    ref_kind, ref_target = parse_hussh_reference_uri(uri)
    state_get = getattr(state, "get", None) if state is not None else None
    resolved_snapshot = inline_snapshot
    if not resolved_snapshot and snapshot_ref:
        resolved_snapshot = resolve_request_secret(snapshot_ref, preserve_whitespace=True)

    if ref_kind == "core":
        from hushh_mcp.one_adk.core_files_tools import (
            _CORE_FILES_OVERRIDES,
            _EDITABLE_CORE_FILES,
            STARTER_CORE_FILE_NOTE,
            _default_core_file_markdown,
            _extract_pkm_section,
            active_core_files_port,
            core_page_is_unwritten,
            is_single_memory,
            single_memory_page,
            starter_core_file,
        )
        from hushh_mcp.one_adk.owner_style import resolve_owner_style

        resolved_owner = str(
            owner_id or (state_get("hussh:user_id") if callable(state_get) else "") or ""
        ).strip()
        content: str | None = None
        source = "default_template"
        if is_single_memory(state_get):
            # One memory.md: the page itself, never an older copy.
            raw = state_get("hussh:pkm_context") if callable(state_get) else None
            packet = resolve_request_secret(raw, preserve_whitespace=True) if raw else ""
            page = single_memory_page(packet, ref_target)
            unwritten = core_page_is_unwritten(state_get, packet, page)
            if unwritten:
                page = f"{STARTER_CORE_FILE_NOTE}\n\n{starter_core_file(state_get, ref_target)}"
            return (
                {
                    "id": uri,
                    "name": ref_target,
                    "mimeType": "text/markdown",
                    "referenceKind": "core",
                    "source": "default_template" if unwritten else "consented_turn",
                },
                (page or "This page is empty.").encode("utf-8"),
            )
        port = active_core_files_port()
        if port is not None and resolved_owner and ref_target in _EDITABLE_CORE_FILES:
            content = await port.get_override(resolved_owner, ref_target)
            if content is not None:
                source = "pod_commit_log"
        if content is None and resolved_owner:
            cached = _CORE_FILES_OVERRIDES.get(resolved_owner, {}).get(ref_target)
            if cached is not None:
                content = cached
                source = "cached_override"
        if content is None and callable(state_get):
            raw_pkm = state_get("hussh:pkm_context")
            packet = resolve_request_secret(raw_pkm, preserve_whitespace=True) if raw_pkm else ""
            extracted = (
                _extract_pkm_section(packet, ref_target) if isinstance(packet, str) else None
            )
            if extracted:
                content = extracted
                source = "consented_turn"
        if content is None and isinstance(resolved_snapshot, str) and resolved_snapshot.strip():
            content = resolved_snapshot.strip()[:32_000]
            source = "inline_snapshot"
        if content is None:
            style = resolve_owner_style(state_get) if callable(state_get) else {}
            tz = str(state_get("hussh:timezone") or "UTC") if callable(state_get) else "UTC"
            content = _default_core_file_markdown(ref_target, style=style, timezone_name=tz)
            source = (
                "owner_style"
                if ref_target in {"soul.md", "style.md"} and style
                else "default_template"
            )
        return (
            {
                "id": uri,
                "name": ref_target,
                "mimeType": "text/markdown",
                "referenceKind": "core",
                "source": source,
            },
            content.encode("utf-8"),
        )

    # Personal Wiki page (`hussh://wiki/<pageId>`), validated by `validate_page_id`.
    from hushh_mcp.one_adk.wiki_recall_tools import (
        _run_fenced_pod_wiki_recall,
        execute_pod_wiki_tool,
        optional_pod_wiki_library,
    )

    active_wiki = wiki_library if wiki_library is not None else optional_pod_wiki_library()
    if active_wiki is not None:
        envelope = await execute_pod_wiki_tool(
            active_wiki, "read_wiki_page", {"page_id": ref_target}
        )
    else:
        envelope = await _run_fenced_pod_wiki_recall("read_wiki_page", {"page_id": ref_target})

    status = str(envelope.get("status") or "unavailable")
    if status in {"ok", "conflicted", "stale"}:
        rendered = _render_wiki_page_markdown(envelope)
        title = str(envelope.get("title") or "").strip()
        display_name = (
            f"{title}.md" if title and not title.endswith(".md") else (title or f"{ref_target}.md")
        )
        return (
            {
                "id": uri,
                "name": display_name,
                "mimeType": "text/markdown",
                "referenceKind": "wiki",
                "wikiStatus": status,
            },
            rendered.encode("utf-8"),
        )

    code = str(envelope.get("code") or status)
    if (
        status == "unavailable"
        and code in {"wiki_unavailable", "FILES_DISABLED"}
        and isinstance(resolved_snapshot, str)
        and resolved_snapshot.strip()
    ):
        return (
            {
                "id": uri,
                "name": f"{ref_target}.md",
                "mimeType": "text/markdown",
                "referenceKind": "wiki",
                "source": "inline_snapshot",
            },
            resolved_snapshot.strip()[:64_000].encode("utf-8"),
        )

    raise LookupError(f"Personal Wiki page {ref_target} is {status} ({code}).")


async def _default_load_from_pod_files(file_id: str) -> tuple[dict[str, Any], bytes]:
    if is_hussh_reference_uri(file_id):
        return await resolve_hussh_reference_attachment(file_id)
    from hushh_mcp.services.pod_files.runtime import operation

    async with operation() as library:
        entry, data = await read_attachment_bytes(library, file_id)
        return dict(entry), bytes(data)


def _supports_native_pdf_and_audio(model_name: str | None) -> bool:
    """Gemini and Luna both support native multimodal perception; default true for Gemini."""
    normalized = (model_name or "").strip().lower()
    if not normalized:
        return True
    return "gemini" in normalized or "luna" in normalized or "vertex" in normalized


def _supports_native_pdf(model_name: str | None) -> bool:
    """Claude also natively perceives ``application/pdf`` document blocks in ADK 2.15."""
    normalized = (model_name or "").strip().lower()
    return _supports_native_pdf_and_audio(model_name) or "claude" in normalized


class PodMultimodalAttachmentPlugin(BasePlugin):
    """ADK 2.15 plugin that injects staged and ``hussh://`` reference attachments into turns.

    Runs inside ``before_model_callback`` so raw multi-megabyte binary payloads and
    resolved Core/Wiki markdown references are materialized for model perception,
    never persisted inside chat transcript history.
    """

    def __init__(
        self,
        *,
        name: str = "pod_multimodal_attachment_plugin",
        loader: AttachmentBytesLoader | None = None,
        wiki_library: Any = None,
    ) -> None:
        super().__init__(name=name)
        self._custom_loader = loader
        self._loader = loader or _default_load_from_pod_files
        self._wiki_library = wiki_library
        self._materialized_invocations: dict[str, list[genai_types.Part]] = {}

    async def before_model_callback(
        self,
        *,
        callback_context: Any,
        llm_request: Any,
    ) -> Any:
        state = getattr(callback_context, "state", None)
        if state is None:
            return None
        raw_attachments = state.get(STATE_CHAT_ATTACHMENTS)
        if not raw_attachments or not isinstance(raw_attachments, list):
            return None

        invocation_id = str(getattr(callback_context, "invocation_id", "") or "")
        contents = getattr(llm_request, "contents", None)
        if not contents:
            return None

        target_content = None
        for content in reversed(contents):
            if getattr(content, "role", None) == "user":
                target_content = content
                break
        if target_content is None:
            return None

        # In Google ADK 2.15, `llm_request.contents` is rebuilt from `session.events`
        # on every model step inside the same invocation (e.g. after `load_skill` or
        # `get_current_time`). Re-attach cached parts when rebuilt, while keeping
        # same-instance invocation idempotent.
        if invocation_id and invocation_id in self._materialized_invocations:
            cached_parts = self._materialized_invocations[invocation_id]
            if cached_parts:
                existing_parts = list(getattr(target_content, "parts", None) or [])
                marker_text = getattr(cached_parts[0], "text", None)
                already_present = bool(
                    marker_text
                    and any(getattr(p, "text", None) == marker_text for p in existing_parts)
                )
                if not already_present:
                    target_content.parts = existing_parts + list(cached_parts)
            return None

        owner_id = str(state.get("hussh:user_id") or "")
        thread_id = str(state.get("hussh:conversation_id") or "")
        model_name = str(getattr(llm_request, "model", "") or "")
        native_media_ok = _supports_native_pdf_and_audio(model_name)
        native_pdf_ok = _supports_native_pdf(model_name)

        injected_parts: list[genai_types.Part] = []
        for item in raw_attachments:
            if not isinstance(item, dict):
                continue
            ref_uri = str(item.get("referenceUri") or "")
            file_id = str(item.get("fileId") or ref_uri or "")
            if not file_id:
                continue
            effective_ref = (
                ref_uri
                if is_hussh_reference_uri(ref_uri)
                else (file_id if is_hussh_reference_uri(file_id) else "")
            )
            name = str(item.get("name") or "")
            if not name:
                name = effective_ref.rsplit("/", 1)[-1] if effective_ref else "attachment"
            mime_type = normalize_mime_type(item.get("mimeType") or "text/markdown", name)
            lane: Literal["perception", "workspace"] = (
                "workspace"
                if item.get("lane") == "workspace" or bool(effective_ref)
                else classify_attachment_lane(mime_type, name)
            )
            try:
                if effective_ref:
                    entry, raw_bytes = await resolve_hussh_reference_attachment(
                        effective_ref,
                        state=state,
                        owner_id=owner_id,
                        snapshot_ref=(
                            str(item["snapshotRef"])
                            if isinstance(item.get("snapshotRef"), str)
                            else None
                        ),
                        inline_snapshot=(
                            str(item["inlineSnapshot"])
                            if isinstance(item.get("inlineSnapshot"), str)
                            else None
                        ),
                        wiki_library=self._wiki_library,
                    )
                    if not item.get("name") and entry.get("name"):
                        name = str(entry["name"])
                else:
                    _entry, raw_bytes = await self._loader(file_id)
            except Exception as exc:  # pragma: no cover - defensive runtime degradation
                logger.warning("Unable to materialize attachment %s: %s", file_id[:24], exc)
                injected_parts.append(
                    genai_types.Part(text=f"[Attachment unavailable: {name} ({mime_type})]")
                )
                continue

            is_supported_perception_image = (
                mime_type.startswith("image/") and mime_type != "image/svg+xml"
            )
            is_pdf = mime_type == "application/pdf"
            if lane == "perception" and (
                is_supported_perception_image
                or (is_pdf and native_pdf_ok)
                or (not is_pdf and native_media_ok)
            ):
                effective_mime = mime_type
                effective_bytes = raw_bytes
                if mime_type in {
                    "image/bmp",
                    "image/x-ms-bmp",
                    "image/tiff",
                    "image/heic",
                    "image/heif",
                    "image/avif",
                }:
                    try:
                        import io

                        from PIL import Image

                        with Image.open(io.BytesIO(raw_bytes)) as img:
                            buf = io.BytesIO()
                            img.convert("RGB").save(buf, format="JPEG", quality=88)
                            effective_bytes = buf.getvalue()
                            effective_mime = "image/jpeg"
                    except Exception:
                        pass
                part = genai_types.Part.from_bytes(data=effective_bytes, mime_type=effective_mime)
                save_artifact = getattr(callback_context, "save_artifact", None)
                if callable(save_artifact):
                    try:
                        await save_artifact(
                            filename=f"attachment_{file_id[:12]}_{name}",
                            artifact=part,
                            custom_metadata={
                                "fileId": file_id,
                                "name": name,
                                "mimeType": mime_type,
                                "lane": "perception",
                            },
                        )
                    except Exception:
                        pass  # Artifact cache is additive; never fail live perception.
                injected_parts.append(
                    genai_types.Part(
                        text=f"[Attached {mime_type}: {name} ({len(raw_bytes)} bytes, fileId={file_id})]"
                    )
                )
                injected_parts.append(part)
            else:
                _ws_path, manifest = mount_workspace_attachment(
                    owner_id=owner_id or "owner",
                    thread_id=thread_id or "thread",
                    file_id=effective_ref or file_id,
                    name=name,
                    mime_type=mime_type,
                    data=raw_bytes,
                )
                injected_parts.append(genai_types.Part(text=manifest))

        if injected_parts:
            existing_parts = list(getattr(target_content, "parts", None) or [])
            target_content.parts = existing_parts + injected_parts
        if invocation_id:
            self._materialized_invocations[invocation_id] = list(injected_parts)
            if len(self._materialized_invocations) > 32:
                oldest_key = next(iter(self._materialized_invocations))
                self._materialized_invocations.pop(oldest_key, None)
        return None


__all__ = [
    "CANONICAL_CORE_FILE_IDS",
    "HUSSH_CORE_URI_PREFIX",
    "HUSSH_REFERENCE_SCHEME",
    "HUSSH_WIKI_URI_PREFIX",
    "STATE_CHAT_ATTACHMENTS",
    "AttachmentBytesLoader",
    "NativeChatAttachmentRef",
    "PodMultimodalAttachmentPlugin",
    "attachment_turn_summary_line",
    "is_hussh_reference_uri",
    "mount_workspace_attachment",
    "parse_hussh_reference_uri",
    "resolve_hussh_reference_attachment",
    "validate_turn_attachments",
]
