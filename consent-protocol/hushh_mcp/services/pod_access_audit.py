"""Pod-access audit — prove a privileged pod read is truly the owner, and receipt it.

The per-user pod holds exactly one standing authority: an HCT bound to
``(owner user_id, agent_id="personal_agent", scope=pkm.read)``. Whenever the pod
exercises that authority to read the owner's PKM (the "shared compute + storage"
read path), this guard asserts the caller is genuinely the registered owner of
**this** pod and writes a **visible** audit receipt into ``consent_audit`` — the
same ledger Nav narrates and the owner can inspect/revoke against.

Fail-closed by construction: any mismatch (wrong agent id, wrong scope, no
provisioned registry row, or a HusshID that does not belong to the caller)
**denies** and still records a ``POD_ACCESS_DENIED`` receipt, so an attempted
cross-user read is both blocked and auditable.

This composes primitives that already exist (the personal-agent registry lookup
and the consent-audit ledger); it introduces no new storage. It stays inert
behind ``PERSONAL_AGENT_ENABLED`` and does no DB work until called on a live pod
read path.
"""

from __future__ import annotations

import json
import logging
import time
from contextlib import nullcontext
from typing import Any, Literal, Optional, Protocol

from pydantic import BaseModel, ConfigDict, Field, ValidationError

from hushh_mcp.constants import ConsentScope
from hushh_mcp.runtime_settings import personal_agent_enabled
from hushh_mcp.services.personal_agent_grant_service import (
    PERSONAL_AGENT_ID,
    PersonalAgentDisabledError,
)

logger = logging.getLogger(__name__)

# Visible ledger actions (NOT internal — see ConsentDBService._is_internal_event:
# agent_id="personal_agent" + these actions stay owner-visible/Nav-narratable).
ACTION_ALLOWED = "POD_ACCESS_ALLOWED"
ACTION_DENIED = "POD_ACCESS_DENIED"

# Receipts for what the owner took back inside their private agent, reported on its
# heartbeat: ledger action, scope and the words the owner reads. The scopes are their
# own, so a receipt is never the newest event of a grant.
OWNER_RECEIPT_KIND = "owner_receipt"
_OWNER_RECEIPTS = {
    "memory_deleted": ("MEMORY_DELETED", "private_agent.memory", "Memory was deleted"),
    "reply_stopped": ("REPLY_STOPPED", "private_agent.reply", "A reply was stopped"),
    "device_removed": ("DEVICE_REMOVED", "private_agent.device", "A device's access was removed"),
}
OWNER_RECEIPT_ACTIONS = frozenset(action for action, _, _ in _OWNER_RECEIPTS.values())
_MAX_RECEIPTS_PER_BEAT = 32
#: The rest wait in the pod, so one pod cannot flood its owner's ledger.
_MAX_RECEIPTS_PER_DAY = 200
_DAY_MS = 86_400_000

# Registry status that means a real, live pod exists for this owner.
STATUS_PROVISIONED = "provisioned"


class _OwnerReceipt(BaseModel):
    """What a pod may report. Anything else it sends is dropped."""

    model_config = ConfigDict(strict=True)
    id: str = Field(pattern=r"^rcp_[0-9a-f]{32}$")
    event: Literal["memory_deleted", "reply_stopped", "device_removed"]
    atMs: int
    stepMayHaveFinished: bool = False


def _receipt_event(user_id: str, item: Any, now_ms: int) -> Optional[dict[str, Any]]:
    """One reported receipt as a ledger event, or None. Nothing the pod wrote is copied."""
    try:
        receipt = _OwnerReceipt.model_validate(item)
    except ValidationError:
        return None
    at_ms = receipt.atMs
    if at_ms < now_ms - 366 * _DAY_MS:
        return None
    action, scope, description = _OWNER_RECEIPTS[receipt.event]
    if receipt.stepMayHaveFinished:
        description += ", but a step may already have finished"
    return {
        "user_id": user_id,
        "agent_id": PERSONAL_AGENT_ID,
        "scope": scope,
        "action": action,
        # Not a request, so no request id: nothing can answer, count or remind about it.
        "token_id": receipt.id,
        "scope_description": description,
        # A pod clock that runs ahead must not date a receipt in the future.
        "metadata": {"audit_kind": OWNER_RECEIPT_KIND, "occurred_at_ms": min(at_ms, now_ms)},
    }


async def store_owner_receipts(user_id: str, receipts: Any) -> list[str]:
    """Write each receipt once. Returns the ids now in the ledger; the pod keeps the rest.

    ``user_id`` is the authenticated pod's registered owner, never the payload's.
    """
    from db.connection import get_pool  # noqa: PLC0415
    from hushh_mcp.services.consent_db import ConsentDBService  # noqa: PLC0415
    from hushh_mcp.services.consent_event_authority import append_event_receipt  # noqa: PLC0415

    now_ms = int(time.time() * 1000)
    reported = receipts[:_MAX_RECEIPTS_PER_BEAT] if isinstance(receipts, list) else []
    parsed = [_receipt_event(user_id, item, now_ms) for item in reported]
    events = {event["token_id"]: event for event in parsed if event is not None}
    if len(events) < len(reported):
        logger.warning("pod_owner_receipts.ignored count=%d", len(reported) - len(events))
    if not user_id or not events:
        return []
    ledger = ConsentDBService()
    pool = await get_pool()
    # One local process on SQLite, which has no advisory lock and one writer at a time.
    offline = pool.__class__.__module__.startswith("db.offline")
    stored: list[str] = []
    written: list[tuple[int, int, dict[str, Any]]] = []
    async with pool.acquire() as conn, nullcontext() if offline else conn.transaction():
        # Two deliveries at once must not both find a receipt missing. The second one
        # leaves at once instead of holding a connection; the pod offers again.
        if not offline and not await conn.fetchval(
            "SELECT pg_try_advisory_xact_lock(hashtextextended($1,0))", "owner-receipts:" + user_id
        ):
            return []
        today = await conn.fetchval(
            "SELECT COUNT(*) FROM consent_audit"
            " WHERE user_id=$1 AND scope LIKE 'private_agent.%' AND issued_at>$2",
            user_id,
            now_ms - _DAY_MS,
        )
        for receipt_id, event in events.items():
            if not await conn.fetchval(
                "SELECT 1 FROM consent_audit WHERE user_id=$1 AND token_id=$2", user_id, receipt_id
            ):
                if today + len(written) >= _MAX_RECEIPTS_PER_DAY:
                    continue
                event_id = await ledger.insert_event(**event, connection=None if offline else conn)
                issued_at = await conn.fetchval(
                    "SELECT issued_at FROM consent_audit WHERE id=$1", event_id
                )
                written.append((event_id, issued_at, event))
            stored.append(receipt_id)
    # An insert on its own connection adds itself to the hash chain, which is off by
    # default. The heartbeat's deadline can fall here and leave the chain without an
    # entry; the rows above are stored and the next beat settles them.
    for event_id, issued_at, event in [] if offline else written:
        await append_event_receipt(
            {**event, "metadata": json.dumps(event["metadata"])},
            issued_at=issued_at,
            event_id=event_id,
        )
    return stored


def _is_read_scope(scope: str) -> bool:
    """The pod's standing authority is a READ authority: pkm.read or any attr.*."""
    s = (scope or "").strip().lower()
    return s == ConsentScope.PKM_READ.value or s.startswith("attr.")


class PodAccessDenied(PermissionError):
    """The caller is not the verified owner of this pod (fail-closed)."""


class PodAccessUnavailable(RuntimeError):
    """Current pod ownership cannot be checked; this is not a consent denial."""


def _owner_binding_denials(row: Any, hushh_id: Optional[str]) -> list[str]:
    """One serving-owner policy for audited relays, pod turns and specialists."""
    if not isinstance(row, dict):
        return ["no_registry_row"]
    reasons: list[str] = []
    if isinstance(row.get("backend_metadata"), dict) and "erasure" in row["backend_metadata"]:
        reasons.append("erasure_reserved")
    if row.get("status") != STATUS_PROVISIONED:
        reasons.append("pod_not_provisioned")
    recorded = row.get("hushh_id")
    if not isinstance(recorded, str) or not recorded.strip():
        reasons.append("hushh_id_unavailable")
    elif hushh_id is not None and hushh_id != recorded:
        reasons.append("hushh_id_mismatch")
    return reasons


async def resolve_serving_owner_hushh_id(user_id: str, *, registry: Any = None) -> str:
    """Resolve current serving ownership after token validation; never cache it.

    Missing/inactive rows return no binding. Registry failure remains unavailable.
    This is an admission check, not an in-flight drain or incarnation proof.
    """
    if not isinstance(user_id, str) or not user_id.strip():
        return ""
    if registry is None:
        from hushh_mcp.services.personal_agent_registry_repo import (  # noqa: PLC0415
            PersonalAgentRegistryRepo,
        )

        registry = PersonalAgentRegistryRepo()
    try:
        row = await registry.get(user_id)
    except Exception as exc:  # noqa: BLE001 - never disclose database details
        logger.warning("pod_access.binding_unavailable err=%s", type(exc).__name__)
        raise PodAccessUnavailable("pod ownership unavailable") from None
    return "" if _owner_binding_denials(row, None) else row["hushh_id"]


class _Registry(Protocol):
    async def get(self, user_id: str) -> Optional[dict]: ...


class _Ledger(Protocol):
    async def insert_event(
        self,
        *,
        user_id: str,
        agent_id: str,
        scope: str,
        action: str,
        token_id: Optional[str] = ...,
        request_id: Optional[str] = ...,
        scope_description: Optional[str] = ...,
        expires_at: Optional[int] = ...,
        poll_timeout_at: Optional[int] = ...,
        metadata: Optional[dict] = ...,
    ) -> int: ...


class PodAccessAuditService:
    """Owner-verified, receipted gate in front of the pod's standing read path."""

    def __init__(self, *, registry: _Registry, ledger: Optional[_Ledger] = None) -> None:
        self._registry = registry
        self._ledger = ledger

    async def authorize_owner_read_with_row(
        self,
        *,
        user_id: str,
        agent_id: str,
        scope: str,
        hushh_id: Optional[str] = None,
        request_id: Optional[str] = None,
        ledger: Optional[_Ledger] = None,
    ) -> tuple[dict[str, Any], Optional[dict[str, Any]]]:
        """Verify ownership, write one receipt, and return ``(decision, registry_row)``."""
        if not personal_agent_enabled():
            raise PersonalAgentDisabledError(
                "pod access requested while PERSONAL_AGENT_ENABLED is off"
            )
        if not user_id:
            raise ValueError("user_id is required")

        # Normalize inputs so incidental whitespace can't accidentally deny a
        # legitimate owner (it never *grants* — the exact-match checks below still
        # hold); scope is normalized inside _is_read_scope.
        agent_id = (agent_id or "").strip()

        # A registry-read failure (DB blip) must fail CLOSED *and* be audited — a
        # denied access with no receipt would be a silent hole. Treat it as a deny
        # with an explicit reason rather than letting the exception escape unlogged.
        try:
            row = await self._registry.get(user_id)
        except Exception as exc:
            logger.warning("pod_access.registry_read_failed err=%s", type(exc).__name__)
            await self._receipt(
                user_id=user_id,
                scope=scope,
                allowed=False,
                reasons=["registry_unavailable"],
                hushh_id=hushh_id,
                request_id=request_id,
                ledger=ledger,
            )
            raise PodAccessDenied("registry_unavailable") from exc

        reasons: list[str] = []
        if agent_id != PERSONAL_AGENT_ID:
            # Only the pod's own agent identity holds the standing read authority.
            reasons.append("agent_id_not_pod")
        if not _is_read_scope(scope):
            reasons.append("scope_not_read")
        reasons.extend(_owner_binding_denials(row, hushh_id))

        allowed = not reasons
        resolved_hushh = row.get("hushh_id") if isinstance(row, dict) else None
        await self._receipt(
            user_id=user_id,
            scope=scope,
            allowed=allowed,
            reasons=reasons,
            hushh_id=hushh_id or resolved_hushh,
            request_id=request_id,
            ledger=ledger,
        )
        if not allowed:
            logger.warning("pod_access.denied reasons=%s", ",".join(reasons))
            raise PodAccessDenied(",".join(reasons) or "denied")
        logger.info("pod_access.allowed agent_id=%s scope=%s", agent_id, scope)
        return (
            {"authorized": True, "hushhId": resolved_hushh, "scope": scope},
            dict(row) if isinstance(row, dict) else None,
        )

    async def authorize_owner_read(
        self,
        *,
        user_id: str,
        agent_id: str,
        scope: str,
        hushh_id: Optional[str] = None,
        request_id: Optional[str] = None,
        ledger: Optional[_Ledger] = None,
    ) -> dict[str, Any]:
        """Verify the caller is THIS pod's owner, write a receipt, allow or deny.

        ``user_id``/``agent_id``/``scope`` come from an already-validated HCT (the
        caller validates the token's signature + revocation first; this guard adds
        the *ownership* check on top). ``hushh_id``, when provided, is checked
        against the registry row so a valid token for user A can never be used to
        read pod B.

        Returns ``{"authorized": True, "hushhId", "scope"}`` on success. Raises
        ``PodAccessDenied`` (fail-closed) on any mismatch — after recording a
        ``POD_ACCESS_DENIED`` receipt. Raises ``PersonalAgentDisabledError`` when
        the feature is off, and ``ValueError`` on missing ``user_id``.
        """
        decision, _ = await self.authorize_owner_read_with_row(
            user_id=user_id,
            agent_id=agent_id,
            scope=scope,
            hushh_id=hushh_id,
            request_id=request_id,
            ledger=ledger,
        )
        return decision

    async def _receipt(
        self,
        *,
        user_id: str,
        scope: str,
        allowed: bool,
        reasons: list[str],
        hushh_id: Optional[str],
        request_id: Optional[str],
        ledger: Optional[_Ledger],
    ) -> None:
        """Write the visible pod-access receipt. Best-effort: a ledger failure is
        logged but never converts an allow into a deny (the decision already
        stands) — the receipt is an audit record, not the gate itself."""
        sink = ledger or self._ledger
        if sink is None:
            from hushh_mcp.services.consent_db import ConsentDBService

            sink = ConsentDBService()
        try:
            await sink.insert_event(
                user_id=user_id,
                # Always attribute to the pod agent so the row is owner-visible.
                agent_id=PERSONAL_AGENT_ID,
                scope=scope or ConsentScope.PKM_READ.value,
                action=ACTION_ALLOWED if allowed else ACTION_DENIED,
                request_id=request_id,
                scope_description=(
                    "Personal agent pod access (owner-verified)"
                    if allowed
                    else "Personal agent pod access denied (fail-closed)"
                ),
                metadata={
                    "audit_kind": "personal_agent_pod_access",
                    "decision": "allow" if allowed else "deny",
                    "reasons": reasons,
                    "hushh_id": hushh_id,
                },
            )
        except Exception as exc:  # best-effort receipt
            logger.warning("pod_access.receipt_failed err=%s", type(exc).__name__)
