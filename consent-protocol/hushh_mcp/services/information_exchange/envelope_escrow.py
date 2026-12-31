# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Single-Allow zero-knowledge envelope escrow & Stripe-webhook auto-release.

On owner Allow ($0 or integer cents), seals frozen answers, PKM slices, or PDF
snapshots under the recipient's X25519-AES256-GCM key with exact source digests
and expiry. $0 releases immediately; >$0 holds ciphertext in escrow and releases
atomically inside scope_commerce's Stripe settlement transaction with zero second
owner action. Historical payment and document_delivery tables remain untouched.
"""

from __future__ import annotations

import json
import logging
import uuid
from datetime import UTC, datetime, timedelta
from typing import Any

from hushh_mcp.services.connection_graph_service import lock_connection_graph_users_async

from .contracts import (
    EnvelopeAllowRequest,
    ExchangeError,
    canonical_digest,
    is_information_exchange_enabled,
)
from .secret_share_connections import require_active_connection

logger = logging.getLogger(__name__)


def _now() -> datetime:
    return datetime.now(UTC)


def _commitment_payload(
    owner_user_id: str, req: EnvelopeAllowRequest, expires_at: datetime
) -> dict[str, Any]:
    return {
        "version": 1,
        "request_id": req.request_id,
        "owner_user_id": owner_user_id,
        "recipient_user_id": req.recipient_user_id,
        "exchange_kind": req.exchange_kind,
        "scope": req.scope,
        "amount_cents": req.amount_cents,
        "currency": req.currency,
        "recipient_key_id": req.recipient_key_id,
        "recipient_key_fingerprint": req.recipient_key_fingerprint,
        "wrapping_alg": req.wrapping_alg,
        "view_only": req.view_only,
        "expires_at": expires_at.isoformat(),
        "artifacts": sorted(
            [
                {
                    "artifact_id": art.artifact_id,
                    "ciphertext_sha256": art.ciphertext_sha256,
                    "source_sha256": art.source_sha256,
                    "plaintext_bytes": art.plaintext_bytes,
                }
                for art in req.artifacts
            ],
            key=lambda item: item["artifact_id"],
        ),
    }


def _serialize_envelope_row(row: dict[str, Any], *, include_sealed_payload: bool) -> dict[str, Any]:
    artifacts_raw = row.get("artifacts_json")
    artifacts = (
        json.loads(artifacts_raw) if isinstance(artifacts_raw, str) else (artifacts_raw or [])
    )
    base: dict[str, Any] = {
        "envelope_id": str(row["envelope_id"]),
        "request_id": str(row["request_id"]),
        "owner_user_id": str(row["owner_user_id"]),
        "recipient_user_id": str(row["recipient_user_id"]),
        "exchange_kind": str(row["exchange_kind"]),
        "scope": str(row["scope"]),
        "status": str(row["status"]),
        "amount_cents": int(row["amount_cents"]),
        "currency": str(row["currency"]),
        "commitment_digest": str(row["commitment_digest"]),
        "recipient_key_id": str(row["recipient_key_id"]),
        "recipient_key_fingerprint": str(row["recipient_key_fingerprint"]),
        "wrapping_alg": str(row["wrapping_alg"]),
        "view_only": bool(row.get("view_only", False)),
        "purchase_id": row.get("purchase_id"),
        "funding_id": row.get("funding_id"),
        "payment_event_id": row.get("payment_event_id"),
        "created_at": row["created_at"].isoformat()
        if isinstance(row.get("created_at"), datetime)
        else row.get("created_at"),
        "expires_at": row["expires_at"].isoformat()
        if isinstance(row.get("expires_at"), datetime)
        else row.get("expires_at"),
        "released_at": row["released_at"].isoformat()
        if isinstance(row.get("released_at"), datetime)
        else row.get("released_at"),
        "revoked_at": row["revoked_at"].isoformat()
        if isinstance(row.get("revoked_at"), datetime)
        else row.get("revoked_at"),
        "artifact_count": len(artifacts),
    }
    if include_sealed_payload:
        base["wrapped_key_b64"] = str(row["wrapped_key_b64"])
        base["artifacts"] = artifacts
    return base


class EnvelopeEscrowService:
    """Postgres-backed zero-knowledge escrow & automatic payment-settlement release."""

    def __init__(self, *, pool_getter: Any = None) -> None:
        self._pool_getter = pool_getter

    async def _get_pool(self) -> Any:
        if self._pool_getter is not None:
            pool = self._pool_getter()
            return await pool if hasattr(pool, "__await__") else pool
        from db.connection import get_pool

        return await get_pool()

    async def allow_and_seal(
        self,
        *,
        owner_user_id: str,
        payload: EnvelopeAllowRequest,
        conn: Any = None,
    ) -> dict[str, Any]:
        """Single-Allow seal: $0 releases immediately; >$0 escrows until Stripe webhook settles."""
        if not is_information_exchange_enabled():
            raise ExchangeError("information_exchange_disabled", status=503)
        if owner_user_id == payload.recipient_user_id:
            raise ExchangeError("self_exchange_refused", status=400)

        now = _now()
        expires_at = now + timedelta(hours=payload.expires_in_hours)
        commitment = canonical_digest(_commitment_payload(owner_user_id, payload, expires_at))
        status = "released" if payload.amount_cents == 0 else "escrowed"
        released_at = now if status == "released" else None
        envelope_id = f"ie_{uuid.uuid4().hex[:24]}"
        sealed_artifacts = [art.model_dump(mode="json") for art in payload.artifacts]

        async def _op(c: Any) -> dict[str, Any]:
            await lock_connection_graph_users_async(
                c, user_ids=(owner_user_id, payload.recipient_user_id)
            )
            await c.execute(
                "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
                f"ie-request:{owner_user_id}:{payload.request_id}",
            )
            existing = await c.fetchrow(
                "SELECT * FROM information_exchange_envelopes WHERE owner_user_id=$1 AND request_id=$2",
                owner_user_id,
                payload.request_id,
            )
            if existing is not None:
                row = dict(existing)
                # A retry cannot renew the lease. Verify the original commitment
                # and the sealed fields that version 1 does not cover.
                original_expiry = row["created_at"] + timedelta(hours=payload.expires_in_hours)
                original_terms = _commitment_payload(owner_user_id, payload, original_expiry)
                artifacts = row["artifacts_json"]
                if isinstance(artifacts, str):
                    artifacts = json.loads(artifacts)
                if (
                    row["commitment_digest"] != canonical_digest(original_terms)
                    or row["expires_at"] != original_expiry
                    or row["purchase_id"] != payload.purchase_id
                    or row["funding_id"] != payload.funding_id
                    or row["wrapped_key_b64"] != payload.wrapped_key_b64
                    or artifacts != sealed_artifacts
                ):
                    raise ExchangeError("envelope_already_sealed_with_different_terms", status=409)
                if row["status"] in {"escrowed", "released"} and row["expires_at"] <= _now():
                    row["status"] = "expired"
                return _serialize_envelope_row(row, include_sealed_payload=False)

            await require_active_connection(
                c,
                owner_user_id,
                payload.recipient_user_id,
                error_code="envelope_connection_required",
            )
            inserted = await c.fetchrow(
                """INSERT INTO information_exchange_envelopes (
                    envelope_id, request_id, owner_user_id, recipient_user_id,
                    exchange_kind, scope, status, amount_cents, currency,
                    commitment_digest, recipient_key_id, recipient_key_fingerprint,
                    wrapping_alg, wrapped_key_b64, artifacts_json,
                    purchase_id, funding_id, view_only,
                    created_at, expires_at, released_at
                ) VALUES (
                    $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb,$16,$17,$18,$19,$20,$21
                ) RETURNING *""",
                envelope_id,
                payload.request_id,
                owner_user_id,
                payload.recipient_user_id,
                payload.exchange_kind,
                payload.scope,
                status,
                payload.amount_cents,
                payload.currency,
                commitment,
                payload.recipient_key_id,
                payload.recipient_key_fingerprint,
                payload.wrapping_alg,
                payload.wrapped_key_b64,
                json.dumps(sealed_artifacts),
                payload.purchase_id,
                payload.funding_id,
                payload.view_only,
                now,
                expires_at,
                released_at,
            )
            return _serialize_envelope_row(dict(inserted), include_sealed_payload=False)

        if conn is not None:
            return await _op(conn)
        pool = await self._get_pool()
        async with pool.acquire() as acquired, acquired.transaction():
            return await _op(acquired)

    async def release_on_payment_settled(
        self,
        *,
        funding_id: str | None = None,
        purchase_id: str | None = None,
        provider_event_id: str,
        conn: Any = None,
    ) -> list[dict[str, Any]]:
        """Auto-release escrowed envelopes atomically when Stripe payment settles."""
        if not funding_id and not purchase_id:
            return []

        async def _op(c: Any) -> list[dict[str, Any]]:
            exists = await c.fetchval(
                "SELECT to_regclass('information_exchange_envelopes') IS NOT NULL"
            )
            if not exists:
                return []
            rows = await c.fetch(
                """UPDATE information_exchange_envelopes
                   SET status = 'released',
                       released_at = COALESCE(released_at, clock_timestamp()),
                       payment_event_id = $3
                   WHERE status = 'escrowed'
                     AND expires_at > clock_timestamp()
                     AND (($1::text IS NOT NULL AND funding_id = $1)
                          OR ($2::text IS NOT NULL AND purchase_id = $2))
                   RETURNING *""",
                funding_id,
                purchase_id,
                provider_event_id,
            )
            released = [
                _serialize_envelope_row(dict(r), include_sealed_payload=False) for r in rows
            ]
            if released:
                logger.info(
                    "information_exchange.escrow_auto_released count=%s event_id=%s",
                    len(released),
                    provider_event_id,
                )
            return released

        if conn is not None:
            return await _op(conn)
        pool = await self._get_pool()
        async with pool.acquire() as acquired, acquired.transaction():
            return await _op(acquired)

    async def get_status(
        self, *, envelope_id: str, actor_user_id: str, conn: Any = None
    ) -> dict[str, Any]:
        """Return safe status metadata (never sealed payload) for owner or recipient."""

        async def _op(c: Any) -> dict[str, Any]:
            row = await c.fetchrow(
                "SELECT * FROM information_exchange_envelopes WHERE envelope_id=$1",
                envelope_id,
            )
            if row is None:
                raise ExchangeError("envelope_not_found", status=404)
            data = dict(row)
            if actor_user_id not in {data["owner_user_id"], data["recipient_user_id"]}:
                raise ExchangeError("envelope_access_refused", status=403)
            if data["status"] in {"escrowed", "released"} and data["expires_at"] <= _now():
                data["status"] = "expired"
            return _serialize_envelope_row(data, include_sealed_payload=False)

        if conn is not None:
            return await _op(conn)
        pool = await self._get_pool()
        async with pool.acquire() as acquired:
            return await _op(acquired)

    async def open_released_envelope(
        self,
        *,
        envelope_id: str,
        recipient_user_id: str,
        conn: Any = None,
    ) -> dict[str, Any]:
        """Deliver recipient-sealed ciphertext & wrapped key ONLY after release."""

        async def _op(c: Any) -> dict[str, Any]:
            row = await c.fetchrow(
                "SELECT * FROM information_exchange_envelopes WHERE envelope_id=$1",
                envelope_id,
            )
            if row is None:
                raise ExchangeError("envelope_not_found", status=404)
            data = dict(row)
            if data["recipient_user_id"] != recipient_user_id:
                raise ExchangeError("envelope_access_refused", status=403)
            if data["status"] == "escrowed":
                raise ExchangeError("payment_settlement_required", status=402)
            if data["status"] != "released":
                raise ExchangeError(f"envelope_{data['status']}", status=410)
            if data["expires_at"] <= _now():
                raise ExchangeError("envelope_expired", status=410)
            return _serialize_envelope_row(data, include_sealed_payload=True)

        if conn is not None:
            return await _op(conn)
        pool = await self._get_pool()
        async with pool.acquire() as acquired:
            return await _op(acquired)

    async def cancel_or_revoke(
        self,
        *,
        envelope_id: str,
        actor_user_id: str,
        conn: Any = None,
    ) -> dict[str, Any]:
        """Before release either participant can cancel; after release owner can revoke."""

        async def _op(c: Any) -> dict[str, Any]:
            row = await c.fetchrow(
                "SELECT * FROM information_exchange_envelopes WHERE envelope_id=$1 FOR UPDATE",
                envelope_id,
            )
            if row is None:
                raise ExchangeError("envelope_not_found", status=404)
            data = dict(row)
            is_owner = actor_user_id == data["owner_user_id"]
            is_recipient = actor_user_id == data["recipient_user_id"]
            if not (is_owner or is_recipient):
                raise ExchangeError("envelope_access_refused", status=403)

            current = data["status"]
            if current in {"cancelled", "revoked", "wiped"}:
                return _serialize_envelope_row(data, include_sealed_payload=False)
            if current == "escrowed":
                next_status = "cancelled"
            elif current == "released":
                if not is_owner:
                    raise ExchangeError("only_owner_can_revoke_released", status=403)
                next_status = "revoked"
            else:
                raise ExchangeError(f"envelope_{current}", status=409)

            updated = await c.fetchrow(
                """UPDATE information_exchange_envelopes
                   SET status = $2,
                       revoked_at = clock_timestamp(),
                       wrapped_key_b64 = '',
                       artifacts_json = '[]'::jsonb
                   WHERE envelope_id = $1
                   RETURNING *""",
                envelope_id,
                next_status,
            )
            return _serialize_envelope_row(dict(updated), include_sealed_payload=False)

        if conn is not None:
            return await _op(conn)
        pool = await self._get_pool()
        async with pool.acquire() as acquired, acquired.transaction():
            return await _op(acquired)
