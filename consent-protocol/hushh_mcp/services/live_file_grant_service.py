# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Live File Grants (`snapshot` vs `live`) with CAS revisions and DEK rotation.

Builds directly on migration 477 (`shared_cipher_objects` and
`shared_cipher_envelopes`) so owners can choose between:
* `snapshot` (default): immutable point-in-time copy (e.g. monthly bank statement).
* `live`: evolving document grant where unlocked owner edits publish monotonic
  `Rev N -> Rev N+1` updates guarded by strict compare-and-swap (`expected_revision`).

Forward secrecy invariant:
Whenever any peer's grant for a `source_file_id` (or shared `current_object_id`)
is revoked, every remaining active sibling `live` grant for that file flips
`needs_dek_rotation = TRUE`. The next `publish_revision` call MUST advance
`dek_epoch` (`new_dek_epoch > current_dek_epoch`), guaranteeing the revoked peer
cannot decrypt any future revision even if they previously cached an older DEK.
"""

from __future__ import annotations

import json
import os
import re
from datetime import UTC, datetime
from typing import Any
from uuid import UUID

from sqlalchemy import text

from hushh_mcp.services.document_delivery.storage import CipherObjects
from hushh_mcp.services.external_connector_lifecycle_store import (
    ExternalConnectorLifecycleStore,
)
from hushh_mcp.services.shared_cipher_relay_service import (
    LEGACY_INLINE_MAX_PLAINTEXT_BYTES,
    MAX_UNIFIED_PLAINTEXT_BYTES,
    SharedCipherError,
    SharedCipherRelayService,
    bind_envelope_in_tx,
)

VALID_SHARE_MODES = frozenset({"snapshot", "live"})
_HEX64_RE = re.compile(r"^[0-9a-f]{64}$")


class LiveFileGrantError(RuntimeError):
    """Safe machine-readable error code. Never exposes plaintext, keys, or SQL."""


def live_file_grants_enabled() -> bool:
    """Off-by-default write switch outside `dev` for creating `live` grants."""
    return (os.getenv("HUSSH_LIVE_FILE_GRANTS_ENABLED") or "").strip().lower() == "true"


def normalize_share_mode(value: Any) -> str:
    mode = "snapshot" if value is None or str(value).strip() == "" else str(value).strip().lower()
    if mode not in VALID_SHARE_MODES:
        raise LiveFileGrantError("invalid_share_mode")
    return mode


def _normalize_uuid(value: Any, code: str = "grant_unavailable") -> str:
    try:
        return str(UUID(str(value or "").strip()))
    except (ValueError, AttributeError):
        raise LiveFileGrantError(code) from None


def _clean_source_file_id(value: Any) -> str | None:
    if value is None:
        return None
    cleaned = str(value).strip()[:160]
    return cleaned or None


def _grants_table_present(connection: Any) -> bool:
    res = connection.execute(text("SELECT to_regclass('public.shared_file_grants')"))
    scalar_fn = getattr(res, "scalar", None)
    if not callable(scalar_fn):
        return False
    val = scalar_fn()
    return isinstance(val, str) and bool(val)


def serialize_grant_row(row: Any) -> dict[str, Any]:
    return {
        "grantId": str(row["grant_id"]),
        "requestId": str(row["request_id"]),
        "ownerUserId": str(row["owner_user_id"]),
        "recipientUserId": str(row["recipient_user_id"]),
        "sourceFileId": row.get("source_file_id"),
        "mode": str(row["mode"]),
        "currentRevision": int(row["current_revision"]),
        "currentObjectId": (
            str(row["current_object_id"]) if row.get("current_object_id") is not None else None
        ),
        "currentSha256": row.get("current_sha256"),
        "currentFileName": row.get("current_file_name"),
        "currentBytes": int(row["current_bytes"]) if row.get("current_bytes") is not None else None,
        "dekEpoch": int(row["dek_epoch"]),
        "needsDekRotation": bool(row["needs_dek_rotation"]),
        "status": str(row["status"]),
        "expiresAt": row["expires_at"].isoformat() if row.get("expires_at") else None,
        "createdAt": row["created_at"].isoformat() if row.get("created_at") else None,
        "updatedAt": row["updated_at"].isoformat() if row.get("updated_at") else None,
        "revokedAt": row["revoked_at"].isoformat() if row.get("revoked_at") else None,
    }


def upsert_grant_in_tx(
    connection: Any,
    *,
    request_id: str,
    owner_user_id: str,
    recipient_user_id: str,
    mode: str = "snapshot",
    source_file_id: str | None = None,
    object_id: str | None = None,
    sha256: str | None = None,
    file_name: str | None = None,
    raw_bytes: int | None = None,
    expires_at: Any = None,
) -> dict[str, Any] | None:
    """Create or refresh a `shared_file_grants` row inside the release transaction."""
    if not _grants_table_present(connection):
        return None
    clean_mode = normalize_share_mode(mode)
    clean_source = _clean_source_file_id(source_file_id)
    clean_sha = str(sha256).strip().lower() if sha256 else None
    if clean_sha and not _HEX64_RE.fullmatch(clean_sha):
        raise LiveFileGrantError("invalid_vault_blob")
    clean_name = str(file_name).strip()[:255] if file_name else None
    row = (
        connection.execute(
            text(
                """INSERT INTO shared_file_grants
                   (request_id, owner_user_id, recipient_user_id, source_file_id,
                    mode, current_revision, current_object_id, current_sha256,
                    current_file_name, current_bytes, dek_epoch, needs_dek_rotation,
                    status, expires_at)
                   VALUES (:req, :owner, :recip, :src,
                           :mode, 1, :obj, :sha,
                           :fname, :bytes, 1, FALSE,
                           'active', :exp)
                   ON CONFLICT (request_id) DO UPDATE SET
                     source_file_id = EXCLUDED.source_file_id,
                     mode = EXCLUDED.mode,
                     current_object_id = EXCLUDED.current_object_id,
                     current_sha256 = EXCLUDED.current_sha256,
                     current_file_name = EXCLUDED.current_file_name,
                     current_bytes = EXCLUDED.current_bytes,
                     expires_at = EXCLUDED.expires_at,
                     status = 'active',
                     revoked_at = NULL,
                     updated_at = clock_timestamp()
                   RETURNING grant_id, request_id, owner_user_id, recipient_user_id,
                             source_file_id, mode, current_revision, current_object_id,
                             current_sha256, current_file_name, current_bytes,
                             dek_epoch, needs_dek_rotation, status, expires_at,
                             created_at, updated_at, revoked_at"""
            ),
            {
                "req": request_id,
                "owner": owner_user_id,
                "recip": recipient_user_id,
                "src": clean_source,
                "mode": clean_mode,
                "obj": object_id,
                "sha": clean_sha,
                "fname": clean_name,
                "bytes": raw_bytes,
                "exp": expires_at,
            },
        )
        .mappings()
        .first()
    )
    return serialize_grant_row(row) if row is not None else None


def revoke_grant_in_tx(connection: Any, *, request_id: str) -> dict[str, Any] | None:
    """Revoke one request's grant and flag active sibling live grants for DEK rotation."""
    if not _grants_table_present(connection):
        return None
    row = (
        connection.execute(
            text(
                """SELECT grant_id, owner_user_id, source_file_id, current_object_id, status
                   FROM shared_file_grants
                   WHERE request_id = :req
                   FOR UPDATE"""
            ),
            {"req": request_id},
        )
        .mappings()
        .first()
    )
    if row is None:
        return None
    owner_uid = str(row["owner_user_id"])
    source_file_id = row.get("source_file_id")
    current_object_id = (
        str(row["current_object_id"]) if row.get("current_object_id") is not None else None
    )
    if row["status"] != "revoked":
        connection.execute(
            text(
                """UPDATE shared_file_grants
                   SET status = 'revoked',
                       revoked_at = clock_timestamp(),
                       current_object_id = NULL,
                       updated_at = clock_timestamp()
                   WHERE grant_id = :gid"""
            ),
            {"gid": str(row["grant_id"])},
        )
    flagged = 0
    if source_file_id is not None or current_object_id is not None:
        res = connection.execute(
            text(
                """UPDATE shared_file_grants
                   SET needs_dek_rotation = TRUE,
                       updated_at = clock_timestamp()
                   WHERE owner_user_id = :owner
                     AND grant_id <> :gid
                     AND status = 'active'
                     AND mode = 'live'
                     AND (
                       (:src IS NOT NULL AND source_file_id = :src)
                       OR (:obj IS NOT NULL AND current_object_id = CAST(:obj AS UUID))
                     )"""
            ),
            {
                "owner": owner_uid,
                "gid": str(row["grant_id"]),
                "src": source_file_id,
                "obj": current_object_id,
            },
        )
        flagged = int(res.rowcount or 0)
    return {
        "grantId": str(row["grant_id"]),
        "siblingsFlaggedForRotation": flagged,
    }


def read_grant_summary_map(
    connection: Any,
    *,
    request_ids: list[str],
) -> dict[str, dict[str, Any]]:
    """Batch-load compact grant summaries keyed by `request_id` (no plaintext)."""
    if not request_ids or not _grants_table_present(connection):
        return {}
    rows = (
        connection.execute(
            text(
                """SELECT grant_id, request_id, owner_user_id, recipient_user_id,
                          source_file_id, mode, current_revision, current_object_id,
                          current_sha256, current_file_name, current_bytes,
                          dek_epoch, needs_dek_rotation, status, expires_at,
                          created_at, updated_at, revoked_at
                   FROM shared_file_grants
                   WHERE request_id = ANY(CAST(:ids AS UUID[]))"""
            ),
            {"ids": request_ids},
        )
        .mappings()
        .all()
    )
    return {str(r["request_id"]): serialize_grant_row(r) for r in rows}


def _validate_envelope(envelope: Any) -> dict[str, Any]:
    if not isinstance(envelope, dict):
        raise LiveFileGrantError("invalid_envelope")
    for req_key in ("recipientKeyId", "ciphertext", "iv", "senderEphemeralPublicKeyJwk"):
        if not envelope.get(req_key):
            raise LiveFileGrantError("invalid_envelope")
    if not isinstance(envelope.get("senderEphemeralPublicKeyJwk"), dict):
        raise LiveFileGrantError("invalid_envelope")
    if any(k in envelope for k in ("plaintext", "answer", "value")):
        raise LiveFileGrantError("invalid_envelope")
    if envelope.get("algorithm", "ECDH-P256-AES256-GCM") != "ECDH-P256-AES256-GCM":
        raise LiveFileGrantError("invalid_envelope")
    return envelope


def _validate_blob_ref(value: Any, *, has_shared_object: bool) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise LiveFileGrantError("invalid_vault_blob")
    file_id = str(value.get("fileId") or "").strip()
    file_name = str(value.get("fileName") or "").strip()
    sha256 = str(value.get("sha256") or "").strip().lower()
    raw_bytes = value.get("bytes")
    institution = str(value.get("institution") or "").strip()[:120] or None
    scope_label = str(value.get("scopeLabel") or "Shared document").strip()[:160]
    if (
        not (1 <= len(file_id) <= 128)
        or not (1 <= len(file_name) <= 255)
        or not _HEX64_RE.fullmatch(sha256)
        or isinstance(raw_bytes, bool)
        or not isinstance(raw_bytes, int)
        or raw_bytes <= 0
    ):
        raise LiveFileGrantError("invalid_vault_blob")
    limit = MAX_UNIFIED_PLAINTEXT_BYTES if has_shared_object else LEGACY_INLINE_MAX_PLAINTEXT_BYTES
    if raw_bytes > limit:
        raise LiveFileGrantError("payload_too_large")
    return {
        "fileId": file_id,
        "fileName": file_name,
        "sha256": sha256,
        "bytes": raw_bytes,
        "institution": institution,
        "scopeLabel": scope_label,
    }


class LiveFileGrantService(ExternalConnectorLifecycleStore):
    """Owner revision publisher and participant live-grant reader."""

    def __init__(self, db: Any | None = None, *, store: CipherObjects | None = None) -> None:
        super().__init__(db=db)
        self._store = store

    def _relay(self) -> SharedCipherRelayService:
        return SharedCipherRelayService(db=self.db, store=self._store)

    async def list_owner_live_grants(
        self,
        *,
        owner_user_id: str,
        source_file_id: str | None = None,
    ) -> list[dict[str, Any]]:
        """List active `live` grants owned by this user, with each peer's active ECDH key."""
        clean_src = _clean_source_file_id(source_file_id)

        def read(connection: Any) -> list[dict[str, Any]]:
            if not _grants_table_present(connection):
                return []
            rows = (
                connection.execute(
                    text(
                        """SELECT g.grant_id, g.request_id, g.owner_user_id, g.recipient_user_id,
                                  g.source_file_id, g.mode, g.current_revision,
                                  g.current_object_id, g.current_sha256, g.current_file_name,
                                  g.current_bytes, g.dek_epoch, g.needs_dek_rotation,
                                  g.status, g.expires_at, g.created_at, g.updated_at, g.revoked_at,
                                  k.key_id AS recipient_key_id,
                                  k.public_key_jwk AS recipient_public_key_jwk,
                                  k.algorithm AS recipient_key_algorithm
                           FROM shared_file_grants g
                           LEFT JOIN LATERAL (
                             SELECT key_id, public_key_jwk, algorithm
                             FROM marketplace_recipient_keys
                             WHERE user_id = g.recipient_user_id
                               AND status = 'active'
                               AND key_id <> ''
                               AND public_key_jwk IS NOT NULL
                               AND public_key_jwk <> '{}'::jsonb
                             ORDER BY created_at DESC
                             LIMIT 1
                           ) k ON TRUE
                           WHERE g.owner_user_id = :owner
                             AND g.status = 'active'
                             AND g.mode = 'live'
                             AND (:src IS NULL OR g.source_file_id = :src)
                           ORDER BY g.updated_at DESC
                           LIMIT 50"""
                    ),
                    {"owner": owner_user_id, "src": clean_src},
                )
                .mappings()
                .all()
            )
            out = []
            for row in rows:
                item = serialize_grant_row(row)
                item["recipientKey"] = (
                    {
                        "keyId": str(row["recipient_key_id"]),
                        "publicKeyJwk": row["recipient_public_key_jwk"],
                        "algorithm": str(
                            row.get("recipient_key_algorithm") or "ECDH-P256-AES256-GCM"
                        ),
                    }
                    if row.get("recipient_key_id") and row.get("recipient_public_key_jwk")
                    else None
                )
                out.append(item)
            return out

        return list(await self._transaction(read))

    async def get_for_request(
        self,
        *,
        actor_user_id: str,
        request_id: str,
    ) -> dict[str, Any]:
        """Return grant metadata to the owner or requester of a request."""
        clean_req = _normalize_uuid(request_id, code="grant_unavailable")

        def read(connection: Any) -> dict[str, Any]:
            if not _grants_table_present(connection):
                raise LiveFileGrantError("grant_unavailable")
            row = (
                connection.execute(
                    text(
                        """SELECT grant_id, request_id, owner_user_id, recipient_user_id,
                                  source_file_id, mode, current_revision, current_object_id,
                                  current_sha256, current_file_name, current_bytes,
                                  dek_epoch, needs_dek_rotation, status, expires_at,
                                  created_at, updated_at, revoked_at
                           FROM shared_file_grants
                           WHERE request_id = :req
                             AND (owner_user_id = :actor OR recipient_user_id = :actor)"""
                    ),
                    {"req": clean_req, "actor": actor_user_id},
                )
                .mappings()
                .first()
            )
            if row is None:
                raise LiveFileGrantError("grant_unavailable")
            return serialize_grant_row(row)

        return dict(await self._transaction(read))

    async def publish_revision(
        self,
        *,
        owner_user_id: str,
        grant_id: str,
        expected_revision: int,
        dek_epoch: int,
        vault_blob_ref: dict[str, Any],
        envelope: dict[str, Any],
        shared_object_id: str | None = None,
    ) -> dict[str, Any]:
        """Atomically advance a `live` grant from `Rev N` to `Rev N+1` via strict CAS.

        Rejects stale offline writes (`409 revision_conflict`), refuses immutable
        `snapshot` grants (`409 grant_not_live`), requires incremented `dek_epoch`
        whenever `needs_dek_rotation` is set (`409 dek_rotation_required`), and
        terminally deletes any superseded zero-ref ciphertext object post-commit.
        """
        clean_gid = _normalize_uuid(grant_id)
        if (
            isinstance(expected_revision, bool)
            or not isinstance(expected_revision, int)
            or expected_revision < 1
        ):
            raise LiveFileGrantError("invalid_revision")
        if isinstance(dek_epoch, bool) or not isinstance(dek_epoch, int) or dek_epoch < 1:
            raise LiveFileGrantError("invalid_dek_epoch")
        clean_obj: str | None = None
        if shared_object_id is not None and str(shared_object_id).strip():
            clean_obj = _normalize_uuid(shared_object_id, code="invalid_shared_object")
        clean_env = _validate_envelope(envelope)
        blob = _validate_blob_ref(vault_blob_ref, has_shared_object=clean_obj is not None)

        def write(connection: Any) -> tuple[dict[str, Any] | None, dict[str, Any]]:
            grant = (
                connection.execute(
                    text(
                        """SELECT g.grant_id, g.request_id, g.owner_user_id, g.recipient_user_id,
                                  g.source_file_id, g.mode, g.current_revision,
                                  g.current_object_id, g.dek_epoch, g.needs_dek_rotation,
                                  g.status, g.expires_at
                           FROM shared_file_grants g
                           WHERE g.grant_id = :gid AND g.owner_user_id = :owner
                           FOR UPDATE"""
                    ),
                    {"gid": clean_gid, "owner": owner_user_id},
                )
                .mappings()
                .first()
            )
            if grant is None:
                raise LiveFileGrantError("grant_unavailable")
            if grant["status"] != "active":
                raise LiveFileGrantError("grant_not_active")
            if grant["expires_at"] is not None and grant["expires_at"] <= datetime.now(UTC):
                raise LiveFileGrantError("grant_expired")
            if grant["mode"] != "live":
                raise LiveFileGrantError("grant_not_live")

            current_rev = int(grant["current_revision"])
            if expected_revision != current_rev:
                raise LiveFileGrantError("revision_conflict")

            current_epoch = int(grant["dek_epoch"])
            if dek_epoch < current_epoch:
                raise LiveFileGrantError("dek_rotation_required")
            if bool(grant["needs_dek_rotation"]) and dek_epoch <= current_epoch:
                raise LiveFileGrantError("dek_rotation_required")

            req_id = str(grant["request_id"])
            recip_id = str(grant["recipient_user_id"])

            req_row = (
                connection.execute(
                    text(
                        """SELECT status, source_kind FROM (
                             SELECT r.status, COALESCE(d.source_kind, 'vault_blob') AS source_kind
                             FROM pkm_answer_requests r
                             LEFT JOIN pkm_answer_deliveries d ON d.request_id = r.request_id
                             WHERE r.request_id = :req AND r.owner_user_id = :owner
                             FOR UPDATE OF r
                           ) sub"""
                    ),
                    {"req": req_id, "owner": owner_user_id},
                )
                .mappings()
                .first()
            )
            if req_row is None or req_row["status"] not in {"approved", "answered"}:
                raise LiveFileGrantError("grant_not_active")

            key_row = connection.execute(
                text(
                    """SELECT key_id FROM marketplace_recipient_keys
                       WHERE user_id = :recip AND key_id = :kid AND status = 'active'
                       FOR SHARE"""
                ),
                {"recip": recip_id, "kid": str(clean_env["recipientKeyId"])},
            ).first()
            if key_row is None:
                raise LiveFileGrantError("invalid_envelope")

            next_rev = current_rev + 1
            retired_obj: dict[str, Any] | None = None
            if clean_obj is not None:
                try:
                    binding = bind_envelope_in_tx(
                        connection,
                        request_id=req_id,
                        object_id=clean_obj,
                        owner_user_id=owner_user_id,
                        requester_user_id=recip_id,
                        recipient_key_id=str(clean_env["recipientKeyId"]),
                        wrapped_envelope={
                            "recipientKeyId": str(clean_env["recipientKeyId"]),
                            "ciphertext": str(clean_env["ciphertext"]),
                            "iv": str(clean_env["iv"]),
                            "senderEphemeralPublicKeyJwk": clean_env["senderEphemeralPublicKeyJwk"],
                            "algorithm": "ECDH-P256-AES256-GCM",
                        },
                        expected_sha256=blob["sha256"],
                        expected_plaintext_bytes=blob["bytes"],
                        dek_epoch=dek_epoch,
                    )
                except SharedCipherError as err:
                    raise LiveFileGrantError(str(err)) from None
                retired_obj = binding.get("retiredObject")
            elif grant.get("current_object_id") is not None:
                # Transitioning off an object-backed revision back to inline cleans up envelope ref.
                from hushh_mcp.services.shared_cipher_relay_service import release_envelope_in_tx

                retired_obj = release_envelope_in_tx(connection, request_id=req_id)

            revisions_meta: dict[str, Any] = {
                "vault_blob_sha256": blob["sha256"],
                "file_grant_revision": next_rev,
                "dek_epoch": dek_epoch,
            }
            if clean_obj is not None:
                revisions_meta["shared_object_id"] = clean_obj

            connection.execute(
                text(
                    """UPDATE pkm_answer_deliveries
                       SET recipient_key_id = :key_id,
                           ciphertext = :ct,
                           iv = :iv,
                           sender_ephemeral_public_key_jwk = CAST(:pub AS JSONB),
                           source_revisions = COALESCE(source_revisions, '{}'::jsonb) || CAST(:rev AS JSONB),
                           vault_blob_ref = CAST(:blob AS JSONB),
                           shared_object_id = :obj
                       WHERE request_id = :req"""
                ),
                {
                    "req": req_id,
                    "key_id": str(clean_env["recipientKeyId"]),
                    "ct": str(clean_env["ciphertext"]),
                    "iv": str(clean_env["iv"]),
                    "pub": json.dumps(clean_env["senderEphemeralPublicKeyJwk"]),
                    "rev": json.dumps(revisions_meta),
                    "blob": json.dumps(blob),
                    "obj": clean_obj,
                },
            )
            connection.execute(
                text(
                    """UPDATE pkm_answer_requests
                       SET vault_blob_ref = CAST(:blob AS JSONB),
                           updated_at = clock_timestamp()
                       WHERE request_id = :req"""
                ),
                {"req": req_id, "blob": json.dumps(blob)},
            )
            updated = (
                connection.execute(
                    text(
                        """UPDATE shared_file_grants
                           SET current_revision = :next_rev,
                               current_object_id = :obj,
                               current_sha256 = :sha,
                               current_file_name = :fname,
                               current_bytes = :bytes,
                               dek_epoch = :epoch,
                               needs_dek_rotation = FALSE,
                               updated_at = clock_timestamp()
                           WHERE grant_id = :gid
                           RETURNING grant_id, request_id, owner_user_id, recipient_user_id,
                                     source_file_id, mode, current_revision, current_object_id,
                                     current_sha256, current_file_name, current_bytes,
                                     dek_epoch, needs_dek_rotation, status, expires_at,
                                     created_at, updated_at, revoked_at"""
                    ),
                    {
                        "gid": clean_gid,
                        "next_rev": next_rev,
                        "obj": clean_obj,
                        "sha": blob["sha256"],
                        "fname": blob["fileName"],
                        "bytes": blob["bytes"],
                        "epoch": dek_epoch,
                    },
                )
                .mappings()
                .first()
            )
            return retired_obj, serialize_grant_row(updated)

        retired_obj, grant_payload = await self._transaction(write)
        if retired_obj is not None:
            disposal = await self._relay().finalize_object_deletion(retired_obj)
            grant_payload["supersededObjectState"] = disposal["state"]
            grant_payload["supersededObjectDisposed"] = bool(disposal["disposed"])
        return dict(grant_payload)
