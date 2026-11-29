# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Owner-bound ADK 2.15 BaseArtifactService for Sovereign Pod multimodal turns."""

from __future__ import annotations

import hashlib
import time
from dataclasses import dataclass
from typing import Any

from google.adk.artifacts.base_artifact_service import ArtifactVersion, BaseArtifactService
from google.genai import types as genai_types

MAX_IN_MEMORY_ARTIFACT_BYTES = 100 * 1024 * 1024  # 100 MB bounded per-pod session cache


@dataclass
class _StoredVersion:
    part: genai_types.Part
    meta: ArtifactVersion
    byte_size: int


class PodEncryptedArtifactService(BaseArtifactService):
    """Owner-isolated ADK 2.15 ArtifactService backed by Sovereign Pod session state.

    Enforces strict owner isolation (`user_id == owner_id`), caps total retained
    bytes per pod instance, and stores multimodal ``types.Part`` payloads outside
    persisted conversation transcripts so ``LoadArtifactsTool`` can fetch earlier
    attachments on demand without bloating chat history JSON.
    """

    def __init__(
        self,
        *,
        owner_id: str,
        max_total_bytes: int = MAX_IN_MEMORY_ARTIFACT_BYTES,
    ) -> None:
        self._owner_id = owner_id
        self._max_total_bytes = max_total_bytes
        self._store: dict[tuple[str, str, str, str], list[_StoredVersion]] = {}
        self._total_bytes = 0

    def _assert_owner(self, user_id: str) -> None:
        if user_id != self._owner_id:
            raise PermissionError("Artifact access refused outside authenticated pod owner.")

    @staticmethod
    def _scope_key(
        app_name: str, user_id: str, session_id: str | None, filename: str
    ) -> tuple[str, str, str, str]:
        if filename.startswith("user:"):
            return (app_name, user_id, "__user__", filename)
        return (app_name, user_id, session_id or "__default__", filename)

    @staticmethod
    def _coerce_part(artifact: genai_types.Part | dict[str, Any]) -> genai_types.Part:
        if isinstance(artifact, genai_types.Part):
            return artifact
        if isinstance(artifact, dict):
            return genai_types.Part.model_validate(artifact)
        raise TypeError("Artifact must be a google.genai.types.Part or mapping.")

    @staticmethod
    def _part_byte_size(part: genai_types.Part) -> int:
        inline = getattr(part, "inline_data", None)
        if inline is not None and inline.data is not None:
            return len(inline.data)
        text = getattr(part, "text", None)
        if isinstance(text, str):
            return len(text.encode("utf-8"))
        return 0

    @staticmethod
    def _part_mime(part: genai_types.Part) -> str:
        inline = getattr(part, "inline_data", None)
        if inline is not None and inline.mime_type:
            return str(inline.mime_type)
        return "text/plain"

    def _evict_oldest_if_needed(self, incoming_bytes: int) -> None:
        while self._total_bytes + incoming_bytes > self._max_total_bytes and self._store:
            oldest_key = next(iter(self._store))
            removed = self._store.pop(oldest_key)
            for item in removed:
                self._total_bytes = max(0, self._total_bytes - item.byte_size)

    async def save_artifact(
        self,
        *,
        app_name: str,
        user_id: str,
        filename: str,
        artifact: genai_types.Part | dict[str, Any],
        session_id: str | None = None,
        custom_metadata: dict[str, Any] | None = None,
    ) -> int:
        self._assert_owner(user_id)
        part = self._coerce_part(artifact)
        size = self._part_byte_size(part)
        if size > self._max_total_bytes:
            raise ValueError("Artifact exceeds pod artifact cache capacity.")
        self._evict_oldest_if_needed(size)
        key = self._scope_key(app_name, user_id, session_id, filename)
        versions = self._store.setdefault(key, [])
        version = len(versions)
        digest = hashlib.sha256(
            f"{app_name}:{user_id}:{session_id}:{filename}:{version}".encode()
        ).hexdigest()[:16]
        meta = ArtifactVersion(
            version=version,
            canonical_uri=f"pod-artifact://{app_name}/{digest}/{filename}?v={version}",
            custom_metadata=dict(custom_metadata or {}),
            create_time=time.time(),
            mime_type=self._part_mime(part),
        )
        versions.append(_StoredVersion(part=part, meta=meta, byte_size=size))
        self._total_bytes += size
        return version

    async def load_artifact(
        self,
        *,
        app_name: str,
        user_id: str,
        filename: str,
        session_id: str | None = None,
        version: int | None = None,
    ) -> genai_types.Part | None:
        self._assert_owner(user_id)
        versions = self._store.get(self._scope_key(app_name, user_id, session_id, filename))
        if not versions:
            return None
        if version is None:
            return versions[-1].part
        if 0 <= version < len(versions):
            return versions[version].part
        return None

    async def list_artifact_keys(
        self, *, app_name: str, user_id: str, session_id: str | None = None
    ) -> list[str]:
        self._assert_owner(user_id)
        target_session = session_id or "__default__"
        keys = {
            fname
            for (app, uid, sid, fname) in self._store
            if app == app_name and uid == user_id and sid in {target_session, "__user__"}
        }
        return sorted(keys)

    async def delete_artifact(
        self, *, app_name: str, user_id: str, filename: str, session_id: str | None = None
    ) -> None:
        self._assert_owner(user_id)
        removed = self._store.pop(self._scope_key(app_name, user_id, session_id, filename), [])
        for item in removed:
            self._total_bytes = max(0, self._total_bytes - item.byte_size)

    async def list_versions(
        self, *, app_name: str, user_id: str, filename: str, session_id: str | None = None
    ) -> list[int]:
        self._assert_owner(user_id)
        versions = self._store.get(self._scope_key(app_name, user_id, session_id, filename)) or []
        return [item.meta.version for item in versions]

    async def list_artifact_versions(
        self, *, app_name: str, user_id: str, filename: str, session_id: str | None = None
    ) -> list[ArtifactVersion]:
        self._assert_owner(user_id)
        versions = self._store.get(self._scope_key(app_name, user_id, session_id, filename)) or []
        return [item.meta for item in versions]

    async def get_artifact_version(
        self,
        *,
        app_name: str,
        user_id: str,
        filename: str,
        session_id: str | None = None,
        version: int | None = None,
    ) -> ArtifactVersion | None:
        self._assert_owner(user_id)
        versions = self._store.get(self._scope_key(app_name, user_id, session_id, filename))
        if not versions:
            return None
        if version is None:
            return versions[-1].meta
        if 0 <= version < len(versions):
            return versions[version].meta
        return None
