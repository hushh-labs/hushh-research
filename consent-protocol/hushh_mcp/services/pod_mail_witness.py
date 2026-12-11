"""Owner-pod transport and durable courier for independently signed Mail receipts.

This courier cannot create completion evidence. It only retries an immutable
Sentinel-signed packet; it never retries Google's send operation.
"""

from __future__ import annotations

import os
from typing import Any
from urllib.parse import urlsplit

import httpx

from hushh_mcp.operons.referral_scoring.mail_witness import (
    HUB_ORIGIN,
    HUB_PATH,
    SEND_PATH,
    MailWitnessRefused,
    validate_intent,
)


async def send(*, owner: str, proposal_id: str, proposal: dict, token: str, proof: dict) -> dict:
    from hushh_mcp.services.pod_google_oauth import _sentinel_gateway_auth

    intent = validate_intent(proof.get("intent"))
    if (
        os.getenv("HUSHH_DEPLOY_ENV") != "uat"
        or intent["owner_id"] != owner
        or intent["proposal_id"] != proposal_id
        or proposal.get("action") != "send_email"
        or set(proposal) != {"action", "draft", "google_sub", "credential_id", "sender_email"}
    ):
        raise MailWitnessRefused("MAIL_WITNESS_REVIEW_CHANGED", 403)
    base, surrogate = _sentinel_gateway_auth()
    parsed = urlsplit(base)
    if (
        parsed.hostname != "sentinel-egress-proxy.hussh-sandbox-system.svc.cluster.local"
        or parsed.port != 8082
        or parsed.scheme != "http"
        or parsed.path not in {"", "/"}
        or parsed.username
        or parsed.password
        or parsed.query
        or parsed.fragment
        or not surrogate
    ):
        raise MailWitnessRefused("MAIL_WITNESS_UNAVAILABLE", 503)
    payload = {
        "draft": proposal["draft"],
        "google_sub": proposal["google_sub"],
        "sender_email": proposal["sender_email"],
        "credential_id": proposal["credential_id"],
        "access_token": token,
        "proof": proof,
    }
    from opentelemetry.instrumentation.utils import suppress_instrumentation

    with suppress_instrumentation():
        async with httpx.AsyncClient(timeout=35, trust_env=False, follow_redirects=False) as client:
            response = await client.post(
                base + SEND_PATH, headers={"Authorization": f"Bearer {surrogate}"}, json=payload
            )
    if response.status_code != 200:
        raise MailWitnessRefused("MAIL_WITNESS_SEND_OUTCOME_UNKNOWN", 502)
    value = response.json()
    if (
        not isinstance(value, dict)
        or value.get("status") not in {"sent", "not_sent", "outcome_unknown"}
        or not isinstance(value.get("witness_receipt"), dict)
    ):
        raise MailWitnessRefused("MAIL_WITNESS_SEND_OUTCOME_UNKNOWN", 502)
    return {**value, "action": "send_email"}


async def courier(store: Any = None) -> int:
    if os.getenv("HUSHH_DEPLOY_ENV") != "uat":
        return 0
    from hushh_mcp.services.pod_action_proposals import pod_action_proposals

    store = store if store is not None else pod_action_proposals()
    delivered = 0
    async with httpx.AsyncClient(timeout=5, trust_env=False, follow_redirects=False) as client:
        for proposal_id, receipt in await store.pending_mail_witness_receipts():
            try:
                response = await client.post(HUB_ORIGIN + HUB_PATH + "/receipts", json=receipt)
                if response.status_code != 200 or response.json().get("status") not in {
                    "accepted",
                    "failed",
                    "uncertain",
                }:
                    continue
                await store.ack_mail_witness_receipt(proposal_id=proposal_id)
                delivered += 1
            except (httpx.HTTPError, ValueError):
                continue
    return delivered
