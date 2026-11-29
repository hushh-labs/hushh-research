# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Tamper-evident SHA-256 hash-chained & HMAC-SHA256 audit ledger for secret shares."""

from __future__ import annotations

import hashlib
import hmac
import os
from datetime import UTC, datetime
from typing import Any, Literal

from .contracts import ExchangeError, canonical_digest, canonical_json

GENESIS_HASH = "0" * 64
_DEFAULT_DEV_AUDIT_KEY = "hussh-dev-secret-share-audit-hmac-v1"
AuditAction = Literal["created", "revealed", "copied", "revoked", "wiped"]


def resolve_audit_hmac_key(override: bytes | None = None) -> bytes:
    if override is not None:
        return override
    raw = os.environ.get("SECRETS_SHARE_AUDIT_HMAC_KEY") or ""
    if raw.strip():
        return raw.strip().encode("utf-8")
    try:
        from hushh_mcp.runtime_settings import get_core_security_settings

        signing_key: str = get_core_security_settings().app_signing_key
        if signing_key and signing_key.strip():
            return signing_key.strip().encode("utf-8")
    except Exception:  # noqa: BLE001 - fall back to dev default outside prod/uat
        pass
    env = (os.environ.get("RUNTIME_ENVIRONMENT") or os.environ.get("ENVIRONMENT") or "dev").lower()
    if env in {"prod", "production", "uat"}:
        raise ExchangeError("secret_share_audit_key_missing", status=503)
    return _DEFAULT_DEV_AUDIT_KEY.encode("utf-8")


def compute_audit_hashes(
    *,
    seq: int,
    share_id: str,
    secret_id: str,
    action: str,
    actor_user_id: str,
    created_at_iso: str,
    prev_hash: str,
    reason: str = "",
    hmac_key: bytes,
) -> tuple[str, str]:
    body = {
        "seq": seq,
        "share_id": share_id,
        "secret_id": secret_id,
        "action": action,
        "actor_user_id": actor_user_id,
        "created_at": created_at_iso,
        "prev_hash": prev_hash,
        "reason": reason,
    }
    entry_hash = canonical_digest(body)
    sig = hmac.new(
        hmac_key, canonical_json({**body, "entry_hash": entry_hash}), hashlib.sha256
    ).hexdigest()
    return entry_hash, sig


async def append_secret_audit_row(
    conn: Any,
    *,
    share_id: str,
    owner_user_id: str,
    secret_id: str,
    action: AuditAction,
    actor_user_id: str,
    hmac_key: bytes,
    reason: str = "",
) -> dict[str, Any]:
    last = await conn.fetchrow(
        """SELECT seq, entry_hash
           FROM information_exchange_secret_share_audit
           WHERE share_id = $1
           ORDER BY seq DESC
           LIMIT 1""",
        share_id,
    )
    seq = int(last["seq"]) + 1 if last is not None else 1
    prev_hash = str(last["entry_hash"]) if last is not None else GENESIS_HASH
    now = datetime.now(UTC)
    created_iso = now.isoformat()
    entry_hash, hmac_sig = compute_audit_hashes(
        seq=seq,
        share_id=share_id,
        secret_id=secret_id,
        action=action,
        actor_user_id=actor_user_id,
        created_at_iso=created_iso,
        prev_hash=prev_hash,
        reason=reason,
        hmac_key=hmac_key,
    )
    await conn.execute(
        """INSERT INTO information_exchange_secret_share_audit (
            share_id, seq, owner_user_id, secret_id, action,
            actor_user_id, reason, prev_hash, entry_hash, hmac_sig, created_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)""",
        share_id,
        seq,
        owner_user_id,
        secret_id,
        action,
        actor_user_id,
        reason,
        prev_hash,
        entry_hash,
        hmac_sig,
        now,
    )
    return {
        "seq": seq,
        "share_id": share_id,
        "secret_id": secret_id,
        "action": action,
        "actor_user_id": actor_user_id,
        "reason": reason,
        "prev_hash": prev_hash,
        "entry_hash": entry_hash,
        "hmac_sig": hmac_sig,
        "created_at": created_iso,
    }


def verify_secret_audit_rows(rows: list[Any], *, hmac_key: bytes) -> dict[str, Any]:
    expected_prev = GENESIS_HASH
    head_hash = GENESIS_HASH
    for idx, row in enumerate(rows, start=1):
        created = row["created_at"]
        created_iso = created.isoformat() if isinstance(created, datetime) else str(created)
        calc_hash, calc_sig = compute_audit_hashes(
            seq=int(row["seq"]),
            share_id=str(row["share_id"]),
            secret_id=str(row["secret_id"]),
            action=str(row["action"]),
            actor_user_id=str(row["actor_user_id"]),
            created_at_iso=created_iso,
            prev_hash=expected_prev,
            reason=str(row.get("reason") or ""),
            hmac_key=hmac_key,
        )
        if (
            int(row["seq"]) != idx
            or str(row["prev_hash"]) != expected_prev
            or not hmac.compare_digest(str(row["entry_hash"]), calc_hash)
            or not hmac.compare_digest(str(row["hmac_sig"]), calc_sig)
        ):
            return {"valid": False, "count": len(rows), "broken_at_seq": idx}
        expected_prev = calc_hash
        head_hash = calc_hash
    return {"valid": True, "count": len(rows), "head_hash": head_hash}
