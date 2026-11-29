# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Pod-native Information Exchange preparation dispatcher.

Routes on-demand Drive lookup & coverage verification directly to the owner's active
runtime across Hussh Confidential Sandbox, BYOC (GCP / Azure), Local Puppy, and legacy
Shared accounts — honoring Session-only lockdown uniformly, executing <=3 candidate
files inline (<3s fast path), and never failing private-pod owners with 409 refusals.
"""

from __future__ import annotations

import logging
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Any

from hushh_mcp.runtime_settings import pod_mode

from .connector_reader import ConnectorReader
from .contracts import (
    INLINE_CANDIDATE_THRESHOLD,
    CoverageAssessment,
    ExchangeError,
    PreparationRequest,
    is_information_exchange_enabled,
)
from .coverage_assessor import CoverageAssessor

logger = logging.getLogger(__name__)

PlacementResolver = Callable[[str], Awaitable[str]]
SessionLockCheck = Callable[[str], Awaitable[bool]]
PodRelayPort = Callable[[str, str, dict[str, Any]], Awaitable[dict[str, Any]]]

_POD_HOSTING_MODES = frozenset({"hussh_pods", "byoc", "puppy", "sandbox"})


@dataclass(frozen=True)
class PreparationResult:
    """Bounded preparation outcome across inline, pod-dispatched, or lockdown states."""

    request_id: str
    status: str  # ready | partial_page | session_locked | pod_dispatched
    execution_mode: str  # inline | pod_direct | shared_inline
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
        return "hussh_pods"
    from hushh_mcp.services.personal_agent_hosting import get_owner_hosting_mode

    mode = await get_owner_hosting_mode(owner_user_id)
    return str(mode or "shared")


async def _default_session_lock_check(_owner_user_id: str) -> bool:
    return False


async def _default_pod_relay(
    owner_user_id: str,
    hosting_mode: str,
    body: dict[str, Any],
) -> dict[str, Any]:
    """Dispatch preparation to the owner's pod over the authenticated pod relay door."""
    from hushh_mcp.services.pod_registry import get_owner_pod_endpoint

    endpoint = await get_owner_pod_endpoint(owner_user_id)
    if not endpoint:
        raise ExchangeError(
            "owner_pod_unreachable",
            status=503,
            detail=f"Owner pod for hosting mode '{hosting_mode}' is currently unavailable.",
        )
    import httpx

    url = f"{endpoint.rstrip('/')}/api/one/pod/information-exchange/prepare"
    async with httpx.AsyncClient(timeout=25.0) as client:
        response = await client.post(url, json=body)
    if response.status_code == 423:
        return {
            "request_id": body["request_id"],
            "status": "session_locked",
            "execution_mode": "pod_direct",
            "hosting_mode": hosting_mode,
            "assessment": None,
            "message": "Agent is paused under Session-only lockdown.",
        }
    if response.status_code >= 400:
        raise ExchangeError("pod_preparation_failed", status=502)
    payload = response.json()
    return payload if isinstance(payload, dict) else {}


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
        self._session_lock_check = session_lock_check or _default_session_lock_check
        self._pod_relay = pod_relay or _default_pod_relay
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
        """Prepare candidate matches inline or inside the owner's private pod."""
        if not is_information_exchange_enabled():
            raise ExchangeError("information_exchange_disabled", status=503)

        hosting_mode = await self._placement_resolver(owner_user_id)
        if await self._session_lock_check(owner_user_id):
            return PreparationResult(
                request_id=request.request_id,
                status="session_locked",
                execution_mode="pod_direct"
                if hosting_mode in _POD_HOSTING_MODES
                else "shared_inline",
                hosting_mode=hosting_mode,
                assessment=None,
                message="Your agent is paused in Session-only lockdown. Resume your session to review connected documents.",
            )

        # Hub -> Private Pod / BYOC / Puppy dispatch: never refuse with 409 AGENT_PRIVATE_RUNTIME_REQUIRED.
        if not self._is_in_pod() and hosting_mode in _POD_HOSTING_MODES:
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

        # In-pod execution (Confidential Sandbox / BYOC / Puppy) or legacy Shared inline fast path.
        page = await self._reader.search_and_inspect(
            owner_user_id=owner_user_id,
            query=request.query,
            page_token=request.page_token,
            max_candidates=request.max_candidates,
        )
        assessment = await self._assessor.assess(
            query=request.query,
            requested_periods=request.requested_periods,
            candidates=page.candidates,
        )
        fast_path = len(page.candidates) <= INLINE_CANDIDATE_THRESHOLD and not page.next_page_token
        exec_mode = "pod_direct" if self._is_in_pod() else "shared_inline"
        status = "ready" if fast_path or not page.next_page_token else "partial_page"
        return PreparationResult(
            request_id=request.request_id,
            status=status,
            execution_mode=exec_mode,
            hosting_mode=hosting_mode,
            assessment=assessment,
            next_page_token=page.next_page_token,
            scanned_count=page.scanned_count,
            message=assessment.summary,
        )
