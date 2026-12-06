# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Unified Shared Ciphertext Object Store and wrapped-DEK envelope relay.

Stores opaque client-encrypted binary objects (`AES-256-GCM`, up to 25 MB) inside
a qualified soft-delete-disabled object bucket and binds tiny (`< 1 KB`)
recipient-wrapped DEK envelopes (`ECDH-P256-AES256-GCM`) in PostgreSQL.

Design invariants:
* Server never receives plaintext, raw file DEKs, or owner BYOK keys.
* N-way sharing stores one ciphertext object with per-recipient envelopes (`<= 50`).
* Per-owner active + staging share quota (`250 MB` default) is enforced atomically.
* Revocation deletes the recipient's wrapped-DEK envelope first (`0ms` access cut)
  and permanently deletes the underlying ciphertext object when `active_ref_count`
  reaches zero, retrying transient storage errors via bounded exponential backoff.
* Off-by-default rollout switch (`HUSSH_UNIFIED_SHARED_CIPHER_ENABLED=true`) keeps
  environments outside `dev` safely on the existing inline lane until activated;
  reads and revocations remain ungated so already-delivered shares stay usable.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import os
import re
from datetime import UTC, datetime, timedelta
from typing import Any
from uuid import UUID, uuid4

from sqlalchemy import text

from hushh_mcp.services.document_delivery.contracts import DeliveryError
from hushh_mcp.services.document_delivery.storage import (
    CipherObjects,
    PrivateGcsCipherObjects,
)
from hushh_mcp.services.external_connector_lifecycle_store import (
    ExternalConnectorLifecycleStore,
)
from hushh_mcp.services.pkm_answer_payment_service import PkmAnswerPaymentService

logger = logging.getLogger(__name__)

MAX_UNIFIED_PLAINTEXT_BYTES = 25 * 1024 * 1024  # 26,214,400 bytes
MAX_UNIFIED_CIPHERTEXT_BYTES = MAX_UNIFIED_PLAINTEXT_BYTES + 128 * 1024  # 26,345,472 bytes
MIN_CIPHERTEXT_BYTES = 28  # 12B IV/framing floor + 16B GCM auth tag
LEGACY_INLINE_MAX_PLAINTEXT_BYTES = 12 * 1024 * 1024
DEFAULT_OWNER_QUOTA_BYTES = 250 * 1024 * 1024  # 262,144,000 bytes
MAX_RECIPIENTS_PER_OBJECT = 50
MAX_WRAPPED_ENVELOPE_BYTES = 8 * 1024
STAGING_TTL_SECONDS = 3600  # 1 hour orphan upload ceiling
DEFAULT_OBJECT_TTL_SECONDS = 30 * 24 * 3600  # 30 days
MAX_OBJECT_TTL_SECONDS = 90 * 24 * 3600  # 90 days
MIN_OBJECT_TTL_SECONDS = 300  # 5 minutes
MAX_DELETE_ATTEMPTS = 8

_HEX64_RE = re.compile(r"^[0-9a-f]{64}$")
_MIME_RE = re.compile(r"^[a-z0-9][a-z0-9.+-]{0,62}/[a-z0-9][a-z0-9.+-]{0,126}$")
_SAFE_ERROR_RE = re.compile(r"^[a-z0-9_:-]{1,80}$")


class SharedCipherError(RuntimeError):
    """Safe machine-readable error code. Never carries keys, URLs, or payloads."""


def owner_quota_bytes() -> int:
    raw = (os.getenv("HUSSH_SHARED_CIPHER_OWNER_QUOTA_BYTES") or "").strip()
    if raw.isdecimal():
        parsed = int(raw)
        if MAX_UNIFIED_PLAINTEXT_BYTES <= parsed <= 10 * 1024 * 1024 * 1024:
            return parsed
    return DEFAULT_OWNER_QUOTA_BYTES


def _configured_bucket_and_identity() -> tuple[str, str]:
    override_bucket = (os.getenv("HUSSH_SHARED_CIPHER_BUCKET") or "").strip()
    override_identity = (os.getenv("HUSSH_SHARED_CIPHER_BUCKET_IDENTITY") or "").strip().lower()
    if override_bucket and _HEX64_RE.fullmatch(override_identity):
        return override_bucket, override_identity
    from hushh_mcp.runtime_settings import get_app_runtime_settings

    settings = get_app_runtime_settings()
    bucket = settings.document_delivery_bucket.strip()
    identity = settings.document_delivery_bucket_identity.strip().lower()
    if bucket and _HEX64_RE.fullmatch(identity):
        return bucket, identity
    return "", ""


def shared_cipher_storage_configured() -> bool:
    bucket, identity = _configured_bucket_and_identity()
    return bool(bucket and identity)


def unified_shared_cipher_enabled() -> bool:
    """True only when explicitly enabled AND backed by a qualified bucket config."""
    flag = (os.getenv("HUSSH_UNIFIED_SHARED_CIPHER_ENABLED") or "").strip().lower() == "true"
    return flag and shared_cipher_storage_configured()


def availability_metadata() -> dict[str, Any]:
    enabled = unified_shared_cipher_enabled()
    live_grants = (os.getenv("HUSSH_LIVE_FILE_GRANTS_ENABLED") or "").strip().lower() == "true"
    return {
        "sharedCipherEnabled": enabled,
        "liveFileGrantsEnabled": live_grants,
        "maxFileBytes": (
            MAX_UNIFIED_PLAINTEXT_BYTES if enabled else LEGACY_INLINE_MAX_PLAINTEXT_BYTES
        ),
        "ownerQuotaBytes": owner_quota_bytes(),
        "maxRecipientsPerObject": MAX_RECIPIENTS_PER_OBJECT,
    }


def configured_shared_cipher_store() -> CipherObjects:
    bucket, identity = _configured_bucket_and_identity()
    if not bucket or not identity:
        raise SharedCipherError("shared_cipher_unavailable")
    return PrivateGcsCipherObjects(
        bucket=bucket,
        identity=identity,
        prefix="shared-cipher/v1",
        max_ciphertext_bytes=MAX_UNIFIED_CIPHERTEXT_BYTES,
    )


def _normalize_uuid(value: str | UUID | None, code: str = "invalid_shared_object") -> str:
    try:
        return str(UUID(str(value or "").strip()))
    except (ValueError, AttributeError):
        raise SharedCipherError(code) from None


def _normalize_sha256(value: str | None) -> str:
    cleaned = str(value or "").strip().lower()
    if not _HEX64_RE.fullmatch(cleaned):
        raise SharedCipherError("invalid_vault_blob")
    return cleaned


def _normalize_mime(value: str | None) -> str:
    cleaned = str(value or "").strip().lower().split(";")[0].strip()
    if not cleaned or not _MIME_RE.fullmatch(cleaned):
        return "application/octet-stream"
    return cleaned


def _clamp_ttl_seconds(value: int | None) -> int:
    if value is None:
        return DEFAULT_OBJECT_TTL_SECONDS
    if isinstance(value, bool) or not isinstance(value, int):
        raise SharedCipherError("invalid_vault_blob")
    return max(MIN_OBJECT_TTL_SECONDS, min(value, MAX_OBJECT_TTL_SECONDS))


def _safe_error_code(error: Exception) -> str:
    candidate = str(error).strip().lower().replace(" ", "_")[:80]
    if _SAFE_ERROR_RE.fullmatch(candidate):
        return candidate
    if isinstance(error, DeliveryError):
        return "delivery_storage_error"
    return "storage_delete_failed"


def _retry_delay_seconds(attempts: int) -> int:
    # 30s, 60s, 120s, 240s, 480s, 960s, 1920s, 3600s
    return min(3600, 30 * (2 ** max(0, attempts - 1)))


def _build_object_key(owner_user_id: str, object_id: str) -> str:
    owner_hash = hashlib.sha256(owner_user_id.encode("utf-8")).hexdigest()[:24]
    return f"{owner_hash}/{object_id}.bin"


def _store_bucket_name(store: CipherObjects) -> str:
    return str(getattr(store, "bucket", "shared-cipher"))


def bind_envelope_in_tx(
    connection: Any,
    *,
    request_id: str,
    object_id: str,
    owner_user_id: str,
    requester_user_id: str,
    recipient_key_id: str,
    wrapped_envelope: dict[str, Any],
    expected_sha256: str,
    expected_plaintext_bytes: int,
    dek_epoch: int = 1,
) -> dict[str, Any]:
    """Atomically attach one wrapped-DEK envelope to an owner's ciphertext object.

    Must run inside the caller's database transaction after locking the parent
    `pkm_answer_requests` row. Enforces owner custody, sha256/size integrity,
    expiry, and the 50-recipient cap without duplicating ciphertext bytes.
    """
    clean_object_id = _normalize_uuid(object_id)
    if owner_user_id == requester_user_id:
        raise SharedCipherError("no_self_request")
    if dek_epoch < 1 or not str(recipient_key_id or "").strip():
        raise SharedCipherError("invalid_envelope")
    serialized = json.dumps(wrapped_envelope, separators=(",", ":"))
    if len(serialized.encode("utf-8")) > MAX_WRAPPED_ENVELOPE_BYTES:
        raise SharedCipherError("invalid_envelope")

    # Check if this request already holds an envelope pointing elsewhere.
    existing = (
        connection.execute(
            text(
                """SELECT envelope_id, object_id
                   FROM shared_cipher_envelopes
                   WHERE request_id = :request
                   FOR UPDATE"""
            ),
            {"request": request_id},
        )
        .mappings()
        .first()
    )
    previous_object_id = str(existing["object_id"]) if existing else None

    obj = (
        connection.execute(
            text(
                """SELECT object_id, owner_user_id, sha256, plaintext_bytes,
                          ciphertext_bytes, state, active_ref_count, expires_at
                   FROM shared_cipher_objects
                   WHERE object_id = :obj
                   FOR UPDATE"""
            ),
            {"obj": clean_object_id},
        )
        .mappings()
        .first()
    )
    if obj is None or obj["owner_user_id"] != owner_user_id:
        raise SharedCipherError("shared_object_unavailable")
    if obj["state"] not in {"staging", "active"}:
        raise SharedCipherError("shared_object_unavailable")
    expires_at = obj["expires_at"]
    if expires_at is not None and expires_at <= datetime.now(UTC):
        raise SharedCipherError("shared_object_expired")
    if obj["sha256"] != expected_sha256 or int(obj["plaintext_bytes"]) != int(
        expected_plaintext_bytes
    ):
        raise SharedCipherError("invalid_vault_blob")

    needs_increment = previous_object_id != clean_object_id
    if needs_increment and int(obj["active_ref_count"]) >= MAX_RECIPIENTS_PER_OBJECT:
        raise SharedCipherError("recipient_limit_exceeded")

    connection.execute(
        text(
            """INSERT INTO shared_cipher_envelopes
               (request_id, object_id, owner_user_id, recipient_user_id,
                recipient_key_id, dek_epoch, wrapped_dek_envelope)
               VALUES (:request, :obj, :owner, :recipient, :key_id, :epoch, CAST(:env AS JSONB))
               ON CONFLICT (request_id) DO UPDATE SET
                 object_id = EXCLUDED.object_id,
                 recipient_key_id = EXCLUDED.recipient_key_id,
                 dek_epoch = EXCLUDED.dek_epoch,
                 wrapped_dek_envelope = EXCLUDED.wrapped_dek_envelope,
                 updated_at = clock_timestamp()"""
        ),
        {
            "request": request_id,
            "obj": clean_object_id,
            "owner": owner_user_id,
            "recipient": requester_user_id,
            "key_id": str(recipient_key_id).strip(),
            "epoch": int(dek_epoch),
            "env": serialized,
        },
    )

    if needs_increment:
        updated_obj = (
            connection.execute(
                text(
                    """UPDATE shared_cipher_objects
                       SET state = 'active',
                           active_ref_count = active_ref_count + 1,
                           committed_at = COALESCE(committed_at, clock_timestamp()),
                           updated_at = clock_timestamp()
                       WHERE object_id = :obj
                       RETURNING active_ref_count, state, expires_at"""
                ),
                {"obj": clean_object_id},
            )
            .mappings()
            .first()
        )
    else:
        updated_obj = (
            connection.execute(
                text(
                    """UPDATE shared_cipher_objects
                       SET state = 'active',
                           committed_at = COALESCE(committed_at, clock_timestamp()),
                           updated_at = clock_timestamp()
                       WHERE object_id = :obj
                       RETURNING active_ref_count, state, expires_at"""
                ),
                {"obj": clean_object_id},
            )
            .mappings()
            .first()
        )

    retired_object: dict[str, Any] | None = None
    if previous_object_id and previous_object_id != clean_object_id:
        retired_object = decrement_object_ref_in_tx(connection, object_id=previous_object_id)

    return {
        "objectId": clean_object_id,
        "activeRefCount": int(updated_obj["active_ref_count"]) if updated_obj else 1,
        "state": str(updated_obj["state"]) if updated_obj else "active",
        "expiresAt": (
            updated_obj["expires_at"].isoformat()
            if updated_obj and updated_obj.get("expires_at")
            else None
        ),
        "retiredObject": retired_object,
    }


def decrement_object_ref_in_tx(connection: Any, *, object_id: str) -> dict[str, Any] | None:
    """Decrement `active_ref_count` and mark `deleting` when zero remains."""
    obj = (
        connection.execute(
            text(
                """SELECT object_id, bucket, bucket_identity, object_key, generation,
                          state, active_ref_count
                   FROM shared_cipher_objects
                   WHERE object_id = :obj
                   FOR UPDATE"""
            ),
            {"obj": object_id},
        )
        .mappings()
        .first()
    )
    if obj is None:
        return None
    next_count = max(0, int(obj["active_ref_count"]) - 1)
    should_delete = next_count == 0 and obj["state"] in {"staging", "active"}
    next_state = "deleting" if should_delete else obj["state"]
    connection.execute(
        text(
            """UPDATE shared_cipher_objects
               SET active_ref_count = :cnt,
                   state = :state,
                   next_retry_at = CASE WHEN :state = 'deleting' THEN clock_timestamp() ELSE next_retry_at END,
                   updated_at = clock_timestamp()
               WHERE object_id = :obj"""
        ),
        {"cnt": next_count, "state": next_state, "obj": object_id},
    )
    if not should_delete:
        return None
    return {
        "objectId": str(obj["object_id"]),
        "bucket": str(obj["bucket"]),
        "bucketIdentity": str(obj["bucket_identity"]),
        "objectKey": str(obj["object_key"]),
        "generation": str(obj["generation"]) if obj.get("generation") is not None else None,
    }


def release_envelope_in_tx(connection: Any, *, request_id: str) -> dict[str, Any] | None:
    """Delete one request's wrapped-DEK envelope (`0ms` access cutoff) in-tx.

    Returns the object deletion descriptor when the underlying ciphertext
    object hits `active_ref_count == 0` and transitions to `deleting`.
    Safe to call when migration 477 tables are absent (no-op returns None).
    """
    reg_res = connection.execute(text("SELECT to_regclass('public.shared_cipher_envelopes')"))
    scalar_fn = getattr(reg_res, "scalar", None)
    if not (callable(scalar_fn) and scalar_fn()):
        return None
    removed = (
        connection.execute(
            text(
                """DELETE FROM shared_cipher_envelopes
                   WHERE request_id = :request
                   RETURNING object_id"""
            ),
            {"request": request_id},
        )
        .mappings()
        .first()
    )
    if removed is None:
        return None
    return decrement_object_ref_in_tx(connection, object_id=str(removed["object_id"]))


def _check_tables_present(connection: Any) -> bool:
    return bool(
        connection.execute(text("SELECT to_regclass('public.shared_cipher_objects')")).scalar()
    )


class SharedCipherRelayService(ExternalConnectorLifecycleStore):
    """Coordinates soft-delete-disabled object writes, reads, deletes, and GC."""

    def __init__(self, db: Any | None = None, *, store: CipherObjects | None = None) -> None:
        super().__init__(db=db)
        self._store = store

    def _resolve_store(self) -> CipherObjects:
        if self._store is not None:
            return self._store
        return configured_shared_cipher_store()

    async def upload_staging_object(
        self,
        *,
        owner_user_id: str,
        ciphertext: bytes,
        sha256: str,
        plaintext_bytes: int,
        mime_type: str | None = None,
        ttl_seconds: int | None = None,
    ) -> dict[str, Any]:
        """Validate quota + bounds, upload binary ciphertext, record `staging` row."""
        if self._store is None and not unified_shared_cipher_enabled():
            raise SharedCipherError("shared_cipher_unavailable")
        if not isinstance(ciphertext, (bytes, bytearray)):
            raise SharedCipherError("invalid_vault_blob")
        raw_ct = bytes(ciphertext)
        ct_len = len(raw_ct)
        if ct_len > MAX_UNIFIED_CIPHERTEXT_BYTES:
            raise SharedCipherError("payload_too_large")
        if ct_len < MIN_CIPHERTEXT_BYTES:
            raise SharedCipherError("invalid_vault_blob")
        if isinstance(plaintext_bytes, bool) or not isinstance(plaintext_bytes, int):
            raise SharedCipherError("invalid_vault_blob")
        if plaintext_bytes > MAX_UNIFIED_PLAINTEXT_BYTES:
            raise SharedCipherError("payload_too_large")
        if plaintext_bytes <= 0:
            raise SharedCipherError("invalid_vault_blob")
        # Ciphertext must at least carry plaintext + 16B GCM auth tag, without unbounded padding.
        if ct_len < plaintext_bytes + 16 or ct_len > plaintext_bytes + 128 * 1024:
            raise SharedCipherError("invalid_vault_blob")

        clean_sha = _normalize_sha256(sha256)
        clean_mime = _normalize_mime(mime_type)
        clean_ttl = _clamp_ttl_seconds(ttl_seconds)
        quota_limit = owner_quota_bytes()

        # Pre-flight quota check before spending object storage bandwidth.
        def check_quota(connection: Any) -> int:
            used = connection.execute(
                text(
                    """SELECT COALESCE(SUM(ciphertext_bytes), 0)
                       FROM shared_cipher_objects
                       WHERE owner_user_id = :owner
                         AND state IN ('staging', 'active')"""
                ),
                {"owner": owner_user_id},
            ).scalar()
            return int(used or 0)

        used_before = await self._transaction(check_quota)
        if used_before + ct_len > quota_limit:
            raise SharedCipherError("shared_quota_exceeded")

        store = self._resolve_store()
        object_id = str(uuid4())
        object_key = _build_object_key(owner_user_id, object_id)
        try:
            session_uri = await store.initiate(object_key, ct_len)
            generation = await store.send(session_uri, object_key, raw_ct)
        except Exception as err:
            logger.warning("shared_cipher upload failed: %s", _safe_error_code(err))
            raise SharedCipherError("shared_cipher_unavailable") from None

        now = datetime.now(UTC)
        staging_expires = now + timedelta(seconds=STAGING_TTL_SECONDS)
        object_expires = now + timedelta(seconds=clean_ttl)

        def record(connection: Any) -> dict[str, Any]:
            # Re-verify quota under owner advisory transaction lock so concurrent
            # uploads cannot overshoot the 250 MB ceiling.
            lock_key = int.from_bytes(
                hashlib.sha256(f"shared_cipher_quota:{owner_user_id}".encode()).digest()[:8],
                "big",
                signed=True,
            )
            connection.execute(text("SELECT pg_advisory_xact_lock(:k)"), {"k": lock_key})
            used = int(
                connection.execute(
                    text(
                        """SELECT COALESCE(SUM(ciphertext_bytes), 0)
                           FROM shared_cipher_objects
                           WHERE owner_user_id = :owner
                             AND state IN ('staging', 'active')"""
                    ),
                    {"owner": owner_user_id},
                ).scalar()
                or 0
            )
            if used + ct_len > quota_limit:
                raise SharedCipherError("shared_quota_exceeded")

            connection.execute(
                text(
                    """INSERT INTO shared_cipher_objects
                       (object_id, owner_user_id, bucket, bucket_identity, object_key,
                        generation, sha256, plaintext_bytes, ciphertext_bytes, mime_type,
                        state, active_ref_count, expires_at, staging_expires_at)
                       VALUES (:id, :owner, :bucket, :identity, :key,
                               :gen, :sha, :pt_bytes, :ct_bytes, :mime,
                               'staging', 0, :exp, :stage_exp)"""
                ),
                {
                    "id": object_id,
                    "owner": owner_user_id,
                    "bucket": _store_bucket_name(store),
                    "identity": str(store.identity).lower(),
                    "key": object_key,
                    "gen": str(generation),
                    "sha": clean_sha,
                    "pt_bytes": plaintext_bytes,
                    "ct_bytes": ct_len,
                    "mime": clean_mime,
                    "exp": object_expires,
                    "stage_exp": staging_expires,
                },
            )
            return {
                "objectId": object_id,
                "sha256": clean_sha,
                "plaintextBytes": plaintext_bytes,
                "ciphertextBytes": ct_len,
                "mimeType": clean_mime,
                "state": "staging",
                "stagingExpiresAt": staging_expires.isoformat(),
                "expiresAt": object_expires.isoformat(),
                "quotaUsedBytes": used + ct_len,
                "quotaLimitBytes": quota_limit,
            }

        try:
            return await self._transaction(record)
        except Exception:
            # Best-effort immediate orphan cleanup if DB insert or concurrent quota check failed.
            try:
                await store.remove(object_key, str(generation))
            except Exception as cleanup_err:
                logger.warning(
                    "shared_cipher orphan cleanup failed for %s: %s",
                    object_id,
                    _safe_error_code(cleanup_err),
                )
            raise

    async def download_ciphertext_for_request(
        self,
        *,
        requester_user_id: str,
        request_id: str,
    ) -> dict[str, Any]:
        """Stream-ready capability-gated raw ciphertext download for an entitled requester.

        Deliberately ungated on `HUSSH_UNIFIED_SHARED_CIPHER_ENABLED` so files
        already delivered remain readable if the write switch is paused.
        """
        clean_req = _normalize_uuid(request_id, code="request_unavailable")

        def read(connection: Any) -> dict[str, Any]:
            if not _check_tables_present(connection):
                raise SharedCipherError("answer_unavailable")
            row = (
                connection.execute(
                    text(
                        """SELECT r.request_id, r.owner_user_id, r.requester_user_id,
                                  r.status, r.terms_digest, r.amount_cents, r.agreed_amount_cents,
                                  r.escrow_id,
                                  d.source_kind, d.shared_object_id,
                                  e.object_id AS env_object_id, e.dek_epoch,
                                  o.object_key, o.ciphertext_bytes, o.plaintext_bytes,
                                  o.sha256, o.mime_type, o.state AS object_state,
                                  o.expires_at,
                                  p.status AS payment_status,
                                  p.stripe_mode AS payment_mode,
                                  p.reconciliation_required AS payment_reconciliation
                           FROM pkm_answer_requests r
                           JOIN pkm_answer_deliveries d ON d.request_id = r.request_id
                           JOIN shared_cipher_envelopes e ON e.request_id = r.request_id
                           JOIN shared_cipher_objects o ON o.object_id = e.object_id
                           LEFT JOIN pkm_answer_payment_orders p ON p.request_id = r.request_id
                           WHERE r.request_id = :request
                             AND r.requester_user_id = :requester
                             AND e.recipient_user_id = :requester"""
                    ),
                    {"request": clean_req, "requester": requester_user_id},
                )
                .mappings()
                .first()
            )
            if row is None or row["status"] != "answered":
                raise SharedCipherError("answer_unavailable")
            is_free_vault_blob = (row.get("source_kind") or "") in {
                "vault_blob",
                "unified_reply",
            } and int(row.get("amount_cents") or 0) == 0
            if not is_free_vault_blob:
                PkmAnswerPaymentService.require_paid_answer(connection, row)
            if row["object_state"] != "active":
                raise SharedCipherError("answer_unavailable")
            if row["expires_at"] is not None and row["expires_at"] <= datetime.now(UTC):
                raise SharedCipherError("shared_object_expired")
            return dict(row)

        meta = await self._transaction(read)
        store = self._resolve_store()
        try:
            data, _gen = await store.read(
                str(meta["object_key"]),
                limit=int(meta["ciphertext_bytes"]),
            )
        except Exception as err:
            logger.warning("shared_cipher read failed: %s", _safe_error_code(err))
            raise SharedCipherError("shared_cipher_unavailable") from None
        if data is None:
            raise SharedCipherError("answer_unavailable")
        return {
            "objectId": str(meta["env_object_id"]),
            "ciphertext": data,
            "ciphertextBytes": len(data),
            "plaintextBytes": int(meta["plaintext_bytes"]),
            "sha256": str(meta["sha256"]),
            "mimeType": str(meta["mime_type"]),
            "dekEpoch": int(meta["dek_epoch"]),
        }

    async def finalize_object_deletion(self, target: dict[str, Any]) -> dict[str, Any]:
        """Delete one zero-ref object from soft-delete-disabled storage and stamp state."""
        object_id = str(target["objectId"])
        object_key = str(target["objectKey"])
        generation = target.get("generation")
        try:
            store = self._resolve_store()
            await store.remove(object_key, str(generation) if generation is not None else None)
        except Exception as err:
            code = _safe_error_code(err)

            def mark_failed(connection: Any) -> dict[str, Any]:
                row = (
                    connection.execute(
                        text(
                            """SELECT delete_attempts
                               FROM shared_cipher_objects
                               WHERE object_id = :obj
                               FOR UPDATE"""
                        ),
                        {"obj": object_id},
                    )
                    .mappings()
                    .first()
                )
                attempts = int(row["delete_attempts"]) + 1 if row else 1
                next_retry = datetime.now(UTC) + timedelta(seconds=_retry_delay_seconds(attempts))
                connection.execute(
                    text(
                        """UPDATE shared_cipher_objects
                           SET state = 'delete_failed',
                               delete_attempts = :attempts,
                               last_delete_error = :err,
                               next_retry_at = :next_retry,
                               updated_at = clock_timestamp()
                           WHERE object_id = :obj
                             AND state IN ('deleting', 'delete_failed')"""
                    ),
                    {
                        "obj": object_id,
                        "attempts": attempts,
                        "err": code,
                        "next_retry": next_retry,
                    },
                )
                return {
                    "objectId": object_id,
                    "disposed": False,
                    "state": "delete_failed",
                    "attempts": attempts,
                    "error": code,
                }

            return await self._transaction(mark_failed)

        def mark_deleted(connection: Any) -> dict[str, Any]:
            connection.execute(
                text(
                    """UPDATE shared_cipher_objects
                       SET state = 'deleted',
                           deleted_at = COALESCE(deleted_at, clock_timestamp()),
                           last_delete_error = NULL,
                           next_retry_at = NULL,
                           updated_at = clock_timestamp()
                       WHERE object_id = :obj
                         AND state IN ('deleting', 'delete_failed')"""
                ),
                {"obj": object_id},
            )
            return {
                "objectId": object_id,
                "disposed": True,
                "state": "deleted",
            }

        return await self._transaction(mark_deleted)

    async def reap_shared_cipher_objects(self, *, limit: int = 50) -> dict[str, int]:
        """Sweep expired staging objects, expired active shares, and retryable deletes."""
        bounded = max(1, min(int(limit), 200))

        def claim(
            connection: Any,
        ) -> tuple[list[dict[str, Any]], int, int, int, int]:
            if not _check_tables_present(connection):
                return [], 0, 0, 0, 0

            # 1. Expired unattached staging objects (> 1h TTL).
            staging_rows = (
                connection.execute(
                    text(
                        """UPDATE shared_cipher_objects
                           SET state = 'deleting',
                               next_retry_at = clock_timestamp(),
                               updated_at = clock_timestamp()
                           WHERE object_id IN (
                             SELECT object_id FROM shared_cipher_objects
                             WHERE state = 'staging'
                               AND active_ref_count = 0
                               AND staging_expires_at <= clock_timestamp()
                             ORDER BY staging_expires_at
                             LIMIT :lim
                             FOR UPDATE SKIP LOCKED
                           )
                           RETURNING object_id, bucket, bucket_identity, object_key, generation"""
                    ),
                    {"lim": bounded},
                )
                .mappings()
                .all()
            )

            # 2. Expired active objects (default 30d TTL) -> drop envelopes first (`0ms` cutoff).
            expired_ids = [
                str(r["object_id"])
                for r in connection.execute(
                    text(
                        """SELECT object_id FROM shared_cipher_objects
                           WHERE state = 'active'
                             AND expires_at <= clock_timestamp()
                           ORDER BY expires_at
                           LIMIT :lim
                           FOR UPDATE SKIP LOCKED"""
                    ),
                    {"lim": bounded},
                )
                .mappings()
                .all()
            ]
            expired_rows: list[Any] = []
            if expired_ids:
                connection.execute(
                    text(
                        "DELETE FROM shared_cipher_envelopes "
                        "WHERE object_id = ANY(CAST(:ids AS UUID[]))"
                    ),
                    {"ids": expired_ids},
                )
                connection.execute(
                    text(
                        """UPDATE pkm_answer_deliveries
                           SET shared_object_id = NULL
                           WHERE shared_object_id = ANY(CAST(:ids AS UUID[]))"""
                    ),
                    {"ids": expired_ids},
                )
                expired_rows = (
                    connection.execute(
                        text(
                            """UPDATE shared_cipher_objects
                               SET active_ref_count = 0,
                                   state = 'deleting',
                                   next_retry_at = clock_timestamp(),
                                   updated_at = clock_timestamp()
                               WHERE object_id = ANY(CAST(:ids AS UUID[]))
                               RETURNING object_id, bucket, bucket_identity, object_key, generation"""
                        ),
                        {"ids": expired_ids},
                    )
                    .mappings()
                    .all()
                )

            # 3. Retry pending `deleting` / retryable `delete_failed` objects.
            claimed_ids = {str(r["object_id"]) for r in staging_rows} | {
                str(r["object_id"]) for r in expired_rows
            }
            retry_rows = [
                r
                for r in connection.execute(
                    text(
                        """SELECT object_id, bucket, bucket_identity, object_key, generation
                           FROM shared_cipher_objects
                           WHERE state IN ('deleting', 'delete_failed')
                             AND active_ref_count = 0
                             AND delete_attempts < :max_attempts
                             AND (next_retry_at IS NULL OR next_retry_at <= clock_timestamp())
                           ORDER BY next_retry_at NULLS FIRST
                           LIMIT :lim"""
                    ),
                    {"max_attempts": MAX_DELETE_ATTEMPTS, "lim": bounded},
                )
                .mappings()
                .all()
                if str(r["object_id"]) not in claimed_ids
            ]

            dead_letter = int(
                connection.execute(
                    text(
                        """SELECT COUNT(*) FROM shared_cipher_objects
                           WHERE state = 'delete_failed'
                             AND delete_attempts >= :max_attempts"""
                    ),
                    {"max_attempts": MAX_DELETE_ATTEMPTS},
                ).scalar()
                or 0
            )

            targets = [
                {
                    "objectId": str(r["object_id"]),
                    "bucket": str(r["bucket"]),
                    "bucketIdentity": str(r["bucket_identity"]),
                    "objectKey": str(r["object_key"]),
                    "generation": str(r["generation"]) if r.get("generation") is not None else None,
                }
                for r in [*staging_rows, *expired_rows, *retry_rows]
            ]
            return targets, len(staging_rows), len(expired_rows), len(retry_rows), dead_letter

        targets, n_staging, n_expired, n_retried, dead_letter = await self._transaction(claim)
        deleted = 0
        failed = 0
        for target in targets:
            res = await self.finalize_object_deletion(target)
            if res.get("disposed"):
                deleted += 1
            else:
                failed += 1
                if int(res.get("attempts") or 0) >= MAX_DELETE_ATTEMPTS:
                    dead_letter += 1
            await asyncio.sleep(0)
        return {
            "reapedStaging": n_staging,
            "reapedExpired": n_expired,
            "retried": n_retried,
            "deleted": deleted,
            "failed": failed,
            "deadLetterCount": dead_letter,
        }
