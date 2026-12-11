"""Content-free commitments for an independently witnessed, owner-reviewed send.

These values describe an operation, never prove that it happened. Only the
out-of-pod executor may turn a successful Google send into a completion receipt.
"""

from __future__ import annotations

import hashlib
import json
import re
from collections.abc import Mapping
from typing import Any
from uuid import UUID

KIND = "ace_mail_send_confirmation_v1"
PURPOSE = "owner-confirmed-gmail-send"
SEND_PATH = "/v1/connectors/gmail/send"
HUB_PATH = "/api/one/referrals/private-mail"
HUB_ORIGIN = "https://consent-protocol-f2gsa4kfsq-uc.a.run.app"
HASH = re.compile(r"^[a-f0-9]{64}$")
PROPOSAL = re.compile(r"^gmod_[A-Za-z0-9_-]{16,64}$")
INTENT_FIELDS = frozenset(
    {
        "kind",
        "purpose",
        "environment",
        "owner_id",
        "operation_id",
        "proposal_id",
        "device_id",
        "hushh_id",
        "pod_key_id",
        "service_uid",
        "binding_version",
        "lease_id",
        "placement_epoch",
        "account_hash",
        "credential_id",
        "request_digest",
        "nonce",
        "expires_at",
        "witness_key_id",
    }
)


class MailWitnessRefused(ValueError):
    def __init__(self, code: str = "MAIL_WITNESS_REFUSED", status: int = 409):
        self.code = code
        self.status = status
        super().__init__(code)


def canonical(value: Any) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def digest(value: Any) -> str:
    return hashlib.sha256(canonical(value).encode("utf-8")).hexdigest()


def account_hash(subject: str) -> str:
    if not isinstance(subject, str) or not subject or len(subject) > 256:
        raise MailWitnessRefused("MAIL_WITNESS_ACCOUNT_INVALID", 422)
    return hashlib.sha256(subject.encode("utf-8")).hexdigest()


def effect_key(subject: str, message_id: str) -> str:
    if not isinstance(message_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,256}", message_id):
        raise MailWitnessRefused("MAIL_WITNESS_PROVIDER_RESPONSE_INVALID", 502)
    message_hash = hashlib.sha256(message_id.encode("utf-8")).hexdigest()
    return f"gmail-effect:{account_hash(subject)}:{message_hash}"


def request_commitment(
    draft: Mapping[str, Any],
    *,
    subject: str,
    sender_email: str,
    credential_id: str,
    review_salt: str,
) -> str:
    # The browser commits the exact normalized preview it displayed. The
    # executor independently normalizes it and constructs the MIME itself.
    if set(draft) != {"to", "cc", "bcc", "subject", "body", "html_body"}:
        raise MailWitnessRefused("MAIL_WITNESS_REVIEW_INVALID", 422)
    if not isinstance(sender_email, str) or not sender_email or len(sender_email) > 320:
        raise MailWitnessRefused("MAIL_WITNESS_ACCOUNT_INVALID", 422)
    if not isinstance(credential_id, str) or not 1 <= len(credential_id) <= 256:
        raise MailWitnessRefused("MAIL_WITNESS_ACCOUNT_INVALID", 422)
    if not isinstance(review_salt, str) or not HASH.fullmatch(review_salt):
        raise MailWitnessRefused("MAIL_WITNESS_REVIEW_INVALID", 422)
    return digest(
        {
            "draft": dict(draft),
            "google_sub": subject,
            "sender_email": sender_email.strip().lower(),
            "credential_id": credential_id,
            "review_salt": review_salt,
        }
    )


def validate_intent(value: Any, *, now: int | None = None) -> dict[str, Any]:
    if not isinstance(value, dict) or set(value) != INTENT_FIELDS:
        raise MailWitnessRefused("MAIL_WITNESS_INTENT_INVALID", 422)
    if (value["kind"], value["purpose"], value["environment"]) != (KIND, PURPOSE, "uat"):
        raise MailWitnessRefused("MAIL_WITNESS_PURPOSE_INVALID", 403)
    if any(
        not isinstance(value[k], str) or not 1 <= len(value[k]) <= 256
        for k in INTENT_FIELDS - {"binding_version", "expires_at", "placement_epoch"}
    ):
        raise MailWitnessRefused("MAIL_WITNESS_INTENT_INVALID", 422)
    if not PROPOSAL.fullmatch(value["proposal_id"]):
        raise MailWitnessRefused("MAIL_WITNESS_INTENT_INVALID", 422)
    if not all(
        HASH.fullmatch(value[k]) for k in ("request_digest", "account_hash", "witness_key_id")
    ):
        raise MailWitnessRefused("MAIL_WITNESS_INTENT_INVALID", 422)
    if type(value["binding_version"]) is not int or value["binding_version"] < 1:
        raise MailWitnessRefused("MAIL_WITNESS_INTENT_INVALID", 422)
    if type(value["expires_at"]) is not int:
        raise MailWitnessRefused("MAIL_WITNESS_INTENT_INVALID", 422)
    if type(value["placement_epoch"]) is not int or value["placement_epoch"] < 0:
        raise MailWitnessRefused("MAIL_WITNESS_INTENT_INVALID", 422)
    try:
        if str(UUID(value["operation_id"])) != value["operation_id"]:
            raise ValueError
    except ValueError:
        raise MailWitnessRefused("MAIL_WITNESS_INTENT_INVALID", 422) from None
    if not re.fullmatch(r"[A-Za-z0-9_-]{32,64}", value["nonce"]):
        raise MailWitnessRefused("MAIL_WITNESS_INTENT_INVALID", 422)
    if now is not None and not now < value["expires_at"] <= now + 120:
        raise MailWitnessRefused("MAIL_WITNESS_EXPIRED", 409)
    return dict(value)


RECEIPT_KIND = "sentinel_gmail_send_receipt_v1"
OUTCOME_KIND = "sentinel_gmail_send_outcome_v1"


def receipt_signer(root_key: bytes):
    """Purpose-separated key held outside the owner sandbox, never a pod key."""
    from cryptography.hazmat.primitives import hashes
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    from cryptography.hazmat.primitives.kdf.hkdf import HKDF

    if len(root_key) < 32:
        raise MailWitnessRefused("MAIL_WITNESS_SIGNER_UNAVAILABLE", 503)
    seed = HKDF(
        algorithm=hashes.SHA256(),
        length=32,
        salt=None,
        info=b"hussh.sentinel.gmail-send-receipt.v1",
    ).derive(root_key)
    return Ed25519PrivateKey.from_private_bytes(seed)


def public_receipt_key(signer) -> dict[str, str]:
    import base64

    from cryptography.hazmat.primitives import serialization

    raw = signer.public_key().public_bytes(
        serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo
    )
    return {
        "public_key": base64.b64encode(raw).decode("ascii"),
        "key_id": hashlib.sha256(raw).hexdigest(),
    }


def sign_receipt(
    signer, intent: dict[str, Any], *, message_id: str, subject: str, completed_at_ms: int
) -> dict[str, Any]:
    import base64

    validate_intent(intent)
    key = public_receipt_key(signer)
    if account_hash(subject) != intent["account_hash"] or key["key_id"] != intent["witness_key_id"]:
        raise MailWitnessRefused("MAIL_WITNESS_ACCOUNT_CHANGED", 403)
    receipt = {
        "kind": RECEIPT_KIND,
        "intent": intent,
        "provider_operation": "gmail.messages.send",
        "message_id": message_id,
        "effect_key": effect_key(subject, message_id),
        "completed_at_ms": completed_at_ms,
    }
    return {
        **receipt,
        "signature": base64.b64encode(signer.sign(canonical(receipt).encode())).decode("ascii"),
    }


def verify_receipt(receipt: Any, *, public_key: str) -> dict[str, Any]:
    fields = {
        "kind",
        "intent",
        "provider_operation",
        "message_id",
        "effect_key",
        "completed_at_ms",
        "signature",
    }
    if not isinstance(receipt, dict) or set(receipt) != fields:
        raise MailWitnessRefused("MAIL_WITNESS_RECEIPT_INVALID", 422)
    intent = validate_intent(receipt["intent"])
    if receipt["kind"] != RECEIPT_KIND or receipt["provider_operation"] != "gmail.messages.send":
        raise MailWitnessRefused("MAIL_WITNESS_RECEIPT_INVALID", 403)
    if type(receipt["completed_at_ms"]) is not int or receipt["completed_at_ms"] < 1:
        raise MailWitnessRefused("MAIL_WITNESS_RECEIPT_INVALID", 422)
    if not isinstance(receipt["message_id"], str) or not re.fullmatch(
        r"[A-Za-z0-9_-]{1,256}", receipt["message_id"]
    ):
        raise MailWitnessRefused("MAIL_WITNESS_PROVIDER_RESPONSE_INVALID", 422)
    expected_effect = f"gmail-effect:{intent['account_hash']}:{hashlib.sha256(receipt['message_id'].encode()).hexdigest()}"
    if receipt["effect_key"] != expected_effect:
        raise MailWitnessRefused("MAIL_WITNESS_RECEIPT_INVALID", 403)
    _verify_signature(receipt, public_key=public_key)
    return dict(receipt)


def sign_outcome(
    signer, intent: dict[str, Any], *, state: str, completed_at_ms: int
) -> dict[str, Any]:
    import base64

    validate_intent(intent)
    if state not in {"not_sent", "outcome_unknown"}:
        raise MailWitnessRefused("MAIL_WITNESS_OUTCOME_INVALID", 422)
    payload = {
        "kind": OUTCOME_KIND,
        "intent": intent,
        "state": state,
        "completed_at_ms": completed_at_ms,
    }
    return {
        **payload,
        "signature": base64.b64encode(signer.sign(canonical(payload).encode())).decode("ascii"),
    }


def verify_outcome(receipt: Any, *, public_key: str) -> dict[str, Any]:
    if (
        not isinstance(receipt, dict)
        or set(receipt) != {"kind", "intent", "state", "completed_at_ms", "signature"}
        or receipt["kind"] != OUTCOME_KIND
        or receipt["state"] not in {"not_sent", "outcome_unknown"}
        or type(receipt["completed_at_ms"]) is not int
        or receipt["completed_at_ms"] <= 0
    ):
        raise MailWitnessRefused("MAIL_WITNESS_OUTCOME_INVALID", 422)
    validate_intent(receipt["intent"])
    _verify_signature(receipt, public_key=public_key)
    return dict(receipt)


def _verify_signature(receipt: dict, *, public_key: str) -> None:
    import base64

    from cryptography.exceptions import InvalidSignature
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

    intent = receipt["intent"]
    try:
        raw_key = base64.b64decode(public_key, validate=True)
        key = serialization.load_der_public_key(raw_key)
        if (
            not isinstance(key, Ed25519PublicKey)
            or hashlib.sha256(raw_key).hexdigest() != intent["witness_key_id"]
        ):
            raise ValueError
        payload = {k: v for k, v in receipt.items() if k != "signature"}
        key.verify(
            base64.b64decode(receipt["signature"], validate=True), canonical(payload).encode()
        )
    except (InvalidSignature, TypeError, ValueError) as exc:
        raise MailWitnessRefused("MAIL_WITNESS_SIGNATURE_INVALID", 403) from exc
