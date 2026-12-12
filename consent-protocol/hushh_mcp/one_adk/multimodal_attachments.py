# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Two-lane Sovereign Pod multimodal attachment contract and ADK 2.15 plugin.

Raw attachment bytes never travel inside chat turn JSON and never persist inside
ADK conversation history. Each turn carries only compact owner-verified file
handles from 90-day encrypted staging (or existing One Files). At model call
time, ``PodMultimodalAttachmentPlugin`` materializes:

1. **Perception Lane** (images, audio, PDFs up to 50 MB): saves a versioned ADK
   artifact and attaches native ``google.genai.types.Part.from_bytes(...)`` to
   the outbound model request for Gemini / Luna multimodal perception.
2. **Workspace Analysis Lane** (CSV, XLSX, JSON, Markdown, code, archives):
   stages a contained sandbox file under ``<workspace_root>/attachments/...``
   and attaches a compact manifest + bounded structural preview so Agent One
   inspects exact rows and sections deterministically without token bloat.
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

logger = logging.getLogger(__name__)

STATE_CHAT_ATTACHMENTS = "temp:hussh:chat_attachments"
_WORKSPACE_PREVIEW_MAX_CHARS = 12000
_SAFE_FILENAME_RE = re.compile(r"[^A-Za-z0-9._-]+")

AttachmentBytesLoader = Callable[[str], Awaitable[tuple[dict[str, Any], bytes]]]


class NativeChatAttachmentRef(BaseModel):
    """Compact owner-verified reference to an encrypted staged or One Files blob."""

    model_config = ConfigDict(extra="forbid", populate_by_name=True)

    file_id: str = Field(alias="fileId", pattern=r"^[a-f0-9]{32}$")
    name: str = Field(min_length=1, max_length=255)
    mime_type: str = Field(alias="mimeType", min_length=1, max_length=160)
    byte_size: int = Field(alias="byteSize", gt=0, le=MAX_CHAT_ATTACHMENT_BYTES)
    lane: AttachmentLane | None = None
    source: AttachmentSource = "device"
    expires_at: int | None = Field(default=None, alias="expiresAt")
    promoted: bool = False

    @model_validator(mode="after")
    def validate_lane_and_mime(self) -> NativeChatAttachmentRef:
        normalized = normalize_mime_type(self.mime_type, self.name)
        computed_lane = classify_attachment_lane(normalized, self.name)
        self.mime_type = normalized
        if self.lane is None:
            self.lane = computed_lane
        elif self.lane != computed_lane:
            raise ValueError("Attachment lane does not match file MIME type.")
        return self

    def to_descriptor(self) -> dict[str, Any]:
        return {
            "fileId": self.file_id,
            "name": self.name,
            "mimeType": self.mime_type,
            "byteSize": self.byte_size,
            "lane": self.lane,
            "source": self.source,
            **({"expiresAt": self.expires_at} if self.expires_at is not None else {}),
            "promoted": self.promoted,
        }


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
        if ref.file_id in seen_ids:
            continue
        seen_ids.add(ref.file_id)
        total_bytes += ref.byte_size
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
    return f"{file_id[:8]}_{cleaned[:120]}"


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
            f'call read_file(file_id="{file_id}") to read the full attached file)'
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


async def _default_load_from_pod_files(file_id: str) -> tuple[dict[str, Any], bytes]:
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


class PodMultimodalAttachmentPlugin(BasePlugin):
    """ADK 2.15 plugin that injects staged encrypted attachments into live model turns.

    Runs inside ``before_model_callback`` so raw multi-megabyte binary payloads are
    materialized for model perception and saved into ``PodEncryptedArtifactService``,
    never persisted inside chat transcript history.
    """

    def __init__(
        self,
        *,
        name: str = "pod_multimodal_attachment_plugin",
        loader: AttachmentBytesLoader | None = None,
    ) -> None:
        super().__init__(name=name)
        self._loader = loader or _default_load_from_pod_files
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

        injected_parts: list[genai_types.Part] = []
        for item in raw_attachments:
            if not isinstance(item, dict):
                continue
            file_id = str(item.get("fileId") or "")
            name = str(item.get("name") or "attachment")
            mime_type = normalize_mime_type(item.get("mimeType"), name)
            lane: Literal["perception", "workspace"] = (
                "workspace"
                if item.get("lane") == "workspace"
                else classify_attachment_lane(mime_type, name)
            )
            if not file_id:
                continue
            try:
                _entry, raw_bytes = await self._loader(file_id)
            except Exception as exc:  # pragma: no cover - defensive runtime degradation
                logger.warning("Unable to materialize attachment %s: %s", file_id[:8], exc)
                injected_parts.append(
                    genai_types.Part(text=f"[Attachment unavailable: {name} ({mime_type})]")
                )
                continue

            is_supported_perception_image = (
                mime_type.startswith("image/") and mime_type != "image/svg+xml"
            )
            if lane == "perception" and (is_supported_perception_image or native_media_ok):
                effective_mime = mime_type
                effective_bytes = raw_bytes
                if mime_type in {"image/bmp", "image/x-ms-bmp", "image/tiff"}:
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
                    file_id=file_id,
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
