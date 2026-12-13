# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Prepare coverage only inside an admitted owner pod. Hub callers need a pod session."""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Any

from hushh_mcp.runtime_settings import pod_mode

from .connector_reader import ConnectorReader
from .contracts import (
    CoverageAssessment,
    ExchangeError,
    PreparationRequest,
    is_information_exchange_enabled,
)
from .coverage_assessor import CoverageAssessor

PlacementResolver = Callable[[str], Awaitable[str]]
SessionLockCheck = Callable[[str], Awaitable[bool]]
PodRelayPort = Callable[[str, str, dict[str, Any]], Awaitable[dict[str, Any]]]

_POD_HOSTING_MODES = frozenset({"hussh_pods", "byoc", "puppy", "sandbox"})


@dataclass(frozen=True)
class PreparationResult:
    """Bounded preparation outcome for an owner session."""

    request_id: str
    status: str  # ready | partial_page | session_locked | pod_dispatched
    execution_mode: str  # pod_direct
    hosting_mode: str
    assessment: CoverageAssessment | None
    next_page_token: str | None = None
    scanned_count: int = 0
    message: str = ""

    def to_dict(self) -> dict[str, Any]:
        return {
            "request_id": self.request_id,
            "status": self.status,
            "execution_mode": self.execution_mode,
            "hosting_mode": self.hosting_mode,
            "assessment": self.assessment.model_dump(mode="json") if self.assessment else None,
            "next_page_token": self.next_page_token,
            "scanned_count": self.scanned_count,
            "message": self.message,
        }


async def _default_placement_resolver(owner_user_id: str) -> str:
    if pod_mode():
        from hushh_mcp.services.pod_owner_cloud import owner_cloud_agent

        return "byoc" if owner_cloud_agent() else "hussh_pods"
    from hushh_mcp.services.personal_agent_hosting import get_owner_hosting_mode

    mode = await get_owner_hosting_mode(owner_user_id)
    return str(mode or "unknown")


async def _pod_session_locked(_owner_user_id: str) -> bool:
    # The route has verified the app session. Read this lease's committed
    # configuration, never the startup fallback for an unavailable log.
    from hushh_mcp.services.pod_config import resolve_pod_config
    from hushh_mcp.services.pod_session_authority import active_session_authority

    authority = active_session_authority()
    log = getattr(authority.store, "_log", None) if authority is not None else None
    if authority is None or log is None or log._owner_id != authority.hushh_id:
        raise ExchangeError("pod_custody_unavailable", status=503)
    await authority.require_held()
    config = await resolve_pod_config(log, hushh_id=authority.hushh_id)
    return config.session_only_lockdown


class PreparationDispatcher:
    """Executes or dispatches bounded Information Exchange preparation without Drive workers."""

    def __init__(
        self,
        *,
        reader: ConnectorReader | None = None,
        assessor: CoverageAssessor | None = None,
        placement_resolver: PlacementResolver | None = None,
        session_lock_check: SessionLockCheck | None = None,
        pod_relay: PodRelayPort | None = None,
        in_pod_override: bool | None = None,
    ) -> None:
        self._reader = reader or ConnectorReader()
        self._assessor = assessor or CoverageAssessor()
        self._placement_resolver = placement_resolver or _default_placement_resolver
        self._session_lock_check = session_lock_check
        self._pod_relay = pod_relay
        self._in_pod_override = in_pod_override

    def _is_in_pod(self) -> bool:
        if self._in_pod_override is not None:
            return self._in_pod_override
        return pod_mode()

    async def prepare(
        self,
        *,
        owner_user_id: str,
        request: PreparationRequest,
    ) -> PreparationResult:
        """Prepare candidate matches inside the owner's private pod."""
        if not is_information_exchange_enabled():
            raise ExchangeError("information_exchange_disabled", status=503)

        hosting_mode = await self._placement_resolver(owner_user_id)
        if hosting_mode not in _POD_HOSTING_MODES:
            raise ExchangeError("owner_placement_unavailable", status=503)
        in_pod = self._is_in_pod()
        check_lock = self._session_lock_check or (_pod_session_locked if in_pod else None)
        locked = PreparationResult(
            request_id=request.request_id,
            status="session_locked",
            execution_mode="pod_direct",
            hosting_mode=hosting_mode,
            assessment=None,
            message="Your agent is paused in Session-only lockdown. Resume your session to review connected documents.",
        )

        if check_lock and await check_lock(owner_user_id):
            return locked
        if not in_pod:
            if self._pod_relay is None:
                raise ExchangeError("owner_pod_session_required", status=403)
            raw = await self._pod_relay(
                owner_user_id,
                hosting_mode,
                request.model_dump(mode="json"),
            )
            assessment_raw = raw.get("assessment")
            assessment = (
                CoverageAssessment.model_validate(assessment_raw)
                if isinstance(assessment_raw, dict)
                else None
            )
            return PreparationResult(
                request_id=request.request_id,
                status=str(raw.get("status") or "ready"),
                execution_mode="pod_direct",
                hosting_mode=hosting_mode,
                assessment=assessment,
                next_page_token=raw.get("next_page_token"),
                scanned_count=int(raw.get("scanned_count") or 0),
                message=str(raw.get("message") or ""),
            )

        page = await self._reader.search_and_inspect(
            owner_user_id=owner_user_id,
            query=request.query,
            page_token=request.page_token,
            max_candidates=request.max_candidates,
        )
        if check_lock and await check_lock(owner_user_id):
            return locked
        assessment = await self._assessor.assess(
            query=request.query,
            requested_periods=request.requested_periods,
            candidates=page.candidates,
        )
        if check_lock and await check_lock(owner_user_id):
            return locked
        status = "partial_page" if page.next_page_token else "ready"
        return PreparationResult(
            request_id=request.request_id,
            status=status,
            execution_mode="pod_direct",
            hosting_mode=hosting_mode,
            assessment=assessment,
            next_page_token=page.next_page_token,
            scanned_count=page.scanned_count,
            message=assessment.summary,
        )
