# hushh_mcp/services/consent_db.py
"""
Consent Database Service
========================

Service layer for consent-related database operations.

Canonical attach point:
  hushh_mcp.services.consent_db.ConsentDBService -> multiple consent routes

CONSENT-FIRST ARCHITECTURE:
    All consent operations go through this service.
    Provides methods for pending requests, active tokens, and audit logs.

All timestamps use timezone-aware datetime.now(tz=timezone.utc) to avoid
ambiguous local-time values when the server runs in a non-UTC environment.

Usage:
    from hushh_mcp.services.consent_db import ConsentDBService

    service = ConsentDBService()

    # Get pending requests
    pending = await service.get_pending_requests(user_id)

    # Get active tokens
    active = await service.get_active_tokens(user_id)

    # Insert consent event
    event_id = await service.insert_event(
        user_id=user_id,
        agent_id=agent_id,
        scope=scope,
        action="CONSENT_GRANTED",
        consent_token=token
    )
"""

import asyncio
import hashlib
import json
import logging
import os
import time
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional

from sqlalchemy import text

from db.db_client import DatabaseExecutionError, get_db
from hushh_mcp.consent.export_envelope import normalize_refresh_policy
from hushh_mcp.consent.pkm_scope_policy import is_source_library_pkm_scope
from hushh_mcp.consent.scope_generator import get_scope_generator
from hushh_mcp.consent.scope_helpers import scope_matches
from hushh_mcp.services.consent_event_authority import (
    append_event_receipt,
    owner_lineage_is_active,
)
from hushh_mcp.services.consent_export_storage import normalized_export_identity
from hushh_mcp.services.consent_request_links import build_consent_request_url

logger = logging.getLogger(__name__)

_BACKGROUND_SCAN_LIMIT_ENV = "CONSENT_BACKGROUND_SCAN_LIMIT"
_DEFAULT_BACKGROUND_SCAN_LIMIT = 2000
# Every action that ends a request must be here: the reminder scan keeps the
# latest row per request from this list only, so a resolution it cannot see
# leaves the REQUESTED row current and the owner keeps being reminded.
_BACKGROUND_CONSENT_ACTIONS = [
    "REQUESTED",
    "CONSENT_GRANTED",
    "CONSENT_PAID_APPROVED",
    "CONSENT_PAID_FUNDED",
    "CONSENT_DENIED",
    "CANCELLED",
    "REVOKED",
    "TIMEOUT",
]
# Actions after which a request may never gain a TIMEOUT row. A request the
# requester withdrew, or the owner already answered, is resolved; a later
# TIMEOUT would become its latest event and read as "expired".
_REQUEST_RESOLVED_ACTIONS = [
    "CANCELLED",
    "CONSENT_DENIED",
    "CONSENT_GRANTED",
    "CONSENT_PAID_APPROVED",
    "CONSENT_PAID_FUNDED",
    "REVOKED",
    "TIMEOUT",
]
_BACKGROUND_CONSENT_COLUMNS = (
    "request_id,user_id,scope,agent_id,scope_description,action,"
    "issued_at,poll_timeout_at,expires_at,metadata"
)
_REVOCATION_CONSENT_COLUMNS = (
    "id,token_id,request_id,user_id,scope,agent_id,scope_description,action,issued_at,expires_at"
)


class VaultOwnerRenewalRejected(ValueError):
    """A signed prior owner grant has no intact durable renewal lineage."""


def _lock_owner_lineage(connection, user_id: str) -> None:
    # One canonical ledger transaction, shared with owner revocation writers.
    # Keep this DB authority if a future Redis/Memorystore admission layer is added.
    if connection.dialect.name == "postgresql":
        connection.execute(
            text("SELECT pg_advisory_xact_lock(hashtextextended(:key, 0))"),
            {"key": f"vault-owner-renewal:{user_id}"},
        )


def revoke_other_owner_sessions_on_connection(
    connection,
    user_id: str,
    *,
    preserve_token_id: Optional[str] = None,
    preserve_agent_id: Optional[str] = None,
    reason: str = "passphrase_changed",
) -> tuple[list[str], list[dict[str, Any]]]:
    """Append cross-instance REVOKED events for all other vault.owner sessions.

    Runs inside the caller's open SQLAlchemy transaction so passphrase wrapper
    updates and session revocation commit or roll back atomically (CASA AL2 2.2.2).
    Covers both browser ('self') and trusted-device ('device:*') owner tokens.
    """
    _lock_owner_lineage(connection, user_id)
    now_ms = int(datetime.now(tz=timezone.utc).timestamp() * 1000)
    preserve_token = str(preserve_token_id or "").strip() or None
    preserve_agent = str(preserve_agent_id or "self").strip() or "self"

    caller_grant_id: Optional[int] = None
    if preserve_agent == "self" and preserve_token:
        raw_id = connection.execute(
            text(
                "SELECT MIN(id) FROM internal_access_events "
                "WHERE user_id = :user_id AND agent_id = 'self' "
                "  AND scope = 'vault.owner' AND action = 'CONSENT_GRANTED' "
                "  AND token_id = :token_id"
            ),
            {"user_id": user_id, "token_id": preserve_token},
        ).scalar_one_or_none()
        if raw_id is not None:
            caller_grant_id = int(raw_id)

    other_rows = (
        connection.execute(
            text(
                "SELECT DISTINCT token_id FROM internal_access_events "
                "WHERE user_id = :user_id "
                "  AND (agent_id = 'self' OR agent_id LIKE 'device:%') "
                "  AND scope = 'vault.owner' AND action = 'CONSENT_GRANTED' "
                "  AND expires_at > :now_ms"
            ),
            {"user_id": user_id, "now_ms": now_ms},
        )
        .scalars()
        .all()
    )
    other_tokens = [
        str(tok)
        for tok in other_rows
        if tok and (preserve_token is None or str(tok) != preserve_token)
    ]

    receipt_records: list[dict[str, Any]] = []

    # 1. Revoke all other 'self' (browser/web) vault.owner sessions.
    self_revoke_token_id = (
        f"REVOKED_EXCEPT_GRANT:{caller_grant_id}:{now_ms}"
        if caller_grant_id is not None
        else f"REVOKED_OTHER_SESSIONS:{now_ms}"
    )
    self_metadata: dict[str, Any] = {"reason": reason}
    if caller_grant_id is not None:
        self_metadata["except_grant_id"] = caller_grant_id
    self_metadata_json = json.dumps(self_metadata)

    self_event_id = connection.execute(
        text(
            "INSERT INTO internal_access_events "
            "(token_id, user_id, agent_id, scope, action, request_id, "
            "scope_description, issued_at, expires_at, metadata) "
            "VALUES (:token_id, :user_id, 'self', 'vault.owner', 'REVOKED', "
            "NULL, :scope_description, :issued_at, NULL, :metadata) "
            "RETURNING id"
        ),
        {
            "token_id": self_revoke_token_id,
            "user_id": user_id,
            "scope_description": f"Revoke other sessions ({reason})",
            "issued_at": now_ms,
            "metadata": self_metadata_json,
        },
    ).scalar_one()
    receipt_records.append(
        {
            "event_id": int(self_event_id),
            "issued_at": now_ms,
            "data": {
                "token_id": self_revoke_token_id,
                "user_id": user_id,
                "agent_id": "self",
                "scope": "vault.owner",
                "action": "REVOKED",
                "metadata": self_metadata_json,
            },
        }
    )

    # 2. Revoke all other trusted-device ('device:*') vault.owner capabilities.
    # Device admission orders by issued_at DESC, so bump issued_at strictly past
    # the latest device grant timestamp even for same-millisecond writes.
    device_rows = (
        connection.execute(
            text(
                "SELECT agent_id, MAX(issued_at) AS max_issued_at "
                "FROM internal_access_events "
                "WHERE user_id = :user_id AND agent_id LIKE 'device:%' "
                "  AND scope = 'vault.owner' AND action = 'CONSENT_GRANTED' "
                "  AND expires_at > :now_ms "
                "GROUP BY agent_id"
            ),
            {"user_id": user_id, "now_ms": now_ms},
        )
        .mappings()
        .all()
    )
    for idx, dev_row in enumerate(device_rows):
        dev_agent_id = str(dev_row["agent_id"] or "")
        if not dev_agent_id or dev_agent_id == preserve_agent:
            continue
        dev_revoked_at = max(now_ms, int(dev_row["max_issued_at"] or 0) + 1)
        dev_revoke_token_id = f"REVOKED_DEVICE_SESSION:{dev_revoked_at}:{idx}"
        dev_metadata_json = json.dumps({"reason": reason, "agent_id": dev_agent_id})
        dev_event_id = connection.execute(
            text(
                "INSERT INTO internal_access_events "
                "(token_id, user_id, agent_id, scope, action, request_id, "
                "scope_description, issued_at, expires_at, metadata) "
                "VALUES (:token_id, :user_id, :agent_id, 'vault.owner', 'REVOKED', "
                "NULL, :scope_description, :issued_at, NULL, :metadata) "
                "RETURNING id"
            ),
            {
                "token_id": dev_revoke_token_id,
                "user_id": user_id,
                "agent_id": dev_agent_id,
                "scope_description": f"Revoke other device session ({reason})",
                "issued_at": dev_revoked_at,
                "metadata": dev_metadata_json,
            },
        ).scalar_one()
        receipt_records.append(
            {
                "event_id": int(dev_event_id),
                "issued_at": dev_revoked_at,
                "data": {
                    "token_id": dev_revoke_token_id,
                    "user_id": user_id,
                    "agent_id": dev_agent_id,
                    "scope": "vault.owner",
                    "action": "REVOKED",
                    "metadata": dev_metadata_json,
                },
            }
        )

    return other_tokens, receipt_records


async def finalize_revoked_owner_sessions(
    other_tokens: list[str],
    receipt_records: list[dict[str, Any]],
    *,
    reason: str = "passphrase_changed",
) -> None:
    """Apply in-memory eviction and audit receipts only after DB commit succeeds."""
    from hushh_mcp.consent.token import revoke_token

    for tok in other_tokens:
        revoke_token(tok)
    for rec in receipt_records:
        await append_event_receipt(
            rec["data"],
            issued_at=rec["issued_at"],
            event_id=rec["event_id"],
            internal=True,
        )
    logger.info(
        "vault.other_sessions_revoked reason=%s revoked_in_memory=%d events=%d",
        reason,
        len(other_tokens),
        len(receipt_records),
    )


def _token_fingerprint(token: str) -> str:
    """Return a 12-char SHA-256 fingerprint for safe log messages."""
    return hashlib.sha256(token.encode()).hexdigest()[:12]


def _background_scan_limit() -> int:
    raw = os.getenv(_BACKGROUND_SCAN_LIMIT_ENV, "").strip()
    if not raw:
        return _DEFAULT_BACKGROUND_SCAN_LIMIT
    try:
        value = int(raw)
    except ValueError:
        logger.warning(
            "Invalid %s=%r; using default %d",
            _BACKGROUND_SCAN_LIMIT_ENV,
            raw,
            _DEFAULT_BACKGROUND_SCAN_LIMIT,
        )
        return _DEFAULT_BACKGROUND_SCAN_LIMIT
    return max(100, min(value, 10000))


class ConsentDBService:
    """
    Service layer for consent database operations.

    All consent-related database queries go through this service.
    """

    def __init__(self):
        self._db = None

    def _get_db(self):
        """Get database client (private - ONLY for internal service use)."""
        if self._db is None:
            self._db = get_db()
        return self._db

    @staticmethod
    def _normalize_agent_id(agent_id: Optional[str]) -> str:
        return str(agent_id or "").strip().lower()

    @staticmethod
    def _normalize_user_ids(user_id: str, user_ids: Optional[List[str]] = None) -> List[str]:
        values = [user_id, *(user_ids or [])]
        normalized: List[str] = []
        seen: set[str] = set()
        for value in values:
            item = str(value or "").strip()
            if not item or item in seen:
                continue
            seen.add(item)
            normalized.append(item)
        return normalized or [str(user_id or "").strip()]

    @classmethod
    def _apply_user_filter(cls, query: Any, user_id: str, user_ids: Optional[List[str]] = None):
        normalized_ids = cls._normalize_user_ids(user_id, user_ids)
        if len(normalized_ids) == 1:
            return query.eq("user_id", normalized_ids[0])
        return query.in_("user_id", normalized_ids)

    @classmethod
    def _is_internal_event(
        cls,
        *,
        agent_id: Optional[str],
        action: Optional[str],
        scope: Optional[str],
    ) -> bool:
        normalized_agent = cls._normalize_agent_id(agent_id)
        normalized_action = str(action or "").strip().upper()
        normalized_scope = str(scope or "").strip().lower()

        if normalized_action == "OPERATION_PERFORMED":
            return True
        if normalized_action in {
            "NOTIFICATION_SENT",
            "REMINDER_SENT",
            "NOTIFICATION_OPENED",
        }:
            return True
        if normalized_agent in {"self", "agent_kai", "kai"}:
            return True
        if normalized_agent == "personal_agent" and normalized_action == "POD_ACCESS_ALLOWED":
            return True
        if normalized_scope == "vault.owner" and (
            normalized_agent in {"", "system"} or normalized_agent.startswith("device:")
        ):
            return True
        return False

    @classmethod
    def _is_external_audit_row(cls, row: Dict[str, Any]) -> bool:
        return not cls._is_internal_event(
            agent_id=row.get("agent_id"),
            action=row.get("action"),
            scope=row.get("scope"),
        )

    @staticmethod
    def _parse_metadata(metadata: Any) -> Dict[str, Any]:
        if isinstance(metadata, dict):
            return metadata
        if isinstance(metadata, str):
            try:
                parsed = json.loads(metadata)
                return parsed if isinstance(parsed, dict) else {}
            except json.JSONDecodeError:
                return {}
        return {}

    @staticmethod
    def _iso(value: Any) -> str | None:
        """Stringify a DB-driver datetime before it leaves this service.

        Consent Center rows reach the live voice agent too; a raw datetime
        surviving into a tool result crashes the session's plain json.dumps
        with no result ever reaching the user.
        """
        if value is None:
            return None
        if isinstance(value, datetime):
            if value.tzinfo is None:
                value = value.replace(tzinfo=timezone.utc)
            return str(value.astimezone(timezone.utc).isoformat())
        return str(value)

    @classmethod
    def _effective_pending_timeout_at(cls, row: Dict[str, Any]) -> int | None:
        poll_timeout_at = row.get("poll_timeout_at")
        if isinstance(poll_timeout_at, (int, float)):
            return int(poll_timeout_at)
        expires_at = row.get("expires_at")
        if isinstance(expires_at, (int, float)):
            return int(expires_at)
        return None

    @classmethod
    def _normalize_wrapped_key_bundle(cls, value: Any) -> Dict[str, Any] | None:
        parsed = cls._parse_metadata(value)
        if not isinstance(parsed, dict):
            return None
        wrapped_export_key = str(parsed.get("wrapped_export_key") or "").strip()
        wrapped_key_iv = str(parsed.get("wrapped_key_iv") or "").strip()
        wrapped_key_tag = str(parsed.get("wrapped_key_tag") or "").strip()
        sender_public_key = str(parsed.get("sender_public_key") or "").strip()
        if not all([wrapped_export_key, wrapped_key_iv, wrapped_key_tag, sender_public_key]):
            return None
        return {
            "wrapped_export_key": wrapped_export_key,
            "wrapped_key_iv": wrapped_key_iv,
            "wrapped_key_tag": wrapped_key_tag,
            "sender_public_key": sender_public_key,
            "wrapping_alg": str(parsed.get("wrapping_alg") or "X25519-AES256-GCM").strip()
            or "X25519-AES256-GCM",
            "connector_key_id": str(parsed.get("connector_key_id") or "").strip() or None,
        }

    @classmethod
    def _normalize_string_list(cls, value: Any) -> List[str]:
        raw_items: List[Any]
        if isinstance(value, list):
            raw_items = value
        elif isinstance(value, str):
            try:
                parsed = json.loads(value)
            except json.JSONDecodeError:
                return []
            if not isinstance(parsed, list):
                return []
            raw_items = parsed
        else:
            return []
        return [str(item).strip() for item in raw_items if str(item).strip()]

    @staticmethod
    def _normalize_refresh_status(value: Any) -> str:
        normalized = str(value or "").strip().lower()
        if normalized in {
            "current",
            "refresh_pending",
            "refresh_failed",
            "stale",
            "scope_retired",
            "key_rebind_required",
        }:
            return normalized
        return "current"

    def _normalize_export_row(self, row: Dict[str, Any] | None) -> Dict[str, Any] | None:
        if not isinstance(row, dict):
            return None

        wrapped_key_bundle = self._normalize_wrapped_key_bundle(row.get("wrapped_key_bundle"))
        if wrapped_key_bundle is None:
            wrapped_key_bundle = self._normalize_wrapped_key_bundle(row.get("export_key"))

        legacy_export_key = str(row.get("export_key") or "").strip() or None
        is_strict_zero_knowledge = bool(
            isinstance(wrapped_key_bundle, dict) and wrapped_key_bundle.get("wrapped_export_key")
        )
        legacy_export_key_present = bool(legacy_export_key) and not is_strict_zero_knowledge

        export_revision_raw = row.get("export_revision")
        try:
            export_revision = int(export_revision_raw or 1)
        except Exception:
            export_revision = 1

        connector_key_id = str(row.get("connector_key_id") or "").strip() or None
        if connector_key_id is None and wrapped_key_bundle is not None:
            connector_key_id = wrapped_key_bundle.get("connector_key_id")

        connector_wrapping_alg = (
            str(row.get("connector_wrapping_alg") or "").strip()
            or (
                str(wrapped_key_bundle.get("wrapping_alg") or "").strip()
                if wrapped_key_bundle
                else ""
            )
            or "X25519-AES256-GCM"
        )
        envelope_aad = self._parse_metadata(row.get("envelope_aad")) or None

        return {
            "consent_token": str(row.get("consent_token") or "").strip() or None,
            "user_id": str(row.get("user_id") or "").strip() or None,
            "encrypted_data": row.get("encrypted_data"),
            "iv": row.get("iv"),
            "tag": row.get("tag"),
            "scope": str(row.get("scope") or "").strip() or None,
            "expires_at": row.get("expires_at"),
            "created_at": row.get("created_at"),
            "wrapped_key_bundle": wrapped_key_bundle,
            "connector_key_id": connector_key_id,
            "connector_wrapping_alg": connector_wrapping_alg,
            "export_revision": export_revision,
            "export_generated_at": row.get("export_generated_at") or row.get("created_at"),
            "source_content_revision": row.get("source_content_revision"),
            "source_manifest_revision": row.get("source_manifest_revision"),
            "refresh_status": self._normalize_refresh_status(row.get("refresh_status")),
            "refresh_policy": normalize_refresh_policy(row.get("refresh_policy")),
            "export_id": normalized_export_identity(row, envelope_aad),
            "envelope_version": int(row.get("envelope_version") or 1),
            "grant_id": str(row.get("grant_id") or "").strip() or None,
            "app_id": str(row.get("app_id") or "").strip() or None,
            "scope_handle": str(row.get("scope_handle") or "").strip() or None,
            "recipient_key_fingerprint": str(row.get("recipient_key_fingerprint") or "").strip()
            or None,
            "payload_algorithm": str(row.get("payload_algorithm") or "AES-256-GCM").strip()
            or "AES-256-GCM",
            "envelope_aad": envelope_aad,
            "envelope_aad_sha256": str(row.get("envelope_aad_sha256") or "").strip() or None,
            "ciphertext_sha256": str(row.get("ciphertext_sha256") or "").strip() or None,
            "ciphertext_bytes": int(row.get("ciphertext_bytes") or 0) or None,
            "is_strict_zero_knowledge": is_strict_zero_knowledge,
            "legacy_export_key_present": legacy_export_key_present,
        }

    @classmethod
    def _requester_label(cls, agent_id: str | None, metadata: Dict[str, Any]) -> str:
        for key in (
            "requester_label",
            "developer_app_display_name",
            "requester_entity_id",
        ):
            value = str(metadata.get(key) or "").strip()
            if value:
                return value
        return str(agent_id or "").strip() or "Requester"

    @classmethod
    def _request_url(
        cls,
        *,
        request_id: str | None,
        metadata: Dict[str, Any],
    ) -> str | None:
        existing = str(metadata.get("request_url") or "").strip()
        if existing:
            return existing
        bundle_id = str(metadata.get("bundle_id") or "").strip() or None
        if request_id or bundle_id:
            return build_consent_request_url(request_id=request_id, bundle_id=bundle_id)
        return None

    @staticmethod
    def _metadata_scope_list(metadata: Dict[str, Any], key: str) -> list[str]:
        raw_value = metadata.get(key)
        if not isinstance(raw_value, list):
            return []
        values: list[str] = []
        for item in raw_value:
            normalized = str(item or "").strip()
            if normalized:
                values.append(normalized)
        return values

    @classmethod
    def _pending_row_to_payload(
        cls,
        row: Dict[str, Any],
        *,
        notification_opened_at: int | None = None,
    ) -> Dict[str, Any]:
        metadata = cls._parse_metadata(row.get("metadata"))
        poll_timeout_at = cls._effective_pending_timeout_at(row)
        existing_granted_scopes = cls._metadata_scope_list(metadata, "existing_granted_scopes")
        additional_access_summary = (
            str(metadata.get("additional_access_summary") or "").strip() or None
        )
        is_scope_upgrade = bool(metadata.get("is_scope_upgrade"))
        return {
            "id": row.get("request_id"),
            "developer": row.get("agent_id"),
            "agent_id": row.get("agent_id"),
            "requesterLabel": cls._requester_label(row.get("agent_id"), metadata),
            "requesterImageUrl": metadata.get("requester_image_url"),
            "requesterWebsiteUrl": metadata.get("requester_website_url"),
            "scope": row.get("scope"),
            "scopeDescription": row.get("scope_description"),
            "requestedAt": cls._iso(row.get("issued_at")),
            "pollTimeoutAt": poll_timeout_at,
            "approvalTimeoutAt": poll_timeout_at,
            "approvalTimeoutMinutes": metadata.get("approval_timeout_minutes"),
            "expiryHours": metadata.get("expiry_hours", 24),
            "reason": metadata.get("reason"),
            "requestUrl": cls._request_url(
                request_id=row.get("request_id"),
                metadata=metadata,
            ),
            "metadata": metadata,
            "bundleId": metadata.get("bundle_id"),
            "bundleLabel": metadata.get("bundle_label"),
            "bundleScopeCount": metadata.get("bundle_scope_count"),
            "isScopeUpgrade": is_scope_upgrade,
            "existingGrantedScopes": existing_granted_scopes,
            "additionalAccessSummary": additional_access_summary,
            "notificationOpenedAt": notification_opened_at,
            "notificationAcknowledged": notification_opened_at is not None,
        }

    @staticmethod
    def _scope_priority(granted_scope: str, requested_scope: str) -> tuple[int, int]:
        if granted_scope == requested_scope:
            return (4, 0)
        if granted_scope == "vault.owner":
            return (1, 0)
        if granted_scope == "pkm.read":
            return (2, 0)
        generator = get_scope_generator()
        if generator.is_dynamic_scope(granted_scope) and generator.is_dynamic_scope(
            requested_scope
        ):
            _domain, path, _wildcard = generator.parse_scope(granted_scope)
            depth = len(path.split(".")) if path else 0
            return (3, depth)
        return (0, 0)

    @classmethod
    def _coverage_kind(cls, granted_scope: str, requested_scope: str) -> str:
        return "exact" if granted_scope == requested_scope else "superset"

    @classmethod
    def _sort_covering_tokens(
        cls,
        tokens: List[Dict[str, Any]],
        requested_scope: str,
    ) -> List[Dict[str, Any]]:
        return sorted(
            tokens,
            key=lambda token: (
                cls._scope_priority(str(token.get("scope") or ""), requested_scope)[0],
                cls._scope_priority(str(token.get("scope") or ""), requested_scope)[1],
                int(token.get("issued_at") or 0),
            ),
            reverse=True,
        )

    @staticmethod
    def _is_missing_internal_access_events_error(exc: Exception) -> bool:
        message = str(exc)
        return "internal_access_events" in message and (
            "does not exist" in message or "UndefinedTable" in message
        )

    async def _get_legacy_internal_rows(
        self,
        user_id: str,
        *,
        agent_id: Optional[str] = None,
        scope: Optional[str] = None,
        actions: Optional[List[str]] = None,
        limit: Optional[int] = None,
    ) -> List[Dict[str, Any]]:
        """Fallback for older databases that still store self activity in consent_audit."""
        db = self._get_db()
        query = db.table("consent_audit").select("*").eq("user_id", user_id)
        if actions:
            query = query.in_("action", actions)
        query = query.order("issued_at", desc=True)
        if limit:
            query = query.limit(limit)

        response = await asyncio.to_thread(query.execute)
        rows: List[Dict[str, Any]] = []
        for row in response.data or []:
            row_scope = row.get("scope")
            row_agent_id = row.get("agent_id") or ""
            if not self._is_internal_event(
                agent_id=row_agent_id,
                action=row.get("action"),
                scope=row_scope,
            ):
                continue
            if agent_id and row_agent_id != agent_id:
                continue
            if scope and row_scope != scope:
                continue
            rows.append(row)
        return rows

    # =========================================================================
    # Pending Requests
    # =========================================================================

    async def fetch_user_audit_rows(
        self,
        user_id: str,
        *,
        user_ids: Optional[List[str]] = None,
        limit: Optional[int] = None,
    ) -> List[Dict[str, Any]]:
        """Fetch an owner's `consent_audit` rows once, ordered newest-first."""
        db = self._get_db()
        query = db.table("consent_audit").select("*")
        query = self._apply_user_filter(query, user_id, user_ids).order("issued_at", desc=True)
        if limit is not None:
            query = query.limit(limit)
        response = await asyncio.to_thread(query.execute)
        return list(response.data or [])

    async def get_pending_requests(
        self,
        user_id: str,
        *,
        user_ids: Optional[List[str]] = None,
        prefetched_rows: Optional[List[Dict[str, Any]]] = None,
        include_notification_opened: bool = True,
    ) -> List[Dict]:
        """
        Get pending consent requests for a user.
        A request is pending if it has REQUESTED action with no resolution.

        Note: This uses Python post-processing to handle DISTINCT ON logic
        since Cloud SQL REST API doesn't support complex SQL.
        """
        now_ms = int(datetime.now(tz=timezone.utc).timestamp() * 1000)

        if prefetched_rows is not None:
            audit_rows = prefetched_rows
        else:
            # Fetch all relevant rows (we'll filter in Python)
            # Note: Cannot use .neq("request_id", None) - SQL "!= NULL" is always NULL (not true)
            # Instead, fetch all rows and filter request_id IS NOT NULL in Python
            audit_rows = await self.fetch_user_audit_rows(user_id, user_ids=user_ids)

        # Post-process to get latest per request_id (DISTINCT ON equivalent)
        latest_per_request = {}
        for row in audit_rows:
            if not self._is_external_audit_row(row):
                continue
            request_id = row.get("request_id")
            if not request_id:
                continue

            # Keep only the latest entry per request_id
            if request_id not in latest_per_request:
                latest_per_request[request_id] = row
            else:
                # Compare issued_at timestamps
                current_issued = latest_per_request[request_id].get("issued_at", 0)
                new_issued = row.get("issued_at", 0)
                if new_issued > current_issued:
                    latest_per_request[request_id] = row

        opened_at_by_request: Dict[str, int] = {}
        if include_notification_opened and latest_per_request:
            notification_opened_events = await self.list_internal_request_events(
                list(latest_per_request.keys()),
                actions=["NOTIFICATION_OPENED"],
            )
            for event in notification_opened_events:
                request_id = str(event.get("request_id") or "").strip()
                if not request_id:
                    continue
                issued_at = event.get("issued_at")
                if not isinstance(issued_at, int):
                    continue
                opened_at_by_request[request_id] = max(
                    opened_at_by_request.get(request_id, 0), issued_at
                )

        # Filter to only REQUESTED actions that haven't timed out
        results = []
        for request_id, row in latest_per_request.items():
            if row.get("action") == "REQUESTED":
                if is_source_library_pkm_scope(str(row.get("scope") or "")):
                    continue
                poll_timeout_at = self._effective_pending_timeout_at(row)
                if poll_timeout_at is None or poll_timeout_at > now_ms:
                    notification_opened_at = opened_at_by_request.get(request_id) or None
                    results.append(
                        self._pending_row_to_payload(
                            row,
                            notification_opened_at=notification_opened_at,
                        )
                    )

        # Sort by issued_at descending
        results.sort(key=lambda x: x.get("requestedAt", 0), reverse=True)

        return results

    async def get_pending_by_request_id(
        self,
        user_id: str,
        request_id: str,
        *,
        user_ids: Optional[List[str]] = None,
    ) -> Optional[Dict]:
        """Get a specific pending request by request_id."""
        db = self._get_db()

        query = db.table("consent_audit").select("*")
        response = (
            self._apply_user_filter(query, user_id, user_ids)
            .eq("request_id", request_id)
            .order("issued_at", desc=True)
            .limit(1)
            .execute()
        )

        if response.data and len(response.data) > 0:
            row = response.data[0]
            if not self._is_external_audit_row(row):
                return None
            if row.get("action") == "REQUESTED":
                notification_events = await self.list_internal_request_events(
                    [request_id],
                    actions=["NOTIFICATION_OPENED"],
                )
                notification_opened_at: int | None = None
                for event in notification_events:
                    issued_at = event.get("issued_at")
                    if isinstance(issued_at, int):
                        notification_opened_at = max(notification_opened_at or 0, issued_at)
                pending = self._pending_row_to_payload(
                    row,
                    notification_opened_at=notification_opened_at,
                )
                return {
                    "request_id": pending.get("id"),
                    "user_id": row.get("user_id") or user_id,
                    "developer": pending.get("developer"),
                    "agent_id": pending.get("agent_id"),
                    "requester_label": pending.get("requesterLabel"),
                    "requester_image_url": pending.get("requesterImageUrl"),
                    "requester_website_url": pending.get("requesterWebsiteUrl"),
                    "scope": pending.get("scope"),
                    "scope_description": pending.get("scopeDescription"),
                    "poll_timeout_at": pending.get("pollTimeoutAt"),
                    "issued_at": pending.get("requestedAt"),
                    "request_url": pending.get("requestUrl"),
                    "reason": pending.get("reason"),
                    "metadata": pending.get("metadata"),
                    "bundle_id": pending.get("bundleId"),
                    "bundle_label": pending.get("bundleLabel"),
                    "bundle_scope_count": pending.get("bundleScopeCount"),
                    "is_scope_upgrade": pending.get("isScopeUpgrade"),
                    "existing_granted_scopes": pending.get("existingGrantedScopes"),
                    "additional_access_summary": pending.get("additionalAccessSummary"),
                }
        return None

    async def mark_pending_request_opened(
        self,
        *,
        user_id: str,
        request_id: str | None = None,
        bundle_id: str | None = None,
        opened_via: str | None = None,
        user_ids: Optional[List[str]] = None,
    ) -> Dict[str, Any] | None:
        normalized_request_id = str(request_id or "").strip()
        normalized_bundle_id = str(bundle_id or "").strip()
        if not normalized_request_id and not normalized_bundle_id:
            return None

        db = self._get_db()
        query = db.table("consent_audit").select("*")
        response = (
            self._apply_user_filter(query, user_id, user_ids)
            .order("issued_at", desc=True)
            .execute()
        )

        now_ms = int(datetime.now(tz=timezone.utc).timestamp() * 1000)
        matched_row: Dict[str, Any] | None = None
        for row in response.data or []:
            if not self._is_external_audit_row(row):
                continue
            candidate_request_id = str(row.get("request_id") or "").strip()
            if normalized_request_id and candidate_request_id != normalized_request_id:
                continue
            metadata = self._parse_metadata(row.get("metadata"))
            candidate_bundle_id = str(metadata.get("bundle_id") or "").strip()
            if (
                normalized_bundle_id
                and not normalized_request_id
                and candidate_bundle_id != normalized_bundle_id
            ):
                continue
            if row.get("action") != "REQUESTED":
                return None
            if is_source_library_pkm_scope(str(row.get("scope") or "")):
                return None
            poll_timeout_at = self._effective_pending_timeout_at(row)
            if poll_timeout_at is not None and poll_timeout_at <= now_ms:
                return None
            matched_row = row
            break

        if matched_row is None:
            return None

        resolved_request_id = str(matched_row.get("request_id") or "").strip()
        resolved_metadata = self._parse_metadata(matched_row.get("metadata"))
        resolved_bundle_id = str(resolved_metadata.get("bundle_id") or "").strip() or None
        await self.insert_event(
            user_id=str(matched_row.get("user_id") or user_id).strip() or user_id,
            agent_id="self",
            scope=str(matched_row.get("scope") or ""),
            action="NOTIFICATION_OPENED",
            request_id=resolved_request_id or None,
            scope_description=matched_row.get("scope_description"),
            metadata={
                "bundle_id": resolved_bundle_id,
                "opened_via": str(opened_via or "review").strip() or "review",
            },
        )
        return {
            "request_id": resolved_request_id or None,
            "bundle_id": resolved_bundle_id,
        }

    async def get_pending_request_for_scope(
        self,
        user_id: str,
        *,
        agent_id: str,
        scope: str,
    ) -> Optional[Dict]:
        """Return the newest still-pending exact request for one agent+scope."""
        db = self._get_db()
        now_ms = int(datetime.now(tz=timezone.utc).timestamp() * 1000)

        response = (
            db.table("consent_audit")
            .select("*")
            .eq("user_id", user_id)
            .eq("agent_id", agent_id)
            .eq("scope", scope)
            .order("issued_at", desc=True)
            .execute()
        )

        latest_per_request: dict[str, Dict[str, Any]] = {}
        for row in response.data or []:
            if not self._is_external_audit_row(row):
                continue
            request_id = str(row.get("request_id") or "").strip()
            if not request_id:
                continue
            current = latest_per_request.get(request_id)
            if current is None or int(row.get("issued_at") or 0) > int(
                current.get("issued_at") or 0
            ):
                latest_per_request[request_id] = row

        pending_rows = []
        for row in latest_per_request.values():
            if row.get("action") != "REQUESTED":
                continue
            if is_source_library_pkm_scope(str(row.get("scope") or "")):
                continue
            poll_timeout_at = self._effective_pending_timeout_at(row)
            if poll_timeout_at is not None and poll_timeout_at <= now_ms:
                continue
            pending_rows.append(row)

        if not pending_rows:
            return None

        pending_rows.sort(key=lambda row: int(row.get("issued_at") or 0), reverse=True)
        return self._pending_row_to_payload(pending_rows[0])

    # =========================================================================
    # Active Tokens
    # =========================================================================

    async def get_active_tokens(
        self,
        user_id: str,
        agent_id: Optional[str] = None,
        scope: Optional[str] = None,
        *,
        user_ids: Optional[List[str]] = None,
        prefetched_rows: Optional[List[Dict[str, Any]]] = None,
    ) -> List[Dict]:
        """
        Get active consent tokens for a user.
        Free grants retain latest-per-agent-and-scope lineage. Purchased terms
        remain independent exact grants and use commercial database time.
        """
        now_ms = int(datetime.now(tz=timezone.utc).timestamp() * 1000)

        if prefetched_rows is not None:
            candidate_rows = [
                row
                for row in prefetched_rows
                if row.get("action") in {"CONSENT_GRANTED", "REVOKED", "CONSENT_DENIED"}
            ]
        else:
            db = self._get_db()
            # Fetch all CONSENT_GRANTED and REVOKED actions
            query = db.table("consent_audit").select("*")
            built_query = (
                self._apply_user_filter(query, user_id, user_ids)
                .in_("action", ["CONSENT_GRANTED", "REVOKED", "CONSENT_DENIED"])
                .order("issued_at", desc=True)
            )
            response = await asyncio.to_thread(built_query.execute)
            candidate_rows = response.data or []

        from hushh_mcp.consent.paid_admission import active_external_grants

        return await active_external_grants(self, candidate_rows, user_id, agent_id, scope, now_ms)

    async def get_active_token_export_revisions(
        self,
        consent_tokens: List[str],
    ) -> Dict[str, int]:
        """Return current encrypted-export revisions for active consent tokens.

        This is metadata-only and intentionally batched.  Callers use it to
        decide whether an in-memory decrypted view can be reused; it never
        returns ciphertext or any decrypted information.
        """
        tokens = [str(token).strip() for token in consent_tokens if str(token).strip()]
        if not tokens:
            return {}
        try:
            query = (
                self._get_db()
                .table("consent_exports")
                .select("consent_token, export_revision")
                .in_("consent_token", tokens)
                .gt("expires_at", datetime.now(timezone.utc).isoformat())
            )
            response = await asyncio.to_thread(query.execute)
        except Exception as exc:
            logger.warning(
                "Failed to read consent export revisions error_type=%s",
                type(exc).__name__,
            )
            return {}

        revisions: Dict[str, int] = {}
        for row in response.data or []:
            token = str(row.get("consent_token") or "").strip()
            if not token:
                continue
            try:
                revision = int(row.get("export_revision") or 1)
            except (TypeError, ValueError):
                revision = 1
            revisions[token] = max(1, revision)
        return revisions

    async def _tombstoned_user_hashes(self, user_ids: List[str]) -> set[str]:
        """Return hashed user IDs present in `account_deletion_tombstones` in one query."""
        from hushh_mcp.services.account_deletion_lifecycle_service import (  # noqa: PLC0415
            account_deletion_user_hash,
        )

        hashes = sorted(
            {
                account_deletion_user_hash(uid)
                for uid in user_ids
                if isinstance(uid, str) and uid.strip()
            }
        )
        if not hashes:
            return set()
        try:
            query = (
                self._get_db()
                .table("account_deletion_tombstones")
                .select("user_id_hash")
                .in_("user_id_hash", hashes)
            )
            response = await asyncio.to_thread(query.execute)
            return {
                str(row.get("user_id_hash") or "").strip()
                for row in (response.data or [])
                if row.get("user_id_hash")
            }
        except Exception:  # noqa: BLE001 - lightweight test fakes may omit tombstone table
            return set()

    async def fetch_expired_consents(self):
        """Return only currently-effective expired external grants for active accounts.

        The consent ledger is append-only: a later ``REVOKED`` or new grant
        supersedes the older grant for the same user/agent/scope. The worker
        therefore scans the bounded recent ledger, retains the latest event
        per authority identity, excludes already-tombstoned deleted accounts
        (whose ``consent_audit`` writes are permanently barred by DB trigger),
        and returns only expired latest grants. It never reads or returns
        encrypted exports or consent payloads.
        """
        from hushh_mcp.services.account_deletion_lifecycle_service import (  # noqa: PLC0415
            account_deletion_user_hash,
        )
        from hushh_mcp.services.revocation_worker import ExpiredConsent

        now_ms = int(datetime.now(tz=timezone.utc).timestamp() * 1000)
        query = (
            self._get_db()
            .table("consent_audit")
            .select(_REVOCATION_CONSENT_COLUMNS)
            .in_("action", ["CONSENT_GRANTED", "REVOKED"])
            .order("issued_at", desc=True)
            .limit(_background_scan_limit())
        )
        response = await asyncio.to_thread(query.execute)
        latest_by_authority: dict[tuple[str, str, str], Dict[str, Any]] = {}
        for row in response.data or []:
            if not self._is_external_audit_row(row):
                continue
            key = (
                str(row.get("user_id") or ""),
                str(row.get("agent_id") or ""),
                str(row.get("scope") or ""),
            )
            if not all(key) or key in latest_by_authority:
                continue
            latest_by_authority[key] = row

        candidate_rows: list[Dict[str, Any]] = []
        for row in latest_by_authority.values():
            expires_at = row.get("expires_at")
            if (
                row.get("action") != "CONSENT_GRANTED"
                or not isinstance(expires_at, (int, float))
                or expires_at > now_ms
                or not row.get("id")
            ):
                continue
            candidate_rows.append(row)

        if not candidate_rows:
            return []

        tombstoned_hashes = await self._tombstoned_user_hashes(
            [str(row.get("user_id") or "") for row in candidate_rows]
        )
        skipped_tombstoned = 0
        expired: list[ExpiredConsent] = []
        for row in candidate_rows:
            uid = str(row.get("user_id") or "").strip()
            if tombstoned_hashes and uid and account_deletion_user_hash(uid) in tombstoned_hashes:
                skipped_tombstoned += 1
                continue
            expires_at = row["expires_at"]
            expired.append(
                ExpiredConsent(
                    consent_id=str(row["id"]),
                    token_id=str(row.get("token_id") or ""),
                    scope=str(row["scope"]),
                    expired_at=datetime.fromtimestamp(
                        expires_at / 1000,
                        tz=timezone.utc,
                    ),
                )
            )
        if skipped_tombstoned:
            logger.info(
                "consent_revocation.skipped_deleted_accounts count=%s",
                skipped_tombstoned,
            )
        return expired

    async def mark_consent_revoked(self, consent_id: str) -> None:
        """Append one revocation only if this expired grant remains current."""
        record_query = (
            self._get_db()
            .table("consent_audit")
            .select(_REVOCATION_CONSENT_COLUMNS)
            .eq("id", consent_id)
            .limit(1)
        )
        record_response = await asyncio.to_thread(record_query.execute)
        records = record_response.data or []
        if not records:
            return
        record = records[0]
        if not self._is_external_audit_row(record):
            return

        user_id = str(record.get("user_id") or "")
        agent_id = str(record.get("agent_id") or "")
        scope = str(record.get("scope") or "")
        if not user_id or not agent_id or not scope:
            return
        from hushh_mcp.services.account_deletion_lifecycle_service import (  # noqa: PLC0415
            account_deletion_user_hash,
        )

        tombstoned_hashes = await self._tombstoned_user_hashes([user_id])
        if account_deletion_user_hash(user_id) in tombstoned_hashes:
            return

        latest_query = (
            self._get_db()
            .table("consent_audit")
            .select(_REVOCATION_CONSENT_COLUMNS)
            .eq("user_id", user_id)
            .eq("agent_id", agent_id)
            .eq("scope", scope)
            .in_("action", ["CONSENT_GRANTED", "REVOKED"])
            .order("issued_at", desc=True)
            .limit(1)
        )
        latest_response = await asyncio.to_thread(latest_query.execute)
        latest_rows = latest_response.data or []
        latest = latest_rows[0] if latest_rows else None
        expires_at = record.get("expires_at")
        now_ms = int(datetime.now(tz=timezone.utc).timestamp() * 1000)
        if (
            not latest
            or str(latest.get("id") or "") != str(consent_id)
            or latest.get("action") != "CONSENT_GRANTED"
            or not isinstance(expires_at, (int, float))
            or expires_at > now_ms
        ):
            return
        await self.insert_event(
            user_id=user_id,
            agent_id=agent_id,
            scope=scope,
            action="REVOKED",
            token_id=str(record.get("token_id") or "") or None,
            request_id=str(record.get("request_id") or "") or None,
            scope_description=str(record.get("scope_description") or "") or None,
            expires_at=int(expires_at),
            metadata={"reason": "expired", "source": "consent_revocation_worker"},
        )

    async def find_covering_active_token(
        self,
        user_id: str,
        *,
        requested_scope: str,
        agent_id: Optional[str] = None,
        user_ids: Optional[List[str]] = None,
    ) -> Optional[Dict[str, Any]]:
        """Return the best active token whose granted scope covers the requested scope."""
        covering = await self.get_covering_active_tokens(
            user_id,
            requested_scope=requested_scope,
            agent_id=agent_id,
            user_ids=user_ids,
        )
        if not covering:
            return None
        return covering[0]

    async def get_covering_active_tokens(
        self,
        user_id: str,
        *,
        requested_scope: str,
        agent_id: Optional[str] = None,
        user_ids: Optional[List[str]] = None,
    ) -> List[Dict[str, Any]]:
        """Return all active covering tokens ordered by most-specific coverage."""
        active_tokens = await self.get_active_tokens(user_id, agent_id=agent_id, user_ids=user_ids)
        covering = [
            token
            for token in active_tokens
            if scope_matches(str(token.get("scope") or ""), requested_scope)
        ]
        return self._sort_covering_tokens(covering, requested_scope)

    async def get_superseded_active_tokens(
        self,
        user_id: str,
        *,
        requested_scope: str,
        agent_id: Optional[str] = None,
        user_ids: Optional[List[str]] = None,
    ) -> List[Dict[str, Any]]:
        """
        Return active narrower tokens that would be superseded by a newly approved broader scope.
        """
        active_tokens = await self.get_active_tokens(user_id, agent_id=agent_id, user_ids=user_ids)
        superseded = []
        for token in active_tokens:
            granted_scope = str(token.get("scope") or "")
            if not granted_scope or granted_scope == requested_scope:
                continue
            if scope_matches(requested_scope, granted_scope):
                superseded.append(token)
        return self._sort_covering_tokens(superseded, requested_scope)

    async def get_active_internal_tokens(
        self,
        user_id: str,
        agent_id: Optional[str] = None,
        scope: Optional[str] = None,
    ) -> List[Dict]:
        """Get active internal/self tokens without exposing them to the external consent ledger."""
        now_ms = int(datetime.now(tz=timezone.utc).timestamp() * 1000)
        try:
            db = self._get_db()
            query = (
                db.table("internal_access_events")
                .select("*")
                .eq("user_id", user_id)
                .in_("action", ["CONSENT_GRANTED", "REVOKED"])
                .order("issued_at", desc=True)
            )
            response_data = (await asyncio.to_thread(query.execute)).data or []
        except DatabaseExecutionError as exc:
            if not self._is_missing_internal_access_events_error(exc):
                raise
            logger.warning(
                "internal_access_events_missing fallback=consent_audit action=get_active_internal_tokens"
            )
            response_data = await self._get_legacy_internal_rows(
                user_id,
                agent_id=agent_id,
                scope=scope,
                actions=["CONSENT_GRANTED", "REVOKED"],
            )

        latest_per_agent_scope = {}
        for row in response_data:
            row_scope = row.get("scope")
            row_agent_id = row.get("agent_id") or ""
            if not row_scope:
                continue
            if agent_id and row_agent_id != agent_id:
                continue
            if scope and row_scope != scope:
                continue

            key = (row_agent_id, row_scope)
            current = latest_per_agent_scope.get(key)
            # Owner renewal/revocation uses insertion order, not worker clocks.
            order_field = "id" if key == ("self", "vault.owner") else "issued_at"
            if current is None or (row.get(order_field) or 0) > (current.get(order_field) or 0):
                latest_per_agent_scope[key] = row

        results = []
        for row in latest_per_agent_scope.values():
            if row.get("action") != "CONSENT_GRANTED":
                continue
            expires_at = row.get("expires_at")
            if expires_at is not None and expires_at <= now_ms:
                continue
            token_id = row.get("token_id")
            results.append(
                {
                    "id": (
                        token_id[:20] + "..."
                        if token_id and len(token_id) > 20
                        else str(row.get("id"))
                    ),
                    "user_id": user_id,
                    "scope": row.get("scope"),
                    "developer": row.get("agent_id"),
                    "agent_id": row.get("agent_id"),
                    "issued_at": row.get("issued_at"),
                    "expires_at": expires_at,
                    "time_remaining_ms": (expires_at - now_ms) if expires_at else 0,
                    "request_id": row.get("request_id"),
                    "token_id": token_id,
                    "scope_description": row.get("scope_description"),
                }
            )

        return results

    async def is_trusted_device_active(self, user_id: str, device_id: str) -> bool:
        """Confirm a device-bound principal is still active.

        Callers intentionally receive database errors rather than a fallback:
        device-bound owner capabilities must fail closed when revocation state
        cannot be confirmed.
        """

        def query_rows() -> List[Dict[str, Any]]:
            return (
                self._get_db()
                .table("trusted_devices")
                .select("device_id")
                .eq("user_id", user_id)
                .eq("device_id", device_id)
                .eq("status", "active")
                .limit(1)
                .execute()
                .data
                or []
            )

        rows = await asyncio.to_thread(query_rows)
        return bool(rows)

    async def is_token_active(
        self,
        user_id: str,
        scope: str,
        agent_id: Optional[str] = None,
        *,
        token_id: Optional[str] = None,
        conn: Any = None,
    ) -> bool:
        """Check the exact grant under its principal's revocation policy.

        ``token_id`` remains optional for callers asking whether any grant
        exists. Critical validation supplies it so a prior same-app/same-scope
        token cannot become valid again after reapproval or key rebinding.
        Self-owner renewals alone may overlap to each token's original expiry;
        any later owner revocation breaks every earlier grant's lineage.
        """
        now_ms = int(datetime.now(tz=timezone.utc).timestamp() * 1000)
        normalized_scope = str(scope or "").strip()
        if is_source_library_pkm_scope(normalized_scope):
            return False
        normalized_agent_id = agent_id or None
        if normalized_agent_id == "self" and normalized_scope == "vault.owner" and token_id:
            # One statement sees exact grant + subsequent revocations together.
            # No fallback to a different ledger or a merely newer owner grant.
            if conn is not None:
                from hushh_mcp.services.consent_event_authority import (
                    owner_lineage_active_in_transaction,
                )

                return await owner_lineage_active_in_transaction(conn, user_id, token_id, now_ms)
            return await asyncio.to_thread(
                owner_lineage_is_active, self._get_db(), user_id, token_id, now_ms
            )

        if token_id and normalized_scope.startswith("attr."):
            # Independent purchased terms are exact grants, not replaceable
            # latest-per-scope aliases. Existing free lineage remains separate.
            from hushh_mcp.consent.paid_admission import exact_paid_scope_admission

            paid = await exact_paid_scope_admission(
                self._get_db(), user_id, normalized_scope, normalized_agent_id, token_id
            )
            if paid is not None:
                return paid

        from hushh_mcp.services.consent_commerce_ports import active_lineage_rows

        rows = await active_lineage_rows(self, user_id, normalized_scope, normalized_agent_id)

        if not rows:
            return False

        row = rows[0]
        if row.get("action") != "CONSENT_GRANTED":
            return False
        if token_id is not None and str(row.get("token_id") or "") != token_id:
            return False

        expires_at = row.get("expires_at")
        if expires_at is not None and expires_at <= now_ms:
            return False
        from hushh_mcp.consent.paid_admission import paid_grant_is_admitted

        return await paid_grant_is_admitted(
            str(row.get("token_id") or ""), self._parse_metadata(row.get("metadata"))
        )

    async def was_recently_denied(
        self,
        user_id: str,
        scope: str,
        cooldown_seconds: int = 60,
        agent_id: Optional[str] = None,
    ) -> bool:
        """
        Check if consent was recently denied for user+scope.

        This prevents MCP from immediately re-requesting after a denial,
        which would cause duplicate toast notifications.
        """
        db = self._get_db()
        now_ms = int(datetime.now(tz=timezone.utc).timestamp() * 1000)
        cooldown_ms = cooldown_seconds * 1000
        cutoff_ms = now_ms - cooldown_ms

        response = (
            db.table("consent_audit")
            .select("action,issued_at")
            .eq("user_id", user_id)
            .eq("scope", scope)
            .eq("action", "CONSENT_DENIED")
            .gt("issued_at", cutoff_ms)
        )
        if agent_id:
            response = response.eq("agent_id", agent_id)

        response = response.order("issued_at", desc=True).limit(1).execute()

        return len(response.data) > 0 if response.data else False

    # =========================================================================
    # Audit Log
    # =========================================================================

    async def get_audit_log(
        self,
        user_id: str,
        page: int = 1,
        limit: Optional[int] = 50,
        *,
        user_ids: Optional[List[str]] = None,
        prefetched_rows: Optional[List[Dict[str, Any]]] = None,
    ) -> Dict:
        """Get paginated audit log for a user."""
        offset = (page - 1) * limit if limit is not None else 0
        now_ms = int(datetime.now(tz=timezone.utc).timestamp() * 1000)

        if prefetched_rows is not None:
            all_external = [row for row in prefetched_rows if self._is_external_audit_row(row)]
            total = len(all_external)
            sliced = (
                prefetched_rows[offset : offset + limit]
                if limit is not None
                else prefetched_rows[offset:]
            )
            filtered_rows = [row for row in sliced if self._is_external_audit_row(row)]
        else:
            db = self._get_db()
            # Get paginated results (TableQuery uses .limit/.offset, not .range)
            query = db.table("consent_audit").select("*")
            query = self._apply_user_filter(query, user_id, user_ids).order("issued_at", desc=True)
            if limit is not None:
                query = query.limit(limit).offset(offset)
            count_query = db.table("consent_audit").select("id,agent_id,action,scope")
            count_query = self._apply_user_filter(count_query, user_id, user_ids)

            def read_audit():
                return query.execute(), count_query.execute()

            response, count_response = await asyncio.to_thread(read_audit)
            total = len(
                [row for row in (count_response.data or []) if self._is_external_audit_row(row)]
            )
            filtered_rows = [
                row for row in (response.data or []) if self._is_external_audit_row(row)
            ]

        items = []
        for row in filtered_rows:
            # Parse metadata JSON if present
            metadata = self._parse_metadata(row.get("metadata")) or None

            token_id = row.get("token_id")
            items.append(
                {
                    "id": str(row.get("id")),
                    "token_id": (
                        token_id[:20] + "..."
                        if token_id and len(token_id) > 20
                        else token_id or "N/A"
                    ),
                    "agent_id": row.get("agent_id"),
                    "scope": row.get("scope"),
                    "action": row.get("action"),
                    "issued_at": row.get("issued_at"),
                    "expires_at": row.get("expires_at"),
                    "request_id": row.get("request_id"),
                    "scope_description": row.get("scope_description"),
                    "metadata": metadata,
                    # Detect timed out: REQUESTED with poll_timeout_at in the past
                    "is_timed_out": row.get("action") == "REQUESTED"
                    and row.get("poll_timeout_at")
                    and row.get("poll_timeout_at") < now_ms,
                }
            )

        return {
            "items": items,
            "total": total,
            "page": page,
            "limit": limit,
        }

    async def get_internal_activity_summary(self, user_id: str, limit: int = 8) -> Dict[str, Any]:
        """Return a small self/internal activity summary for a separate investor-facing surface."""
        now_ms = int(datetime.now(tz=timezone.utc).timestamp() * 1000)
        day_cutoff_ms = now_ms - (24 * 60 * 60 * 1000)
        try:
            db = self._get_db()
            recent_query = (
                db.table("internal_access_events")
                .select("*")
                .eq("user_id", user_id)
                .order("issued_at", desc=True)
                .limit(limit)
            )
            daily_query = (
                db.table("internal_access_events")
                .select("id")
                .eq("user_id", user_id)
                .gt("issued_at", day_cutoff_ms)
                .limit(5000)
            )

            def read_activity():
                return recent_query.execute(), daily_query.execute()

            recent_response, daily_response = await asyncio.to_thread(read_activity)
            recent_rows = recent_response.data or []
            daily_rows = daily_response.data or []
        except DatabaseExecutionError as exc:
            if not self._is_missing_internal_access_events_error(exc):
                raise
            logger.warning(
                "internal_access_events_missing fallback=consent_audit action=get_internal_activity_summary"
            )
            legacy_rows = await self._get_legacy_internal_rows(user_id, limit=5000)
            recent_rows = legacy_rows[:limit]
            daily_rows = [row for row in legacy_rows if (row.get("issued_at") or 0) > day_cutoff_ms]
        active_sessions = await self.get_active_internal_tokens(
            user_id,
            agent_id="self",
            scope="vault.owner",
        )

        recent_items = []
        for row in recent_rows:
            metadata = self._parse_metadata(row.get("metadata")) or None
            recent_items.append(
                {
                    "id": str(row.get("id") or row.get("token_id") or ""),
                    "agent_id": row.get("agent_id"),
                    "scope": row.get("scope"),
                    "action": row.get("action"),
                    "scope_description": row.get("scope_description"),
                    "issued_at": row.get("issued_at"),
                    "expires_at": row.get("expires_at"),
                    "metadata": metadata,
                }
            )

        return {
            "active_sessions": len(active_sessions),
            "recent_operations_24h": len(daily_rows),
            "last_activity_at": (recent_items[0].get("issued_at") if recent_items else None),
            "recent": recent_items,
        }

    async def delete_audit_log(
        self,
        user_id: str,
        *,
        agent_id: Optional[str] = None,
        request_id: Optional[str] = None,
        clear_all: bool = False,
    ) -> Dict:
        """
        Delete audit log rows for a user.

        Safety guards:
        - Disallow broad deletes unless clear_all=True.
        - Block delete when active consents would be impacted.
        """
        db = self._get_db()

        if not clear_all and not agent_id and not request_id:
            raise ValueError("At least one filter (agent_id or request_id) is required")

        # Deleting audit rows that are still driving active consents would create
        # inconsistent session state in the UI; require revoke-first behavior.
        active_tokens = await self.get_active_tokens(user_id)
        if clear_all and active_tokens:
            return {
                "deleted": 0,
                "blocked": True,
                "reason": "active_consents_present",
                "active_count": len(active_tokens),
            }

        if agent_id:
            active_for_agent = [
                token for token in active_tokens if token.get("agent_id") == agent_id
            ]
            if active_for_agent:
                return {
                    "deleted": 0,
                    "blocked": True,
                    "reason": "active_consents_present",
                    "active_count": len(active_for_agent),
                }

        if request_id:
            active_for_request = [
                token for token in active_tokens if token.get("request_id") == request_id
            ]
            if active_for_request:
                return {
                    "deleted": 0,
                    "blocked": True,
                    "reason": "active_consents_present",
                    "active_count": len(active_for_request),
                }

        delete_query = db.table("consent_audit").delete().eq("user_id", user_id)
        if agent_id:
            delete_query = delete_query.eq("agent_id", agent_id)
        if request_id:
            delete_query = delete_query.eq("request_id", request_id)

        response = delete_query.execute()
        deleted = len(response.data or [])

        return {
            "deleted": deleted,
            "blocked": False,
            "reason": None,
            "active_count": 0,
        }

    async def clear_system_pod_access_logs(
        self,
        user_id: str,
        *,
        user_ids: Optional[List[str]] = None,
    ) -> Dict[str, Any]:
        """Safely delete non-binding routine personal_agent POD_ACCESS_ALLOWED noise rows.

        Never touches consent_audit_receipts (cryptographic ledger), active grants,
        POD_ACCESS_DENIED refusals, or third-party consent trails.
        """
        db = self._get_db()
        delete_query = (
            db.table("consent_audit")
            .delete()
            .eq("agent_id", "personal_agent")
            .eq("action", "POD_ACCESS_ALLOWED")
        )
        delete_query = self._apply_user_filter(delete_query, user_id, user_ids)
        response = await asyncio.to_thread(delete_query.execute)
        deleted = len(response.data or [])
        return {"deleted": deleted, "ok": True}

    # =========================================================================
    # Event Insertion
    # =========================================================================

    async def record_export_read_once(
        self,
        *,
        user_id: str,
        agent_id: str,
        scope: str,
        request_id: str,
        metadata: Optional[Dict] = None,
    ) -> Optional[int]:
        """Atomically record a read per owner/request in a rolling one-hour window.

        The transaction lock covers lookup and insertion across workers. The
        normal audit-table triggers still run, but suppressed reads insert no
        row and produce no notification. Return None for a suppressed read.
        """

        def record():
            with self._get_db().engine.begin() as connection:
                if connection.dialect.name == "postgresql":
                    connection.execute(
                        text("SELECT pg_advisory_xact_lock(hashtextextended(:key, 0))"),
                        {"key": "export-read:" + json.dumps([user_id, request_id])},
                    )
                elif connection.dialect.name == "sqlite":
                    # Offline SQLite must acquire its writer lock before reading,
                    # including when the database is shared by separate processes.
                    connection.exec_driver_sql("BEGIN IMMEDIATE")
                else:
                    raise RuntimeError("Export read deduplication requires PostgreSQL or SQLite")
                issued_at = int(time.time() * 1000)
                last_read_at = connection.execute(
                    text("""SELECT issued_at FROM consent_audit
                        WHERE user_id = :user_id AND request_id = :request_id
                          AND action = 'EXPORT_READ'
                        ORDER BY issued_at DESC LIMIT 1"""),
                    {"user_id": user_id, "request_id": request_id},
                ).scalar_one_or_none()
                if last_read_at is not None and issued_at - int(last_read_at) < 3_600_000:
                    return None
                return connection.execute(
                    text("""INSERT INTO consent_audit
                        (token_id, user_id, agent_id, scope, action, request_id,
                         issued_at, metadata)
                        VALUES (:token_id, :user_id, :agent_id, :scope, 'EXPORT_READ',
                                :request_id, :issued_at, :metadata) RETURNING id"""),
                    {
                        "token_id": f"evt_{issued_at}",
                        "user_id": user_id,
                        "agent_id": agent_id,
                        "scope": scope,
                        "request_id": request_id,
                        "issued_at": issued_at,
                        "metadata": json.dumps(metadata) if metadata else None,
                    },
                ).scalar_one()

        return await asyncio.to_thread(record)

    async def insert_event(
        self,
        user_id: str,
        agent_id: str,
        scope: str,
        action: str,
        token_id: Optional[str] = None,
        request_id: Optional[str] = None,
        scope_description: Optional[str] = None,
        expires_at: Optional[int] = None,
        poll_timeout_at: Optional[int] = None,
        metadata: Optional[Dict] = None,
        connection: Any = None,
    ) -> int:
        """
        Insert a consent event into consent_audit table.

        Uses event-sourcing pattern - all actions (REQUESTED, GRANTED, DENIED, REVOKED)
        are separate events. The latest event per scope determines current state.

        Returns the event ID.
        """
        if self._is_internal_event(agent_id=agent_id, action=action, scope=scope):
            return await self.insert_internal_event(
                user_id=user_id,
                agent_id=agent_id,
                scope=scope,
                action=action,
                token_id=token_id,
                request_id=request_id,
                scope_description=scope_description,
                expires_at=expires_at,
                metadata=metadata,
            )

        from hushh_mcp.services.consent_commerce_ports import append_external_event

        return await append_external_event(
            self,
            {
                "user_id": user_id,
                "agent_id": agent_id,
                "scope": scope,
                "action": action,
                "token_id": token_id,
                "request_id": request_id,
                "scope_description": scope_description,
                "expires_at": expires_at,
                "poll_timeout_at": poll_timeout_at,
                "metadata": metadata,
            },
            connection,
        )

    async def insert_internal_event(
        self,
        user_id: str,
        agent_id: str,
        scope: str,
        action: str,
        token_id: Optional[str] = None,
        request_id: Optional[str] = None,
        scope_description: Optional[str] = None,
        expires_at: Optional[int] = None,
        metadata: Optional[Dict] = None,
    ) -> int:
        """Insert an internal/self activity event into the internal ledger."""
        db = self._get_db()
        issued_at = int(datetime.now(tz=timezone.utc).timestamp() * 1000)
        token_id = token_id or f"evt_{issued_at}"
        metadata_json = json.dumps(metadata) if metadata else None

        data = {
            "token_id": token_id,
            "user_id": user_id,
            "agent_id": agent_id,
            "scope": scope,
            "action": action,
            "request_id": request_id,
            "scope_description": scope_description,
            "issued_at": issued_at,
            "expires_at": expires_at,
            "metadata": metadata_json,
        }
        data = {k: v for k, v in data.items() if v is not None}

        def insert_event():
            try:
                return db.table("internal_access_events").insert(data).execute(), False
            except DatabaseExecutionError as exc:
                if not self._is_missing_internal_access_events_error(exc):
                    raise
                logger.warning(
                    "internal_access_events_missing fallback=consent_audit action=insert_internal_event"
                )
                return db.table("consent_audit").insert(data).execute(), True

        if agent_id == "self" and scope == "vault.owner" and action == "REVOKED":

            def insert_owner_revocation():
                # No legacy fallback: renewal and revocation must use one authority.
                with db.engine.begin() as connection:
                    _lock_owner_lineage(connection, user_id)
                    return connection.execute(
                        text(
                            "INSERT INTO internal_access_events "
                            "(token_id, user_id, agent_id, scope, action, request_id, "
                            "scope_description, issued_at, expires_at, metadata) "
                            "VALUES (:token_id, :user_id, :agent_id, :scope, :action, "
                            ":request_id, :scope_description, :issued_at, :expires_at, "
                            ":metadata) RETURNING id"
                        ),
                        {
                            "request_id": None,
                            "scope_description": None,
                            "expires_at": None,
                            "metadata": None,
                            **data,
                        },
                    ).scalar_one()

            event_id = await asyncio.to_thread(insert_owner_revocation)
            landed_in_primary_ledger = False
        else:
            response, landed_in_primary_ledger = await asyncio.to_thread(insert_event)
            event_id = response.data[0].get("id") if response.data else None

        await append_event_receipt(
            data,
            issued_at=issued_at,
            event_id=event_id,
            internal=not landed_in_primary_ledger,
        )

        return event_id if event_id is not None else issued_at

    async def renew_vault_owner_token(self, user_id: str, prior_token: str) -> dict:
        """Renew an authenticated proof only while its durable lineage is intact.

        The caller verifies signature and Firebase identity first. This transaction
        permits expired evidence but never treats it as usable data authorization.
        Revocation after the original grant breaks the lineage permanently, even
        when a later explicit unlock established a different grant.
        """
        from hushh_mcp.consent.token import (
            issue_token,
            validate_owner_renewal_proof,
            validate_token,
        )

        valid, _, _ = validate_owner_renewal_proof(prior_token, user_id)
        if not valid:
            raise VaultOwnerRenewalRejected("Invalid owner renewal proof")

        def renew():
            with self._get_db().engine.begin() as connection:
                _lock_owner_lineage(connection, user_id)
                params = {"user_id": user_id, "prior_token": prior_token}
                prior_id = connection.execute(
                    text("""
                    SELECT id FROM internal_access_events
                    WHERE user_id = :user_id AND agent_id = 'self'
                      AND scope = 'vault.owner' AND action = 'CONSENT_GRANTED'
                      AND token_id = :prior_token ORDER BY id ASC LIMIT 1
                """),
                    params,
                ).scalar_one_or_none()
                if prior_id is None:
                    raise VaultOwnerRenewalRejected("Owner grant not found")
                revoked = connection.execute(
                    text("""
                    SELECT id FROM internal_access_events
                    WHERE user_id = :user_id AND agent_id = 'self'
                      AND scope = 'vault.owner' AND action = 'REVOKED'
                      AND id > :prior_id
                      AND COALESCE(token_id, '') NOT LIKE ('REVOKED_EXCEPT_GRANT:' || CAST(:prior_id AS TEXT) || ':%')
                    LIMIT 1
                """),
                    {"user_id": user_id, "prior_id": prior_id},
                ).first()
                if revoked is not None:
                    raise VaultOwnerRenewalRejected("Owner grant lineage revoked")
                latest = (
                    connection.execute(
                        text("""
                    SELECT grant_event.token_id, grant_event.expires_at
                    FROM internal_access_events AS grant_event
                    WHERE grant_event.user_id = :user_id AND grant_event.agent_id = 'self'
                      AND grant_event.scope = 'vault.owner'
                      AND grant_event.action = 'CONSENT_GRANTED'
                      AND NOT EXISTS (
                        SELECT 1 FROM internal_access_events AS revoked
                        WHERE revoked.user_id = grant_event.user_id
                          AND revoked.agent_id = 'self' AND revoked.scope = 'vault.owner'
                          AND revoked.action = 'REVOKED' AND revoked.id > grant_event.id
                          AND COALESCE(revoked.token_id, '') NOT LIKE ('REVOKED_EXCEPT_GRANT:' || CAST(grant_event.id AS TEXT) || ':%')
                      )
                    ORDER BY grant_event.id DESC LIMIT 1
                """),
                        params,
                    )
                    .mappings()
                    .first()
                )
                now_ms = int(datetime.now(tz=timezone.utc).timestamp() * 1000)
                if latest and int(latest["expires_at"] or 0) > now_ms + 60 * 60 * 1000:
                    valid, _, payload = validate_token(latest["token_id"], "vault.owner")
                    if (
                        valid
                        and payload
                        and str(payload.user_id) == user_id
                        and str(payload.agent_id) == "self"
                        and payload.scope_str == "vault.owner"
                        and not payload.commercial
                    ):
                        return {
                            "token": latest["token_id"],
                            "expiresAt": latest["expires_at"],
                            "scope": "vault.owner",
                        }
                token = issue_token(user_id, "self", "vault.owner", expires_in_ms=86400000)
                connection.execute(
                    text("""
                    INSERT INTO internal_access_events
                    (token_id, user_id, agent_id, scope, action, issued_at, expires_at,
                     scope_description)
                    VALUES (:token_id, :user_id, 'self', 'vault.owner', 'CONSENT_GRANTED',
                            :issued_at, :expires_at, 'Vault owner session')
                """),
                    {
                        "token_id": token.token,
                        "user_id": user_id,
                        "issued_at": token.issued_at,
                        "expires_at": token.expires_at,
                    },
                )
                return {"token": token.token, "expiresAt": token.expires_at, "scope": "vault.owner"}

        return await asyncio.to_thread(renew)

    async def revoke_other_owner_sessions(
        self,
        user_id: str,
        *,
        preserve_token_id: Optional[str] = None,
        preserve_agent_id: Optional[str] = None,
        reason: str = "passphrase_changed",
    ) -> int:
        """Terminate all other active vault.owner sessions for a user (CASA AL2 2.2.2).

        Appends cross-instance REVOKED lineage events under the owner lineage lock
        for both 'self' and trusted-device ('device:*') capabilities while
        preserving only the caller's exact grant when present.
        """
        db = self._get_db()

        def _revoke_sync() -> tuple[list[str], list[dict[str, Any]]]:
            with db.engine.begin() as connection:
                return revoke_other_owner_sessions_on_connection(
                    connection,
                    user_id,
                    preserve_token_id=preserve_token_id,
                    preserve_agent_id=preserve_agent_id,
                    reason=reason,
                )

        other_tokens, receipt_records = await asyncio.to_thread(_revoke_sync)
        await finalize_revoked_owner_sessions(other_tokens, receipt_records, reason=reason)
        return len(other_tokens)

    async def get_timed_out_requests(self) -> List[Dict]:
        """
        Return REQUESTED rows that have passed poll_timeout_at and are still open.
        Used by the optional timeout job to emit TIMEOUT events over SSE.

        A request that already carries a resolving action (cancelled, denied,
        granted, revoked, or timed out) is excluded, so a withdrawn or answered
        request never gains a TIMEOUT row.
        """
        db = self._get_db()
        now_ms = int(datetime.now(tz=timezone.utc).timestamp() * 1000)
        scan_limit = _background_scan_limit()
        query = (
            db.table("consent_audit")
            .select(_BACKGROUND_CONSENT_COLUMNS)
            .eq("action", "REQUESTED")
            .order("issued_at", desc=True)
            .limit(scan_limit)
        )
        response = await asyncio.to_thread(query.execute)
        if response.count and response.count >= scan_limit:
            logger.info(
                "consent_timeout_scan_capped rows=%d limit=%d",
                response.count,
                scan_limit,
            )
        if not response.data:
            return []
        # Dedupe by request_id (keep latest by issued_at)
        by_req: Dict[str, Dict] = {}
        for row in response.data:
            rid = row.get("request_id")
            if not rid:
                continue
            if is_source_library_pkm_scope(str(row.get("scope") or "")):
                continue
            timeout_at = self._effective_pending_timeout_at(row)
            if timeout_at is None or timeout_at >= now_ms:
                continue
            if rid not in by_req or (row.get("issued_at") or 0) > (
                by_req[rid].get("issued_at") or 0
            ):
                by_req[rid] = row
        request_ids = list(by_req.keys())
        if not request_ids:
            return []
        # Which of these are already resolved (or already timed out)?
        resolved_query = (
            db.table("consent_audit")
            .select("request_id")
            .in_("action", _REQUEST_RESOLVED_ACTIONS)
            .in_("request_id", request_ids)
        )
        resolved_resp = await asyncio.to_thread(resolved_query.execute)
        already = {r.get("request_id") for r in (resolved_resp.data or []) if r.get("request_id")}
        return [by_req[rid] for rid in request_ids if rid not in already]

    async def emit_timeout_events(self) -> int:
        """
        Find REQUESTED rows that have timed out, insert TIMEOUT events (triggers NOTIFY → SSE).
        Returns the number of TIMEOUT events inserted.
        """
        from hushh_mcp.services.consent_center_service import requester_identity_metadata
        from hushh_mcp.services.consent_delivery_claims import (
            claim_delivery,
            timeout_emission_key,
        )

        rows = await self.get_timed_out_requests()
        count = 0
        for row in rows:
            try:
                # Every backend worker runs this job; one TIMEOUT row per request.
                if not await claim_delivery(
                    timeout_emission_key(str(row["user_id"]), str(row.get("request_id") or ""))
                ):
                    continue
                request_metadata = self._parse_metadata(row.get("metadata"))
                bundle_id = str(request_metadata.get("bundle_id") or "").strip()
                # The requester's doorbell (api-contracts.md) needs the bundle to
                # find its requester, and the owner's history needs the person.
                timeout_metadata = {
                    **requester_identity_metadata(request_metadata),
                    **({"bundle_id": bundle_id} if bundle_id else {}),
                }
                await self.insert_event(
                    user_id=row["user_id"],
                    agent_id=row.get("agent_id") or "system",
                    scope=row.get("scope") or "",
                    action="TIMEOUT",
                    request_id=row.get("request_id"),
                    scope_description=row.get("scope_description"),
                    metadata=timeout_metadata or None,
                )
                count += 1
            except Exception as e:
                logger.warning(
                    "Emit TIMEOUT event failed for request_id=%s: %s",
                    row.get("request_id"),
                    e,
                )
        return count

    async def list_internal_request_events(
        self,
        request_ids: List[str],
        *,
        actions: Optional[List[str]] = None,
        user_id: Optional[str] = None,
    ) -> List[Dict[str, Any]]:
        """Return internal notification/audit events keyed by request_id.

        ``user_id`` narrows the read to one owner, which lets the lookup use
        the ``(user_id, action)`` index instead of scanning by request id; a
        requester polling a request calls this on every poll.
        """
        if not request_ids:
            return []

        db = self._get_db()
        rows: List[Dict[str, Any]]

        try:
            query = db.table("internal_access_events").select(
                "request_id,action,issued_at,metadata,user_id,agent_id,scope"
            )
            if user_id:
                query = query.eq("user_id", user_id)
            query = query.in_("request_id", request_ids)
            if actions:
                query = query.in_("action", actions)
            query = query.order("issued_at", desc=False)
            rows = (await asyncio.to_thread(query.execute)).data or []
        except DatabaseExecutionError as exc:
            if not self._is_missing_internal_access_events_error(exc):
                raise
            logger.warning(
                "internal_access_events_missing fallback=consent_audit action=list_internal_request_events"
            )
            query = db.table("consent_audit").select(
                "request_id,action,issued_at,metadata,user_id,agent_id,scope"
            )
            if user_id:
                query = query.eq("user_id", user_id)
            query = query.in_("request_id", request_ids)
            if actions:
                query = query.in_("action", actions)
            query = query.order("issued_at", desc=False)
            legacy_rows = (await asyncio.to_thread(query.execute)).data or []
            rows = [
                row
                for row in legacy_rows
                if self._is_internal_event(
                    agent_id=row.get("agent_id"),
                    action=row.get("action"),
                    scope=row.get("scope"),
                )
            ]

        parsed_rows: List[Dict[str, Any]] = []
        for row in rows:
            parsed_rows.append({**row, "metadata": self._parse_metadata(row.get("metadata"))})
        return parsed_rows

    async def get_pending_notification_candidates(self) -> List[Dict[str, Any]]:
        """Return latest pending requests with enough metadata for reminder scheduling."""
        db = self._get_db()
        now_ms = int(datetime.now(tz=timezone.utc).timestamp() * 1000)
        scan_limit = _background_scan_limit()
        query = (
            db.table("consent_audit")
            .select(_BACKGROUND_CONSENT_COLUMNS)
            .in_("action", _BACKGROUND_CONSENT_ACTIONS)
            .order("issued_at", desc=True)
            .limit(scan_limit)
        )
        response = await asyncio.to_thread(query.execute)
        if response.count and response.count >= scan_limit:
            logger.info(
                "consent_notification_scan_capped rows=%d limit=%d",
                response.count,
                scan_limit,
            )

        latest_per_request: Dict[str, Dict[str, Any]] = {}
        for row in response.data or []:
            if not self._is_external_audit_row(row):
                continue
            request_id = row.get("request_id")
            if not request_id:
                continue
            current = latest_per_request.get(request_id)
            if current is None or (row.get("issued_at") or 0) > (current.get("issued_at") or 0):
                latest_per_request[request_id] = row

        pending_requests: List[Dict[str, Any]] = []
        for row in latest_per_request.values():
            if row.get("action") != "REQUESTED":
                continue
            if is_source_library_pkm_scope(str(row.get("scope") or "")):
                continue
            approval_timeout_at = self._effective_pending_timeout_at(row)
            if approval_timeout_at is None or approval_timeout_at <= now_ms:
                continue
            metadata = self._parse_metadata(row.get("metadata"))
            request_id = str(row.get("request_id") or "").strip() or None
            pending_requests.append(
                {
                    **row,
                    "metadata": metadata,
                    "approval_timeout_at": approval_timeout_at,
                    "approval_timeout_minutes": metadata.get("approval_timeout_minutes"),
                    "expiry_hours": metadata.get("expiry_hours"),
                    "requester_label": self._requester_label(row.get("agent_id"), metadata),
                    "requester_image_url": metadata.get("requester_image_url"),
                    "requester_website_url": metadata.get("requester_website_url"),
                    "reason": metadata.get("reason"),
                    "request_url": self._request_url(request_id=request_id, metadata=metadata),
                    "bundle_id": metadata.get("bundle_id"),
                    "bundle_label": metadata.get("bundle_label"),
                    "bundle_scope_count": metadata.get("bundle_scope_count"),
                }
            )

        pending_requests.sort(key=lambda item: item.get("issued_at") or 0, reverse=False)
        return pending_requests

    async def log_operation(
        self,
        user_id: str,
        operation: str,
        target: Optional[str] = None,
        metadata: Optional[Dict] = None,
    ) -> int:
        """
        Log an operation performed using vault.owner token.

        This provides granular audit logging for vault owner operations,
        showing WHAT operation was performed (e.g., kai.analyze) and
        on WHAT target (e.g., AAPL ticker).

        Args:
            user_id: The user performing the operation
            operation: The operation type (e.g., "kai.analyze", "kai.preferences.read")
            target: Optional target of the operation (e.g., "AAPL" for ticker analysis)
            metadata: Additional context to store

        Returns:
            The event ID
        """
        operation_metadata = {
            "operation": operation,
            **({"target": target} if target else {}),
            **(metadata or {}),
        }

        return await self.insert_internal_event(
            user_id=user_id,
            agent_id="self",
            scope="vault.owner",
            action="OPERATION_PERFORMED",
            scope_description=operation,
            metadata=operation_metadata,
        )

    # =========================================================================
    # SSE Event Helpers
    # =========================================================================

    async def get_recent_consent_events(
        self, user_id: str, after_timestamp_ms: int, limit: int = 10
    ) -> List[Dict]:
        """
        Get recent consent events after a timestamp for SSE streaming.

        State transitions only. EXPORT_READ is an audit record of a grant being
        read; the stream's consumer treats every non-REQUESTED event as a
        resolution and dedupes by request id, so it would shadow the grant.

        Args:
            user_id: The user ID
            after_timestamp_ms: Only get events after this timestamp (ms)
            limit: Maximum events to return

        Returns:
            List of consent events
        """
        db = self._get_db()

        query = (
            db.table("consent_audit")
            .select(
                "token_id,request_id,action,scope,agent_id,issued_at,scope_description,metadata,expires_at"
            )
            .eq("user_id", user_id)
            .in_(
                "action",
                [
                    "REQUESTED",
                    "CONSENT_GRANTED",
                    "CONSENT_DENIED",
                    "REVOKED",
                    "CANCELLED",
                    "TIMEOUT",
                ],
            )
            .gt("issued_at", after_timestamp_ms)
            .order("issued_at", desc=True)
            .limit(limit)
        )
        response = await asyncio.to_thread(query.execute)
        events = []
        for row in response.data or []:
            if not self._is_external_audit_row(row):
                continue
            metadata = self._parse_metadata(row.get("metadata"))
            events.append(
                {
                    **row,
                    "metadata": metadata,
                    "bundle_id": metadata.get("bundle_id"),
                    "bundle_label": metadata.get("bundle_label"),
                    "bundle_scope_count": metadata.get("bundle_scope_count"),
                }
            )
        return events

    async def get_resolved_request(self, user_id: str, request_id: str) -> Optional[Dict]:
        """
        Check if a specific consent request has been resolved.

        Args:
            user_id: The user ID
            request_id: The request ID to check

        Returns:
            Resolution event if found, None otherwise
        """
        db = self._get_db()

        response = (
            db.table("consent_audit")
            .select("action,scope,agent_id,issued_at")
            .eq("user_id", user_id)
            .eq("request_id", request_id)
            .in_("action", ["CONSENT_GRANTED", "CONSENT_DENIED"])
            .order("issued_at", desc=True)
            .limit(1)
            .execute()
        )

        if response.data and len(response.data) > 0:
            row = response.data[0]
            if not self._is_external_audit_row(row):
                return None
            return row
        return None

    async def get_request_status(self, user_id: str, request_id: str) -> Optional[Dict]:
        """Return the latest external consent event for one request_id.

        EXPORT_READ rows are an audit trail of the grant being read, not a
        state transition, so they are skipped: the GRANTED row stays current.
        """
        db = self._get_db()

        response = (
            db.table("consent_audit")
            .select(
                "id,user_id,token_id,request_id,action,scope,agent_id,issued_at,scope_description,metadata,expires_at,poll_timeout_at"
            )
            .eq("user_id", user_id)
            .eq("request_id", request_id)
            .neq("action", "EXPORT_READ")
            .order("issued_at", desc=True)
            .limit(1)
            .execute()
        )

        if response.data and len(response.data) > 0:
            return await self._admitted_request_status(
                self._format_request_status_row(response.data[0])
            )
        return None

    def _format_request_status_row(self, row: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        """Project one latest audit row using the same rules as single lookup."""
        if not self._is_external_audit_row(row):
            return None
        metadata = self._parse_metadata(row.get("metadata"))
        request_id_value = row.get("request_id")
        return {
            **row,
            "metadata": metadata,
            "approval_timeout_at": self._effective_pending_timeout_at(row),
            "requester_label": self._requester_label(row.get("agent_id"), metadata),
            "requester_image_url": metadata.get("requester_image_url"),
            "requester_website_url": metadata.get("requester_website_url"),
            "reason": metadata.get("reason"),
            "request_url": self._request_url(request_id=request_id_value, metadata=metadata),
            "bundle_id": metadata.get("bundle_id"),
            "bundle_label": metadata.get("bundle_label"),
            "bundle_scope_count": metadata.get("bundle_scope_count"),
        }

    async def get_request_statuses(
        self,
        user_id: str,
        request_ids: List[str],
        *,
        prefetched_rows: Optional[List[Dict[str, Any]]] = None,
    ) -> Dict[str, Dict[str, Any]]:
        """Return latest status rows for many requests in one owner-scoped read.

        Profile history can contain many request items. The previous caller
        performed one consent_audit query per item, which amplified normal
        profile loading into a database-pool burst. This keeps the same
        user/action filtering and latest-row semantics while reducing the
        history projection to one query.
        """
        normalized_ids: List[str] = []
        seen: set[str] = set()
        for value in request_ids:
            request_id = str(value or "").strip()
            if request_id and request_id not in seen:
                seen.add(request_id)
                normalized_ids.append(request_id)
        if not normalized_ids:
            return {}

        if prefetched_rows is not None:
            allowed_ids = set(normalized_ids)
            source_rows = [
                row
                for row in prefetched_rows
                if str(row.get("user_id") or "") == user_id
                and str(row.get("request_id") or "").strip() in allowed_ids
                and str(row.get("action") or "") != "EXPORT_READ"
            ]
        else:
            db = self._get_db()
            query = (
                db.table("consent_audit")
                .select(
                    "id,user_id,token_id,request_id,action,scope,agent_id,issued_at,scope_description,metadata,expires_at,poll_timeout_at"
                )
                .eq("user_id", user_id)
                .in_("request_id", normalized_ids)
                .neq("action", "EXPORT_READ")
                .order("issued_at", desc=True)
            )
            response = await asyncio.to_thread(query.execute)
            source_rows = response.data or []

        latest_raw: list[tuple[str, Dict[str, Any]]] = []
        seen_request_ids: set[str] = set()
        for row in source_rows:
            request_id = str(row.get("request_id") or "").strip()
            if not request_id or request_id in seen_request_ids:
                continue
            seen_request_ids.add(request_id)
            formatted_row = self._format_request_status_row(row)
            if formatted_row is not None:
                latest_raw.append((request_id, formatted_row))

        sem = asyncio.Semaphore(6)

        async def _resolve_one(
            req_id: str, item: Dict[str, Any]
        ) -> tuple[str, Optional[Dict[str, Any]]]:
            async with sem:
                return req_id, await self._admitted_request_status(item)

        resolved_pairs = await asyncio.gather(
            *(_resolve_one(rid, item) for rid, item in latest_raw)
        )
        return {rid: val for rid, val in resolved_pairs if val is not None}

    async def get_request_status_for_agent(
        self,
        request_id: str,
        *,
        agent_id: str,
    ) -> Optional[Dict[str, Any]]:
        """Resolve one lifecycle reference inside its developer-app boundary.

        MCP callers intentionally do not carry a Firebase UID between lifecycle
        steps.  The request reference plus the authenticated app is sufficient;
        filtering by ``agent_id`` prevents cross-app reference probing.
        """

        db = self._get_db()
        response = (
            db.table("consent_audit")
            .select(
                "id,token_id,request_id,action,scope,agent_id,issued_at,"
                "scope_description,metadata,expires_at,poll_timeout_at"
            )
            .eq("request_id", request_id)
            .eq("agent_id", agent_id)
            .order("issued_at", desc=True)
            .limit(1)
            .execute()
        )
        if not response.data:
            return None
        row = response.data[0]
        if not self._is_external_audit_row(row):
            return None
        return await self._admitted_request_status(
            {
                **row,
                "metadata": self._parse_metadata(row.get("metadata")),
                "approval_timeout_at": self._effective_pending_timeout_at(row),
            }
        )

    async def _admitted_request_status(self, row: Dict[str, Any] | None) -> Dict[str, Any] | None:
        from hushh_mcp.consent.paid_requests import admitted_request_status

        return await admitted_request_status(row)

    # =========================================================================
    # Consent Exports (MCP Zero-Knowledge Flow)
    # =========================================================================

    async def store_consent_export(
        self,
        consent_token: str,
        user_id: str,
        encrypted_data: str,
        iv: str,
        tag: str,
        export_key: str | None,
        wrapped_key_bundle: Dict | None,
        scope: str,
        expires_at_ms: int,
        export_revision: int | None = None,
        export_generated_at: str | None = None,
        source_content_revision: int | None = None,
        source_manifest_revision: int | None = None,
        refresh_status: str = "current",
        refresh_policy: str = "snapshot",
        export_id: str | None = None,
        envelope_version: int = 1,
        grant_id: str | None = None,
        app_id: str | None = None,
        scope_handle: str | None = None,
        recipient_key_fingerprint: str | None = None,
        payload_algorithm: str = "AES-256-GCM",
        envelope_aad: Dict | None = None,
        envelope_aad_sha256: str | None = None,
        ciphertext_sha256: str | None = None,
        ciphertext_bytes: int | None = None,
        connection: Any = None,
    ) -> bool:
        """Persist owner-authorized ciphertext through the canonical storage adapter."""
        from hushh_mcp.services.consent_export_storage import store_export

        return await store_export(
            self,
            {
                "consent_token": consent_token,
                "user_id": user_id,
                "encrypted_data": encrypted_data,
                "iv": iv,
                "tag": tag,
                "wrapped_key_bundle": wrapped_key_bundle,
                "scope": scope,
                "expires_at_ms": expires_at_ms,
                "export_revision": export_revision,
                "export_generated_at": export_generated_at,
                "source_content_revision": source_content_revision,
                "source_manifest_revision": source_manifest_revision,
                "refresh_status": refresh_status,
                "refresh_policy": refresh_policy,
                "export_id": export_id,
                "envelope_version": envelope_version,
                "grant_id": grant_id,
                "app_id": app_id,
                "scope_handle": scope_handle,
                "recipient_key_fingerprint": recipient_key_fingerprint,
                "payload_algorithm": payload_algorithm,
                "envelope_aad": envelope_aad,
                "envelope_aad_sha256": envelope_aad_sha256,
                "ciphertext_sha256": ciphertext_sha256,
                "ciphertext_bytes": ciphertext_bytes,
            },
            connection=connection,
        )

    async def _export_is_admitted(
        self, export: Dict[str, Any], *, allow_stale_source: bool = False
    ) -> bool:
        """Keep all existing export readers behind the same admission authority."""
        from hushh_mcp.consent.paid_exports import export_is_admitted

        return await export_is_admitted(self, export, allow_stale_source=allow_stale_source)

    async def get_consent_export(
        self, consent_token: str, *, _refresh_metadata: bool = False
    ) -> Optional[Dict]:
        """
        Retrieve encrypted export data for a consent token.

        Args:
            consent_token: The consent token to look up

        Returns:
            Export data dict if found and not expired, None otherwise
        """
        db = self._get_db()

        try:
            query = (
                db.table("consent_exports")
                .select("*")
                .eq("consent_token", consent_token)
                .gt("expires_at", datetime.now(timezone.utc).isoformat())
                .limit(1)
            )
            response = await asyncio.to_thread(query.execute)

            if response.data and len(response.data) > 0:
                export = self._normalize_export_row(response.data[0])
                return (
                    export
                    if await self._export_is_admitted(export, allow_stale_source=_refresh_metadata)
                    else None
                )
            return None
        except Exception as exc:
            logger.error("Failed to get consent export error_type=%s", type(exc).__name__)
            return None

    async def get_consent_export_by_grant(
        self,
        grant_id: str,
        *,
        app_id: str,
    ) -> Optional[Dict[str, Any]]:
        """Resolve the internal consent token for one app-bound grant reference."""

        db = self._get_db()
        try:
            query = (
                db.table("consent_exports")
                .select("*")
                .eq("grant_id", grant_id)
                .eq("app_id", app_id)
                .gt("expires_at", datetime.now(timezone.utc).isoformat())
                .order("export_revision", desc=True)
                .limit(1)
            )
            response = await asyncio.to_thread(query.execute)
            if not response.data:
                return None
            export = self._normalize_export_row(response.data[0])
            return export if await self._export_is_admitted(export) else None
        except Exception as exc:
            logger.error("Failed to resolve app-bound consent export: %s", type(exc).__name__)
            return None

    async def get_consent_export_metadata(
        self, consent_token: str, *, _include_grant_metadata: bool = False
    ) -> Optional[Dict[str, Any]]:
        export = await self.get_consent_export(consent_token, _refresh_metadata=True)
        if not export:
            return None
        metadata = {
            "scope": export.get("scope"),
            "export_revision": export.get("export_revision"),
            "export_generated_at": export.get("export_generated_at"),
            "refresh_status": export.get("refresh_status"),
            "refresh_policy": export.get("refresh_policy"),
            "export_id": export.get("export_id"),
            "envelope_version": export.get("envelope_version"),
            "grant_id": export.get("grant_id"),
            "app_id": export.get("app_id"),
            "scope_handle": export.get("scope_handle"),
            "recipient_key_fingerprint": export.get("recipient_key_fingerprint"),
            "payload_algorithm": export.get("payload_algorithm"),
            "envelope_aad": export.get("envelope_aad"),
            "envelope_aad_sha256": export.get("envelope_aad_sha256"),
            "ciphertext_sha256": export.get("ciphertext_sha256"),
            "ciphertext_bytes": export.get("ciphertext_bytes"),
            "source_content_revision": export.get("source_content_revision"),
            "source_manifest_revision": export.get("source_manifest_revision"),
            "wrapped_key_bundle": export.get("wrapped_key_bundle"),
            "connector_key_id": export.get("connector_key_id"),
            "connector_wrapping_alg": export.get("connector_wrapping_alg"),
            "is_strict_zero_knowledge": export.get("is_strict_zero_knowledge"),
            "legacy_export_key_present": export.get("legacy_export_key_present"),
        }
        if _include_grant_metadata:
            metadata["_grant_metadata"] = export.get("_grant_metadata")
        return metadata

    async def get_continuous_refresh_candidates_for_domain(
        self, user_id: str, domain: str
    ) -> List[Dict[str, Any]]:
        """Internal owner refresh inputs include staged terms without pre-T access."""
        from db.connection import get_pool
        from hushh_mcp.services.consent_commerce_ports import staged_refresh_candidates

        active = await self.get_active_tokens(user_id)
        staged = await staged_refresh_candidates(await get_pool(), user_id, domain)
        seen = {str(row.get("token_id") or "") for row in active}
        return active + [row for row in staged if row["token_id"] not in seen]

    async def get_consent_export_by_id(self, export_id: str) -> Optional[Dict[str, Any]]:
        """Load one non-expired resource by its unguessable export id."""

        db = self._get_db()
        try:
            query = (
                db.table("consent_exports")
                .select("*")
                .eq("export_id", export_id)
                .gt("expires_at", datetime.now(timezone.utc).isoformat())
                .limit(1)
            )
            response = await asyncio.to_thread(query.execute)
            if not response.data:
                return None
            export = self._normalize_export_row(response.data[0])
            return export if await self._export_is_admitted(export) else None
        except Exception as exc:
            logger.error(
                "Failed to get consent export resource error_type=%s",
                type(exc).__name__,
            )
            return None

    async def mark_export_refresh_status(self, consent_token: str, refresh_status: str) -> bool:
        db = self._get_db()
        try:
            query = (
                db.table("consent_exports")
                .update({"refresh_status": self._normalize_refresh_status(refresh_status)})
                .eq("consent_token", consent_token)
            )
            await asyncio.to_thread(query.execute)
            return True
        except Exception as exc:
            logger.error("Failed to update consent export refresh_status: %s", exc)
            return False

    async def delete_consent_export(self, consent_token: str) -> bool:
        """
        Delete a consent export (e.g., when consent is revoked).

        Args:
            consent_token: The consent token to delete export for

        Returns:
            True if deleted, False otherwise
        """
        db = self._get_db()
        from hushh_mcp.consent.paid_exports import revoke_paid_export

        await revoke_paid_export(db, consent_token)

        try:
            query = db.table("consent_exports").delete().eq("consent_token", consent_token)
            await asyncio.to_thread(query.execute)

            logger.info(
                "Deleted consent export for token_fp=%s",
                _token_fingerprint(consent_token),
            )
            return True
        except Exception as e:
            logger.error(f"Failed to delete consent export: {e}")
            return False

    async def invalidate_legacy_active_token(
        self,
        token_row: Dict[str, Any],
        *,
        reason: str = "legacy_plaintext_export_invalidated",
    ) -> bool:
        token_id = str(token_row.get("token_id") or "").strip()
        if not token_id:
            return False
        try:
            from hushh_mcp.consent.token import revoke_token

            revoke_token(token_id)
        except Exception:
            logger.warning("Failed to add legacy token to in-memory revoke set: %s", token_id)

        await self.delete_consent_export(token_id)
        revoke_event_token = (
            f"REVOKED_LEGACY_{int(datetime.now(tz=timezone.utc).timestamp() * 1000)}"
        )
        metadata = {
            "legacy_export_invalidated": True,
            "reason": reason,
            "invalidated_token_id": token_id,
        }
        await self.insert_event(
            user_id=str(token_row.get("user_id") or "").strip(),
            agent_id=str(token_row.get("agent_id") or token_row.get("developer") or "").strip()
            or "unknown",
            scope=str(token_row.get("scope") or "").strip(),
            action="REVOKED",
            token_id=revoke_event_token,
            request_id=str(token_row.get("request_id") or "").strip() or None,
            metadata=metadata,
        )
        return True

    async def queue_consent_export_refresh_job(
        self,
        *,
        user_id: str,
        consent_token: str,
        granted_scope: str,
        trigger_domain: str,
        trigger_paths: List[str] | None = None,
    ) -> bool:
        db = self._get_db()
        now_iso = datetime.now(timezone.utc).isoformat()
        normalized_paths = sorted(
            {str(path).strip() for path in (trigger_paths or []) if str(path).strip()}
        )
        try:
            export_metadata = await self.get_consent_export_metadata(consent_token)
            if not export_metadata or export_metadata.get("refresh_policy") != (
                "continuous_until_expiry"
            ):
                return False
            existing_rows = (
                db.table("consent_export_refresh_jobs")
                .select("*")
                .eq("consent_token", consent_token)
                .limit(1)
                .execute()
                .data
                or []
            )
            existing_row = existing_rows[0] if existing_rows else {}
            merged_paths = sorted(
                {
                    *normalized_paths,
                    *self._normalize_string_list(existing_row.get("trigger_paths")),
                }
            )
            attempt_count = 0
            try:
                attempt_count = int(existing_row.get("attempt_count") or 0)
            except Exception:
                attempt_count = 0

            query = db.table("consent_export_refresh_jobs").upsert(
                {
                    "user_id": user_id,
                    "consent_token": consent_token,
                    "granted_scope": granted_scope,
                    "status": "pending",
                    "trigger_domain": trigger_domain,
                    "trigger_paths": json.dumps(merged_paths),
                    "requested_at": now_iso,
                    "last_error": None,
                    "attempt_count": attempt_count,
                    "claim_id": None,
                    "claimed_at": None,
                    "claim_expires_at": None,
                    "expected_export_revision": int(export_metadata.get("export_revision") or 1),
                },
                on_conflict="consent_token",
            )
            await asyncio.to_thread(query.execute)
            await self.mark_export_refresh_status(consent_token, "refresh_pending")
            return True
        except Exception as exc:
            logger.error("Failed to queue consent export refresh job: %s", exc)
            return False

    async def list_consent_export_refresh_jobs(
        self,
        user_id: str,
        *,
        statuses: tuple[str, ...] = ("pending", "failed"),
        limit: int = 50,
    ) -> List[Dict[str, Any]]:
        db = self._get_db()
        try:
            query = (
                db.table("consent_export_refresh_jobs")
                .select("*")
                .eq("user_id", user_id)
                .order("requested_at")
                .limit(limit)
            )
            if statuses:
                query = query.in_("status", list(statuses))
            response = query.execute()
            jobs: List[Dict[str, Any]] = []
            for row in response.data or []:
                jobs.append(
                    {
                        "consent_token": str(row.get("consent_token") or "").strip(),
                        "user_id": str(row.get("user_id") or "").strip(),
                        "granted_scope": str(row.get("granted_scope") or "").strip(),
                        "status": str(row.get("status") or "pending").strip() or "pending",
                        "trigger_domain": str(row.get("trigger_domain") or "").strip() or None,
                        "trigger_paths": self._normalize_string_list(row.get("trigger_paths")),
                        "requested_at": row.get("requested_at"),
                        "last_error": str(row.get("last_error") or "").strip() or None,
                        "attempt_count": int(row.get("attempt_count") or 0),
                        "created_at": row.get("created_at"),
                        "updated_at": row.get("updated_at"),
                    }
                )
            return jobs
        except Exception as exc:
            logger.error("Failed to list consent export refresh jobs: %s", exc)
            return []

    async def claim_consent_export_refresh_jobs(
        self,
        user_id: str,
        *,
        limit: int = 50,
        lease_seconds: int = 300,
    ) -> List[Dict[str, Any]]:
        """Atomically lease continuous-refresh jobs across tabs and devices."""

        db = self._get_db()
        params = {
            "p_user_id": user_id,
            "p_limit": max(1, min(int(limit), 100)),
            "p_lease_seconds": max(30, min(int(lease_seconds), 900)),
        }
        # ``claim_consent_export_refresh_jobs_v2`` returns ``SETOF consent_export_refresh_jobs``.
        # Calling it via ``SELECT * FROM ...`` expands composite columns instead of returning
        # a single opaque tuple column under ``SELECT func(...)``.
        if callable(getattr(db, "execute_raw", None)):
            response = await asyncio.to_thread(
                db.execute_raw,
                (
                    "SELECT * FROM claim_consent_export_refresh_jobs_v2("
                    ":p_user_id, :p_limit, :p_lease_seconds)"
                ),
                params,
            )
        else:
            response = await asyncio.to_thread(
                db.rpc,
                "claim_consent_export_refresh_jobs_v2",
                params,
            )
        return [row for row in (response.data or []) if isinstance(row, dict)]

    async def get_claimed_consent_export_refresh_job(
        self,
        *,
        user_id: str,
        claim_id: str,
    ) -> Optional[Dict[str, Any]]:
        db = self._get_db()
        query = (
            db.table("consent_export_refresh_jobs")
            .select("*")
            .eq("user_id", user_id)
            .eq("claim_id", claim_id)
            .eq("status", "processing")
            .gt("claim_expires_at", datetime.now(timezone.utc).isoformat())
            .limit(1)
        )
        response = await asyncio.to_thread(query.execute)
        return response.data[0] if response.data else None

    async def complete_claimed_consent_export_refresh(
        self,
        *,
        user_id: str,
        claim_id: str,
        expected_export_revision: int,
        encrypted_data: str,
        iv: str,
        tag: str,
        wrapped_key_bundle: Dict[str, Any],
        connector_key_id: str | None,
        connector_wrapping_alg: str,
        envelope_aad: Dict[str, Any],
        envelope_aad_sha256: str,
        ciphertext_sha256: str,
        ciphertext_bytes: int,
        source_content_revision: int | None,
        source_manifest_revision: int | None,
        grant_metadata: Dict[str, Any] | None = None,
    ) -> bool:
        """Commit one revision with the owning DB-side lease and revision CAS."""
        from hushh_mcp.consent.paid_admission import is_paid_grant
        from hushh_mcp.consent.paid_exports import complete_paid_refresh

        params = {
            "p_user_id": user_id,
            "p_claim_id": claim_id,
            "p_expected_export_revision": expected_export_revision,
            "p_encrypted_data": encrypted_data,
            "p_iv": iv,
            "p_tag": tag,
            "p_wrapped_key_bundle": wrapped_key_bundle,
            "p_connector_key_id": connector_key_id,
            "p_connector_wrapping_alg": connector_wrapping_alg,
            "p_envelope_aad": envelope_aad,
            "p_envelope_aad_sha256": envelope_aad_sha256,
            "p_ciphertext_sha256": ciphertext_sha256,
            "p_ciphertext_bytes": ciphertext_bytes,
            "p_source_content_revision": source_content_revision,
            "p_source_manifest_revision": source_manifest_revision,
        }

        if str(envelope_aad.get("machine_scope") or "").startswith("attr.credentials."):
            return False  # Legacy approval is never aliased into canonical Secrets.
        if is_paid_grant(grant_metadata):
            return await complete_paid_refresh(params, grant_metadata)
        from hushh_mcp.consent.pkm_scope_policy import is_owner_item_grant_scope

        if is_owner_item_grant_scope(str(envelope_aad.get("machine_scope") or "")):
            from hushh_mcp.services.owner_item_refresh import complete_owner_item_refresh

            return await complete_owner_item_refresh(params, grant_metadata)
        db = self._get_db()

        def complete_refresh():
            call = db.rpc("complete_consent_export_refresh_v2", params)
            return call.execute() if hasattr(call, "execute") else call

        response = await asyncio.to_thread(complete_refresh)
        payload = response.data
        if isinstance(payload, list):
            payload = payload[0] if payload else None
        if isinstance(payload, dict):
            payload = payload.get("complete_consent_export_refresh_v2")
        return payload is True

    async def complete_consent_export_refresh_job(self, consent_token: str) -> bool:
        db = self._get_db()
        try:
            (
                db.table("consent_export_refresh_jobs")
                .update(
                    {
                        "status": "completed",
                        "last_error": None,
                    }
                )
                .eq("consent_token", consent_token)
                .execute()
            )
            await self.mark_export_refresh_status(consent_token, "current")
            return True
        except Exception as exc:
            logger.error("Failed to complete consent export refresh job: %s", exc)
            return False

    async def fail_consent_export_refresh_job(
        self,
        *,
        user_id: str,
        claim_id: str,
        last_error: str | None = None,
    ) -> bool:
        db = self._get_db()
        try:
            existing_rows = (
                db.table("consent_export_refresh_jobs")
                .select("attempt_count,consent_token")
                .eq("user_id", user_id)
                .eq("claim_id", claim_id)
                .eq("status", "processing")
                .limit(1)
                .execute()
                .data
                or []
            )
            attempt_count = 1
            if existing_rows:
                try:
                    attempt_count = int(existing_rows[0].get("attempt_count") or 0) + 1
                except Exception:
                    attempt_count = 1
            if not existing_rows:
                return False
            consent_token = str(existing_rows[0].get("consent_token") or "").strip()
            if not consent_token:
                return False
            response = (
                db.table("consent_export_refresh_jobs")
                .update(
                    {
                        "status": "failed",
                        "last_error": str(last_error or "").strip() or None,
                        "attempt_count": attempt_count,
                        "claim_expires_at": None,
                    }
                )
                .eq("user_id", user_id)
                .eq("claim_id", claim_id)
                .eq("status", "processing")
                .execute()
            )
            if not response.data:
                return False
            await self.mark_export_refresh_status(consent_token, "refresh_failed")
            return True
        except Exception as exc:
            logger.error("Failed to fail consent export refresh job: %s", exc)
            return False

    async def cleanup_expired_exports(self) -> int:
        """
        Clean up expired consent exports.

        Returns:
            Number of exports deleted
        """
        db = self._get_db()

        try:
            # Call the cleanup function
            # ``rpc`` already returns the executed QueryResult; keep this
            # maintenance path consistent with the refresh-claim contract.
            response = await asyncio.to_thread(db.rpc, "cleanup_expired_consent_exports")

            if response.data is not None:
                deleted_count = response.data
                logger.info(f"Cleaned up {deleted_count} expired consent exports")
                return deleted_count
            return 0
        except Exception as e:
            logger.error(f"Failed to cleanup expired exports: {e}")
            return 0


def resolve_approval_requester_notification_target_sync(
    *,
    bundle_id: str,
    metadata: Any,
    subject_user_id: str,
) -> Optional[dict[str, Any]]:
    """Resolve person-to-person approval notification context via shared DB client."""
    requester_user_id: Optional[str] = None
    clean_bundle_id = str(bundle_id or "").strip()
    if clean_bundle_id:
        try:
            bundle_rows = (
                get_db()
                .execute_raw(
                    "SELECT requester_user_id FROM one_information_request_bundles "
                    "WHERE bundle_id = CAST(:bundle AS UUID) LIMIT 1",
                    {"bundle": clean_bundle_id},
                )
                .data
            )
            if bundle_rows:
                requester_user_id = str(bundle_rows[0].get("requester_user_id") or "").strip()
        except Exception as exc:  # noqa: BLE001
            logger.warning("consent.approve.bundle_lookup_failed error=%s", exc)

    if (
        not requester_user_id
        and isinstance(metadata, dict)
        and metadata.get("requester_actor_type") == "person"
    ):
        requester_entity_id = str(metadata.get("requester_entity_id") or "").strip()
        if requester_entity_id:
            try:
                requester_rows = (
                    get_db()
                    .execute_raw(
                        "SELECT user_id FROM actor_profiles "
                        "WHERE public_person_ref = CAST(:ref AS UUID) LIMIT 1",
                        {"ref": requester_entity_id},
                    )
                    .data
                )
                if requester_rows:
                    requester_user_id = str(requester_rows[0].get("user_id") or "").strip()
            except Exception as exc:  # noqa: BLE001
                logger.warning("consent.approve.requester_lookup_failed error=%s", exc)

    if not requester_user_id:
        return None

    subject_profile_rows = (
        get_db()
        .execute_raw(
            "SELECT public_person_ref, display_name, photo_url "
            "FROM actor_profiles WHERE user_id = :subject_user_id LIMIT 1",
            {"subject_user_id": subject_user_id},
        )
        .data
    )
    subject_row = subject_profile_rows[0] if subject_profile_rows else {}
    subject_display_name = str(subject_row.get("display_name") or "Someone").strip() or "Someone"
    subject_person_ref = str(subject_row.get("public_person_ref") or "").strip()
    subject_photo_url = str(subject_row.get("photo_url") or "").strip() or None
    return {
        "requester_user_id": requester_user_id,
        "subject_display_name": subject_display_name,
        "subject_person_ref": subject_person_ref,
        "subject_photo_url": subject_photo_url,
    }
