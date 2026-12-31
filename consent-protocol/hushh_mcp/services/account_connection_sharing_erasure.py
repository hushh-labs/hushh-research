"""Ordered connection-sharing erasure; the account owner supplies transaction and identity."""

import logging
from datetime import UTC
from typing import Any

from sqlalchemy import text
from sqlalchemy.sql.elements import TextClause

from hushh_mcp.services.account_deletion_lifecycle_service import (
    _ACCOUNT_LIFECYCLE_LOCK_NAMESPACE,
    _CONNECTION_GRAPH_LOCK_NAMESPACE,
)
from hushh_mcp.services.information_exchange.contracts import ExchangeError
from hushh_mcp.services.information_exchange.secret_audit_ledger import (
    GENESIS_HASH,
    compute_audit_hashes,
    resolve_audit_hmac_key,
    verify_secret_audit_rows,
)

logger = logging.getLogger(__name__)

CONNECTION_SHARING_ERASURE_TABLES = (
    "information_exchange_secret_shares",
    "information_exchange_envelopes",
    "advisor_review_requests",
    "finance_access_grants",
    "finance_share_requests",
    "wallet_card_access_audit",
    "wallet_profile_access_grants",
    "wallet_card_requests",
    "wallet_card_access_grants",
    "wallet_profile_share_requests",
    "wallet_card_share_requests",
    "wallet_card_registrations",
)


def connection_sharing_erasure_queries() -> dict[str, TextClause]:
    return {
        "information_exchange_secret_shares": text(
            "DELETE FROM information_exchange_secret_shares "
            "WHERE owner_user_id = :user_id OR recipient_user_id = :user_id"
        ),
        "information_exchange_envelopes": text(
            "DELETE FROM information_exchange_envelopes "
            "WHERE owner_user_id = :user_id OR recipient_user_id = :user_id"
        ),
        "advisor_review_requests": text(
            "DELETE FROM advisor_review_requests WHERE owner_user_id = :user_id OR advisor_user_id = :user_id"
        ),
        "finance_access_grants": text(
            "DELETE FROM finance_access_grants WHERE owner_user_id = :user_id OR recipient_user_id = :user_id"
        ),
        "finance_share_requests": text(
            "DELETE FROM finance_share_requests WHERE owner_user_id = :user_id"
        ),
        "wallet_card_access_audit": text(
            "DELETE FROM wallet_card_access_audit WHERE actor_user_id = :user_id"
        ),
        "wallet_profile_access_grants": text(
            "DELETE FROM wallet_profile_access_grants WHERE owner_user_id = :user_id OR recipient_user_id = :user_id"
        ),
        "wallet_card_requests": text(
            "DELETE FROM wallet_card_requests WHERE requester_user_id = :user_id OR target_user_id = :user_id"
        ),
        "wallet_card_access_grants": text(
            "DELETE FROM wallet_card_access_grants WHERE owner_user_id = :user_id OR recipient_user_id = :user_id"
        ),
        "wallet_profile_share_requests": text(
            "DELETE FROM wallet_profile_share_requests WHERE owner_user_id = :user_id"
        ),
        "wallet_card_share_requests": text(
            "DELETE FROM wallet_card_share_requests WHERE owner_user_id = :user_id"
        ),
        "wallet_card_registrations": text(
            "DELETE FROM wallet_card_registrations WHERE owner_user_id = :user_id"
        ),
    }


def _try_lock_non_erasing_identity(conn: Any, candidate: str) -> bool:
    """Acquire shared deletion barriers without blocking if ``candidate`` is actively erasing."""
    for namespace in (_CONNECTION_GRAPH_LOCK_NAMESPACE, _ACCOUNT_LIFECYCLE_LOCK_NAMESPACE):
        if not conn.execute(
            text("SELECT pg_try_advisory_xact_lock_shared(hashtextextended(:candidate, :ns))"),
            {"candidate": candidate, "ns": namespace},
        ).scalar():
            return False
    return True


def _tombstoned_identities(conn: Any, user_ids: set[str]) -> set[str]:
    if not user_ids:
        return set()
    if not conn.execute(text("SELECT to_regclass('public.account_deletion_tombstones')")).scalar():
        return set()
    return set(
        conn.execute(
            text("""
                SELECT candidate FROM unnest(CAST(:candidates AS text[])) AS t(candidate)
                WHERE EXISTS (
                    SELECT 1 FROM account_deletion_tombstones
                    WHERE user_id_hash = 'sha256:' || encode(digest(candidate, 'sha256'), 'hex')
                )
            """),
            {"candidates": sorted(user_ids)},
        ).scalars()
    )


def erase_fragment_viewer(conn: Any, *, user_id: str) -> None:
    """Lock all participant shares in share_id order, then clean third-party link audits."""
    locked = list(
        conn.execute(
            text("""
            SELECT s.share_id, s.owner_user_id, s.share_mode, s.recipient_user_id
            FROM information_exchange_secret_shares s
            WHERE s.owner_user_id = :user_id
               OR s.recipient_user_id = :user_id
               OR (
                 s.share_mode = 'fragment_link'
                 AND EXISTS (
                   SELECT 1 FROM information_exchange_secret_share_audit a
                   WHERE a.share_id = s.share_id AND a.actor_user_id = :user_id
                 )
               )
            ORDER BY s.share_id FOR UPDATE OF s
        """),
            {"user_id": user_id},
        ).mappings()
    )
    shares = [
        (str(row["share_id"]), str(row["owner_user_id"]))
        for row in locked
        if row["share_mode"] == "fragment_link"
        and row["owner_user_id"] != user_id
        and row["recipient_user_id"] != user_id
    ]
    if not shares:
        return
    try:
        key = resolve_audit_hmac_key()
    except ExchangeError as error:
        if error.code != "secret_share_audit_key_missing":
            raise
        key = None

    dropped_missing_key = 0
    dropped_invalid_chain = 0
    dropped_concurrent_owner = 0

    for share_id, owner_id in shares:
        owner_lock_ok = _try_lock_non_erasing_identity(conn, owner_id)
        if owner_lock_ok and owner_id in _tombstoned_identities(conn, {owner_id}):
            # Share belongs to an already-erased owner; remove the orphaned share outright
            # (cascading its audit chain) rather than re-inserting a deleted owner identity.
            conn.execute(
                text("DELETE FROM information_exchange_secret_shares WHERE share_id = :share_id"),
                {"share_id": share_id},
            )
            continue
        # Migration 201 makes identity columns immutable. Replace the locked chain atomically.
        rows = conn.execute(
            text(
                "DELETE FROM information_exchange_secret_share_audit "
                "WHERE share_id = :share_id RETURNING *"
            ),
            {"share_id": share_id},
        ).mappings()
        chain = sorted((dict(row) for row in rows), key=lambda row: row["seq"])
        if not owner_lock_ok:
            # Owner currently holds an exclusive reset/deletion lock. Drop the audit chain
            # cleanly instead of blocking on migration 201's BEFORE INSERT trigger.
            dropped_concurrent_owner += len(chain)
            continue
        if key is None:
            dropped_missing_key += len(chain)
            continue
        for row in chain:
            row["created_at"] = row["created_at"].astimezone(UTC)
        if not verify_secret_audit_rows(chain, hmac_key=key)["valid"]:
            dropped_invalid_chain += len(chain)
            continue
        erased = {user_id}
        viewers = {
            row["actor_user_id"] for row in chain if row["actor_user_id"] != row["owner_user_id"]
        }
        viewers.difference_update({user_id, "fragment_link_recipient"})
        locked_viewers: set[str] = set()
        for viewer in sorted(viewers):
            if _try_lock_non_erasing_identity(conn, viewer):
                locked_viewers.add(viewer)
            else:
                erased.add(viewer)
        if locked_viewers:
            erased.update(_tombstoned_identities(conn, locked_viewers))
        previous = GENESIS_HASH
        for row in chain:
            if row["actor_user_id"] in erased:
                row["actor_user_id"] = "fragment_link_recipient"
            row["prev_hash"] = previous
            previous, row["hmac_sig"] = compute_audit_hashes(
                seq=row["seq"],
                share_id=share_id,
                secret_id=row["secret_id"],
                action=row["action"],
                actor_user_id=row["actor_user_id"],
                created_at_iso=row["created_at"].isoformat(),
                prev_hash=previous,
                reason=row["reason"],
                hmac_key=key,
            )
            row["entry_hash"] = previous
        if chain:
            conn.execute(
                text("""INSERT INTO information_exchange_secret_share_audit
                    (share_id, seq, owner_user_id, secret_id, action, actor_user_id, reason,
                     prev_hash, entry_hash, hmac_sig, created_at)
                    VALUES (:share_id, :seq, :owner_user_id, :secret_id, :action,
                            :actor_user_id, :reason, :prev_hash, :entry_hash, :hmac_sig, :created_at)
                """),
                chain,
            )

    if dropped_missing_key:
        logger.warning(
            "account_erasure.secret_share_audit_dropped reason=missing_hmac_key count=%d",
            dropped_missing_key,
        )
    if dropped_invalid_chain:
        logger.warning(
            "account_erasure.secret_share_audit_dropped reason=invalid_or_rotated_chain count=%d",
            dropped_invalid_chain,
        )
    if dropped_concurrent_owner:
        logger.warning(
            "account_erasure.secret_share_audit_dropped reason=concurrent_owner_erasure count=%d",
            dropped_concurrent_owner,
        )
