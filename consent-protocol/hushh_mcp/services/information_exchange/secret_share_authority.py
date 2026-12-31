# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Zero-knowledge single-item Secrets sharing & tamper-evident audit authority in Postgres.

Absorbs per-item Secrets sharing (attr.secrets.items.<sec_id>) for both named Hussh
connections (recipient X25519 ECDH envelopes) and client-held #k= URL-fragment ephemeral
keys into core Postgres so One and Search Console call one sharing authority, retiring
companion Datastore tables before Production.
"""

from __future__ import annotations

import logging
import uuid
from datetime import UTC, datetime, timedelta
from typing import Any, Literal

from hushh_mcp.consent.pkm_scope_policy import is_owner_item_grant_scope
from hushh_mcp.services.connection_graph_service import lock_connection_graph_users_async
from hushh_mcp.services.domain_contracts import get_domain_sharing_policy

from .contracts import ExchangeError, SecretShareCreateRequest
from .secret_audit_ledger import (
    GENESIS_HASH,
    AuditAction,
    append_secret_audit_row,
    resolve_audit_hmac_key,
    verify_secret_audit_rows,
)
from .secret_share_connections import require_active_connection

logger = logging.getLogger(__name__)

__all__ = ["GENESIS_HASH", "SecretShareAuthority"]


def _now() -> datetime:
    return datetime.now(UTC)


def _assert_secret_item_policy(secret_id: str) -> str:
    scope = f"attr.secrets.items.{secret_id}"
    if not is_owner_item_grant_scope(scope):
        raise ExchangeError("invalid_secret_item_scope", status=400)
    policy = get_domain_sharing_policy("secrets")
    if policy.domain_key != "secrets":
        raise ExchangeError("secrets_domain_policy_unavailable", status=503)
    return scope


def _serialize_share(row: dict[str, Any], *, include_ciphertext: bool) -> dict[str, Any]:
    out: dict[str, Any] = {
        "share_id": str(row["share_id"]),
        "owner_user_id": str(row["owner_user_id"]),
        "secret_id": str(row["secret_id"]),
        "scope": str(row["scope"]),
        "share_mode": str(row["share_mode"]),
        "status": str(row["status"]),
        "recipient_user_id": row.get("recipient_user_id"),
        "recipient_key_id": row.get("recipient_key_id"),
        "recipient_key_fingerprint": row.get("recipient_key_fingerprint"),
        "ciphertext_sha256": str(row["ciphertext_sha256"]),
        "label_hint": str(row.get("label_hint") or "Shared secret"),
        "view_count": int(row.get("view_count") or 0),
        "max_views": int(row.get("max_views") or 1),
        "created_at": row["created_at"].isoformat()
        if isinstance(row.get("created_at"), datetime)
        else row.get("created_at"),
        "expires_at": row["expires_at"].isoformat()
        if isinstance(row.get("expires_at"), datetime)
        else row.get("expires_at"),
        "revoked_at": row["revoked_at"].isoformat()
        if isinstance(row.get("revoked_at"), datetime)
        else row.get("revoked_at"),
        "wiped_at": row["wiped_at"].isoformat()
        if isinstance(row.get("wiped_at"), datetime)
        else row.get("wiped_at"),
    }
    if include_ciphertext:
        out["ciphertext_b64"] = str(row["ciphertext_b64"])
        out["iv_b64"] = str(row["iv_b64"])
        out["aad_b64"] = str(row["aad_b64"])
        if row.get("wrapped_key_b64"):
            out["wrapped_key_b64"] = str(row["wrapped_key_b64"])
    return out


class SecretShareAuthority:
    """Single Postgres sharing authority for zero-knowledge per-item Secrets grants."""

    def __init__(self, *, pool_getter: Any = None, hmac_key: bytes | None = None) -> None:
        self._pool_getter = pool_getter
        self._hmac_key = hmac_key

    def _key(self) -> bytes:
        return resolve_audit_hmac_key(self._hmac_key)

    async def _get_pool(self) -> Any:
        if self._pool_getter is not None:
            pool = self._pool_getter()
            return await pool if hasattr(pool, "__await__") else pool
        from db.connection import get_pool

        return await get_pool()

    async def _audit(
        self,
        conn: Any,
        *,
        share_id: str,
        owner_user_id: str,
        secret_id: str,
        action: AuditAction,
        actor_user_id: str,
        reason: str = "",
    ) -> dict[str, Any]:
        return await append_secret_audit_row(
            conn,
            share_id=share_id,
            owner_user_id=owner_user_id,
            secret_id=secret_id,
            action=action,
            actor_user_id=actor_user_id,
            hmac_key=self._key(),
            reason=reason,
        )

    async def create_share(
        self,
        *,
        owner_user_id: str,
        payload: SecretShareCreateRequest,
        conn: Any = None,
    ) -> dict[str, Any]:
        """Create an owner-started single-item zero-knowledge secret share."""
        scope = _assert_secret_item_policy(payload.secret_id)
        if payload.share_mode == "fragment_link" and payload.recipient_user_id is not None:
            raise ExchangeError("fragment_link_recipient_refused", status=400)
        if payload.recipient_user_id and payload.recipient_user_id == owner_user_id:
            raise ExchangeError("self_secret_share_refused", status=400)

        share_id = payload.share_id or f"secsh_{uuid.uuid4().hex[:24]}"
        now = _now()
        minutes = payload.expires_in_minutes  # person-to-person login timers win over hours
        expires_at = now + timedelta(
            minutes=minutes if minutes is not None else payload.expires_in_hours * 60
        )

        async def _op(c: Any) -> dict[str, Any]:
            existing = await c.fetchrow(
                "SELECT share_id FROM information_exchange_secret_shares WHERE share_id=$1",
                share_id,
            )
            if existing is not None:
                raise ExchangeError("secret_share_already_exists", status=409)
            if payload.share_mode == "named_connection":
                recipient = str(payload.recipient_user_id)
                await lock_connection_graph_users_async(c, user_ids=(owner_user_id, recipient))
                await require_active_connection(c, owner_user_id, recipient)
            row = await c.fetchrow(
                """INSERT INTO information_exchange_secret_shares (
                    share_id, owner_user_id, secret_id, scope, share_mode, status,
                    recipient_user_id, recipient_key_id, recipient_key_fingerprint,
                    wrapped_key_b64, ciphertext_b64, iv_b64, aad_b64, ciphertext_sha256,
                    label_hint, view_count, max_views, created_at, expires_at
                ) VALUES (
                    $1,$2,$3,$4,$5,'active',$6,$7,$8,$9,$10,$11,$12,$13,$14,0,$15,$16,$17
                ) RETURNING *""",
                share_id,
                owner_user_id,
                payload.secret_id,
                scope,
                payload.share_mode,
                payload.recipient_user_id,
                payload.recipient_key_id,
                payload.recipient_key_fingerprint,
                payload.wrapped_key_b64,
                payload.ciphertext_b64,
                payload.iv_b64,
                payload.aad_b64,
                payload.ciphertext_sha256,
                payload.label_hint,
                payload.max_views,
                now,
                expires_at,
            )
            audit = await self._audit(
                c,
                share_id=share_id,
                owner_user_id=owner_user_id,
                secret_id=payload.secret_id,
                action="created",
                actor_user_id=owner_user_id,
            )
            result = _serialize_share(dict(row), include_ciphertext=False)
            result["audit_head"] = audit["entry_hash"]
            return result

        if conn is not None:
            return await _op(conn)
        pool = await self._get_pool()
        async with pool.acquire() as acquired, acquired.transaction():
            return await _op(acquired)

    async def access_share(
        self,
        *,
        share_id: str,
        actor_user_id: str | None,
        action: Literal["revealed", "copied"] = "revealed",
        reason: str = "",
        conn: Any = None,
    ) -> dict[str, Any]:
        """Read active ciphertext envelope and append tamper-evident reveal/copy audit entry."""

        async def _op(c: Any) -> dict[str, Any]:
            row = await c.fetchrow(
                "SELECT * FROM information_exchange_secret_shares WHERE share_id=$1 FOR UPDATE",
                share_id,
            )
            if row is None:
                raise ExchangeError("secret_share_not_found", status=404)
            data = dict(row)
            if data["status"] != "active":
                raise ExchangeError(f"secret_share_{data['status']}", status=410)
            if data["expires_at"] <= _now():
                raise ExchangeError("secret_share_expired", status=410)
            if data["share_mode"] == "named_connection":
                if not actor_user_id:
                    raise ExchangeError("secret_share_auth_required", status=401)
                if actor_user_id != data["recipient_user_id"]:
                    raise ExchangeError("secret_share_recipient_refused", status=403)
                audit_actor = actor_user_id
            else:
                audit_actor = "fragment_link_recipient"
            if action == "revealed":
                if int(data["view_count"]) >= int(data["max_views"]):
                    raise ExchangeError("secret_share_view_limit_reached", status=410)
                updated = await c.fetchrow(
                    """UPDATE information_exchange_secret_shares
                       SET view_count = view_count + 1
                       WHERE share_id = $1
                       RETURNING *""",
                    share_id,
                )
                data = dict(updated)
            audit = await self._audit(
                c,
                share_id=share_id,
                owner_user_id=str(data["owner_user_id"]),
                secret_id=str(data["secret_id"]),
                action=action,
                actor_user_id=audit_actor,
                reason=reason,
            )
            result = _serialize_share(data, include_ciphertext=(action == "revealed"))
            result["audit_entry"] = audit
            return result

        if conn is not None:
            return await _op(conn)
        pool = await self._get_pool()
        async with pool.acquire() as acquired, acquired.transaction():
            return await _op(acquired)

    async def revoke_share(
        self,
        *,
        share_id: str,
        owner_user_id: str,
        conn: Any = None,
    ) -> dict[str, Any]:
        """Revoke one active secret share and erase ciphertext."""

        async def _op(c: Any) -> dict[str, Any]:
            row = await c.fetchrow(
                "SELECT * FROM information_exchange_secret_shares WHERE share_id=$1 FOR UPDATE",
                share_id,
            )
            if row is None:
                raise ExchangeError("secret_share_not_found", status=404)
            data = dict(row)
            if str(data["owner_user_id"]) != owner_user_id:
                raise ExchangeError("secret_share_owner_required", status=403)
            if data["status"] in {"revoked", "wiped"}:
                return _serialize_share(data, include_ciphertext=False)
            updated = await c.fetchrow(
                """UPDATE information_exchange_secret_shares
                   SET status = 'revoked',
                       revoked_at = clock_timestamp(),
                       ciphertext_b64 = '',
                       wrapped_key_b64 = NULL
                   WHERE share_id = $1
                   RETURNING *""",
                share_id,
            )
            audit = await self._audit(
                c,
                share_id=share_id,
                owner_user_id=owner_user_id,
                secret_id=str(data["secret_id"]),
                action="revoked",
                actor_user_id=owner_user_id,
            )
            res = _serialize_share(dict(updated), include_ciphertext=False)
            res["audit_head"] = audit["entry_hash"]
            return res

        if conn is not None:
            return await _op(conn)
        pool = await self._get_pool()
        async with pool.acquire() as acquired, acquired.transaction():
            return await _op(acquired)

    async def cascade_wipe(
        self,
        *,
        owner_user_id: str,
        secret_id: str | None = None,
        reason: Literal[
            "secrets_vault_remove", "vault_rotation", "account_reset"
        ] = "secrets_vault_remove",
        conn: Any = None,
    ) -> dict[str, Any]:
        """Atomic cascade wipe on secrets_vault_remove, vault rotation, or account reset."""

        async def _op(c: Any) -> dict[str, Any]:
            exists = await c.fetchval(
                "SELECT to_regclass('information_exchange_secret_shares') IS NOT NULL"
            )
            if not exists:
                return {"wiped_count": 0, "share_ids": [], "reason": reason}
            rows = await c.fetch(
                """UPDATE information_exchange_secret_shares
                   SET status = 'wiped',
                       wiped_at = clock_timestamp(),
                       ciphertext_b64 = '',
                       wrapped_key_b64 = NULL
                   WHERE owner_user_id = $1
                     AND status <> 'wiped'
                     AND ($2::text IS NULL OR secret_id = $2)
                   RETURNING share_id, secret_id""",
                owner_user_id,
                secret_id,
            )
            wiped_ids: list[str] = []
            for r in rows:
                sid = str(r["share_id"])
                wiped_ids.append(sid)
                await self._audit(
                    c,
                    share_id=sid,
                    owner_user_id=owner_user_id,
                    secret_id=str(r["secret_id"]),
                    action="wiped",
                    actor_user_id=owner_user_id,
                    reason=reason,
                )
            return {"wiped_count": len(wiped_ids), "share_ids": wiped_ids, "reason": reason}

        if conn is not None:
            return await _op(conn)
        pool = await self._get_pool()
        async with pool.acquire() as acquired, acquired.transaction():
            return await _op(acquired)

    async def verify_audit_chain(
        self,
        *,
        share_id: str,
        owner_user_id: str,
        conn: Any = None,
    ) -> dict[str, Any]:
        """Recompute SHA-256 chain & HMAC-SHA256 signatures across every audit row."""

        async def _op(c: Any) -> dict[str, Any]:
            share = await c.fetchrow(
                "SELECT owner_user_id FROM information_exchange_secret_shares WHERE share_id=$1",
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
            return verify_secret_audit_rows(list(rows), hmac_key=self._key())

        if conn is not None:
            return await _op(conn)
        pool = await self._get_pool()
        async with pool.acquire() as acquired:
            return await _op(acquired)
