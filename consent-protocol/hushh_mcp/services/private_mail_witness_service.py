"""Current owner authority and independent Mail-receipt admission, UAT only."""

from __future__ import annotations

import asyncio
import os
import secrets
import time
from datetime import datetime, timezone
from typing import Any
from uuid import UUID, uuid4

from hushh_mcp.operons.referral_scoring.mail_witness import (
    HASH,
    KIND,
    OUTCOME_KIND,
    PROPOSAL,
    PURPOSE,
    MailWitnessRefused,
    validate_intent,
    verify_outcome,
    verify_receipt,
)
from hushh_mcp.services import private_mail_witness_store as store


def require_uat() -> None:
    if str(os.getenv("HUSHH_DEPLOY_ENV") or os.getenv("ENVIRONMENT") or "").lower() != "uat":
        raise MailWitnessRefused("MAIL_WITNESS_UNAVAILABLE", 404)


async def _current(owner: str, device_id: str) -> dict[str, Any]:
    import httpx

    from hushh_mcp.services.agent_sandbox.edge_mail_lease import sign
    from hushh_mcp.services.pooled_sandbox_cutover import _identity_master_seed

    current = await asyncio.to_thread(store.current, owner, device_id)
    # Read the real lease through a purpose-separated, read-only control-plane
    # credential already held outside the owner pod. Never trust a pod lease ID.
    headers = sign(_identity_master_seed(), current["hushh_id"])
    url = (
        "https://sandbox-edge-gateway-f2gsa4kfsq-uc.a.run.app/internal/leases/"
        + current["hushh_id"]
    )
    try:
        async with httpx.AsyncClient(timeout=4, trust_env=False, follow_redirects=False) as client:
            response = await client.get(url, headers=headers)
        if response.status_code not in {200, 404}:
            raise MailWitnessRefused("MAIL_WITNESS_LEASE_UNAVAILABLE", 503)
        lease = response.json() if response.status_code == 200 else {}
    except (httpx.HTTPError, ValueError):
        raise MailWitnessRefused("MAIL_WITNESS_LEASE_UNAVAILABLE", 503) from None
    if (
        not isinstance(lease, dict)
        or lease.get("hushh_id") != current["hushh_id"]
        or lease.get("pod_key_id") != current["pod_key_id"]
        or not isinstance(lease.get("lease_id"), str)
        or not 1 <= len(lease["lease_id"]) <= 128
    ):
        raise MailWitnessRefused("MAIL_WITNESS_LEASE_CHANGED", 403)
    return {**current, "lease_id": lease["lease_id"]}


async def _verify_current(intent: dict[str, Any]) -> dict[str, Any]:
    current = await _current(intent["owner_id"], intent["device_id"])
    if any(current[k] != intent[k] for k in current if k != "public_key"):
        raise MailWitnessRefused("MAIL_WITNESS_AUTHORITY_CHANGED", 403)
    return current


async def prepare(
    owner: str,
    *,
    device_id: str,
    proposal_id: str,
    request_digest: str,
    account_hash: str,
    credential_id: str,
) -> dict[str, Any]:
    require_uat()
    optin = await asyncio.to_thread(store.policy, owner)
    if not optin:
        return {"enabled": False}
    if (
        not HASH.fullmatch(request_digest)
        or not HASH.fullmatch(account_hash)
        or not PROPOSAL.fullmatch(proposal_id)
    ):
        raise MailWitnessRefused("MAIL_WITNESS_REVIEW_INVALID", 422)
    if not isinstance(credential_id, str) or not 1 <= len(credential_id) <= 256:
        raise MailWitnessRefused("MAIL_WITNESS_ACCOUNT_INVALID", 422)
    current = await _current(owner, device_id)
    intent = {
        "kind": KIND,
        "purpose": PURPOSE,
        "environment": "uat",
        "owner_id": owner,
        "operation_id": str(uuid4()),
        "proposal_id": proposal_id,
        "request_digest": request_digest,
        "account_hash": account_hash,
        "credential_id": credential_id,
        "nonce": secrets.token_urlsafe(32),
        "expires_at": min(int(time.time()) + 90, int(optin["expires_at"].timestamp())),
        "witness_key_id": optin["witness_key_id"],
        "lease_id": optin["lease_id"],
        **{k: v for k, v in current.items() if k != "public_key"},
    }
    if (
        current["placement_epoch"] != optin["placement_epoch"]
        or current["lease_id"] != optin["lease_id"]
    ):
        raise MailWitnessRefused("MAIL_WITNESS_AUTHORITY_CHANGED", 403)
    saved = await asyncio.to_thread(store.prepare, intent)
    validate_intent(saved, now=int(time.time()))
    return {"enabled": True, "intent": saved}


async def claim(intent: dict[str, Any], signature: str, *, witness_email: str) -> dict[str, Any]:
    require_uat()
    validate_intent(intent, now=int(time.time()))
    await _verify_current(intent)
    optin = await asyncio.to_thread(store.policy, intent["owner_id"])
    if (
        not optin
        or optin["witness_email"] != witness_email
        or optin["witness_key_id"] != intent["witness_key_id"]
    ):
        raise MailWitnessRefused("MAIL_WITNESS_IDENTITY_REFUSED", 403)
    return await asyncio.to_thread(store.claim, intent, witness_email, signature)


async def admit_receipt(receipt: dict[str, Any]) -> dict[str, Any]:
    # The external producer signature is the authentication. A pod may courier
    # this immutable packet, but it cannot mint or modify a valid packet.
    require_uat()
    intent = validate_intent(receipt.get("intent"))
    UUID(intent["operation_id"])
    optin = await asyncio.to_thread(store.policy, intent["owner_id"], include_withdrawn=True)
    if not optin:
        raise MailWitnessRefused("MAIL_WITNESS_NOT_OPTED_IN", 403)
    failure = receipt.get("kind") == OUTCOME_KIND
    verified = (verify_outcome if failure else verify_receipt)(
        receipt, public_key=optin["witness_public_key"]
    )
    try:
        await _verify_current(intent)
        allow_award = True
    except MailWitnessRefused as exc:
        if exc.status >= 500:
            raise
        # A valid external receipt may drain a previously admitted send after
        # withdrawal, but cannot earn points under withdrawn/stale authority.
        allow_award = False
    completed_at = datetime.fromtimestamp(verified["completed_at_ms"] / 1000, timezone.utc)
    return await asyncio.to_thread(
        store.complete,
        intent,
        optin["witness_email"],
        state=("failed" if verified["state"] == "not_sent" else "uncertain")
        if failure
        else "accepted",
        message_id=None if failure else verified["message_id"],
        effect_key=None if failure else verified["effect_key"],
        completed_at=completed_at,
        allow_award=allow_award,
    )


async def cancel(owner: str) -> dict[str, Any]:
    require_uat()
    pending = await asyncio.to_thread(store.cancel_pending, owner)
    return {"revoked": True, "cancelled": pending == 0, "pending_sends": pending}
