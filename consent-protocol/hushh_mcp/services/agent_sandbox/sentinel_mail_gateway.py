"""The isolated executor, not the owner pod, witnesses Google's send response.

The hub sees only commitments and signed terminal metadata. Mail and a short-
lived provider credential stay in this executor's memory and Google's TLS call.
"""

from __future__ import annotations

import base64
import json
import os
import time
from typing import Any

from hushh_mcp.operons.referral_scoring.mail_witness import (
    HUB_ORIGIN,
    HUB_PATH,
    MailWitnessRefused,
    account_hash,
    public_receipt_key,
    receipt_signer,
    request_commitment,
    sign_outcome,
    sign_receipt,
    validate_intent,
)

GOOGLE_SEND = "https://gmail.googleapis.com/gmail/v1/users/me/messages/send"
GOOGLE_IDENTITY = "https://openidconnect.googleapis.com/v1/userinfo"


def workload_token() -> str:
    # This runs in Sentinel's workload, never in the untrusted owner sandbox.
    from google.auth.transport.requests import Request
    from google.oauth2.id_token import fetch_id_token

    request = Request()

    def bounded(*args, **kwargs):
        kwargs["timeout"] = 4
        return request(*args, **kwargs)

    return fetch_id_token(bounded, HUB_ORIGIN)


class SentinelMailGateway:
    def __init__(
        self,
        *,
        root_key: bytes,
        transport: Any,
        token_provider: Any = workload_token,
        clock: Any = time.time,
    ):
        self._signer = receipt_signer(root_key)
        self._transport = transport
        self._token_provider = token_provider
        self._clock = clock

    def public_key(self) -> dict[str, str]:
        return public_receipt_key(self._signer)

    def send(self, *, grant: Any, request: dict[str, Any], reauthorize: Any) -> dict[str, Any]:
        if set(request) != {
            "draft",
            "google_sub",
            "sender_email",
            "credential_id",
            "access_token",
            "proof",
        }:
            raise MailWitnessRefused("MAIL_WITNESS_REQUEST_INVALID", 422)
        proof = request["proof"]
        if not isinstance(proof, dict) or set(proof) != {"intent", "signature", "review_salt"}:
            raise MailWitnessRefused("MAIL_WITNESS_CONFIRMATION_INVALID", 422)
        intent = validate_intent(proof["intent"], now=int(self._clock()))
        if grant.owner_id != intent["hushh_id"] or grant.lease_id != intent["lease_id"]:
            raise MailWitnessRefused("MAIL_WITNESS_PLACEMENT_MISMATCH", 403)
        if self.public_key()["key_id"] != intent["witness_key_id"]:
            raise MailWitnessRefused("MAIL_WITNESS_SIGNER_CHANGED", 403)
        from hushh_mcp.services.gmail_delivery_service import _message_for, normalize_draft

        draft = normalize_draft(request["draft"])
        normalized = json.loads(draft.canonical_json())
        if (
            request_commitment(
                normalized,
                subject=request["google_sub"],
                sender_email=request["sender_email"],
                credential_id=request["credential_id"],
                review_salt=proof["review_salt"],
            )
            != intent["request_digest"]
        ):
            raise MailWitnessRefused("MAIL_WITNESS_REVIEW_CHANGED", 403)
        if (
            account_hash(request["google_sub"]) != intent["account_hash"]
            or request["credential_id"] != intent["credential_id"]
        ):
            raise MailWitnessRefused("MAIL_WITNESS_ACCOUNT_CHANGED", 403)
        token = request["access_token"]
        if (
            not isinstance(token, str)
            or not 1 <= len(token) <= 8192
            or "\r" in token
            or "\n" in token
        ):
            raise MailWitnessRefused("MAIL_WITNESS_ACCOUNT_INVALID", 422)
        auth = {"Authorization": f"Bearer {token}"}
        # The reservation is durable and shared by every Sentinel replica. A
        # lost/ambiguous claim response never authorizes a second send.
        hub_headers = {
            "Authorization": f"Bearer {self._token_provider()}",
            "Content-Type": "application/json",
        }
        status, _, raw = self._transport(
            HUB_ORIGIN + HUB_PATH + "/claim",
            "POST",
            hub_headers,
            json.dumps({"intent": proof["intent"], "signature": proof["signature"]}).encode(),
        )
        claim = json.loads(raw) if status == 200 else {}
        if not isinstance(claim, dict) or claim.get("status") not in {"claimed", "accepted"}:
            raise MailWitnessRefused("MAIL_WITNESS_CLAIM_REFUSED", 409)
        if claim["status"] == "accepted":
            receipt = sign_receipt(
                self._signer,
                intent,
                message_id=claim["message_id"],
                subject=request["google_sub"],
                completed_at_ms=claim["completed_at_ms"],
            )
            return {"status": "sent", "message_id": claim["message_id"], "witness_receipt": receipt}

        provider_started = False
        try:
            status, _, raw = self._transport(GOOGLE_IDENTITY, "GET", auth, b"")
            identity = json.loads(raw) if status == 200 else {}
            if (
                not isinstance(identity, dict)
                or identity.get("sub") != request["google_sub"]
                or identity.get("email_verified") is not True
                or str(identity.get("email") or "").lower()
                != request["sender_email"].strip().lower()
            ):
                raise MailWitnessRefused("MAIL_WITNESS_ACCOUNT_CHANGED", 403)
            fresh = reauthorize()
            if fresh.owner_id != grant.owner_id or fresh.lease_id != intent["lease_id"]:
                raise MailWitnessRefused("MAIL_WITNESS_PLACEMENT_MISMATCH", 403)
            validate_intent(intent, now=int(self._clock()))
            raw_mail = base64.urlsafe_b64encode(_message_for(draft).as_bytes()).decode("ascii")
            body = json.dumps({"raw": raw_mail}).encode()
            provider_started = True
            status, _, raw = self._transport(
                GOOGLE_SEND, "POST", {**auth, "Content-Type": "application/json"}, body
            )
            if status != 200:
                raise MailWitnessRefused("MAIL_WITNESS_SEND_OUTCOME_UNKNOWN", 502)
            response = json.loads(raw)
            if not isinstance(response, dict):
                raise MailWitnessRefused("MAIL_WITNESS_PROVIDER_RESPONSE_INVALID", 502)
            receipt = sign_receipt(
                self._signer,
                intent,
                message_id=response.get("id"),
                subject=request["google_sub"],
                completed_at_ms=int(self._clock() * 1000),
            )
            result = {"status": "sent", "message_id": response["id"], "witness_receipt": receipt}
        except Exception:  # noqa: BLE001 - terminal non-success can never award points
            state = "outcome_unknown" if provider_started else "not_sent"
            receipt = sign_outcome(
                self._signer, intent, state=state, completed_at_ms=int(self._clock() * 1000)
            )
            result = {"status": state, "witness_receipt": receipt}
        # This is a delivery optimization. The independently signed packet is
        # returned for the owner's durable courier if the hub is unavailable.
        try:
            self._transport(
                HUB_ORIGIN + HUB_PATH + "/receipts",
                "POST",
                {"Content-Type": "application/json"},
                json.dumps(receipt).encode(),
            )
        except (OSError, TimeoutError):
            pass
        return result


def configured_gateway(runtime: Any) -> SentinelMailGateway:
    if str(os.getenv("SENTINEL_PRIVATE_MAIL_UAT_ENABLED") or "").lower() != "true":
        raise MailWitnessRefused("MAIL_WITNESS_UNAVAILABLE", 404)
    return SentinelMailGateway(root_key=runtime._hmac_key, transport=runtime._upstream)
