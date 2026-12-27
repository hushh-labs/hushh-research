# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Direct-to-pod ADK Live Voice readiness and single-use ticket admission.

Keeps private owner voice audio strictly between the owner's browser and their
own pod (Confidential Sandbox or Google Cloud BYOC), never routing private
audio through the shared hub. Browsers cannot attach custom Authorization
headers to native WebSockets, so the owner authenticates over HTTPS using the
exact same pod session authority as ``/api/one/pod/agent-chat``, mints a
single-use 60-second in-memory pod ticket, and upgrades ``/api/one/pod/live/ws``
with ``?ticket=...``.
"""

from __future__ import annotations

import logging
import os
import secrets
import time
import uuid
from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import Optional

from fastapi import APIRouter, Depends, Header, HTTPException, Request, WebSocket
from pydantic import BaseModel, ConfigDict, Field

from api.routes.one.pod_capabilities import (
    vertex_model_configured,
    voice_available,
    voice_capability,
    voice_hosting_allowed,
)
from api.routes.one.relay_auth import one_voice_enabled
from hushh_mcp.operons.voice.live_placement import evaluate_voice_placement
from hushh_mcp.services.pod_ai_selection import owner_ai_in_force
from hushh_mcp.services.pod_platform import workload_platform
from hushh_mcp.services.pod_subject_work import SubjectRevoked, run_until_revoked

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/one/pod/live", tags=["personal-agent"])

_TICKET_TTL_SECONDS = 60
_MAX_LIVE_TICKETS = 256


@dataclass(frozen=True)
class PodLiveTicketRecord:
    """Single-use ticket payload bound to the pod's verified owner session."""

    user_id: str
    hushh_id: str
    session_id: str
    consent_token: str = field(repr=False)
    data_door_grants: dict[str, str] = field(default_factory=dict, repr=False)
    expires_at: float = 0.0
    local_floci_direct: bool = False
    subject_id: str = ""


_POD_LIVE_TICKETS: dict[str, PodLiveTicketRecord] = {}


def _prune_tickets(now: float) -> None:
    expired = [key for key, record in _POD_LIVE_TICKETS.items() if record.expires_at <= now]
    for key in expired:
        _POD_LIVE_TICKETS.pop(key, None)
    if len(_POD_LIVE_TICKETS) > _MAX_LIVE_TICKETS:
        oldest = sorted(_POD_LIVE_TICKETS.items(), key=lambda item: item[1].expires_at)
        for key, _ in oldest[: len(_POD_LIVE_TICKETS) - _MAX_LIVE_TICKETS]:
            _POD_LIVE_TICKETS.pop(key, None)


def issue_pod_live_ticket(
    *,
    user_id: str,
    hushh_id: str,
    consent_token: str,
    data_door_grants: dict[str, str] | None = None,
    local_floci_direct: bool = False,
    subject_id: str = "",
) -> tuple[str, PodLiveTicketRecord]:
    """Mint a single-use 60-second in-memory pod ticket."""
    now = time.time()
    _prune_tickets(now)
    ticket = secrets.token_urlsafe(32)
    record = PodLiveTicketRecord(
        user_id=user_id,
        hushh_id=hushh_id,
        session_id="voice_" + uuid.uuid4().hex,
        consent_token=consent_token,
        data_door_grants=dict(data_door_grants or {}),
        expires_at=now + _TICKET_TTL_SECONDS,
        local_floci_direct=local_floci_direct,
        subject_id=subject_id,
    )
    _POD_LIVE_TICKETS[ticket] = record
    return ticket, record


def consume_pod_live_ticket(ticket: str | None) -> PodLiveTicketRecord | None:
    """Atomically consume a single-use pod ticket; returns None if missing/expired."""
    clean = str(ticket or "").strip()
    if not clean:
        return None
    now = time.time()
    _prune_tickets(now)
    record = _POD_LIVE_TICKETS.pop(clean, None)
    if record is None or record.expires_at <= now:
        return None
    return record


def _is_local_floci_sandbox_mode() -> bool:
    """True strictly inside the local-only Floci slim pod launcher."""
    env = (os.getenv("ENVIRONMENT") or "").strip().lower()
    return (
        env in {"local", "development"}
        and (os.getenv("HUSSH_LOCAL_FLOCI_POD") or "").strip() == "1"
        and not os.getenv("K_SERVICE")
        and not os.getenv("CONTAINER_APP_NAME")
    )


async def _require_pod_owner(request: Request) -> tuple[str, str, bool, str]:
    """Authenticate direct pod caller via the canonical pod session authority."""
    if _is_local_floci_sandbox_mode():
        local_uid = (
            str(request.headers.get("x-hussh-local-uid") or "").strip()
            or (os.getenv("HUSSH_LOCAL_FLOCI_OWNER_UID") or "local-floci-owner").strip()
        )
        local_hushh_id = (os.getenv("HUSSH_ID") or "local_floci_pod").strip()
        return local_uid, local_hushh_id, True, ""

    from api.routes.one.pod_agent_chat import PodChatContext
    from api.routes.one.pod_turn import _require_enabled

    _require_enabled()
    ctx = PodChatContext(
        request.headers.get("authorization"),
        needs_key=False,
        browser_runtime=None,
    )
    await ctx.require_access()
    return ctx.owner, ctx.hushh_id, False, ctx.subject_id


class PodLiveReadinessResponse(BaseModel):
    enabled: bool
    status: str
    model: Optional[str] = None
    location: Optional[str] = None
    platform: str
    transport: str = "adk_live"
    ws_path: str = "/api/one/pod/live/ws"
    resumption_mode: str = "authority_bound_pod"
    reason: Optional[str] = None
    guidance: Optional[str] = None


class PodLiveSessionRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")
    data_door_grants: dict[str, str] = Field(default_factory=dict)


class PodLiveSessionResponse(BaseModel):
    ticket: str
    session_id: str
    expires_at: int
    model: str
    ws_path: str = "/api/one/pod/live/ws"
    transport: str = "adk_live"


@router.get("/readiness", response_model=PodLiveReadinessResponse)
async def pod_live_readiness(
    owner: tuple[str, str, bool, str] = Depends(_require_pod_owner),
) -> PodLiveReadinessResponse:
    """Report honest ADK-native Live Voice availability for this owner's pod."""
    del owner
    decision = evaluate_voice_placement(
        platform=workload_platform(),
        voice_enabled=voice_hosting_allowed() and one_voice_enabled(),
        owner_ai_in_force=owner_ai_in_force(),
        vertex_configured=vertex_model_configured(),
    )
    from hushh_mcp.runtime_settings import managed_ai_settings

    try:
        live_location = (managed_ai_settings().live_location or "us-central1").strip()
    except Exception:
        live_location = "us-central1"
    return PodLiveReadinessResponse(
        enabled=decision.available,
        status="ready" if decision.available else (decision.reason or "disabled"),
        model=decision.model_id,
        location=live_location if decision.available else None,
        platform=decision.platform,
        resumption_mode=decision.resumption_mode,
        reason=decision.reason,
        guidance=decision.guidance,
    )


@router.post("/session", response_model=PodLiveSessionResponse)
async def create_pod_live_session(
    payload: Optional[PodLiveSessionRequest] = None,
    x_consent_token: Optional[str] = Header(default=None, alias="X-Consent-Token"),
    owner: tuple[str, str, bool, str] = Depends(_require_pod_owner),
) -> PodLiveSessionResponse:
    """Mint a single-use pod-local ticket for direct browser WS /api/one/pod/live/ws."""
    user_id, hushh_id, is_local_floci, subject_id = owner
    if not voice_available():
        cap = voice_capability()
        raise HTTPException(
            status_code=503,
            detail={
                "code": "POD_VOICE_UNAVAILABLE",
                "reason": cap.get("reason") or "voice_disabled",
            },
        )
    from hushh_mcp.one_adk.agent_tree import resolve_active_live_model

    raw_grants = payload.data_door_grants if payload is not None else {}
    bounded_grants = {
        str(k).strip(): str(v).strip()
        for k, v in list(raw_grants.items())[:8]
        if isinstance(k, str) and isinstance(v, str) and 0 < len(v.strip()) <= 4096
    }
    consent_tok = str(x_consent_token or "").strip()
    if not consent_tok:
        if is_local_floci:
            consent_tok = f"local-floci-consent:{user_id}:{hushh_id}"
        else:
            raise HTTPException(
                status_code=403,
                detail={
                    "code": "POD_VOICE_CONSENT_REQUIRED",
                    "reason": "missing_consent_token",
                },
            )
    ticket, record = issue_pod_live_ticket(
        user_id=user_id,
        hushh_id=hushh_id,
        consent_token=consent_tok,
        data_door_grants=bounded_grants,
        local_floci_direct=is_local_floci,
        subject_id=subject_id,
    )
    return PodLiveSessionResponse(
        ticket=ticket,
        session_id=record.session_id,
        expires_at=int(record.expires_at),
        model=resolve_active_live_model(),
    )


@router.websocket("/ws")
async def pod_live_direct_websocket(websocket: WebSocket) -> None:
    """Owner-direct ADK Live WebSocket authenticated by a single-use pod ticket.

    The browser authenticates over HTTPS to ``POST /api/one/pod/live/session``,
    receives a single-use 60-second in-memory ticket, and upgrades this socket
    directly to the owner's pod so private voice audio never touches the hub.
    Unauthenticated, expired, or replayed connections close with 1008 before
    accept.
    """
    from api.routes.one.adk_live import run_one_live_session
    from api.routes.one.pod_live_session import PodLiveSession
    from api.routes.one.pod_turn import _require_enabled
    from hushh_mcp.services.action_directive_ledger import get_action_directive_store
    from hushh_mcp.services.pod_upgrade_admission import (
        ADMISSION,
        PodUpgradeAdmissionRefused,
        pod_incarnation,
    )

    query_params = getattr(websocket, "query_params", None)
    raw_ticket = query_params.get("ticket") if isinstance(query_params, Mapping) else None
    direct_ticket = str(raw_ticket or "").strip()

    try:
        if not _is_local_floci_sandbox_mode():
            _require_enabled()
        if not voice_available():
            raise HTTPException(status_code=503, detail="voice unavailable")
        ticket_record = consume_pod_live_ticket(direct_ticket)
        if ticket_record is None:
            raise HTTPException(status_code=403, detail="voice ticket expired")
        private = PodLiveSession(
            user_id=ticket_record.user_id,
            hushh_id=ticket_record.hushh_id,
            session_id=ticket_record.session_id,
            consent_token=ticket_record.consent_token,
            data_door_grants=ticket_record.data_door_grants,
            local_floci_direct=ticket_record.local_floci_direct,
            subject_id=ticket_record.subject_id,
        )
        await private.require_access()
    except Exception:
        await websocket.close(code=1008, reason="Private voice unavailable.")
        return

    try:
        live_permit = await ADMISSION.acquire_turn(incarnation=pod_incarnation())
    except PodUpgradeAdmissionRefused:
        await websocket.close(code=1013, reason="Private voice is finishing an update.")
        return

    await websocket.accept()
    try:
        await run_until_revoked(
            private.subject_id,
            run_one_live_session(
                websocket,
                uid=private.user_id,
                persona_tier="signed_unlocked",
                directive_store=get_action_directive_store(),
                pod_session=private,
            ),
        )
    except SubjectRevoked:
        logger.info("pod_live_direct.device_removed")
    except Exception:
        logger.debug("pod_live_direct.session_ended_with_error", exc_info=True)
    finally:
        try:
            await websocket.close(code=1000, reason="Private voice connection ended.")
        except Exception:
            pass
        try:
            await live_permit.release()
        except Exception as exc:  # noqa: BLE001
            logger.error("pod_live_direct.admission_release_failed error=%s", type(exc).__name__)
