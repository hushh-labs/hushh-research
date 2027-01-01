"""Issue a bounded private Google sign-in receipt without changing existing access.

Only the Pod verifies and saves the new credential. Neither preparing a sign-in
nor receiving proof of its save authorizes removing a Google grant.
"""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import secrets
import time
from collections.abc import Callable
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import text

from hushh_mcp.services.google_connector_transition_store import (
    TransitionRefused,
    _registry,
    _state,
    pending_revocations,
    sign_in_receipt,
    write_sign_in_receipt,
)
from hushh_mcp.services.pod_request_signing import VerifiedPod

COMPLETE_PATH = "/api/one/google/connect/transition/complete"
_TTL_MS = 10 * 60 * 1000


class TransitionReceipt(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    id: str = Field(pattern=r"^gct_[a-f0-9]{32}$")
    nonce: str = Field(pattern=r"^[A-Za-z0-9_-]{43}$", repr=False)


class TransitionMutation(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    # Required in both directions. An old hub rejects the extra field, even
    # on a saved credential retry that goes straight to completion.
    connectFirst: bool
    operation: Literal["admit", "complete"]
    transition: TransitionReceipt
    connectorId: Literal["gmail", "calendar", "drive", "contacts"]
    credentialId: str = Field(pattern=r"^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$")
    clientProfile: Literal["hussh_ios", "hussh_android", "hussh_web", "hussh_uat_mail_web"]
    podKeyId: str = Field(min_length=1, max_length=128)
    issuedAtMs: int = Field(ge=1)
    epoch: int = Field(ge=0)


def _check_disconnect(row: dict, now: int) -> None:
    """Sign-in cannot complete or consume an explicit disconnect's recovery claim."""
    legacy = _state(row)
    claims = pending_revocations(row)
    if (legacy.get("phase") == "preparing" and legacy.get("expiresAtMs", 0) > now) or any(
        claim["phase"] == "pending" and claim["expiresAtMs"] > now for claim in claims.values()
    ):
        raise TransitionRefused("GOOGLE_TRANSITION_BUSY")
    if claims:
        raise TransitionRefused("GOOGLE_TRANSITION_PROVIDER_UNCONFIRMED", 503)


class GoogleConnectorTransitionService:
    def __init__(self, db: Any = None, *, clock: Callable[[], float] = time.time) -> None:
        self._db, self._clock = db, clock

    @property
    def db(self) -> Any:
        if self._db is None:
            from db.db_client import get_db  # noqa: PLC0415

            self._db = get_db()
        return self._db

    def _begin(self, owner: str, profile: str) -> dict:
        from hushh_mcp.services.pod_google_oauth import (  # noqa: PLC0415
            GoogleOAuthError,
            native_client_id,
            validate_native_client,
        )

        client_id = native_client_id(profile)
        if not client_id:
            raise TransitionRefused("CLIENT_PROFILE_UNSUPPORTED", 422)
        try:
            validate_native_client(profile, client_id)
        except GoogleOAuthError:
            raise TransitionRefused("CLIENT_PROFILE_UNSUPPORTED", 422) from None
        with self.db.engine.begin() as connection:
            row = _registry(connection, owner, profile)
            now = int(self._clock() * 1000)
            _check_disconnect(row, now)
            receipt = TransitionReceipt(
                id="gct_" + secrets.token_hex(16), nonce=secrets.token_urlsafe(32)
            )
            state = {
                "id": receipt.id,
                "nonceHash": hashlib.sha256(receipt.nonce.encode()).hexdigest(),
                "phase": "ready",
                "profile": profile,
                "podKeyId": row["pod_key_id"],
                "signingKeyId": row["pod_signing_key_id"],
                "target": row["deployment_target"],
                "epoch": row.get("placement_epoch", 0) or 0,
                "preparedAtMs": now,
                "expiresAtMs": now + _TTL_MS,
            }
            write_sign_in_receipt(connection, owner, state)
        return {"status": "ready", "transition": receipt.model_dump()}

    async def prepare(self, *, owner: str, profile: str, confirmed: bool = False) -> dict:
        # Older clients can submit either value. Neither grants cleanup authority.
        return await asyncio.to_thread(self._begin, owner, profile)

    def _mutation(self, principal: VerifiedPod, body: TransitionMutation) -> dict:
        with self.db.engine.begin() as connection:
            observed = (
                connection.execute(
                    text("SELECT user_id FROM personal_agent_registry WHERE hushh_id=:hushh"),
                    {"hushh": principal.hushh_id},
                )
                .mappings()
                .first()
            )
            if not observed:
                raise TransitionRefused("GOOGLE_TRANSITION_POD_MISMATCH", 403)
            owner = observed["user_id"]
            row = _registry(connection, owner, body.clientProfile)
            now = int(self._clock() * 1000)
            _check_disconnect(row, now)
            state = sign_in_receipt(row)
            if not state:
                raise TransitionRefused("GOOGLE_TRANSITION_EXPIRED")
            _validate_mutation(principal, body, row, state, now)
            return _apply_mutation(connection, owner, state, body, now)

    async def mutate(self, principal: VerifiedPod, body: TransitionMutation) -> dict:
        return dict(await asyncio.to_thread(self._mutation, principal, body))


def _validate_mutation(
    principal: VerifiedPod, body: TransitionMutation, row: dict, state: dict, now: int
) -> None:
    from hushh_mcp.services.pod_connector_credential_seal import (  # noqa: PLC0415
        HOSTED_WEB_GOOGLE_CONNECTORS,
    )
    from hushh_mcp.services.pod_placement_fence import row_epoch  # noqa: PLC0415

    if (
        not body.connectFirst
        or (body.clientProfile == "hussh_uat_mail_web" and body.connectorId != "gmail")
        or (
            body.clientProfile == "hussh_web"
            and body.connectorId not in HOSTED_WEB_GOOGLE_CONNECTORS
        )
        or not principal.signed
        or principal.standby
        or row.get("hushh_id") != principal.hushh_id
        or row["pod_signing_key_id"] != principal.key_id
        or row["pod_key_id"] != body.podKeyId
        or state.get("target") != row["deployment_target"]
        or state.get("signingKeyId") != principal.key_id
        or state.get("podKeyId") != body.podKeyId
        or body.epoch != row_epoch(row)
        or state.get("epoch") != body.epoch
    ):
        raise TransitionRefused("GOOGLE_TRANSITION_POD_MISMATCH", 403)
    valid = (
        state.get("id") == body.transition.id
        and state.get("profile") == body.clientProfile
        and hmac.compare_digest(
            str(state.get("nonceHash") or ""),
            hashlib.sha256(body.transition.nonce.encode()).hexdigest(),
        )
    )
    if not valid or state.get("expiresAtMs", 0) <= now:
        raise TransitionRefused("GOOGLE_TRANSITION_EXPIRED")
    if not (
        state["preparedAtMs"] <= body.issuedAtMs < state["expiresAtMs"]
        and body.issuedAtMs <= now + 30_000
    ):
        raise TransitionRefused("GOOGLE_TRANSITION_STALE_CREDENTIAL")


def _apply_mutation(
    connection: Any, owner: str, state: dict, body: TransitionMutation, now: int
) -> dict:
    binding = {
        "credentialId": body.credentialId,
        "connectorId": body.connectorId,
        "issuedAtMs": body.issuedAtMs,
    }
    if (
        state.get("phase") == "completed"
        and state.get("binding") == binding
        and body.operation == "complete"
    ):
        return {"status": "completed"}
    if body.operation == "admit":
        if state.get("phase") == "ready" and "binding" not in state:
            state.update(phase="authorizing", binding=binding)
            write_sign_in_receipt(connection, owner, state)
        elif state.get("phase") != "authorizing" or state.get("binding") != binding:
            raise TransitionRefused("GOOGLE_TRANSITION_ALREADY_ADMITTED")
        return {
            "status": "admitted",
            "preparedAtMs": state["preparedAtMs"],
            "expiresAtMs": state["expiresAtMs"],
        }
    if state.get("phase") != "authorizing" or state.get("binding") != binding:
        raise TransitionRefused("GOOGLE_TRANSITION_NOT_ADMITTED")
    # The Pod has checked its saved login. No Hub credential is identified
    # by this receipt, and other services may rely on that same Google grant.
    state.update(phase="completed", completedAtMs=now)
    write_sign_in_receipt(connection, owner, state)
    return {"status": "completed"}


_SERVICE: GoogleConnectorTransitionService | None = None


def get_google_connector_transition_service() -> GoogleConnectorTransitionService:
    global _SERVICE
    if _SERVICE is None:
        _SERVICE = GoogleConnectorTransitionService()
    return _SERVICE


async def pod_transition(
    operation: Literal["admit", "complete"],
    receipt: Any,
    opened: Any,
    *,
    pod_key_id: str,
    client: Any = None,
) -> dict:
    """Only metadata uses the signed control plane; no OAuth code or token goes there."""
    from hushh_mcp.services.pod_hub_client import (  # noqa: PLC0415
        PodHubClient,
        _resolve_request_signing_epoch,
    )

    try:
        body = TransitionMutation(
            connectFirst=True,
            operation=operation,
            transition=TransitionReceipt.model_validate(receipt),
            connectorId=opened.connector_id,
            credentialId=opened.credential_id,
            clientProfile=opened.client_profile,
            podKeyId=pod_key_id,
            issuedAtMs=opened.issued_at_ms,
            # Pooled pods can have an Edge lease epoch without a durable role.
            # Use the same placement authority as the signed request headers.
            epoch=await asyncio.to_thread(_resolve_request_signing_epoch, COMPLETE_PATH) or 0,
        )
        response = await asyncio.to_thread(
            (client or PodHubClient()).post, COMPLETE_PATH, json=body.model_dump()
        )
        payload = response.json() if response.status_code == 200 else {}
        expected = "admitted" if operation == "admit" else "completed"
        if not isinstance(payload, dict) or payload.get("status") != expected:
            raise ValueError
        if operation == "admit":
            if (
                set(payload) != {"status", "preparedAtMs", "expiresAtMs"}
                or any(
                    type(payload[k]) is not int or payload[k] <= 0
                    for k in ("preparedAtMs", "expiresAtMs")
                )
                or not payload["preparedAtMs"] <= body.issuedAtMs < payload["expiresAtMs"]
            ):
                raise ValueError
        elif set(payload) != {"status"}:
            raise ValueError
        return payload
    except Exception:  # noqa: BLE001 - receipt or transport diagnostics reveal nothing
        raise TransitionRefused("GOOGLE_TRANSITION_UNAVAILABLE", 503) from None
