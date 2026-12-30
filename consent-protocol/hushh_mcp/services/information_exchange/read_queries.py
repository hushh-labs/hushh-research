# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Read-only metadata & audit queries for Information Exchange and Secret Shares.

Never returns plaintext, raw file keys, wrapped decryption keys, or sealed ciphertexts.
"""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Any, Literal

from hushh_mcp.services.information_exchange.contracts import ExchangeError
from hushh_mcp.services.information_exchange.secret_audit_ledger import (
    resolve_audit_hmac_key,
    verify_secret_audit_rows,
)


def _now() -> datetime:
    return datetime.now(UTC)


def _iso(value: Any) -> str | None:
    if value is None:
        return None
    if isinstance(value, datetime):
        return value.isoformat()
    return str(value)


def _serialize_envelope_summary(row: dict[str, Any], *, actor_user_id: str) -> dict[str, Any]:
    status = str(row["status"])
    expires_at = row.get("expires_at")
    if status in {"escrowed", "released"} and isinstance(expires_at, datetime):
        if expires_at <= _now():
            status = "expired"
    role = "owner" if str(row["owner_user_id"]) == actor_user_id else "recipient"
    return {
        "envelope_id": str(row["envelope_id"]),
        "request_id": str(row["request_id"]),
        "owner_user_id": str(row["owner_user_id"]),
        "recipient_user_id": str(row["recipient_user_id"]),
        "actor_role": role,
        "exchange_kind": str(row["exchange_kind"]),
        "scope": str(row["scope"]),
        "status": status,
        "amount_cents": int(row["amount_cents"]),
        "currency": str(row.get("currency") or "usd"),
        "commitment_digest": str(row["commitment_digest"]),
        "recipient_key_id": str(row["recipient_key_id"]),
        "recipient_key_fingerprint": str(row["recipient_key_fingerprint"]),
        "wrapping_alg": str(row.get("wrapping_alg") or "X25519-AES256-GCM"),
        "view_only": bool(row.get("view_only", False)),
        "purchase_id": row.get("purchase_id"),
        "funding_id": row.get("funding_id"),
        "payment_event_id": row.get("payment_event_id"),
        "expires_at": _iso(expires_at),
        "released_at": _iso(row.get("released_at")),
        "revoked_at": _iso(row.get("revoked_at")),
        "created_at": _iso(row.get("created_at")),
    }


def _serialize_share_summary(row: dict[str, Any]) -> dict[str, Any]:
    status = str(row["status"])
    expires_at = row.get("expires_at")
    if status == "active" and isinstance(expires_at, datetime) and expires_at <= _now():
        status = "expired"
    return {
        "share_id": str(row["share_id"]),
        "secret_id": str(row["secret_id"]),
        "owner_user_id": str(row["owner_user_id"]),
        "scope": str(row.get("scope") or f"attr.secrets.items.{row['secret_id']}"),
        "share_mode": str(row["share_mode"]),
        "recipient_user_id": row.get("recipient_user_id"),
        "status": status,
        "ciphertext_sha256": str(row.get("ciphertext_sha256") or ""),
        "label_hint": str(row.get("label_hint") or ""),
        "view_count": int(row.get("view_count") or 0),
        "max_views": int(row.get("max_views") or 0),
        "views_left": max(0, int(row.get("max_views") or 0) - int(row.get("view_count") or 0)),
        "expires_at": _iso(expires_at),
        "revoked_at": _iso(row.get("revoked_at")),
        "wiped_at": _iso(row.get("wiped_at")),
        "created_at": _iso(row.get("created_at")),
    }


class InformationExchangeReadQueries:
    """Bounded read queries over Core Postgres exchange and secret-share tables."""

    def __init__(self, *, pool_getter: Any = None, audit_hmac_key: bytes | None = None) -> None:
        self._pool_getter = pool_getter
        self._audit_hmac_key = audit_hmac_key

    async def _get_pool(self) -> Any:
        if self._pool_getter is not None:
            pool = self._pool_getter()
            return await pool if hasattr(pool, "__await__") else pool
        from db.connection import get_pool

        return await get_pool()

    async def list_envelopes(
        self,
        *,
        actor_user_id: str,
        role: Literal["all", "owner", "recipient"] = "all",
        limit: int = 50,
        conn: Any = None,
    ) -> dict[str, Any]:
        """List metadata-only exchange envelopes where actor is owner and/or recipient."""
        bounded = max(1, min(int(limit), 100))

        async def _op(c: Any) -> dict[str, Any]:
            exists = await c.fetchval(
                "SELECT to_regclass('information_exchange_envelopes') IS NOT NULL"
            )
            if not exists:
                return {"envelopes": [], "count": 0}
            if role == "owner":
                rows = await c.fetch(
                    """SELECT * FROM information_exchange_envelopes
                       WHERE owner_user_id = $1
                       ORDER BY created_at DESC
                       LIMIT $2""",
                    actor_user_id,
                    bounded,
                )
            elif role == "recipient":
                rows = await c.fetch(
                    """SELECT * FROM information_exchange_envelopes
                       WHERE recipient_user_id = $1
                       ORDER BY created_at DESC
                       LIMIT $2""",
                    actor_user_id,
                    bounded,
                )
            else:
                rows = await c.fetch(
                    """SELECT * FROM information_exchange_envelopes
                       WHERE owner_user_id = $1 OR recipient_user_id = $1
                       ORDER BY created_at DESC
                       LIMIT $2""",
                    actor_user_id,
                    bounded,
                )
            items = [
                _serialize_envelope_summary(dict(r), actor_user_id=actor_user_id) for r in rows
            ]
            return {"envelopes": items, "count": len(items)}

        if conn is not None:
            return await _op(conn)
        pool = await self._get_pool()
        async with pool.acquire() as acquired:
            return await _op(acquired)

    async def list_owner_secret_shares(
        self,
        *,
        owner_user_id: str,
        secret_id: str | None = None,
        limit: int = 50,
        conn: Any = None,
    ) -> dict[str, Any]:
        """List metadata-only single-item secret shares owned by owner_user_id."""
        bounded = max(1, min(int(limit), 100))

        async def _op(c: Any) -> dict[str, Any]:
            exists = await c.fetchval(
                "SELECT to_regclass('information_exchange_secret_shares') IS NOT NULL"
            )
            if not exists:
                return {"shares": [], "count": 0}
            rows = await c.fetch(
                """SELECT * FROM information_exchange_secret_shares
                   WHERE owner_user_id = $1
                     AND ($2::text IS NULL OR secret_id = $2)
                   ORDER BY created_at DESC
                   LIMIT $3""",
                owner_user_id,
                secret_id,
                bounded,
            )
            items = [_serialize_share_summary(dict(r)) for r in rows]
            return {"shares": items, "count": len(items)}

        if conn is not None:
            return await _op(conn)
        pool = await self._get_pool()
        async with pool.acquire() as acquired:
            return await _op(acquired)

    async def list_received_secret_shares(
        self,
        *,
        recipient_user_id: str,
        limit: int = 50,
        conn: Any = None,
    ) -> dict[str, Any]:
        """List metadata-only named secret shares sent to recipient_user_id."""
        bounded = max(1, min(int(limit), 100))

        async def _op(c: Any) -> dict[str, Any]:
            exists = await c.fetchval(
                "SELECT to_regclass('information_exchange_secret_shares') IS NOT NULL"
            )
            if not exists:
                return {"shares": [], "count": 0}
            rows = await c.fetch(
                """SELECT * FROM information_exchange_secret_shares
                   WHERE recipient_user_id = $1
                     AND share_mode = 'named_connection'
                   ORDER BY created_at DESC
                   LIMIT $2""",
                recipient_user_id,
                bounded,
            )
            items = [_serialize_share_summary(dict(r)) for r in rows]
            return {"shares": items, "count": len(items)}

        if conn is not None:
            return await _op(conn)
        pool = await self._get_pool()
        async with pool.acquire() as acquired:
            return await _op(acquired)

    async def get_secret_share_audit(
        self,
        *,
        share_id: str,
        owner_user_id: str,
        conn: Any = None,
    ) -> dict[str, Any]:
        """Return owner's tamper-evident secret share audit history + chain verdict."""
        hmac_key = resolve_audit_hmac_key(self._audit_hmac_key)

        async def _op(c: Any) -> dict[str, Any]:
            share = await c.fetchrow(
                "SELECT owner_user_id, secret_id FROM information_exchange_secret_shares WHERE share_id=$1",
                share_id,
            )
            if share is None:
                raise ExchangeError("secret_share_not_found", status=404)
            if str(share["owner_user_id"]) != owner_user_id:
                raise ExchangeError("secret_share_owner_required", status=403)
            rows = await c.fetch(
                """SELECT * FROM information_exchange_secret_share_audit
                   WHERE share_id = $1
                   ORDER BY seq ASC""",
                share_id,
            )
            row_dicts = [dict(r) for r in rows]
            verdict = verify_secret_audit_rows(row_dicts, hmac_key=hmac_key)
            events = [
                {
                    "seq": int(r["seq"]),
                    "share_id": str(r["share_id"]),
                    "secret_id": str(r["secret_id"]),
                    "action": str(r["action"]),
                    "actor_user_id": str(r["actor_user_id"]),
                    "reason": str(r.get("reason") or ""),
                    "entry_hash": str(r["entry_hash"]),
                    "created_at": _iso(r.get("created_at")),
                }
                for r in row_dicts
            ]
            return {
                "share_id": share_id,
                "secret_id": str(share["secret_id"]),
                "valid": bool(verdict["valid"]),
                "count": len(events),
                "head_hash": verdict.get("head_hash"),
                "broken_at_seq": verdict.get("broken_at_seq"),
                "events": events,
            }

        if conn is not None:
            return await _op(conn)
        pool = await self._get_pool()
        async with pool.acquire() as acquired:
            return await _op(acquired)
