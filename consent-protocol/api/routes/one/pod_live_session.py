"""Private Live identity and graceful-session memory handoff.

This is not route admission: the pod route must establish the scoped consent
binding before constructing this session. Every use rechecks that same binding.
"""

from __future__ import annotations

import asyncio
import hashlib
import logging
import os
from dataclasses import dataclass, field
from typing import Any

from fastapi import HTTPException

from api.routes.one.pod_turn import _require_enabled, _validate_consent
from hushh_mcp.one_adk.agent_tree import ONE_APP_NAME
from hushh_mcp.operons.voice.live_resumption import (
    PodLiveResumptionStore,
    ResumptionAuthorityContext,
)
from hushh_mcp.services.pod_memory_service import _resolve_log
from hushh_mcp.services.pod_session_authority import ROLE_APP, active_session_authority

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class PodLiveSession:
    user_id: str
    hushh_id: str
    session_id: str
    consent_token: str = field(repr=False)
    data_door_grants: dict[str, str] = field(default_factory=dict, repr=False)
    local_floci_direct: bool = False
    #: The signed-in device that opened a direct voice session. Empty through the hub.
    subject_id: str = ""
    _log: Any = field(default=None, init=False, repr=False, compare=False)

    async def require_access(self) -> None:
        from api.routes.one.pod_live_direct import _is_local_floci_sandbox_mode

        local_floci = self.local_floci_direct and _is_local_floci_sandbox_mode()
        if not local_floci:
            _require_enabled()
        if (
            not self.user_id
            or not self.hushh_id
            or not self.session_id
            or self.hushh_id != (os.getenv("HUSSH_ID") or "").strip()
        ):
            raise HTTPException(status_code=403, detail="private voice owner unavailable")
        if not local_floci:
            claims = await _validate_consent(self.consent_token)
            if claims.get("user_id") != self.user_id:
                raise HTTPException(status_code=403, detail="private voice owner unavailable")
        if self.subject_id:
            authority = active_session_authority()
            if authority is None or not authority.store.is_trusted(self.subject_id, role=ROLE_APP):
                raise HTTPException(status_code=403, detail="private voice device unavailable")
        if self._log is None:
            object.__setattr__(self, "_log", await asyncio.to_thread(_resolve_log))
        if self._log is None:
            raise HTTPException(status_code=503, detail="private voice recovery unavailable")
        await self._log.require_open()

    async def memory_document(self) -> Any:
        """The app's sealed memory.md copy. When there is one, it is voice's only memory."""
        from hushh_mcp.services.pod_memory_document import read_memory_document

        await self.require_access()
        return await read_memory_document(
            self._log, hushh_id=self.hushh_id, owner_user_id=self.user_id
        )

    def resumption_authority(self, *, model_id: str) -> ResumptionAuthorityContext:
        """Bind provider resumption handles to current owner, vault, consent, and model."""
        consent_gen = hashlib.sha256(self.consent_token.encode("utf-8")).hexdigest()[:24]
        raw_epoch = getattr(self._log, "vault_epoch", None)
        vault_epoch = (
            str(raw_epoch).strip()
            if isinstance(raw_epoch, str) and raw_epoch.strip()
            else (os.getenv("HUSSH_POD_VAULT_EPOCH") or "epoch-1").strip()
        )
        return ResumptionAuthorityContext(
            user_id=self.user_id,
            hushh_id=self.hushh_id,
            vault_epoch=vault_epoch,
            consent_generation=consent_gen,
            model_id=str(model_id or "").strip(),
        )

    def resumption_store(self) -> PodLiveResumptionStore | None:
        """Return an encrypted pod resumption store backed by the pod's commit-log store."""
        log = self._log
        if log is None:
            return None
        store = getattr(log, "object_store", None)
        key = getattr(log, "live_resumption_subkey", None)
        if store is None or not isinstance(key, (bytes, bytearray)) or len(key) != 32:
            return None
        return PodLiveResumptionStore(
            store,
            bytes(key),
            require_open=getattr(log, "require_open", None),
        )


def memory_session(session: Any) -> Any:
    """Project finalized Live transcription into the existing textual memory port.

    ADK emits transcription-only events before ordinary content handling. Keep
    ordinary text unchanged, omit partial/control-only events, and never
    mutate the transient session retained by the runner. No audio blob is copied.
    """
    from google.adk.events import Event
    from google.genai import types

    events = []
    for event in session.events:
        if getattr(event, "partial", False):
            continue
        content = getattr(event, "content", None)
        texts = [
            part.text
            for part in (getattr(content, "parts", None) or [])
            if isinstance(getattr(part, "text", None), str) and part.text.strip()
        ]
        entries = []
        if texts:
            entries.append((event.author, getattr(content, "role", None) or "model", texts))
        else:
            for attribute, author in (
                ("input_transcription", "user"),
                ("output_transcription", "model"),
            ):
                transcription = getattr(event, attribute, None)
                text = getattr(transcription, "text", None)
                if isinstance(text, str) and text.strip():
                    entries.append((author, author, [text]))
        for author, role, texts in entries:
            events.append(
                Event(
                    author=author,
                    invocation_id=event.invocation_id,
                    timestamp=event.timestamp,
                    content=types.Content(
                        role=role, parts=[types.Part(text=text) for text in texts]
                    ),
                )
            )
    return session.model_copy(update={"events": events, "state": {}})


async def persist_live_session(runner: Any, private: PodLiveSession) -> bool:
    """Submit once after pumps stop, before ephemeral cleanup; never retry.

    This proves graceful-end persistence only. A process crash before submission
    can still lose the active session. Storage failure is class-only telemetry,
    never a claim that the conversation was saved.
    """
    try:
        await private.require_access()
        if runner.memory_service is None:
            raise RuntimeError("private memory unavailable")
        if await private.memory_document() is not None:
            # The app's one memory.md replaced the pod's own saved chat memory.
            return True
        session = await runner.session_service.get_session(
            app_name=ONE_APP_NAME,
            user_id=private.hushh_id,
            session_id=private.session_id,
        )
        if session is None or session.user_id != private.hushh_id:
            raise RuntimeError("private session unavailable")
        projected = memory_session(session)
        if projected.events:
            await private.require_access()
            await runner.memory_service.add_session_to_memory(projected)
        return True
    except Exception as error:
        logger.warning("one_live_memory_persistence_unavailable error=%s", type(error).__name__)
        return False
