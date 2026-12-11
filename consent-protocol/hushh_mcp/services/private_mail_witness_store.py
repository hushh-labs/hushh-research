"""Durable, replica-wide reservations and immutable private Mail receipts.

No request content, connector credential or caller-selected award is stored.
"""

from __future__ import annotations

import json
from datetime import datetime, timezone
from typing import Any

from sqlalchemy import text

from db.db_client import get_db_connection
from hushh_mcp.operons.referral_scoring.mail_witness import MailWitnessRefused


def policy(user_id: str, *, include_withdrawn: bool = False) -> dict[str, Any] | None:
    with get_db_connection() as c:
        row = (
            c.execute(
                text(
                    "SELECT * FROM one_referral_mail_witness_optins WHERE user_id=:uid AND (:history OR (enabled AND revoked_at IS NULL AND expires_at>clock_timestamp()))"
                ),
                {"uid": user_id, "history": include_withdrawn},
            )
            .mappings()
            .first()
        )
    return dict(row) if row else None


def _authority(c: Any, user_id: str, device_id: str) -> dict[str, Any]:
    from hushh_mcp.services.personal_agent_direct_admission import _binding_matches_locked_owner

    c.execute(text("SET LOCAL lock_timeout='2s'"))
    c.execute(
        text(
            "SELECT pg_advisory_xact_lock_shared(hashtextextended(:uid,171)),pg_advisory_xact_lock_shared(hashtextextended(:uid,198))"
        ),
        {"uid": user_id},
    )
    owner = (
        c.execute(
            text("SELECT * FROM personal_agent_registry WHERE user_id=:uid FOR UPDATE"),
            {"uid": user_id},
        )
        .mappings()
        .first()
    )
    device = (
        c.execute(
            text(
                "SELECT device_public_key,platform,status FROM trusted_devices WHERE user_id=:uid AND device_id=:device FOR UPDATE"
            ),
            {"uid": user_id, "device": device_id},
        )
        .mappings()
        .first()
    )
    metadata = (owner or {}).get("backend_metadata") or {}
    record = (metadata.get("bindings") or {}).get(device_id) or {}
    binding = (record.get("envelope") or {}).get("binding") or {}
    if (
        not owner
        or owner.get("deployment_target") != "ace"
        or not device
        or not _binding_matches_locked_owner(
            owner, device, binding, record, user_id=user_id, device_id=device_id
        )
        or binding.get("role") != "app"
        or "pod.act" not in binding.get("scopes", [])
        or binding.get("environment") != "uat"
        or binding.get("version") != record.get("version")
        or not metadata.get("serviceUid")
        or binding.get("expires_at_ms", 0) <= int(datetime.now(timezone.utc).timestamp() * 1000)
    ):
        raise MailWitnessRefused("MAIL_WITNESS_AUTHORITY_CHANGED", 403)
    return {
        "device_id": device_id,
        "binding_version": binding["version"],
        "hushh_id": binding["hushh_id"],
        "pod_key_id": binding["pod_key_id"],
        "service_uid": metadata["serviceUid"],
        "placement_epoch": int(owner.get("placement_epoch") or 0),
        "public_key": device["device_public_key"],
    }


def current(user_id: str, device_id: str) -> dict[str, Any]:
    with get_db_connection() as c:
        return _authority(c, user_id, device_id)


def prepare(intent: dict[str, Any]) -> dict[str, Any]:
    params = {
        "id": intent["operation_id"],
        "uid": intent["owner_id"],
        "proposal": intent["proposal_id"],
        "intent": json.dumps(intent),
        "expires": datetime.fromtimestamp(intent["expires_at"], timezone.utc),
    }
    with get_db_connection() as c:
        c.execute(
            text("""INSERT INTO one_referral_mail_witness_operations(operation_id,user_id,proposal_id,intent,expires_at)
          VALUES(CAST(:id AS UUID),:uid,:proposal,CAST(:intent AS JSONB),:expires)
          ON CONFLICT(user_id,proposal_id) DO NOTHING"""),
            params,
        )
        row = (
            c.execute(
                text(
                    "SELECT intent,state FROM one_referral_mail_witness_operations WHERE user_id=:uid AND proposal_id=:proposal FOR UPDATE"
                ),
                params,
            )
            .mappings()
            .one()
        )
        existing = dict(row["intent"])
        for field in (
            "device_id",
            "request_digest",
            "account_hash",
            "credential_id",
            "pod_key_id",
            "service_uid",
            "binding_version",
            "lease_id",
            "placement_epoch",
            "witness_key_id",
        ):
            if existing[field] != intent[field]:
                raise MailWitnessRefused("MAIL_WITNESS_REVIEW_CHANGED")
        if row["state"] != "prepared":
            raise MailWitnessRefused("MAIL_WITNESS_ALREADY_DISPATCHED")
        return existing


def read(operation_id: str) -> dict[str, Any]:
    with get_db_connection() as c:
        row = (
            c.execute(
                text(
                    "SELECT * FROM one_referral_mail_witness_operations WHERE operation_id=CAST(:id AS UUID)"
                ),
                {"id": operation_id},
            )
            .mappings()
            .first()
        )
    if row is None:
        raise MailWitnessRefused("MAIL_WITNESS_NOT_FOUND", 404)
    return dict(row)


def _lock(
    c: Any, intent: dict[str, Any], witness: str, *, for_completion: bool = False
) -> dict[str, Any]:
    # Withdrawals serialize on the opt-in row; erasure remains fenced by the
    # actor FK and the existing tombstone boundary in the same transaction.
    try:
        authority = _authority(c, intent["owner_id"], intent["device_id"])
        current = all(authority[k] == intent[k] for k in authority if k != "public_key")
    except MailWitnessRefused:
        if not for_completion:
            raise
        authority, current = {}, False
    if not current and not for_completion:
        raise MailWitnessRefused("MAIL_WITNESS_AUTHORITY_CHANGED", 403)
    optin = (
        c.execute(
            text("SELECT * FROM one_referral_mail_witness_optins WHERE user_id=:uid FOR SHARE"),
            {"uid": intent["owner_id"]},
        )
        .mappings()
        .first()
    )
    if (
        not optin
        or optin["witness_email"] != witness
        or optin["lease_id"] != intent["lease_id"]
        or optin["placement_epoch"] != intent["placement_epoch"]
        or optin["witness_key_id"] != intent["witness_key_id"]
    ):
        raise MailWitnessRefused("MAIL_WITNESS_NOT_OPTED_IN", 403)
    active = bool(
        optin["enabled"]
        and optin["revoked_at"] is None
        and optin["expires_at"] > datetime.now(timezone.utc)
    )
    if not active and not for_completion:
        raise MailWitnessRefused("MAIL_WITNESS_NOT_OPTED_IN", 403)
    tombstone = c.execute(
        text(
            "SELECT EXISTS(SELECT 1 FROM account_deletion_tombstones WHERE user_id_hash='sha256:'||encode(sha256(convert_to(:uid,'UTF8')),'hex'))"
        ),
        {"uid": intent["owner_id"]},
    ).scalar()
    if tombstone:
        raise MailWitnessRefused("MAIL_WITNESS_OWNER_UNAVAILABLE", 403)
    row = (
        c.execute(
            text(
                "SELECT * FROM one_referral_mail_witness_operations WHERE operation_id=CAST(:id AS UUID) FOR UPDATE"
            ),
            {"id": intent["operation_id"]},
        )
        .mappings()
        .first()
    )
    if row is None or dict(row["intent"]) != intent:
        raise MailWitnessRefused("MAIL_WITNESS_INTENT_CHANGED", 403)
    return {**dict(row), "public_key": authority.get("public_key"), "eligible": active and current}


def claim(intent: dict[str, Any], witness: str, signature: str) -> dict[str, Any]:
    import base64

    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric import ec

    from hushh_mcp.operons.referral_scoring.mail_witness import canonical
    from hushh_mcp.services.pod_session_authority import verify_subject_proof

    with get_db_connection() as c:
        row = _lock(c, intent, witness)
        try:
            signing_public = serialization.load_der_public_key(
                base64.b64decode(row["public_key"], validate=True)
            )
            if not isinstance(signing_public, ec.EllipticCurvePublicKey) or not isinstance(
                signing_public.curve, ec.SECP256R1
            ):
                raise ValueError
        except (ValueError, TypeError):
            raise MailWitnessRefused("MAIL_WITNESS_CONFIRMATION_INVALID", 403) from None
        if not verify_subject_proof(row["public_key"], canonical(intent), signature):
            raise MailWitnessRefused("MAIL_WITNESS_CONFIRMATION_INVALID", 403)
        if row["state"] == "accepted":
            return {
                "status": "accepted",
                "message_id": row["message_id"],
                "completed_at_ms": int(row["completed_at"].timestamp() * 1000),
            }
        if row["state"] != "prepared":
            raise MailWitnessRefused("MAIL_WITNESS_OUTCOME_UNKNOWN")
        if row["expires_at"] <= datetime.now(timezone.utc):
            raise MailWitnessRefused("MAIL_WITNESS_EXPIRED")
        c.execute(
            text(
                "UPDATE one_referral_mail_witness_operations SET state='dispatching',dispatched_at=clock_timestamp(),witness_email=:w WHERE operation_id=CAST(:id AS UUID)"
            ),
            {"id": intent["operation_id"], "w": witness},
        )
        return {"status": "claimed"}


def complete(
    intent: dict[str, Any],
    witness: str,
    *,
    state: str,
    message_id: str | None = None,
    effect_key: str | None = None,
    completed_at: datetime | None = None,
    allow_award: bool = True,
) -> dict[str, Any]:
    with get_db_connection() as c:
        row = _lock(c, intent, witness, for_completion=True)
        if row["state"] in {"accepted", "failed", "uncertain"}:
            if (
                state != row["state"]
                or message_id != row["message_id"]
                or effect_key != row["effect_key"]
                or completed_at != row["completed_at"]
            ):
                raise MailWitnessRefused("MAIL_WITNESS_RECEIPT_CONFLICT", 403)
            return {"status": row["state"], "message_id": row["message_id"], "replayed": True}
        if row["state"] != "dispatching" or row["witness_email"] != witness:
            raise MailWitnessRefused("MAIL_WITNESS_NOT_CLAIMED", 403)
        if state not in {"accepted", "failed", "uncertain"}:
            raise MailWitnessRefused("MAIL_WITNESS_OUTCOME_INVALID", 422)
        if state == "accepted":
            if (
                not message_id
                or not effect_key
                or completed_at is None
                or completed_at < row["dispatched_at"]
                or completed_at > datetime.now(timezone.utc)
            ):
                raise MailWitnessRefused("MAIL_WITNESS_RECEIPT_INVALID", 422)
            if row["eligible"] and allow_award:
                c.execute(
                    text(
                        "INSERT INTO one_referral_completions(user_id,source_kind,source_key,completed_at) VALUES(:uid,'gmail_send',:effect,:completed) ON CONFLICT DO NOTHING"
                    ),
                    {"uid": intent["owner_id"], "effect": effect_key, "completed": completed_at},
                )
        c.execute(
            text(
                "UPDATE one_referral_mail_witness_operations SET state=:state,message_id=:message,effect_key=:effect,completed_at=:completed WHERE operation_id=CAST(:id AS UUID)"
            ),
            {
                "id": intent["operation_id"],
                "state": state,
                "message": message_id,
                "effect": effect_key,
                "completed": completed_at,
            },
        )
        return {"status": state, "message_id": message_id, "replayed": False}


def cancel_pending(user_id: str) -> int:
    with get_db_connection() as c:
        c.execute(
            text(
                "SELECT pg_advisory_xact_lock_shared(hashtextextended(:uid,171)),pg_advisory_xact_lock_shared(hashtextextended(:uid,198))"
            ),
            {"uid": user_id},
        )
        c.execute(
            text("SELECT user_id FROM personal_agent_registry WHERE user_id=:uid FOR UPDATE"),
            {"uid": user_id},
        )
        c.execute(
            text(
                "UPDATE one_referral_mail_witness_optins SET enabled=false,revoked_at=clock_timestamp() WHERE user_id=:uid"
            ),
            {"uid": user_id},
        )
        c.execute(
            text(
                "UPDATE one_referral_mail_witness_operations SET state='cancelled' WHERE user_id=:uid AND state='prepared'"
            ),
            {"uid": user_id},
        )
        return c.execute(
            text(
                "SELECT count(*) FROM one_referral_mail_witness_operations WHERE user_id=:uid AND state='dispatching'"
            ),
            {"uid": user_id},
        ).scalar_one()
