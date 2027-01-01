from __future__ import annotations

import base64
import contextvars
import hashlib
import hmac
import json
import logging
import math
import os
import re
import secrets
import threading
import time
import uuid
from collections.abc import Callable, Sequence
from concurrent.futures import ThreadPoolExecutor, as_completed
from contextlib import contextmanager, nullcontext
from datetime import datetime, timedelta, timezone
from typing import Any, Iterator, NotRequired, TypedDict, cast
from urllib.parse import urlparse
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError

from api.utils.fcm_messages import build_push_message
from api.utils.firebase_admin import ensure_firebase_admin
from db.db_client import DatabaseExecutionError, get_db, get_db_connection
from hushh_mcp.consent.pii_sanitizer import mask_email
from hushh_mcp.consent.token import issue_token, validate_token
from hushh_mcp.constants import ConsentScope
from hushh_mcp.operons.location.policy import (
    LOCATION_CAPABILITY_SCOPES,
    LOCATION_PEER_UNAVAILABLE,
    LOCATION_PEER_UNAVAILABLE_MESSAGE,
    MAX_LOCATION_SHARE_HOURS,
    MAX_SCHEDULED_TRIP_SHARE_HOURS,
    TIMED_LOCATION_SHARE_DURATION_MODE,
    UNTIL_STOPPED_LOCATION_SHARE_DURATION_MODE,
    format_duration_label,
    normalize_duration_hours,
    normalize_duration_mode,
    normalize_source_platform,
)
from hushh_mcp.runtime_settings import (
    get_app_runtime_settings,
    get_core_security_settings,
)
from hushh_mcp.services import finance_advisor_directory as finance_directory
from hushh_mcp.services.account_deletion_lifecycle_service import (
    AccountDeletionLifecycleService,
    is_account_deletion_write_guard,
)
from hushh_mcp.services.connection_discovery_sql import PUBLIC_RECOMMENDATION_FILTER_SQL
from hushh_mcp.services.connection_mutuals import MUTUAL_DIRECTORY_FILTER_SQL
from hushh_mcp.services.contact_sync_contract import CONTACT_SYNC_CONSENT_CONTRACT_VERSION
from hushh_mcp.services.desktop_push import DesktopPush, send_push
from hushh_mcp.services.directory_candidate_statement import (
    SEARCH_DIRECTORY_CAP,
    SUGGESTED_DIRECTORY_CAP,
    TWO_CHAR_STRANGER_PREFIX_CAP,
    build_directory_candidate_statement,
    compact_search_alnum,
    directory_candidate_rotation_digest,
    directory_query_specificity_score,
    is_exact_directory_name_or_word,
    resolve_directory_rotation_seed,
)
from hushh_mcp.services.directory_identity_service import (
    DirectoryIdentityUnavailableError,
    active_directory_user_ids,
    directory_auth_profiles,
    exclude_retired_account_ids,
)
from hushh_mcp.services.feed_location_policy import (
    RECEIVED_GRANTS_FEED_SQL,
    with_cleared_feed_receipts,
)
from hushh_mcp.services.one_location_public_invite_url import (
    public_invite_bearer_token,
    public_invite_url,
)
from hushh_mcp.services.one_location_recommendation_signals import (
    recommendation_signal,
    safe_recommendation_text,
    signal_time_value,
)
from hushh_mcp.services.one_location_share_lifecycle import (
    _access_ask_summary,
    _duration_metadata_value,
    _is_until_stopped_share,
    _share_duration_change_direction,
)
from hushh_mcp.services.people_search_sql import (
    TYPED_DIRECTORY_IGNORED_CHARS,
    directory_contact_match_params,
    directory_search_rank,
    mask_directory_phone,
    people_query_match_params,
    typed_directory_name_query,
)
from hushh_mcp.services.pod_access_audit import OWNER_RECEIPT_ACTIONS
from hushh_mcp.services.push_tokens_service import (
    PUSH_SMS_DEVICES_FOR_USER_SQL,
    remove_stale_push_token,
)
from hushh_mcp.services.requester_identity import (
    OPAQUE_LABEL_MIN_LENGTH,
    UUID_LIKE_LABEL_PATTERN,
    label_from_identity_row,
)
from hushh_mcp.services.ria_status import RIA_VERIFIED_STATUS_SQL
from hushh_mcp.types import AgentID, UserID
from mcp_modules.log_redaction import redact_log_field, redact_log_value

# Upper bound on a roster-scoped recipient lookup (``list_verified_recipients``
# with ``user_ids``); the SMS roster is far smaller, this only caps the IN list.
SOS_ROSTER_LOOKUP_MAX = 50

logger = logging.getLogger(__name__)

# hushh_mcp.operons.* is still quarantined from mypy (follow_imports=skip),
# so UNTIL_STOPPED_LOCATION_SHARE_DURATION_MODE erases to Any on import, and
# any `x == UNTIL_STOPPED_LOCATION_SHARE_DURATION_MODE` comparison then
# infers as Any too -- silently defeating the bool return type of every
# function that returns one directly. A same-name `cast()` reassignment
# does NOT fix this: mypy joins a module global's type across every static
# binding of that name in the file, so the import's Any keeps winning at
# every OTHER function's usage site even after a local reassignment. A
# distinct name sidesteps that join entirely.
_UNTIL_STOPPED_DURATION_MODE: str = cast(str, UNTIL_STOPPED_LOCATION_SHARE_DURATION_MODE)

# Capability scope minted into the per-grant HCT consent token. Live-location
# viewing is the authority the recipient device exercises when reading
# ciphertext envelopes, so the grant's signed token carries this scope.
LOCATION_GRANT_CONSENT_SCOPE = "cap.location.live.view"

# One sentence for one rule. Every location authority path — grant creation,
# the atomic grant+envelope write, and SMS contact selection — admits the same
# two relationships: a direct connection, or shared membership of an active
# named Circle. Wording is shared so a rejected user is never told a different
# story depending on which endpoint refused them.
LOCATION_PEER_NOT_ELIGIBLE_MESSAGE = (
    "You can only share your live location with a connection or an active Circle member."
)
LOCATION_SMS_CONTACT_NOT_ELIGIBLE_MESSAGE = (
    "Only an active connection or Circle member can be added as an SMS contact."
)

_NOTIFICATION_EXECUTOR = ThreadPoolExecutor(
    max_workers=max(1, int(os.getenv("ONE_LOCATION_NOTIFICATION_WORKERS", "2"))),
    thread_name_prefix="one-location-notify",
)


class _MetadataNotification(TypedDict):
    user_id: str
    notification_type: str
    title: str
    body: str
    notification_tag: str
    request_url: str
    data: dict[str, str | None]
    show_alert: NotRequired[bool]


COORDINATE_METADATA_KEYS = {
    "lat",
    "latitude",
    "lng",
    "lon",
    "long",
    "longitude",
    "accuracy",
    "accuracy_m",
    "accuracym",
    "heading",
    "speed",
    "coordinates",
    "location",
    "address",
    "map",
    "map_url",
    "reverse_geocode",
}
LOCATION_TERMINAL_RETENTION_HOURS = 12
LOCATION_REQUEST_EXPIRY_HOURS = 24
# Keep a small outcome tombstone long enough for the reported three-day return
# visit to explain what happened and offer Ask again. Other terminal work still
# uses the 12-hour privacy cleanup window.
LOCATION_EXPIRED_REQUEST_RETENTION_HOURS = 7 * 24
ATOMIC_LOCATION_SHARE_NAMESPACE = uuid.UUID("ef983dac-5044-49b0-9d35-c523b3437a54")


def _bounded_int_env(name: str, default: int, minimum: int, maximum: int) -> int:
    try:
        value = int(os.getenv(name, str(default)))
    except (TypeError, ValueError):
        value = default
    return max(minimum, min(value, maximum))


PUBLIC_INVITE_DEFAULT_OWNER_LABEL = "A trusted person"
PUBLIC_INVITE_MAX_SUBMISSIONS_PER_TOKEN = _bounded_int_env(
    "ONE_LOCATION_PUBLIC_INVITE_MAX_SUBMISSIONS_PER_TOKEN", 25, 1, 100
)
PUBLIC_INVITE_MAX_SUBMISSIONS_PER_PHONE = _bounded_int_env(
    "ONE_LOCATION_PUBLIC_INVITE_MAX_SUBMISSIONS_PER_PHONE", 1, 1, 5
)
PUBLIC_INVITE_PHONE_THROTTLE_MINUTES = _bounded_int_env(
    "ONE_LOCATION_PUBLIC_INVITE_PHONE_THROTTLE_MINUTES", 15, 1, 1440
)
PUBLIC_INVITE_FINGERPRINT_THROTTLE_MINUTES = _bounded_int_env(
    "ONE_LOCATION_PUBLIC_INVITE_FINGERPRINT_THROTTLE_MINUTES", 10, 1, 1440
)
PUBLIC_INVITE_MAX_SUBMISSIONS_PER_FINGERPRINT_WINDOW = _bounded_int_env(
    "ONE_LOCATION_PUBLIC_INVITE_MAX_SUBMISSIONS_PER_FINGERPRINT_WINDOW", 3, 1, 20
)
ONE_LOCATION_ACTIVITY_RANGES = {
    "7d": 7,
    "30d": 30,
    "90d": 90,
}
ONE_LOCATION_ACTIVITY_EVENT_TYPES = {
    "location_share_created",
    "location_share_viewed",
    "location_share_revoked",
    "location_share_expired",
    "location_access_request",
    "location_access_approved",
    "location_access_denied",
    "location_access_request_withdrawn",
    "location_referral_invite",
    "location_public_invite_created",
    "location_public_invite_revoked",
    "location_public_invite_submitted",
    "location_circle_invite_created",
    "location_circle_invite_claimed",
    "location_circle_invite_revoked",
    "location_one_network_joined",
}
ONE_LOCATION_SHARE_ACTIVITY_TYPES = {
    "location_share_created",
    "location_share_viewed",
    "location_share_revoked",
    "location_share_expired",
}
ONE_LOCATION_REQUEST_ACTIVITY_TYPES = {
    "location_access_request",
    "location_access_approved",
    "location_access_denied",
    "location_access_request_withdrawn",
    "location_referral_invite",
}
ONE_LOCATION_PUBLIC_ACTIVITY_TYPES = {
    "location_public_invite_created",
    "location_public_invite_revoked",
    "location_public_invite_submitted",
    "location_circle_invite_created",
    "location_circle_invite_claimed",
    "location_circle_invite_revoked",
    "location_one_network_joined",
}


class OneLocationAgentError(RuntimeError):
    def __init__(self, code: str, message: str, *, status_code: int = 400) -> None:
        self.code = code
        self.message = message
        self.status_code = status_code
        super().__init__(message)


# Migration 489's exact PostgreSQL definition, also recognized by replay of 150.
# Presence of the name alone proves nothing: 150 and 489 use the same name.
_TRIP_CONSTRAINT = (
    "CHECK ((((duration_mode = 'timed'::text) AND (duration_hours IS NOT NULL) AND "
    "(duration_hours > (0)::numeric) AND ((duration_hours <= (24)::numeric) OR "
    "((source_circle_id IS NOT NULL) AND (duration_hours <= (720)::numeric))) AND "
    "(expires_at IS NOT NULL)) OR ((duration_mode = 'until_stopped'::text) AND "
    "(duration_hours IS NULL) AND (expires_at IS NULL))))"
)


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


def _iso(value: Any) -> str | None:
    if value is None:
        return None
    if isinstance(value, datetime):
        if value.tzinfo is None:
            value = value.replace(tzinfo=timezone.utc)
        return str(value.astimezone(timezone.utc).isoformat())
    text = str(value).strip()
    if re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?", text):
        return f"{text}+00:00"
    return text


def _parse_datetime(value: datetime | str | None, *, field_name: str) -> datetime:
    if value is None:
        return _utcnow()
    if isinstance(value, datetime):
        parsed = value
    else:
        raw = str(value).strip()
        if raw.endswith("Z"):
            raw = f"{raw[:-1]}+00:00"
        try:
            parsed = datetime.fromisoformat(raw)
        except ValueError as exc:
            raise OneLocationAgentError(
                "LOCATION_TIMESTAMP_INVALID",
                f"{field_name} must be an ISO-8601 timestamp.",
                status_code=422,
            ) from exc
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


def _request_effective_expires_at(row: dict[str, Any]) -> Any:
    """Persisted deadline, or a rolling-deploy projection for an old direct row."""

    expires_at = row.get("expires_at")
    if expires_at is not None or not bool(row.get("legacy_direct_request")):
        return expires_at
    try:
        requested_at = _parse_datetime(row.get("requested_at"), field_name="requestedAt")
    except OneLocationAgentError:
        return None
    return requested_at + timedelta(hours=LOCATION_REQUEST_EXPIRY_HOURS)


def _request_expiry_has_passed(row: dict[str, Any], *, now: datetime | None = None) -> bool:
    """Whether a direct request crossed its server-owned deadline.

    A NULL deadline is intentional for referral/public-link workflows. A read
    query can mark an unlinked NULL as an old-revision direct row, in which case
    its original send time projects the same one-day deadline until repaired.
    Invalid persisted values fail closed so a read projection cannot 500.
    """

    expires_at = _request_effective_expires_at(row)
    if expires_at is None:
        return False
    try:
        parsed = _parse_datetime(expires_at, field_name="expiresAt")
    except OneLocationAgentError:
        return False
    return parsed <= (now or _utcnow())


def _validated_envelope_fields(
    envelope: dict[str, Any],
    *,
    recipient_key_id: str,
    require_captured_at: bool = False,
) -> dict[str, Any]:
    """Validate a client-encrypted location envelope without decrypting it."""

    if _contains_plaintext_location_key(envelope.get("metadata")):
        raise OneLocationAgentError(
            "LOCATION_ENVELOPE_METADATA_INVALID",
            "Envelope metadata must not contain coordinates or map details.",
            status_code=422,
        )
    required_fields = [
        "ciphertext",
        "iv",
        "senderEphemeralPublicKeyJwk",
        *(["capturedAt"] if require_captured_at else []),
    ]
    for field in required_fields:
        if not envelope.get(field):
            raise OneLocationAgentError(
                "LOCATION_ENVELOPE_INVALID",
                f"Encrypted envelope is missing {field}.",
                status_code=422,
            )
    if str(envelope.get("recipientKeyId") or recipient_key_id) != recipient_key_id:
        raise OneLocationAgentError(
            "LOCATION_ENVELOPE_KEY_MISMATCH",
            "Envelope key does not match the approved recipient.",
            status_code=422,
        )
    publication_context = str(envelope.get("publicationContext") or "private_foreground").strip()
    if publication_context not in {
        "private_background",
        "private_foreground",
        "foreground_map_visible",
    }:
        raise OneLocationAgentError(
            "LOCATION_ENVELOPE_PUBLICATION_CONTEXT_INVALID",
            "Location publication context is invalid.",
            status_code=422,
        )
    return {
        "algorithm": str(envelope.get("algorithm") or "ECDH-P256-AES256-GCM"),
        "ciphertext": str(envelope.get("ciphertext") or ""),
        "iv": str(envelope.get("iv") or ""),
        "sender_key": json.dumps(
            envelope.get("senderEphemeralPublicKeyJwk"),
            sort_keys=True,
            separators=(",", ":"),
        ),
        "captured_at": _parse_datetime(
            envelope.get("capturedAt"),
            field_name="capturedAt",
        ),
        "source_platform": normalize_source_platform(envelope.get("sourcePlatform")),
        "publication_context": publication_context,
        "metadata_json": _json_param(envelope.get("metadata") or {}),
    }


def _private_share_operation_fingerprint(
    *,
    recipient_user_id: str,
    recipient_key_id: str,
    duration_hours: float | None,
    duration_mode: str,
    reason: str | None,
    share_kind: str,
    confirmed_at: datetime,
    envelope_fields: dict[str, Any],
) -> str:
    """Bind an idempotency key to the exact consented request and ciphertext."""

    canonical = json.dumps(
        {
            "recipient_user_id": recipient_user_id,
            "recipient_key_id": recipient_key_id,
            "duration_hours": duration_hours,
            "duration_mode": duration_mode,
            "reason": reason or "",
            "share_kind": share_kind,
            "confirmed_at": confirmed_at.isoformat(),
            "algorithm": envelope_fields["algorithm"],
            "ciphertext": envelope_fields["ciphertext"],
            "iv": envelope_fields["iv"],
            "sender_key": envelope_fields["sender_key"],
            "captured_at": envelope_fields["captured_at"].isoformat(),
            "source_platform": envelope_fields["source_platform"],
            "publication_context": envelope_fields["publication_context"],
            "metadata_json": envelope_fields["metadata_json"],
        },
        sort_keys=True,
        separators=(",", ":"),
    )
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def _private_share_freshness_error(
    *,
    captured_at: datetime,
    confirmed_at: datetime,
    now: datetime | None = None,
) -> OneLocationAgentError | None:
    current_time = now or _utcnow()
    if confirmed_at > current_time + timedelta(seconds=30):
        return OneLocationAgentError(
            "LOCATION_CONFIRMATION_TIMESTAMP_INVALID",
            "Location confirmation time is in the future.",
            status_code=422,
        )
    if captured_at > confirmed_at + timedelta(seconds=30):
        return OneLocationAgentError(
            "LOCATION_CONFIRMATION_TIMESTAMP_INVALID",
            "The encrypted location was captured after it was confirmed.",
            status_code=422,
        )
    if confirmed_at - captured_at > timedelta(seconds=60):
        return OneLocationAgentError(
            "LOCATION_REVIEWED_POINT_STALE",
            "Refresh and review your location before sharing it.",
            status_code=409,
        )
    if current_time - confirmed_at > timedelta(minutes=10):
        return OneLocationAgentError(
            "LOCATION_CONFIRMATION_EXPIRED",
            "This location confirmation expired. Refresh and review it again.",
            status_code=409,
        )
    return None


def _atomic_private_share_ids(
    *,
    owner_user_id: str,
    recipient_user_id: str,
    client_operation_id: str,
) -> tuple[str, str]:
    operation_key = f"{owner_user_id}\x1f{recipient_user_id}\x1f{client_operation_id}"
    return (
        str(
            uuid.uuid5(
                ATOMIC_LOCATION_SHARE_NAMESPACE,
                f"{operation_key}\x1fgrant",
            )
        ),
        str(
            uuid.uuid5(
                ATOMIC_LOCATION_SHARE_NAMESPACE,
                f"{operation_key}\x1fenvelope",
            )
        ),
    )


def _redact_location_metadata(value: Any) -> Any:
    if isinstance(value, dict):
        redacted: dict[str, Any] = {}
        for key, item in value.items():
            normalized_key = str(key).strip().lower()
            if normalized_key in COORDINATE_METADATA_KEYS:
                continue
            redacted[str(key)] = _redact_location_metadata(item)
        return redacted
    if isinstance(value, list):
        return [_redact_location_metadata(item) for item in value]
    return value


def _json_param(value: dict[str, Any] | list[Any] | None) -> str:
    return json.dumps(_redact_location_metadata(value or {}), separators=(",", ":"))


def _json_param_with_public_location(value: dict[str, Any] | None) -> str:
    return json.dumps(value or {}, separators=(",", ":"))


def _contains_plaintext_location_key(value: Any) -> bool:
    if isinstance(value, dict):
        for key, item in value.items():
            if str(key).strip().lower() in COORDINATE_METADATA_KEYS:
                return True
            if _contains_plaintext_location_key(item):
                return True
    if isinstance(value, list):
        return any(_contains_plaintext_location_key(item) for item in value)
    return False


def _submit_notification_send(
    *,
    messaging: Any,
    message: Any,
    token: str,
    notification_type: str,
    user_id: str,
) -> bool:
    def _deliver() -> None:
        try:
            send_push(messaging, message)
        except (messaging.UnregisteredError, messaging.SenderIdMismatchError):
            try:
                remove_stale_push_token(get_db(), user_id, token)
            except Exception as exc:
                logger.warning(
                    "one.location.notification_token_cleanup_failed type=%s user=%s error=%s",
                    notification_type,
                    redact_log_field("user_id", user_id),
                    exc,
                )
        except Exception as exc:
            logger.warning(
                "one.location.notification_send_failed type=%s user=%s error=%s",
                notification_type,
                redact_log_field("user_id", user_id),
                exc,
            )

    try:
        _NOTIFICATION_EXECUTOR.submit(_deliver)
        return True
    except Exception as exc:
        logger.warning(
            "one.location.notification_submit_failed type=%s user=%s error=%s",
            notification_type,
            redact_log_field("user_id", user_id),
            exc,
        )
        return False


def _submit_notification_batch(
    *,
    messaging: Any,
    items: list[tuple[str, Any]],
    notification_type: str,
    user_id: str,
) -> bool:
    """Deliver one or more FCM messages on the background executor, batching via send_each when supported."""
    if not items:
        return False
    if (
        len(items) == 1
        or not callable(getattr(messaging, "send_each", None))
        or any(isinstance(message, DesktopPush) for _, message in items)
    ):
        submitted = False
        for token, message in items:
            queued = _submit_notification_send(
                messaging=messaging,
                message=message,
                token=token,
                notification_type=notification_type,
                user_id=user_id,
            )
            submitted = submitted or queued
        return submitted

    def _deliver_batch() -> None:
        stale_errors = tuple(
            err
            for err in (
                getattr(messaging, "UnregisteredError", None),
                getattr(messaging, "SenderIdMismatchError", None),
            )
            if isinstance(err, type) and issubclass(err, BaseException)
        )
        # FCM send_each accepts up to 500 messages per call.
        for start in range(0, len(items), 500):
            chunk = items[start : start + 500]
            try:
                batch_response = messaging.send_each([msg for _, msg in chunk])
                responses = getattr(batch_response, "responses", None) or []
                for (token, _), resp in zip(chunk, responses, strict=False):
                    if getattr(resp, "success", True):
                        continue
                    exc = getattr(resp, "exception", None)
                    if stale_errors and isinstance(exc, stale_errors):
                        try:
                            remove_stale_push_token(get_db(), user_id, token)
                        except Exception as cleanup_exc:
                            logger.warning(
                                "one.location.notification_token_cleanup_failed type=%s user=%s error=%s",
                                notification_type,
                                redact_log_field("user_id", user_id),
                                cleanup_exc,
                            )
                    elif exc is not None:
                        logger.warning(
                            "one.location.notification_send_failed type=%s user=%s error=%s",
                            notification_type,
                            redact_log_field("user_id", user_id),
                            exc,
                        )
            except Exception as exc:
                logger.warning(
                    "one.location.notification_batch_failed type=%s user=%s count=%d error=%s",
                    notification_type,
                    redact_log_field("user_id", user_id),
                    len(chunk),
                    exc,
                )

    try:
        _NOTIFICATION_EXECUTOR.submit(_deliver_batch)
        return True
    except Exception as exc:
        logger.warning(
            "one.location.notification_submit_failed type=%s user=%s error=%s",
            notification_type,
            redact_log_field("user_id", user_id),
            exc,
        )
        return False


def _mask_phone(value: Any) -> str | None:
    digits = "".join(ch for ch in str(value or "") if ch.isdigit())
    if not digits:
        return None
    if len(digits) <= 4:
        return f"***{digits}"
    return f"{'*' * max(3, len(digits) - 4)}{digits[-4:]}"


def _normalize_phone_digits(value: Any) -> str:
    return "".join(ch for ch in str(value or "") if ch.isdigit())


def _hash_public_value(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


# The public-link token is DERIVED from the invite row's UUID rather than
# generated at random, so the owner can read their own live link back.
#
# It used to be `secrets.token_urlsafe(32)`, hashed on the way in and returned
# exactly once in the create response. Nothing could recover it afterwards --
# not the owner, not a second device, not the same tab after a reload -- so an
# invite the server reported as active had a link the product could no longer
# show. Copy and Share silently did nothing, and the only way back was to
# revoke.
#
# The row UUID is not secret; the app signing key supplies the entropy, exactly
# as `one_location_circle_service._code_for_invite_id` does for Circle codes. A
# database-only compromise still yields nothing but the UUID and a keyed
# digest. Rows minted before this carry no version marker, so their token stays
# unrecoverable and the payload simply omits the URL -- unchanged behaviour for
# them, rather than a wrong link.
# A public link is readable by anyone who holds it, so its ceiling is two hours
# and the screen says so.
#
# The screen was the ONLY thing saying so. `normalize_duration_hours` allows up
# to 24, the Pydantic field allows up to 24, and the DB CHECK allows up to 24 --
# all three are the private-share ceiling, which is a different promise made to
# a named person who can be un-shared. A request carrying `durationHours: 24`
# was accepted and minted a public link that watched the owner for a day.
#
# Rejected rather than clamped: silently shortening what was asked for is how
# the client-side clamp hid this in the first place, and no shipped client can
# reach this branch -- every public-link caller already clamps to three hours
# before it posts.
PUBLIC_INVITE_MAX_DURATION_HOURS = 3.0

_PUBLIC_INVITE_TOKEN_DOMAIN = b"one-location-public-invite-token:v1:"
_PUBLIC_INVITE_CODE_VERSION = "derived-v1"


def _public_invite_signing_key() -> bytes:
    return get_core_security_settings().app_signing_key.encode("utf-8")


def _public_invite_token_for_id(invite_id: str) -> str:
    """The share token belonging to one invite row, re-derivable on every read."""

    normalized_invite_id = str(uuid.UUID(str(invite_id)))
    digest = hmac.new(
        _public_invite_signing_key(),
        _PUBLIC_INVITE_TOKEN_DOMAIN + normalized_invite_id.encode("ascii"),
        hashlib.sha256,
    ).digest()
    return base64.urlsafe_b64encode(digest).decode("ascii").rstrip("=")


def _public_invite_token_if_derivable(row: dict[str, Any] | None) -> str | None:
    """The share token for an invite row, or None if it cannot be recovered.

    Re-derives the token from the row's UUID and checks it against the
    digest that was stored when the row was written. Two rows fail that
    check, and both must fail closed:

      - anything minted before tokens were derived from the id, which
        carries no `codeVersion` and whose random token is gone for good
      - a row whose stored digest no longer matches, which means the
        signing key rotated or the row was tampered with

    Returning a token that does not resolve would be worse than returning
    none: the owner would copy a link that 404s and have no reason to think
    it was ever broken.
    """

    if not row:
        return None
    metadata = _loads_json(row.get("metadata")) or {}
    if not isinstance(metadata, dict):
        return None
    if metadata.get("codeVersion") != _PUBLIC_INVITE_CODE_VERSION:
        return None
    invite_id = str(row.get("id") or "")
    if not invite_id:
        return None
    try:
        token = _public_invite_token_for_id(invite_id)
    except (ValueError, AttributeError):
        return None
    stored_hash = str(row.get("public_code_hash") or "")
    if not stored_hash:
        return None
    if not hmac.compare_digest(stored_hash, _hash_public_value(token)):
        logger.warning(
            "one_location.public_invite_token_integrity_failed invite=%s",
            redact_log_field("invite_id", invite_id),
        )
        return None
    return token


def _public_invite_url(token: str, owner_label: str = "") -> str:
    """The app-relative page a public live-location link points at.

    `/view/`, not `/request/`. The path was named after the submission form the
    page used to be -- a stranger asking the owner for access -- but the page a
    shared link opens today SHOWS a live location. "Request" told the recipient
    the opposite of what the link does, and it is the one part of the URL a
    person actually reads before deciding whether to tap.

    Links already in the wild keep working: the web proxy redirects
    `/one/location/request/<token>` here, and the old route stays mounted as a
    client-side forwarder for the native static export, which has no proxy.
    """

    return public_invite_url(token, owner_label)


def _circle_invite_url(token: str) -> str:
    return f"/one/location/invite/{token}"


#: Characters that separate one word of a name from the next, folded to spaces
#: before a directory search compares anything. Names are not stored tidily --
#: "Abdul-Rashid", "Abdul R.", "O'Brien" -- and a reader treats all of these as
#: two words, so the search has to as well.
#:
#: Both sides of the comparison MUST use this one list: the stored name is
#: folded by ``_DIRECTORY_SEPARATOR_SQL`` inside the statement, the typed query
#: by ``_DIRECTORY_SEPARATOR_FOLD`` in Python. When only one side was folded,
#: every name carrying punctuation became unsearchable.
_DIRECTORY_SEPARATORS = "-'._/,"
_DIRECTORY_SEPARATOR_FOLD = str.maketrans(_DIRECTORY_SEPARATORS, " " * len(_DIRECTORY_SEPARATORS))
#: The SQL half of the same fold, written out so a test can assert the
#: statement below still contains exactly this and nothing has drifted.
_DIRECTORY_SEPARATOR_SQL = (
    "REGEXP_REPLACE(TRANSLATE(LOWER(BTRIM(COALESCE(a.display_name, ''))), '{}', '{}'), "
    "'[[:space:]]+', ' ', 'g')".format(
        _DIRECTORY_SEPARATORS.replace("'", "''"),
        " " * len(_DIRECTORY_SEPARATORS),
    )
)


def _identity_display_label(row: dict[str, Any] | None, fallback: str = "A trusted person") -> str:
    if not row:
        return fallback
    display_name = str(row.get("display_name") or "").strip()
    masked_phone = _mask_phone(row.get("phone_number"))
    return " - ".join(item for item in (display_name, masked_phone) if item) or fallback


def _identity_notification_label(
    row: dict[str, Any] | None,
    fallback: str = "A trusted person",
) -> str:
    """Return a lock-screen-safe identity label without phone-derived data.

    Delegates the ladder to `resolve_requester_label` -- the resolver #5442
    added when connection-request pushes were reading "Someone wants to connect
    with you". It tries the display name, rejects values that are identifiers
    rather than names (a UUID, the raw user id, an opaque token), and falls back
    to the handle from the account's email.

    `fallback` survives as the last resort, for an account that genuinely
    resolves to nothing. That is the one case where a generic phrase is the
    truthful answer rather than a missing one.
    """

    # Run against the row already in hand rather than through
    # `resolve_requester_label`, which would re-query the same row for its
    # email rung. Same ladder, one read instead of two.
    from hushh_mcp.services.requester_identity import label_from_identity_row

    # requester_identity is itself still quarantined from mypy
    # (hushh_mcp.services.* follow_imports=skip), so its otherwise-correct
    # `-> str` return erases to Any here even though the value is real.
    return cast(str, label_from_identity_row(row, fallback=fallback))


def _notification_safe_data(data: dict[str, Any]) -> dict[str, Any]:
    """Exclude contact fields from notification transport metadata."""
    return {key: value for key, value in data.items() if "phone" not in str(key).strip().lower()}


def _fingerprint_public_key(public_key_jwk: dict[str, Any]) -> str:
    encoded = json.dumps(public_key_jwk, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


# Grant "reason" marker that identifies an SOS panic share. Kept as a constant so
# classification and message-filtering agree on the same string.
_SOS_SHARE_REASON = "sos_panic"

# Grant "reason" marker for a Drive-To share. The destination and ETA never live
# here (they are inside the encrypted envelope); this marker only tags the kind.
_DRIVE_TO_SHARE_REASON = "drive_to"

# Grant "reason" marker for a Check-In. User-authored Check-In text belongs
# inside the recipient-encrypted payload, never in grant/audit metadata.
_CHECK_IN_SHARE_REASON = "check_in"

# Internal grant "reason" markers used for plain shares, approved access requests,
# and the SOS panic flow. These are plumbing, never a human message, so they must
# NOT be surfaced verbatim to the recipient. Anything else (e.g. a Check-In note)
# is a real message. SOS still gets its own dedicated copy via the share kind.
_INTERNAL_SHARE_REASONS = {
    "owner_approved",
    "request_approved",
    _SOS_SHARE_REASON,
    _DRIVE_TO_SHARE_REASON,
    _CHECK_IN_SHARE_REASON,
}


# Which replacement lane a grant belongs to. Replacement of a live share is
# scoped to a LANE, and there are exactly TWO of them: the emergency lane
# (``share_kind == 'sos'``) and everything else. This is deliberately NOT one
# lane per share kind. `_classify_share_kind` below can return four kinds, the
# `/api/one/location/grants` route accepts `share_kind` as free text up to 40
# characters with no enum, and the web client already sends values this module
# never produces (e.g. `pick_me_up`). Per-exact-kind scoping would therefore let
# a single owner/recipient pair accumulate an unbounded number of live grants
# that no surface exposes a Stop for. Two lanes caps a pair at exactly two live
# grants: one normal share and one SOS.
#
# The invariant this enforces: an SOS grant must never supersede a normal share,
# and a normal share must never supersede an SOS grant. Within a lane, the newest
# grant still replaces the older one exactly as it always has -- `drive_to`,
# `check_in`, `pick_me_up` and plain `share` all sit in the non-emergency lane
# together and keep replacing each other.
#
# Bound as ``:is_sos_lane`` (a boolean) by every caller. The second arm reads the
# legacy `reason` marker for rows written before `share_kind` was persisted in
# metadata; it is belt-and-braces only and must never be relied on alone, because
# a user-typed SOS message REPLACES the `sos_panic` reason on the way in.
#
# Defined once, on purpose. Three hand-copied divergent versions of the
# replacement UPDATE are exactly what let an SMS alert silently revoke a normal
# share (#5506); a fourth write path must not be addable without this predicate.
_SHARE_LANE_MATCH_SQL = """
                AND (
                  COALESCE({alias}metadata->>'share_kind', '') = 'sos'
                  OR (
                    {alias}metadata->>'share_kind' IS NULL
                    AND {alias}metadata->>'reason' = 'sos_panic'
                  )
                ) = CAST(:is_sos_lane AS BOOLEAN)"""


def _share_lane_match_sql(alias: str = "", *, pin: bool = False) -> str:
    """Keep live, one-time, and emergency replacement lanes independent.

    A one-time grant is a pin or any grant sent with share_mode 'static_pin'
    (for example an arrival check-in). Sending one never ends or shortens a
    live share with the same person, and a new live share leaves it alone.
    """
    qualifier = f"{alias}." if alias else ""
    one_time = (
        f"(COALESCE({qualifier}metadata->>'share_kind', '') = 'pin'"
        f" OR COALESCE({qualifier}metadata->>'share_mode', '') = 'static_pin')"
    )
    return _SHARE_LANE_MATCH_SQL.format(alias=qualifier) + (
        f" AND {one_time}" if pin else f" AND NOT {one_time}"
    )


def _is_one_time_grant(share_kind: str | None, share_mode: str | None) -> bool:
    """Match the one-time lane of ``_share_lane_match_sql``."""
    return share_kind == "pin" or str(share_mode or "").strip().lower() == "static_pin"


def _scheduled_lane_match_sql(*, future_scheduled: bool, alias: str = "") -> str:
    """Keep immediate live shares and future-scheduled shares in separate replacement lanes.

    Scheduling tomorrow's trip must not prematurely revoke today's active live share,
    and starting an immediate share today must not wipe out tomorrow's scheduled trip.
    """
    qualifier = f"{alias}." if alias else ""
    if future_scheduled:
        return (
            f" AND ({qualifier}metadata->>'starts_at') IS NOT NULL"
            f" AND ({qualifier}metadata->>'starts_at')::timestamptz > NOW()"
        )
    return (
        f" AND ({qualifier}metadata->>'starts_at' IS NULL"
        f" OR ({qualifier}metadata->>'starts_at')::timestamptz <= NOW())"
    )


def _replaced_revoked_event_metadata(
    *, is_sos_lane: bool, new_grant_id: str = "", counterpart_label: str = ""
) -> dict[str, str]:
    """Feed metadata for a grant superseded by a same-lane replacement.

    The SQL-only replace path fills the new grant id and label in-statement.
    """
    return {
        "reason": "replaced",
        "replaced_by_grant_id": new_grant_id,
        "counterpart_label": counterpart_label,
        "share_kind": "sos" if is_sos_lane else "standard",
    }


def _is_sos_lane(share_kind: str | None) -> bool:
    """True when a grant belongs to the emergency replacement lane.

    Only SOS receives the emergency sharing exemptions.
    """
    return str(share_kind or "").strip() == "sos"


def _assert_sharing_not_off(
    execute_one: Any,
    *,
    owner_user_id: str,
    share_kind: str | None,
) -> dict[str, Any] | None:
    """Enforce the owner-level ``sharing_state='off'`` posture (migration 221).

    Called at the entry of every write path that would start or continue a
    share. The SOS lane is exempt: an emergency must never be blocked by a
    privacy toggle. ``execute_one`` is the caller's executor so the check runs
    inside the caller's transaction when one is bound.
    """
    if _is_sos_lane(share_kind):
        return None
    row = execute_one(
        "SELECT *, clock_timestamp() AS checked_at FROM one_location_account_settings WHERE user_id = :user_id",
        {"user_id": owner_user_id},
    )
    if row and str(row.get("sharing_state") or "") == "off":
        raise OneLocationAgentError(
            "LOCATION_SHARING_OFF",
            "Location sharing is turned off. Turn it on to share.",
            status_code=409,
        )
    return dict(row) if isinstance(row, dict) else None


def _assert_updates_not_paused(
    settings_row: dict[str, Any] | None,
    *,
    share_kind: str | None,
) -> None:
    """Block non-emergency coordinate publishes while timed pause is active."""
    if _is_sos_lane(share_kind) or not settings_row:
        return
    paused_until_raw = settings_row.get("paused_until")
    if not paused_until_raw:
        return
    try:
        paused_until = _parse_datetime(paused_until_raw, field_name="pausedUntil")
    except OneLocationAgentError:
        return
    now_ref = settings_row.get("checked_at")
    now_dt = _parse_datetime(now_ref, field_name="checkedAt") if now_ref is not None else _utcnow()
    if paused_until > now_dt:
        raise OneLocationAgentError(
            "LOCATION_UPDATES_PAUSED",
            "Location updates are paused on this account.",
            status_code=409,
        )


def _normalize_etag_token(raw: str | None) -> str:
    value = str(raw or "").strip()
    if value.startswith("W/") or value.startswith("w/"):
        value = value[2:].strip()
    return value.strip('"').strip("'").strip()


def _if_none_match_contains(header_value: str | None, envelope_id: str) -> bool:
    if not header_value or not envelope_id:
        return False
    target = envelope_id.strip().lower()
    for part in str(header_value).split(","):
        etag_candidate = _normalize_etag_token(part).lower()
        if etag_candidate == "*" or (etag_candidate and etag_candidate == target):
            return True
    return False


def _classify_share_kind(reason: str | None) -> str:
    """Classify a grant's share kind from its stored ``reason`` marker.

    Returns one of ``"sos"``, ``"check_in"``, or ``"share"`` so every surface
    (recipient notification, bell, and Consent Manager) can tell an emergency SOS
    from a friendly Check-In from a plain location share. Any caller-supplied note
    that is not an internal marker is treated as a Check-In.
    """
    text = " ".join(str(reason or "").split()).lower()
    if text == _SOS_SHARE_REASON:
        return "sos"
    if text == _DRIVE_TO_SHARE_REASON:
        return "drive_to"
    if text == _CHECK_IN_SHARE_REASON:
        return "check_in"
    if not text or text in {"owner_approved", "request_approved"}:
        return "share"
    return "check_in"


def is_sos_share(*, share_kind: str | None, reason: str | None) -> bool:
    """Classify current and legacy emergency requests through the grant owner."""
    return _is_sos_lane(share_kind or _classify_share_kind(reason))


def _resolve_share_duration(
    *,
    duration_hours: float | None,
    duration_mode: str | None,
    share_kind: str,
    now: datetime,
    max_hours: float | None = None,
) -> tuple[float | None, datetime | None, str]:
    try:
        mode = normalize_duration_mode(duration_mode)
    except ValueError as exc:
        raise OneLocationAgentError(
            "LOCATION_DURATION_MODE_INVALID",
            str(exc),
            status_code=422,
        ) from exc
    if _is_until_stopped_share(mode):
        if share_kind in {"sos", "check_in", "pin"}:
            raise OneLocationAgentError(
                "LOCATION_DURATION_MODE_NOT_ALLOWED",
                "Until I stop is only available for trusted live shares.",
                status_code=422,
            )
        return None, None, mode
    if max_hours is not None and max_hours > 24.0:
        try:
            raw_hours = float(duration_hours)  # type: ignore[arg-type]
        except (TypeError, ValueError) as exc:
            raise OneLocationAgentError(
                "LOCATION_DURATION_INVALID",
                "Duration must be a number of hours.",
                status_code=422,
            ) from exc
        if raw_hours < 0.25 or raw_hours > max_hours:
            raise OneLocationAgentError(
                "LOCATION_DURATION_INVALID",
                f"Scheduled trip sharing duration must be between 15 minutes and {int(max_hours // 24)} days.",
                status_code=422,
            )
        duration = round(raw_hours, 2)
    else:
        try:
            duration = normalize_duration_hours(duration_hours)
        except ValueError as exc:
            raise OneLocationAgentError(
                "LOCATION_DURATION_INVALID",
                str(exc),
                status_code=422,
            ) from exc
    return duration, now + timedelta(hours=duration), TIMED_LOCATION_SHARE_DURATION_MODE


# What an approval falls back to when neither the owner nor the requester named
# a duration. Kept here rather than inline in the route default so approve_request
# can tell "the owner deliberately chose an hour" apart from "nobody said".
DEFAULT_APPROVAL_DURATION_HOURS = 1.0


def _normalized_requested_duration(
    *,
    duration_hours: Any,
    duration_mode: Any,
) -> tuple[float | None, str | None]:
    """Validate a requester's asked-for duration into (hours, mode).

    Returns ``(None, None)`` when the requester expressed no preference, which
    is the pre-existing behaviour every older client still has: the owner picks
    the number, exactly as before. An until-stopped ask carries no hours. A
    timed ask is bounded by the same policy that bounds a grant, so a request
    can never carry an amount an approval could not honour.
    """
    if duration_mode is None and duration_hours is None:
        return None, None
    try:
        mode = normalize_duration_mode(duration_mode)
    except ValueError as exc:
        raise OneLocationAgentError(
            "LOCATION_DURATION_MODE_INVALID", str(exc), status_code=422
        ) from exc
    if _is_until_stopped_share(mode):
        return None, mode
    if duration_hours is None:
        return None, None
    try:
        return normalize_duration_hours(duration_hours), mode
    except ValueError as exc:
        raise OneLocationAgentError("LOCATION_DURATION_INVALID", str(exc), status_code=422) from exc


def _remaining_label(expires_at: Any, *, now: datetime | None = None) -> str:
    """ "45 minutes"/"2 hours" of a live share still to run, or "" if none."""
    if expires_at is None:
        return ""
    try:
        parsed = _parse_datetime(expires_at, field_name="expires_at")
    except OneLocationAgentError:
        return ""
    remaining = (parsed - (now or _utcnow())).total_seconds()
    if remaining <= 0:
        return ""
    # format_duration_label lives in the still-quarantined operons.location
    # module, so its real `-> str` return erases to Any without this cast.
    return cast(str, format_duration_label(remaining / 3600.0))


def _grant_expires_at_is_past(row: dict[str, Any]) -> bool:
    expires_at_raw = row.get("expires_at")
    if expires_at_raw is None:
        return str(row.get("duration_mode") or "") != _UNTIL_STOPPED_DURATION_MODE
    expires_at = _parse_datetime(expires_at_raw, field_name="expires_at")
    return expires_at <= _utcnow()


def _grant_starts_at_is_future(row: dict[str, Any], now: datetime | None = None) -> bool:
    starts_at_raw = row.get("starts_at")
    if starts_at_raw is None:
        metadata = _loads_json(row.get("metadata"))
        if isinstance(metadata, dict):
            starts_at_raw = metadata.get("starts_at")
    if starts_at_raw is None or starts_at_raw == "":
        return False
    try:
        starts_at = _parse_datetime(starts_at_raw, field_name="starts_at")
    except OneLocationAgentError:
        return False
    return starts_at > (now or _utcnow())


def _payload_expires_at_is_past(grant: dict[str, Any]) -> bool:
    expires_at_raw = grant.get("expiresAt")
    if not expires_at_raw:
        return str(grant.get("durationMode") or "") != _UNTIL_STOPPED_DURATION_MODE
    expires_at = _parse_datetime(expires_at_raw, field_name="expiresAt")
    return expires_at <= _utcnow()


def _visible_share_message(reason: str | None) -> str | None:
    """Return a human-facing share message, or None for internal markers.

    A Check-In (or any future quick action) can pass a short note as the grant
    reason so the recipient's notification reads "<Owner>: <message>" instead of
    the generic "<Owner> shared location access with you." Internal defaults
    (including the ``sos_panic`` marker) are filtered out — SOS gets dedicated
    copy driven by the share kind instead of a raw message.
    """
    text = " ".join(str(reason or "").split())
    if not text or text.lower() in _INTERNAL_SHARE_REASONS:
        return None
    return text[:160]


def _loads_json(value: Any) -> Any:
    if value is None:
        return None
    if isinstance(value, (dict, list)):
        return value
    if isinstance(value, str):
        try:
            return json.loads(value)
        except json.JSONDecodeError:
            return value
    return value


def _user_id(token_data: dict[str, Any]) -> str:
    return str(token_data.get("user_id") or "").strip()


_CANONICAL_PRODUCTION_ORIGIN = "https://one.hussh.si"
_PRODUCTION_ORIGIN_ALIASES = frozenset(
    {
        "https://one.hussh.si",
        "https://one.hushh.si",
        "https://one.hussh.ai",
        "https://one.hushh.ai",
    }
)
_TRUSTED_ONE_ORIGINS = frozenset(
    {
        *_PRODUCTION_ORIGIN_ALIASES,
        "https://stage.one.hussh.si",
        "https://stage.one.hushh.si",
        "https://stage.one.hussh.ai",
        "https://stage.one.hushh.ai",
        "https://uat.one.hussh.si",
        "https://uat.one.hushh.si",
        "https://uat.one.hussh.ai",
        "https://uat.one.hushh.ai",
        "https://dev.one.hussh.si",
        "https://dev.one.hushh.si",
        "https://dev.one.hussh.ai",
        "https://dev.one.hushh.ai",
    }
)


def _trusted_one_origin(raw: str) -> str:
    """Return a trusted, lane-specific HTTPS One origin from a value or CSV allowlist.

    Rejects untrusted hosts, non-HTTPS schemes, userinfo, and non-default ports.
    Accepts explicit default HTTPS `:443` (matching WHATWG URL normalization in
    the web route), catches malformed URL/port syntax safely, canonicalizes
    Production aliases onto https://one.hussh.si, and preserves Dev/UAT/Stage.
    """
    first = str(raw or "").split(",", 1)[0].strip().rstrip("/")
    if not first:
        return ""
    candidate = first if "://" in first else f"https://{first}"
    try:
        parsed = urlparse(candidate)
        port = parsed.port
    except ValueError:
        return ""
    if (
        parsed.scheme != "https"
        or not parsed.hostname
        or port not in (None, 443)
        or parsed.username is not None
        or parsed.password is not None
    ):
        return ""
    origin = f"https://{parsed.hostname.lower()}"
    if origin not in _TRUSTED_ONE_ORIGINS:
        return ""
    if origin in _PRODUCTION_ORIGIN_ALIASES:
        return _CANONICAL_PRODUCTION_ORIGIN
    return origin


def _one_location_url(**query: str | None) -> str:
    # Read APP_FRONTEND_ORIGIN through canonical runtime settings first: deployed
    # Cloud Run backends inject APP_FRONTEND_ORIGIN rather than NEXT_PUBLIC_APP_URL.
    # Always resolve onto a trusted lane-specific HTTPS One origin (falling back to
    # canonical production https://one.hussh.si when unconfigured) so email and
    # notification links never emit relative paths or untrusted hosts.
    base = (
        _trusted_one_origin(get_app_runtime_settings().app_frontend_origin)
        or _trusted_one_origin(
            os.getenv("NEXT_PUBLIC_APP_URL")
            or os.getenv("APP_PUBLIC_URL")
            or os.getenv("FRONTEND_BASE_URL")
            or ""
        )
        or _CANONICAL_PRODUCTION_ORIGIN
    )
    params = [f"{key}={value}" for key, value in query.items() if str(value or "").strip()]
    suffix = f"?{'&'.join(params)}" if params else ""
    path = f"/one/location{suffix}"
    return f"{base}{path}"


def _activity_since(range_key: str) -> datetime | None:
    days = ONE_LOCATION_ACTIVITY_RANGES.get(range_key)
    if not days:
        return None
    start = _utcnow().replace(hour=0, minute=0, second=0, microsecond=0)
    return start - timedelta(days=days - 1)


def _activity_kind(event_type: str) -> str:
    if event_type in ONE_LOCATION_SHARE_ACTIVITY_TYPES:
        return "share"
    if event_type in ONE_LOCATION_REQUEST_ACTIVITY_TYPES:
        return "request"
    return "public"


def _activity_bucket_key(value: datetime, range_key: str) -> str:
    if range_key in {"90d", "all"}:
        return value.strftime("%Y-%m")
    return value.strftime("%Y-%m-%d")


def _activity_bucket_label(value: datetime, range_key: str) -> str:
    if range_key in {"90d", "all"}:
        return value.strftime("%b %Y")
    try:
        return value.strftime("%b %-d")
    except ValueError:
        return value.strftime("%b %#d")


def format_activity_time(value: datetime) -> str:
    try:
        return value.strftime("%b %-d, %H:%M UTC")
    except ValueError:
        return value.strftime("%b %#d, %H:%M UTC")


def _is_missing_encrypted_private_column(exc: Exception) -> bool:
    """True when a DB error is the specific `encrypted_private_key_jwk` drift.

    Matches the psycopg2 `UndefinedColumn` (SQLSTATE 42703) raised when the
    `one_location_recipient_keys` table exists but migration 083 (which adds the
    optional `encrypted_private_key_jwk` column) has not been applied to the
    running database. We match narrowly on both the column name and an
    undefined-column signature so this never swallows an unrelated failure.
    """
    detail = " ".join(
        part
        for part in (
            str(getattr(exc, "details", "") or ""),
            str(exc),
        )
        if part
    ).lower()
    return "encrypted_private_key_jwk" in detail and (
        "does not exist" in detail or "undefinedcolumn" in detail
    )


class OneLocationAgentService:
    """Persistence service for recipient-encrypted One Location Agent workflows."""

    # Per-process idempotency cache for the additive `encrypted_private_key_jwk`
    # self-heal below. The service is instantiated per request, so a class-level
    # flag keeps the backstop DDL from running on every call once it has
    # succeeded. This is a local DDL-idempotency cache, not shared runtime
    # state, so it needs no Postgres/Redis coordination.
    _recipient_encrypted_private_column_ensured: bool = False

    # A writer transaction binds its connection to the service so every
    # statement in the mutation joins it. That binding belongs to the thread
    # that opened the transaction, never to the instance: one instance is
    # shared across worker threads (the consent center gathers three
    # ``list_state`` calls on the same contributor). An instance attribute let
    # a sibling thread run on another thread's connection -- after it had been
    # returned to the pool mid-transaction -- and made the second ``del``
    # raise. Production logged both on 2026-09-27 as
    # ``set_session cannot be used inside a transaction`` and
    # ``object has no attribute '_key_writer_connection'``. The attribute
    # contract (getattr default, assign, del, hasattr) is unchanged.
    _key_writer_thread_state: threading.local

    @property
    def _key_writer_connection(self) -> Any:
        state = self.__dict__.get("_key_writer_thread_state")
        connection = getattr(state, "connection", None) if state is not None else None
        if connection is None:
            raise AttributeError("_key_writer_connection")
        return connection

    @_key_writer_connection.setter
    def _key_writer_connection(self, connection: Any) -> None:
        state = self.__dict__.setdefault("_key_writer_thread_state", threading.local())
        state.connection = connection

    @_key_writer_connection.deleter
    def _key_writer_connection(self) -> None:
        state = self.__dict__.get("_key_writer_thread_state")
        if state is None or getattr(state, "connection", None) is None:
            raise AttributeError("_key_writer_connection")
        state.connection = None

    def _execute_one(self, sql: str, params: dict[str, Any] | None = None) -> dict[str, Any] | None:
        bound_connection = getattr(self, "_key_writer_connection", None)
        if bound_connection is not None:
            try:
                result = bound_connection.execute(text(sql), params or {})
            except Exception as exc:
                if is_account_deletion_write_guard(exc):
                    raise OneLocationAgentError(
                        LOCATION_PEER_UNAVAILABLE,
                        LOCATION_PEER_UNAVAILABLE_MESSAGE,
                        status_code=409,
                    ) from None
                raise
            if not result.returns_rows:
                return None
            row = result.mappings().first()
            return dict(row) if row is not None else None
        result = get_db().execute_raw(sql, params or {})
        return result.data[0] if result.data else None

    def _execute_many(self, sql: str, params: dict[str, Any] | None = None) -> list[dict[str, Any]]:
        bound_connection = getattr(self, "_key_writer_connection", None)
        if bound_connection is not None:
            result = bound_connection.execute(text(sql), params or {})
            if not result.returns_rows:
                return []
            rows = result.mappings().all()
            return [dict(row) for row in rows]
        result = get_db().execute_raw(sql, params or {})
        return result.data or []

    @staticmethod
    def _location_read_worker_limit(*, max_workers: int) -> int:
        """Bound read fan-out to the SQLAlchemy pool's usable capacity."""
        pool_size = _bounded_int_env("DB_SQLALCHEMY_POOL_SIZE", default=5, minimum=1, maximum=32)
        # Keep one pooled connection available for session/auth and other
        # foreground work while Location assembles its full state projection.
        default_workers = max(1, pool_size - 1)
        worker_limit = _bounded_int_env(
            "ONE_LOCATION_READ_MAX_WORKERS",
            default=default_workers,
            minimum=1,
            maximum=pool_size,
        )
        return min(max_workers, worker_limit)

    def _run_batched_read_queries(
        self,
        tasks: list[tuple[str, str, dict[str, Any]]],
        *,
        require_complete: bool = False,
        required_sections: frozenset[str] = frozenset(),
    ) -> dict[str, list[dict[str, Any]]]:
        """One instrumented statement for authored, independent read projections.

        Retain each section's ordering, caps and bound owner predicate. A failed
        optional section falls back to the existing independently degraded reads;
        required sections still raise on fallback failure, and complete inventory
        keeps its strict repeatable-read path. No new persistence is introduced.
        """
        if require_complete or not tasks:
            return self._run_read_queries_parallel(
                tasks, require_complete=require_complete, required_sections=required_sections
            )
        projections = []
        values: dict[str, Any] = {}
        for index, (_, query, params) in enumerate(tasks):
            for key, value in params.items():
                parameter = f"section_{index}_{key}"
                query = re.sub(rf"(?<!:):{re.escape(key)}\b", f":{parameter}", query)
                values[parameter] = value
            # Only authored SQL fragments and numeric aliases are composed;
            # every request value remains a bound parameter.
            projections.append(
                f"(SELECT COALESCE(jsonb_agg(to_jsonb(section_row)), '[]'::jsonb) "  # nosec B608
                f"FROM ({query}) AS section_row) AS section_{index}"
            )
        try:
            # _execute_many uses execute_raw, preserving query/pool telemetry.
            rows = self._execute_many("SELECT " + ", ".join(projections), values)
            if len(rows) != 1 or any(
                f"section_{index}" not in rows[0] for index in range(len(tasks))
            ):
                raise ValueError("Location read projection is incomplete")
            result = {}
            for index, (name, _, _) in enumerate(tasks):
                section = rows[0][f"section_{index}"]
                if not isinstance(section, list) or any(
                    not isinstance(row, dict) for row in section
                ):
                    raise ValueError("Location read projection is malformed")
                # JSONB timestamps need the same UTC serialization as driver
                # datetime values. Nested authored metadata stays untouched.
                result[name] = [
                    {
                        key: _parse_datetime(value, field_name=key)
                        if key.endswith("_at") and isinstance(value, str)
                        else value
                        for key, value in row.items()
                    }
                    for row in section
                ]
            return result
        except Exception as exc:  # additive schema rollout: preserve healthy sections
            logger.warning("one_location.read_batch_fallback error_type=%s", type(exc).__name__)
            return self._run_read_queries_parallel(tasks, required_sections=required_sections)

    def _run_read_queries_parallel(
        self,
        tasks: list[tuple[str, str, dict[str, Any]]],
        *,
        max_workers: int = 8,
        require_complete: bool = False,
        required_sections: frozenset[str] = frozenset(),
    ) -> dict[str, list[dict[str, Any]]]:
        """Run several independent, read-only SQL queries concurrently.

        The DB is Cloud SQL in us-central1, so every round trip here is a
        cross-continent hop -- roughly ~900ms dominated by RTT, not query
        cost. A read path that fires N independent, unrelated queries (no
        query here depends on another's result) pays N times that latency
        for no reason. This collapses it to about one round trip's worth of
        wall time instead.

        Never used for the bound single-connection writer path
        (`_key_writer_connection`): every task here calls `_execute_many`,
        which checks out its own pooled connection per call via
        `get_db().execute_raw`, so concurrent calls are safe -- there is no
        shared connection/cursor state across tasks.

        An optional failing task degrades to `[]` and is logged rather than raised --
        the same resilience a sequential per-section try/except gave before
        this existed. One bad section must never fail the rest of the page.
        Each worker runs inside a copy of the
        caller's context so `db.query_telemetry`'s ContextVar-based
        counters still attribute every round trip to the request that
        issued it, instead of silently under-counting once queries move
        off the request's own thread.
        """
        if not tasks:
            return {}
        if require_complete:
            # Source inventory uses one complete, repeatable-read snapshot.
            # A missing section must never become an authoritative deletion.
            with get_db_connection() as connection:
                connection.execute(
                    text("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
                )
                return {
                    name: [
                        dict(row)
                        for row in connection.execute(text(query), params).mappings().all()
                    ]
                    for name, query, params in tasks
                }
        # ``execute_raw`` checks a connection out of SQLAlchemy's shared
        # QueuePool for every task.  The local runtime deliberately has a
        # two-connection pool, so the historical fixed fan-out of eight made
        # this read wait on itself and starve unrelated request work.  Reserve
        # one pooled connection for the rest of the process, and let an
        # operator tighten the limit further without changing code.
        results: dict[str, list[dict[str, Any]]] = {}
        with ThreadPoolExecutor(
            max_workers=min(self._location_read_worker_limit(max_workers=max_workers), len(tasks))
        ) as pool:
            future_to_key = {
                pool.submit(contextvars.copy_context().run, self._execute_many, sql, params): key
                for key, sql, params in tasks
            }
            for future in as_completed(future_to_key):
                key = future_to_key[future]
                try:
                    results[key] = future.result()
                except Exception as exc:  # noqa: BLE001 - only optional sections degrade
                    if key in required_sections:
                        # An unavailable private-key backup must never look
                        # absent: bootstrap could replace the account key.
                        raise
                    logger.warning(
                        "one_location.parallel_query_failed section=%s error=%s",
                        key,
                        exc,
                    )
                    results[key] = []
        return results

    def _execute_atomic_private_share(
        self,
        *,
        recipient_key_lock_key: str,
        pair_lock_key: str,
        mutation_sql: str,
        params: dict[str, Any],
    ) -> dict[str, Any] | None:
        """Run the private-share mutation after acquiring a fresh-snapshot lock.

        The lock is deliberately a separate statement inside the same
        transaction. Under Postgres READ COMMITTED, the following mutation gets
        a fresh snapshot after a concurrent holder commits, so an identical
        retry observes and returns the first operation instead of colliding on
        its deterministic IDs.
        """

        with self._joining_writer_connection() as connection:
            command = None
            prior = None
            from hushh_mcp.services.location_command_audience_receipts import (
                SHARE_ACTIONS,
                CommandAudienceReceipt,
                audience_terms,
                command_operation_for_client,
            )

            AccountDeletionLifecycleService.lock_user_writes_in_transaction(
                connection, user_ids=(params["owner_user_id"], params["recipient_user_id"])
            )
            # Recipient-key rotation and grant creation acquire this same lock
            # first. The fixed ordering prevents deadlocks and guarantees that
            # the mutation below never commits against a key that was rotated
            # concurrently.
            connection.execute(
                text(
                    """
                    SELECT pg_advisory_xact_lock(
                      hashtextextended(:recipient_key_lock_key, 0)
                    )
                    """
                ),
                {"recipient_key_lock_key": recipient_key_lock_key},
            )
            connection.execute(
                text(
                    """
                    SELECT pg_advisory_xact_lock(
                      hashtextextended(:pair_lock_key, 0)
                    )
                    """
                ),
                {"pair_lock_key": pair_lock_key},
            )
            command_operation = (
                command_operation_for_client(
                    connection,
                    owner=params["owner_user_id"],
                    operation=params.get("_client_operation_id"),
                    explicit=params.get("_command_operation_id"),
                )
                if params.get("_client_operation_id") or params.get("_command_operation_id")
                else None
            )
            if command_operation:
                if params.get("_command_share_kind") not in SHARE_ACTIONS:
                    raise OneLocationAgentError(
                        "LOCATION_COMMAND_CHANGED",
                        "This command did not review that kind of share.",
                        status_code=409,
                    )
                command = CommandAudienceReceipt(
                    connection,
                    owner=params["owner_user_id"],
                    operation=command_operation,
                    directive_id=params.get("_command_directive_id"),
                    action=SHARE_ACTIONS[params["_command_share_kind"]],
                    terms=audience_terms(
                        recipient=params["recipient_user_id"],
                        key=params["recipient_key_id"],
                        duration=params["duration_hours"],
                        mode=params["duration_mode"],
                        message=params["_command_note"],
                        circle=params["_command_source_circle"],
                    ),
                )
                prior = command.claim()
            if params.get("enforce_connection") and not prior:
                # Use the relationship owner's lock order, not just an MVCC
                # existence read. Removal must either precede this share or
                # observe and revoke the share after its transaction commits.
                source_circle = self._lock_circle_share_eligibility(
                    connection,
                    owner_user_id=params["owner_user_id"],
                    recipient_user_id=params["recipient_user_id"],
                    requested_circle_id=params.get("source_circle_id"),
                )
                if source_circle != params.get("source_circle_id"):
                    raise OneLocationAgentError(
                        "LOCATION_RECIPIENT_NOT_CONNECTED",
                        "The sharing relationship changed. Review this person again.",
                        status_code=409,
                    )
            if command and prior:
                existing = connection.execute(
                    text("""SELECT g.id FROM one_location_share_grants g
                    JOIN one_location_envelopes e ON e.id=g.latest_envelope_id AND e.grant_id=g.id
                    WHERE g.id=CAST(:grant_id AS UUID) AND e.id=CAST(:envelope_id AS UUID)
                      AND g.owner_user_id=:owner_user_id AND g.recipient_user_id=:recipient_user_id"""),
                    params,
                ).first()
                if not existing:
                    raise OneLocationAgentError(
                        "LOCATION_OPERATION_CONFLICT",
                        "The earlier share needs review.",
                        status_code=409,
                    )
            if command and not prior:
                replacements = (
                    connection.execute(
                        text("""SELECT id,expires_at,duration_mode FROM one_location_share_grants
                    WHERE owner_user_id=:owner_user_id AND recipient_user_id=:recipient_user_id AND status='active'
                      AND (expires_at IS NULL OR expires_at>NOW())
                      AND COALESCE(metadata->>'share_kind',CASE WHEN metadata->>'reason'='sos_panic' THEN 'sos' ELSE 'share' END) NOT IN ('sos','pin')
                    ORDER BY id FOR UPDATE"""),
                        params,
                    )
                    .mappings()
                    .all()
                )
                command.verify_replacements([dict(value) for value in replacements])
            try:
                row = connection.execute(text(mutation_sql), params).mappings().first()
            except Exception as exc:
                if is_account_deletion_write_guard(exc):
                    raise OneLocationAgentError(
                        LOCATION_PEER_UNAVAILABLE,
                        LOCATION_PEER_UNAVAILABLE_MESSAGE,
                        status_code=409,
                    ) from None
                raise
            if command and not prior and row is None:
                # A result-less mutation may already have written dependent
                # CTEs. Reject inside this transaction so no unreceipted effect
                # can commit before the caller diagnoses the failed operation.
                raise OneLocationAgentError(
                    "LOCATION_ATOMIC_SHARE_FAILED",
                    "The share could not be verified. Review its current state.",
                    status_code=409,
                )
            if command and not prior and row:
                grant = _loads_json(row.get("grant_row"))
                envelope = _loads_json(row.get("envelope_row"))
                if (
                    not isinstance(grant, dict)
                    or not isinstance(envelope, dict)
                    or (_loads_json(grant.get("metadata")) or {}).get(
                        "client_operation_fingerprint"
                    )
                    != params["_command_fingerprint"]
                ):
                    raise OneLocationAgentError(
                        "LOCATION_OPERATION_CONFLICT",
                        "The saved share differs from this command.",
                        status_code=409,
                    )
                command.save(str(grant["id"]))
            return (
                {**dict(row), **({"_command_owned": True} if command_operation else {})}
                if row is not None
                else None
            )

    def _execute_recipient_key_registration(
        self,
        *,
        recipient_key_lock_key: str,
        mutation_sql: str,
        params: dict[str, Any],
    ) -> dict[str, Any] | None:
        """Rotate/register a recipient key and finalize stale-key grants atomically."""

        with get_db_connection() as connection:
            AccountDeletionLifecycleService.lock_user_writes_in_transaction(
                connection, user_ids=(params["user_id"],)
            )
            connection.execute(
                text(
                    """
                    SELECT pg_advisory_xact_lock(
                      hashtextextended(:recipient_key_lock_key, 0)
                    )
                    """
                ),
                {"recipient_key_lock_key": recipient_key_lock_key},
            )
            row = connection.execute(text(mutation_sql), params).mappings().first()
            return dict(row) if row is not None else None

    @contextmanager
    def _joining_writer_connection(self) -> Iterator[Any]:
        bound = getattr(self, "_key_writer_connection", None)
        with get_db_connection() if bound is None else nullcontext(bound) as connection:
            yield connection

    @contextmanager
    def location_plan_writer(self) -> Iterator[Any]:
        """Commit a reviewed plan, its Location effect, and receipt together."""
        after_commit: list[Callable[[], Any]] = []
        with get_db_connection() as connection:
            self._key_writer_connection = connection
            self._key_writer_thread_state.after_commit = after_commit
            try:
                yield connection
            finally:
                del self._key_writer_thread_state.after_commit
                del self._key_writer_connection
        for callback in after_commit:
            try:
                callback()
            except Exception:
                logger.warning("one.location.chat_plan_post_commit_dispatch_failed")

    def _after_location_commit(self, callback: Callable[[], Any]) -> Any:
        state = self.__dict__.get("_key_writer_thread_state")
        callbacks = getattr(state, "after_commit", None)
        if callbacks is None:
            return callback()
        callbacks.append(callback)
        return True

    @contextmanager
    def _key_bound_writer_guard(
        self,
        *,
        owner_user_id: str,
        recipient_user_id: str,
        lock_owner_settings: bool = False,
    ) -> Iterator[None]:
        """Run a legacy key-bound writer in one locked transaction."""

        key_lock = f"one-location-recipient-key:{recipient_user_id}"
        pair_lock = f"one-location-grant:{owner_user_id}:{recipient_user_id}"
        with self._joining_writer_connection() as connection:
            AccountDeletionLifecycleService.lock_user_writes_in_transaction(
                connection, user_ids=(owner_user_id, recipient_user_id)
            )
            if lock_owner_settings:
                # Settings takes this row before revoking grants. Materialize the
                # legacy default so switching off for the first time also serializes.
                connection.execute(
                    text("""INSERT INTO one_location_account_settings (user_id)
                            SELECT user_id FROM actor_profiles WHERE user_id=:owner
                            ON CONFLICT (user_id) DO NOTHING"""),
                    {"owner": owner_user_id},
                )
                connection.execute(
                    text(
                        "SELECT user_id FROM one_location_account_settings WHERE user_id=:owner FOR SHARE"
                    ),
                    {"owner": owner_user_id},
                )
            connection.execute(
                text("SELECT pg_advisory_xact_lock(hashtextextended(:lock_key, 0))"),
                {"lock_key": key_lock},
            )
            connection.execute(
                text("SELECT pg_advisory_xact_lock(hashtextextended(:lock_key, 0))"),
                {"lock_key": pair_lock},
            )
            previous_connection = getattr(self, "_key_writer_connection", None)
            self._key_writer_connection = connection
            try:
                yield
            finally:
                if previous_connection is None:
                    del self._key_writer_connection
                else:
                    self._key_writer_connection = previous_connection

    @contextmanager
    def sos_incident_guard(self, *, owner_user_id: str) -> Iterator[None]:
        """Serialize one owner's Save My Soul arming across devices and workers.

        Holds an owner-scoped advisory transaction lock while the caller
        re-reads the live SOS lane and creates the alert's grants, so two
        arming attempts that race (voice and voice, two tabs, two workers)
        cannot both see "nothing active" and each create a full set. The
        per-pair lane replacement inside ``create_grant`` still guarantees at
        most one active SOS grant per recipient when a caller bypasses this.
        Only PostgreSQL has advisory locks; elsewhere this is a no-op.
        """
        lock_key = f"one-location-sos-incident:{owner_user_id}"
        with get_db_connection() as connection:
            if connection.dialect.name != "postgresql":
                yield
                return
            connection.execute(
                text("SELECT pg_advisory_xact_lock(hashtextextended(:lock_key, 0))"),
                {"lock_key": lock_key},
            )
            yield

    def _assert_envelope_precision_matches_preference(
        self,
        *,
        owner_user_id: str,
        envelope: dict[str, Any],
        share_kind: str | None,
        reviewed_precision: str | None = None,
    ) -> None:
        """Reject an envelope whose plaintext ``metadata.precision`` tag disagrees
        with the owner's stored preference (migration 221) or explicitly reviewed
        per-grant precision (migration 467).

        The tag is the only thing the server can check: coordinates are
        ciphertext, so coarsening is the device's job before encryption. SOS
        envelopes are always precise and are exempt from the preference.
        """
        metadata = envelope.get("metadata")
        tag = None
        if isinstance(metadata, dict):
            raw = metadata.get("precision")
            tag = str(raw).strip().lower() if raw is not None else None
        if tag is not None and tag not in {"precise", "approximate", "city"}:
            raise OneLocationAgentError(
                "LOCATION_PRECISION_INVALID",
                "Envelope precision must be precise, approximate, or city.",
                status_code=422,
            )
        if _is_sos_lane(share_kind):
            return
        if reviewed_precision == "city" and tag != "city":
            raise OneLocationAgentError(
                "LOCATION_PRECISION_MISMATCH",
                "This share is limited to city-level precision. Coarsen to city before encrypting.",
                status_code=409,
            )
        if reviewed_precision == "approximate" and tag not in {"approximate", "city"}:
            raise OneLocationAgentError(
                "LOCATION_PRECISION_MISMATCH",
                "This share is limited to approximate precision. Coarsen the point before encrypting.",
                status_code=409,
            )
        if reviewed_precision == "precise":
            # Owner explicitly confirmed a per-grant exact override (US-040).
            return
        row = self._execute_one(
            "SELECT precision FROM one_location_account_settings WHERE user_id = :user_id",
            {"user_id": owner_user_id},
        )
        preference = str((row or {}).get("precision") or "precise")
        if preference == "approximate" and tag not in {"approximate", "city"}:
            raise OneLocationAgentError(
                "LOCATION_PRECISION_MISMATCH",
                "Your sharing precision is approximate. Coarsen the point before encrypting it.",
                status_code=409,
            )

    @contextmanager
    def _event_bound_writer(self) -> Iterator[None]:
        """Bind a mutation and its user-visible event to one transaction.

        Existing key-bound writers reuse their already-locked connection.
        Runtime databases otherwise expose ``engine.begin``; the no-engine
        fallback exists only for lightweight unit doubles. Event insertion is
        still required in that fallback, so failures are never swallowed.
        """

        bound_connection = getattr(self, "_key_writer_connection", None)
        if bound_connection is not None:
            yield
            return

        # A service double may replace either SQL executor with an in-memory
        # adapter. In that case the adapter owns its transaction semantics and
        # opening the process-wide Postgres engine here would both escape the
        # adapter boundary and make isolated reads depend on a live database.
        # Runtime instances use the two concrete executors above, so every real
        # mutation still enters the database transaction below.
        execute_one = self._execute_one
        execute_many = self._execute_many
        if (
            getattr(execute_one, "__func__", None) is not OneLocationAgentService._execute_one
            or getattr(execute_many, "__func__", None) is not OneLocationAgentService._execute_many
        ):
            yield
            return

        database = get_db()
        engine = getattr(database, "engine", None)
        if engine is None:
            yield
            return

        with engine.begin() as connection:
            self._key_writer_connection = connection
            try:
                yield
            finally:
                del self._key_writer_connection

    def _ensure_recipient_encrypted_private_column(self) -> None:
        """Idempotently add `one_location_recipient_keys.encrypted_private_key_jwk`.

        This mirrors migration 083 exactly (`ADD COLUMN IF NOT EXISTS ... JSONB`).
        The runtime startup schema guard only verifies table *existence*, never
        columns, so a database that has the table but never ran migration 083
        would 500 on recipient-key registration with `UndefinedColumn`. This
        additive, `IF NOT EXISTS` backstop self-heals that drift the same way
        `create_vault_keys` / `create_tickers` add columns idempotently in the
        migration runner — it never reads, rewrites, or drops data. The proper
        fix is still to run `python db/migrate.py --release`; this only keeps the
        feature from hard-failing when an environment is a migration behind.
        """
        try:
            get_db().execute_raw(
                "ALTER TABLE one_location_recipient_keys "
                "ADD COLUMN IF NOT EXISTS encrypted_private_key_jwk JSONB",
                {},
            )
            OneLocationAgentService._recipient_encrypted_private_column_ensured = True
        except DatabaseExecutionError as exc:
            logger.warning(
                "one_location.recipient_key_column_backfill_failed detail=%s",
                redact_log_value(str(getattr(exc, "details", exc))),
            )

    def _insert_event(
        self,
        *,
        owner_user_id: str,
        actor_user_id: str | None,
        event_type: str,
        recipient_user_id: str | None = None,
        grant_id: str | None = None,
        envelope_id: str | None = None,
        request_id: str | None = None,
        referral_id: str | None = None,
        metadata: dict[str, Any] | None = None,
        required: bool = False,
    ) -> None:
        try:
            self._execute_one(
                """
                INSERT INTO one_location_events (
                  owner_user_id, actor_user_id, recipient_user_id, grant_id, envelope_id,
                  request_id, referral_id, event_type, metadata, created_at
                )
                VALUES (
                  :owner_user_id, :actor_user_id, :recipient_user_id,
                  CAST(:grant_id AS UUID), CAST(:envelope_id AS UUID),
                  CAST(:request_id AS UUID), CAST(:referral_id AS UUID),
                  :event_type, CAST(:metadata_json AS JSONB), NOW()
                )
                """,
                {
                    "owner_user_id": owner_user_id,
                    "actor_user_id": actor_user_id,
                    "recipient_user_id": recipient_user_id,
                    "grant_id": grant_id,
                    "envelope_id": envelope_id,
                    "request_id": request_id,
                    "referral_id": referral_id,
                    "event_type": event_type,
                    "metadata_json": _json_param(metadata),
                },
            )
        except Exception as exc:
            if required:
                raise
            logger.warning("one.location.event_insert_failed type=%s error=%s", event_type, exc)

    def _send_metadata_notification(
        self,
        *,
        user_id: str,
        notification_type: str,
        title: str,
        body: str,
        notification_tag: str,
        request_url: str,
        data: dict[str, str | None],
        show_alert: bool = True,
    ) -> bool:
        """Source-backed delivery for core alerts; best-effort for other state.

        Returns True when at least one registered device's push was queued for
        durable or asynchronous dispatch. False covers missing tokens, Firebase not being
        configured, rejected payloads, and executor submission failures.

        This is a dispatch request, not an FCM acknowledgement or device receipt.
        Save My Soul reports it separately from persisted location shares;
        delivery remains best-effort and can fail after this method returns.
        """
        state = self.__dict__.get("_key_writer_thread_state")
        if getattr(state, "after_commit", None) is not None:
            return bool(
                self._after_location_commit(
                    lambda: self._send_metadata_notification(
                        user_id=user_id,
                        notification_type=notification_type,
                        title=title,
                        body=body,
                        notification_tag=notification_tag,
                        request_url=request_url,
                        data=data,
                        show_alert=show_alert,
                    )
                )
            )
        safe_data = _notification_safe_data(data)
        if not user_id or _contains_plaintext_location_key(safe_data):
            return False
        try:
            from hushh_mcp.services.system_push_delivery import durable_push_receipt

            receipt = (
                durable_push_receipt(user_id, notification_type, safe_data)
                if (show_alert and str(safe_data.get("sync_only", "")).lower() != "true")
                else None
            )
            if receipt is not None:
                return receipt > 0
            from hushh_mcp.services.omnichannel_notification_engine import (
                background_push_disabled,
                check_transactional_push_allowed_sync,
            )

            if background_push_disabled():
                return False
            if not check_transactional_push_allowed_sync(
                user_id,
                notification_type=notification_type,
                data=safe_data,
                show_alert=show_alert,
            ):
                return False
            registrations = get_db().execute_raw(
                PUSH_SMS_DEVICES_FOR_USER_SQL, {"user_id": user_id}
            )
            rows = registrations.data or []
            if not rows:
                return False
            configured, _ = ensure_firebase_admin()
            if not configured:
                return False
            from firebase_admin import messaging

            message_data = {
                "type": notification_type,
                "user_id": user_id,
                "request_url": request_url,
                "deep_link": "/one/location",
                "notification_tag": notification_tag,
                "notification_category": "ONE_LOCATION",
                **{key: str(value) for key, value in safe_data.items() if str(value or "").strip()},
            }
            if (
                show_alert
                and str(message_data.get("sync_only") or "").strip().lower() != "true"
                and "badge_count" not in message_data
            ):
                from hushh_mcp.services.chat_notification_state import alert_badge_count

                message_data["badge_count"] = str(alert_badge_count(user_id, db=get_db()))
            if _contains_plaintext_location_key(message_data):
                logger.warning(
                    "one.location.notification_blocked_plaintext_keys type=%s user=%s",
                    notification_type,
                    redact_log_field("user_id", user_id),
                )
                return False
            batch_items: list[tuple[str, Any]] = []
            seen: set[str] = set()
            for row in rows:
                token = str(row.get("token") or "").strip()
                if not token or token in seen:
                    continue
                seen.add(token)
                platform = str(row.get("platform") or "").strip().lower()
                message = build_push_message(
                    messaging,
                    token=token,
                    platform=platform,
                    data=message_data,
                    title=title,
                    body=body,
                    request_url=request_url,
                    notification_tag=notification_tag,
                    show_alert=show_alert,
                    sms_alarm_version=int(row.get("sms_alarm_version") or 0),
                )
                batch_items.append((token, message))
            return _submit_notification_batch(
                messaging=messaging,
                items=batch_items,
                notification_type=notification_type,
                user_id=user_id,
            )
        except Exception as exc:
            logger.warning(
                "one.location.notification_skipped type=%s user=%s error=%s",
                notification_type,
                redact_log_field("user_id", user_id),
                exc,
            )
            return False

    def _send_settings_sync_notification(self, *, user_id: str, setting: str) -> None:
        """Wake the owner's other sessions without presenting a notification.

        The payload is deliberately a metadata-only doorbell. Clients must
        re-read the authenticated resource; preference values never ride the
        push/SSE transport.
        """
        message_id = f"location_settings_changed:{uuid.uuid4()}"
        data: dict[str, str | None] = {
            "setting": setting,
            "sync_only": "true",
            "message_id": message_id,
        }
        try:
            from api.consent_listener import publish_user_state_event_threadsafe

            publish_user_state_event_threadsafe(
                user_id,
                {
                    "type": "location_settings_changed",
                    "user_id": user_id,
                    "request_url": "/one/location?action=settings",
                    "deep_link": "/one/location?action=settings",
                    "notification_tag": message_id,
                    "notification_category": "ONE_LOCATION",
                    **data,
                },
            )
        except Exception as exc:  # noqa: BLE001 - sync delivery is best-effort
            logger.warning("one.location.settings_sse_skipped setting=%s error=%s", setting, exc)
        self._send_metadata_notification(
            user_id=user_id,
            notification_type="location_settings_changed",
            title="Location settings updated",
            body="Your Location settings changed on another session.",
            notification_tag=message_id,
            request_url="/one/location?action=settings",
            data=data,
            show_alert=False,
        )

    def _send_push_notification(
        self,
        *,
        user_id: str,
        notification_type: str,
        title: str,
        body: str,
        notification_tag: str | None = None,
        request_url: str | None = None,
        data: dict[str, str | None] | None = None,
    ) -> None:
        """Compatibility wrapper for metadata-only location workflow pushes."""
        self._send_metadata_notification(
            user_id=user_id,
            notification_type=notification_type,
            title=title,
            body=body,
            notification_tag=notification_tag or f"one-location:{notification_type}",
            request_url=request_url or "/one/location",
            data=data or {},
        )

    def list_sos_email_recipients(
        self,
        *,
        owner_user_id: str,
        grant_ids: list[str],
    ) -> dict[str, Any]:
        """Who One may email for this Save my Soul alert.

        Resolution and authorization only — the message is rendered and sent by
        One through `hushh-mail-api`. Account and support notices use the
        backend's separate delegated `one@hushh.ai` sender.

        Returns the owner's display label plus one entry per reachable contact.
        Addresses are returned to One's server route, never to a browser: a
        sender does not necessarily know their contacts' email addresses and
        this must not be where they learn them.
        """
        from hushh_mcp.services.one_location_sos_email_service import (
            select_emailable_recipients,
        )

        cleaned_ids: list[str] = []
        for value in grant_ids:
            raw = str(value or "").strip()
            if not raw:
                continue
            try:
                cleaned_ids.append(str(UUID(raw)))
            except (ValueError, TypeError, AttributeError):
                continue
        if not cleaned_ids:
            return {"ownerDisplayName": "", "openInOneUrl": "", "recipients": []}

        rows = self._execute_many(
            """
            SELECT
              g.id::TEXT             AS grant_id,
              g.owner_user_id        AS owner_user_id,
              g.recipient_user_id    AS recipient_user_id,
              g.status               AS status,
              g.expires_at           AS expires_at,
              EXTRACT(EPOCH FROM g.created_at) AS created_at_epoch,
              COALESCE(g.metadata ->> 'share_kind', '') AS share_kind,
              recipient.email        AS recipient_email,
              recipient.display_name AS recipient_display_name
            FROM one_location_share_grants g
            LEFT JOIN actor_identity_cache recipient
              ON recipient.user_id = g.recipient_user_id
            WHERE g.id = ANY(CAST(:grant_ids AS UUID[]))
              AND g.owner_user_id = :owner_user_id
            """,
            {"grant_ids": cleaned_ids, "owner_user_id": owner_user_id},
        )

        now_epoch = datetime.now(timezone.utc).timestamp()
        selected = select_emailable_recipients(
            rows, owner_user_id=owner_user_id, now_epoch_seconds=now_epoch
        )

        # Who this alert could NOT reach by mail, and why. Skipping them
        # silently is what made a broken email channel look like a working one:
        # the sender saw "Emailed 0" with nothing to act on. A phone-only
        # contact has no address anywhere, and the only fix is for them to add
        # one -- which the sender can only ask for if they are told.
        emailable_ids = {str(row.get("recipient_user_id") or "") for row in selected}
        fresh_cutoff = now_epoch - (15 * 60)
        without_email = [
            str(row.get("recipient_display_name") or "").strip() or "A contact"
            for row in rows
            if str(row.get("recipient_user_id") or "") not in emailable_ids
            and str(row.get("owner_user_id") or "") == owner_user_id
            and str(row.get("status") or "") == "active"
            and str(row.get("share_kind") or "") == "sos"
            and (
                row.get("created_at_epoch") is None
                or float(row.get("created_at_epoch") or 0) >= fresh_cutoff
            )
            and "@" not in str(row.get("recipient_email") or "")
        ]

        if not selected:
            return {
                "ownerDisplayName": "",
                "openInOneUrl": "",
                "recipients": [],
                "withoutEmail": without_email,
            }

        owner_label = _identity_notification_label(self._identity_row(owner_user_id))
        return {
            "ownerDisplayName": owner_label,
            # Same builder the push notification uses, so the email link and the
            # notification link cannot drift and the frontend origin has exactly
            # one reader (the runtime-config contract requires that).
            "openInOneUrl": _one_location_url(section="shared"),
            "recipients": [
                {
                    "grantId": str(row.get("grant_id") or ""),
                    "recipientUserId": str(row.get("recipient_user_id") or ""),
                    "email": str(row.get("recipient_email") or ""),
                    "displayName": str(row.get("recipient_display_name") or ""),
                    "expiresAt": _iso(row.get("expires_at")),
                }
                for row in selected
            ],
            "withoutEmail": without_email,
        }

    def _public_invite_owner_label(self, owner_user_id: str) -> str:
        """The sharer's name, for a page anyone holding the URL can open.

        `allow_email_handle=False` is the whole point. The ladder underneath
        offers a display name and then an email local part, and its own
        docstring draws the line this call sits on: an email handle "is a name
        to someone who already knows you and an identifier to someone who does
        not, so it is offered only on surfaces already scoped to a
        relationship". A bearer link that can be forwarded to anyone is the
        broadest surface this product has -- broader than the discovery
        directory, which already passes False.

        Deliberately NOT `_identity_display_label`, which the Circle invite
        uses: that one appends a masked phone, and publishing the last four
        digits of a phone number beside a live map pin is a different promise
        from the one this link makes. The Circle asymmetry is intentional --
        a Circle invite is handed to one named person.

        Returns "" when the account resolves to nothing real, so callers
        choose their own fallback wording.
        """

        from hushh_mcp.services.requester_identity import label_from_identity_row

        if not owner_user_id:
            return ""
        # See _identity_notification_label: requester_identity is still
        # quarantined from mypy, so its real `-> str` return erases to Any
        # without this cast.
        return cast(
            str,
            label_from_identity_row(
                self._identity_row(owner_user_id),
                allow_email_handle=False,
                fallback="",
            ),
        )

    def _identity_row(self, user_id: str) -> dict[str, Any] | None:
        try:
            return self._execute_one(
                """
                SELECT user_id, display_name, email, phone_number, phone_verified
                FROM actor_identity_cache
                WHERE user_id = :user_id
                LIMIT 1
                """,
                {"user_id": user_id},
            )
        except Exception as exc:
            logger.debug(
                "one.location.identity_lookup_failed user=%s error=%s",
                redact_log_field("user_id", user_id),
                exc,
            )
            return None

    def _identity_row_by_phone_digits(self, phone_digits: str) -> dict[str, Any] | None:
        local_digits = phone_digits[-10:] if len(phone_digits) >= 10 else phone_digits
        try:
            return self._execute_one(
                """
                SELECT user_id, display_name, phone_number, phone_verified
                FROM actor_identity_cache
                WHERE phone_verified = TRUE
                  AND (
                    regexp_replace(COALESCE(phone_number, ''), '[^0-9]', '', 'g') = :phone_digits
                    OR RIGHT(
                      regexp_replace(COALESCE(phone_number, ''), '[^0-9]', '', 'g'),
                      :local_digits_length
                    ) = :local_digits
                  )
                ORDER BY last_synced_at DESC NULLS LAST, updated_at DESC NULLS LAST
                LIMIT 1
                """,
                {
                    "phone_digits": phone_digits,
                    "local_digits": local_digits,
                    "local_digits_length": len(local_digits),
                },
            )
        except Exception as exc:
            logger.debug("one.location.phone_identity_lookup_failed error=%s", exc)
            return None

    @staticmethod
    def _recipient_payload(
        row: dict[str, Any] | None,
        *,
        allow_email_handle: bool = False,
        directory_phone_mask: bool = False,
    ) -> dict[str, Any] | None:
        """Project one person for a client list.

        ``allow_email_handle`` is a privacy boundary, not a default. This same
        projection serves two lists: the recipients list, scoped to people the
        viewer is connected to or shares a Circle with, and the discovery
        directory, which includes named active accounts. An email's local
        part is a name to the first group and an identifier about the second,
        so only the relationship-scoped caller opts in.

        Off, the behaviour is exactly what it was: the masked phone, then "Verified user".
        """

        if not row:
            return None
        from hushh_mcp.services.requester_identity import label_from_identity_row

        email = str(row.get("email") or "").strip()
        masked_phone = _mask_phone(row.get("phone_number"))
        if directory_phone_mask:
            masked_phone = (
                mask_directory_phone(row.get("phone_number")) if row.get("phone_verified") else None
            )
        user_id = str(row.get("user_id") or "")
        # The masked phone stays a rung, below the name and the handle. It is
        # the one the client rejects on sight (MASKED_PHONE_ONLY_PATTERN) and
        # replaces with "A trusted person", so anything resolvable above it is
        # the difference between a name and a generic line.
        display_name = label_from_identity_row(
            row,
            allow_email_handle=allow_email_handle,
            fallback="",
        )
        photo_url = str(row.get("custom_photo_url") or row.get("photo_url") or "").strip()
        return {
            "userId": user_id,
            "displayName": display_name or masked_phone or "Verified user",
            "photoUrl": photo_url or None,
            "maskedEmail": mask_email(email) if email else None,
            "maskedPhone": masked_phone,
            "phoneVerified": bool(row.get("phone_verified")),
            "keyId": str(row.get("key_id") or "") or None,
            "publicKeyJwk": _loads_json(row.get("public_key_jwk")),
            "keyAlgorithm": str(row.get("algorithm") or "ECDH-P256-AES256-GCM"),
            "keyRegisteredAt": _iso(row.get("key_created_at") or row.get("created_at")),
            "publicPersonRef": str(row.get("public_person_ref") or "") or None,
            "canReceiveLocation": bool(row.get("key_id")),
            "connectedFromContacts": bool(row.get("connected_from_contacts")),
            "isRia": bool(row.get("is_ria")),
            **finance_directory.recipient_annotation(row),
            "roleLabel": str(row.get("role_label") or "").strip() or None,
        }

    @staticmethod
    def _recommendation_signal() -> dict[str, Any]:
        return recommendation_signal()

    @staticmethod
    def _signal_time_value(value: Any) -> float:
        return signal_time_value(value)

    @classmethod
    def _remember_signal_time(cls, signal: dict[str, Any], *values: Any) -> None:
        current = signal.get("last_interaction_at")
        current_score = cls._signal_time_value(current)
        for value in values:
            value_score = cls._signal_time_value(value)
            if value_score > current_score:
                signal["last_interaction_at"] = value
                current_score = value_score

    @staticmethod
    def _safe_recommendation_text(value: Any, *, max_length: int = 96) -> str | None:
        return safe_recommendation_text(value, max_length=max_length)

    @classmethod
    def _add_recommendation_reason(
        cls,
        signal: dict[str, Any],
        *,
        code: str,
        label: str,
        weight: int,
    ) -> None:
        reasons: dict[str, dict[str, Any]] = signal.setdefault("reasons", {})
        existing = reasons.get(code)
        normalized_weight = max(0, int(weight))
        if existing and int(existing.get("weight") or 0) >= normalized_weight:
            return
        if existing:
            signal["score"] -= int(existing.get("weight") or 0)
        reasons[code] = {
            "code": code,
            "label": cls._safe_recommendation_text(label, max_length=72) or label,
            "weight": normalized_weight,
        }
        signal["score"] += normalized_weight

    @classmethod
    def _safe_metadata_terms(cls, value: Any, *, max_terms: int = 4) -> list[str]:
        metadata = _loads_json(value)
        if not isinstance(metadata, dict):
            return []
        allowed_keys = {
            "category",
            "categories",
            "focus",
            "focus_area",
            "focus_areas",
            "industry",
            "industries",
            "interest",
            "interests",
            "investment_style",
            "investment_styles",
            "marketplace_categories",
            "sector",
            "sectors",
            "specialties",
            "specialty",
        }
        terms: list[str] = []

        def add_term(raw_value: Any) -> None:
            if isinstance(raw_value, str):
                candidates = raw_value.split(",") if "," in raw_value else [raw_value]
            elif isinstance(raw_value, (list, tuple, set)):
                candidates = list(raw_value)
            else:
                candidates = [raw_value]
            for candidate in candidates:
                term = cls._safe_recommendation_text(candidate, max_length=36)
                if term and term.lower() not in {existing.lower() for existing in terms}:
                    terms.append(term)

        for key, item in metadata.items():
            normalized_key = str(key or "").strip().lower()
            if normalized_key in COORDINATE_METADATA_KEYS or normalized_key not in allowed_keys:
                continue
            add_term(item)
            if len(terms) >= max_terms:
                break
        return terms[:max_terms]

    def _add_one_location_history_signals(
        self,
        *,
        owner_user_id: str,
        recipient_ids: set[str],
        signals: dict[str, dict[str, Any]],
        grant_rows: list[dict[str, Any]],
        request_rows: list[dict[str, Any]],
        referral_rows: list[dict[str, Any]],
    ) -> None:
        for row in grant_rows:
            other_user_id = (
                str(row.get("recipient_user_id") or "")
                if row.get("owner_user_id") == owner_user_id
                else str(row.get("owner_user_id") or "")
            )
            if other_user_id not in recipient_ids:
                continue
            signal = signals[other_user_id]
            status = str(row.get("status") or "").lower()
            if status == "active":
                self._add_recommendation_reason(
                    signal,
                    code="active_location_share",
                    label="Active location share",
                    weight=46,
                )
                signal["trusted"] = True
                signal["relationship_type"] = (
                    signal.get("relationship_type") or "Active One Location share"
                )
                signal["verification_badge"] = (
                    signal.get("verification_badge") or "Location trusted"
                )
            elif status in {"expired", "revoked"}:
                self._add_recommendation_reason(
                    signal,
                    code="prior_location_share",
                    label="Prior location sharing history",
                    weight=30,
                )
                signal["trusted"] = True
                signal["relationship_type"] = (
                    signal.get("relationship_type") or "Prior One Location share"
                )
            self._remember_signal_time(
                signal,
                row.get("updated_at"),
                row.get("created_at"),
                row.get("expires_at"),
                row.get("revoked_at"),
            )

        for row in request_rows:
            current_user_is_owner = row.get("owner_user_id") == owner_user_id
            other_user_id = (
                str(row.get("requester_user_id") or "")
                if current_user_is_owner
                else str(row.get("owner_user_id") or "")
            )
            if other_user_id not in recipient_ids:
                continue
            signal = signals[other_user_id]
            status = str(row.get("status") or "").lower()
            if status == "pending" and current_user_is_owner:
                self._add_recommendation_reason(
                    signal,
                    code="pending_location_request",
                    label="Asked to receive your location",
                    weight=44,
                )
                signal["needs_action"] = True
                signal["relationship_type"] = (
                    signal.get("relationship_type") or "Pending location request"
                )
            elif status == "pending":
                self._add_recommendation_reason(
                    signal,
                    code="outbound_location_request",
                    label="Waiting on their approval",
                    weight=22,
                )
            elif status == "approved":
                self._add_recommendation_reason(
                    signal,
                    code="approved_location_request",
                    label="Approved location request history",
                    weight=28,
                )
                signal["trusted"] = True
            self._remember_signal_time(signal, row.get("resolved_at"), row.get("requested_at"))

        for row in referral_rows:
            for candidate_field in ("owner_user_id", "referring_user_id", "referred_user_id"):
                candidate_id = str(row.get(candidate_field) or "")
                if candidate_id == owner_user_id or candidate_id not in recipient_ids:
                    continue
                signal = signals[candidate_id]
                self._add_recommendation_reason(
                    signal,
                    code="location_referral_signal",
                    label="Connected through a trusted referral",
                    weight=24,
                )
                signal["trusted"] = True
                signal["relationship_type"] = signal.get("relationship_type") or "Location referral"
                self._remember_signal_time(signal, row.get("resolved_at"), row.get("created_at"))

    def _add_prior_consent_signals(
        self,
        *,
        owner_user_id: str,
        recipient_ids: set[str],
        signals: dict[str, dict[str, Any]],
        rows: list[dict[str, Any]],
    ) -> None:
        for row in rows:
            if row.get("user_id") == owner_user_id:
                other_user_id = str(row.get("agent_id") or "")
            elif row.get("agent_id") == owner_user_id:
                other_user_id = str(row.get("user_id") or "")
            else:
                other_user_id = ""
            if other_user_id not in recipient_ids:
                continue
            action = str(row.get("action") or "").strip().lower()
            if action not in {"consent_granted", "approved", "granted"}:
                continue
            signal = signals[other_user_id]
            self._add_recommendation_reason(
                signal,
                code="prior_consent_relationship",
                label="Prior consent approval",
                weight=26,
            )
            signal["trusted"] = True
            signal["relationship_type"] = (
                signal.get("relationship_type") or "Prior consent relationship"
            )
            self._remember_signal_time(signal, row.get("issued_at"))

    def _add_one_network_signals(
        self,
        *,
        owner_user_id: str,
        recipient_ids: set[str],
        signals: dict[str, dict[str, Any]],
        rows: list[dict[str, Any]],
    ) -> None:
        for row in rows:
            other_user_id = str(row.get("trusted_user_id") or "")
            if other_user_id not in recipient_ids:
                continue
            signal = signals[other_user_id]
            self._add_recommendation_reason(
                signal,
                code="one_network_connection",
                label="Accepted Invite to One",
                weight=42,
            )
            signal["trusted"] = True
            signal["relationship_type"] = signal.get("relationship_type") or "One Network"
            signal["verification_badge"] = signal.get("verification_badge") or "One Network"
            self._remember_signal_time(signal, row.get("updated_at"), row.get("created_at"))

    def _add_mutual_kai_relationship_signals(
        self,
        *,
        owner_user_id: str,
        recipient_ids: set[str],
        signals: dict[str, dict[str, Any]],
        rows: list[dict[str, Any]],
    ) -> None:
        adjacency: dict[str, set[str]] = {}
        latest_by_pair: dict[tuple[str, str], Any] = {}
        for row in rows:
            investor_user_id = str(row.get("investor_user_id") or "")
            ria_user_id = str(row.get("ria_user_id") or "")
            if not investor_user_id or not ria_user_id:
                continue
            adjacency.setdefault(investor_user_id, set()).add(ria_user_id)
            adjacency.setdefault(ria_user_id, set()).add(investor_user_id)
            latest = row.get("updated_at") or row.get("created_at")
            latest_by_pair[(investor_user_id, ria_user_id)] = latest
            latest_by_pair[(ria_user_id, investor_user_id)] = latest

        owner_neighbors = adjacency.get(owner_user_id, set())
        if not owner_neighbors:
            return
        for recipient_id in recipient_ids:
            if recipient_id == owner_user_id:
                continue
            shared_neighbors = owner_neighbors.intersection(adjacency.get(recipient_id, set()))
            if not shared_neighbors:
                continue
            signal = signals[recipient_id]
            self._add_recommendation_reason(
                signal,
                code="mutual_kai_relationship",
                label="Mutual KAI relationship",
                weight=18,
            )
            signal["professional"] = True
            signal["relationship_type"] = signal.get("relationship_type") or "Mutual KAI connection"
            for neighbor_id in shared_neighbors:
                self._remember_signal_time(
                    signal,
                    latest_by_pair.get((owner_user_id, neighbor_id)),
                    latest_by_pair.get((recipient_id, neighbor_id)),
                )

    def _add_professional_network_signals(
        self,
        *,
        owner_user_id: str,
        recipient_ids: set[str],
        signals: dict[str, dict[str, Any]],
        rows: list[dict[str, Any]],
    ) -> None:
        for row in rows:
            if row.get("investor_user_id") == owner_user_id:
                other_user_id = str(row.get("ria_user_id") or "")
                relationship_label = "Advisor relationship"
            else:
                other_user_id = str(row.get("investor_user_id") or "")
                relationship_label = "Investor relationship"
            if other_user_id not in recipient_ids:
                continue
            signal = signals[other_user_id]
            status = str(row.get("status") or "").lower()
            share_status = str(row.get("relationship_share_status") or "").lower()
            if status == "approved" and share_status == "active":
                self._add_recommendation_reason(
                    signal,
                    code="approved_professional_relationship",
                    label="Approved advisor/investor relationship",
                    weight=38,
                )
                signal["trusted"] = True
            else:
                # Defensive fail-closed posture for partially migrated rows.
                continue
            signal["professional"] = True
            signal["relationship_type"] = signal.get("relationship_type") or relationship_label
            if str(row.get("ria_verification_status") or "").lower() in {"verified", "active"}:
                signal["verification_badge"] = signal.get("verification_badge") or "RIA verified"
            self._remember_signal_time(
                signal,
                row.get("relationship_share_granted_at"),
                row.get("consent_granted_at"),
                row.get("updated_at"),
                row.get("created_at"),
            )

    def _add_organization_membership_signals(
        self,
        *,
        owner_user_id: str,
        recipient_ids: set[str],
        signals: dict[str, dict[str, Any]],
        rows: list[dict[str, Any]],
    ) -> None:
        for row in rows:
            peer_user_id = str(row.get("peer_user_id") or "")
            if peer_user_id not in recipient_ids:
                continue
            signal = signals[peer_user_id]
            firm_label = self._safe_recommendation_text(row.get("firm_name"), max_length=48)
            reason_label = f"Same organization: {firm_label}" if firm_label else "Same organization"
            self._add_recommendation_reason(
                signal,
                code="organization_membership",
                label=reason_label,
                weight=20,
            )
            signal["professional"] = True
            signal["relationship_type"] = signal.get("relationship_type") or "Same organization"
            if not signal.get("profile_headline"):
                signal["profile_headline"] = self._safe_recommendation_text(
                    row.get("peer_role_title"),
                    max_length=80,
                )
            self._remember_signal_time(
                signal,
                row.get("peer_membership_updated_at"),
                row.get("owner_membership_updated_at"),
            )

    def _add_marketplace_profile_signals(
        self,
        *,
        owner_user_id: str,
        recipient_ids: set[str],
        signals: dict[str, dict[str, Any]],
        rows: list[dict[str, Any]],
    ) -> None:
        owner_terms: set[str] = set()
        for row in rows:
            if str(row.get("user_id") or "") == owner_user_id:
                owner_terms = {
                    term.lower()
                    for term in self._safe_metadata_terms(row.get("metadata"), max_terms=6)
                }
                break
        for row in rows:
            user_id = str(row.get("user_id") or "")
            if user_id not in recipient_ids:
                continue
            signal = signals[user_id]
            recipient_terms = self._safe_metadata_terms(row.get("metadata"), max_terms=6)
            shared_terms = [term for term in recipient_terms if term.lower() in owner_terms][:2]
            profile_type = str(row.get("profile_type") or "").strip().lower()
            profile_label = (
                "RIA marketplace profile"
                if profile_type == "ria"
                else "Investor marketplace profile"
            )
            self._add_recommendation_reason(
                signal,
                code="marketplace_public_profile",
                label=profile_label,
                weight=24,
            )
            signal["professional"] = True
            signal["relationship_type"] = signal.get("relationship_type") or "Marketplace profile"
            signal["profile_headline"] = signal.get(
                "profile_headline"
            ) or self._safe_recommendation_text(
                row.get("headline") or row.get("strategy_summary"),
                max_length=112,
            )
            signal["verification_badge"] = signal.get(
                "verification_badge"
            ) or self._safe_recommendation_text(
                row.get("verification_badge") or "Marketplace discoverable",
                max_length=48,
            )
            if shared_terms:
                self._add_recommendation_reason(
                    signal,
                    code="shared_marketplace_categories",
                    label=f"Shared marketplace focus: {', '.join(shared_terms)}",
                    weight=18,
                )
            self._remember_signal_time(signal, row.get("updated_at"), row.get("created_at"))

    def _add_persona_signals(
        self,
        *,
        owner_user_id: str,
        recipient_ids: set[str],
        signals: dict[str, dict[str, Any]],
        rows: list[dict[str, Any]],
    ) -> None:
        for row in rows:
            user_id = str(row.get("user_id") or "")
            if user_id not in recipient_ids:
                continue
            persona = str(row.get("last_active_persona") or "").lower()
            if persona not in {"ria", "investor"}:
                continue
            signal = signals[user_id]
            self._add_recommendation_reason(
                signal,
                code=f"{persona}_persona",
                label="KAI advisor persona" if persona == "ria" else "KAI investor persona",
                weight=12,
            )
            signal["professional"] = True
            self._remember_signal_time(signal, row.get("updated_at"))

    def _apply_kai_circle_recommendations(
        self,
        *,
        owner_user_id: str,
        recipients: list[dict[str, Any]],
        preserve_order: bool = False,
    ) -> list[dict[str, Any]]:
        """Annotate recipients with Kai recommendation signals.

        ``preserve_order`` keeps the caller's incoming order instead of
        re-ranking by score. The Location screen wants the ranking -- "who
        should I share with" is exactly a recommendation question. A paged
        directory search does not: its order was decided by SQL, ahead of
        LIMIT, and re-sorting the slice here would reorder rows *within* a page
        while the page boundaries stayed alphabetical. That inconsistency was
        survivable only while the Connect client re-sorted the page itself;
        the moment that client sort was removed, the A-Z index the reader was
        promised became recommendation-score order wearing alphabetical page
        breaks.
        """
        if not recipients:
            return []
        recipient_ids = {str(recipient.get("userId") or "") for recipient in recipients}
        recipient_ids.discard("")
        signals = {recipient_id: self._recommendation_signal() for recipient_id in recipient_ids}

        for recipient in recipients:
            recipient_id = str(recipient.get("userId") or "")
            signal = signals.get(recipient_id)
            if not signal:
                continue
            if recipient.get("canReceiveLocation"):
                self._add_recommendation_reason(
                    signal,
                    code="location_key_ready",
                    label="Ready for location sharing",
                    weight=28,
                )
            else:
                self._add_recommendation_reason(
                    signal,
                    code="recipient_key_missing",
                    label="Needs to open One",
                    weight=4,
                )

        # All 10 of these are independent, unrelated reads keyed only by
        # `owner_user_id` -- nothing here depends on another section's
        # result, so fetching them one cross-continent round trip at a time
        # was pure serialized RTT. This was the single largest contributor
        # to `list_state`'s (and, through it, the consent summary's) query
        # latency: roughly half of the ~23 queries a Location load measured
        # at came from this one enrichment step alone. Each function below
        # keeps its own unchanged row-processing logic; only WHERE the rows
        # come from changed.
        _signal_rows = self._run_batched_read_queries(
            [
                (
                    "one_location_grants",
                    """
                    SELECT owner_user_id, recipient_user_id, status, created_at, updated_at,
                           expires_at, revoked_at
                    FROM one_location_share_grants
                    WHERE owner_user_id = :owner_user_id OR recipient_user_id = :owner_user_id
                    ORDER BY created_at DESC
                    LIMIT 100
                    """,
                    {"owner_user_id": owner_user_id},
                ),
                (
                    "one_location_requests",
                    """
                    SELECT owner_user_id, requester_user_id, referred_by_user_id,
                           CASE
                             WHEN status = 'pending' AND (
                               (expires_at IS NOT NULL AND expires_at <= clock_timestamp())
                               OR (
                                 expires_at IS NULL
                                 AND referred_by_user_id IS NULL
                                 AND requested_at + INTERVAL '24 hours' <= clock_timestamp()
                                 AND NOT EXISTS (
                                   SELECT 1 FROM one_location_referrals referral
                                   WHERE referral.request_id = one_location_access_requests.id
                                 )
                                 AND NOT EXISTS (
                                   SELECT 1 FROM one_location_public_invite_submissions submission
                                   WHERE submission.request_id = one_location_access_requests.id
                                 )
                               )
                             )
                               THEN 'expired'
                             ELSE status
                           END AS status,
                           requested_at, resolved_at
                    FROM one_location_access_requests
                    WHERE owner_user_id = :owner_user_id OR requester_user_id = :owner_user_id
                    ORDER BY requested_at DESC
                    LIMIT 100
                    """,
                    {"owner_user_id": owner_user_id},
                ),
                (
                    "one_location_referrals",
                    """
                    SELECT owner_user_id, referring_user_id, referred_user_id, status,
                           created_at, resolved_at
                    FROM one_location_referrals
                    WHERE owner_user_id = :owner_user_id
                       OR referring_user_id = :owner_user_id
                       OR referred_user_id = :owner_user_id
                    ORDER BY created_at DESC
                    LIMIT 100
                    """,
                    {"owner_user_id": owner_user_id},
                ),
                (
                    "consent_audit",
                    """
                    SELECT user_id, agent_id, action, issued_at
                    FROM consent_audit
                    WHERE (user_id = :owner_user_id OR agent_id = :owner_user_id)
                      AND action <> ALL(:receipt_actions)
                    ORDER BY issued_at DESC
                    LIMIT 100
                    """,
                    {
                        "owner_user_id": owner_user_id,
                        "receipt_actions": sorted(OWNER_RECEIPT_ACTIONS),
                    },
                ),
                (
                    "trusted_connections",
                    """
                    SELECT owner_user_id, trusted_user_id, status, created_at, updated_at
                    FROM trusted_connections
                    WHERE status = 'active'
                      AND owner_user_id = :owner_user_id
                    ORDER BY created_at DESC
                    LIMIT 200
                    """,
                    {"owner_user_id": owner_user_id},
                ),
                (
                    "mutual_kai_relationships",
                    """
                    SELECT rel.investor_user_id, rel.created_at, rel.updated_at,
                           rp.user_id AS ria_user_id
                    FROM advisor_investor_relationships rel
                    JOIN ria_profiles rp ON rp.id = rel.ria_profile_id
                    JOIN relationship_share_grants share
                      ON share.relationship_id = rel.id
                     AND share.grant_key = 'ria_active_picks_feed_v1'
                     AND share.status = 'active'
                     AND share.connection_scope_proposal_id IS NOT NULL
                    JOIN connection_scope_proposals proposal
                      ON proposal.id = share.connection_scope_proposal_id
                     AND proposal.status = 'active'
                     AND proposal.capability_key = 'ria_active_picks_feed_v1'
                    WHERE rel.status = 'approved'
                    ORDER BY COALESCE(rel.updated_at, rel.created_at) DESC
                    LIMIT 500
                    """,
                    {"owner_user_id": owner_user_id},
                ),
                (
                    "advisor_investor_relationships",
                    """
                    SELECT
                      rel.investor_user_id,
                      rel.status,
                      rel.granted_scope,
                      rel.consent_granted_at,
                      rel.created_at,
                      rel.updated_at,
                      rp.user_id AS ria_user_id,
                      rp.display_name AS ria_display_name,
                      rp.verification_status AS ria_verification_status,
                      share.status AS relationship_share_status,
                      share.granted_at AS relationship_share_granted_at
                    FROM advisor_investor_relationships rel
                    JOIN ria_profiles rp ON rp.id = rel.ria_profile_id
                    JOIN relationship_share_grants share
                      ON share.relationship_id = rel.id
                     AND share.grant_key = 'ria_active_picks_feed_v1'
                     AND share.status = 'active'
                     AND share.connection_scope_proposal_id IS NOT NULL
                    JOIN connection_scope_proposals proposal
                      ON proposal.id = share.connection_scope_proposal_id
                     AND proposal.status = 'active'
                     AND proposal.capability_key = 'ria_active_picks_feed_v1'
                    WHERE rel.investor_user_id = :owner_user_id
                       OR rp.user_id = :owner_user_id
                    ORDER BY COALESCE(rel.consent_granted_at, rel.updated_at, rel.created_at) DESC
                    LIMIT 100
                    """,
                    {"owner_user_id": owner_user_id},
                ),
                (
                    "ria_firm_memberships",
                    """
                    SELECT
                      peer_rp.user_id AS peer_user_id,
                      firm.legal_name AS firm_name,
                      peer_membership.role_title AS peer_role_title,
                      owner_membership.updated_at AS owner_membership_updated_at,
                      peer_membership.updated_at AS peer_membership_updated_at
                    FROM ria_profiles owner_rp
                    JOIN ria_firm_memberships owner_membership
                      ON owner_membership.ria_profile_id = owner_rp.id
                     AND owner_membership.membership_status = 'active'
                    JOIN ria_firm_memberships peer_membership
                      ON peer_membership.firm_id = owner_membership.firm_id
                     AND peer_membership.membership_status = 'active'
                    JOIN ria_profiles peer_rp ON peer_rp.id = peer_membership.ria_profile_id
                    JOIN ria_firms firm ON firm.id = owner_membership.firm_id
                    WHERE owner_rp.user_id = :owner_user_id
                      AND peer_rp.user_id <> :owner_user_id
                    ORDER BY COALESCE(peer_membership.updated_at, owner_membership.updated_at) DESC
                    LIMIT 100
                    """,
                    {"owner_user_id": owner_user_id},
                ),
                (
                    "marketplace_public_profiles",
                    """
                    SELECT user_id, profile_type, headline, strategy_summary,
                           verification_badge, metadata, updated_at, created_at
                    FROM marketplace_public_profiles
                    WHERE is_discoverable = TRUE
                    ORDER BY updated_at DESC
                    LIMIT 200
                    """,
                    {"owner_user_id": owner_user_id},
                ),
                (
                    "runtime_persona_state",
                    """
                    SELECT user_id, last_active_persona, updated_at
                    FROM runtime_persona_state
                    WHERE user_id <> :owner_user_id
                    ORDER BY updated_at DESC
                    LIMIT 200
                    """,
                    {"owner_user_id": owner_user_id},
                ),
            ]
        )

        self._add_one_location_history_signals(
            owner_user_id=owner_user_id,
            recipient_ids=recipient_ids,
            signals=signals,
            grant_rows=_signal_rows["one_location_grants"],
            request_rows=_signal_rows["one_location_requests"],
            referral_rows=_signal_rows["one_location_referrals"],
        )
        self._add_prior_consent_signals(
            owner_user_id=owner_user_id,
            recipient_ids=recipient_ids,
            signals=signals,
            rows=_signal_rows["consent_audit"],
        )
        self._add_one_network_signals(
            owner_user_id=owner_user_id,
            recipient_ids=recipient_ids,
            signals=signals,
            rows=_signal_rows["trusted_connections"],
        )
        self._add_mutual_kai_relationship_signals(
            owner_user_id=owner_user_id,
            recipient_ids=recipient_ids,
            signals=signals,
            rows=_signal_rows["mutual_kai_relationships"],
        )
        self._add_professional_network_signals(
            owner_user_id=owner_user_id,
            recipient_ids=recipient_ids,
            signals=signals,
            rows=_signal_rows["advisor_investor_relationships"],
        )
        self._add_organization_membership_signals(
            owner_user_id=owner_user_id,
            recipient_ids=recipient_ids,
            signals=signals,
            rows=_signal_rows["ria_firm_memberships"],
        )
        self._add_marketplace_profile_signals(
            owner_user_id=owner_user_id,
            recipient_ids=recipient_ids,
            signals=signals,
            rows=_signal_rows["marketplace_public_profiles"],
        )
        self._add_persona_signals(
            owner_user_id=owner_user_id,
            recipient_ids=recipient_ids,
            signals=signals,
            rows=_signal_rows["runtime_persona_state"],
        )

        enriched: list[dict[str, Any]] = []
        for recipient in recipients:
            recipient_id = str(recipient.get("userId") or "")
            signal = signals.get(recipient_id) or self._recommendation_signal()
            reasons = sorted(
                signal.get("reasons", {}).values(),
                key=lambda item: (-int(item.get("weight") or 0), str(item.get("code") or "")),
            )[:4]
            score = max(0, min(100, int(signal.get("score") or 0)))
            can_receive = bool(recipient.get("canReceiveLocation"))
            if not can_receive and signal.get("trusted"):
                category = "trusted_circle"
                tier = "setup_needed"
                trust_level = "high"
                category_label = "Trusted Circle"
                summary = "They are connected on One and need to open One before private sharing."
            elif not can_receive and signal.get("professional"):
                category = "professional_network"
                tier = "setup_needed"
                trust_level = "medium"
                category_label = "Professional Network"
                summary = "A KAI network signal matched, but they need to open One before private sharing."
            elif not can_receive:
                category = "needs_setup"
                tier = "setup_needed"
                trust_level = "setup_needed"
                category_label = "Needs setup"
                summary = "Needs to open One before private sharing."
            elif signal.get("needs_action"):
                category = "needs_action"
                tier = "needs_action"
                trust_level = "medium"
                category_label = "Needs action"
                summary = "They are waiting on your location-sharing decision."
            elif signal.get("trusted"):
                category = "trusted_circle"
                tier = "trusted_circle"
                trust_level = "high"
                category_label = "Trusted Circle"
                summary = "Existing trust or sharing history makes this a strong match."
            elif signal.get("professional"):
                category = "professional_network"
                tier = "kai_network"
                trust_level = "medium"
                category_label = "Professional Network"
                summary = "KAI marketplace, advisor, investor, or persona signals matched."
            else:
                category = "location_ready"
                tier = "available"
                trust_level = "new"
                category_label = "Location ready"
                summary = "Verified One member ready for location sharing."

            enriched.append(
                {
                    **recipient,
                    "recommendationScore": score,
                    "recommendationTier": tier,
                    "recommendationCategory": category,
                    "recommendationCategoryLabel": category_label,
                    "recommendationReasons": reasons,
                    "recommendationSummary": summary,
                    "trustLevel": trust_level,
                    "relationshipType": signal.get("relationship_type"),
                    "profileHeadline": signal.get("profile_headline"),
                    "verificationBadge": signal.get("verification_badge")
                    or ("Location ready" if can_receive else None),
                    "lastInteractionAt": _iso(signal.get("last_interaction_at")),
                }
            )

        if not preserve_order:
            enriched.sort(
                key=lambda item: (
                    -int(item.get("recommendationScore") or 0),
                    0 if item.get("canReceiveLocation") else 1,
                    str(item.get("displayName") or "").lower(),
                    str(item.get("userId") or ""),
                )
            )
        for index, recipient in enumerate(enriched, start=1):
            recipient["recommendationRank"] = index
        return enriched

    @staticmethod
    def _grant_payload(row: dict[str, Any] | None) -> dict[str, Any] | None:
        if not row:
            return None
        # Surface the grant's share kind + optional human message so the
        # recipient's in-app notification, bell, and Consent Manager can tell an
        # SOS from a Check-In from a plain share. The kind/message come from the
        # stored grant metadata "reason" marker (never coordinates). When the row
        # was selected without metadata (some callers), default to a plain share.
        metadata = _loads_json(row.get("metadata"))
        reason = metadata.get("reason") if isinstance(metadata, dict) else None
        stored_kind = metadata.get("share_kind") if isinstance(metadata, dict) else None
        duration_mode = str(
            row.get("duration_mode")
            or (metadata.get("duration_mode") if isinstance(metadata, dict) else "")
            or TIMED_LOCATION_SHARE_DURATION_MODE
        )
        share_kind = stored_kind or _classify_share_kind(reason)
        share_message = _visible_share_message(reason)
        share_mode = str(
            row.get("share_mode")
            or (metadata.get("share_mode") if isinstance(metadata, dict) else "")
            or ("static_pin" if share_kind == "pin" else "live")
        )
        precision = (
            str(
                row.get("precision")
                or (metadata.get("precision") if isinstance(metadata, dict) else "")
                or ""
            )
            or None
        )
        starts_at = _iso(row.get("starts_at")) or (
            str(metadata.get("starts_at"))
            if isinstance(metadata, dict) and metadata.get("starts_at")
            else None
        )
        task_label = (
            str(
                row.get("task_label")
                or (metadata.get("task_label") if isinstance(metadata, dict) else "")
                or ""
            )
            or None
        )
        calendar_event_id = (
            str(
                row.get("calendar_event_id")
                or (metadata.get("calendar_event_id") if isinstance(metadata, dict) else "")
                or ""
            )
            or None
        )
        payload = {
            "id": str(row.get("id") or ""),
            "ownerUserId": str(row.get("owner_user_id") or ""),
            "recipientUserId": str(row.get("recipient_user_id") or ""),
            "ownerDisplayName": str(row.get("owner_display_name") or "") or None,
            "ownerPhotoUrl": str(
                row.get("owner_custom_photo_url") or row.get("owner_photo_url") or ""
            )
            or None,
            "ownerMaskedPhone": _mask_phone(row.get("owner_phone_number")),
            "recipientDisplayName": str(row.get("recipient_display_name") or "") or None,
            "recipientPhotoUrl": str(
                row.get("recipient_custom_photo_url") or row.get("recipient_photo_url") or ""
            )
            or None,
            "recipientMaskedPhone": _mask_phone(row.get("recipient_phone_number")),
            "recipientKeyId": str(row.get("recipient_key_id") or ""),
            "status": str(row.get("status") or ""),
            "consentScope": str(row.get("consent_scope") or "cap.location.live.view"),
            "capabilityScopes": _loads_json(row.get("capability_scopes")) or [],
            "durationMode": duration_mode,
            "durationHours": (
                float(duration_hours_raw)
                if (duration_hours_raw := row.get("duration_hours")) is not None
                else None
            ),
            "expiresAt": _iso(row.get("expires_at")),
            "createdAt": _iso(row.get("created_at")),
            "updatedAt": _iso(row.get("updated_at")),
            "revokedAt": _iso(row.get("revoked_at")),
            "latestEnvelopeId": str(row.get("latest_envelope_id") or "") or None,
            "sourceCircleId": str(row.get("source_circle_id") or "") or None,
            "shareKind": share_kind,
            "shareMessage": share_message,
        }
        if share_mode != "live":
            payload["shareMode"] = share_mode
        if precision:
            payload["precision"] = precision
        if starts_at:
            payload["startsAt"] = starts_at
        if task_label:
            payload["taskLabel"] = task_label
        if calendar_event_id:
            payload["calendarEventId"] = calendar_event_id
        return payload

    @staticmethod
    def _envelope_payload(row: dict[str, Any] | None) -> dict[str, Any] | None:
        if not row:
            return None
        return {
            "id": str(row.get("id") or ""),
            "grantId": str(row.get("grant_id") or ""),
            "ownerUserId": str(row.get("owner_user_id") or ""),
            "recipientUserId": str(row.get("recipient_user_id") or ""),
            "recipientKeyId": str(row.get("recipient_key_id") or ""),
            "algorithm": str(row.get("algorithm") or "ECDH-P256-AES256-GCM"),
            "ciphertext": str(row.get("ciphertext") or ""),
            "iv": str(row.get("iv") or ""),
            "senderEphemeralPublicKeyJwk": _loads_json(row.get("sender_ephemeral_public_key_jwk")),
            "capturedAt": _iso(row.get("captured_at")),
            "sourcePlatform": str(row.get("source_platform") or "unknown"),
            "publicationContext": str(row.get("publication_context") or "private_foreground"),
            "createdAt": _iso(row.get("created_at")),
            "metadata": _loads_json(row.get("metadata")) or {},
        }

    @staticmethod
    def _auto_approve_preference_payload(
        row: dict[str, Any] | None,
    ) -> dict[str, Any]:
        enabled = bool((row or {}).get("enabled"))
        scope_kind = str((row or {}).get("scope_kind") or "")
        circle_id = str((row or {}).get("circle_id") or "") or None
        circle_ids = [str(value) for value in ((row or {}).get("circle_ids") or []) if value]
        deadline = (row or {}).get("expires_at") if scope_kind == "timed" else None
        if (
            scope_kind == "timed"
            and deadline
            and deadline > ((row or {}).get("checked_at") or _utcnow())
        ):
            scope_kind = "circles" if circle_ids else "circle" if circle_id else "all_contacts"
        if (
            not enabled
            or scope_kind not in {"all_contacts", "circle", "circles"}
            or (scope_kind == "circle" and not circle_id)
            or (scope_kind == "circles" and not circle_ids)
        ):
            return {
                "enabled": False,
                "scope": None,
                "enabledAt": None,
                "ruleVersion": int((row or {}).get("rule_version") or 0),
                "updatedAt": _iso((row or {}).get("updated_at")),
            }
        scope: dict[str, Any]
        if scope_kind == "circle" and circle_id:
            scope = {"kind": "circle", "circleId": circle_id}
        elif scope_kind == "circles" and circle_ids:
            scope = {"kind": "circles", "circleIds": circle_ids}
        else:
            scope = {"kind": "all_contacts"}
        return {
            "enabled": True,
            "scope": scope,
            "enabledAt": _iso((row or {}).get("enabled_at")),
            **({"expiresAt": _iso(deadline)} if deadline is not None else {}),
            "ruleVersion": int((row or {}).get("rule_version") or 0),
            "updatedAt": _iso((row or {}).get("updated_at")),
        }

    @staticmethod
    def _request_payload(row: dict[str, Any] | None) -> dict[str, Any] | None:
        if not row:
            return None
        # How much time was asked for, and whether the ask is about time on a
        # share that is already running. Every surface that has to say what the
        # request IS -- the owner's approvals list and Approve control, the
        # requester's own people row, the notification copy -- reads these
        # rather than parsing the free-text message, which is why "Requesting
        # more time." used to be the only trace of an extension anywhere.
        extends_grant_id = str(row.get("extends_grant_id") or "") or None
        requested_duration_hours = (
            float(row["requested_duration_hours"])
            if row.get("requested_duration_hours") is not None
            else None
        )
        expires_at = _request_effective_expires_at(row)
        raw_status = str(row.get("status") or "pending")
        status = (
            "expired" if raw_status == "pending" and _request_expiry_has_passed(row) else raw_status
        )
        resolved_at = row.get("resolved_at")
        if status == "expired" and resolved_at is None:
            resolved_at = expires_at
        return {
            "id": str(row.get("id") or ""),
            "ownerUserId": str(row.get("owner_user_id") or ""),
            "requesterUserId": str(row.get("requester_user_id") or ""),
            "requesterDisplayName": str(row.get("requester_display_name") or "") or None,
            "requesterPhotoUrl": str(
                row.get("requester_custom_photo_url") or row.get("requester_photo_url") or ""
            )
            or None,
            "requesterMaskedPhone": _mask_phone(row.get("requester_phone_number")),
            # Populated only by callers that joined the owner's identity (the
            # requester's own outgoing-request view) -- absent, and so None,
            # for list_pending_owner_requests, which never needs to tell the
            # owner who the owner is.
            "ownerDisplayName": str(row.get("owner_display_name") or "") or None,
            "ownerPhotoUrl": str(
                row.get("owner_custom_photo_url") or row.get("owner_photo_url") or ""
            )
            or None,
            "ownerMaskedPhone": _mask_phone(row.get("owner_phone_number")),
            "referredByUserId": str(row.get("referred_by_user_id") or "") or None,
            "status": status,
            "message": str(row.get("message") or "") or None,
            "requestedAt": _iso(row.get("requested_at")),
            "expiresAt": _iso(expires_at),
            "resolvedAt": _iso(resolved_at),
            "approvedGrantId": str(row.get("approved_grant_id") or "") or None,
            "requestedDurationHours": requested_duration_hours,
            "requestedDurationMode": str(row.get("requested_duration_mode") or "") or None,
            "extendsGrantId": extends_grant_id,
            "isExtension": bool(extends_grant_id),
            # The live share's own expiry, joined in by the request reads so a
            # surface can say "3 more hours on top of the 45 minutes left"
            # without a second round trip per row.
            "extendsGrantExpiresAt": _iso(row.get("extends_grant_expires_at")),
            "requestRevision": int(row.get("request_revision") or 1),
        }

    @staticmethod
    def _referral_payload(row: dict[str, Any] | None) -> dict[str, Any] | None:
        if not row:
            return None
        return {
            "id": str(row.get("id") or ""),
            "grantId": str(row.get("grant_id") or ""),
            "ownerUserId": str(row.get("owner_user_id") or ""),
            "referringUserId": str(row.get("referring_user_id") or ""),
            "referredUserId": str(row.get("referred_user_id") or ""),
            "requestId": str(row.get("request_id") or "") or None,
            "status": str(row.get("status") or "pending_owner_approval"),
            "createdAt": _iso(row.get("created_at")),
            "resolvedAt": _iso(row.get("resolved_at")),
        }

    @staticmethod
    def _public_invite_payload(
        row: dict[str, Any] | None, *, public: bool = False
    ) -> dict[str, Any] | None:
        if not row:
            return None
        metadata = _loads_json(row.get("metadata")) or {}
        safe_label = ""
        if isinstance(metadata, dict):
            safe_label = str(metadata.get("owner_safe_label") or "").strip()
        if public:
            payload = {
                "status": str(row.get("status") or "active"),
                "durationHours": float(row.get("duration_hours") or 0),
                "expiresAt": _iso(row.get("expires_at")),
                "ownerLabel": safe_label or PUBLIC_INVITE_DEFAULT_OWNER_LABEL,
            }
            if isinstance(metadata, dict) and isinstance(metadata.get("publicLocation"), dict):
                payload["locationAvailable"] = True
            return payload
        payload = {
            "id": str(row.get("id") or ""),
            "ownerUserId": str(row.get("owner_user_id") or ""),
            "status": str(row.get("status") or "active"),
            "durationHours": float(row.get("duration_hours") or 0),
            "expiresAt": _iso(row.get("expires_at")),
            "createdAt": _iso(row.get("created_at")),
            "updatedAt": _iso(row.get("updated_at")),
            "revokedAt": _iso(row.get("revoked_at")),
        }
        if safe_label:
            payload["ownerLabel"] = safe_label
        if isinstance(metadata, dict):
            link_label = str(metadata.get("link_label") or "").strip()
            intended_audience = str(metadata.get("intended_audience") or "").strip()
            if link_label:
                payload["linkLabel"] = link_label
            if intended_audience:
                payload["intendedAudience"] = intended_audience
        # The owner's own link, handed back on every read.
        #
        # This branch is owner-only -- the `public` branch above is what a
        # recipient sees, and it must never carry the token. For the owner the
        # link is the whole point of the object: without it the product could
        # report "you have a live link" and then have nothing to copy, which is
        # exactly what happened after any reload.
        #
        # Only while the invite can still be used. A revoked or expired row's
        # token no longer resolves, so offering it would hand over a link that
        # 404s.
        if str(row.get("status") or "") == "active":
            token = _public_invite_token_if_derivable(row)
            if token:
                payload["publicUrl"] = _public_invite_url(token, safe_label)
        return payload

    @staticmethod
    def _circle_invite_payload(
        row: dict[str, Any] | None, *, public: bool = False
    ) -> dict[str, Any] | None:
        if not row:
            return None
        metadata = _loads_json(row.get("metadata")) or {}
        safe_label = ""
        if isinstance(metadata, dict):
            safe_label = str(metadata.get("owner_safe_label") or "").strip()
        message = str(row.get("message") or "").strip() or None
        if public:
            payload = {
                "status": str(row.get("status") or "active"),
                "durationHours": float(row.get("duration_hours") or 0),
                "expiresAt": _iso(row.get("expires_at")),
                "ownerLabel": safe_label or PUBLIC_INVITE_DEFAULT_OWNER_LABEL,
            }
            if message:
                payload["message"] = message
            return payload
        payload = {
            "id": str(row.get("id") or ""),
            "ownerUserId": str(row.get("owner_user_id") or ""),
            "status": str(row.get("status") or "active"),
            "durationHours": float(row.get("duration_hours") or 0),
            "expiresAt": _iso(row.get("expires_at")),
            "createdAt": _iso(row.get("created_at")),
            "updatedAt": _iso(row.get("updated_at")),
            "revokedAt": _iso(row.get("revoked_at")),
            "claimedAt": _iso(row.get("claimed_at")),
            "claimedByUserId": str(row.get("claimed_by_user_id") or "") or None,
            "requestId": str(row.get("request_id") or "") or None,
            "message": message,
        }
        if safe_label:
            payload["ownerLabel"] = safe_label
        return payload

    @staticmethod
    def _trusted_connection_as_network_payload(
        row: dict[str, Any] | None,
    ) -> dict[str, Any] | None:
        """Map a trusted_connections edge (owner -> trusted) into the legacy
        networkConnections payload shape the frontend SOS/check-in selectors read.
        userAId is always the owner, userBId the trusted person."""
        if not row:
            return None
        return {
            "id": str(row.get("id") or ""),
            "userAId": str(row.get("owner_user_id") or ""),
            "userBId": str(row.get("trusted_user_id") or ""),
            "inviterUserId": str(row.get("owner_user_id") or ""),
            "inviteeUserId": str(row.get("trusted_user_id") or ""),
            "inviteId": None,
            "status": str(row.get("status") or "active"),
            "connectedAt": _iso(row.get("created_at")),
            "createdAt": _iso(row.get("created_at")),
            "updatedAt": _iso(row.get("updated_at")),
            "revokedAt": _iso(row.get("revoked_at")),
        }

    @staticmethod
    def _public_location_snapshot_payload(value: Any) -> dict[str, Any] | None:
        if value is None:
            return None
        if not isinstance(value, dict):
            raise OneLocationAgentError(
                "LOCATION_PUBLIC_LOCATION_INVALID",
                "Public location links need a valid captured location.",
                status_code=422,
            )
        latitude_raw = value.get("latitude")
        longitude_raw = value.get("longitude")
        if latitude_raw is None or longitude_raw is None:
            raise OneLocationAgentError(
                "LOCATION_PUBLIC_LOCATION_INVALID",
                "Public location links need valid latitude and longitude.",
                status_code=422,
            )
        try:
            latitude = float(latitude_raw)
            longitude = float(longitude_raw)
        except (TypeError, ValueError) as exc:
            raise OneLocationAgentError(
                "LOCATION_PUBLIC_LOCATION_INVALID",
                "Public location links need valid latitude and longitude.",
                status_code=422,
            ) from exc
        if not (-90 <= latitude <= 90) or not (-180 <= longitude <= 180):
            raise OneLocationAgentError(
                "LOCATION_PUBLIC_LOCATION_INVALID",
                "Public location coordinates are outside the valid range.",
                status_code=422,
            )
        accuracy_raw = value.get("accuracyM", value.get("accuracy_m"))
        accuracy_m: float | None = None
        if accuracy_raw is not None:
            try:
                parsed_accuracy = float(accuracy_raw)
                if parsed_accuracy > 0:
                    accuracy_m = round(parsed_accuracy, 2)
            except (TypeError, ValueError):
                accuracy_m = None
        captured_at = _parse_datetime(
            value.get("capturedAt") or value.get("captured_at"),
            field_name="capturedAt",
        )
        return {
            "latitude": round(latitude, 7),
            "longitude": round(longitude, 7),
            "accuracyM": accuracy_m,
            "capturedAt": _iso(captured_at),
            "sourcePlatform": normalize_source_platform(
                value.get("sourcePlatform") or value.get("source_platform")
            ),
        }

    @staticmethod
    def _public_submission_payload(
        row: dict[str, Any] | None, *, public: bool = False
    ) -> dict[str, Any] | None:
        if not row:
            return None
        if public:
            return {
                "status": str(row.get("status") or "pending_identity"),
                "submittedAt": _iso(row.get("submitted_at")),
            }
        return {
            "id": str(row.get("id") or ""),
            "inviteId": str(row.get("invite_id") or ""),
            "ownerUserId": str(row.get("owner_user_id") or ""),
            "visitorDisplayName": str(row.get("visitor_display_name") or ""),
            "visitorMaskedPhone": _mask_phone(row.get("visitor_phone_last4")),
            "matchedUserId": str(row.get("matched_user_id") or "") or None,
            "requestId": str(row.get("request_id") or "") or None,
            "requestStatus": str(row.get("request_status") or "") or None,
            "status": str(row.get("status") or "pending_identity"),
            "message": str(row.get("message") or "") or None,
            "submittedAt": _iso(row.get("submitted_at")),
            "resolvedAt": _iso(row.get("resolved_at")),
        }

    @staticmethod
    def _activity_display_label(
        value: Any,
        *,
        fallback: str = "KAI member",
    ) -> str:
        label = str(value or "").strip()
        return label or fallback

    @classmethod
    def _activity_event_payload(
        cls,
        row: dict[str, Any],
        *,
        user_id: str,
        range_key: str,
    ) -> dict[str, Any] | None:
        event_type = str(row.get("event_type") or "")
        if event_type not in ONE_LOCATION_ACTIVITY_EVENT_TYPES:
            return None
        occurred_at = _parse_datetime(row.get("created_at"), field_name="created_at")
        owner_user_id = str(row.get("owner_user_id") or "")
        owner_label = cls._activity_display_label(
            row.get("owner_display_name"),
            fallback="A trusted person",
        )
        actor_label = cls._activity_display_label(
            row.get("actor_display_name"),
            fallback="KAI member",
        )
        recipient_label = cls._activity_display_label(
            row.get("recipient_display_name"),
            fallback="KAI member",
        )
        visitor_label = cls._activity_display_label(
            row.get("visitor_display_name"),
            fallback="Public request",
        )
        event_id = str(row.get("id") or f"{event_type}:{_iso(occurred_at)}")
        kind = _activity_kind(event_type)
        detail = {
            "share": "Private sharing",
            "request": "Approval workflow",
            "public": "Request link",
        }[kind]

        title = "One Location activity"
        if event_type == "location_share_created":
            title = (
                f"Shared with {recipient_label}"
                if owner_user_id == user_id
                else f"{owner_label} shared with you"
            )
        elif event_type == "location_share_viewed":
            title = (
                f"Viewed by {actor_label}"
                if owner_user_id == user_id
                else f"You viewed {owner_label}'s update"
            )
        elif event_type == "location_share_revoked":
            # The feed lists both lanes together, so an entry that does not say
            # which one ended reads as ambiguous next to a still-live share
            # with the same person.
            revoked_meta = _loads_json(row.get("metadata")) or {}
            revoked_via_sms = str(revoked_meta.get("share_kind") or "").strip().lower() == "sos"
            revoked_by_replacement = str(
                revoked_meta.get("reason") or ""
            ).strip().lower() == "replaced" or bool(
                str(revoked_meta.get("replaced_by_grant_id") or "").strip()
            )
            if revoked_by_replacement:
                if revoked_via_sms:
                    title = (
                        f"SMS share updated with {recipient_label}"
                        if owner_user_id == user_id
                        else f"{owner_label} updated SMS location sharing"
                    )
                else:
                    title = (
                        f"Location share updated with {recipient_label}"
                        if owner_user_id == user_id
                        else f"{owner_label} updated location sharing"
                    )
            elif revoked_via_sms:
                title = (
                    f"SMS sharing stopped with {recipient_label}"
                    if owner_user_id == user_id
                    else f"{owner_label} stopped SMS location sharing"
                )
            else:
                title = (
                    f"Sharing stopped with {recipient_label}"
                    if owner_user_id == user_id
                    else f"{owner_label} stopped sharing"
                )
        elif event_type == "location_share_expired":
            title = (
                f"Share expired for {recipient_label}"
                if owner_user_id == user_id
                else f"{owner_label}'s share expired"
            )
        elif event_type == "location_access_request":
            title = (
                f"Request from {actor_label}"
                if owner_user_id == user_id
                else f"Request sent to {owner_label}"
            )
        elif event_type == "location_access_approved":
            title = (
                f"Approved request for {recipient_label}"
                if owner_user_id == user_id
                else f"{owner_label} approved your request"
            )
        elif event_type == "location_access_denied":
            title = (
                f"Denied request from {recipient_label or actor_label}"
                if owner_user_id == user_id
                else f"{owner_label} denied your request"
            )
        elif event_type == "location_access_request_withdrawn":
            title = (
                f"{actor_label} took back their request"
                if owner_user_id == user_id
                else f"You took back your request to {owner_label}"
            )
        elif event_type == "location_referral_invite":
            title = f"Referral added for {recipient_label}"
        elif event_type == "location_public_invite_created":
            title = "Request link created"
        elif event_type == "location_public_invite_revoked":
            title = "Request link closed"
        elif event_type == "location_public_invite_submitted":
            title = f"Response from {visitor_label}"
        elif event_type == "location_circle_invite_created":
            title = "Invite to One created"
        elif event_type == "location_circle_invite_claimed":
            title = (
                f"{actor_label} accepted your Invite to One"
                if owner_user_id == user_id
                else f"You joined {owner_label} on One"
            )
        elif event_type == "location_circle_invite_revoked":
            title = "Invite to One closed"
        elif event_type == "location_one_network_joined":
            title = (
                f"{actor_label} joined your One Network"
                if owner_user_id == user_id
                else f"You joined {owner_label}'s One Network"
            )

        return {
            "id": event_id,
            "kind": kind,
            "eventType": event_type,
            "occurredAt": _iso(occurred_at),
            "bucketKey": _activity_bucket_key(occurred_at, range_key),
            "bucketLabel": _activity_bucket_label(occurred_at, range_key),
            "title": title,
            "detail": f"{detail} - {format_activity_time(occurred_at)}",
        }

    def list_activity(
        self,
        *,
        user_id: str,
        range_key: str = "30d",
        limit: int = 40,
    ) -> dict[str, Any]:
        if not user_id:
            raise OneLocationAgentError(
                "LOCATION_AUTH_REQUIRED", "A user is required.", status_code=401
            )
        normalized_range = range_key if range_key in {"7d", "30d", "90d", "all"} else "30d"
        since_at = _activity_since(normalized_range)
        bounded_limit = max(1, min(int(limit or 40), 100))
        rows = self._execute_many(
            """
            SELECT
              e.id,
              e.owner_user_id,
              e.actor_user_id,
              e.recipient_user_id,
              e.event_type,
              e.metadata,
              e.created_at,
              owner.display_name AS owner_display_name,
              actor.display_name AS actor_display_name,
              recipient.display_name AS recipient_display_name,
              submission.visitor_display_name AS visitor_display_name
            FROM one_location_events e
            LEFT JOIN actor_identity_cache owner ON owner.user_id = e.owner_user_id
            LEFT JOIN actor_identity_cache actor ON actor.user_id = e.actor_user_id
            LEFT JOIN actor_identity_cache recipient ON recipient.user_id = e.recipient_user_id
            LEFT JOIN one_location_public_invite_submissions submission
              ON submission.id::text = e.metadata->>'submission_id'
            WHERE e.event_type = ANY(:event_types)
              AND (:since_at IS NULL OR e.created_at >= :since_at)
              AND (
                e.owner_user_id = :user_id
                OR e.actor_user_id = :user_id
                OR e.recipient_user_id = :user_id
              )
            ORDER BY e.created_at DESC
            LIMIT :limit
            """,
            {
                "user_id": user_id,
                "since_at": since_at,
                "limit": bounded_limit,
                "event_types": sorted(ONE_LOCATION_ACTIVITY_EVENT_TYPES),
            },
        )
        active_row = (
            self._execute_one(
                """
            SELECT COUNT(*)::int AS active_share_count
            FROM one_location_share_grants
            WHERE owner_user_id = :user_id
              AND status = 'active'
            """,
                {"user_id": user_id},
            )
            or {}
        )

        events = [
            payload
            for row in rows
            if (
                payload := self._activity_event_payload(
                    row,
                    user_id=user_id,
                    range_key=normalized_range,
                )
            )
        ]
        bucket_map: dict[str, dict[str, Any]] = {}
        for event in events:
            key = str(event["bucketKey"])
            bucket = bucket_map.setdefault(
                key,
                {
                    "key": key,
                    "label": event["bucketLabel"],
                    "shares": 0,
                    "requests": 0,
                    "views": 0,
                    "publicActivity": 0,
                    "total": 0,
                },
            )
            event_type = str(event.get("eventType") or "")
            if event["kind"] == "share":
                bucket["shares"] += 1
            if event["kind"] == "request":
                bucket["requests"] += 1
            if event_type == "location_share_viewed":
                bucket["views"] += 1
            if event["kind"] == "public":
                bucket["publicActivity"] += 1
            bucket["total"] += 1

        shared_with = {
            str(row.get("recipient_user_id") or "")
            for row in rows
            if str(row.get("event_type") or "") == "location_share_created"
            and str(row.get("owner_user_id") or "") == user_id
            and str(row.get("recipient_user_id") or "")
        }
        summary = {
            "sharedWithCount": len(shared_with),
            "activeShareCount": int(active_row.get("active_share_count") or 0),
            "requestsReceivedCount": sum(
                1
                for row in rows
                if str(row.get("event_type") or "") == "location_access_request"
                and str(row.get("owner_user_id") or "") == user_id
            ),
            "requestsSentCount": sum(
                1
                for row in rows
                if str(row.get("event_type") or "") == "location_access_request"
                and str(row.get("actor_user_id") or "") == user_id
                and str(row.get("owner_user_id") or "") != user_id
            ),
            "viewsCount": sum(
                1 for row in rows if str(row.get("event_type") or "") == "location_share_viewed"
            ),
            "publicLinkCount": sum(
                1
                for row in rows
                if str(row.get("event_type") or "") == "location_public_invite_created"
                and str(row.get("owner_user_id") or "") == user_id
            ),
            "publicResponseCount": sum(
                1
                for row in rows
                if str(row.get("event_type") or "") == "location_public_invite_submitted"
                and str(row.get("owner_user_id") or "") == user_id
            ),
            "totalEvents": len(events),
        }

        return {
            "range": normalized_range,
            "summary": summary,
            "buckets": [bucket_map[key] for key in sorted(bucket_map.keys())][-8:],
            "events": events[:bounded_limit],
        }

    def _expire_stale_grants(self, user_id: str | None) -> None:
        retention_cutoff = _utcnow() - timedelta(hours=LOCATION_TERMINAL_RETENTION_HOURS)
        notifications: list[dict[str, Any]] = []
        with self._event_bound_writer():
            expired = self._execute_many(
                """
                WITH stale AS (
                  SELECT id
                  FROM one_location_share_grants
                  WHERE status = 'active'
                    AND expires_at <= NOW()
                    AND (
                      :user_id IS NULL
                      OR owner_user_id = :user_id
                      OR recipient_user_id = :user_id
                    )
                  ORDER BY expires_at
                  LIMIT 500
                  FOR UPDATE SKIP LOCKED
                )
                UPDATE one_location_share_grants AS target_grant
                SET status = 'expired', updated_at = NOW()
                FROM stale
                WHERE target_grant.id = stale.id
                RETURNING
              target_grant.id,
              target_grant.owner_user_id,
              target_grant.recipient_user_id,
              target_grant.expires_at,
              -- The lane this grant belonged to. Without it the expiry event
              -- cannot say WHICH share ran out, and an emergency reads as an
              -- ordinary share reaching its timer.
              COALESCE(target_grant.metadata ->> 'share_kind', '') AS share_kind
                """,
                {"user_id": user_id},
            )
            for row in expired:
                grant_id = str(row.get("id") or "") or None
                owner_user_id = str(row.get("owner_user_id") or "")
                recipient_user_id = str(row.get("recipient_user_id") or "")
                expires_at = _parse_datetime(row.get("expires_at"), field_name="expires_at")
                if expires_at <= retention_cutoff:
                    continue
                owner_label = _identity_notification_label(self._identity_row(owner_user_id))
                recipient_label = _identity_notification_label(
                    self._identity_row(recipient_user_id)
                )
                self._insert_event(
                    owner_user_id=owner_user_id,
                    actor_user_id=None,
                    recipient_user_id=recipient_user_id or None,
                    grant_id=grant_id,
                    event_type="location_share_expired",
                    metadata={
                        "reason": "expires_at",
                        "counterpart_label": recipient_label,
                        # Same discriminator the revoke event already carries.
                        # Omitting it here is what made an emergency share that
                        # simply ran out of time report itself as an ordinary
                        # share ending -- on the Feed, and for BOTH parties,
                        # because the recipient's row is a copy of this metadata.
                        "share_kind": str(row.get("share_kind") or "").strip().lower()
                        or "standard",
                    },
                    required=True,
                )
                if grant_id and recipient_user_id:
                    notifications.append(
                        {
                            "user_id": recipient_user_id,
                            "notification_type": "location_share_expired",
                            "title": "Location access expired",
                            "body": "A location share reached its expiry time.",
                            "notification_tag": f"one-location-expired:{grant_id}",
                            "request_url": _one_location_url(grantId=grant_id, section="shared"),
                            "data": {
                                "grant_id": grant_id,
                                "owner_user_id": owner_user_id,
                                "owner_display_label": owner_label,
                            },
                        }
                    )
        for notification in notifications:
            self._send_metadata_notification(**notification)

    def _repair_legacy_direct_request_deadlines(
        self, user_id: str | None, *, requester_user_id: str | None = None
    ) -> None:
        """Adopt direct asks written by an older revision during rollout.

        Release migrations run before the new backend is fully promoted. An
        old replica can therefore insert a NULL-expiry direct request after the
        one-time backfill. Parent rows distinguish the intentional NULLs used
        by public-link/referral workflows; only unlinked rows are repaired.
        """

        self._execute_many(
            """
            WITH repair_clock AS (
              SELECT clock_timestamp() AS observed_at
            )
            UPDATE one_location_access_requests AS legacy_request
            SET expires_at = legacy_request.requested_at
                + (:hours * INTERVAL '1 hour'),
                status = CASE
                  WHEN legacy_request.requested_at
                    + (:hours * INTERVAL '1 hour') <= repair_clock.observed_at
                    THEN 'expired'
                  ELSE legacy_request.status
                END,
                resolved_at = CASE
                  WHEN legacy_request.requested_at
                    + (:hours * INTERVAL '1 hour') <= repair_clock.observed_at
                    THEN COALESCE(
                      legacy_request.resolved_at,
                      legacy_request.requested_at + (:hours * INTERVAL '1 hour')
                    )
                  ELSE legacy_request.resolved_at
                END
            FROM repair_clock
            WHERE legacy_request.status = 'pending'
              AND legacy_request.expires_at IS NULL
              AND legacy_request.referred_by_user_id IS NULL
              AND (
                CAST(:requester_user_id AS TEXT) IS NULL
                OR (legacy_request.owner_user_id = :user_id
                    AND legacy_request.requester_user_id = :requester_user_id)
              )
              AND NOT EXISTS (
                SELECT 1 FROM public.account_deletion_tombstones tombstone
                WHERE tombstone.user_id_hash IN (
                  'sha256:' || encode(digest(BTRIM(legacy_request.owner_user_id), 'sha256'), 'hex'),
                  'sha256:' || encode(digest(BTRIM(legacy_request.requester_user_id), 'sha256'), 'hex')
                )
              )
              AND (
                :user_id IS NULL
                OR legacy_request.owner_user_id = :user_id
                OR legacy_request.requester_user_id = :user_id
              )
              AND NOT EXISTS (
                SELECT 1
                FROM one_location_referrals AS referral
                WHERE referral.request_id = legacy_request.id
              )
              AND NOT EXISTS (
                SELECT 1
                FROM one_location_public_invite_submissions AS submission
                WHERE submission.request_id = legacy_request.id
              )
            RETURNING legacy_request.id
            """,
            {
                "hours": LOCATION_REQUEST_EXPIRY_HOURS,
                "user_id": user_id,
                "requester_user_id": requester_user_id,
            },
        )

    def _expire_stale_requests(self, user_id: str | None) -> None:
        """Settle direct asks whose one-day answer window has ended.

        Reads and action mutations also enforce ``expires_at`` immediately, so
        scheduler lag can never widen consent. This bounded transition exists
        to keep persistence and terminal-retention cleanup in step with that
        effective state. NULL-expiry linked workflows are deliberately outside
        this policy.
        """

        self._repair_legacy_direct_request_deadlines(user_id)
        self._execute_many(
            """
            WITH stale AS (
              SELECT id
              FROM one_location_access_requests
              WHERE status = 'pending'
                AND expires_at IS NOT NULL
                AND expires_at <= clock_timestamp()
                AND (
                  :user_id IS NULL
                  OR owner_user_id = :user_id
                  OR requester_user_id = :user_id
                )
              ORDER BY expires_at
              LIMIT 500
              FOR UPDATE SKIP LOCKED
            )
            UPDATE one_location_access_requests AS target_request
            SET status = 'expired',
                resolved_at = COALESCE(target_request.resolved_at, target_request.expires_at)
            FROM stale
            WHERE target_request.id = stale.id
            RETURNING target_request.id
            """,
            {"user_id": user_id},
        )

    def _purge_terminal_work(
        self,
        *,
        user_id: str | None = None,
        older_than_hours: float = LOCATION_TERMINAL_RETENTION_HOURS,
    ) -> dict[str, Any]:
        hours = max(1.0, min(float(older_than_hours or LOCATION_TERMINAL_RETENTION_HOURS), 168.0))
        row = (
            self._execute_one(
                with_cleared_feed_receipts("""
            WITH stale_grants AS (
              SELECT id
              FROM one_location_share_grants
              WHERE ((
                  status = 'expired'
                  AND expires_at <= NOW() - (:hours * INTERVAL '1 hour')
                )
                OR (
                  status = 'revoked'
                  AND COALESCE(revoked_at, updated_at, expires_at, created_at)
                    <= NOW() - (:hours * INTERVAL '1 hour')
                ))
                AND (
                  :user_id IS NULL
                  OR owner_user_id = :user_id
                  OR recipient_user_id = :user_id
                )
              LIMIT 500
            ),
            stale_requests AS (
              SELECT id
              FROM one_location_access_requests
              WHERE ((
                  status IN ('approved', 'denied', 'cancelled')
                  AND COALESCE(resolved_at, requested_at)
                    <= NOW() - (:hours * INTERVAL '1 hour')
                )
                OR (
                  status = 'expired'
                  AND COALESCE(resolved_at, expires_at, requested_at)
                    <= NOW() - (:expired_request_hours * INTERVAL '1 hour')
                )
                OR approved_grant_id IN (SELECT id FROM stale_grants))
                AND (NOT (COALESCE(metadata,'{}'::jsonb) ? 'command_operations')
                     OR COALESCE(resolved_at, expires_at, requested_at) <= NOW()-INTERVAL '24 hours')
                AND (
                  :user_id IS NULL
                  OR owner_user_id = :user_id
                  OR requester_user_id = :user_id
                  OR referred_by_user_id = :user_id
                )
              LIMIT 500
            ),
            stale_referrals AS (
              SELECT id
              FROM one_location_referrals
              WHERE ((
                  status IN ('approved', 'denied', 'cancelled')
                  AND COALESCE(resolved_at, created_at)
                    <= NOW() - (:hours * INTERVAL '1 hour')
                )
                OR grant_id IN (SELECT id FROM stale_grants)
                OR request_id IN (SELECT id FROM stale_requests))
                AND (
                  :user_id IS NULL
                  OR owner_user_id = :user_id
                  OR referring_user_id = :user_id
                  OR referred_user_id = :user_id
                )
              LIMIT 500
            ),
            stale_public_invites AS (
              SELECT id
              FROM one_location_public_invites
              WHERE ((
                  status = 'expired'
                  AND expires_at <= NOW() - (:hours * INTERVAL '1 hour')
                )
                OR (
                  status = 'revoked'
                  AND COALESCE(revoked_at, updated_at, expires_at, created_at)
                    <= NOW() - (:hours * INTERVAL '1 hour')
                ))
                AND (
                  :user_id IS NULL
                  OR owner_user_id = :user_id
                )
              LIMIT 500
            ),
            stale_public_submissions AS (
              SELECT id
              FROM one_location_public_invite_submissions
              WHERE ((
                  status IN ('approved', 'denied', 'cancelled')
                  AND COALESCE(resolved_at, submitted_at)
                    <= NOW() - (:hours * INTERVAL '1 hour')
                )
                OR invite_id IN (SELECT id FROM stale_public_invites)
                OR request_id IN (SELECT id FROM stale_requests))
                AND (
                  :user_id IS NULL
                  OR owner_user_id = :user_id
                  OR matched_user_id = :user_id
                )
              LIMIT 500
            ),
            stale_circle_invites AS (
              SELECT id
              FROM one_location_circle_invites
              WHERE (
                (
                  status IN ('claimed', 'expired')
                  AND COALESCE(claimed_at, updated_at, expires_at, created_at)
                    <= NOW() - (:hours * INTERVAL '1 hour')
                )
                OR (
                  status = 'revoked'
                  AND COALESCE(revoked_at, updated_at, expires_at, created_at)
                    <= NOW() - (:hours * INTERVAL '1 hour')
                )
              )
              AND (
                :user_id IS NULL
                OR owner_user_id = :user_id
                OR claimed_by_user_id = :user_id
              )
              LIMIT 500
            ),
            stale_named_circle_codes AS (
              SELECT id
              FROM one_location_circle_invite_codes
              WHERE (
                (
                  status IN ('expired', 'revoked')
                  AND COALESCE(revoked_at, updated_at, expires_at, created_at)
                    <= NOW() - (:hours * INTERVAL '1 hour')
                )
                OR (
                  status = 'active'
                  AND expires_at <= NOW() - (:hours * INTERVAL '1 hour')
                )
              )
              AND (
                :user_id IS NULL
                OR created_by_user_id = :user_id
              )
              LIMIT 500
            ),
            expired_named_circle_member_invite_candidates AS (
              SELECT invite.id
              FROM one_location_circle_member_invites invite
              WHERE invite.status = 'pending'
                AND invite.expires_at <= NOW()
                AND (
                  :user_id IS NULL
                  OR invite.inviter_user_id = :user_id
                  OR invite.invitee_user_id = :user_id
                )
              ORDER BY invite.expires_at, invite.id
              LIMIT 500
              FOR UPDATE SKIP LOCKED
            ),
            expired_named_circle_member_invites AS (
              UPDATE one_location_circle_member_invites invite
              SET status = 'expired',
                  updated_at = NOW()
              FROM expired_named_circle_member_invite_candidates candidate
              WHERE invite.id = candidate.id
              RETURNING invite.id
            ),
            stale_named_circle_member_invites AS (
              SELECT invite.id
              FROM one_location_circle_member_invites invite
              WHERE invite.status IN (
                  'accepted',
                  'declined',
                  'cancelled',
                  'expired'
                )
                AND COALESCE(
                  invite.responded_at,
                  invite.cancelled_at,
                  invite.updated_at,
                  invite.expires_at,
                  invite.created_at
                ) <= NOW() - (:hours * INTERVAL '1 hour')
                AND (
                  :user_id IS NULL
                  OR invite.inviter_user_id = :user_id
                  OR invite.invitee_user_id = :user_id
                )
                AND (SELECT COUNT(*) FROM expired_named_circle_member_invites) >= 0
              LIMIT 500
            ),
            deleted_events AS (
              DELETE FROM one_location_events e
              WHERE e.grant_id IN (SELECT id FROM stale_grants)
                 OR e.request_id IN (SELECT id FROM stale_requests)
                 OR e.referral_id IN (SELECT id FROM stale_referrals)
                 OR (
                   e.event_type IN (
                     'location_public_invite_created',
                     'location_public_invite_revoked',
                     'location_public_invite_submitted'
                   )
                   AND (
                     e.metadata->>'invite_id' IN (
                       SELECT id::text FROM stale_public_invites
                     )
                     OR e.metadata->>'submission_id' IN (
                       SELECT id::text FROM stale_public_submissions
                     )
                   )
                 )
                 OR (
                   e.event_type IN (
                     'location_circle_invite_created',
                     'location_circle_invite_claimed',
                     'location_circle_invite_revoked',
                     'location_one_network_joined'
                   )
                   AND e.metadata->>'invite_id' IN (
                     SELECT id::text FROM stale_circle_invites
                   )
                 )
              RETURNING id
            ),
            deleted_public_submissions AS (
              DELETE FROM one_location_public_invite_submissions s
              WHERE s.id IN (SELECT id FROM stale_public_submissions)
                AND (SELECT COUNT(*) FROM deleted_events) >= 0
              RETURNING id
            ),
            deleted_envelopes AS (
              DELETE FROM one_location_envelopes e
              WHERE e.grant_id IN (SELECT id FROM stale_grants)
                AND (SELECT COUNT(*) FROM deleted_public_submissions) >= 0
              RETURNING id
            ),
            deleted_referrals AS (
              DELETE FROM one_location_referrals r
              WHERE (
                  r.id IN (SELECT id FROM stale_referrals)
                  OR r.grant_id IN (SELECT id FROM stale_grants)
                  OR r.request_id IN (SELECT id FROM stale_requests)
                )
                AND (SELECT COUNT(*) FROM deleted_envelopes) >= 0
              RETURNING id
            ),
            deleted_requests AS (
              DELETE FROM one_location_access_requests req
              WHERE req.id IN (SELECT id FROM stale_requests)
                AND (SELECT COUNT(*) FROM deleted_referrals) >= 0
              RETURNING id
            ),
            feed_clear_candidates AS (
              SELECT g.id AS grant_id, g.recipient_user_id, g.recipient_cleared_at AS cleared_at
              FROM one_location_share_grants g
              WHERE g.id IN (SELECT id FROM stale_grants)
                AND g.recipient_cleared_at IS NOT NULL
            ),
            hidden_cleared_receipts AS (__CLEARED_FEED_RECEIPTS__),
            deleted_grants AS (
              DELETE FROM one_location_share_grants g
              WHERE g.id IN (SELECT id FROM stale_grants)
                AND (SELECT COUNT(*) FROM deleted_requests) >= 0
                AND (SELECT COUNT(*) FROM hidden_cleared_receipts) >= 0
              RETURNING id
            ),
            deleted_public_invites AS (
              DELETE FROM one_location_public_invites i
              WHERE i.id IN (SELECT id FROM stale_public_invites)
                AND (SELECT COUNT(*) FROM deleted_grants) >= 0
              RETURNING id
            ),
            deleted_circle_invites AS (
              DELETE FROM one_location_circle_invites i
              WHERE i.id IN (SELECT id FROM stale_circle_invites)
                AND (SELECT COUNT(*) FROM deleted_public_invites) >= 0
              RETURNING id
            ),
            deleted_named_circle_codes AS (
              DELETE FROM one_location_circle_invite_codes code
              WHERE code.id IN (SELECT id FROM stale_named_circle_codes)
                AND (SELECT COUNT(*) FROM deleted_circle_invites) >= 0
              RETURNING id
            ),
            deleted_named_circle_member_invites AS (
              DELETE FROM one_location_circle_member_invites invite
              WHERE invite.id IN (
                  SELECT id FROM stale_named_circle_member_invites
                )
                AND (SELECT COUNT(*) FROM deleted_named_circle_codes) >= 0
              RETURNING id
            )
            SELECT
              (SELECT COUNT(*) FROM deleted_grants) AS deleted_grants,
              (SELECT COUNT(*) FROM deleted_envelopes) AS deleted_envelopes,
              (SELECT COUNT(*) FROM deleted_requests) AS deleted_requests,
              (SELECT COUNT(*) FROM deleted_referrals) AS deleted_referrals,
              (SELECT COUNT(*) FROM deleted_public_invites) AS deleted_public_invites,
              (SELECT COUNT(*) FROM deleted_circle_invites) AS deleted_circle_invites,
              (SELECT COUNT(*) FROM deleted_named_circle_codes) AS deleted_named_circle_codes,
              (SELECT COUNT(*) FROM deleted_named_circle_member_invites)
                AS deleted_named_circle_member_invites,
              (SELECT COUNT(*) FROM deleted_public_submissions) AS deleted_public_submissions,
              (SELECT COUNT(*) FROM deleted_events) AS deleted_events
            """),
                {
                    "user_id": user_id,
                    "hours": hours,
                    "expired_request_hours": LOCATION_EXPIRED_REQUEST_RETENTION_HOURS,
                },
            )
            or {}
        )
        return {
            "deleted_grants": int(row.get("deleted_grants") or 0),
            "deleted_envelopes": int(row.get("deleted_envelopes") or 0),
            "deleted_requests": int(row.get("deleted_requests") or 0),
            "deleted_referrals": int(row.get("deleted_referrals") or 0),
            "deleted_public_invites": int(row.get("deleted_public_invites") or 0),
            "deleted_circle_invites": int(row.get("deleted_circle_invites") or 0),
            "deleted_named_circle_codes": int(row.get("deleted_named_circle_codes") or 0),
            "deleted_named_circle_member_invites": int(
                row.get("deleted_named_circle_member_invites") or 0
            ),
            "deleted_public_submissions": int(row.get("deleted_public_submissions") or 0),
            "deleted_events": int(row.get("deleted_events") or 0),
            "retention_hours": hours,
        }

    def purge_terminal_work(
        self, *, older_than_hours: float = LOCATION_TERMINAL_RETENTION_HOURS
    ) -> dict[str, Any]:
        self._expire_stale_requests(None)
        self._expire_stale_grants(None)
        return self._purge_terminal_work(user_id=None, older_than_hours=older_than_hours)

    def register_recipient_key(
        self,
        *,
        user_id: str,
        public_key_jwk: dict[str, Any],
        key_id: str | None = None,
        algorithm: str = "ECDH-P256-AES256-GCM",
        encrypted_private_key_jwk: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        if not user_id:
            raise OneLocationAgentError(
                "LOCATION_AUTH_REQUIRED", "A user is required.", status_code=401
            )
        if not isinstance(public_key_jwk, dict) or not public_key_jwk.get("kty"):
            raise OneLocationAgentError(
                "LOCATION_RECIPIENT_KEY_INVALID",
                "Recipient public key material is required.",
                status_code=422,
            )
        normalized_key_id = (key_id or _fingerprint_public_key(public_key_jwk)).strip()
        if len(normalized_key_id) < 8:
            raise OneLocationAgentError(
                "LOCATION_RECIPIENT_KEY_INVALID",
                "Recipient key id is too short.",
                status_code=422,
            )
        fingerprint = _fingerprint_public_key(public_key_jwk)
        # Opaque client-encrypted (vault-key) private key blob, stored verbatim so
        # every device the user signs into can recover the SAME keypair. COALESCE on
        # update so a device that only re-registers the public key doesn't wipe an
        # existing blob.
        encrypted_private_key_json = (
            json.dumps(encrypted_private_key_jwk, sort_keys=True, separators=(",", ":"))
            if isinstance(encrypted_private_key_jwk, dict)
            else None
        )
        mutation_sql = """
            WITH prior_key_state AS MATERIALIZED (
              SELECT EXISTS (
                SELECT 1 FROM one_location_recipient_keys
                WHERE user_id = :user_id AND key_id = :key_id
                  AND public_key_fingerprint = :fingerprint
                  AND algorithm = :algorithm AND status = 'active'
              ) AS unchanged
            ), key_id_compatibility AS MATERIALIZED (
              SELECT (
                NOT EXISTS (
                  SELECT 1
                  FROM one_location_recipient_keys
                  WHERE user_id = :user_id
                    AND key_id = :key_id
                )
                OR EXISTS (
                  SELECT 1
                  FROM one_location_recipient_keys
                  WHERE user_id = :user_id
                    AND key_id = :key_id
                    AND public_key_fingerprint = :fingerprint
                )
              ) AS compatible
            ),
            rotated_keys AS (
              UPDATE one_location_recipient_keys
              SET status = 'rotated', updated_at = NOW()
              WHERE user_id = :user_id
                AND key_id <> :key_id
                AND status = 'active'
                AND (SELECT compatible FROM key_id_compatibility)
              RETURNING key_id
            ),
            revoked_grants AS (
              UPDATE one_location_share_grants
              SET status = 'revoked', revoked_at = NOW(), updated_at = NOW()
              WHERE recipient_user_id = :user_id
                AND recipient_key_id <> :key_id
                AND status = 'active'
                AND (SELECT compatible FROM key_id_compatibility)
              RETURNING id, owner_user_id, recipient_user_id
            ),
            upserted_key AS (
              INSERT INTO one_location_recipient_keys (
                user_id, key_id, public_key_jwk, public_key_fingerprint, algorithm,
                status, created_at, updated_at, metadata, encrypted_private_key_jwk
              )
              SELECT
                :user_id, :key_id, CAST(:public_key_jwk AS JSONB), :fingerprint,
                :algorithm, 'active', NOW(), NOW(), '{}'::jsonb,
                CAST(:encrypted_private_key_jwk AS JSONB)
              FROM key_id_compatibility
              WHERE compatible
              ON CONFLICT (user_id, key_id) DO UPDATE SET
                public_key_jwk = EXCLUDED.public_key_jwk,
                public_key_fingerprint = EXCLUDED.public_key_fingerprint,
                algorithm = EXCLUDED.algorithm,
                status = 'active',
                revoked_at = NULL,
                updated_at = NOW(),
                encrypted_private_key_jwk = COALESCE(
                  EXCLUDED.encrypted_private_key_jwk,
                  one_location_recipient_keys.encrypted_private_key_jwk
                )
              RETURNING
                user_id, key_id, public_key_jwk, algorithm,
                created_at AS key_created_at, TRUE AS phone_verified
            ),
            revoked_grant_events AS (
              INSERT INTO one_location_events (
                owner_user_id, actor_user_id, recipient_user_id, grant_id,
                event_type, metadata, created_at
              )
              SELECT
                g.owner_user_id, :user_id, g.recipient_user_id, g.id,
                'location_share_revoked',
                jsonb_build_object(
                  'reason', 'recipient_key_rotated',
                  'counterpart_label', COALESCE(
                    NULLIF(
                      (SELECT display_name FROM actor_identity_cache WHERE user_id = :user_id),
                      ''
                    ),
                    'A trusted person'
                  )
                ),
                NOW()
              FROM revoked_grants g
              RETURNING id
            ),
            registered_key_event AS (
              INSERT INTO one_location_events (
                owner_user_id, actor_user_id, recipient_user_id,
                event_type, metadata, created_at
              )
              SELECT
                k.user_id, k.user_id, k.user_id,
                'location_recipient_key_registered',
                jsonb_build_object(
                  'key_id', k.key_id,
                  'algorithm', k.algorithm,
                  'rotated_key_count', (SELECT COUNT(*) FROM rotated_keys),
                  'revoked_grant_count', (SELECT COUNT(*) FROM revoked_grants)
                ),
                NOW()
              FROM upserted_key k
              RETURNING id
            )
            SELECT k.*, (
              NOT prior.unchanged
              OR EXISTS (SELECT 1 FROM rotated_keys)
              OR EXISTS (SELECT 1 FROM revoked_grants)
            ) AS recipient_metadata_changed
            FROM upserted_key k
            CROSS JOIN prior_key_state prior
            CROSS JOIN (SELECT COUNT(*) FROM revoked_grant_events) revoked_event_barrier
            CROSS JOIN (SELECT COUNT(*) FROM registered_key_event) registered_event_barrier
            """
        insert_params = {
            "user_id": user_id,
            "key_id": normalized_key_id,
            "public_key_jwk": json.dumps(public_key_jwk, sort_keys=True, separators=(",", ":")),
            "fingerprint": fingerprint,
            "algorithm": algorithm,
            "encrypted_private_key_jwk": encrypted_private_key_json,
        }
        try:
            row = self._execute_recipient_key_registration(
                recipient_key_lock_key=f"one-location-recipient-key:{user_id}",
                mutation_sql=mutation_sql,
                params=insert_params,
            )
        except Exception as exc:
            # Self-heal the specific `encrypted_private_key_jwk` migration drift
            # (migration 083 not yet applied) once, then retry. Any other DB
            # error propagates unchanged. The retry is bounded: it only fires
            # when the column was actually missing and we have not already
            # ensured it this process.
            if (
                _is_missing_encrypted_private_column(exc)
                and not OneLocationAgentService._recipient_encrypted_private_column_ensured
            ):
                logger.warning(
                    "one_location.recipient_key_column_missing_self_heal user=%s",
                    redact_log_field("user_id", user_id),
                )
                self._ensure_recipient_encrypted_private_column()
                row = self._execute_recipient_key_registration(
                    recipient_key_lock_key=f"one-location-recipient-key:{user_id}",
                    mutation_sql=mutation_sql,
                    params=insert_params,
                )
            else:
                raise
        if not row:
            raise OneLocationAgentError(
                "LOCATION_RECIPIENT_KEY_ID_CONFLICT",
                "This secure key id is already bound to different key material.",
                status_code=409,
            )
        if row.get("recipient_metadata_changed"):
            # Registration has committed. Wake viewers' own channels so open
            # People, Share, Ask and SMS projections discard stale public keys.
            # Identical warm-up registrations and private-key backup backfills
            # do not repeatedly invalidate everyone else's lists.
            try:
                from hushh_mcp.services.connection_graph_service import (
                    list_connection_graph_viewer_ids,
                )
                from hushh_mcp.services.connections_service import _notify_connection_graph_changed

                # Read viewers after the key commit. A concurrent connection
                # accept must either be visible here or emit its own doorbell
                # after the committed key is readable. A pre-commit snapshot
                # could miss that edge while its early event still saw no key.
                with get_db_connection() as connection:
                    viewers = list_connection_graph_viewer_ids(connection, user_id=user_id)
                _notify_connection_graph_changed(user_ids={user_id, *viewers})
            except Exception:  # registration is already committed
                logger.warning("one_location.recipient_graph_sync_failed", exc_info=True)
        # The caller's own record, handed straight back to them. There is no
        # privacy line to draw against yourself, and withholding it here would
        # show a person their own masked phone where every other surface now
        # shows their name.
        return self._recipient_payload(row, allow_email_handle=True) or {}

    def _live_location_account_ids(self, user_ids: Sequence[str]) -> set[str]:
        try:
            active = self._active_directory_user_ids(list(dict.fromkeys(user_ids)))
        except DirectoryIdentityUnavailableError:
            raise OneLocationAgentError(
                "DIRECTORY_IDENTITY_UNAVAILABLE",
                "Could not verify these accounts. Try again.",
                status_code=503,
            ) from None
        return cast(set[str], exclude_retired_account_ids(sorted(active), self._execute_many))

    def _live_location_account_ids_cached(self, user_ids: Sequence[str]) -> set[str]:
        """Read-path account liveness check using the 60s Firebase status L1 cache.

        Mutations and directory searches continue calling `_live_location_account_ids`
        with `use_cache=False`. Falls back to `_live_location_account_ids` whenever
        a subclass or test doubles either seam.
        """
        if (
            "_live_location_account_ids" in self.__dict__
            or type(self)._live_location_account_ids is not _DEFAULT_LIVE_LOCATION_ACCOUNT_IDS
            or "_active_directory_user_ids" in self.__dict__
            or type(self)._active_directory_user_ids is not _DEFAULT_ACTIVE_DIRECTORY_USER_IDS
        ):
            return self._live_location_account_ids(user_ids)
        deduped = list(dict.fromkeys(user_ids))
        try:
            connection = getattr(self, "_key_writer_connection", None)
            if connection is not None:
                active = cast(
                    set[str],
                    active_directory_user_ids(deduped, use_cache=True, connection=connection),
                )
            else:
                active = cast(
                    set[str],
                    active_directory_user_ids(deduped, use_cache=True),
                )
        except DirectoryIdentityUnavailableError:
            raise OneLocationAgentError(
                "DIRECTORY_IDENTITY_UNAVAILABLE",
                "Could not verify these accounts. Try again.",
                status_code=503,
            ) from None
        return cast(set[str], exclude_retired_account_ids(sorted(active), self._execute_many))

    def _assert_location_accounts_active(self, *user_ids: str) -> None:
        try:
            active = self._live_location_account_ids(user_ids)
        except DirectoryIdentityUnavailableError:
            raise OneLocationAgentError(
                "DIRECTORY_IDENTITY_UNAVAILABLE",
                "Could not verify these accounts. Try again.",
                status_code=503,
            ) from None
        if set(user_ids) - active:
            raise OneLocationAgentError(
                "LOCATION_PEER_UNAVAILABLE",
                "This account is no longer available.",
                status_code=409,
            )

    def list_verified_recipients(
        self,
        *,
        owner_user_id: str,
        limit: int = 50,
        user_ids: Sequence[str] | None = None,
        _preverified_active_ids: frozenset[str] | None = None,
        include_recommendations: bool = True,
    ) -> list[dict[str, Any]]:
        # ``user_ids`` narrows the same eligibility predicate to a known set
        # (the SMS roster, at most a handful of people) so a caller that must
        # see every one of them never depends on where they fall in the
        # alphabetical page. It never widens eligibility.
        wanted = [str(uid) for uid in (user_ids or []) if str(uid or "").strip()][
            :SOS_ROSTER_LOOKUP_MAX
        ]
        id_filter = ""
        id_params: dict[str, Any] = {}
        if user_ids is not None:
            if not wanted:
                return []
            id_params = {f"wanted_{index}": uid for index, uid in enumerate(wanted)}
            id_filter = "AND a.user_id IN (" + ", ".join(f":{key}" for key in id_params) + ")"
        # A recipient is eligible through either the canonical two-way
        # connections graph or shared active named-Circle membership. Neither
        # relationship grants location access: the explicit encrypted grant
        # below remains the sole authority.
        #
        # This predicate must stay identical to the one the authority paths
        # enforce (`_resolve_location_peer_eligibility`,
        # `_lock_circle_share_eligibility`, and the atomic private-share SQL).
        # Offering someone the mutation will refuse produces a dead end the
        # user has no way to resolve, so the direct-connection branch requires
        # a non-`named_circle` origin here too: a pair whose only provenance is
        # a Circle qualifies through the Circle branch, and stops qualifying
        # the moment that Circle membership ends.
        statement = f"""
            SELECT
              a.user_id, a.display_name, a.email, a.phone_number, a.phone_verified,
              profile.public_person_ref,
              COALESCE(a.custom_photo_url, a.photo_url) AS photo_url,
              k.key_id, k.public_key_jwk, k.algorithm, k.created_at AS key_created_at,
              EXISTS (
                SELECT 1
                FROM connections contact_connection
                JOIN connection_origins contact_origin
                  ON contact_origin.connection_id = contact_connection.id
                 AND contact_origin.status = 'active'
                 AND contact_origin.origin_kind = 'contact_sync'
                 AND contact_origin.source_ref = :owner_user_id
                WHERE contact_connection.status = 'active'
                  AND (
                    (contact_connection.user_a_id = :owner_user_id
                     AND contact_connection.user_b_id = a.user_id)
                    OR
                    (contact_connection.user_b_id = :owner_user_id
                     AND contact_connection.user_a_id = a.user_id)
                  )
              ) AS connected_from_contacts,
              EXISTS (
                SELECT 1
                FROM ria_profiles ria_annotation
                WHERE ria_annotation.user_id = a.user_id
                  AND {RIA_VERIFIED_STATUS_SQL}
              ) AS is_ria
            FROM actor_identity_cache a
            LEFT JOIN actor_profiles profile ON profile.user_id = a.user_id
            LEFT JOIN LATERAL (
              SELECT key_id, public_key_jwk, algorithm, created_at
              FROM one_location_recipient_keys
              WHERE user_id = a.user_id
                AND status = 'active'
              ORDER BY created_at DESC
              LIMIT 1
            ) k ON TRUE
            WHERE a.user_id <> :owner_user_id
              AND BTRIM(a.user_id) <> BTRIM(:owner_user_id)
              AND NOT EXISTS (
                SELECT 1
                FROM actor_identity_cache owner_identity
                WHERE BTRIM(owner_identity.user_id) = BTRIM(:owner_user_id)
                  AND (
                    (LOWER(BTRIM(COALESCE(owner_identity.email, ''))) <> ''
                     AND LOWER(BTRIM(COALESCE(a.email, ''))) = LOWER(BTRIM(owner_identity.email)))
                    OR
                    (LENGTH(REGEXP_REPLACE(COALESCE(owner_identity.phone_number, ''), '[^0-9]', '', 'g')) >= 10
                     AND LENGTH(REGEXP_REPLACE(COALESCE(a.phone_number, ''), '[^0-9]', '', 'g')) >= 10
                     AND RIGHT(REGEXP_REPLACE(COALESCE(a.phone_number, ''), '[^0-9]', '', 'g'), 10)
                         = RIGHT(REGEXP_REPLACE(COALESCE(owner_identity.phone_number, ''), '[^0-9]', '', 'g'), 10))
                    OR
                    (COALESCE(owner_identity.phone_verified, FALSE) = TRUE
                     AND COALESCE(a.phone_verified, FALSE) = TRUE
                     AND REGEXP_REPLACE(COALESCE(owner_identity.phone_number, ''), '[^0-9]', '', 'g') <> ''
                     AND REGEXP_REPLACE(COALESCE(a.phone_number, ''), '[^0-9]', '', 'g')
                         = REGEXP_REPLACE(COALESCE(owner_identity.phone_number, ''), '[^0-9]', '', 'g'))
                  )
              )
              AND NOT EXISTS (
                SELECT 1
                FROM actor_profiles owner_profile
                WHERE BTRIM(owner_profile.user_id) = BTRIM(:owner_user_id)
                  AND owner_profile.public_person_ref IS NOT NULL
                  AND profile.public_person_ref IS NOT NULL
                  AND owner_profile.public_person_ref = profile.public_person_ref
              )
              AND NOT EXISTS (
                SELECT 1 FROM public.account_deletion_tombstones tombstone
                WHERE tombstone.user_id_hash = 'sha256:' || encode(digest(
                  BTRIM(a.user_id), 'sha256'
                ), 'hex')
              )
              AND (
                EXISTS (
                  SELECT 1
                  FROM connections c
                  JOIN connection_origins origin
                    ON origin.connection_id = c.id
                   AND origin.status = 'active'
                   AND origin.origin_kind <> 'named_circle'
                  WHERE c.status = 'active'
                    AND (
                      (c.user_a_id = :owner_user_id AND c.user_b_id = a.user_id)
                      OR
                      (c.user_b_id = :owner_user_id AND c.user_a_id = a.user_id)
                    )
                )
                OR EXISTS (
                  SELECT 1
                  FROM one_location_circle_memberships mine
                  JOIN one_location_circle_memberships theirs
                    ON theirs.circle_id = mine.circle_id
                   AND theirs.user_id = a.user_id
                   AND theirs.status = 'active'
                  JOIN one_location_circles circle
                    ON circle.id = mine.circle_id
                   AND circle.status = 'active'
                   -- A product-managed Circle lists people together without introducing
                   -- them, and this arm never said so. It joins membership to membership
                   -- and never mentions `circle.owner_user_id`, so two people became
                   -- eligible for each other's live location the moment they shared a
                   -- Circle -- and `list_verified_recipients` uses the same arm, so each
                   -- appeared in the other's share picker by name.
                   --
                   -- On the SMS Circle that is ten strangers, and contradicts that
                   -- Circle's own design note. On a Trusted Circle holding every
                   -- connection it would be every PAIR of your connections: 19,900 edges
                   -- at 200 connections, none of them consented to. An auto-share hook
                   -- was removed from `accept_request` once already for a smaller
                   -- version of this.
                   --
                   -- So for a Circle the product manages, one side has to be its owner.
                   -- Circles a person made themselves are untouched: those members chose
                   -- each other's company.
                   -- Trusted is excluded outright, not merely owner-scoped.
                   -- Everyone in it is already a connection, so they satisfy the
                   -- connection arm above and lose nothing here. What it closes is the
                   -- other direction: contact sync (#5458) puts matched people into
                   -- Trusted before they have accepted anything, and membership must not
                   -- be what makes them shareable. Authority comes from the connection.
                   -- Trusted records who you are connected to; it never decides who can
                   -- see you.
                   AND circle.system_kind IS DISTINCT FROM 'trusted'
                   AND (
                     (circle.system_kind IS NULL AND NOT circle.is_system)
                     OR circle.owner_user_id = mine.user_id
                     OR circle.owner_user_id = theirs.user_id
                   )
                  WHERE mine.user_id = :owner_user_id
                    AND mine.status = 'active'
                )
              )
              {id_filter}
            ORDER BY COALESCE(a.display_name, a.phone_number, a.user_id), a.user_id
            LIMIT :limit
            """  # nosec B608 # Static fragments only; all inputs remain bound.
        params = {"owner_user_id": owner_user_id, "limit": None, **id_params}
        candidates = self._execute_many(statement, params)
        candidate_ids = [str(row["user_id"]) for row in candidates if row.get("user_id")]
        if _preverified_active_ids is not None:
            unverified_ids = [uid for uid in candidate_ids if uid not in _preverified_active_ids]
            active_ids = set(_preverified_active_ids)
            if unverified_ids:
                active_ids |= self._live_location_account_ids_cached(unverified_ids)
        else:
            active_ids = self._live_location_account_ids_cached(candidate_ids)
        bounded_limit = max(1, min(int(limit), 100))
        rows = [row for row in candidates if str(row.get("user_id") or "") in active_ids][
            :bounded_limit
        ]

        # Relationship-scoped: the statement above admits a person only on an
        # active connection or a shared active Circle, so a name resolved from
        # their email handle is a name about someone the viewer already knows.
        rows = self._hydrate_missing_recipient_profiles(rows)
        recipients = [
            payload
            for row in rows
            if (payload := self._recipient_payload(row, allow_email_handle=True))
        ]
        if not include_recommendations:
            return recipients
        return self._apply_kai_circle_recommendations(
            owner_user_id=owner_user_id,
            recipients=recipients,
        )

    def _hydrate_missing_recipient_profiles(
        self, rows: list[dict[str, Any]]
    ) -> list[dict[str, Any]]:
        """Best-effort name/photo hydration for connected rows missing cache names.

        Phone-first and Apple Sign-In rows in ``actor_identity_cache`` can carry
        a verified phone while leaving ``display_name`` blank even though
        Firebase Auth (or linked provider_data) holds a real name. Recovering it
        on read prevents connected One users from collapsing to masked phone
        digits. Any provider outage degrades cleanly to the existing cache rows.
        """
        missing_uids = list(
            dict.fromkeys(
                str(row.get("user_id") or "")
                for row in rows
                if row.get("user_id")
                and not label_from_identity_row(row, allow_email_handle=True, fallback="")
            )
        )
        if not missing_uids:
            return rows
        try:
            profiles = self._directory_auth_profiles(missing_uids)
        except Exception as exc:  # noqa: BLE001 - best-effort cosmetic hydration
            logger.debug(
                "one.location.recipient_profile_hydration_skipped error=%s",
                type(exc).__name__,
            )
            return rows
        if not profiles:
            return rows
        hydrated: list[dict[str, Any]] = []
        for row in rows:
            uid = str(row.get("user_id") or "")
            profile = profiles.get(uid) if uid else None
            if profile and not label_from_identity_row(row, allow_email_handle=True, fallback=""):
                hydrated.append(
                    {
                        **row,
                        "display_name": profile.get("display_name") or row.get("display_name"),
                        "photo_url": row.get("photo_url") or profile.get("photo_url") or None,
                    }
                )
            else:
                hydrated.append(row)
        return hydrated

    def list_verified_recipients_page(
        self,
        *,
        owner_user_id: str,
        query: str = "",
        page: int = 1,
        limit: int = 50,
    ) -> dict[str, Any]:
        """Page the same connection/Circle authority predicate as the legacy picker.

        Search is deliberately built from the displayed label ladder, not raw
        identity columns. An email domain or full phone number that the response
        masks must never become a yes/no relationship oracle through search.
        """

        normalized_page = max(1, int(page or 1))
        normalized_limit = max(1, min(int(limit or 50), 100))
        normalized_query = str(query or "").strip().lower()
        offset = (normalized_page - 1) * normalized_limit
        statement = f"""
            WITH eligible AS (
              SELECT
                identity.user_id, identity.display_name, identity.email,
                identity.phone_number, identity.phone_verified,
                COALESCE(identity.custom_photo_url, identity.photo_url) AS photo_url,
                {finance_directory.LOCATION_RIA_ANNOTATION_SQL} AS is_ria,
                {finance_directory.FINANCE_ADVISOR_ANNOTATION_SQL} AS finance_advisor_eligible,
                CASE
                  WHEN EXISTS (
                    SELECT 1 FROM one_location_recipient_keys active_key
                    WHERE active_key.user_id = identity.user_id
                      AND active_key.status = 'active'
                  ) THEN 0
                  ELSE 1
                END AS readiness_rank,
                CASE
                  WHEN (
                    BTRIM(COALESCE(identity.display_name, '')) <> ''
                    AND BTRIM(identity.display_name) <> identity.user_id
                    AND LOWER(BTRIM(identity.display_name)) NOT LIKE 'ria:%'
                    AND BTRIM(identity.display_name) !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
                    AND NOT (
                      POSITION('@' IN BTRIM(identity.display_name)) = 0
                      AND POSITION(' ' IN BTRIM(identity.display_name)) = 0
                      AND LENGTH(BTRIM(identity.display_name)) >= 20
                    )
                  ) OR (
                    POSITION('@' IN BTRIM(COALESCE(identity.email, ''))) > 1
                    AND LOWER(BTRIM(SPLIT_PART(identity.email, '@', 1))) NOT LIKE 'ria:%'
                    AND BTRIM(SPLIT_PART(identity.email, '@', 1)) !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
                    AND NOT (
                      POSITION(' ' IN BTRIM(SPLIT_PART(identity.email, '@', 1))) = 0
                      AND LENGTH(BTRIM(SPLIT_PART(identity.email, '@', 1))) >= 20
                    )
                  ) THEN 0
                  ELSE 1
                END AS name_rank,
                LOWER(CASE
                  WHEN BTRIM(COALESCE(identity.display_name, '')) <> ''
                   AND BTRIM(identity.display_name) <> identity.user_id
                   AND LOWER(BTRIM(identity.display_name)) NOT LIKE 'ria:%'
                   AND BTRIM(identity.display_name) !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
                   AND NOT (
                     POSITION('@' IN BTRIM(identity.display_name)) = 0
                     AND POSITION(' ' IN BTRIM(identity.display_name)) = 0
                     AND LENGTH(BTRIM(identity.display_name)) >= 20
                   ) THEN BTRIM(identity.display_name)
                  WHEN POSITION('@' IN BTRIM(COALESCE(identity.email, ''))) > 1
                   AND LOWER(BTRIM(SPLIT_PART(identity.email, '@', 1))) NOT LIKE 'ria:%'
                   AND BTRIM(SPLIT_PART(identity.email, '@', 1)) !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
                   AND NOT (
                     POSITION(' ' IN BTRIM(SPLIT_PART(identity.email, '@', 1))) = 0
                     AND LENGTH(BTRIM(SPLIT_PART(identity.email, '@', 1))) >= 20
                   ) THEN BTRIM(SPLIT_PART(identity.email, '@', 1))
                  WHEN REGEXP_REPLACE(COALESCE(identity.phone_number, ''), '[^0-9]', '', 'g') <> ''
                    THEN CASE
                      WHEN LENGTH(REGEXP_REPLACE(identity.phone_number, '[^0-9]', '', 'g')) <= 4
                        THEN '***' || REGEXP_REPLACE(identity.phone_number, '[^0-9]', '', 'g')
                      ELSE REPEAT('*', GREATEST(
                        3, LENGTH(REGEXP_REPLACE(identity.phone_number, '[^0-9]', '', 'g')) - 4
                      )) || RIGHT(REGEXP_REPLACE(identity.phone_number, '[^0-9]', '', 'g'), 4)
                    END
                  ELSE 'Verified user'
                END) AS normalized_name
              FROM actor_identity_cache identity
              WHERE identity.user_id <> :owner_user_id
                AND BTRIM(identity.user_id) <> BTRIM(:owner_user_id)
                AND NOT EXISTS (
                  SELECT 1
                  FROM actor_identity_cache owner_identity
                  WHERE BTRIM(owner_identity.user_id) = BTRIM(:owner_user_id)
                    AND (
                      (
                        LOWER(BTRIM(COALESCE(owner_identity.email, ''))) <> ''
                        AND LOWER(BTRIM(COALESCE(identity.email, ''))) = LOWER(BTRIM(owner_identity.email))
                      )
                      OR (
                        LENGTH(REGEXP_REPLACE(COALESCE(owner_identity.phone_number, ''), '[^0-9]', '', 'g')) >= 10
                        AND LENGTH(REGEXP_REPLACE(COALESCE(identity.phone_number, ''), '[^0-9]', '', 'g')) >= 10
                        AND RIGHT(REGEXP_REPLACE(COALESCE(identity.phone_number, ''), '[^0-9]', '', 'g'), 10)
                          = RIGHT(REGEXP_REPLACE(COALESCE(owner_identity.phone_number, ''), '[^0-9]', '', 'g'), 10)
                      )
                      OR (
                        COALESCE(owner_identity.phone_verified, FALSE) = TRUE
                        AND COALESCE(identity.phone_verified, FALSE) = TRUE
                        AND LENGTH(REGEXP_REPLACE(COALESCE(owner_identity.phone_number, ''), '[^0-9]', '', 'g')) >= 7
                        AND REGEXP_REPLACE(COALESCE(identity.phone_number, ''), '[^0-9]', '', 'g')
                          = REGEXP_REPLACE(COALESCE(owner_identity.phone_number, ''), '[^0-9]', '', 'g')
                      )
                    )
                )
                AND NOT EXISTS (
                  SELECT 1
                  FROM actor_profiles owner_profile
                  JOIN actor_profiles cand_profile
                    ON cand_profile.user_id = identity.user_id
                  WHERE BTRIM(owner_profile.user_id) = BTRIM(:owner_user_id)
                    AND owner_profile.public_person_ref IS NOT NULL
                    AND cand_profile.public_person_ref IS NOT NULL
                    AND owner_profile.public_person_ref = cand_profile.public_person_ref
                )
                AND NOT EXISTS (
                  SELECT 1 FROM public.account_deletion_tombstones tombstone
                  WHERE tombstone.user_id_hash = 'sha256:' || encode(digest(
                    BTRIM(identity.user_id), 'sha256'
                  ), 'hex')
                )
                AND (
                  EXISTS (
                    SELECT 1 FROM connections connection
                    JOIN connection_origins origin
                      ON origin.connection_id = connection.id
                     AND origin.status = 'active'
                     AND origin.origin_kind <> 'named_circle'
                    WHERE connection.status = 'active'
                      AND connection.user_a_id = LEAST(:owner_user_id, identity.user_id)
                      AND connection.user_b_id = GREATEST(:owner_user_id, identity.user_id)
                  )
                  OR EXISTS (
                    SELECT 1
                    FROM one_location_circle_memberships mine
                    JOIN one_location_circle_memberships theirs
                      ON theirs.circle_id = mine.circle_id
                     AND theirs.user_id = identity.user_id
                     AND theirs.status = 'active'
                    JOIN one_location_circles circle
                      ON circle.id = mine.circle_id
                     AND circle.status = 'active'
                     AND circle.system_kind IS DISTINCT FROM 'trusted'
                     AND (
                       (circle.system_kind IS NULL AND NOT circle.is_system)
                       OR circle.owner_user_id = mine.user_id
                       OR circle.owner_user_id = theirs.user_id
                     )
                    WHERE mine.user_id = :owner_user_id
                      AND mine.status = 'active'
                  )
                )
            ), matched AS (
              -- One rule for every people search; see people_search_sql.py.
              -- This list is the People tab's Connections, and it was the
              -- third screen reported as "one char search is not working":
              -- `n` kept both "Neelesh Meena" and "Ankit Kumar Singh", then
              -- sorted Ankit first.
              SELECT *,
                CASE
                  WHEN :query = '' THEN 0
                  WHEN normalized_name ~ :query_prefix_re THEN 0
                  WHEN normalized_name ~ :query_word_re THEN 1
                  ELSE 2
                END AS match_rank
              FROM eligible
              WHERE :query = '' OR POSITION(:query IN normalized_name) > 0
            ), filtered AS (
              SELECT * FROM matched
              WHERE NOT :query_is_single_char
                 OR match_rank < 2
                 OR NOT EXISTS (
                      SELECT 1 FROM matched narrow WHERE narrow.match_rank < 2
                    )
            ), total AS (
              SELECT COUNT(*)::BIGINT AS total_count FROM filtered
            ), page_rows AS (
              SELECT * FROM filtered
              ORDER BY match_rank, readiness_rank, name_rank, normalized_name, user_id
              OFFSET :offset LIMIT :limit
            )
            SELECT page_rows.user_id, page_rows.display_name, page_rows.email,
                   page_rows.phone_number, page_rows.phone_verified,
                   page_rows.photo_url, page_rows.is_ria, page_rows.finance_advisor_eligible, profile.public_person_ref,
                   recipient_key.key_id, recipient_key.public_key_jwk,
                   recipient_key.algorithm,
                   recipient_key.created_at AS key_created_at,
                   total.total_count,
                   CASE WHEN page_rows.user_id IS NULL THEN FALSE ELSE EXISTS (
                     SELECT 1 FROM connections contact_connection
                     JOIN connection_origins contact_origin
                       ON contact_origin.connection_id = contact_connection.id
                      AND contact_origin.status = 'active'
                      AND contact_origin.origin_kind = 'contact_sync'
                      AND contact_origin.source_ref = :owner_user_id
                     WHERE contact_connection.status = 'active'
                       AND contact_connection.user_a_id = LEAST(:owner_user_id, page_rows.user_id)
                       AND contact_connection.user_b_id = GREATEST(:owner_user_id, page_rows.user_id)
                   ) END AS connected_from_contacts
            FROM total
            LEFT JOIN page_rows ON TRUE
            LEFT JOIN actor_profiles profile ON profile.user_id = page_rows.user_id
            LEFT JOIN LATERAL (
              SELECT key.key_id, key.public_key_jwk, key.algorithm, key.created_at
              FROM one_location_recipient_keys key
              WHERE key.user_id = page_rows.user_id AND key.status = 'active'
              ORDER BY key.created_at DESC LIMIT 1
            ) recipient_key ON TRUE
            ORDER BY page_rows.match_rank, page_rows.readiness_rank,
                     page_rows.name_rank, page_rows.normalized_name,
                     page_rows.user_id
            """  # nosec B608 # Static fragments only; all inputs remain bound.
        params = {
            "owner_user_id": owner_user_id,
            "query": normalized_query,
            "finance_verified_statuses": finance_directory.finance_advisor_statuses(),
            **people_query_match_params(normalized_query),
            "offset": offset,
            "limit": normalized_limit,
        }
        eligible_sql, remainder = statement.split("), matched AS (", 1)
        candidates = self._execute_many(eligible_sql + ") SELECT user_id FROM eligible", params)  # nosec B608 # Static CTE suffix.
        active_ids = self._live_location_account_ids_cached(
            [str(row["user_id"]) for row in candidates if row.get("user_id")]
        )
        # Re-run local eligibility after the provider read, before ranking/counts.
        statement = "".join(
            (
                eligible_sql,
                "), live_eligible AS (SELECT * FROM eligible ",
                "WHERE user_id = ANY(CAST(:active_user_ids AS TEXT[]))), matched AS (",
                remainder.replace("FROM eligible", "FROM live_eligible", 1),
            )
        )
        rows = self._execute_many(statement, {**params, "active_user_ids": sorted(active_ids)})
        total_count = int((rows[0] if rows else {}).get("total_count") or 0)
        rows = self._hydrate_missing_recipient_profiles(rows)
        recipients = [
            payload
            for row in rows
            if row.get("user_id")
            if (payload := self._recipient_payload(row, allow_email_handle=True))
        ]
        recipients = self._apply_kai_circle_recommendations(
            owner_user_id=owner_user_id,
            recipients=recipients,
            preserve_order=True,
        )
        return {
            "items": recipients,
            "page": normalized_page,
            "hasMore": offset + len(recipients) < total_count,
            "totalCount": total_count,
        }

    def list_directory_candidates(
        self, *, owner_user_id: str, limit: int = 50
    ) -> list[dict[str, Any]]:
        # Broad discovery directory for the Connections "find people" flow
        # (/connect search + name resolution). Distinct from
        # list_verified_recipients, which is intentionally scoped to the
        # connections graph for LOCATION sharing.
        #
        # Named active accounts are searchable, whether their phone is verified
        # or their identity cache has been hydrated. Strangers must also hold an
        # active vault; people the viewer already has a relationship with do not. Explicit directory
        # visibility opt-outs still hide strangers; a trusted connection stays
        # visible to the person who already knows them.
        return cast(
            "list[dict[str, Any]]",
            self.search_directory_candidates(
                owner_user_id=owner_user_id,
                page=1,
                limit=limit,
            )["items"],
        )

    def _active_directory_user_ids(self, user_ids: list[str]) -> set[str]:
        connection = getattr(self, "_key_writer_connection", None)
        if connection is not None:
            return cast(
                set[str],
                active_directory_user_ids(user_ids, use_cache=False, connection=connection),
            )
        return cast(set[str], active_directory_user_ids(user_ids, use_cache=False))

    def _directory_auth_profiles(self, user_ids: list[str]) -> dict[str, dict[str, str]]:
        connection = getattr(self, "_key_writer_connection", None)
        if connection is not None:
            return cast(
                dict[str, dict[str, str]], directory_auth_profiles(user_ids, connection=connection)
            )
        return cast(dict[str, dict[str, str]], directory_auth_profiles(user_ids))

    def search_directory_candidates(
        self,
        *,
        owner_user_id: str,
        query: str = "",
        page: int = 1,
        limit: int = 20,
        candidate_user_id: str | None = None,
        candidate_user_ids: list[str] | None = None,
        audience: str = "all",
        name_only: bool = False,
        mail_only: bool = False,
        typed_search: bool = False,
        allow_phone_search: bool = True,
        verified_email_lookup: list[str] | None = None,
        mutual_target_user_id: str | None = None,
        network_user_ids: list[str] | None = None,
        exclude_network_user_ids: list[str] | None = None,
        extended_network_user_ids: list[str] | None = None,
        include_recommendations: bool = True,
        advisor_service: str | None = None,
        rotation_seed: str | None = None,
    ) -> dict[str, Any]:
        """Search existing Connect profiles before pagination.

        ``audience`` splits the same directory in two: ``"ria"`` keeps
        only people holding a capability-bearing RIA profile, ``"people"`` keeps
        only those who do not, and ``"all"`` (the default, and what every
        pre-existing caller gets) keeps both. It is applied HERE, in the same
        statement, for the same reason the matching is -- see below.

        Contact fragments follow the existing name tiers. ``name_only`` keeps
        voice/chat person resolution independent of email and phone matches.
        ``typed_search`` enables literal name fragments and spacing variants
        in Find people. Email searches in that field include an @.

        A named, active profile with a current enabled auth account is eligible
        when EITHER its active ``vault_keys`` row has ``environment_enrolled_at``
        (an unlock in this environment; copied vaults do not count), OR the
        viewer already has a relationship with it: an active ``connections``
        edge, a ``'pending'`` ``connection_requests`` row, or an active
        ``trusted_connections`` edge, each in either direction. So the vault
        rule gates discovery of strangers only. The directory is otherwise
        opt-out, and a database restored from another environment would
        otherwise make every half-registered account searchable, while people
        someone already knows stay reachable exactly as before.

        A NAME is findable whatever the marketplace or contact-sync settings
        say. ``marketplace_public_profiles.is_discoverable`` belongs to the
        marketplace (it defaults to FALSE, and the investor toggle and adviser
        rows write it), and the contact-sync consent version is raised by
        every change to that setting and by an account reset. Reading either
        as "hide me from Connect" made people unfindable for reasons they never
        chose, and findable only to whoever happened to be connected to them,
        so two accounts searching the same name got different answers.

        The opt-outs still guard EMAIL and PHONE fragments, which would
        otherwise let a stranger test whether an address or number is on the
        platform. A person who set ``is_discoverable = FALSE`` or opted out of
        contact sync is not matched by an email or phone fragment from
        strangers. An active ``connections`` edge (or a trusted edge) lifts
        that, since "My connections" already lists the person.
        Vault, relationship and auth eligibility are all applied
        before the logical page is cut, so ineligible rows cannot create empty
        pages or misleading ``hasMore`` values. ``candidate_user_id`` lookups
        use this same statement, so they answer the same way.

        Matching, ranking and ordering all happen HERE, before the logical
        page is selected. SQL matches and recovered provider names use the
        same name-ranking contract. That placement is the contract, not an implementation
        detail: this used to match any substring (``LIKE '%n%'``) and leave the
        caller to narrow the result, so Connect asked for 8 rows for "n", got
        the 8 alphabetically-first names that merely CONTAIN an n -- Anand,
        Ankit, Arun -- and then discarded all 8 client-side because none of
        them START with n.  Nilesh and Nirmal existed and were real, and were
        several pages further into a result set nobody could reach.  A filter
        applied after ``LIMIT`` can only ever subtract from a page that was
        already chosen wrongly, so no caller-side rule could have fixed it.

        The order is: name-prefix matches first, then word-prefix matches, and
        A-Z (case-insensitively) within each tier.  Paging is therefore paging
        through one stable, fully-ranked list, and ``hasMore`` describes the
        same rows the reader is looking at.
        """
        page = max(1, int(page or 1))
        # Keep the legacy Ready People caller's 100-item ceiling intact. The
        # Connect API applies its narrower public page limit before it gets
        # here, so it cannot use this to request an unbounded directory.
        limit = max(1, min(int(limit or 20), 100))
        offset = (page - 1) * limit
        # Internal Calendar enrichment only. The public directory never exposes
        # a person's exact email, and a name hit cannot identify an attendee.
        lookup_emails = (
            None
            if verified_email_lookup is None
            else sorted({str(email).strip().lower() for email in verified_email_lookup if email})
        )
        if lookup_emails is not None:
            if (
                query
                or candidate_user_id
                or candidate_user_ids
                or page != 1
                or len(lookup_emails) > 100
            ):
                raise ValueError("Invalid verified-email directory lookup")
            if not lookup_emails:
                return {"items": [], "page": 1, "hasMore": False}
        # Fold the typed query exactly the way the stored name is folded.
        #
        # Only one side of the comparison used to be folded. The statement
        # below rewrites a stored name's separators to spaces, so "O'Brien" is
        # matched as "o brien" -- but the query kept its punctuation, and
        # "o'brien%" cannot match "o brien". Typing a name the way it is
        # actually spelled returned nothing, and every apostrophe, hyphen and
        # initial did it: O'Brien, D'Souza, Jean-Luc, Smith-Jones, "K.R.".
        # Deleting the punctuation instead ("obrien") failed too, so the search
        # box looked broken for these names with no way to type around it.
        #
        # Fold first, then escape. "_" is on both lists -- a separator here and
        # a LIKE wildcard below -- and folding settles which one it is: the
        # stored side has already turned it into a space, so matching it as a
        # literal could only ever return nothing. Once folded it is a space, so
        # it reaches LIKE as a space and cannot act as a wildcard either.
        raw_query = (query or "").strip().lower()
        contact_params = directory_contact_match_params(
            raw_query,
            name_only=name_only,
            mail_only=mail_only,
            typed_search=typed_search,
            allow_phone_search=allow_phone_search,
        )
        needle = " ".join(raw_query.translate(_DIRECTORY_SEPARATOR_FOLD).split())
        typed_name_sql = None
        typed_name_params: dict[str, str] = {}
        typed_query = typed_directory_name_query(raw_query) if typed_search else None
        if typed_query is not None:
            needle, compact = typed_query
            typed_name_sql = "LOWER(a.display_name)"
            if compact:
                typed_name_sql = "TRANSLATE(LOWER(a.display_name), :typed_name_separators, '')"
                typed_name_params["typed_name_separators"] = TYPED_DIRECTORY_IGNORED_CHARS

        def match_rank(row: dict[str, Any]) -> int | None:
            # A recovered display name does not grant contact discoverability.
            contact_listed = bool(row.get("contact_listed"))
            return directory_search_rank(
                str(row.get("display_name") or ""),
                raw_query,
                email=row.get("email") if contact_listed else None,
                phone_number=row.get("phone_number") if contact_listed else None,
                phone_verified=bool(row.get("phone_verified")),
                name_only=name_only,
                mail_only=mail_only,
                typed_search=typed_search,
                allow_phone_search=allow_phone_search,
            )

        target = (candidate_user_id or "").strip() or None
        targets = (
            None
            if candidate_user_ids is None
            else sorted({uid.strip() for uid in candidate_user_ids if uid.strip()})
        )
        if targets == []:
            return {"items": [], "page": page, "hasMore": False}
        if targets is not None and len(targets) > 100:
            raise ValueError("Directory profile lookup is limited to 100 people")
        if network_user_ids is not None and len(network_user_ids) > 4000:
            raise ValueError("Network discovery is limited to 4000 people")
        if exclude_network_user_ids is not None and len(exclude_network_user_ids) > 4000:
            raise ValueError("Network discovery is limited to 4000 exclusions")
        if extended_network_user_ids is not None and len(extended_network_user_ids) > 4000:
            raise ValueError("Extended network discovery is limited to 4000 graph people")

        # An unrecognised audience widens to "all" rather than narrowing: a typo
        # in a caller must not silently hide people who are really there.
        requested_audience = (audience or "all").strip().lower()
        if requested_audience not in ("all", "people", "ria"):
            requested_audience = "all"
        # LIKE metacharacters in a typed name are literal characters, not
        # wildcards. Unescaped, a single "%" typed into Connect matches every
        # row in the directory, so the escape is what keeps the pattern
        # describing the name the person actually typed.
        #
        # "!" is the escape character rather than the conventional backslash on
        # purpose: a backslash would have to survive both Python's string
        # escaping and Postgres' standard_conforming_strings, and getting
        # either wrong degrades silently into a pattern that still runs.
        escaped_needle = needle.replace("!", "!!").replace("%", "!%").replace("_", "!_")
        # Two patterns, because a directory search is answered in two tiers.
        #   name_prefix -- the name STARTS with what was typed. Typing "n" is
        #     an index request: every N person, A-Z. This is the tier the
        #     Connect screen exists to serve.
        #   word_prefix -- some later word starts with it, so "rashid" still
        #     finds "Abdul Rashid". An earlier version matched surnames with no
        #     ranking at all, which is why "r" felt random; here the tier is
        #     strictly below name_prefix, so a first-name hit always outranks a
        #     surname hit and the list never reads as shuffled.
        #
        # Both patterns are applied to a name that has been trimmed, lowered,
        # and had its separators folded to spaces (see the TRANSLATE in the
        # statement). Names are not stored tidily: " Nilesh" with a leading
        # space would fail a `n%` test and get demoted to the surname tier,
        # and "Abdul-Rashid" or "Abdul R." would put their second word behind
        # a character that `% r%` cannot see. Fold once, match once, and the
        # tier a person lands in is about their name rather than about the
        # punctuation someone typed into a profile field.
        name_prefix_pattern = f"{escaped_needle}%"
        word_prefix_pattern = f"% {escaped_needle}%"
        token_prefix_patterns = [
            f"% {token.replace('!', '!!').replace('%', '!%').replace('_', '!_')}%"
            for token in needle.split()
        ]
        all_tokens_match_sql = f"""NOT EXISTS (
            SELECT 1 FROM unnest(CAST(:token_prefixes AS TEXT[])) AS query_token(pattern)
            WHERE (' ' || {_DIRECTORY_SEPARATOR_SQL}) NOT LIKE query_token.pattern ESCAPE '!'
        )"""  # nosec B608 # static SQL fragments only; every value is a bound parameter.

        # This clause applies to named and recovered-name rows alike. It uses
        # the same contact-listing rule as Connect's email search, and rejects
        # conflicting verified claims before the directory projection is cut.
        verified_email_clause = (
            ""
            if lookup_emails is None
            else """
              a.contact_listed = TRUE
              AND a.email_verified = TRUE
              AND LOWER(BTRIM(a.email)) = ANY(CAST(:verified_emails AS TEXT[]))
              AND NOT EXISTS (
                SELECT 1 FROM actor_identity_cache duplicate
                WHERE duplicate.user_id <> a.user_id
                  AND duplicate.email_verified = TRUE
                  AND LOWER(BTRIM(duplicate.email)) = LOWER(BTRIM(a.email))
              )
              AND
        """
        )

        # Use the same technical-label contract as the projection. A legacy
        # raw UID/UUID must not hide a usable marketplace or adviser name.
        def usable_name(column: str) -> str:
            return f"""CASE WHEN
                NULLIF(BTRIM({column}), '') IS NOT NULL
                AND BTRIM({column}) <> profile.user_id
                AND LOWER(BTRIM({column})) NOT LIKE 'ria:%'
                AND BTRIM({column}) !~* :technical_uuid_pattern
                AND (
                  STRPOS(BTRIM({column}), '@') > 0
                  OR STRPOS(BTRIM({column}), ' ') > 0
                  OR LENGTH(BTRIM({column})) < :opaque_label_min_length
                )
                THEN BTRIM({column}) END"""  # nosec B608 # literal column names only.

        # Mutual-connection scope: applied inside the canonical directory,
        # before live-account filtering and pagination.
        mutual_filter_clause = MUTUAL_DIRECTORY_FILTER_SQL if mutual_target_user_id else "TRUE"
        if network_user_ids is not None:
            mutual_filter_clause += " AND profile.user_id = ANY(CAST(:network_user_ids AS TEXT[]))"
        if exclude_network_user_ids:
            mutual_filter_clause += (
                " AND profile.user_id <> ALL(CAST(:exclude_network_user_ids AS TEXT[]))"
            )
        if extended_network_user_ids is not None:
            mutual_filter_clause += f""" AND (
                (profile.public_person_ref IS NOT NULL
                 AND profile.user_id = ANY(CAST(:extended_network_user_ids AS TEXT[])))
                OR ({PUBLIC_RECOMMENDATION_FILTER_SQL}))"""  # nosec B608 -- module-owned SQL only.

        service_aliases = None
        if advisor_service is not None:
            from hushh_mcp.services.advisor_matching import advisor_service_aliases

            service_aliases = advisor_service_aliases(advisor_service)
            # Reuse directory authority, including blocks, live accounts and
            # environment enrollment. Filter the entire corpus BEFORE paging.
            mutual_filter_clause += """ AND EXISTS (
                SELECT 1 FROM ria_profiles service_ria
                WHERE service_ria.user_id = profile.user_id
                AND COALESCE(NULLIF(to_jsonb(service_ria)->>'advisory_status', ''),
                             service_ria.verification_status) IN ('active', 'verified', 'finra_verified')
                AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(
                    CASE WHEN jsonb_typeof(to_jsonb(service_ria)->'services_offered') = 'array'
                         THEN to_jsonb(service_ria)->'services_offered' ELSE '[]'::jsonb END
                    ) offered(value)
                    WHERE LOWER(REGEXP_REPLACE(BTRIM(offered.value), '\\s+', ' ', 'g'))
                          = ANY(CAST(:advisor_service_aliases AS TEXT[])))
            ) AND COALESCE(to_jsonb(marketplace)->'metadata'->>'is_test_profile', 'false') <> 'true'
            AND NOT EXISTS (SELECT 1 FROM direct_message_blocks recommendation_block
                WHERE (recommendation_block.blocker_user_id = :owner_user_id
                       AND recommendation_block.blocked_user_id = profile.user_id)
                   OR (recommendation_block.blocker_user_id = profile.user_id
                       AND recommendation_block.blocked_user_id = :owner_user_id))
            AND NOT EXISTS (SELECT 1 FROM advisor_review_requests open_review
                WHERE open_review.owner_user_id = :owner_user_id
                  AND open_review.advisor_user_id = profile.user_id
                  AND (open_review.status = 'accepted'
                       OR (open_review.status = 'pending'
                           AND open_review.expires_at > clock_timestamp())))"""

        is_broad_directory_search = (
            target is None
            and targets is None
            and lookup_emails is None
            and mutual_target_user_id is None
            and network_user_ids is None
            and extended_network_user_ids is None
            and advisor_service is None
        )
        compact_alnum_needle = compact_search_alnum(raw_query)
        is_empty_discovery = is_broad_directory_search and raw_query == ""
        is_single_char_search = (
            is_broad_directory_search and raw_query != "" and len(compact_alnum_needle) < 2
        )
        is_two_char_search = (
            is_broad_directory_search and raw_query != "" and len(compact_alnum_needle) == 2
        )
        directory_rotation_seed = (
            resolve_directory_rotation_seed(owner_user_id, rotation_seed)
            if is_broad_directory_search
            else ""
        )

        social_order_sql = (
            "CASE WHEN a.has_direct_relationship = TRUE THEN 0 "
            "WHEN a.social_mutual_count > 0 THEN 1 ELSE 2 END, "
            "a.social_mutual_count DESC,"
        )
        specificity_order_sql = (
            "GREATEST(LENGTH(REGEXP_REPLACE(LOWER(COALESCE(a.display_name, '')), "
            "'[^[:alnum:]]+', '', 'g')), 1) ASC,"
        )
        priority_order_sql = (
            "CASE WHEN a.user_id = ANY(CAST(:extended_network_user_ids AS TEXT[])) THEN 0 ELSE 1 END,"
            if extended_network_user_ids is not None
            else ""
        )
        post_tier_order_sql = ""
        social_filter_sql = ""
        exact_word_pattern: str | None = None
        if is_broad_directory_search:
            if is_empty_discovery:
                priority_order_sql = social_order_sql
            else:
                post_tier_order_sql = f"{social_order_sql} {specificity_order_sql}"
                if is_single_char_search:
                    social_filter_sql = (
                        "AND (a.has_direct_relationship = TRUE OR a.social_mutual_count > 0)"
                    )
                elif is_two_char_search:
                    alnum_words = " ".join(
                        "".join(ch if ch.isalnum() else " " for ch in raw_query).split()
                    )
                    escaped_exact_word = (
                        (alnum_words or compact_alnum_needle)
                        .replace("!", "!!")
                        .replace("%", "!%")
                        .replace("_", "!_")
                    )
                    exact_word_pattern = f"% {escaped_exact_word} %"
                    priority_order_sql = (
                        "CASE WHEN a.has_direct_relationship = TRUE "
                        "OR a.social_mutual_count > 0 "
                        "OR (' ' || LOWER(REGEXP_REPLACE(COALESCE(a.display_name, ''), "
                        "'[^[:alnum:]]+', ' ', 'g')) || ' ') LIKE :exact_word_pattern ESCAPE '!' "
                        "OR REGEXP_REPLACE(LOWER(COALESCE(a.display_name, '')), "
                        "'[^[:alnum:]]+', '', 'g') = :compact_alnum_query "
                        "THEN 0 ELSE 1 END,"
                    )

        secondary_order_override: dict[str, str] = {}
        if service_aliases:
            secondary_order_override = {
                "secondary_order_sql": "MD5(a.user_id || :advisor_rotation_seed)"
            }
        elif is_broad_directory_search:
            secondary_order_override = {
                "secondary_order_sql": "MD5(a.user_id || :directory_rotation_seed)"
            }

        directory_sql = build_directory_candidate_statement(
            usable_name=usable_name,
            separator_sql=_DIRECTORY_SEPARATOR_SQL,
            all_tokens_match_sql=all_tokens_match_sql,
            verified_email_clause=verified_email_clause,
            mutual_filter_clause=mutual_filter_clause,
            typed_name_sql=typed_name_sql,
            priority_order_sql=priority_order_sql,
            post_tier_order_sql=post_tier_order_sql,
            social_filter_sql=social_filter_sql,
            **secondary_order_override,
        )
        params: dict[str, Any] = {
            "owner_user_id": owner_user_id,
            "candidate_user_id": target,
            "candidate_user_ids": targets,
            "mutual_target_user_id": mutual_target_user_id,
            "network_user_ids": network_user_ids,
            "contact_sync_contract_version": CONTACT_SYNC_CONSENT_CONTRACT_VERSION,
            "technical_uuid_pattern": UUID_LIKE_LABEL_PATTERN,
            "opaque_label_min_length": OPAQUE_LABEL_MIN_LENGTH,
            "missing_names_only": False,
            "query": needle,
            **contact_params,
            **typed_name_params,
            "exact_name": needle,
            "name_prefix": name_prefix_pattern,
            "word_prefix": word_prefix_pattern,
            "token_prefixes": token_prefix_patterns,
            "audience": requested_audience,
            "fetch_limit": 100,
            "offset": 0,
        }
        if is_broad_directory_search:
            params["directory_rotation_seed"] = directory_rotation_seed
            if exact_word_pattern is not None:
                params["exact_word_pattern"] = exact_word_pattern
                params["compact_alnum_query"] = compact_alnum_needle
        if lookup_emails is not None:
            params["verified_emails"] = lookup_emails
        if exclude_network_user_ids:
            params["exclude_network_user_ids"] = exclude_network_user_ids
        if extended_network_user_ids is not None:
            params["extended_network_user_ids"] = extended_network_user_ids

        if service_aliases:
            params["advisor_service_aliases"] = list(service_aliases)
            params["advisor_rotation_seed"] = f"{owner_user_id}:{advisor_service}"
        # The cache is not account authority. Scan ordered SQL batches until
        # the requested logical page plus one current account is available.
        # Applying auth filtering after SQL OFFSET would permanently skip real
        # people behind stale records and report partial/empty pages.
        deadline = time.monotonic() + 30.0

        def check_deadline() -> None:
            if time.monotonic() >= deadline:
                raise DirectoryIdentityUnavailableError()

        # A legacy cache can contain only the UID while Firebase has a real
        # name. Resolve that bounded cohort before matching and ranking, rather
        # than treating missing cache information as a missing person.
        fallback_rows: list[dict[str, Any]] = []
        fallback_params = {**params, "missing_names_only": True}
        while True:
            check_deadline()
            rows = self._execute_many(directory_sql, fallback_params)
            if not rows:
                break
            profiles = self._directory_auth_profiles(
                [str(row.get("user_id") or "") for row in rows]
            )
            check_deadline()
            for row in rows:
                uid = str(row.get("user_id") or "")
                profile = profiles.get(uid)
                if profile:
                    recovered = {
                        **row,
                        "display_name": profile["display_name"],
                        "photo_url": row.get("photo_url") or profile["photo_url"],
                    }
                    if match_rank(recovered) is not None:
                        fallback_rows.append(recovered)
            if len(rows) < 100:
                break
            fallback_params["offset"] = int(fallback_params["offset"]) + len(rows)

        eligible_rows: list[dict[str, Any]] = []
        seen_user_ids: set[str] = set()
        if not is_broad_directory_search:
            required_count = offset + limit + 1
        elif is_empty_discovery:
            required_count = SUGGESTED_DIRECTORY_CAP
        elif is_two_char_search:
            required_count = SEARCH_DIRECTORY_CAP + 20
        else:
            required_count = SEARCH_DIRECTORY_CAP
        while len(eligible_rows) < required_count:
            check_deadline()
            rows = self._execute_many(directory_sql, params)
            if not rows:
                break
            active_user_ids = self._active_directory_user_ids(
                [str(row.get("user_id") or "") for row in rows]
            )
            check_deadline()
            for row in rows:
                uid = str(row.get("user_id") or "")
                exact_email_lookup = (
                    typed_search
                    and "@" in raw_query
                    and bool(row.get("contact_listed"))
                    and str(row.get("email") or "").strip().lower() == raw_query
                )
                if (
                    uid in active_user_ids
                    and uid not in seen_user_ids
                    and (
                        label_from_identity_row(row, allow_email_handle=False) or exact_email_lookup
                    )
                    and match_rank(row) is not None
                ):
                    seen_user_ids.add(uid)
                    eligible_rows.append(row)
            if len(rows) < 100:
                break
            params["offset"] = int(params["offset"]) + len(rows)
        eligible_by_id = {str(row["user_id"]): row for row in fallback_rows}
        eligible_by_id.update({str(row["user_id"]): row for row in eligible_rows})
        eligible_rows = list(eligible_by_id.values())

        def _row_social_rank(row: dict[str, Any]) -> tuple[int, int]:
            has_direct = bool(row.get("has_direct_relationship"))
            mutual_cnt = max(0, int(row.get("social_mutual_count") or 0))
            tier = 0 if has_direct else 1 if mutual_cnt > 0 else 2
            return (tier, -mutual_cnt)

        if is_broad_directory_search:
            if is_empty_discovery:
                eligible_rows.sort(
                    key=lambda row: (
                        *_row_social_rank(row),
                        directory_candidate_rotation_digest(
                            str(row["user_id"]), directory_rotation_seed
                        ),
                        str(row["user_id"]),
                    )
                )
                eligible_rows = eligible_rows[:SUGGESTED_DIRECTORY_CAP]
                has_more = len(eligible_rows) > offset + limit
                page_rows = eligible_rows[offset : offset + limit]
            elif is_single_char_search:
                eligible_rows = [
                    row
                    for row in eligible_rows
                    if bool(row.get("has_direct_relationship"))
                    or int(row.get("social_mutual_count") or 0) > 0
                ]
                eligible_rows.sort(
                    key=lambda row: (
                        cast(int, match_rank(row)),
                        *_row_social_rank(row),
                        -directory_query_specificity_score(
                            row.get("display_name"), compact_alnum_needle
                        ),
                        directory_candidate_rotation_digest(
                            str(row["user_id"]), directory_rotation_seed
                        ),
                        str(row["user_id"]),
                    )
                )
                page_rows = eligible_rows[: min(limit, SEARCH_DIRECTORY_CAP)] if page == 1 else []
                has_more = False
            elif is_two_char_search:
                eligible_rows.sort(
                    key=lambda row: (
                        cast(int, match_rank(row)),
                        *_row_social_rank(row),
                        0
                        if is_exact_directory_name_or_word(row.get("display_name"), raw_query)
                        else 1,
                        -directory_query_specificity_score(
                            row.get("display_name"), compact_alnum_needle
                        ),
                        directory_candidate_rotation_digest(
                            str(row["user_id"]), directory_rotation_seed
                        ),
                        str(row["user_id"]),
                    )
                )
                admitted_rows: list[dict[str, Any]] = []
                stranger_prefix_count = 0
                for row in eligible_rows:
                    row_has_social = (
                        bool(row.get("has_direct_relationship"))
                        or int(row.get("social_mutual_count") or 0) > 0
                    )
                    row_is_exact = is_exact_directory_name_or_word(
                        row.get("display_name"), raw_query
                    )
                    if row_has_social or row_is_exact:
                        admitted_rows.append(row)
                    elif stranger_prefix_count < TWO_CHAR_STRANGER_PREFIX_CAP:
                        stranger_prefix_count += 1
                        admitted_rows.append(row)
                page_rows = admitted_rows[: min(limit, SEARCH_DIRECTORY_CAP)] if page == 1 else []
                has_more = False
            else:
                eligible_rows.sort(
                    key=lambda row: (
                        cast(int, match_rank(row)),
                        *_row_social_rank(row),
                        -directory_query_specificity_score(
                            row.get("display_name"), compact_alnum_needle
                        ),
                        directory_candidate_rotation_digest(
                            str(row["user_id"]), directory_rotation_seed
                        ),
                        str(row["user_id"]),
                    )
                )
                eligible_rows = eligible_rows[:SEARCH_DIRECTORY_CAP]
                has_more = len(eligible_rows) > offset + limit
                page_rows = eligible_rows[offset : offset + limit]
        else:
            extended_ids = set(extended_network_user_ids or [])
            eligible_rows.sort(
                key=lambda row: (
                    0 if extended_network_user_ids is None or row["user_id"] in extended_ids else 1,
                    cast(int, match_rank(row)),
                    hashlib.md5(
                        (str(row["user_id"]) + str(params["advisor_rotation_seed"])).encode(),
                        usedforsecurity=False,
                    ).hexdigest()
                    if service_aliases
                    else str(row["display_name"]).strip().lower(),
                    str(row["user_id"]),
                )
            )
            has_more = len(eligible_rows) > offset + limit
            page_rows = eligible_rows[offset : offset + limit]
        if lookup_emails is not None:
            # Exact emails stay inside this server-side Calendar read. They are
            # never added to Connect's public directory response.
            return {
                "items": [
                    {
                        "userId": payload["userId"],
                        "email": str(row.get("email") or "").strip().lower(),
                        "displayName": payload["displayName"],
                        "photoUrl": payload["photoUrl"],
                    }
                    for row, payload in (
                        (row, self._recipient_payload(row, directory_phone_mask=True))
                        for row in page_rows
                    )
                    if payload
                ],
                "page": page,
                "hasMore": has_more,
            }
        recipients = [
            payload
            for row in page_rows
            if (payload := self._recipient_payload(row, directory_phone_mask=True))
        ]
        items = (
            self._apply_kai_circle_recommendations(
                owner_user_id=owner_user_id,
                recipients=recipients,
                # SQL matches plus resolved provider names were already merged and
                # ranked before the logical page. Recommendation scores must not
                # shuffle that stable order.
                preserve_order=True,
            )
            if include_recommendations
            else recipients
        )
        return {"items": items, "page": page, "hasMore": has_more}

    def is_directory_candidate(self, *, owner_user_id: str, candidate_user_id: str) -> bool:
        result = self.search_directory_candidates(
            owner_user_id=owner_user_id,
            candidate_user_id=candidate_user_id,
            page=1,
            limit=1,
        )
        return bool(result["items"])

    def _recipient_key_row(
        self,
        *,
        recipient_user_id: str,
        recipient_key_id: str | None = None,
        require_phone_verified: bool = True,
        unavailable_message: str | None = None,
    ) -> dict[str, Any]:
        row = self._execute_one(
            """
            SELECT
              a.user_id, a.display_name, a.phone_number, a.phone_verified,
              k.key_id, k.public_key_jwk, k.algorithm, k.created_at AS key_created_at
            FROM actor_identity_cache a
            JOIN one_location_recipient_keys k ON k.user_id = a.user_id
            WHERE a.user_id = :recipient_user_id
              AND (:require_phone_verified IS FALSE OR a.phone_verified = TRUE)
              AND k.status = 'active'
              AND (:recipient_key_id IS NULL OR k.key_id = :recipient_key_id)
            ORDER BY k.created_at DESC
            LIMIT 1
            """,
            {
                "recipient_user_id": recipient_user_id,
                "recipient_key_id": recipient_key_id,
                "require_phone_verified": require_phone_verified,
            },
        )
        if not row:
            resolved_unavailable_message = unavailable_message
            if resolved_unavailable_message is None and require_phone_verified:
                identity = self._identity_row(recipient_user_id)
                if identity and not bool(identity.get("phone_verified")):
                    resolved_unavailable_message = (
                        "This contact's SMS setup could not be confirmed. Try again."
                    )
            raise OneLocationAgentError(
                "LOCATION_RECIPIENT_UNAVAILABLE",
                resolved_unavailable_message
                or (
                    # Two lines in a toast. The old copy explained the whole
                    # mechanism and ran to four; what the reader needs is the
                    # one action that fixes it.
                    "Ask them to open One Location and unlock once, then try again."
                ),
                status_code=409,
            )
        return row

    def _mint_grant_capability_token(
        self,
        *,
        owner_user_id: str,
        recipient_user_id: str,
        duration_hours: float,
        expires_at: datetime | None = None,
    ) -> dict[str, str]:
        """Mint a signed HCT capability token for a device-to-device grant.

        The token is the cryptographic capability that authorizes the recipient
        device to read live-location ciphertext for this grant. Scope is
        cap.location.live.view; the agent identity binds the token to the
        recipient device principal. Expiry mirrors the grant duration so the
        capability and the row expire together.
        """
        expires_in_ms = max(1, int(round(duration_hours * 60 * 60 * 1000)))
        token = issue_token(
            user_id=UserID(owner_user_id),
            agent_id=AgentID(f"device:{recipient_user_id}"),
            scope=ConsentScope.CAP_LOCATION_LIVE_VIEW,
            expires_in_ms=expires_in_ms,
            expires_at_ms=int(expires_at.timestamp() * 1000) if expires_at else None,
        )
        return {"token": token.token, "token_id": token.token}

    def _assert_grant_capability_token(self, grant_row: dict[str, Any]) -> None:
        """Cryptographically validate a grant's capability token before use.

        Older grants created before per-grant HCT minting carry no token in
        metadata; those fall back to the DB status/expiry checks already
        performed by the caller. When a token is present it must validate:
        signature, expiry, and cap.location.live.view scope. This makes the
        grant's authority a verifiable capability rather than a descriptive
        string column.
        """
        metadata = grant_row.get("metadata")
        if isinstance(metadata, str):
            try:
                metadata = json.loads(metadata)
            except (TypeError, ValueError):
                metadata = {}
        if not isinstance(metadata, dict):
            metadata = {}
        capability = metadata.get("capability_token")
        if not capability:
            return
        valid, reason, _token = validate_token(
            capability,
            expected_scope=LOCATION_GRANT_CONSENT_SCOPE,
        )
        if not valid:
            raise OneLocationAgentError(
                "LOCATION_GRANT_CAPABILITY_INVALID",
                "Location share capability is no longer valid.",
                status_code=403,
            )

    # `_is_active_connection` used to live here and answered a narrower
    # question than every caller needed: it recognized only a direct
    # (non-`named_circle`) connection origin. Once named Circles shipped, the
    # recipient picker legitimately offered Circle-only peers that this gate
    # then refused, so a share the product intends failed with "you can only
    # share with your connections". Location eligibility now has exactly one
    # definition — `_resolve_location_peer_eligibility` — and callers use it.
    def _resolve_location_peer_eligibility(
        self,
        *,
        owner_user_id: str,
        other_user_id: str,
        source_circle_id: str | None = None,
    ) -> tuple[bool, str | None]:
        cleaned_source_circle_id: str | None = None
        if source_circle_id is not None:
            try:
                cleaned_source_circle_id = str(UUID(str(source_circle_id)))
            except (TypeError, ValueError, AttributeError) as exc:
                raise OneLocationAgentError(
                    "LOCATION_CIRCLE_NOT_FOUND",
                    "Circle not found.",
                    status_code=404,
                ) from exc
        row = self._execute_one(
            """
            SELECT
              EXISTS (
                SELECT 1
                FROM connections connection
                JOIN connection_origins origin
                  ON origin.connection_id = connection.id
                 AND origin.status = 'active'
                 AND origin.origin_kind <> 'named_circle'
                WHERE connection.status = 'active'
                  AND :source_circle_id IS NULL
                  AND (
                    (
                      connection.user_a_id = :owner_user_id
                      AND connection.user_b_id = :other_user_id
                    )
                    OR
                    (
                      connection.user_b_id = :owner_user_id
                      AND connection.user_a_id = :other_user_id
                    )
                  )
              ) AS active_connection,
              (
                SELECT mine.circle_id::text
                FROM one_location_circle_memberships mine
                JOIN one_location_circle_memberships theirs
                  ON theirs.circle_id = mine.circle_id
                 AND theirs.user_id = :other_user_id
                 AND theirs.status = 'active'
                JOIN one_location_circles circle
                  ON circle.id = mine.circle_id
                 AND circle.status = 'active'
                 -- A product-managed Circle lists people together without introducing
                 -- them, and this arm never said so. It joins membership to membership
                 -- and never mentions `circle.owner_user_id`, so two people became
                 -- eligible for each other's live location the moment they shared a
                 -- Circle -- and `list_verified_recipients` uses the same arm, so each
                 -- appeared in the other's share picker by name.
                 --
                 -- On the SMS Circle that is ten strangers, and contradicts that
                 -- Circle's own design note. On a Trusted Circle holding every
                 -- connection it would be every PAIR of your connections: 19,900 edges
                 -- at 200 connections, none of them consented to. An auto-share hook
                 -- was removed from `accept_request` once already for a smaller
                 -- version of this.
                 --
                 -- So for a Circle the product manages, one side has to be its owner.
                 -- Circles a person made themselves are untouched: those members chose
                 -- each other's company.
                 -- Trusted is excluded outright, not merely owner-scoped.
                 -- Everyone in it is already a connection, so they satisfy the
                 -- connection arm above and lose nothing here. What it closes is the
                 -- other direction: contact sync (#5458) puts matched people into
                 -- Trusted before they have accepted anything, and membership must not
                 -- be what makes them shareable. Authority comes from the connection.
                 -- Trusted records who you are connected to; it never decides who can
                 -- see you.
                 AND circle.system_kind IS DISTINCT FROM 'trusted'
                 AND (
                   (circle.system_kind IS NULL AND NOT circle.is_system)
                   OR circle.owner_user_id = mine.user_id
                   OR circle.owner_user_id = theirs.user_id
                 )
                WHERE mine.user_id = :owner_user_id
                  AND mine.status = 'active'
                  AND (
                    :source_circle_id IS NULL
                    OR mine.circle_id = CAST(:source_circle_id AS UUID)
                  )
                ORDER BY mine.joined_at, mine.circle_id
                LIMIT 1
              ) AS eligible_circle_id
            LIMIT 1
            """,
            {
                "owner_user_id": owner_user_id,
                "other_user_id": other_user_id,
                "source_circle_id": cleaned_source_circle_id,
            },
        )
        if not row:
            return False, None
        active_connection = bool(row.get("active_connection"))
        eligible_circle_id = str(row.get("eligible_circle_id") or "").strip() or None
        if cleaned_source_circle_id is not None:
            return eligible_circle_id == cleaned_source_circle_id, eligible_circle_id
        if active_connection:
            return True, None
        return eligible_circle_id is not None, eligible_circle_id

    def _is_location_peer_eligible(
        self,
        *,
        owner_user_id: str,
        other_user_id: str,
        source_circle_id: str | None = None,
    ) -> bool:
        eligible, _source_circle_id = self._resolve_location_peer_eligibility(
            owner_user_id=owner_user_id,
            other_user_id=other_user_id,
            source_circle_id=source_circle_id,
        )
        return eligible

    def _is_sms_contact(self, *, owner_user_id: str, contact_user_id: str) -> bool:
        """Fail closed when the selected-contact table is unavailable.

        Postgres is the authoritative membership store. A future Redis layer may
        cache this lookup, but it must preserve the same owner-scoped contract
        and fall back to Postgres without broadening the recipient set.
        """
        try:
            row = self._execute_one(
                """
                SELECT 1
                WHERE EXISTS (
                        SELECT 1
                        FROM one_location_sms_contacts
                        WHERE owner_user_id = :owner_user_id
                          AND contact_user_id = :contact_user_id
                      AND NOT EXISTS (
                        SELECT 1 FROM one_location_circle_memberships sms_membership
                        JOIN one_location_circles sms_circle ON sms_circle.id=sms_membership.circle_id
                        WHERE sms_circle.owner_user_id=:owner_user_id AND sms_circle.is_system AND sms_circle.system_kind='sms'
                          AND sms_membership.user_id=:contact_user_id
                      )
                      )
                   -- The same two-armed test the grant gate makes. This one is
                   -- only the EXPLAINER -- it produces
                   -- LOCATION_SMS_CONTACT_REQUIRED -- but a narrow explainer
                   -- beside a wide gate is worse than either: the share would
                   -- succeed and the message would say it could not.
                   OR EXISTS (
                        SELECT 1
                        FROM one_location_circle_memberships membership
                        JOIN one_location_circles circle
                          ON circle.id = membership.circle_id
                         AND circle.owner_user_id = :owner_user_id
                         AND circle.is_system AND circle.system_kind = 'sms'
                         AND circle.status = 'active'
                        WHERE membership.user_id = :contact_user_id
                          AND membership.status = 'active'
                      )
                LIMIT 1
                """,
                {
                    "owner_user_id": owner_user_id,
                    "contact_user_id": contact_user_id,
                },
            )
        except Exception as exc:  # noqa: BLE001 - safety path must fail closed
            logger.warning(
                "one_location.sms_contact_lookup_failed owner=%s contact=%s error=%s",
                redact_log_field("owner_user_id", owner_user_id),
                redact_log_field("contact_user_id", contact_user_id),
                exc,
            )
            return False
        return row is not None

    def _list_raw_sms_contact_ids(self, *, owner_user_id: str) -> list[str]:
        rows = self._execute_many(
            """
            SELECT sms.contact_user_id AS contact_user_id
            FROM one_location_sms_contacts sms
            WHERE sms.owner_user_id = :owner_user_id
              AND NOT EXISTS (
                        SELECT 1 FROM one_location_circle_memberships sms_membership
                        JOIN one_location_circles sms_circle ON sms_circle.id=sms_membership.circle_id
                        WHERE sms_circle.owner_user_id=:owner_user_id AND sms_circle.is_system AND sms_circle.system_kind='sms'
                          AND sms_membership.user_id=sms.contact_user_id
                      )
              AND EXISTS (
                SELECT 1 WHERE EXISTS (
                  SELECT 1
                  FROM connections c
                  JOIN connection_origins origin
                    ON origin.connection_id = c.id
                   AND origin.status = 'active'
                   AND origin.origin_kind <> 'named_circle'
                  WHERE c.status = 'active'
                    AND (
                      (c.user_a_id = :owner_user_id AND c.user_b_id = sms.contact_user_id)
                      OR
                      (c.user_b_id = :owner_user_id AND c.user_a_id = sms.contact_user_id)
                    )
                )
                OR EXISTS (
                  SELECT 1
                  FROM one_location_circle_memberships mine
                  JOIN one_location_circle_memberships theirs
                    ON theirs.circle_id = mine.circle_id
                   AND theirs.user_id = sms.contact_user_id
                   AND theirs.status = 'active'
                  JOIN one_location_circles circle
                    ON circle.id = mine.circle_id
                   AND circle.status = 'active'
                   -- A product-managed Circle lists people together without introducing
                   -- them, and this arm never said so. It joins membership to membership
                   -- and never mentions `circle.owner_user_id`, so two people became
                   -- eligible for each other's live location the moment they shared a
                   -- Circle -- and `list_verified_recipients` uses the same arm, so each
                   -- appeared in the other's share picker by name.
                   --
                   -- On the SMS Circle that is ten strangers, and contradicts that
                   -- Circle's own design note. On a Trusted Circle holding every
                   -- connection it would be every PAIR of your connections: 19,900 edges
                   -- at 200 connections, none of them consented to. An auto-share hook
                   -- was removed from `accept_request` once already for a smaller
                   -- version of this.
                   --
                   -- So for a Circle the product manages, one side has to be its owner.
                   -- Circles a person made themselves are untouched: those members chose
                   -- each other's company.
                   -- Trusted is excluded outright, not merely owner-scoped.
                   -- Everyone in it is already a connection, so they satisfy the
                   -- connection arm above and lose nothing here. What it closes is the
                   -- other direction: contact sync (#5458) puts matched people into
                   -- Trusted before they have accepted anything, and membership must not
                   -- be what makes them shareable. Authority comes from the connection.
                   -- Trusted records who you are connected to; it never decides who can
                   -- see you.
                   AND circle.system_kind IS DISTINCT FROM 'trusted'
                   AND (
                     (circle.system_kind IS NULL AND NOT circle.is_system)
                     OR circle.owner_user_id = mine.user_id
                     OR circle.owner_user_id = theirs.user_id
                   )
                  WHERE mine.user_id = :owner_user_id
                    AND mine.status = 'active'
                )
              )

            UNION

            -- The emergency Circle's roster, which since #5426 is where the
            -- product actually keeps this list. This query drove from
            -- `one_location_sms_contacts` alone, and the Circle detail screen
            -- does not write that table -- so somebody added the way the
            -- product now tells you to add them was simply absent from the
            -- fallback list.
            --
            -- No eligibility EXISTS on this arm: membership of the owner's own
            -- system Circle is already the stronger statement, and it is
            -- reconciled on every bootstrap. The legacy arm keeps its check
            -- because that table has rows nothing prunes.
            SELECT membership.user_id AS contact_user_id
            FROM one_location_circle_memberships membership
            JOIN one_location_circles circle
              ON circle.id = membership.circle_id
             AND circle.owner_user_id = :owner_user_id
             AND circle.is_system AND circle.system_kind = 'sms'
             AND circle.status = 'active'
            WHERE membership.status = 'active'
              AND membership.user_id <> :owner_user_id
            """,
            {"owner_user_id": owner_user_id},
        )
        return [str(row["contact_user_id"]) for row in rows if row.get("contact_user_id")]

    def list_sms_contact_ids(
        self, *, owner_user_id: str, verify_directory: bool = True
    ) -> list[str]:
        ids = self._list_raw_sms_contact_ids(owner_user_id=owner_user_id)
        if not ids or not verify_directory:
            return ids
        active_ids = self._live_location_account_ids_cached(ids)
        return [user_id for user_id in ids if user_id in active_ids]

    def _add_sms_contact_with_locked_eligibility(
        self,
        *,
        owner_user_id: str,
        contact_user_id: str,
    ) -> None:
        """Atomically validate Circle eligibility and persist SMS selection."""
        try:
            with get_db().engine.begin() as conn:
                try:
                    self._lock_circle_share_eligibility(
                        conn,
                        owner_user_id=owner_user_id,
                        recipient_user_id=contact_user_id,
                        requested_circle_id=None,
                    )
                except OneLocationAgentError as exc:
                    if exc.code != "LOCATION_RECIPIENT_NOT_CONNECTED":
                        raise
                    raise OneLocationAgentError(
                        "LOCATION_SMS_CONTACT_NOT_CONNECTED",
                        LOCATION_SMS_CONTACT_NOT_ELIGIBLE_MESSAGE,
                        status_code=403,
                    ) from exc
                conn.execute(
                    text(
                        """
                        INSERT INTO one_location_sms_contacts (
                          owner_user_id, contact_user_id, created_at, updated_at
                        )
                        VALUES (:owner_user_id, :contact_user_id, NOW(), NOW())
                        ON CONFLICT (owner_user_id, contact_user_id) DO UPDATE
                        SET updated_at = one_location_sms_contacts.updated_at
                        """
                    ),
                    {
                        "owner_user_id": owner_user_id,
                        "contact_user_id": contact_user_id,
                    },
                )
        except OneLocationAgentError:
            raise
        except Exception as exc:
            logger.exception("one_location.sms_contact_transaction_failed")
            raise OneLocationAgentError(
                "LOCATION_SMS_CONTACT_UPDATE_FAILED",
                "Could not update SMS contacts.",
                status_code=500,
            ) from exc

    def _sms_circle_service(self):
        """The Circle owner remains the only emergency-membership writer."""
        from hushh_mcp.services.one_location_circle_service import OneLocationCircleService

        return OneLocationCircleService()

    def add_sms_contact(
        self, *, owner_user_id: str, contact_user_id: str, operation_id: str | None = None
    ) -> list[str]:
        if owner_user_id == contact_user_id:
            raise OneLocationAgentError(
                "LOCATION_SMS_CONTACT_SELF",
                "Choose a different connection as an SMS contact.",
                status_code=422,
            )
        # Save My Soul is delivered to an account in One, not to a phone.
        # The Circle writer still validates the selected active relationship.
        self._recipient_key_row(recipient_user_id=contact_user_id, require_phone_verified=False)
        result = self._sms_circle_service().set_sms_contact(
            owner_user_id=owner_user_id,
            contact_user_id=contact_user_id,
            added=True,
            operation_id=operation_id,
        )
        if result["changed"]:
            self._record_sms_contact_change(
                owner_user_id=owner_user_id,
                contact_user_id=contact_user_id,
                added=True,
                event_recorded=True,
            )
        return self.list_sms_contact_ids(owner_user_id=owner_user_id)

    def remove_sms_contact(
        self, *, owner_user_id: str, contact_user_id: str, operation_id: str | None = None
    ) -> list[str]:
        result = self._sms_circle_service().set_sms_contact(
            owner_user_id=owner_user_id,
            contact_user_id=contact_user_id,
            added=False,
            operation_id=operation_id,
        )
        if result["changed"]:
            self._record_sms_contact_change(
                owner_user_id=owner_user_id,
                contact_user_id=contact_user_id,
                added=False,
                event_recorded=True,
            )
        return self.list_sms_contact_ids(owner_user_id=owner_user_id)

    def _record_sms_contact_change(
        self,
        *,
        owner_user_id: str,
        contact_user_id: str,
        added: bool,
        event_recorded: bool = False,
    ) -> None:
        """Announce an SMS Circle membership change to both people.

        Being on someone's SMS Circle is the list that receives their Save my
        Soul alert, so membership decides whether an emergency reaches you at
        all -- and it was the one relationship the product changed in total
        silence. `add_sms_contact` was a lock plus an INSERT and
        `remove_sms_contact` a bare DELETE: no event, no Feed row, no
        notification, on either side. Somebody could carry that duty for months
        without being told, or lose it without learning that the alert they
        expected would never arrive.

        The event is what the Feed projection (migration 187) fans to both
        audiences; the push is what reaches the contact when they are not
        looking at the app. Both are best effort: a membership change that
        succeeded must not be reported as failed because an announcement did
        not land.
        """
        try:
            owner_label = _identity_notification_label(self._identity_row(owner_user_id))
            contact_label = _identity_notification_label(self._identity_row(contact_user_id))
            event_type = "location_sms_contact_added" if added else "location_sms_contact_removed"
            if not event_recorded:
                self._insert_event(
                    owner_user_id=owner_user_id,
                    actor_user_id=owner_user_id,
                    recipient_user_id=contact_user_id,
                    grant_id=None,
                    event_type=event_type,
                    metadata={
                        "counterpart_label": contact_label,
                        "owner_label": owner_label,
                    },
                    required=False,
                )
            self._send_metadata_notification(
                user_id=contact_user_id,
                notification_type=event_type,
                title=("Added to an SMS Circle" if added else "Removed from an SMS Circle"),
                body=(
                    f"{owner_label} will send you their SMS alert."
                    if added
                    else f"{owner_label} will no longer send you their SMS alert."
                ),
                notification_tag=f"one-location-sms-contact:{owner_user_id}",
                request_url=_one_location_url(section="people"),
                data={
                    "owner_user_id": owner_user_id,
                    "owner_display_label": owner_label,
                },
            )
        except Exception:  # noqa: BLE001 - announcement must never fail the change
            logger.exception("one_location.sms_contact_notification_failed")

    def _send_location_share_created_notification(
        self,
        *,
        grant: dict[str, Any],
        owner_user_id: str,
        recipient_user_id: str,
        duration: float | None,
        reason: str | None,
        resolved_kind: str,
    ) -> bool:
        return self._send_metadata_notification(
            **self._location_share_created_notification(
                grant=grant,
                owner_user_id=owner_user_id,
                recipient_user_id=recipient_user_id,
                duration=duration,
                reason=reason,
                resolved_kind=resolved_kind,
            )
        )

    def _location_share_created_notification(
        self,
        *,
        grant: dict[str, Any],
        owner_user_id: str,
        recipient_user_id: str,
        duration: float | None,
        reason: str | None,
        resolved_kind: str,
    ) -> dict[str, Any]:
        """One copy/payload contract for live callers and durable recovery."""
        owner_identity = self._identity_row(owner_user_id)
        owner_label = _identity_notification_label(owner_identity)
        share_message = _visible_share_message(reason)
        if resolved_kind == "sos":
            # Titled for what this actually is. It read "SMS · Save my soul",
            # but no SMS is sent anywhere in this flow -- this push IS the
            # alert. Naming a channel that does not exist tells a recipient
            # their phone will buzz by text when it will not.
            notification_title = "Save my Soul"
            notification_body = (
                f"{owner_label}: {share_message}"
                if share_message
                else (f"{owner_label} sent a Save My Soul alert and shared live location with you.")
            )
        elif resolved_kind == "drive_to":
            notification_title = "Drive shared"
            notification_body = f"{owner_label} started sharing their drive and live ETA with you."
        elif resolved_kind == "pick_me_up":
            notification_title = "Pickup requested"
            notification_body = (
                f"{owner_label}: {share_message}"
                if share_message
                else f"{owner_label} is requesting a pickup."
            )
        elif resolved_kind == "pickup_enroute":
            notification_title = "Drive shared"
            notification_body = f"{owner_label} started sharing their drive and live ETA with you."
        elif resolved_kind == "pin":
            notification_title = "Location pin shared"
            notification_body = f"{owner_label} shared a one-time location pin with you."
        elif resolved_kind == "check_in":
            notification_title = "Check-in shared"
            notification_body = (
                f"{owner_label}: {share_message}"
                if share_message
                else f"{owner_label} checked in and shared their location with you."
            )
        else:
            notification_title = "Location shared"
            notification_body = f"{owner_label} shared location access with you."
        return dict(
            user_id=recipient_user_id,
            notification_type="location_share_created",
            title=notification_title,
            body=notification_body,
            notification_tag=f"one-location-share:{grant['id']}",
            request_url=_one_location_url(
                grantId=grant["id"],
                locationNotification="opened",
                section="shared",
            ),
            data={
                "grant_id": grant["id"],
                "owner_user_id": owner_user_id,
                "owner_display_label": owner_label,
                "duration_hours": str(duration) if duration is not None else "",
                "duration_mode": str(
                    grant.get("durationMode") or TIMED_LOCATION_SHARE_DURATION_MODE
                ),
                "expires_at": grant.get("expiresAt"),
                "share_kind": resolved_kind,
                **(
                    {
                        "notification_profile": "one_location_sms_emergency",
                        "notification_category": "ONE_LOCATION_SMS_EMERGENCY",
                    }
                    if resolved_kind == "sos"
                    else {}
                ),
                **({"share_message": share_message} if share_message else {}),
            },
        )

    def _lock_circle_share_eligibility(
        self,
        conn: Any,
        *,
        owner_user_id: str,
        recipient_user_id: str,
        requested_circle_id: str | None,
        require_owned_person_circle: bool = False,
    ) -> str | None:
        """Lock and revalidate a relationship before an authority mutation.

        Circle and membership locks deliberately follow the same order as
        membership removal: Circle first, memberships second. A share that
        wins the lock commits before removal, so removal revokes it; a removal
        that wins first makes the revalidation fail closed.
        """
        cleaned_circle_id: str | None = None
        if requested_circle_id is not None:
            try:
                cleaned_circle_id = str(UUID(str(requested_circle_id)))
            except (TypeError, ValueError, AttributeError) as exc:
                raise OneLocationAgentError(
                    "LOCATION_CIRCLE_NOT_FOUND",
                    "Circle not found.",
                    status_code=404,
                ) from exc

        if cleaned_circle_id is None:
            connection_row = (
                conn.execute(
                    text(
                        """
                        SELECT 1
                        FROM connections connection
                        JOIN connection_origins origin
                          ON origin.connection_id = connection.id
                         AND origin.status = 'active'
                         AND origin.origin_kind <> 'named_circle'
                        WHERE connection.status = 'active'
                          AND (
                            (
                              connection.user_a_id = :owner_user_id
                              AND connection.user_b_id = :recipient_user_id
                            )
                            OR
                            (
                              connection.user_b_id = :owner_user_id
                              AND connection.user_a_id = :recipient_user_id
                            )
                          )
                        LIMIT 1
                        FOR SHARE OF connection, origin
                        """
                    ),
                    {
                        "owner_user_id": owner_user_id,
                        "recipient_user_id": recipient_user_id,
                    },
                )
                .mappings()
                .first()
            )
            if connection_row:
                return None

            candidate_row = (
                conn.execute(
                    text(
                        """
                        SELECT mine.circle_id::text AS circle_id
                        FROM one_location_circle_memberships mine
                        JOIN one_location_circle_memberships theirs
                          ON theirs.circle_id = mine.circle_id
                         AND theirs.user_id = :recipient_user_id
                         AND theirs.status = 'active'
                        JOIN one_location_circles circle
                          ON circle.id = mine.circle_id
                         AND circle.status = 'active'
                         -- A product-managed Circle lists people together without introducing
                         -- them, and this arm never said so. It joins membership to membership
                         -- and never mentions `circle.owner_user_id`, so two people became
                         -- eligible for each other's live location the moment they shared a
                         -- Circle -- and `list_verified_recipients` uses the same arm, so each
                         -- appeared in the other's share picker by name.
                         --
                         -- On the SMS Circle that is ten strangers, and contradicts that
                         -- Circle's own design note. On a Trusted Circle holding every
                         -- connection it would be every PAIR of your connections: 19,900 edges
                         -- at 200 connections, none of them consented to. An auto-share hook
                         -- was removed from `accept_request` once already for a smaller
                         -- version of this.
                         --
                         -- So for a Circle the product manages, one side has to be its owner.
                         -- Circles a person made themselves are untouched: those members chose
                         -- each other's company.
                         -- Trusted is excluded outright, not merely owner-scoped.
                         -- Everyone in it is already a connection, so they satisfy the
                         -- connection arm above and lose nothing here. What it closes is the
                         -- other direction: contact sync (#5458) puts matched people into
                         -- Trusted before they have accepted anything, and membership must not
                         -- be what makes them shareable. Authority comes from the connection.
                         -- Trusted records who you are connected to; it never decides who can
                         -- see you.
                         AND circle.system_kind IS DISTINCT FROM 'trusted'
                         AND (
                           (circle.system_kind IS NULL AND NOT circle.is_system)
                           OR circle.owner_user_id = mine.user_id
                           OR circle.owner_user_id = theirs.user_id
                         )
                        WHERE mine.user_id = :owner_user_id
                          AND mine.status = 'active'
                        ORDER BY mine.joined_at, mine.circle_id
                        LIMIT 1
                        """
                    ),
                    {
                        "owner_user_id": owner_user_id,
                        "recipient_user_id": recipient_user_id,
                    },
                )
                .mappings()
                .first()
            )
            cleaned_circle_id = (
                str(candidate_row.get("circle_id") or "").strip() if candidate_row else None
            )

        if not cleaned_circle_id:
            raise OneLocationAgentError(
                "LOCATION_RECIPIENT_NOT_CONNECTED",
                LOCATION_PEER_NOT_ELIGIBLE_MESSAGE,
                status_code=403,
            )

        circle_row = (
            conn.execute(
                text(
                    """
                    SELECT id
                    FROM one_location_circles
                    WHERE id = CAST(:circle_id AS UUID)
                      AND status = 'active'
                      AND (
                        CAST(:require_owned_person_circle AS BOOLEAN) IS FALSE
                        OR (
                          owner_user_id = :owner_user_id
                          AND (
                            (system_kind IS NULL AND NOT is_system)
                            OR system_kind = 'sms'
                          )
                        )
                      )
                    FOR SHARE
                    """
                ),
                {
                    "circle_id": cleaned_circle_id,
                    "owner_user_id": owner_user_id,
                    "require_owned_person_circle": require_owned_person_circle,
                },
            )
            .mappings()
            .first()
        )
        if not circle_row:
            raise OneLocationAgentError(
                "LOCATION_RECIPIENT_NOT_CONNECTED",
                LOCATION_PEER_NOT_ELIGIBLE_MESSAGE,
                status_code=403,
            )

        membership_rows = (
            conn.execute(
                text(
                    """
                    SELECT user_id
                    FROM one_location_circle_memberships
                    WHERE circle_id = CAST(:circle_id AS UUID)
                      AND user_id IN (:owner_user_id, :recipient_user_id)
                      AND status = 'active'
                    ORDER BY user_id
                    FOR SHARE
                    """
                ),
                {
                    "circle_id": cleaned_circle_id,
                    "owner_user_id": owner_user_id,
                    "recipient_user_id": recipient_user_id,
                },
            )
            .mappings()
            .all()
        )
        locked_users = {str(row.get("user_id") or "").strip() for row in membership_rows}
        if locked_users != {owner_user_id, recipient_user_id}:
            raise OneLocationAgentError(
                "LOCATION_RECIPIENT_NOT_CONNECTED",
                LOCATION_PEER_NOT_ELIGIBLE_MESSAGE,
                status_code=403,
            )
        return cleaned_circle_id

    def _lock_active_normal_grant_authority(
        self,
        conn: Any,
        *,
        grant_id: str | None,
        owner_user_id: str,
        recipient_user_id: str,
    ) -> bool:
        """Lock the live non-SOS grant that authorizes an extension ask."""
        cleaned_grant_id = str(grant_id or "").strip()
        if not cleaned_grant_id:
            return False
        row = (
            conn.execute(
                text(
                    """
                    SELECT id
                    FROM one_location_share_grants
                    WHERE id = CAST(:grant_id AS UUID)
                      AND owner_user_id = :owner_user_id
                      AND recipient_user_id = :recipient_user_id
                      AND status = 'active'
                      AND (expires_at IS NULL OR expires_at > NOW())
                    """  # nosec B608 # the appended lane predicate is a
                    # module-level constant of static SQL and every value,
                    # including the lane flag, remains a bound parameter.
                    + _share_lane_match_sql()
                    + """
                    LIMIT 1
                    FOR SHARE
                    """
                ),
                {
                    "grant_id": cleaned_grant_id,
                    "owner_user_id": owner_user_id,
                    "recipient_user_id": recipient_user_id,
                    "is_sos_lane": False,
                },
            )
            .mappings()
            .first()
        )
        return row is not None

    def _create_enforced_grant_row(
        self,
        *,
        owner_user_id: str,
        recipient_user_id: str,
        requested_circle_id: str | None,
        grant_params: dict[str, Any],
        replaced_grant_ids_out: list[str] | None = None,
    ) -> dict[str, Any] | None:
        """Atomically authorize and replace a relationship-backed grant."""
        share_kind = ""
        try:
            share_kind = str(
                (json.loads(grant_params.get("metadata_json") or "{}") or {}).get("share_kind")
                or ""
            )
        except (TypeError, ValueError):
            share_kind = ""
        bound_connection = getattr(self, "_key_writer_connection", None)
        transaction = (
            nullcontext(bound_connection)
            if bound_connection is not None
            else get_db().engine.begin()
        )
        try:
            with transaction as conn:
                source_circle_id = self._lock_circle_share_eligibility(
                    conn,
                    owner_user_id=owner_user_id,
                    recipient_user_id=recipient_user_id,
                    requested_circle_id=requested_circle_id,
                    require_owned_person_circle=bool(
                        grant_params.get("require_owned_source_circle")
                    ),
                )
                params = {
                    **grant_params,
                    "duration_mode": grant_params.get(
                        "duration_mode", TIMED_LOCATION_SHARE_DURATION_MODE
                    ),
                    "source_circle_id": source_circle_id,
                }
                # Replacement is scoped to ONE LANE, and there are exactly two
                # of them: the emergency lane (`share_kind == 'sos'`) and
                # everything else. An SOS grant must never supersede a normal
                # share, and a normal share must never supersede an SOS grant --
                # a person who shared their location for four hours and then
                # raised an SMS alert with the same person had the four-hour
                # share silently revoked at SEND time (#5506). This is two lanes,
                # NOT one lane per share kind: `drive_to`, `check_in`,
                # `pick_me_up` and plain `share` all sit in the non-emergency
                # lane together and go on replacing each other exactly as before.
                replaced_shares = conn.execute(
                    text(
                        """
                        UPDATE one_location_share_grants
                        SET status = 'revoked', revoked_at = NOW(), updated_at = NOW()
                        WHERE owner_user_id = :owner_user_id
                          AND recipient_user_id = :recipient_user_id
                          AND status = 'active'"""  # nosec B608 # the lane predicate
                        # below is a module-level constant of static SQL text and the
                        # lane itself is BOUND as `:is_sos_lane`; nothing
                        # caller-supplied reaches this statement.
                        + _share_lane_match_sql(pin=bool(params.get("is_one_time")))
                        + _scheduled_lane_match_sql(
                            future_scheduled=bool(params.get("is_future_scheduled"))
                        )
                        + " RETURNING id, expires_at"
                    ),
                    params,
                )
                replaced_rows = [dict(replaced) for replaced in replaced_shares.mappings().all()]
                # Refusing rolls the lane replacement back in the same transaction.
                # A timed rule cannot shorten an independently authorized longer share.
                if params.get("auto_approve_until") is not None and any(
                    replaced.get("expires_at") is None
                    or replaced["expires_at"] > params["expires_at"]
                    for replaced in replaced_rows
                ):
                    raise OneLocationAgentError(
                        "LOCATION_AUTO_APPROVE_EXISTING_SHARE",
                        "An existing share lasts longer. Review this request.",
                        status_code=409,
                    )
                row = (
                    conn.execute(
                        text(
                            """
                            INSERT INTO one_location_share_grants (
                              owner_user_id, recipient_user_id, recipient_key_id, status,
                              consent_scope, capability_scopes, duration_hours, expires_at,
                              duration_mode, source_circle_id,
                              share_mode, precision, starts_at, task_label, calendar_event_id,
                              created_at, updated_at, metadata
                            )
                            VALUES (
                              :owner_user_id, :recipient_user_id, :recipient_key_id, 'active',
                              'cap.location.live.view', CAST(:capability_scopes AS JSONB),
                              :duration_hours, :expires_at, :duration_mode,
                              CAST(:source_circle_id AS UUID),
                              :share_mode, :precision, :starts_at, :task_label, :calendar_event_id,
                              NOW(), NOW(),
                              CAST(:metadata_json AS JSONB)
                            )
                            RETURNING *,
                              :recipient_display_name AS recipient_display_name,
                              :recipient_phone_number AS recipient_phone_number
                            """
                        ),
                        params,
                    )
                    .mappings()
                    .first()
                )
                if not row:
                    return None
                conn.execute(
                    text(
                        """
                        INSERT INTO one_location_events (
                          owner_user_id, actor_user_id, recipient_user_id,
                          grant_id, event_type, metadata, created_at
                        )
                        VALUES (
                          :owner_user_id, :owner_user_id, :recipient_user_id,
                          CAST(:grant_id AS UUID), 'location_share_created',
                          CAST(:event_metadata_json AS JSONB), NOW()
                        )
                        """
                    ),
                    {
                        **params,
                        "grant_id": str(row.get("id") or ""),
                        "event_metadata_json": _json_param(
                            {
                                "duration_hours": params["duration_hours"],
                                "duration_mode": params["duration_mode"],
                                "counterpart_label": str(
                                    params.get("recipient_display_name") or ""
                                ).strip()
                                or "A trusted person",
                                # The Feed fan-out suppresses the generic
                                # share-created row when request approval writes
                                # its richer event immediately afterwards.
                                "reason": str(params.get("event_reason") or ""),
                                # The lane, for the same reason the sibling
                                # emission above carries it: this is the enforced
                                # write path, and a share created through a
                                # relationship must reach the Feed describing the
                                # same lane as one created without.
                                "share_kind": share_kind,
                            }
                        ),
                    },
                )
                replaced_metadata_json = _json_param(
                    _replaced_revoked_event_metadata(
                        is_sos_lane=bool(params.get("is_sos_lane")),
                        new_grant_id=str(row.get("id") or ""),
                        counterpart_label=(
                            str(params.get("recipient_display_name") or "").strip()
                            or "A trusted person"
                        ),
                    )
                )
                for replaced in replaced_rows:
                    replaced_id = str(replaced.get("id") or "")
                    if not replaced_id:
                        continue
                    conn.execute(
                        text(
                            """
                            INSERT INTO one_location_events (
                              owner_user_id, actor_user_id, recipient_user_id,
                              grant_id, event_type, metadata, created_at
                            )
                            VALUES (
                              :owner_user_id, :owner_user_id, :recipient_user_id,
                              CAST(:grant_id AS UUID), 'location_share_revoked',
                              CAST(:event_metadata_json AS JSONB), NOW()
                            )
                            """
                        ),
                        {
                            **params,
                            "grant_id": replaced_id,
                            "event_metadata_json": replaced_metadata_json,
                        },
                    )
                if replaced_grant_ids_out is not None and replaced_rows:
                    replaced_grant_ids_out.extend(str(item["id"]) for item in replaced_rows)
                return dict(row)
        except OneLocationAgentError:
            raise
        except Exception as exc:
            if is_account_deletion_write_guard(exc):
                raise OneLocationAgentError(
                    LOCATION_PEER_UNAVAILABLE, LOCATION_PEER_UNAVAILABLE_MESSAGE, status_code=409
                ) from None
            logger.exception("one_location.create_grant_transaction_failed")
            raise OneLocationAgentError(
                "LOCATION_GRANT_CREATE_FAILED",
                "Could not create the location share.",
                status_code=500,
            ) from exc

    def _extended_trips_supported(self) -> bool:
        # Resolve the same relation as the writer on this database connection.
        # A missing, unvalidated, shadowed or different predicate stays closed.
        try:
            row = self._execute_one(
                """SELECT COUNT(*) = 1 AND bool_and(
                     c.conname = 'one_location_share_grants_duration_contract'
                     AND c.convalidated AND NOT c.connoinherit
                     AND pg_catalog.pg_get_constraintdef(c.oid) = :definition
                   ) AS supported
                   FROM pg_catalog.pg_constraint c
                   JOIN pg_catalog.pg_class r ON r.oid = c.conrelid
                   JOIN pg_catalog.pg_attribute a ON a.attrelid = r.oid
                     AND a.attname = 'duration_hours' AND a.attnum = ANY(c.conkey)
                   WHERE c.conrelid = pg_catalog.to_regclass('one_location_share_grants')
                     AND c.contype = 'c' AND r.relpersistence = 'p' AND r.relkind = 'r'""",
                {"definition": _TRIP_CONSTRAINT},
            )
        except (DatabaseExecutionError, SQLAlchemyError):
            return False
        return bool(row and row.get("supported") is True)

    def require_circle_trip_duration(
        self,
        hours: float | None,
        *,
        starts_at: datetime | None = None,
        ends_at: datetime | None = None,
        supported: Callable[[], bool] | None = None,
    ) -> None:
        # Compare exact timestamps before the display duration is rounded to
        # hundredths of an hour. A scheduled start can itself be days away.
        extended = (hours is not None and hours > MAX_LOCATION_SHARE_HOURS) or (
            starts_at is not None
            and ends_at is not None
            and ends_at - starts_at > timedelta(hours=MAX_LOCATION_SHARE_HOURS)
        )
        if extended and not (supported or self._extended_trips_supported)():
            raise OneLocationAgentError(
                "LOCATION_CIRCLE_TRIP_UNAVAILABLE",
                "Circle trips longer than 24 hours are unavailable. Choose 24 hours or less and review again.",
                status_code=409,
            )

    def _resolve_grant_duration(
        self,
        *,
        duration_hours: float | None,
        duration_mode: str | None,
        share_kind: str,
        source_circle_id: str | None,
        starts_at: datetime | None,
        reviewed_expires_at: datetime | str | None,
        now: datetime,
    ) -> tuple[float | None, datetime | None, str, bool]:
        """Resolve consent terms identically for scheduled and atomic grants."""
        duration_anchor = starts_at if (starts_at is not None and starts_at > now) else now
        trip_max = (
            MAX_SCHEDULED_TRIP_SHARE_HOURS
            if source_circle_id
            and (starts_at is not None or (duration_hours or 0) > MAX_LOCATION_SHARE_HOURS)
            else None
        )
        duration, expires_at, resolved_duration_mode = _resolve_share_duration(
            duration_hours=duration_hours,
            duration_mode=duration_mode,
            share_kind=share_kind,
            now=duration_anchor,
            max_hours=trip_max,
        )
        reviewed_expires_dt = (
            _parse_datetime(reviewed_expires_at, field_name="expiresAt")
            if reviewed_expires_at is not None
            else None
        )
        if resolved_duration_mode == TIMED_LOCATION_SHARE_DURATION_MODE and source_circle_id:
            self.require_circle_trip_duration(
                duration_hours, starts_at=duration_anchor, ends_at=reviewed_expires_dt
            )
        if (
            reviewed_expires_dt is not None
            and resolved_duration_mode == TIMED_LOCATION_SHARE_DURATION_MODE
        ):
            if reviewed_expires_dt <= duration_anchor:
                raise OneLocationAgentError(
                    "LOCATION_GRANT_EXPIRED",
                    "The reviewed location share end time has already passed.",
                    status_code=409,
                )
            return duration, reviewed_expires_dt, resolved_duration_mode, True
        return (
            duration,
            expires_at,
            resolved_duration_mode,
            duration_anchor > now and expires_at is not None,
        )

    def create_grant(
        self,
        *,
        owner_user_id: str,
        recipient_user_id: str,
        recipient_key_id: str | None,
        duration_hours: float | None,
        duration_mode: str = TIMED_LOCATION_SHARE_DURATION_MODE,
        reason: str | None = None,
        share_kind: str | None = None,
        source_circle_id: str | None = None,
        require_recipient_phone_verified: bool = False,
        enforce_connection: bool = False,
        require_owned_source_circle: bool = False,
        source: str | None = None,
        share_mode: str | None = "live",
        precision: str | None = None,
        starts_at: datetime | str | None = None,
        task_label: str | None = None,
        calendar_event_id: str | None = None,
        notify_without_location: bool = False,
        _key_writer_guarded: bool = False,
        _auto_approve_until: datetime | None = None,
        _reviewed_expires_at: datetime | str | None = None,
        _replaced_grant_ids_out: list[str] | None = None,
    ) -> dict[str, Any]:
        if share_kind == "pin":
            raise OneLocationAgentError(
                "LOCATION_PIN_ENVELOPE_REQUIRED",
                "A pin must be shared with its encrypted location.",
                status_code=422,
            )
        if owner_user_id == recipient_user_id:
            raise OneLocationAgentError(
                "LOCATION_RECIPIENT_SELF",
                "Choose a different verified recipient.",
                status_code=422,
            )
        if not _key_writer_guarded:
            self._assert_location_accounts_active(owner_user_id, recipient_user_id)
            resolved_kind = share_kind or _classify_share_kind(reason)
            _assert_sharing_not_off(
                self._execute_one,
                owner_user_id=owner_user_id,
                share_kind=resolved_kind,
            )
            from hushh_mcp.services.product_value_receipts import (
                capture_value_epoch_sync,
                record_location_effect_sync,
            )

            value_epoch = capture_value_epoch_sync(owner_user_id)
            replaced_grant_ids: list[str] = []
            with self._key_bound_writer_guard(
                owner_user_id=owner_user_id,
                recipient_user_id=recipient_user_id,
            ):
                grant = self.create_grant(
                    owner_user_id=owner_user_id,
                    recipient_user_id=recipient_user_id,
                    recipient_key_id=recipient_key_id,
                    duration_hours=duration_hours,
                    duration_mode=duration_mode,
                    reason=reason,
                    share_kind=share_kind,
                    source_circle_id=source_circle_id,
                    require_recipient_phone_verified=require_recipient_phone_verified,
                    enforce_connection=enforce_connection,
                    require_owned_source_circle=require_owned_source_circle,
                    source=source,
                    share_mode=share_mode,
                    precision=precision,
                    starts_at=starts_at,
                    task_label=task_label,
                    calendar_event_id=calendar_event_id,
                    notify_without_location=notify_without_location,
                    _key_writer_guarded=True,
                    _reviewed_expires_at=_reviewed_expires_at,
                    _replaced_grant_ids_out=replaced_grant_ids,
                    _auto_approve_until=_auto_approve_until,
                )
            if grant.get("id") and resolved_kind in {"share", "check_in", "pin", "sos"}:
                self._after_location_commit(
                    lambda: record_location_effect_sync(
                        user_id=owner_user_id,
                        kind=("sos_alert" if resolved_kind == "sos" else "private_share"),
                        source_id=str(grant["id"]),
                        generation=value_epoch,
                    )
                )

            self._send_replaced_grant_revoked_notifications(
                replaced_grant_ids=replaced_grant_ids,
                owner_user_id=owner_user_id,
                recipient_user_id=recipient_user_id,
                new_grant_id=str(grant.get("id") or ""),
                is_sos_lane=_is_sos_lane(resolved_kind),
            )
            if reason != "request_approved" and (resolved_kind != "sos" or notify_without_location):
                self._send_location_share_created_notification(
                    grant=grant,
                    owner_user_id=owner_user_id,
                    recipient_user_id=recipient_user_id,
                    duration=_duration_metadata_value(grant.get("durationHours")),
                    reason=reason,
                    resolved_kind=resolved_kind,
                )
            return grant
        # The pre-check must use exactly the relationship the authoritative
        # mutation below (`_create_enforced_grant_row`) will re-validate under
        # lock: a direct connection OR shared active Circle membership. A
        # narrower gate here rejects Circle-only peers that the recipient
        # picker legitimately offers, which is a rejection the user cannot act
        # on.
        if enforce_connection and not self._is_location_peer_eligible(
            owner_user_id=owner_user_id,
            other_user_id=recipient_user_id,
            source_circle_id=source_circle_id,
        ):
            raise OneLocationAgentError(
                "LOCATION_RECIPIENT_NOT_CONNECTED",
                LOCATION_PEER_NOT_ELIGIBLE_MESSAGE,
                status_code=403,
            )
        if require_owned_source_circle and not source_circle_id:
            raise OneLocationAgentError(
                "LOCATION_AUTO_APPROVE_SCOPE_INVALID",
                "Choose who can be auto-approved.",
                status_code=422,
            )
        starts_at_dt = (
            _parse_datetime(starts_at, field_name="startsAt") if starts_at is not None else None
        )
        now_utc = _utcnow()
        resolved_kind = share_kind or _classify_share_kind(reason)
        duration, expires_at, resolved_duration_mode, explicit_expiry_override = (
            self._resolve_grant_duration(
                duration_hours=duration_hours,
                duration_mode=duration_mode,
                share_kind=resolved_kind,
                source_circle_id=source_circle_id,
                starts_at=starts_at_dt,
                reviewed_expires_at=_reviewed_expires_at,
                now=now_utc,
            )
        )
        if _auto_approve_until is not None:
            # The request duration was validated above. A rule ending in five
            # minutes may grant five minutes despite the normal 15-minute minimum.
            if expires_at is None or duration is None or not enforce_connection:
                raise OneLocationAgentError(
                    "LOCATION_AUTO_APPROVE_RULE_INVALID", "Review this request.", status_code=409
                )
            expires_at = min(expires_at, _auto_approve_until)
            remaining = (expires_at - _utcnow()).total_seconds()
            if remaining <= 0:
                raise OneLocationAgentError(
                    "LOCATION_AUTO_APPROVE_RULE_STALE",
                    "The automatic approval window ended.",
                    status_code=409,
                )
            # The NUMERIC(6,2) duration is only a display value. Access and
            # the signed capability both use the exact timestamp below.
            duration = max(0.01, round(remaining / 3600, 2))
            explicit_expiry_override = True
        if (
            resolved_kind == "sos"
            and reason != "emergency_override"
            and not self._is_sms_contact(
                owner_user_id=owner_user_id, contact_user_id=recipient_user_id
            )
        ):
            raise OneLocationAgentError(
                "LOCATION_SMS_CONTACT_REQUIRED",
                "This person is not in your SMS contacts.",
                status_code=403,
            )
        recipient = self._recipient_key_row(
            recipient_user_id=recipient_user_id,
            recipient_key_id=recipient_key_id,
            require_phone_verified=require_recipient_phone_verified,
        )
        key_id = str(recipient.get("key_id") or "")
        capability = (
            self._mint_grant_capability_token(
                owner_user_id=owner_user_id,
                recipient_user_id=recipient_user_id,
                duration_hours=duration,
                **({"expires_at": expires_at} if explicit_expiry_override and expires_at else {}),
            )
            if duration is not None
            else None
        )
        normalized_share_mode = str(share_mode or "live").strip().lower() or "live"
        if normalized_share_mode not in {"live", "static_pin", "task_bound"}:
            raise OneLocationAgentError(
                "LOCATION_SHARE_MODE_INVALID",
                "Unsupported location share mode.",
                status_code=422,
            )
        normalized_precision = str(precision or "").strip().lower() or None
        if normalized_precision is not None and normalized_precision not in {
            "precise",
            "approximate",
            "city",
        }:
            raise OneLocationAgentError(
                "LOCATION_PRECISION_INVALID",
                "Unsupported location precision.",
                status_code=422,
            )
        cleaned_task_label = str(task_label).strip()[:120] if task_label else None
        cleaned_calendar_event_id = (
            str(calendar_event_id).strip()[:128] if calendar_event_id else None
        )
        metadata = {
            "reason": reason or "owner_approved",
            "share_kind": resolved_kind,
            "duration_mode": resolved_duration_mode,
            "capability_scope": LOCATION_GRANT_CONSENT_SCOPE,
        }
        if normalized_share_mode != "live":
            metadata["share_mode"] = normalized_share_mode
        if normalized_precision:
            metadata["precision"] = normalized_precision
        if starts_at is not None:
            metadata["starts_at"] = (
                starts_at.isoformat() if isinstance(starts_at, datetime) else str(starts_at)
            )
        if cleaned_task_label:
            metadata["task_label"] = cleaned_task_label
        if cleaned_calendar_event_id:
            metadata["calendar_event_id"] = cleaned_calendar_event_id
        if capability is not None:
            metadata["capability_token"] = capability["token"]
        # Which of the two replacement lanes this grant lands in. Bound into
        # BOTH write paths below -- the enforced transaction reads it out of
        # `grant_params`, the non-enforced branch binds it on its own revoke.
        is_sos_lane = _is_sos_lane(resolved_kind)
        is_future_scheduled = bool(starts_at_dt is not None and starts_at_dt > now_utc)
        grant_params = {
            "owner_user_id": owner_user_id,
            "recipient_user_id": recipient_user_id,
            "recipient_key_id": key_id,
            "is_sos_lane": is_sos_lane,
            "is_future_scheduled": is_future_scheduled,
            "is_one_time": _is_one_time_grant(resolved_kind, normalized_share_mode),
            "capability_scopes": _json_param(LOCATION_CAPABILITY_SCOPES),
            "duration_hours": duration,
            "expires_at": expires_at,
            "auto_approve_until": _auto_approve_until,
            "duration_mode": resolved_duration_mode,
            "source_circle_id": source_circle_id,
            "share_mode": normalized_share_mode,
            "precision": normalized_precision,
            "starts_at": starts_at_dt,
            "task_label": cleaned_task_label,
            "calendar_event_id": cleaned_calendar_event_id,
            "require_owned_source_circle": require_owned_source_circle,
            # Feed de-duplication needs this exact internal marker for request
            # approval. Do not fan arbitrary owner notes into event metadata.
            "event_reason": "request_approved" if reason == "request_approved" else "",
            "metadata_json": _json_param(metadata),
            "recipient_display_name": recipient.get("display_name"),
            "recipient_phone_number": recipient.get("phone_number"),
        }
        row: dict[str, Any] | None
        replaced_ids: list[str] = []
        if enforce_connection:
            row = self._create_enforced_grant_row(
                owner_user_id=owner_user_id,
                recipient_user_id=recipient_user_id,
                requested_circle_id=source_circle_id,
                grant_params=grant_params,
                replaced_grant_ids_out=replaced_ids,
            )
        else:
            # Same two-lane replacement rule as the enforced path above: an
            # SOS grant never supersedes a normal share and vice versa, and the
            # split is `sos` vs everything-else rather than one lane per share
            # kind. This is the branch `approve_request` reaches (it calls
            # `create_grant` without `enforce_connection`), so approving a
            # plain access request must not tear down a live SOS share either.
            replaced_rows = self._execute_many(
                """
                UPDATE one_location_share_grants
                SET status = 'revoked', revoked_at = NOW(), updated_at = NOW()
                WHERE owner_user_id = :owner_user_id
                  AND recipient_user_id = :recipient_user_id
                  AND status = 'active'"""  # nosec B608 # the lane predicate below
                # is a module-level constant of static SQL text and the lane itself is
                # BOUND as `:is_sos_lane`; nothing caller-supplied reaches this
                # statement.
                + _share_lane_match_sql(
                    pin=_is_one_time_grant(resolved_kind, normalized_share_mode)
                )
                + _scheduled_lane_match_sql(future_scheduled=is_future_scheduled)
                + """
                RETURNING id
                """,
                {
                    "owner_user_id": owner_user_id,
                    "recipient_user_id": recipient_user_id,
                    "is_sos_lane": is_sos_lane,
                },
            )
            replaced_ids = [str(item["id"]) for item in replaced_rows]
            row = self._execute_one(
                """
                INSERT INTO one_location_share_grants (
                  owner_user_id, recipient_user_id, recipient_key_id, status,
                  consent_scope, capability_scopes, duration_hours, expires_at,
                  duration_mode, source_circle_id,
                  share_mode, precision, starts_at, task_label, calendar_event_id,
                  created_at, updated_at, metadata
                )
                VALUES (
                  :owner_user_id, :recipient_user_id, :recipient_key_id, 'active',
                  'cap.location.live.view', CAST(:capability_scopes AS JSONB),
                  :duration_hours, :expires_at, :duration_mode,
                  CAST(:source_circle_id AS UUID),
                  :share_mode, :precision, :starts_at, :task_label, :calendar_event_id,
                  NOW(), NOW(),
                  CAST(:metadata_json AS JSONB)
                )
                RETURNING *,
                  :recipient_display_name AS recipient_display_name,
                  :recipient_phone_number AS recipient_phone_number
                """,
                grant_params,
            )
        # Named distinctly from the early-return `grant` above: that one is
        # this same function's own recursive result once the writer guard is
        # held, this one is the row this call itself just wrote. Both are
        # real dict[str, Any] payloads -- reusing one name across the two
        # would make mypy infer the type from whichever assignment it sees
        # first and flag the other as incompatible (the same class of issue
        # UNTIL_STOPPED_LOCATION_SHARE_DURATION_MODE's join hit above).
        created_grant = self._grant_payload(row)
        if not created_grant:
            raise OneLocationAgentError(
                "LOCATION_GRANT_CREATE_FAILED",
                "Could not create the location share.",
                status_code=500,
            )
        if not enforce_connection:
            recipient_label = str(recipient.get("display_name") or "").strip() or "A trusted person"
            self._insert_event(
                owner_user_id=owner_user_id,
                actor_user_id=owner_user_id,
                recipient_user_id=recipient_user_id,
                grant_id=created_grant["id"],
                event_type="location_share_created",
                metadata={
                    "duration_hours": _duration_metadata_value(duration),
                    "duration_mode": resolved_duration_mode,
                    "counterpart_label": recipient_label,
                    # WHICH LANE STARTED.
                    #
                    # The grant row has carried `share_kind` since #5552 and the
                    # revoke event carries it too, but this event -- the one that
                    # announces the share -- never did. `share_kind` is the only
                    # field separating the emergency SMS lane from an ordinary
                    # share, so without it the Feed rendered an SOS as "You
                    # started sharing location" and, when it ended, correctly as
                    # an SOS: one alert narrated by two different vocabularies.
                    #
                    # The recipient's row is a copy of this metadata (the fan-out
                    # trigger in migration 152 adds only `feed_audience`), so
                    # writing it here fixes the sender's Feed and the recipient's
                    # Feed in one place.
                    "share_kind": resolved_kind,
                    # Why this grant exists. The audit ledger keeps the row
                    # either way; the Feed fan-out trigger reads this to drop
                    # the duplicate. Approving a request already writes
                    # `location_access_approved` right after this call, and one
                    # tap that produces two Feed rows reads as two things
                    # happening. Same rule the notification below applies.
                    "reason": reason or "",
                },
                required=True,
            )
            self._insert_replaced_grant_revoked_events(
                replaced_grant_ids=replaced_ids,
                owner_user_id=owner_user_id,
                recipient_user_id=recipient_user_id,
                counterpart_label=recipient_label,
                new_grant_id=str(created_grant["id"]),
                is_sos_lane=is_sos_lane,
            )
        if _replaced_grant_ids_out is not None:
            _replaced_grant_ids_out.extend(replaced_ids)
        return created_grant

    def create_grant_with_initial_envelope(
        self,
        *,
        owner_user_id: str,
        recipient_user_id: str,
        recipient_key_id: str | None,
        duration_hours: float | None,
        client_operation_id: str,
        confirmed_at: datetime | str,
        command_operation_id: str | None = None,
        command_directive_id: str | None = None,
        envelope: dict[str, Any],
        duration_mode: str = TIMED_LOCATION_SHARE_DURATION_MODE,
        reason: str | None = None,
        share_kind: str | None = None,
        source_circle_id: str | None = None,
        require_recipient_phone_verified: bool = False,
        enforce_connection: bool = False,
        share_mode: str | None = "live",
        precision: str | None = None,
        starts_at: datetime | str | None = None,
        task_label: str | None = None,
        calendar_event_id: str | None = None,
        _reviewed_expires_at: datetime | str | None = None,
    ) -> dict[str, Any]:
        """Atomically replace a grant and persist its first ciphertext envelope.

        Deterministic IDs and an exact request fingerprint make retries safe
        after ambiguous network responses. A transaction-scoped advisory lock
        serializes replacements for the owner/recipient pair; the mutation then
        runs with a fresh Postgres snapshot. The notification is emitted only
        after the transaction has durably committed.
        """

        operation_id = str(client_operation_id or "").strip()
        if command_operation_id and (
            command_operation_id != operation_id or share_kind not in {"share", "check_in"}
        ):
            raise OneLocationAgentError(
                "LOCATION_COMMAND_CHANGED", "Review this command before sharing.", status_code=409
            )
        if not operation_id or len(operation_id) > 160:
            raise OneLocationAgentError(
                "LOCATION_OPERATION_ID_INVALID",
                "A valid private-share operation id is required.",
                status_code=422,
            )
        if owner_user_id == recipient_user_id:
            raise OneLocationAgentError(
                "LOCATION_RECIPIENT_SELF",
                "Choose a different verified recipient.",
                status_code=422,
            )
        self._assert_location_accounts_active(owner_user_id, recipient_user_id)
        key_id = str(recipient_key_id or "").strip()
        if not key_id:
            raise OneLocationAgentError(
                "LOCATION_RECIPIENT_KEY_REQUIRED",
                "The approved recipient key is required.",
                status_code=422,
            )
        starts_at_dt = (
            _parse_datetime(starts_at, field_name="startsAt") if starts_at is not None else None
        )
        resolved_kind = share_kind or _classify_share_kind(reason)
        duration, expires_at, resolved_duration_mode, explicit_expiry_override = (
            self._resolve_grant_duration(
                duration_hours=duration_hours,
                duration_mode=duration_mode,
                share_kind=resolved_kind,
                source_circle_id=source_circle_id,
                starts_at=starts_at_dt,
                reviewed_expires_at=_reviewed_expires_at,
                now=_utcnow(),
            )
        )
        # Record which relationship authorized this share. When the caller names
        # a Circle it must be that Circle; otherwise a Circle-only peer still
        # gets its source Circle stamped, so revoking the Circle later revokes
        # the grant's provenance rather than leaving an unattributed share.
        grant_source_circle_id: str | None = None
        if enforce_connection:
            eligible, relationship_circle_id = self._resolve_location_peer_eligibility(
                owner_user_id=owner_user_id,
                other_user_id=recipient_user_id,
                source_circle_id=source_circle_id,
            )
            if not eligible:
                raise OneLocationAgentError(
                    "LOCATION_RECIPIENT_NOT_CONNECTED",
                    LOCATION_PEER_NOT_ELIGIBLE_MESSAGE,
                    status_code=403,
                )
            # On success this is the canonical UUID text of the Circle that
            # authorized the share (equal to the requested one when given), or
            # None when a direct connection authorized it.
            grant_source_circle_id = relationship_circle_id
        # Check-In notes are recipient information, not audit metadata. The web
        # client encrypts the note with the point; this fixed marker is the only
        # Check-In reason persisted or sent through notification metadata.
        stored_reason = _CHECK_IN_SHARE_REASON if resolved_kind == "check_in" else reason
        envelope_fields = _validated_envelope_fields(
            envelope,
            recipient_key_id=key_id,
            require_captured_at=True,
        )
        confirmed_at_value = _parse_datetime(
            confirmed_at,
            field_name="confirmedAt",
        )
        captured_at = envelope_fields["captured_at"]
        now = _utcnow()
        freshness_error = _private_share_freshness_error(
            captured_at=captured_at,
            confirmed_at=confirmed_at_value,
            now=now,
        )

        operation_fingerprint = _private_share_operation_fingerprint(
            recipient_user_id=recipient_user_id,
            recipient_key_id=key_id,
            duration_hours=duration,
            duration_mode=resolved_duration_mode,
            reason=stored_reason,
            share_kind=resolved_kind,
            confirmed_at=confirmed_at_value,
            envelope_fields=envelope_fields,
        )
        grant_id, envelope_id = _atomic_private_share_ids(
            owner_user_id=owner_user_id,
            recipient_user_id=recipient_user_id,
            client_operation_id=operation_id,
        )
        capability = (
            self._mint_grant_capability_token(
                owner_user_id=owner_user_id,
                recipient_user_id=recipient_user_id,
                duration_hours=duration,
                **({"expires_at": expires_at} if explicit_expiry_override and expires_at else {}),
            )
            if duration is not None
            else None
        )
        metadata = {
            "reason": stored_reason or "owner_approved",
            "share_kind": resolved_kind,
            "duration_mode": resolved_duration_mode,
            "capability_scope": LOCATION_GRANT_CONSENT_SCOPE,
            "client_operation_id": operation_id,
            "client_operation_fingerprint": operation_fingerprint,
            "confirmed_at": confirmed_at_value.isoformat(),
        }
        if share_mode and share_mode != "live":
            metadata["share_mode"] = share_mode
        if precision:
            metadata["precision"] = precision
        if starts_at is not None:
            metadata["starts_at"] = (
                starts_at.isoformat() if isinstance(starts_at, datetime) else str(starts_at)
            )
        if task_label:
            metadata["task_label"] = str(task_label).strip()[:120]
        if calendar_event_id:
            metadata["calendar_event_id"] = str(calendar_event_id).strip()[:128]
        if capability is not None:
            metadata["capability_token"] = capability["token"]
        metadata_json = _json_param(metadata)
        from hushh_mcp.services.product_value_receipts import (
            capture_value_epoch_sync,
            record_location_effect_sync,
        )

        value_epoch = capture_value_epoch_sync(owner_user_id) if not command_operation_id else None
        row = self._execute_atomic_private_share(
            recipient_key_lock_key=f"one-location-recipient-key:{recipient_user_id}",
            pair_lock_key=f"one-location-grant:{owner_user_id}:{recipient_user_id}",
            mutation_sql="""
            WITH replayed_grant AS MATERIALIZED (
              SELECT g.*
              FROM one_location_share_grants g
              WHERE g.id = CAST(:grant_id AS UUID)
                AND g.owner_user_id = :owner_user_id
                AND g.recipient_user_id = :recipient_user_id
              LIMIT 1
            ),
            replayed_envelope AS MATERIALIZED (
              SELECT e.*
              FROM one_location_envelopes e
              JOIN replayed_grant g
                ON g.latest_envelope_id = e.id
               AND e.id = CAST(:envelope_id AS UUID)
              LIMIT 1
            ),
            eligible_recipient AS MATERIALIZED (
              SELECT
                a.user_id, a.display_name, a.phone_number, a.phone_verified,
                k.key_id
              FROM actor_identity_cache a
              JOIN one_location_recipient_keys k ON k.user_id = a.user_id
              WHERE a.user_id = :recipient_user_id
                AND k.key_id = :recipient_key_id
                AND k.status = 'active'
                AND (
                  CAST(:require_phone_verified AS BOOLEAN) IS FALSE
                  OR a.phone_verified = TRUE
                )
                AND CAST(:freshness_valid AS BOOLEAN) IS TRUE
                AND CAST(:confirmed_at AS TIMESTAMPTZ)
                  <= NOW() + INTERVAL '30 seconds'
                AND CAST(:captured_at AS TIMESTAMPTZ)
                  <= CAST(:confirmed_at AS TIMESTAMPTZ) + INTERVAL '30 seconds'
                AND CAST(:confirmed_at AS TIMESTAMPTZ)
                    - CAST(:captured_at AS TIMESTAMPTZ)
                  <= INTERVAL '60 seconds'
                AND NOW() - CAST(:confirmed_at AS TIMESTAMPTZ)
                  <= INTERVAL '10 minutes'
                -- Same relationship rule as `_resolve_location_peer_eligibility`
                -- and `_lock_circle_share_eligibility`: a direct (non-Circle)
                -- connection origin, or shared membership of an active named
                -- Circle. Re-evaluated inside this transaction so a membership
                -- removed after the pre-check still fails closed. An explicitly
                -- requested Circle narrows this to that Circle alone.
                AND (
                  CAST(:enforce_connection AS BOOLEAN) IS FALSE
                  OR (
                    CAST(:source_circle_id AS UUID) IS NULL
                    AND EXISTS (
                      SELECT 1
                      FROM connections c
                      JOIN connection_origins origin
                        ON origin.connection_id = c.id
                       AND origin.status = 'active'
                       AND origin.origin_kind <> 'named_circle'
                      WHERE c.status = 'active'
                        AND (
                          (
                            c.user_a_id = :owner_user_id
                            AND c.user_b_id = :recipient_user_id
                          )
                          OR (
                            c.user_a_id = :recipient_user_id
                            AND c.user_b_id = :owner_user_id
                          )
                        )
                    )
                  )
                  OR EXISTS (
                    SELECT 1
                    FROM one_location_circle_memberships mine
                    JOIN one_location_circle_memberships theirs
                      ON theirs.circle_id = mine.circle_id
                     AND theirs.user_id = :recipient_user_id
                     AND theirs.status = 'active'
                    JOIN one_location_circles circle
                      ON circle.id = mine.circle_id
                     AND circle.status = 'active'
                     -- A product-managed Circle lists people together without introducing
                     -- them, and this arm never said so. It joins membership to membership
                     -- and never mentions `circle.owner_user_id`, so two people became
                     -- eligible for each other's live location the moment they shared a
                     -- Circle -- and `list_verified_recipients` uses the same arm, so each
                     -- appeared in the other's share picker by name.
                     --
                     -- On the SMS Circle that is ten strangers, and contradicts that
                     -- Circle's own design note. On a Trusted Circle holding every
                     -- connection it would be every PAIR of your connections: 19,900 edges
                     -- at 200 connections, none of them consented to. An auto-share hook
                     -- was removed from `accept_request` once already for a smaller
                     -- version of this.
                     --
                     -- So for a Circle the product manages, one side has to be its owner.
                     -- Circles a person made themselves are untouched: those members chose
                     -- each other's company.
                     -- Trusted is excluded outright, not merely owner-scoped.
                     -- Everyone in it is already a connection, so they satisfy the
                     -- connection arm above and lose nothing here. What it closes is the
                     -- other direction: contact sync (#5458) puts matched people into
                     -- Trusted before they have accepted anything, and membership must not
                     -- be what makes them shareable. Authority comes from the connection.
                     -- Trusted records who you are connected to; it never decides who can
                     -- see you.
                     AND circle.system_kind IS DISTINCT FROM 'trusted'
                     AND (
                       (circle.system_kind IS NULL AND NOT circle.is_system)
                       OR circle.owner_user_id = mine.user_id
                       OR circle.owner_user_id = theirs.user_id
                     )
                    WHERE mine.user_id = :owner_user_id
                      AND mine.status = 'active'
                      AND (
                        CAST(:source_circle_id AS UUID) IS NULL
                        OR mine.circle_id = CAST(:source_circle_id AS UUID)
                      )
                  )
                )
                AND (
                  CAST(:require_sms_contact AS BOOLEAN) IS FALSE
                  OR EXISTS (
                    SELECT 1
                    FROM one_location_sms_contacts sc
                    WHERE sc.owner_user_id = :owner_user_id
                      AND sc.contact_user_id = :recipient_user_id
                      AND NOT EXISTS (
                        SELECT 1 FROM one_location_circle_memberships sms_membership
                        JOIN one_location_circles sms_circle ON sms_circle.id=sms_membership.circle_id
                        WHERE sms_circle.owner_user_id=:owner_user_id AND sms_circle.is_system AND sms_circle.system_kind='sms'
                          AND sms_membership.user_id=:recipient_user_id
                      )
                  )
                  -- ...or a member of the owner's emergency Circle.
                  --
                  -- Since #5426 the SMS Circle IS the emergency list, and the
                  -- screen picks SOS recipients from its roster
                  -- (app/one/location/page.tsx). This gate never learned that:
                  -- it still asked `one_location_sms_contacts`, which the
                  -- Circle detail screen does not write. So anybody added the
                  -- way the product now tells you to add them was accepted by
                  -- the UI and refused here, with LOCATION_SMS_CONTACT_REQUIRED
                  -- -- at the moment an SOS was being sent.
                  --
                  -- A widening of an emergency gate, so it is worth being
                  -- precise about what it opens: only the owner's own system
                  -- Circle, only active memberships, and only a roster the
                  -- owner curated by hand. It is safe to widen to it only
                  -- because the same commit stops a system Circle from ever
                  -- having a join code -- without that, redeeming a code was a
                  -- way into this roster.
                  OR EXISTS (
                    SELECT 1
                    FROM one_location_circle_memberships membership
                    JOIN one_location_circles circle
                      ON circle.id = membership.circle_id
                     AND circle.owner_user_id = :owner_user_id
                     AND circle.is_system AND circle.system_kind = 'sms'
                     AND circle.status = 'active'
                    WHERE membership.user_id = :recipient_user_id
                      AND membership.status = 'active'
                  )
                )
              LIMIT 1
            ),
            revoked_grants AS (
              -- Replace only the same lane (live, one-time pin, or SOS).
              UPDATE one_location_share_grants g
              SET status = 'revoked', revoked_at = NOW(), updated_at = NOW()
              WHERE g.owner_user_id = :owner_user_id
                AND g.recipient_user_id = :recipient_user_id
                AND g.status = 'active'"""  # nosec B608 # the lane predicate below
            # is a module-level constant of static SQL text with a fixed alias
            # substituted, and the lane itself is BOUND as `:is_sos_lane`; nothing
            # caller-supplied reaches this statement.
            + _share_lane_match_sql("g", pin=_is_one_time_grant(resolved_kind, share_mode))
            + _scheduled_lane_match_sql(future_scheduled=False, alias="g")
            + """
                AND EXISTS (SELECT 1 FROM eligible_recipient)
                AND NOT EXISTS (SELECT 1 FROM replayed_grant)
              RETURNING g.id, g.status, g.revoked_at, g.updated_at
            ),
            created_grant AS (
              INSERT INTO one_location_share_grants (
                id, owner_user_id, recipient_user_id, recipient_key_id,
                status, consent_scope, capability_scopes, duration_hours,
                expires_at, duration_mode, source_circle_id, latest_envelope_id, created_at, updated_at, metadata
              )
              SELECT
                CAST(:grant_id AS UUID),
                :owner_user_id, :recipient_user_id, :recipient_key_id, 'active',
                'cap.location.live.view', CAST(:capability_scopes AS JSONB),
                :duration_hours, :expires_at, :duration_mode,
                CAST(:source_circle_id AS UUID), CAST(:envelope_id AS UUID), NOW(), NOW(),
                CAST(:metadata_json AS JSONB) || jsonb_build_object(
                  'replaced_grants', COALESCE((
                    SELECT jsonb_agg(jsonb_build_object(
                      'id', id, 'status', status,
                      'revokedAt', revoked_at, 'updatedAt', updated_at
                    )) FROM revoked_grants
                  ), '[]'::jsonb)
                )
              FROM eligible_recipient
              CROSS JOIN (SELECT COUNT(*) FROM revoked_grants) revoke_barrier
              WHERE NOT EXISTS (SELECT 1 FROM replayed_grant)
              RETURNING *
            ),
            created_envelope AS (
              INSERT INTO one_location_envelopes (
                id, grant_id, owner_user_id, recipient_user_id,
                recipient_key_id, algorithm, ciphertext, iv,
                sender_ephemeral_public_key_jwk, captured_at, source_platform,
                publication_context, created_at, metadata
              )
              SELECT
                CAST(:envelope_id AS UUID),
                g.id, g.owner_user_id, g.recipient_user_id, g.recipient_key_id,
                :algorithm, :ciphertext, :iv, CAST(:sender_key AS JSONB),
                :captured_at, :source_platform, :publication_context, NOW(),
                CAST(:envelope_metadata_json AS JSONB)
              FROM created_grant g
              RETURNING *
            ),
            completed_grant AS (
              -- Sibling CTE writes share one snapshot: an UPDATE cannot see
              -- the grant just inserted above. Insert its deterministic
              -- envelope pointer up front, then consume both RETURNING rows.
              -- Foreign keys validate after this whole statement finishes.
              SELECT g.* FROM created_grant g
              JOIN created_envelope e ON e.grant_id = g.id
            ),
            created_grant_event AS (
              INSERT INTO one_location_events (
                owner_user_id, actor_user_id, recipient_user_id, grant_id,
                event_type, metadata, created_at
              )
              SELECT
                g.owner_user_id, g.owner_user_id, g.recipient_user_id, g.id,
                'location_share_created',
                jsonb_build_object(
                  'duration_hours', g.duration_hours,
                  'duration_mode', g.duration_mode,
                  'counterpart_label', COALESCE(NULLIF(e.display_name, ''), 'A trusted person'),
                  -- The lane, carried straight off the grant that was just
                  -- written. This is the path the SMS (Save my Soul) alert
                  -- itself takes, so without it the one share that most needs
                  -- to be told apart was the one the Feed could not tell apart.
                  'share_kind', COALESCE(NULLIF(g.metadata ->> 'share_kind', ''), 'standard')
                ),
                NOW()
              FROM completed_grant g
              CROSS JOIN eligible_recipient e
              RETURNING id
            ),
            revoked_grant_events AS (
              INSERT INTO one_location_events (
                owner_user_id, actor_user_id, recipient_user_id, grant_id,
                event_type, metadata, created_at
              )
              SELECT
                g.owner_user_id, g.owner_user_id, g.recipient_user_id, r.id,
                'location_share_revoked',
                CAST(:replaced_event_metadata_json AS JSONB) || jsonb_build_object(
                  'replaced_by_grant_id', g.id::TEXT,
                  'counterpart_label', COALESCE(NULLIF(e.display_name, ''), 'A trusted person')
                ),
                NOW()
              FROM revoked_grants r
              CROSS JOIN completed_grant g
              CROSS JOIN eligible_recipient e
              RETURNING id
            ),
            created_envelope_event AS (
              INSERT INTO one_location_events (
                owner_user_id, actor_user_id, recipient_user_id, grant_id,
                envelope_id, event_type, metadata, created_at
              )
              SELECT
                e.owner_user_id, e.owner_user_id, e.recipient_user_id,
                e.grant_id, e.id, 'location_envelope_updated',
                jsonb_build_object(
                  'source_platform', e.source_platform,
                  'recipient_key_id', e.recipient_key_id
                ),
                NOW()
              FROM created_envelope e
              RETURNING id
            ),
            selected_grant AS (
              SELECT g.*, TRUE AS idempotent_replay
              FROM replayed_grant g
              WHERE EXISTS (SELECT 1 FROM replayed_envelope)
              UNION ALL
              SELECT g.*, FALSE AS idempotent_replay
              FROM completed_grant g
            ),
            selected_envelope AS (
              SELECT * FROM replayed_envelope
              UNION ALL
              SELECT * FROM created_envelope
            )
            SELECT
              (
                to_jsonb(g.*) - 'idempotent_replay'
                || jsonb_build_object(
                  'recipient_display_name', a.display_name,
                  'recipient_phone_number', a.phone_number
                )
              ) AS grant_row,
              to_jsonb(e.*) AS envelope_row,
              g.idempotent_replay,
              EXISTS (
                SELECT 1
                FROM one_location_recipient_keys active_key
                WHERE active_key.user_id = g.recipient_user_id
                  AND active_key.key_id = g.recipient_key_id
                  AND active_key.status = 'active'
              ) AS recipient_key_active,
              ARRAY(
                SELECT r.id::TEXT FROM revoked_grants r
                WHERE NOT g.idempotent_replay
              ) AS replaced_grant_ids
            FROM selected_grant g
            JOIN selected_envelope e ON e.grant_id = g.id
            LEFT JOIN actor_identity_cache a ON a.user_id = g.recipient_user_id
            LIMIT 1
            """,
            params={
                "_client_operation_id": operation_id,
                "_command_operation_id": command_operation_id,
                "_command_directive_id": command_directive_id,
                "_command_share_kind": resolved_kind,
                "_command_note": stored_reason,
                "_command_source_circle": source_circle_id,
                "_command_fingerprint": operation_fingerprint,
                "grant_id": grant_id,
                "envelope_id": envelope_id,
                "owner_user_id": owner_user_id,
                "recipient_user_id": recipient_user_id,
                "recipient_key_id": key_id,
                "capability_scopes": _json_param(LOCATION_CAPABILITY_SCOPES),
                "duration_hours": duration,
                "duration_mode": resolved_duration_mode,
                "expires_at": expires_at,
                "metadata_json": metadata_json,
                "freshness_valid": freshness_error is None,
                "confirmed_at": confirmed_at_value,
                "require_phone_verified": require_recipient_phone_verified,
                "enforce_connection": enforce_connection,
                "source_circle_id": grant_source_circle_id,
                "require_sms_contact": resolved_kind == "sos",
                # The `revoked_grants` CTE above is lane-scoped. This dict is
                # built independently of `create_grant`'s, so a missing bind
                # here fails OPEN to the old kind-blind replacement.
                "is_sos_lane": _is_sos_lane(resolved_kind),
                "replaced_event_metadata_json": _json_param(
                    _replaced_revoked_event_metadata(is_sos_lane=_is_sos_lane(resolved_kind))
                ),
                "envelope_metadata_json": envelope_fields["metadata_json"],
                **{key: value for key, value in envelope_fields.items() if key != "metadata_json"},
            },
        )
        if not row:
            freshness_error = _private_share_freshness_error(
                captured_at=captured_at,
                confirmed_at=confirmed_at_value,
            )
            if freshness_error is not None:
                raise freshness_error
            if enforce_connection and not self._is_location_peer_eligible(
                owner_user_id=owner_user_id,
                other_user_id=recipient_user_id,
                source_circle_id=source_circle_id,
            ):
                raise OneLocationAgentError(
                    "LOCATION_RECIPIENT_NOT_CONNECTED",
                    LOCATION_PEER_NOT_ELIGIBLE_MESSAGE,
                    status_code=403,
                )
            if resolved_kind == "sos" and not self._is_sms_contact(
                owner_user_id=owner_user_id,
                contact_user_id=recipient_user_id,
            ):
                raise OneLocationAgentError(
                    "LOCATION_SMS_CONTACT_REQUIRED",
                    "This person is not in your SMS contacts.",
                    status_code=403,
                )
            self._recipient_key_row(
                recipient_user_id=recipient_user_id,
                recipient_key_id=key_id,
                require_phone_verified=require_recipient_phone_verified,
            )
            raise OneLocationAgentError(
                "LOCATION_ATOMIC_SHARE_FAILED",
                "Could not save the private location share.",
                status_code=500,
            )

        raw_grant = _loads_json(row.get("grant_row"))
        raw_envelope = _loads_json(row.get("envelope_row"))
        if not isinstance(raw_grant, dict) or not isinstance(raw_envelope, dict):
            raise OneLocationAgentError(
                "LOCATION_ATOMIC_SHARE_FAILED",
                "Could not read the saved private location share.",
                status_code=500,
            )
        stored_metadata = _loads_json(raw_grant.get("metadata"))
        stored_fingerprint = (
            str(stored_metadata.get("client_operation_fingerprint") or "")
            if isinstance(stored_metadata, dict)
            else ""
        )
        if stored_fingerprint != operation_fingerprint:
            raise OneLocationAgentError(
                "LOCATION_OPERATION_CONFLICT",
                "This private-share operation id was already used for different details.",
                status_code=409,
            )

        grant = self._grant_payload(raw_grant)
        envelope_payload = self._envelope_payload(raw_envelope)
        if not grant or not envelope_payload:
            raise OneLocationAgentError(
                "LOCATION_ATOMIC_SHARE_FAILED",
                "Could not read the saved private location share.",
                status_code=500,
            )
        if grant["status"] != "active":
            raise OneLocationAgentError(
                "LOCATION_OPERATION_FINALIZED",
                "This private location share is no longer active.",
                status_code=409,
            )
        if not bool(row.get("recipient_key_active")):
            raise OneLocationAgentError(
                "LOCATION_OPERATION_FINALIZED",
                "The recipient's secure location key changed. Review and share again.",
                status_code=409,
            )
        if _payload_expires_at_is_past(grant):
            # Expiry is lazily materialized elsewhere. Never report a stale
            # deterministic replay as active; normalize it before failing.
            self._expire_stale_grants(recipient_user_id)
            raise OneLocationAgentError(
                "LOCATION_OPERATION_FINALIZED",
                "This private location share has expired.",
                status_code=409,
            )

        idempotent_replay = bool(row.get("idempotent_replay"))
        if (
            not idempotent_replay
            and not command_operation_id
            and not row.get("_command_owned")
            and resolved_kind in {"share", "check_in", "pin", "sos"}
        ):
            self._after_location_commit(
                lambda: record_location_effect_sync(
                    user_id=owner_user_id,
                    kind=("sos_alert" if resolved_kind == "sos" else "private_share"),
                    source_id=str(grant["id"]),
                    generation=value_epoch,
                )
            )
        recipient_alerted: bool | None = None
        if not idempotent_replay:
            self._send_replaced_grant_revoked_notifications(
                replaced_grant_ids=row.get("replaced_grant_ids") or [],
                owner_user_id=owner_user_id,
                recipient_user_id=recipient_user_id,
                new_grant_id=str(grant["id"]),
                is_sos_lane=_is_sos_lane(resolved_kind),
            )
            alerted = self._send_location_share_created_notification(
                grant=grant,
                owner_user_id=owner_user_id,
                recipient_user_id=recipient_user_id,
                duration=duration,
                reason=stored_reason,
                resolved_kind=resolved_kind,
            )
            if resolved_kind == "sos":
                recipient_alerted = bool(alerted)
        elif resolved_kind == "sos":
            from hushh_mcp.services.system_push_delivery import durable_push_receipt

            receipt = durable_push_receipt(
                recipient_user_id,
                "location_share_created",
                {"grant_id": str(grant["id"])},
            )
            if receipt is not None:
                recipient_alerted = receipt > 0
        result: dict[str, Any] = {
            "grant": grant,
            "envelope": envelope_payload,
            "idempotentReplay": idempotent_replay,
        }
        stored_metadata = _loads_json(raw_grant.get("metadata"))
        if isinstance(stored_metadata, dict) and isinstance(
            stored_metadata.get("replaced_grants"), list
        ):
            # Persisted in the original transaction so an ambiguous-response
            # retry can reconcile exactly the same replaced cards. Absence on
            # legacy operations means unknown, not an empty replacement set.
            result["replacedGrants"] = stored_metadata["replaced_grants"]
        if recipient_alerted is not None:
            result["recipientAlerted"] = recipient_alerted
        return result

    def store_encrypted_envelope(
        self,
        *,
        owner_user_id: str,
        grant_id: str,
        envelope: dict[str, Any],
        _key_writer_guarded: bool = False,
    ) -> dict[str, Any]:
        # Reject malformed/plaintext metadata before performing any grant read.
        if _contains_plaintext_location_key(envelope.get("metadata")):
            raise OneLocationAgentError(
                "LOCATION_ENVELOPE_METADATA_INVALID",
                "Envelope metadata must not contain coordinates or map details.",
                status_code=422,
            )
        for field in ("ciphertext", "iv", "senderEphemeralPublicKeyJwk"):
            if not envelope.get(field):
                raise OneLocationAgentError(
                    "LOCATION_ENVELOPE_INVALID",
                    f"Encrypted envelope is missing {field}.",
                    status_code=422,
                )
        if not _key_writer_guarded:
            lock_target = self._execute_one(
                """
                SELECT recipient_user_id
                FROM one_location_share_grants
                WHERE id = CAST(:grant_id AS UUID)
                  AND owner_user_id = :owner_user_id
                LIMIT 1
                """,
                {"owner_user_id": owner_user_id, "grant_id": grant_id},
            )
            if not lock_target:
                raise OneLocationAgentError(
                    "LOCATION_GRANT_NOT_FOUND",
                    "Location share was not found.",
                    status_code=404,
                )
            recipient_user_id = str(lock_target.get("recipient_user_id") or "")
            with self._key_bound_writer_guard(
                owner_user_id=owner_user_id,
                recipient_user_id=recipient_user_id,
            ):
                envelope_payload = self.store_encrypted_envelope(
                    owner_user_id=owner_user_id,
                    grant_id=grant_id,
                    envelope=envelope,
                    _key_writer_guarded=True,
                )
            post_commit_notification = envelope_payload.pop(
                "_post_commit_notification",
                None,
            )
            if isinstance(post_commit_notification, dict):
                # Save My Soul notifies here rather than at grant creation, so
                # this is the only place that knows whether the alert reached a
                # device. Report it back instead of discarding it -- a sender
                # whose contact has notifications off would otherwise still see
                # a confident "SENT".
                envelope_payload["recipientAlerted"] = (
                    self._send_location_share_created_notification(
                        **post_commit_notification,
                    )
                )
            return envelope_payload
        grant_row = self._execute_one(
            """
            SELECT *
            FROM one_location_share_grants
            WHERE id = CAST(:grant_id AS UUID)
              AND owner_user_id = :owner_user_id
            LIMIT 1
            """,
            {"owner_user_id": owner_user_id, "grant_id": grant_id},
        )
        if not grant_row:
            raise OneLocationAgentError(
                "LOCATION_GRANT_NOT_FOUND", "Location share was not found.", status_code=404
            )
        if str(grant_row.get("status") or "") != "active":
            raise OneLocationAgentError(
                "LOCATION_GRANT_NOT_ACTIVE", "Location share is not active.", status_code=409
            )
        _grant_meta = _loads_json(grant_row.get("metadata"))
        grant_meta = _grant_meta if isinstance(_grant_meta, dict) else {}
        grant_share_kind = (
            str(grant_meta.get("share_kind") or "")
            or str(grant_row.get("share_kind") or "")
            or _classify_share_kind(grant_meta.get("reason") or grant_row.get("reason"))
        )
        if grant_share_kind == "pin":
            raise OneLocationAgentError(
                "LOCATION_PIN_IMMUTABLE",
                "A shared location pin cannot be updated.",
                status_code=409,
            )
        if _grant_starts_at_is_future(grant_row):
            raise OneLocationAgentError(
                "LOCATION_GRANT_NOT_STARTED",
                "This scheduled location share has not started yet.",
                status_code=409,
            )
        owner_settings_row = _assert_sharing_not_off(
            self._execute_one, owner_user_id=owner_user_id, share_kind=grant_share_kind
        )
        _assert_updates_not_paused(owner_settings_row, share_kind=grant_share_kind)
        grant_precision = (
            str(grant_row.get("precision") or grant_meta.get("precision") or "").strip().lower()
            or None
        )
        self._assert_envelope_precision_matches_preference(
            owner_user_id=owner_user_id,
            envelope=envelope,
            share_kind=grant_share_kind,
            reviewed_precision=grant_precision,
        )
        is_first_envelope = not bool(grant_row.get("latest_envelope_id"))
        if _grant_expires_at_is_past(grant_row):
            self._expire_stale_grants(owner_user_id)
            raise OneLocationAgentError(
                "LOCATION_GRANT_EXPIRED", "Location share has expired.", status_code=410
            )
        # Cryptographically verify the grant's HCT capability token (signature,
        # expiry, cap.location.live.view scope) before accepting ciphertext.
        # Grants minted before per-grant tokens fall back to the DB checks above.
        self._assert_grant_capability_token(grant_row)
        recipient_key_id = str(grant_row.get("recipient_key_id") or "")
        envelope_fields = _validated_envelope_fields(
            envelope,
            recipient_key_id=recipient_key_id,
        )
        if grant_share_kind in {"check_in", "checkin"} and not is_first_envelope:
            # A legacy two-step check-in may retry its first store after losing the response.
            # The pair writer lock protects this lookup and the initial insert below.
            original = self._envelope_payload(
                self._execute_one(
                    """
                    SELECT * FROM one_location_envelopes
                    WHERE id = CAST(:envelope_id AS UUID) AND grant_id = CAST(:grant_id AS UUID)
                      AND owner_user_id = :owner_user_id AND recipient_user_id = :recipient_user_id
                    """,
                    {
                        "envelope_id": grant_row["latest_envelope_id"],
                        "grant_id": grant_id,
                        "owner_user_id": owner_user_id,
                        "recipient_user_id": grant_row["recipient_user_id"],
                    },
                )
            )
            if original:
                stored = _validated_envelope_fields(original, recipient_key_id=recipient_key_id)
                # JSONB does not preserve the order of the original metadata keys.
                if (
                    _loads_json(stored.pop("metadata_json"))
                    == _loads_json(envelope_fields.pop("metadata_json"))
                    and stored == envelope_fields
                ):
                    return original
            raise OneLocationAgentError(
                "LOCATION_CHECK_IN_IMMUTABLE",
                "A shared check-in cannot be updated.",
                status_code=409,
            )
        row = self._execute_one(
            """
            INSERT INTO one_location_envelopes (
              grant_id, owner_user_id, recipient_user_id, recipient_key_id,
              algorithm, ciphertext, iv, sender_ephemeral_public_key_jwk,
              captured_at, source_platform, publication_context, created_at, metadata
            )
            VALUES (
              CAST(:grant_id AS UUID), :owner_user_id, :recipient_user_id, :recipient_key_id,
              :algorithm, :ciphertext, :iv, CAST(:sender_key AS JSONB),
              :captured_at, :source_platform, :publication_context, NOW(), CAST(:metadata_json AS JSONB)
            )
            RETURNING *
            """,
            {
                "grant_id": grant_id,
                "owner_user_id": owner_user_id,
                "recipient_user_id": str(grant_row.get("recipient_user_id") or ""),
                "recipient_key_id": recipient_key_id,
                **envelope_fields,
            },
        )
        # Named distinctly from the early-return `envelope_payload` above:
        # that one is this same function's own recursive result once the
        # writer guard is held, this one is the row this call itself just
        # wrote. Reusing one name across the two would make mypy infer the
        # type from whichever assignment it sees first and flag the other as
        # incompatible (see create_grant's grant/created_grant above).
        stored_envelope = self._envelope_payload(row)
        if not stored_envelope:
            raise OneLocationAgentError(
                "LOCATION_ENVELOPE_STORE_FAILED",
                "Could not store the encrypted envelope.",
                status_code=500,
            )
        self._execute_one(
            """
            UPDATE one_location_share_grants
            SET latest_envelope_id = CAST(:envelope_id AS UUID), updated_at = NOW()
            WHERE id = CAST(:grant_id AS UUID)
            """,
            {"grant_id": grant_id, "envelope_id": stored_envelope["id"]},
        )
        if owner_settings_row and bool(owner_settings_row.get("never_share_location_history")):
            self._execute_many(
                """
                DELETE FROM one_location_envelopes
                WHERE grant_id = CAST(:grant_id AS UUID)
                  AND id <> CAST(:envelope_id AS UUID)
                """,
                {"grant_id": grant_id, "envelope_id": stored_envelope["id"]},
            )
        self._insert_event(
            owner_user_id=owner_user_id,
            actor_user_id=owner_user_id,
            recipient_user_id=stored_envelope["recipientUserId"],
            grant_id=grant_id,
            envelope_id=stored_envelope["id"],
            event_type="location_envelope_updated",
            metadata={
                "source_platform": stored_envelope["sourcePlatform"],
                "recipient_key_id": recipient_key_id,
            },
            required=True,
        )
        grant_metadata = _loads_json(grant_row.get("metadata"))
        if not isinstance(grant_metadata, dict):
            grant_metadata = {}
        stored_kind = str(grant_metadata.get("share_kind") or "")
        if stored_kind == "sos" and is_first_envelope:
            notification_args = {
                "grant": self._grant_payload(
                    {
                        **grant_row,
                        "latest_envelope_id": stored_envelope["id"],
                    }
                )
                or {"id": grant_id, "expiresAt": _iso(grant_row.get("expires_at"))},
                "owner_user_id": owner_user_id,
                "recipient_user_id": str(grant_row.get("recipient_user_id") or ""),
                "duration": float(grant_row.get("duration_hours") or 8),
                "reason": str(grant_metadata.get("reason") or "") or None,
                "resolved_kind": "sos",
            }
            if _key_writer_guarded:
                # Deferred: the caller sends it after the write commits and
                # records the outcome there.
                stored_envelope["_post_commit_notification"] = notification_args
            else:
                # Direct route path (POST .../envelopes), which is the one
                # runSosPanic drives. Record reachability so the sender can be
                # told which contacts the alert actually reached.
                stored_envelope["recipientAlerted"] = (
                    self._send_location_share_created_notification(**notification_args)
                )
        return stored_envelope

    def view_latest_envelope(
        self,
        *,
        recipient_user_id: str,
        grant_id: str,
        allow_empty: bool = False,
        if_none_match: str | None = None,
        last_envelope_id: str | None = None,
    ) -> dict[str, Any]:
        self._expire_stale_grants(recipient_user_id)
        grant_row = self._execute_one(
            """
            SELECT
              g.*,
              owner.display_name AS owner_display_name,
              owner.phone_number AS owner_phone_number,
              EXISTS (
                SELECT 1
                FROM one_location_recipient_keys active_key
                WHERE active_key.user_id = g.recipient_user_id
                  AND active_key.key_id = g.recipient_key_id
                  AND active_key.status = 'active'
              ) AS recipient_key_active
            FROM one_location_share_grants g
            LEFT JOIN actor_identity_cache owner ON owner.user_id = g.owner_user_id
            WHERE g.id = CAST(:grant_id AS UUID)
              AND g.recipient_user_id = :recipient_user_id
            LIMIT 1
            """,
            {"recipient_user_id": recipient_user_id, "grant_id": grant_id},
        )
        if not grant_row:
            raise OneLocationAgentError(
                "LOCATION_GRANT_NOT_FOUND", "No approved location share was found.", status_code=404
            )
        if str(grant_row.get("status") or "") != "active":
            raise OneLocationAgentError(
                "LOCATION_GRANT_NOT_ACTIVE", "Location share is not active.", status_code=410
            )
        if not bool(grant_row.get("recipient_key_active")):
            raise OneLocationAgentError(
                "LOCATION_GRANT_NOT_ACTIVE",
                "The secure recipient key changed. Ask the owner to share again.",
                status_code=410,
            )
        if _grant_starts_at_is_future(grant_row):
            raise OneLocationAgentError(
                "LOCATION_GRANT_NOT_STARTED",
                "This scheduled location share has not started yet.",
                status_code=409,
            )
        row = self._execute_one(
            """
            SELECT *
            FROM one_location_envelopes
            WHERE grant_id = CAST(:grant_id AS UUID)
              AND recipient_user_id = :recipient_user_id
            ORDER BY created_at DESC
            LIMIT 1
            """,
            {"recipient_user_id": recipient_user_id, "grant_id": grant_id},
        )
        if not row:
            # "The share is live, the owner just hasn't published a point yet"
            # is a normal state on the happy path — the recipient opens One the
            # moment they are granted access, before the owner's first GPS fix
            # lands. Callers that opt in get that as a success with a null
            # envelope so it never surfaces as a failed request; callers that
            # do not keep the original 404 contract they already branch on.
            if allow_empty:
                return {
                    "grant": self._grant_payload(grant_row),
                    "envelope": None,
                    "status": "awaiting_first_publish",
                }
            raise OneLocationAgentError(
                "LOCATION_ENVELOPE_MISSING",
                "The owner has not published an encrypted location envelope yet.",
                status_code=404,
            )
        envelope_id = str(row.get("id") or "")
        normalized_last_id = str(last_envelope_id or "").strip().lower()
        if envelope_id and (
            (normalized_last_id and normalized_last_id == envelope_id.lower())
            or _if_none_match_contains(if_none_match, envelope_id)
        ):
            return {
                "grant": self._grant_payload(grant_row),
                "envelope": None,
                "envelopeId": envelope_id,
                "status": "not_modified",
            }
        self._insert_event(
            owner_user_id=str(grant_row.get("owner_user_id") or ""),
            actor_user_id=recipient_user_id,
            recipient_user_id=recipient_user_id,
            grant_id=grant_id,
            envelope_id=envelope_id or None,
            event_type="location_share_viewed",
            metadata={"status": "ciphertext_returned"},
        )
        return {
            "grant": self._grant_payload(grant_row),
            "envelope": self._envelope_payload(row),
            "status": "published",
        }

    def get_auto_approve_preference(self, *, user_id: str) -> dict[str, Any]:
        """Return the server-authoritative standing approval rule.

        A missing row is off. Browser storage is never authority for this
        setting because another tab or device must be able to revoke it.
        """
        row = self._execute_one(
            """
            SELECT enabled, scope_kind, circle_id, circle_ids, enabled_at,
                   rule_version, updated_at, expires_at, clock_timestamp() AS checked_at
            FROM one_location_auto_approve_preferences
            WHERE user_id = :user_id
            LIMIT 1
            """,
            {"user_id": user_id},
        )
        return self._auto_approve_preference_payload(row)

    def update_auto_approve_preference(
        self,
        *,
        user_id: str,
        enabled: bool,
        scope_kind: str | None,
        circle_id: str | None,
        circle_ids: list[str] | None = None,
        duration_hours: float | None = None,
    ) -> dict[str, Any]:
        """Write one revocable standing rule using the server clock."""
        if duration_hours is not None:
            if not enabled or not math.isfinite(duration_hours):
                raise OneLocationAgentError(
                    "LOCATION_AUTO_APPROVE_WINDOW_INVALID",
                    "Choose a finite approval window.",
                    status_code=422,
                )
            try:
                normalize_duration_hours(duration_hours)
            except ValueError as exc:
                raise OneLocationAgentError(
                    "LOCATION_AUTO_APPROVE_WINDOW_INVALID", str(exc), status_code=422
                ) from exc
        normalized_scope = str(scope_kind or "").strip()
        normalized_circle_id = str(circle_id or "").strip() or None
        # De-duplicated but NOT sorted -- order carries no meaning, so a
        # stable dedupe (first occurrence wins) is enough and avoids
        # rewriting the same set into a different row on every re-save.
        normalized_circle_ids = list(
            dict.fromkeys(
                str(value or "").strip() for value in (circle_ids or []) if str(value or "").strip()
            )
        )
        if not enabled:
            normalized_scope = ""
            normalized_circle_id = None
            normalized_circle_ids = []
        elif normalized_scope not in {"all_contacts", "circle", "circles"}:
            raise OneLocationAgentError(
                "LOCATION_AUTO_APPROVE_SCOPE_INVALID",
                "Choose who can be auto-approved.",
                status_code=422,
            )
        if enabled and (normalized_scope == "circle") != bool(normalized_circle_id):
            raise OneLocationAgentError(
                "LOCATION_AUTO_APPROVE_SCOPE_INVALID",
                "Choose who can be auto-approved.",
                status_code=422,
            )
        if enabled and (normalized_scope == "circles") != bool(normalized_circle_ids):
            raise OneLocationAgentError(
                "LOCATION_AUTO_APPROVE_SCOPE_INVALID",
                "Choose who can be auto-approved.",
                status_code=422,
            )
        if normalized_circle_id is not None:
            try:
                normalized_circle_id = str(UUID(normalized_circle_id))
            except (TypeError, ValueError, AttributeError) as exc:
                raise OneLocationAgentError(
                    "LOCATION_AUTO_APPROVE_SCOPE_INVALID",
                    "Choose a Circle you created.",
                    status_code=422,
                ) from exc
        if normalized_circle_ids:
            try:
                normalized_circle_ids = [str(UUID(value)) for value in normalized_circle_ids]
            except (TypeError, ValueError, AttributeError) as exc:
                raise OneLocationAgentError(
                    "LOCATION_AUTO_APPROVE_SCOPE_INVALID",
                    "Choose Circles you created.",
                    status_code=422,
                ) from exc

        with get_db_connection() as connection:
            connection.execute(
                text("SELECT pg_advisory_xact_lock(hashtextextended(:lock_key, 0))"),
                {"lock_key": f"one-location-auto-approve:{user_id}"},
            )
            if normalized_scope == "circle":
                circle = (
                    connection.execute(
                        text(
                            """
                            SELECT id
                            FROM one_location_circles
                            WHERE id = CAST(:circle_id AS UUID)
                              AND owner_user_id = :user_id
                              AND status = 'active'
                              AND (
                                (system_kind IS NULL AND NOT is_system)
                                OR system_kind = 'sms'
                              )
                            FOR SHARE
                            """
                        ),
                        {"circle_id": normalized_circle_id, "user_id": user_id},
                    )
                    .mappings()
                    .first()
                )
                if not circle:
                    raise OneLocationAgentError(
                        "LOCATION_AUTO_APPROVE_SCOPE_INVALID",
                        "Choose a Circle you created.",
                        status_code=403,
                    )
            elif normalized_scope == "circles":
                owned_circles = (
                    connection.execute(
                        text(
                            """
                            SELECT id
                            FROM one_location_circles
                            WHERE id = ANY(CAST(:circle_ids AS UUID[]))
                              AND owner_user_id = :user_id
                              AND status = 'active'
                              AND (
                                (system_kind IS NULL AND NOT is_system)
                                OR system_kind = 'sms'
                              )
                            FOR SHARE
                            """
                        ),
                        {"circle_ids": normalized_circle_ids, "user_id": user_id},
                    )
                    .mappings()
                    .all()
                )
                owned_circle_ids = {str(row["id"]) for row in owned_circles}
                if owned_circle_ids != set(normalized_circle_ids):
                    raise OneLocationAgentError(
                        "LOCATION_AUTO_APPROVE_SCOPE_INVALID",
                        "Choose Circles you created.",
                        status_code=403,
                    )

            row = (
                connection.execute(
                    text(
                        """
                        INSERT INTO one_location_auto_approve_preferences (
                          user_id, enabled, scope_kind, circle_id, circle_ids,
                          enabled_at, expires_at, rule_version, created_at, updated_at
                        ) VALUES (
                          :user_id, :enabled, :scope_kind,
                          CAST(:circle_id AS UUID),
                          CAST(:circle_ids AS UUID[]),
                          CASE WHEN :enabled THEN statement_timestamp() ELSE NULL END,
                          statement_timestamp() + CAST(:window_hours AS double precision) * INTERVAL '1 hour',
                          1, NOW(), NOW()
                        )
                        ON CONFLICT (user_id) DO UPDATE SET
                          enabled = EXCLUDED.enabled,
                          scope_kind = EXCLUDED.scope_kind,
                          circle_id = EXCLUDED.circle_id,
                          circle_ids = EXCLUDED.circle_ids,
                          enabled_at = EXCLUDED.enabled_at,
                          expires_at = EXCLUDED.expires_at,
                          rule_version = one_location_auto_approve_preferences.rule_version + 1,
                          updated_at = NOW()
                        RETURNING enabled, scope_kind, circle_id, circle_ids,
                                  enabled_at, expires_at, rule_version, updated_at, clock_timestamp() AS checked_at
                        """
                    ),
                    {
                        "user_id": user_id,
                        "enabled": enabled,
                        "scope_kind": "timed"
                        if duration_hours is not None
                        else normalized_scope or None,
                        "window_hours": duration_hours,
                        "circle_id": normalized_circle_id,
                        "circle_ids": normalized_circle_ids or None,
                    },
                )
                .mappings()
                .first()
            )
            if not row:
                raise OneLocationAgentError(
                    "LOCATION_AUTO_APPROVE_UPDATE_FAILED",
                    "Could not update auto-approve.",
                    status_code=500,
                )
            stored = dict(row)
            connection.execute(
                text(
                    """
                    INSERT INTO one_location_events (
                      owner_user_id, actor_user_id, event_type, metadata, created_at
                    ) VALUES (
                      :user_id, :user_id, 'location_auto_approve_rule_changed',
                      CAST(:metadata_json AS JSONB), NOW()
                    )
                    """
                ),
                {
                    "user_id": user_id,
                    "metadata_json": _json_param(
                        {
                            "enabled": bool(stored.get("enabled")),
                            "scope_kind": str(stored.get("scope_kind") or "") or None,
                            "circle_id": str(stored.get("circle_id") or "") or None,
                            "circle_ids": [str(value) for value in (stored.get("circle_ids") or [])]
                            or None,
                            "enabled_at": _iso(stored.get("enabled_at")),
                            **(
                                {"expires_at": _iso(stored["expires_at"])}
                                if stored.get("expires_at")
                                else {}
                            ),
                            "rule_version": int(stored.get("rule_version") or 0),
                        }
                    ),
                },
            )
        payload = self._auto_approve_preference_payload(stored)
        self._send_settings_sync_notification(user_id=user_id, setting="auto_approve")
        return payload

    @staticmethod
    def _nearby_check_in_preferences_payload(row: dict[str, Any] | None) -> dict[str, Any]:
        return {
            "visible": bool((row or {}).get("visible", True)) if row else True,
            "allowConnectionRequests": bool((row or {}).get("allow_connection_requests", False)),
            "updatedAt": _iso((row or {}).get("updated_at")) if row else None,
        }

    def get_nearby_check_in_defaults(self, *, user_id: str) -> dict[str, Any]:
        """Return the standing defaults Nearby Check-In pre-fills each time.

        A missing row means the person has never set a preference: visible
        defaults on, connection requests default off, matching the tap flow's
        own first-time defaults. Nothing executes automatically off this row
        -- it only pre-fills a value the person still confirms on every
        check-in -- so unlike auto-approve, no advisory lock or rule-version
        guard is needed here.
        """
        row = self._execute_one(
            """
            SELECT visible, allow_connection_requests, updated_at
            FROM one_location_nearby_check_in_preferences
            WHERE user_id = :user_id
            LIMIT 1
            """,
            {"user_id": user_id},
        )
        return self._nearby_check_in_preferences_payload(row)

    def update_nearby_check_in_defaults(
        self,
        *,
        user_id: str,
        visible: bool,
        allow_connection_requests: bool,
    ) -> dict[str, Any]:
        """Write the person's standing Nearby Check-In defaults."""
        row = self._execute_one(
            """
            INSERT INTO one_location_nearby_check_in_preferences (
              user_id, visible, allow_connection_requests, created_at, updated_at
            ) VALUES (
              :user_id, :visible, :allow_connection_requests, NOW(), NOW()
            )
            ON CONFLICT (user_id) DO UPDATE SET
              visible = EXCLUDED.visible,
              allow_connection_requests = EXCLUDED.allow_connection_requests,
              updated_at = NOW()
            RETURNING visible, allow_connection_requests, updated_at
            """,
            {
                "user_id": user_id,
                "visible": visible,
                "allow_connection_requests": allow_connection_requests,
            },
        )
        if not row:
            raise OneLocationAgentError(
                "LOCATION_NEARBY_CHECK_IN_PREFERENCES_UPDATE_FAILED",
                "Could not update Nearby Check-In defaults.",
                status_code=500,
            )
        payload = self._nearby_check_in_preferences_payload(row)
        self._send_settings_sync_notification(user_id=user_id, setting="nearby_check_in")
        return payload

    @staticmethod
    def _sos_voice_preference_payload(row: dict[str, Any] | None) -> dict[str, Any]:
        return {
            "defaultAction": str((row or {}).get("default_action") or "open"),
            "updatedAt": _iso((row or {}).get("updated_at")) if row else None,
        }

    def get_sos_voice_preference(self, *, user_id: str) -> dict[str, Any]:
        """Return the standing default for a bare emergency voice phrase.

        A missing row means the person has never set a preference: it defaults
        to "open" (show the SOS screen), never "trigger" -- a factory default
        that sends a real alert would be a surprise no one asked for. Choosing
        "trigger" never sends anything by itself either: it only routes a bare
        phrase like "save me" straight to trigger_sos's own mandatory,
        unconditional confirm card instead of the screen.
        """
        row = self._execute_one(
            """
            SELECT default_action, updated_at
            FROM one_location_sos_voice_preferences
            WHERE user_id = :user_id
            LIMIT 1
            """,
            {"user_id": user_id},
        )
        return self._sos_voice_preference_payload(row)

    def update_sos_voice_preference(
        self,
        *,
        user_id: str,
        default_action: str,
    ) -> dict[str, Any]:
        """Write the person's standing default for a bare emergency voice phrase."""
        row = self._execute_one(
            """
            INSERT INTO one_location_sos_voice_preferences (
              user_id, default_action, created_at, updated_at
            ) VALUES (
              :user_id, :default_action, NOW(), NOW()
            )
            ON CONFLICT (user_id) DO UPDATE SET
              default_action = EXCLUDED.default_action,
              updated_at = NOW()
            RETURNING default_action, updated_at
            """,
            {
                "user_id": user_id,
                "default_action": default_action,
            },
        )
        if not row:
            raise OneLocationAgentError(
                "LOCATION_SOS_VOICE_PREFERENCE_UPDATE_FAILED",
                "Could not update the SMS voice default.",
                status_code=500,
            )
        return self._sos_voice_preference_payload(row)

    def _lock_current_auto_approve_preference(
        self,
        *,
        user_id: str,
        expected_rule_version: int,
    ) -> dict[str, Any]:
        """Lock and return the exact standing rule an automatic grant cites."""
        bound_connection = getattr(self, "_key_writer_connection", None)
        if bound_connection is not None:
            bound_connection.execute(
                text("SELECT pg_advisory_xact_lock(hashtextextended(:lock_key, 0))"),
                {"lock_key": f"one-location-auto-approve:{user_id}"},
            )
        row = self._execute_one(
            """
            SELECT enabled, scope_kind, circle_id, circle_ids, enabled_at,
                   rule_version, updated_at, expires_at
            FROM one_location_auto_approve_preferences
            WHERE user_id = :user_id
              AND (scope_kind IS DISTINCT FROM 'timed' OR expires_at > clock_timestamp())
            FOR UPDATE
            """,
            {"user_id": user_id},
        )
        if (
            not row
            or not bool(row.get("enabled"))
            or int(row.get("rule_version") or 0) != int(expected_rule_version)
        ):
            raise OneLocationAgentError(
                "LOCATION_AUTO_APPROVE_RULE_STALE",
                "Auto-approve changed. Review this request.",
                status_code=409,
            )
        scope_kind = str(row.get("scope_kind") or "")
        circle_id = str(row.get("circle_id") or "") or None
        circle_ids = [str(value) for value in (row.get("circle_ids") or []) if value]
        if scope_kind == "timed" and row.get("expires_at"):
            scope_kind = "circles" if circle_ids else "circle" if circle_id else "all_contacts"
        else:
            # An older writer may replace a timed rule without clearing its deadline.
            row = {**row, "expires_at": None}
        if (
            scope_kind not in {"all_contacts", "circle", "circles"}
            or row.get("enabled_at") is None
            or (scope_kind == "circle") != bool(circle_id)
            or (scope_kind == "circles") != bool(circle_ids)
        ):
            raise OneLocationAgentError(
                "LOCATION_AUTO_APPROVE_RULE_INVALID",
                "Auto-approve is unavailable. Review this request.",
                status_code=409,
            )
        return {**row, "scope_kind": scope_kind}

    def _first_owned_circle_membership(
        self,
        *,
        other_user_id: str,
        circle_ids: list[str],
    ) -> str | None:
        """Which of these Circles `other_user_id` currently belongs to, if any.

        Used to resolve the "circles" auto-approve scope down to the single
        `source_circle_id` the rest of the grant path (`create_grant`,
        `_lock_circle_share_eligibility`) already knows how to enforce, so
        that machinery needs no multi-Circle awareness of its own -- this is
        a hint for which circle to cite, not the authority; the grant path
        re-validates ownership and membership fresh, under lock, regardless
        of what is picked here. Ownership itself is not re-checked here on
        purpose: it was already required at write time
        (`update_auto_approve_preference`), and a stale circle_id (e.g. one no
        longer owned) simply fails the grant path's own ownership check
        instead of matching here.
        """
        if not circle_ids:
            return None
        row = self._execute_one(
            """
            SELECT membership.circle_id::text AS circle_id
            FROM one_location_circle_memberships membership
            JOIN one_location_circles circle
              ON circle.id = membership.circle_id
             AND circle.status = 'active'
            WHERE membership.user_id = :other_user_id
              AND membership.status = 'active'
              AND membership.circle_id = ANY(CAST(:circle_ids AS UUID[]))
            ORDER BY membership.joined_at, membership.circle_id
            LIMIT 1
            """,
            {"other_user_id": other_user_id, "circle_ids": circle_ids},
        )
        return str(row.get("circle_id")) if row and row.get("circle_id") else None

    def get_map_preferences(self, *, user_id: str) -> dict[str, Any]:
        """Return the caller's metadata-only Map visibility preference.

        Coordinates remain exclusively in the recipient-encrypted envelopes. A
        missing row is deliberately Ghost Mode so opening Map never makes a
        person discoverable.

        `presenceMode` governs GENERAL visibility only -- being findable by
        people who have not been handed an explicit share. It is not a switch
        over private sharing: an active grant is delivered to the person it was
        written for in either mode, because creating that grant was already the
        decision to be seen by them. See the note on the marker query in
        `list_map_state`, which is where the two used to be conflated.
        """
        row = self._execute_one(
            """
            SELECT presence_mode, renderer_consent_version, updated_at
            FROM one_location_map_preferences
            WHERE user_id = :user_id
            LIMIT 1
            """,
            {"user_id": user_id},
        )
        return {
            "presenceMode": str((row or {}).get("presence_mode") or "ghost"),
            "rendererConsentVersion": str((row or {}).get("renderer_consent_version") or "")
            or None,
            "updatedAt": _iso((row or {}).get("updated_at")),
        }

    def update_map_preferences(
        self,
        *,
        user_id: str,
        presence_mode: str | None,
        renderer_consent_version: str | None,
    ) -> dict[str, Any]:
        if presence_mode is not None and presence_mode not in {"ghost", "foreground_private"}:
            raise OneLocationAgentError(
                "LOCATION_MAP_PRESENCE_INVALID",
                "Map presence mode is invalid.",
                status_code=422,
            )
        if renderer_consent_version is not None and len(renderer_consent_version) > 80:
            raise OneLocationAgentError(
                "LOCATION_MAP_CONSENT_INVALID",
                "Map renderer consent is invalid.",
                status_code=422,
            )
        row = self._execute_one(
            """
            INSERT INTO one_location_map_preferences (
              user_id, presence_mode, renderer_consent_version, created_at, updated_at
            ) VALUES (
              :user_id, COALESCE(:presence_mode, 'ghost'), :renderer_consent_version, NOW(), NOW()
            )
            ON CONFLICT (user_id) DO UPDATE SET
              presence_mode = COALESCE(:presence_mode, one_location_map_preferences.presence_mode),
              renderer_consent_version = COALESCE(:renderer_consent_version, one_location_map_preferences.renderer_consent_version),
              updated_at = NOW()
            RETURNING presence_mode, renderer_consent_version, updated_at
            """,
            {
                "user_id": user_id,
                "presence_mode": presence_mode,
                "renderer_consent_version": renderer_consent_version,
            },
        )
        payload = {
            "presenceMode": str((row or {}).get("presence_mode") or "ghost"),
            "rendererConsentVersion": str((row or {}).get("renderer_consent_version") or "")
            or None,
            "updatedAt": _iso((row or {}).get("updated_at")),
        }
        self._send_settings_sync_notification(user_id=user_id, setting="map_preferences")
        return payload

    def list_map_state(self, *, user_id: str) -> dict[str, Any]:
        """Read active, freshly published private Map envelopes for the viewer.

        This query never expires grants, writes audit events, or returns raw
        coordinates. The browser/native renderer decrypts returned ciphertext
        only in its foreground memory.
        """
        # Retention, not freshness. The 90-second cut used to remove people from
        # the response entirely, so a sharer who locked their phone vanished
        # from the map with nothing said -- indistinguishable from having
        # stopped sharing. They are returned now with `capturedAt`, and the
        # renderer ages them: past the freshness window the pin goes grey and
        # carries a disconnected badge, which is a fact about their signal
        # rather than a claim about their intent.
        retention_seconds = _bounded_int_env(
            "ONE_LOCATION_MAP_RETENTION_SECONDS", 3600, 300, 86_400
        )
        # Still published to the client, and still means the same thing: how
        # recent a position has to be to count as live. It just no longer
        # decides who exists.
        freshness_seconds = _bounded_int_env("ONE_LOCATION_MAP_FRESHNESS_SECONDS", 90, 30, 300)
        rows = self._execute_many(
            """
            SELECT
              g.*, owner.display_name AS owner_display_name, owner.phone_number AS owner_phone_number,
              owner.photo_url AS owner_photo_url,
              owner.custom_photo_url AS owner_custom_photo_url,
              envelope.id AS map_envelope_id,
              envelope.grant_id AS map_envelope_grant_id,
              envelope.owner_user_id AS map_envelope_owner_user_id,
              envelope.recipient_user_id AS map_envelope_recipient_user_id,
              envelope.recipient_key_id AS map_envelope_recipient_key_id,
              envelope.algorithm AS map_envelope_algorithm,
              envelope.ciphertext AS map_envelope_ciphertext,
              envelope.iv AS map_envelope_iv,
              envelope.sender_ephemeral_public_key_jwk AS map_envelope_sender_key,
              envelope.captured_at AS map_envelope_captured_at,
              envelope.source_platform AS map_envelope_source_platform,
              envelope.publication_context AS map_envelope_publication_context,
              envelope.created_at AS map_envelope_created_at,
              envelope.metadata AS map_envelope_metadata
            FROM one_location_share_grants g
            -- The grant IS the opt-in. Ghost Mode is not a second one.
            --
            -- This used to carry
            --
            --   JOIN one_location_map_preferences preference
            --     ON preference.user_id = g.owner_user_id
            --    AND preference.presence_mode = 'foreground_private'
            --
            -- which read "only show me people who have switched their map
            -- presence on". The intent was that appearing on somebody else's
            -- map should be chosen rather than defaulted, and the earlier note
            -- here argued against widening it because `presence_mode` defaults
            -- to 'ghost' and nobody's default may be changed for them.
            --
            -- That argument was about the wrong audience. It is sound for a
            -- GENERAL audience -- your connections at large, people near you --
            -- where no one has asked for you by name and silence must mean no.
            -- It is not sound for the rows this query is made of. Every row
            -- here exists because the owner deliberately created a share for
            -- ONE named recipient, for a duration they picked, encrypted to
            -- that recipient's key and to no one else's. Choosing that IS
            -- choosing to be on that person's map; the publisher side has said
            -- so in `hushh-webapp/app/one/location/page.tsx` for as long as it
            -- has written `foreground_map_visible`.
            --
            -- So the JOIN was not enforcing consent. It was discarding it, and
            -- silently: the sharer's grant was live, their envelope was
            -- written and readable, the recipient's Location screen said "X is
            -- sharing with you" -- and the map next to it had no pin, because
            -- X had never opened a toggle X had no reason to know existed
            -- (`presence_mode` defaults to 'ghost', so this was the DEFAULT
            -- experience of private sharing, not an edge case). Reported as
            -- "Ankit is sharing his location privately with me but I can not
            -- see him on my map".
            --
            -- Ghost Mode keeps its meaning and its row; what it no longer does
            -- is reach past the general audience into an explicit private
            -- share. See `get_map_preferences` and the Ghost control on the map
            -- sheet, which now states that rule where it is switched.
            LEFT JOIN actor_identity_cache owner ON owner.user_id = g.owner_user_id
            JOIN LATERAL (
              SELECT *
              FROM one_location_envelopes candidate
              WHERE candidate.grant_id = g.id
                AND candidate.recipient_user_id = :user_id
                AND candidate.publication_context = 'foreground_map_visible'
                AND candidate.captured_at >= NOW() - make_interval(secs => :retention_seconds)
              ORDER BY candidate.captured_at DESC, candidate.created_at DESC
              LIMIT 1
            ) envelope ON TRUE
            WHERE g.recipient_user_id = :user_id
              AND g.status = 'active'
              AND (g.expires_at IS NULL OR g.expires_at > NOW())
              AND (
                g.metadata->>'starts_at' IS NULL
                OR (g.metadata->>'starts_at')::timestamptz <= NOW()
              )
            ORDER BY envelope.captured_at DESC
            LIMIT 100
            """,
            {"user_id": user_id, "retention_seconds": retention_seconds},
        )
        active_owners = self._live_location_account_ids_cached(
            [str(row["owner_user_id"]) for row in rows if row.get("owner_user_id")]
        )
        rows = [
            row
            for row in rows
            if row.get("owner_user_id") in active_owners and not _grant_starts_at_is_future(row)
        ]
        markers: list[dict[str, Any]] = []
        for row in rows:
            grant = self._grant_payload(row)
            envelope = {
                "id": str(row.get("map_envelope_id") or ""),
                "grantId": str(row.get("map_envelope_grant_id") or ""),
                "ownerUserId": str(row.get("map_envelope_owner_user_id") or ""),
                "recipientUserId": str(row.get("map_envelope_recipient_user_id") or ""),
                "recipientKeyId": str(row.get("map_envelope_recipient_key_id") or ""),
                "algorithm": str(row.get("map_envelope_algorithm") or "ECDH-P256-AES256-GCM"),
                "ciphertext": str(row.get("map_envelope_ciphertext") or ""),
                "iv": str(row.get("map_envelope_iv") or ""),
                "senderEphemeralPublicKeyJwk": _loads_json(row.get("map_envelope_sender_key")),
                "capturedAt": _iso(row.get("map_envelope_captured_at")),
                "sourcePlatform": str(row.get("map_envelope_source_platform") or "unknown"),
                "publicationContext": str(row.get("map_envelope_publication_context") or ""),
                "createdAt": _iso(row.get("map_envelope_created_at")),
                "metadata": _loads_json(row.get("map_envelope_metadata")) or {},
            }
            if grant and envelope:
                markers.append({"grant": grant, "envelope": envelope})
        return {
            "preferences": self.get_map_preferences(user_id=user_id),
            "freshnessSeconds": freshness_seconds,
            "markers": markers,
        }

    def _expire_public_invite(self, row: dict[str, Any] | None) -> dict[str, Any] | None:
        """Settle a public link whose window has closed. The DB clock decides.

        Two clocks used to own this one fact. The window was stamped from the
        app host's clock, the create path's pre-settle and reuse lookup gated
        on `NOW()` -- the database's -- and this method compared against the
        app host's again. An API host running a minute fast therefore killed
        every link a minute early on the first read, and the owner's countdown,
        which reads the row, agreed with it; a host running slow let the reuse
        lookup hand back a link the database already considered dead.

        Now the comparison lives in the statement, beside the write it guards.
        `updated` is the row only when the database agreed it was past, so
        there is no branch left that can report an expiry the storage layer
        does not hold. When the conditional update makes no change, a final
        indexed read observes a concurrent revoke or extension instead of
        trusting the row selected before it.
        """

        if not row or str(row.get("status") or "") != "active":
            return row
        updated = self._execute_one(
            """
            UPDATE one_location_public_invites
            SET status = 'expired',
                updated_at = NOW(),
                metadata = COALESCE(metadata, '{}'::jsonb) - 'publicLocation'
            WHERE id = CAST(:invite_id AS UUID)
              AND status = 'active'
              AND expires_at <= NOW()
            RETURNING *
            """,
            {"invite_id": str(row.get("id") or "")},
        )
        if updated:
            return updated
        # A concurrent revoke or renewal may have changed this row after the
        # caller selected it. Never authorize a bearer using that stale copy.
        current = self._execute_one(
            """SELECT *, (expires_at <= clock_timestamp()) AS expired_by_db_clock,
                      EXTRACT(EPOCH FROM (expires_at - clock_timestamp())) AS remaining_seconds
            FROM one_location_public_invites WHERE id = CAST(:invite_id AS UUID)""",
            {"invite_id": str(row.get("id") or "")},
        )
        return self._project_public_invite_expired(current) if current else None

    @staticmethod
    def _project_expired(row: dict[str, Any] | None) -> dict[str, Any] | None:
        """Project wall-clock expiry for read models without mutating storage."""
        if not row or str(row.get("status") or "") != "active":
            return row
        return {**row, "status": "expired"} if _grant_expires_at_is_past(row) else row

    @staticmethod
    def _project_public_invite_expired(row: dict[str, Any]) -> dict[str, Any]:
        """Keep the owner's read-only link status on the same DB clock as resolve."""
        if row.get("expired_by_db_clock") and row.get("status") == "active":
            return {**row, "status": "expired"}
        return row

    def _expire_circle_invite(self, row: dict[str, Any] | None) -> dict[str, Any] | None:
        if not row or str(row.get("status") or "") != "active":
            return row
        expires_at = _parse_datetime(row.get("expires_at"), field_name="expires_at")
        if expires_at > _utcnow():
            return row
        updated = self._execute_one(
            """
            UPDATE one_location_circle_invites
            SET status = 'expired', updated_at = NOW()
            WHERE id = CAST(:invite_id AS UUID)
              AND status = 'active'
            RETURNING *
            """,
            {"invite_id": str(row.get("id") or "")},
        )
        return updated or {**row, "status": "expired"}

    def create_public_invite(
        self,
        *,
        owner_user_id: str,
        duration_hours: float,
        location_snapshot: dict[str, Any] | None = None,
        link_label: str | None = None,
        intended_audience: str | None = None,
        command_operation_id: str | None = None,
        command_binding: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        from hushh_mcp.services.action_directive_ledger import ActionDirectiveAuthorityError
        from hushh_mcp.services.location_public_link_writer import write_public_link

        action = (command_binding or {}).get("action", "location.create_public_link")
        if action != "location.create_public_link":
            raise OneLocationAgentError(
                "LOCATION_PUBLIC_LINK_ACTION_INVALID",
                "Review the public-link action.",
                status_code=422,
            )
        _assert_sharing_not_off(
            self._execute_one, owner_user_id=owner_user_id, share_kind="public_link"
        )
        from hushh_mcp.services.product_value_receipts import (
            capture_value_epoch_sync,
            record_location_effect_sync,
        )

        value_epoch = capture_value_epoch_sync(owner_user_id) if not command_operation_id else None
        try:
            result = write_public_link(
                self,
                owner=owner_user_id,
                action=action,
                duration=duration_hours,
                operation=command_operation_id,
                binding=command_binding,
                effect=lambda: self._create_public_invite(
                    owner_user_id=owner_user_id,
                    duration_hours=duration_hours,
                    location_snapshot=location_snapshot,
                    link_label=link_label,
                    intended_audience=intended_audience,
                ),
            )
        except ActionDirectiveAuthorityError as exc:
            raise OneLocationAgentError(
                "LOCATION_PUBLIC_LINK_REVIEW_REQUIRED", str(exc), status_code=409
            ) from None
        except OneLocationAgentError as exc:
            if command_operation_id and exc.code == "LOCATION_PUBLIC_INVITE_UNRECOVERABLE":
                # A command reviewed extending this exact live link. Its
                # bearer cannot be recovered, so require a new review instead
                # of reporting a general manual-create failure.
                raise OneLocationAgentError(
                    "LOCATION_PUBLIC_LINK_REVIEW_REQUIRED", str(exc), status_code=409
                ) from None
            raise
        invite_id = str((result.get("invite") or {}).get("id") or "")
        if not command_operation_id and not result.get("reused") and invite_id:
            self._after_location_commit(
                lambda: record_location_effect_sync(
                    user_id=owner_user_id,
                    kind="public_link_created",
                    source_id=invite_id,
                    generation=value_epoch,
                )
            )
        return result

    def _create_public_invite(
        self,
        *,
        owner_user_id: str,
        duration_hours: float,
        location_snapshot: dict[str, Any] | None = None,
        link_label: str | None = None,
        intended_audience: str | None = None,
    ) -> dict[str, Any]:
        if not owner_user_id:
            raise OneLocationAgentError(
                "LOCATION_AUTH_REQUIRED", "A user is required.", status_code=401
            )
        cleaned_link_label = (
            " ".join(str(link_label).split())[:80]
            if link_label and str(link_label).strip()
            else None
        )
        cleaned_intended_audience = (
            " ".join(str(intended_audience).split())[:120]
            if intended_audience and str(intended_audience).strip()
            else None
        )
        try:
            duration = normalize_duration_hours(duration_hours)
        except ValueError as exc:
            raise OneLocationAgentError(
                "LOCATION_DURATION_INVALID",
                str(exc),
                status_code=422,
            ) from exc
        if duration > PUBLIC_INVITE_MAX_DURATION_HOURS:
            raise OneLocationAgentError(
                "LOCATION_DURATION_INVALID",
                "A public location link can stay live for at most 3 hours.",
                status_code=422,
            )
        # Validated before either branch below: a malformed snapshot is a 422
        # whether this call mints a link or refreshes the live one, and doing it
        # here means the reuse path cannot write a half-checked point.
        public_location = self._public_location_snapshot_payload(location_snapshot)
        # The name the recipient will see, stamped onto the row so a reader
        # needs no identity lookup. `resolve_public_invite` resolves it again
        # when the row predates this write.
        owner_safe_label = self._public_invite_owner_label(owner_user_id)

        # Expiry is written lazily -- `_expire_public_invite` only flips a row
        # when something reads it -- so a link whose time has passed can still
        # be sitting at status 'active'. Settle that here first, or the reuse
        # check below hands back a dead link instead of minting a fresh one.
        self._execute_one(
            """
            UPDATE one_location_public_invites
            SET status = 'expired',
                updated_at = clock_timestamp(),
                metadata = COALESCE(metadata, '{}'::jsonb) - 'publicLocation'
            WHERE owner_user_id = :owner_user_id
              AND status = 'active'
              AND expires_at <= clock_timestamp()
            """,
            {"owner_user_id": owner_user_id},
        )

        # One live public link per person, enforced where it can actually hold.
        #
        # Nothing stopped a second: no unique index, no lookup, just an INSERT.
        # A reload, a second device or a double tap therefore left two links
        # resolvable while the screen showed one, and revoking the one on
        # screen left the other watching. The client now hides its create
        # control while a link is live, but a client rule is not an invariant --
        # a stale tab defeats it.
        #
        # Reuse rather than reject: this is the same call the person makes when
        # they mean "give me my link", and a 409 would be a dead end on a
        # screen whose whole job is to hand it over. Matches
        # `one_location_circle_service.create_invite_code`, which returns the
        # circle's existing active code rather than minting a second.
        existing = self._execute_one(
            """
            SELECT *
            FROM one_location_public_invites
            WHERE owner_user_id = :owner_user_id
              AND status = 'active'
              AND expires_at > clock_timestamp()
            ORDER BY created_at DESC
            LIMIT 1
            """,
            {"owner_user_id": owner_user_id},
        )
        if existing:
            existing_token = _public_invite_token_if_derivable(existing)
            if existing_token:
                # Reuse used to hand the row back exactly as it was found, and
                # that made this call lie twice.
                #
                # Expiry: the person picked a duration and pressed a control
                # labelled "Create link". Returning a link with four minutes
                # left on it because one was minted 56 minutes ago breaks the
                # only promise the screen makes -- "link stays live for 1 hour"
                # -- and nothing on screen could contradict it, because the
                # countdown shown afterwards is read from this row, so it
                # agreed with the wrong answer. The window is restarted from
                # now for exactly the duration that was asked for, in both
                # directions: shortening is equally deliberate, and only the
                # owner can ask for it.
                #
                # Snapshot: the caller has just captured a fresh point (every
                # entry point runs the readiness gate before it posts). Keeping
                # the old one meant a reused link opened on where the owner was
                # up to an hour ago, presented as where they are now.
                #
                # Label: written on every pass, so a link minted before the
                # name was recorded -- or one whose owner has since set a
                # display name -- stops reading "A trusted person".
                existing_metadata = _loads_json(existing.get("metadata")) or {}
                if not isinstance(existing_metadata, dict):
                    existing_metadata = {}
                refreshed_metadata = dict(existing_metadata)
                refreshed_metadata["codeVersion"] = _PUBLIC_INVITE_CODE_VERSION
                if public_location:
                    refreshed_metadata["publicLocation"] = public_location
                if owner_safe_label:
                    refreshed_metadata["owner_safe_label"] = owner_safe_label
                if cleaned_link_label:
                    refreshed_metadata["link_label"] = cleaned_link_label
                if cleaned_intended_audience:
                    refreshed_metadata["intended_audience"] = cleaned_intended_audience
                refreshed = self._execute_one(
                    """
                    UPDATE one_location_public_invites
                    SET duration_hours = :duration_hours,
                        expires_at = clock_timestamp() + (
                          CAST(:duration_hours AS double precision) * INTERVAL '1 hour'
                        ),
                        metadata = CAST(:metadata_json AS JSONB),
                        updated_at = clock_timestamp()
                    WHERE id = CAST(:invite_id AS UUID)
                      AND status = 'active'
                    RETURNING *
                    """,
                    {
                        "invite_id": str(existing.get("id") or ""),
                        "duration_hours": duration,
                        "metadata_json": _json_param_with_public_location(refreshed_metadata),
                    },
                )
                # Only the row the UPDATE actually wrote. The SELECT above and
                # this UPDATE are separate statements, so a second device -- or
                # the `revoke_public_link` agent tool -- can revoke the invite
                # in between; the UPDATE is guarded on `status = 'active'` and
                # returns nothing when that happens. Falling back to the row
                # the SELECT read would hand the owner a link whose stored
                # status still says 'active', so `_public_invite_payload`
                # would attach a `publicUrl` -- a link they can copy and share
                # that 410s the first time anyone opens it. Falling through to
                # the mint path instead gives them a link that works, which is
                # what they asked for.
                existing_payload = self._public_invite_payload(refreshed) if refreshed else None
                if existing_payload:
                    self._insert_event(
                        owner_user_id=owner_user_id,
                        actor_user_id=owner_user_id,
                        event_type="location_public_invite_created",
                        required=True,
                        metadata={
                            "invite_id": existing_payload["id"],
                            "duration_hours": duration,
                            "location_snapshot": ("attached" if public_location else "none"),
                            "reused": True,
                        },
                    )
                    return {
                        "invite": existing_payload,
                        "publicToken": existing_token,
                        "publicUrl": existing_payload["publicUrl"],
                        # The caller asked for a link and got one; it is simply
                        # the one that was already live. Named so a client can
                        # tell "created" from "here is the one you have" without
                        # comparing timestamps.
                        "reused": True,
                    }
            else:
                # A legacy token or a signing-key rotation can make this
                # process unable to recover the owner's URL. The stored
                # bearer hash still resolves for people who already have it.
                # Do not revoke their access before the promised expiry.
                raise OneLocationAgentError(
                    "LOCATION_PUBLIC_INVITE_UNRECOVERABLE",
                    "An existing public location link is still live. Stop it before creating a new link.",
                    status_code=409,
                )

        # The id is chosen here rather than by the default, because the token is
        # derived FROM it and has to be known before the row exists.
        invite_id = str(uuid.uuid4())
        raw_token = _public_invite_token_for_id(invite_id)
        token_hash = _hash_public_value(raw_token)
        metadata: dict[str, Any] = {"codeVersion": _PUBLIC_INVITE_CODE_VERSION}
        if public_location:
            metadata["publicLocation"] = public_location
        # The one field on this row a recipient is ever shown. Circle invites
        # have recorded it since they shipped; public links never did, which is
        # the whole reason every shared live location opened as "A trusted
        # person shared this public location with you" -- the recipient payload
        # reads `metadata.owner_safe_label` and nothing ever wrote it.
        if owner_safe_label:
            metadata["owner_safe_label"] = owner_safe_label
        if cleaned_link_label:
            metadata["link_label"] = cleaned_link_label
        if cleaned_intended_audience:
            metadata["intended_audience"] = cleaned_intended_audience
        # `expires_at` is computed by the database, from the same clock every
        # read of this row is compared against. Stamping it from the app host
        # instead put the start of the window on one clock and the end of it on
        # another, and the difference between them came straight off the time
        # the owner was promised.
        row = self._execute_one(
            """
            INSERT INTO one_location_public_invites (
              id, owner_user_id, public_code_hash, status, duration_hours,
              expires_at, created_at, updated_at, metadata
            )
            VALUES (
              CAST(:invite_id AS UUID),
              :owner_user_id, :public_code_hash, 'active', :duration_hours,
              clock_timestamp() + (CAST(:duration_hours AS double precision) * INTERVAL '1 hour'),
              clock_timestamp(), clock_timestamp(), CAST(:metadata_json AS JSONB)
            )
            RETURNING *
            """,
            {
                "invite_id": invite_id,
                "owner_user_id": owner_user_id,
                "public_code_hash": token_hash,
                "duration_hours": duration,
                "metadata_json": _json_param_with_public_location(metadata),
            },
        )
        invite = self._public_invite_payload(row)
        if not invite:
            raise OneLocationAgentError(
                "LOCATION_PUBLIC_INVITE_CREATE_FAILED",
                "Could not create the live location link.",
                status_code=500,
            )
        self._insert_event(
            owner_user_id=owner_user_id,
            actor_user_id=owner_user_id,
            event_type="location_public_invite_created",
            required=True,
            metadata={
                "invite_id": invite["id"],
                "duration_hours": duration,
                "location_snapshot": "attached" if public_location else "none",
            },
        )
        return {
            "invite": invite,
            "publicToken": raw_token,
            "publicUrl": invite["publicUrl"],
        }

    def refresh_public_invite_location(
        self,
        *,
        owner_user_id: str,
        invite_id: str,
        location_snapshot: dict[str, Any] | None,
    ) -> dict[str, Any]:
        """Move the pin on the owner's live public link to where they are now.

        Without this the snapshot was written once, at create time, and never
        again -- so a link sold to the recipient as live showed one frozen
        point for its whole window, under a chip that said "Live" and a share
        message that said "View my live location". This is the statement that
        makes those true.

        Deliberately narrow. It writes `metadata.publicLocation` and nothing
        else: not the window, not the label, not the status. An owner
        heartbeating their position must never be able to extend their own
        link past what they agreed to, and `expires_at` is the only thing
        standing between "I shared for an hour" and "I shared until I
        remembered to stop".

        Scoped to one owner and one still-live row, so a stale tab that keeps
        publishing after a revoke gets a 404 rather than quietly resurrecting
        the pin on a link the owner already stopped.
        """

        if not owner_user_id:
            raise OneLocationAgentError(
                "LOCATION_AUTH_REQUIRED", "A user is required.", status_code=401
            )
        settings_row = _assert_sharing_not_off(
            self._execute_one, owner_user_id=owner_user_id, share_kind="share"
        )
        _assert_updates_not_paused(settings_row, share_kind="share")
        public_location = self._public_location_snapshot_payload(location_snapshot)
        if not public_location:
            raise OneLocationAgentError(
                "LOCATION_PUBLIC_LOCATION_INVALID",
                "Public location links need a valid captured location.",
                status_code=422,
            )
        row = self._execute_one(
            """
            SELECT *
            FROM one_location_public_invites
            WHERE id = CAST(:invite_id AS UUID)
              AND owner_user_id = :owner_user_id
              AND status = 'active'
              AND expires_at > NOW()
            LIMIT 1
            """,
            {"invite_id": str(invite_id or ""), "owner_user_id": owner_user_id},
        )
        if not row:
            raise OneLocationAgentError(
                "LOCATION_PUBLIC_INVITE_NOT_ACTIVE",
                "This public location link is no longer active.",
                status_code=404,
            )
        metadata = _loads_json(row.get("metadata")) or {}
        if not isinstance(metadata, dict):
            metadata = {}
        metadata = dict(metadata)
        metadata["publicLocation"] = public_location
        updated = self._execute_one(
            """
            UPDATE one_location_public_invites
            SET metadata = CAST(:metadata_json AS JSONB),
                updated_at = NOW()
            WHERE id = CAST(:invite_id AS UUID)
              AND owner_user_id = :owner_user_id
              AND status = 'active'
              AND expires_at > NOW()
            RETURNING *
            """,
            {
                "invite_id": str(row.get("id") or ""),
                "owner_user_id": owner_user_id,
                "metadata_json": _json_param_with_public_location(metadata),
            },
        )
        if not updated:
            raise OneLocationAgentError(
                "LOCATION_PUBLIC_INVITE_NOT_ACTIVE",
                "This public location link is no longer active.",
                status_code=404,
            )
        invite = self._public_invite_payload(updated)
        # No event per heartbeat. This runs every twenty seconds for as long as
        # a link is live; writing an audit row each time would bury the events
        # that record a decision -- created, revoked, expired -- under a
        # position log nobody reads.
        return {"invite": invite}

    def _public_invite_row_for_token(
        self, *, public_token: str, _verified_owner: str | None = None
    ) -> dict[str, Any]:
        """The live row behind a public token, or a refusal the recipient can read.

        Both messages below are rendered verbatim on the recipient's page --
        `page-client.tsx` takes `loadError.message` straight into the headline --
        so they are product copy, not internal detail. They said "request link"
        until the page moved to /view, which left the one screen a person sees
        when their link has run out describing it as something that asks them
        for a location rather than shows them one.
        """

        normalized_token = public_invite_bearer_token(public_token)
        if len(normalized_token) < 16:
            raise OneLocationAgentError(
                "LOCATION_PUBLIC_INVITE_INVALID",
                "This live location link is invalid.",
                status_code=404,
            )
        row = self._execute_one(
            """
            SELECT i.*
            FROM one_location_public_invites i
            WHERE i.public_code_hash = :public_code_hash
            LIMIT 1
            """,
            {"public_code_hash": _hash_public_value(normalized_token)},
        )
        row = self._expire_public_invite(row)
        if not row or str(row.get("status") or "") != "active":
            raise OneLocationAgentError(
                "LOCATION_PUBLIC_INVITE_NOT_ACTIVE",
                "This live location link is no longer active.",
                status_code=410 if row else 404,
            )
        owner = str(row.get("owner_user_id") or "")
        if _verified_owner is None:
            active = self._live_location_account_ids_cached([owner])
        else:
            active = exclude_retired_account_ids([owner], self._execute_many)
        if owner not in active or (_verified_owner is not None and owner != _verified_owner):
            raise OneLocationAgentError(
                "LOCATION_PUBLIC_INVITE_NOT_ACTIVE",
                "This live location link is no longer active.",
                status_code=410,
            )
        return row

    def resolve_public_invite(self, *, public_token: str) -> dict[str, Any]:
        row = self._public_invite_row_for_token(public_token=public_token)
        invite = self._public_invite_payload(row, public=True)
        # Resolved on read as well as stamped on write.
        #
        # Every link minted before the write existed carries no
        # `owner_safe_label`, and those are exactly the links this change
        # promises to keep working -- they are already inside messages that
        # were sent. Without this they would read "A trusted person" forever,
        # which is the bug, still visible, on the only links anyone currently
        # holds. It also means a sharer who sets or corrects their display name
        # is named correctly on a link they created before doing so.
        #
        # Read-only: no write is issued here. This endpoint is anonymous, and
        # a write on an unauthenticated read path is a different kind of
        # problem from the one being fixed.
        if invite and invite.get("ownerLabel") == PUBLIC_INVITE_DEFAULT_OWNER_LABEL:
            invite["ownerLabel"] = (
                self._public_invite_owner_label(str(row.get("owner_user_id") or ""))
                or PUBLIC_INVITE_DEFAULT_OWNER_LABEL
            )
        result: dict[str, Any] = {"invite": invite}
        # A browser's wall clock may be fast or slow. Give the viewer a
        # database-relative lifetime so it can conceal the pin at the agreed
        # deadline even if the next confirmation request cannot reach us.
        if row.get("remaining_seconds") is not None:
            result["expiresInSeconds"] = max(0.0, float(row["remaining_seconds"]))
        metadata = _loads_json(row.get("metadata")) or {}
        public_location = metadata.get("publicLocation") if isinstance(metadata, dict) else None
        if isinstance(public_location, dict):
            result["publicLocation"] = self._public_location_snapshot_payload(public_location)
        return result

    def _check_public_submission_limits(
        self,
        *,
        invite_id: str,
        visitor_phone_hash: str,
        submitter_fingerprint_hash: str | None,
    ) -> None:
        row = (
            self._execute_one(
                """
            SELECT
              COUNT(*)::int AS total_submissions,
              COUNT(*) FILTER (
                WHERE visitor_phone_hash = :visitor_phone_hash
              )::int AS phone_submissions,
              COUNT(*) FILTER (
                WHERE visitor_phone_hash = :visitor_phone_hash
                  AND submitted_at >= NOW() - (:phone_window_minutes * INTERVAL '1 minute')
              )::int AS recent_phone_submissions,
              COUNT(*) FILTER (
                WHERE :submitter_fingerprint_hash IS NOT NULL
                  AND metadata->>'submitter_fingerprint_hash' = :submitter_fingerprint_hash
                  AND submitted_at >= NOW() - (:fingerprint_window_minutes * INTERVAL '1 minute')
              )::int AS recent_fingerprint_submissions
            FROM one_location_public_invite_submissions
            WHERE invite_id = CAST(:invite_id AS UUID)
            """,
                {
                    "invite_id": invite_id,
                    "visitor_phone_hash": visitor_phone_hash,
                    "submitter_fingerprint_hash": submitter_fingerprint_hash,
                    "phone_window_minutes": PUBLIC_INVITE_PHONE_THROTTLE_MINUTES,
                    "fingerprint_window_minutes": PUBLIC_INVITE_FINGERPRINT_THROTTLE_MINUTES,
                },
            )
            or {}
        )
        total_submissions = int(row.get("total_submissions") or 0)
        phone_submissions = int(row.get("phone_submissions") or 0)
        recent_phone_submissions = int(row.get("recent_phone_submissions") or 0)
        recent_fingerprint_submissions = int(row.get("recent_fingerprint_submissions") or 0)
        if total_submissions >= PUBLIC_INVITE_MAX_SUBMISSIONS_PER_TOKEN:
            raise OneLocationAgentError(
                "LOCATION_PUBLIC_INVITE_SUBMISSION_LIMIT",
                "This request link has reached its submission limit.",
                status_code=429,
            )
        if (
            phone_submissions >= PUBLIC_INVITE_MAX_SUBMISSIONS_PER_PHONE
            or recent_phone_submissions >= PUBLIC_INVITE_MAX_SUBMISSIONS_PER_PHONE
        ):
            raise OneLocationAgentError(
                "LOCATION_PUBLIC_INVITE_ALREADY_SUBMITTED",
                "This phone number has already sent a request for this link.",
                status_code=429,
            )
        if (
            submitter_fingerprint_hash
            and recent_fingerprint_submissions
            >= PUBLIC_INVITE_MAX_SUBMISSIONS_PER_FINGERPRINT_WINDOW
        ):
            raise OneLocationAgentError(
                "LOCATION_PUBLIC_INVITE_THROTTLED",
                "Too many requests were sent recently. Try again later.",
                status_code=429,
            )

    def submit_public_invite_request(
        self,
        *,
        public_token: str,
        visitor_display_name: str,
        phone_number: str,
        message: str | None = None,
        submitter_fingerprint_hash: str | None = None,
    ) -> dict[str, Any]:
        display_name = str(visitor_display_name or "").strip()
        if len(display_name) < 2:
            raise OneLocationAgentError(
                "LOCATION_PUBLIC_VISITOR_NAME_REQUIRED",
                "Enter your name before requesting location access.",
                status_code=422,
            )
        phone_digits = _normalize_phone_digits(phone_number)
        if len(phone_digits) < 8 or len(phone_digits) > 15:
            raise OneLocationAgentError(
                "LOCATION_PUBLIC_VISITOR_PHONE_INVALID",
                "Enter a valid phone number before requesting location access.",
                status_code=422,
            )
        visitor_phone_hash = _hash_public_value(phone_digits)
        message_value = (message or "").strip()[:500] or None
        verified_invite = self._public_invite_row_for_token(public_token=public_token)
        verified_owner = str(verified_invite["owner_user_id"])
        matched_identity = self._identity_row_by_phone_digits(phone_digits)
        matched_user_id = str((matched_identity or {}).get("user_id") or "") or None
        if matched_user_id and matched_user_id not in self._live_location_account_ids(
            [matched_user_id]
        ):
            matched_user_id = None
        with self._event_bound_writer():
            invite_row = self._public_invite_row_for_token(
                public_token=public_token, _verified_owner=verified_owner
            )
            invite_id = str(invite_row.get("id") or "")
            # The token-wide and phone-wide limits are predicates over rows,
            # not a database constraint. Serialize the check with the insert
            # so concurrent submissions cannot both pass it.
            self._execute_one(
                """
                SELECT pg_advisory_xact_lock(hashtextextended(:lock_key, 0)) AS locked
                """,
                {"lock_key": f"one-location-public-submit:{invite_id}"},
            )
            locked_invite_row = self._execute_one(
                """
                SELECT *
                FROM one_location_public_invites
                WHERE id = CAST(:invite_id AS UUID)
                  AND status = 'active'
                  AND expires_at > NOW()
                LIMIT 1
                FOR UPDATE
                """,
                {"invite_id": invite_id},
            )
            if not locked_invite_row:
                raise OneLocationAgentError(
                    "LOCATION_PUBLIC_INVITE_NOT_ACTIVE",
                    "This live location link is no longer active.",
                    status_code=410,
                )
            invite_row = locked_invite_row
            invite = self._public_invite_payload(invite_row) or {}
            invite_metadata = _loads_json(invite_row.get("metadata")) or {}
            public_location = (
                invite_metadata.get("publicLocation") if isinstance(invite_metadata, dict) else None
            )
            has_public_location = isinstance(public_location, dict)
            self._check_public_submission_limits(
                invite_id=invite_id,
                visitor_phone_hash=visitor_phone_hash,
                submitter_fingerprint_hash=submitter_fingerprint_hash,
            )
            owner_user_id = invite["ownerUserId"]
            status_value = "approved" if has_public_location else "pending_identity"
            request: dict[str, Any] | None = None
            if matched_user_id == owner_user_id:
                matched_user_id = None
            if matched_user_id and not has_public_location:
                try:
                    request = self.request_access(
                        requester_user_id=matched_user_id,
                        owner_user_id=owner_user_id,
                        message=message_value or f"Public request from {display_name}",
                        notify_owner=False,
                        require_requester_key_material=True,
                        _expires_after_hours=None,
                        _accounts_verified=True,
                    )
                    status_value = "matched_request_pending"
                except OneLocationAgentError as exc:
                    if exc.code != "LOCATION_RECIPIENT_UNAVAILABLE":
                        raise
                    status_value = "identity_pending_key"
            row = self._execute_one(
                """
                INSERT INTO one_location_public_invite_submissions (
                  invite_id, owner_user_id, visitor_display_name, visitor_phone_hash,
                  visitor_phone_last4, matched_user_id, request_id, status, message,
                  submitted_at, metadata
                )
                VALUES (
                  CAST(:invite_id AS UUID), :owner_user_id, :visitor_display_name,
                  :visitor_phone_hash, :visitor_phone_last4, :matched_user_id,
                  CAST(:request_id AS UUID), :status, :message, NOW(),
                  CAST(:metadata_json AS JSONB)
                )
                RETURNING *
                """,
                {
                    "invite_id": invite["id"],
                    "owner_user_id": owner_user_id,
                    "visitor_display_name": display_name[:120],
                    "visitor_phone_hash": visitor_phone_hash,
                    "visitor_phone_last4": phone_digits[-4:],
                    "matched_user_id": matched_user_id,
                    "request_id": request["id"] if request else None,
                    "status": status_value,
                    "message": message_value,
                    "metadata_json": _json_param(
                        {
                            "intake_only": not has_public_location,
                            "public_location_view": has_public_location,
                            "submitter_fingerprint_hash": submitter_fingerprint_hash,
                        }
                    ),
                },
            )
            submission = self._public_submission_payload(row)
            if not submission:
                raise OneLocationAgentError(
                    "LOCATION_PUBLIC_SUBMISSION_FAILED",
                    "Could not send the public location request.",
                    status_code=500,
                )
            self._insert_event(
                owner_user_id=owner_user_id,
                actor_user_id=matched_user_id,
                recipient_user_id=matched_user_id,
                request_id=request["id"] if request else None,
                event_type="location_public_invite_submitted",
                metadata={
                    "invite_id": invite["id"],
                    "submission_id": submission["id"],
                    "request_id": request["id"] if request else None,
                    "matched": bool(matched_user_id),
                    "request_created": bool(request),
                    "intake_only": not has_public_location,
                    "public_location_view": has_public_location,
                    "counterpart_label": display_name[:80],
                    "visitor_label": display_name[:80],
                },
                required=True,
            )
        self._send_metadata_notification(
            user_id=owner_user_id,
            notification_type="location_public_invite_submitted",
            title="Public location viewed" if has_public_location else "Public location request",
            body=(
                f"{display_name[:80]} opened your public location link."
                if has_public_location
                else f"{display_name[:80]} requested location access from your link."
            ),
            notification_tag=f"one-location-public-request:{submission['id']}",
            request_url=_one_location_url(
                requestId=request["id"] if request else None,
                submissionId=submission["id"],
                section="public_responses",
            ),
            data={
                "submission_id": submission["id"],
                "invite_id": invite["id"],
                "request_id": request["id"] if request else None,
                "visitor_display_label": display_name[:80],
                "matched_user_id": matched_user_id,
                "status": status_value,
            },
        )
        result = {"submission": self._public_submission_payload(row, public=True)}
        if has_public_location:
            result["publicLocation"] = public_location
        return result

    def revoke_public_invite(
        self,
        *,
        owner_user_id: str,
        invite_id: str,
        command_operation_id: str | None = None,
        command_binding: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        from hushh_mcp.services.action_directive_ledger import ActionDirectiveAuthorityError
        from hushh_mcp.services.location_public_link_writer import write_public_link

        try:
            result = write_public_link(
                self,
                owner=owner_user_id,
                action="location.revoke_public_link",
                invite_id=invite_id,
                operation=command_operation_id,
                binding=command_binding,
                effect=lambda: {
                    "invite": self._revoke_public_invite(
                        owner_user_id=owner_user_id, invite_id=invite_id
                    )
                },
            )
            return {
                **result["invite"],
                **(
                    {"operationReceipt": result["operationReceipt"]} if command_operation_id else {}
                ),
            }
        except ActionDirectiveAuthorityError as exc:
            raise OneLocationAgentError(
                "LOCATION_PUBLIC_LINK_REVIEW_REQUIRED", str(exc), status_code=409
            ) from None

    def _revoke_public_invite(self, *, owner_user_id: str, invite_id: str) -> dict[str, Any]:
        row = self._execute_one(
            """
            UPDATE one_location_public_invites
            SET status = 'revoked',
                revoked_at = NOW(),
                updated_at = NOW(),
                metadata = COALESCE(metadata, '{}'::jsonb) - 'publicLocation'
            WHERE id = CAST(:invite_id AS UUID)
              AND owner_user_id = :owner_user_id
              AND status = 'active'
            RETURNING *
            """,
            {"owner_user_id": owner_user_id, "invite_id": invite_id},
        )
        if not row:
            existing = self._execute_one(
                """
                SELECT *
                FROM one_location_public_invites
                WHERE id = CAST(:invite_id AS UUID)
                  AND owner_user_id = :owner_user_id
                  AND status = 'revoked'
                """,
                {"owner_user_id": owner_user_id, "invite_id": invite_id},
            )
            if existing:
                return self._public_invite_payload(existing) or {}
            raise OneLocationAgentError(
                "LOCATION_PUBLIC_INVITE_NOT_FOUND",
                "Active public request link was not found.",
                status_code=404,
            )
        invite = self._public_invite_payload(row) or {}
        self._insert_event(
            owner_user_id=owner_user_id,
            actor_user_id=owner_user_id,
            event_type="location_public_invite_revoked",
            required=True,
            metadata={"invite_id": invite_id},
        )
        return invite

    def create_circle_invite(
        self,
        *,
        owner_user_id: str,
        duration_hours: float,
        message: str | None = None,
    ) -> dict[str, Any]:
        if not owner_user_id:
            raise OneLocationAgentError(
                "LOCATION_AUTH_REQUIRED", "A user is required.", status_code=401
            )
        try:
            duration = normalize_duration_hours(duration_hours)
        except ValueError as exc:
            raise OneLocationAgentError(
                "LOCATION_DURATION_INVALID",
                str(exc),
                status_code=422,
            ) from exc
        raw_token = secrets.token_urlsafe(32)
        token_hash = _hash_public_value(raw_token)
        owner_identity = self._identity_row(owner_user_id)
        owner_label = _identity_display_label(owner_identity)
        message_value = (message or "").strip()[:500] or None
        row = self._execute_one(
            """
            INSERT INTO one_location_circle_invites (
              owner_user_id, invite_code_hash, status, duration_hours,
              expires_at, message, created_at, updated_at, metadata
            )
            VALUES (
              :owner_user_id, :invite_code_hash, 'active', :duration_hours,
              :expires_at, :message, NOW(), NOW(), CAST(:metadata_json AS JSONB)
            )
            RETURNING *
            """,
            {
                "owner_user_id": owner_user_id,
                "invite_code_hash": token_hash,
                "duration_hours": duration,
                "expires_at": _utcnow() + timedelta(hours=duration),
                "message": message_value,
                "metadata_json": _json_param({"owner_safe_label": owner_label}),
            },
        )
        invite = self._circle_invite_payload(row)
        if not invite:
            raise OneLocationAgentError(
                "LOCATION_CIRCLE_INVITE_CREATE_FAILED",
                "Could not create the Invite to One link.",
                status_code=500,
            )
        self._insert_event(
            owner_user_id=owner_user_id,
            actor_user_id=owner_user_id,
            event_type="location_circle_invite_created",
            metadata={"invite_id": invite["id"], "duration_hours": duration},
        )
        return {
            "invite": invite,
            "inviteToken": raw_token,
            "inviteUrl": _circle_invite_url(raw_token),
        }

    def _circle_invite_row_for_token(self, *, invite_token: str) -> dict[str, Any]:
        normalized_token = str(invite_token or "").strip()
        if len(normalized_token) < 16:
            raise OneLocationAgentError(
                "LOCATION_CIRCLE_INVITE_INVALID",
                "This Invite to One link is invalid.",
                status_code=404,
            )
        row = self._execute_one(
            """
            SELECT i.*
            FROM one_location_circle_invites i
            WHERE i.invite_code_hash = :invite_code_hash
            LIMIT 1
            """,
            {"invite_code_hash": _hash_public_value(normalized_token)},
        )
        row = self._expire_circle_invite(row)
        if not row or str(row.get("status") or "") != "active":
            raise OneLocationAgentError(
                "LOCATION_CIRCLE_INVITE_NOT_ACTIVE",
                "This Invite to One link is no longer active.",
                status_code=410 if row else 404,
            )
        return row

    def resolve_circle_invite(self, *, invite_token: str) -> dict[str, Any]:
        row = self._circle_invite_row_for_token(invite_token=invite_token)
        return {"invite": self._circle_invite_payload(row, public=True)}

    def claim_circle_invite(
        self,
        *,
        invite_token: str,
        claimant_user_id: str,
        message: str | None = None,
    ) -> dict[str, Any]:
        if not claimant_user_id:
            raise OneLocationAgentError(
                "LOCATION_AUTH_REQUIRED",
                "Sign in before accepting this Invite to One link.",
                status_code=401,
            )
        invite_row = self._circle_invite_row_for_token(invite_token=invite_token)
        owner_user_id = str(invite_row.get("owner_user_id") or "")
        if owner_user_id == claimant_user_id:
            raise OneLocationAgentError(
                "LOCATION_CIRCLE_INVITE_SELF",
                "Open One Location instead of accepting your own Invite to One link.",
                status_code=422,
            )
        invite_id = str(invite_row.get("id") or "")
        claimant_identity = self._identity_row(claimant_user_id)
        if not claimant_identity or not bool(claimant_identity.get("phone_verified")):
            raise OneLocationAgentError(
                "LOCATION_PHONE_VERIFICATION_REQUIRED",
                "Verify your phone number before joining One Network.",
                status_code=409,
            )
        owner_identity = self._identity_row(owner_user_id)
        with self._event_bound_writer():
            # The invite, trusted edge, audit rows, and Feed projection are one
            # transition. A failed event insert therefore leaves the invite
            # active and retryable instead of half-claimed.
            row = self._execute_one(
                """
                UPDATE one_location_circle_invites
                SET status = 'claimed',
                    claimed_by_user_id = :claimant_user_id,
                    claimed_at = NOW(),
                    updated_at = NOW()
                WHERE id = CAST(:invite_id AS UUID)
                  AND owner_user_id = :owner_user_id
                  AND status = 'active'
                RETURNING *
                """,
                {
                    "invite_id": invite_id,
                    "owner_user_id": owner_user_id,
                    "claimant_user_id": claimant_user_id,
                },
            )
            if not row:
                raise OneLocationAgentError(
                    "LOCATION_CIRCLE_INVITE_NOT_ACTIVE",
                    "This Invite to One link is no longer active.",
                    status_code=410,
                )
            invite = self._circle_invite_payload(row) or {}
            connection_row = self._execute_one(
                """
                INSERT INTO trusted_connections (
                  owner_user_id, trusted_user_id, status, source, resolved_via,
                  created_at, updated_at, metadata
                )
                VALUES (
                  :owner_user_id, :trusted_user_id, 'active', 'circle_invite', 'user_id',
                  NOW(), NOW(), CAST(:metadata_json AS JSONB)
                )
                ON CONFLICT (owner_user_id, trusted_user_id) DO UPDATE SET
                  status = 'active',
                  updated_at = NOW(),
                  revoked_at = NULL,
                  source = 'circle_invite'
                RETURNING id, owner_user_id, trusted_user_id, status,
                          created_at, updated_at, revoked_at
                """,
                {
                    "owner_user_id": claimant_user_id,
                    "trusted_user_id": owner_user_id,
                    "metadata_json": _json_param(
                        {"source": "invite_to_one", "invite_id": invite_id}
                    ),
                },
            )
            if not connection_row:
                raise OneLocationAgentError(
                    "LOCATION_NETWORK_CONNECTION_FAILED",
                    "Could not connect this One Network invite.",
                    status_code=500,
                )
            connection: dict[str, Any] = {
                "id": str(connection_row.get("id") or ""),
                "userAId": owner_user_id,
                "userBId": claimant_user_id,
                "inviterUserId": owner_user_id,
                "inviteeUserId": claimant_user_id,
                "inviteId": invite_id,
                "status": str(connection_row.get("status") or "active"),
                "connectedAt": _iso(connection_row.get("created_at")),
                "createdAt": _iso(connection_row.get("created_at")),
                "updatedAt": _iso(connection_row.get("updated_at")),
                "revokedAt": _iso(connection_row.get("revoked_at")),
            }
            claimant_label = _identity_notification_label(claimant_identity, fallback="Someone")
            owner_label = _identity_notification_label(owner_identity)
            event_metadata = {
                "invite_id": invite_id,
                "connection_id": connection["id"],
                "counterpart_label": claimant_label,
                "invitee_display_label": claimant_label,
                "owner_label": owner_label,
                "inviter_display_label": owner_label,
            }
            self._insert_event(
                owner_user_id=owner_user_id,
                actor_user_id=claimant_user_id,
                recipient_user_id=claimant_user_id,
                event_type="location_circle_invite_claimed",
                metadata=event_metadata,
                required=True,
            )
            self._insert_event(
                owner_user_id=owner_user_id,
                actor_user_id=claimant_user_id,
                recipient_user_id=claimant_user_id,
                event_type="location_one_network_joined",
                metadata=event_metadata,
                required=True,
            )
        self._send_metadata_notification(
            user_id=owner_user_id,
            notification_type="location_one_network_joined",
            title="Invite to One accepted",
            body=f"{claimant_label} joined your One Network.",
            notification_tag=f"one-location-network:{connection['id']}",
            request_url=_one_location_url(section="people"),
            data={
                "connection_id": connection["id"],
                "invite_id": invite_id,
                "invitee_user_id": claimant_user_id,
                "invitee_display_label": claimant_label,
            },
        )
        self._send_metadata_notification(
            user_id=claimant_user_id,
            notification_type="location_one_network_joined",
            title="You're connected on One",
            body=f"You and {owner_label} can now use One Location together.",
            notification_tag=f"one-location-network:{connection['id']}",
            request_url=_one_location_url(section="people"),
            data={
                "connection_id": connection["id"],
                "invite_id": invite_id,
                "inviter_user_id": owner_user_id,
                "inviter_display_label": owner_label,
            },
        )
        return {"invite": invite, "connection": connection}

    def revoke_circle_invite(self, *, owner_user_id: str, invite_id: str) -> dict[str, Any]:
        row = self._execute_one(
            """
            UPDATE one_location_circle_invites
            SET status = 'revoked', revoked_at = NOW(), updated_at = NOW()
            WHERE id = CAST(:invite_id AS UUID)
              AND owner_user_id = :owner_user_id
              AND status = 'active'
            RETURNING *
            """,
            {"owner_user_id": owner_user_id, "invite_id": invite_id},
        )
        if not row:
            raise OneLocationAgentError(
                "LOCATION_CIRCLE_INVITE_NOT_FOUND",
                "Active Invite to One link was not found.",
                status_code=404,
            )
        invite = self._circle_invite_payload(row) or {}
        self._insert_event(
            owner_user_id=owner_user_id,
            actor_user_id=owner_user_id,
            event_type="location_circle_invite_revoked",
            metadata={"invite_id": invite_id},
        )
        return invite

    def list_state(
        self, *, user_id: str, read_only: bool = False, require_complete: bool = False
    ) -> dict[str, Any]:
        return self._list_state(
            user_id=user_id, read_only=read_only, require_complete=require_complete
        )

    def list_consent_state(self, *, user_id: str) -> dict[str, Any]:
        """Count projection with the full state's caps, owner predicates and expiry.

        Recommendations, recipient keys and standing preferences are not used by
        consent counts. Complete source inventory still uses list_state.
        """
        return self._list_state(user_id=user_id, consent_only=True)

    def _list_state(
        self,
        *,
        user_id: str,
        read_only: bool = False,
        require_complete: bool = False,
        consent_only: bool = False,
    ) -> dict[str, Any]:
        # Resilience: one failing auxiliary section (e.g. schema drift on a
        # rarely-used table) must NOT 500 the whole endpoint. A 500 here cascades
        # into the consent-center contributor (which then returns empty buckets)
        # AND breaks the One Location page on every load. Each section below is
        # fetched by `_run_read_queries_parallel`, which gives every auxiliary task the
        # same per-section degrade-to-`[]`-and-log resilience a sequential
        # `_safe_many` call gave it before, while running the 10 independent
        # reads concurrently instead of one cross-continent round trip at a
        # time -- this loop used to be most of why this endpoint was slow.
        # Explicit pod data-door reads, consent counts and complete inventory
        # must remain read-only even when the hub rollback valve is false.
        # Ordinary GET state is read-only by default; retention owns settlement.
        read_only_state = (
            read_only
            or consent_only
            or require_complete
            or str(os.getenv("ONE_LOCATION_READ_ONLY_STATE_ENABLED") or "true").strip().lower()
            in {"1", "true", "yes", "on"}
        )
        if not read_only_state:
            try:
                self._expire_stale_requests(user_id)
            except Exception as exc:  # noqa: BLE001 - compatibility housekeeping
                logger.warning(
                    "one_location.list_state.expire_stale_requests_failed user=%s error=%s",
                    user_id,
                    exc,
                )
            try:
                self._expire_stale_grants(user_id)
            except Exception as exc:  # noqa: BLE001 - compatibility housekeeping
                logger.warning(
                    "one_location.list_state.expire_stale_failed user=%s error=%s",
                    user_id,
                    exc,
                )
        recipients = []
        named_circles = []
        circle_service = None
        if not consent_only:
            try:
                recipients = self.list_verified_recipients(owner_user_id=user_id)
            except Exception as exc:  # noqa: BLE001
                if require_complete:
                    raise
                logger.warning(
                    "one_location.list_state.recipients_failed user=%s error=%s",
                    user_id,
                    exc,
                )
                recipients = []
            circle_service = None
            try:
                from hushh_mcp.services.one_location_circle_service import (
                    OneLocationCircleService,
                )

                circle_service = OneLocationCircleService()
                named_circles = circle_service.list_circles(user_id=user_id)
            except Exception as exc:  # noqa: BLE001 - additive schema rollout
                if require_complete:
                    raise
                logger.warning(
                    "one_location.list_state.named_circles_failed user=%s error=%s",
                    redact_log_field("user_id", user_id),
                    exc,
                )
                named_circles = []
        try:
            from hushh_mcp.services.one_location_circle_service import OneLocationCircleService

            circle_member_invites = (
                circle_service or OneLocationCircleService()
            ).list_member_invites(
                user_id=user_id,
                direction="incoming",
                expire_stale=not read_only_state,
                **({"require_complete": True} if require_complete else {}),
            )
        except Exception as exc:  # noqa: BLE001 - additive schema rollout
            if getattr(exc, "code", None) == "DIRECTORY_IDENTITY_UNAVAILABLE":
                raise OneLocationAgentError(
                    "DIRECTORY_IDENTITY_UNAVAILABLE",
                    str(getattr(exc, "message", "Directory identity is temporarily unavailable.")),
                    status_code=503,
                ) from None
            if require_complete:
                raise
            logger.warning(
                "one_location.list_state.circle_member_invites_failed user=%s error=%s",
                redact_log_field("user_id", user_id),
                exc,
            )
            circle_member_invites = []
        # The caller's OWN active recipient key, including the opaque
        # vault-key-encrypted private blob. Scoped to this user_id and returned only
        # here (never in the `recipients` list shown to other users), so a device the
        # user signs into can recover the shared keypair after vault unlock.
        #
        # Standing permission is different from the auxiliary projections: an
        # unavailable read must not look like "off" while a live rule remains
        # enabled on the server. Query it outside the best-effort batch so the
        # state request fails visibly on database or permission errors. A real
        # missing row is still projected as off by this method.
        auto_approve_preference = None
        nearby_check_in_preferences = None
        sos_voice_preference = None
        if not consent_only:
            auto_approve_preference = self.get_auto_approve_preference(user_id=user_id)
            nearby_check_in_preferences = self.get_nearby_check_in_defaults(user_id=user_id)
            sos_voice_preference = self.get_sos_voice_preference(user_id=user_id)
        state_queries: list[tuple[str, str, dict[str, Any]]] = [
            (
                "owner_grants",
                """
                    SELECT
                      g.*,
                      r.display_name AS recipient_display_name,
                      r.photo_url AS recipient_photo_url,
                      r.custom_photo_url AS recipient_custom_photo_url,
                      r.phone_number AS recipient_phone_number
                    FROM one_location_share_grants g
                    LEFT JOIN actor_identity_cache r ON r.user_id = g.recipient_user_id
                    WHERE g.owner_user_id = :user_id
                      AND g.recipient_user_id <> :user_id
                      AND BTRIM(g.recipient_user_id) <> BTRIM(:user_id)
                    ORDER BY (
                      g.status = 'active'
                      AND (g.expires_at IS NULL OR g.expires_at > clock_timestamp())
                    ) DESC,
                    g.created_at DESC
                    LIMIT :source_limit
                    """,
                {"user_id": user_id, "source_limit": None if require_complete else 50},
            ),
            (
                "received_grants",
                RECEIVED_GRANTS_FEED_SQL,
                {"user_id": user_id, "source_limit": None if require_complete else 50},
            ),
            (
                "requests",
                """
                    SELECT
                      req.*,
                      requester.display_name AS requester_display_name,
                      requester.photo_url AS requester_photo_url,
                      requester.custom_photo_url AS requester_custom_photo_url,
                      requester.phone_number AS requester_phone_number,
                      owner.display_name AS owner_display_name,
                      owner.photo_url AS owner_photo_url,
                      owner.custom_photo_url AS owner_custom_photo_url,
                      owner.phone_number AS owner_phone_number,
                      extended.expires_at AS extends_grant_expires_at,
                      (
                        req.expires_at IS NULL
                        AND req.referred_by_user_id IS NULL
                        AND NOT EXISTS (
                          SELECT 1 FROM one_location_referrals referral
                          WHERE referral.request_id = req.id
                        )
                        AND NOT EXISTS (
                          SELECT 1 FROM one_location_public_invite_submissions submission
                          WHERE submission.request_id = req.id
                        )
                      ) AS legacy_direct_request
                    FROM one_location_access_requests req
                    LEFT JOIN actor_identity_cache requester ON requester.user_id = req.requester_user_id
                    LEFT JOIN actor_identity_cache owner ON owner.user_id = req.owner_user_id
                    -- The live share an extra-time ask is about. Joined here so both
                    -- sides can render "3 more hours on top of the 45 minutes left"
                    -- from the state they already load, with no per-row round trip.
                    LEFT JOIN one_location_share_grants extended ON extended.id = req.extends_grant_id
                    WHERE req.owner_user_id = :user_id OR req.requester_user_id = :user_id
                    ORDER BY req.requested_at DESC
                    LIMIT :source_limit
                    """,
                {"user_id": user_id, "source_limit": None if require_complete else 50},
            ),
            (
                "referrals",
                """
                    SELECT *
                    FROM one_location_referrals
                    WHERE owner_user_id = :user_id
                       OR referring_user_id = :user_id
                       OR referred_user_id = :user_id
                    ORDER BY created_at DESC
                    LIMIT :source_limit
                    """,
                {"user_id": user_id, "source_limit": None if require_complete else 50},
            ),
            (
                "public_invites",
                """
                    SELECT *, (expires_at <= clock_timestamp()) AS expired_by_db_clock
                    FROM one_location_public_invites
                    WHERE owner_user_id = :user_id
                    ORDER BY created_at DESC
                    LIMIT :source_limit
                    """,
                {"user_id": user_id, "source_limit": None if require_complete else 20},
            ),
            (
                "circle_invites",
                """
                    SELECT *
                    FROM one_location_circle_invites
                    WHERE owner_user_id = :user_id
                       OR claimed_by_user_id = :user_id
                    ORDER BY created_at DESC
                    LIMIT :source_limit
                    """,
                {"user_id": user_id, "source_limit": None if require_complete else 20},
            ),
            (
                "network_connections",
                """
                    SELECT id, owner_user_id, trusted_user_id, status, created_at, updated_at, revoked_at
                    FROM trusted_connections
                    WHERE status = 'active'
                      AND owner_user_id = :user_id
                    ORDER BY created_at DESC
                    LIMIT :source_limit
                    """,
                {"user_id": user_id, "source_limit": None if require_complete else 50},
            ),
            (
                "sms_contacts",
                """
                    SELECT sms.contact_user_id AS contact_user_id
                    FROM one_location_sms_contacts sms
                    WHERE sms.owner_user_id = :user_id
                      AND NOT EXISTS (
                        SELECT 1 FROM one_location_circle_memberships sms_membership
                        JOIN one_location_circles sms_circle ON sms_circle.id=sms_membership.circle_id
                        WHERE sms_circle.owner_user_id=:user_id AND sms_circle.is_system AND sms_circle.system_kind='sms'
                          AND sms_membership.user_id=sms.contact_user_id
                      )
                      AND EXISTS (
                        SELECT 1 WHERE EXISTS (
                          SELECT 1
                          FROM connections c
                          WHERE c.status = 'active'
                            AND (
                              (c.user_a_id = :user_id AND c.user_b_id = sms.contact_user_id)
                              OR
                              (c.user_b_id = :user_id AND c.user_a_id = sms.contact_user_id)
                            )
                        )
                        OR EXISTS (
                          SELECT 1
                          FROM one_location_circle_memberships mine
                          JOIN one_location_circle_memberships theirs
                            ON theirs.circle_id = mine.circle_id
                           AND theirs.user_id = sms.contact_user_id
                           AND theirs.status = 'active'
                          JOIN one_location_circles circle
                            ON circle.id = mine.circle_id
                           AND circle.status = 'active'
                           -- A product-managed Circle lists people together without introducing
                           -- them, and this arm never said so. It joins membership to membership
                           -- and never mentions `circle.owner_user_id`, so two people became
                           -- eligible for each other's live location the moment they shared a
                           -- Circle -- and `list_verified_recipients` uses the same arm, so each
                           -- appeared in the other's share picker by name.
                           --
                           -- On the SMS Circle that is ten strangers, and contradicts that
                           -- Circle's own design note. On a Trusted Circle holding every
                           -- connection it would be every PAIR of your connections: 19,900 edges
                           -- at 200 connections, none of them consented to. An auto-share hook
                           -- was removed from `accept_request` once already for a smaller
                           -- version of this.
                           --
                           -- So for a Circle the product manages, one side has to be its owner.
                           -- Circles a person made themselves are untouched: those members chose
                           -- each other's company.
                           -- Trusted is excluded outright, not merely owner-scoped.
                           -- Everyone in it is already a connection, so they satisfy the
                           -- connection arm above and lose nothing here. What it closes is the
                           -- other direction: contact sync (#5458) puts matched people into
                           -- Trusted before they have accepted anything, and membership must not
                           -- be what makes them shareable. Authority comes from the connection.
                           -- Trusted records who you are connected to; it never decides who can
                           -- see you.
                           AND circle.system_kind IS DISTINCT FROM 'trusted'
                           AND (
                             (circle.system_kind IS NULL AND NOT circle.is_system)
                             OR circle.owner_user_id = mine.user_id
                             OR circle.owner_user_id = theirs.user_id
                           )
                          WHERE mine.user_id = :user_id
                            AND mine.status = 'active'
                        )
                      )

                    UNION

                    -- The emergency Circle's roster. Same reason as
                    -- `list_sms_contact_ids`: since #5426 this is where the
                    -- list actually lives, and driving from
                    -- `one_location_sms_contacts` alone left anyone added
                    -- through Circle detail out of the state the client reads.
                    SELECT membership.user_id AS contact_user_id
                    FROM one_location_circle_memberships membership
                    JOIN one_location_circles circle
                      ON circle.id = membership.circle_id
                     AND circle.owner_user_id = :user_id
                     AND circle.is_system AND circle.system_kind = 'sms'
                     AND circle.status = 'active'
                    WHERE membership.status = 'active'
                      AND membership.user_id <> :user_id
                    """,
                {"user_id": user_id},
            ),
            (
                "public_submissions",
                """
                    SELECT
                      submission.*,
                      req.status AS request_status
                    FROM one_location_public_invite_submissions submission
                    LEFT JOIN one_location_access_requests req ON req.id = submission.request_id
                    WHERE submission.owner_user_id = :user_id
                       OR submission.matched_user_id = :user_id
                    ORDER BY submission.submitted_at DESC
                    LIMIT :source_limit
                    """,
                {"user_id": user_id, "source_limit": None if require_complete else 50},
            ),
            (
                "my_recipient_key",
                """
                    SELECT key_id, public_key_jwk, algorithm, encrypted_private_key_jwk,
                           created_at AS key_created_at
                    FROM one_location_recipient_keys
                    WHERE user_id = :user_id
                      AND status = 'active'
                    ORDER BY created_at DESC
                    LIMIT 1
                    """,
                {"user_id": user_id},
            ),
        ]
        if consent_only:
            state_queries = [
                task
                for task in state_queries
                if task[0]
                in {
                    "owner_grants",
                    "received_grants",
                    "requests",
                    "public_invites",
                }
            ]
        _sections = self._run_batched_read_queries(
            state_queries,
            **({"require_complete": True} if require_complete else {}),
            required_sections=frozenset() if consent_only else frozenset({"my_recipient_key"}),
        )
        owner_grants = _sections.get("owner_grants", [])
        received_grants = _sections.get("received_grants", [])
        requests = _sections.get("requests", [])
        referrals = _sections.get("referrals", [])
        public_invites = _sections.get("public_invites", [])
        circle_invites = _sections.get("circle_invites", [])
        network_connections = _sections.get("network_connections", [])
        sms_contacts = _sections.get("sms_contacts", [])
        public_submissions = _sections.get("public_submissions", [])
        # Retained grants, requests and SMS rows are not account lifecycle authority.
        if not consent_only:
            peer_sections = [
                (owner_grants, "recipient_user_id"),
                (received_grants, "owner_user_id"),
                (requests, "owner_user_id"),
                (requests, "requester_user_id"),
                (requests, "referred_by_user_id"),
                (network_connections, "trusted_user_id"),
                (sms_contacts, "contact_user_id"),
                (public_submissions, "owner_user_id"),
                (public_submissions, "matched_user_id"),
            ]
            peer_ids = {
                str(row[key])
                for rows, key in peer_sections
                for row in rows
                if row.get(key) and row[key] != user_id
            }
            active_ids = self._live_location_account_ids_cached(sorted(peer_ids)) | {user_id}
            normalized_user_id = str(user_id or "").strip()
            owner_grants = [
                row
                for row in owner_grants
                if row.get("recipient_user_id") in active_ids
                and str(row.get("recipient_user_id") or "").strip() != normalized_user_id
            ]
            received_grants = [
                row
                for row in received_grants
                if row.get("owner_user_id") in active_ids
                and str(row.get("owner_user_id") or "").strip() != normalized_user_id
            ]
            requests = [
                row
                for row in requests
                if row.get("owner_user_id") in active_ids
                and row.get("requester_user_id") in active_ids
                and (not row.get("referred_by_user_id") or row["referred_by_user_id"] in active_ids)
            ]
            network_connections = [
                row for row in network_connections if row.get("trusted_user_id") in active_ids
            ]
            sms_contacts = [row for row in sms_contacts if row.get("contact_user_id") in active_ids]
            public_submissions = [
                row
                for row in public_submissions
                if row.get("owner_user_id") in active_ids
                and (not row.get("matched_user_id") or row["matched_user_id"] in active_ids)
            ]
        my_recipient_key_rows = _sections.get("my_recipient_key", [])
        my_recipient_key = None
        if my_recipient_key_rows:
            _mrk = my_recipient_key_rows[0]
            my_recipient_key = {
                "keyId": str(_mrk.get("key_id") or "") or None,
                "publicKeyJwk": _loads_json(_mrk.get("public_key_jwk")),
                "keyAlgorithm": str(_mrk.get("algorithm") or "ECDH-P256-AES256-GCM"),
                "encryptedPrivateKeyJwk": _loads_json(_mrk.get("encrypted_private_key_jwk")),
                "keyRegisteredAt": _iso(_mrk.get("key_created_at")),
            }

        return {
            "recipients": recipients,
            "circles": named_circles,
            "autoApprovePreference": auto_approve_preference,
            "nearbyCheckInPreferences": nearby_check_in_preferences,
            "sosVoicePreference": sos_voice_preference,
            "myRecipientKey": my_recipient_key,
            "ownerGrants": [
                payload
                for row in owner_grants
                if (
                    payload := self._grant_payload(
                        self._project_expired(row) if read_only_state else row
                    )
                )
            ],
            # Only the recipient's own view carries their Feed clear; the
            # owner's grants never say whether or when it was cleared.
            "receivedGrants": [
                {
                    **payload,
                    "recipientClearedAt": _iso(row.get("recipient_cleared_at")),
                    "feedConfirmedAt": _iso(row.get("feed_confirmed_at")),
                    **(
                        {"feedLatestSms": row["feed_latest_sms"]}
                        if isinstance(row.get("feed_latest_sms"), bool)
                        else {}
                    ),
                    **(
                        {"feedSmsConfirmed": row["feed_sms_confirmed"]}
                        if isinstance(row.get("feed_sms_confirmed"), bool)
                        else {}
                    ),
                }
                for row in received_grants
                if (
                    payload := self._grant_payload(
                        self._project_expired(row) if read_only_state else row
                    )
                )
            ],
            "requests": [payload for row in requests if (payload := self._request_payload(row))],
            "referrals": [payload for row in referrals if (payload := self._referral_payload(row))],
            "publicInvites": [
                payload
                for row in public_invites
                if (
                    payload := self._public_invite_payload(
                        self._project_public_invite_expired(row)
                        if read_only_state
                        else self._expire_public_invite(row)
                    )
                )
            ],
            "circleInvites": [
                payload
                for row in circle_invites
                if (
                    payload := self._circle_invite_payload(
                        self._project_expired(row)
                        if read_only_state
                        else self._expire_circle_invite(row)
                    )
                )
            ],
            "circleMemberInvites": circle_member_invites,
            "networkConnections": [
                payload
                for row in network_connections
                if (payload := self._trusted_connection_as_network_payload(row))
            ],
            "smsContactUserIds": [
                str(row.get("contact_user_id") or "")
                for row in sms_contacts
                if str(row.get("contact_user_id") or "").strip()
            ],
            "publicInviteSubmissions": [
                payload
                for row in public_submissions
                if (payload := self._public_submission_payload(row))
            ],
            "capabilityScopes": LOCATION_CAPABILITY_SCOPES,
        }

    def observe_command_status(
        self, *, user_id: str, kind: str, page: int = 1, limit: int = 20
    ) -> dict[str, Any]:
        """Metadata-only observation: no expiry mutation, key, envelope or coordinate."""
        if kind not in {"shares", "requests", "links"}:
            raise ValueError("Unknown Location observation.")
        if not 1 <= page <= 250 or not 1 <= limit <= 20:
            raise ValueError("Location observation exceeds its bounds.")
        if kind == "links":
            rows = self._execute_many(
                """SELECT status, expires_at, duration_hours
                FROM one_location_public_invites WHERE owner_user_id=:user
                  AND status='active' AND expires_at>clock_timestamp()
                ORDER BY created_at DESC, id LIMIT :limit OFFSET :offset""",
                {"user": user_id, "limit": limit + 1, "offset": (page - 1) * limit},
            )
            return {
                "hasMore": len(rows) > limit,
                "items": [
                    {
                        "status": row["status"],
                        "expiresAt": _iso(row["expires_at"]),
                        "durationHours": float(row["duration_hours"]),
                    }
                    for row in rows[:limit]
                ],
            }
        queries = {
            "shares": """SELECT item.id, item.status, item.expires_at,
                CASE WHEN item.owner_user_id=:user THEN 'outgoing' ELSE 'incoming' END AS direction,
                identity.display_name AS person_name
                FROM one_location_share_grants item LEFT JOIN actor_identity_cache identity
                  ON identity.user_id=CASE WHEN item.owner_user_id=:user THEN item.recipient_user_id ELSE item.owner_user_id END
                WHERE item.owner_user_id=:user OR item.recipient_user_id=:user
                ORDER BY item.created_at DESC, item.id
                LIMIT :limit OFFSET :offset""",
            "requests": """SELECT item.id, item.status, item.expires_at,
                CASE WHEN item.owner_user_id=:user THEN 'incoming' ELSE 'outgoing' END AS direction,
                identity.display_name AS person_name
                FROM one_location_access_requests item LEFT JOIN actor_identity_cache identity
                  ON identity.user_id=CASE WHEN item.owner_user_id=:user THEN item.requester_user_id ELSE item.owner_user_id END
                WHERE item.owner_user_id=:user OR item.requester_user_id=:user
                ORDER BY item.requested_at DESC, item.id
                LIMIT :limit OFFSET :offset""",
        }
        rows = self._execute_many(
            queries[kind], {"user": user_id, "limit": limit + 1, "offset": (page - 1) * limit}
        )
        now = datetime.now(timezone.utc)
        return {
            "hasMore": len(rows) > limit,
            "items": [
                {
                    "id": str(row["id"]),
                    "direction": row["direction"],
                    "personName": row.get("person_name"),
                    "status": "expired"
                    if row.get("expires_at")
                    and row["expires_at"] <= now
                    and row["status"] in {"active", "pending"}
                    else row["status"],
                    "expiresAt": _iso(row.get("expires_at")),
                }
                for row in rows[:limit]
            ],
        }

    def list_active_owner_grants(self, *, owner_user_id: str) -> list[dict[str, Any]]:
        """The owner's own active shares, for a caller that needs only this.

        A narrow twin of the ``owner_grants`` section inside ``list_state`` --
        same SQL, same row shaping -- for callers that would otherwise have to
        pay for all ten of that call's parallel sections (grants, requests,
        circles, invites, referrals...) just to look one active grant up by
        name. Voice's backend-direct stop_share tool is exactly that caller;
        `list_state` is already flagged as a heavy, DB-pool-pressuring call in
        this codebase, and adding a second voice-triggered path through it
        would make that worse, not safer.
        """
        rows = self._execute_many(
            """
            SELECT
              g.*,
              r.display_name AS recipient_display_name,
              r.photo_url AS recipient_photo_url,
              r.custom_photo_url AS recipient_custom_photo_url,
              r.phone_number AS recipient_phone_number
            FROM one_location_share_grants g
            LEFT JOIN actor_identity_cache r ON r.user_id = g.recipient_user_id
            WHERE g.owner_user_id = :owner_user_id
              AND g.recipient_user_id <> :owner_user_id
              AND BTRIM(g.recipient_user_id) <> BTRIM(:owner_user_id)
              AND g.status = 'active'
            ORDER BY g.created_at DESC
            LIMIT 50
            """,
            {"owner_user_id": owner_user_id},
        )
        return [payload for row in rows if (payload := self._grant_payload(row))]

    def list_active_recipient_grants(self, *, recipient_user_id: str) -> list[dict[str, Any]]:
        """Who is currently sharing their location with me -- see list_active_owner_grants.

        The received-side twin: same narrow-read reasoning, just the other
        half of the grant relationship (scoped by recipient, joined to the
        owner's identity instead of the recipient's).
        """
        rows = self._execute_many(
            """
            SELECT
              g.*,
              o.display_name AS owner_display_name,
              o.photo_url AS owner_photo_url,
              o.custom_photo_url AS owner_custom_photo_url,
              o.phone_number AS owner_phone_number
            FROM one_location_share_grants g
            LEFT JOIN actor_identity_cache o ON o.user_id = g.owner_user_id
            WHERE g.recipient_user_id = :recipient_user_id
              AND g.owner_user_id <> :recipient_user_id
              AND BTRIM(g.owner_user_id) <> BTRIM(:recipient_user_id)
              AND g.status = 'active'
            ORDER BY g.created_at DESC
            LIMIT 50
            """,
            {"recipient_user_id": recipient_user_id},
        )
        return [payload for row in rows if (payload := self._grant_payload(row))]

    def list_recent_received_sms_alerts(self, *, recipient_user_id: str) -> list[dict[str, Any]]:
        # The durable share event is created at first encrypted publication.
        # Neither grant creation nor subsequent location heartbeats qualify.
        rows = self._execute_many(
            """
            SELECT g.id, g.owner_user_id, g.recipient_user_id, g.expires_at,
                   o.display_name AS owner_display_name
            FROM one_location_share_grants g
            JOIN system_push_outbox p
              ON p.source_kind = 'share' AND p.source_id = g.id
              AND p.source_revision = '' AND p.recipient_user_id = g.recipient_user_id
            LEFT JOIN actor_identity_cache o ON o.user_id = g.owner_user_id
            WHERE g.recipient_user_id = :recipient_user_id
              AND g.owner_user_id <> g.recipient_user_id
              AND g.status = 'active'
              AND (g.expires_at IS NULL OR g.expires_at > now())
              AND g.latest_envelope_id IS NOT NULL
              AND p.created_at >= now() - interval '2 minutes'
              AND p.expires_at > now()
              AND COALESCE(NULLIF(BTRIM(g.metadata->>'share_kind'), ''),
                CASE WHEN g.metadata->>'reason' = 'sos_panic' THEN 'sos' ELSE 'share' END) = 'sos'
              AND EXISTS (
                SELECT 1 FROM one_location_recipient_keys k
                WHERE k.user_id = g.recipient_user_id AND k.key_id = g.recipient_key_id
                  AND k.status = 'active'
              )
            ORDER BY p.created_at DESC, g.id
            LIMIT 20
            """,
            {"recipient_user_id": recipient_user_id},
        )
        alerts = []
        for row in rows:
            alert = {
                "type": "location_share_created",
                "grant_id": str(row["id"]),
                "owner_user_id": row["owner_user_id"],
                "user_id": row["recipient_user_id"],
                "share_kind": "sos",
                "owner_display_label": _identity_notification_label(
                    {"user_id": row["owner_user_id"], "display_name": row.get("owner_display_name")}
                ),
            }
            if expiry := _iso(row.get("expires_at")):
                alert["expires_at"] = expiry
            alerts.append(alert)
        return alerts

    def list_pending_owner_requests(self, *, owner_user_id: str) -> list[dict[str, Any]]:
        """The owner's own pending access requests -- see list_active_owner_grants."""
        self._expire_stale_requests(owner_user_id)
        rows = self._execute_many(
            """
            SELECT
              req.*,
              requester.display_name AS requester_display_name,
              requester.photo_url AS requester_photo_url,
              requester.custom_photo_url AS requester_custom_photo_url,
              requester.phone_number AS requester_phone_number,
              extended.expires_at AS extends_grant_expires_at
            FROM one_location_access_requests req
            LEFT JOIN actor_identity_cache requester ON requester.user_id = req.requester_user_id
            LEFT JOIN one_location_share_grants extended ON extended.id = req.extends_grant_id
            WHERE req.owner_user_id = :owner_user_id
              AND req.status = 'pending'
              AND (req.expires_at IS NULL OR req.expires_at > clock_timestamp())
            ORDER BY req.requested_at DESC
            LIMIT 50
            """,
            {"owner_user_id": owner_user_id},
        )
        return [payload for row in rows if (payload := self._request_payload(row))]

    def list_pending_requester_requests(self, *, requester_user_id: str) -> list[dict[str, Any]]:
        """The mirror of list_pending_owner_requests: this person's own
        outgoing asks still waiting on someone else's approve/decline.
        Joins the owner's identity instead of the requester's, since the
        requester already knows who they are."""
        self._expire_stale_requests(requester_user_id)
        rows = self._execute_many(
            """
            SELECT
              req.*,
              owner.display_name AS owner_display_name,
              owner.photo_url AS owner_photo_url,
              owner.custom_photo_url AS owner_custom_photo_url,
              owner.phone_number AS owner_phone_number,
              extended.expires_at AS extends_grant_expires_at
            FROM one_location_access_requests req
            LEFT JOIN actor_identity_cache owner ON owner.user_id = req.owner_user_id
            LEFT JOIN one_location_share_grants extended ON extended.id = req.extends_grant_id
            WHERE req.requester_user_id = :requester_user_id
              AND req.status = 'pending'
              AND (req.expires_at IS NULL OR req.expires_at > clock_timestamp())
            ORDER BY req.requested_at DESC
            LIMIT 50
            """,
            {"requester_user_id": requester_user_id},
        )
        return [payload for row in rows if (payload := self._request_payload(row))]

    def _revoke_grant_transition(self, *, owner_user_id: str, grant_id: str) -> dict[str, Any]:
        row = self._execute_one(
            """
            UPDATE one_location_share_grants
            SET status = 'revoked', revoked_at = NOW(), updated_at = NOW()
            WHERE id = CAST(:grant_id AS UUID)
              AND (owner_user_id = :owner_user_id OR recipient_user_id = :owner_user_id)
              AND status = 'active'
            RETURNING *
            """,
            {"owner_user_id": owner_user_id, "grant_id": grant_id},
        )
        if not row:
            existing_row = self._execute_one(
                """
                SELECT *
                FROM one_location_share_grants
                WHERE id = CAST(:grant_id AS UUID)
                  AND (owner_user_id = :owner_user_id OR recipient_user_id = :owner_user_id)
                LIMIT 1
                """,
                {"owner_user_id": owner_user_id, "grant_id": grant_id},
            )
            if existing_row:
                return {"changed": False, "row": existing_row}
            raise OneLocationAgentError(
                "LOCATION_GRANT_NOT_FOUND", "Location share was not found.", status_code=404
            )
        actor_is_owner = str(row.get("owner_user_id") or "") == owner_user_id
        recipient_user_id = str(row.get("recipient_user_id") or "") or None
        owner_identity = self._identity_row(str(row.get("owner_user_id") or owner_user_id))
        owner_label = _identity_notification_label(owner_identity)
        recipient_identity = self._identity_row(recipient_user_id or "")
        recipient_label = _identity_notification_label(recipient_identity)
        # Which lane ended. #5552 made `share_kind` the discriminator between
        # the emergency (SMS / Save My Soul) lane and every other share, and a
        # person can hold one of each at the same time -- so "a share ended"
        # without naming the lane is genuinely ambiguous to the recipient.
        #
        # `share_kind` is not a column on this table: it lives in
        # `metadata->>'share_kind'`, with the legacy `reason = 'sos_panic'`
        # marker for rows written before it was persisted -- the same two
        # sources `_SHARE_LANE_MATCH_SQL` honours. Reading a non-existent
        # column here made every SOS stop look like an ordinary revoke.
        revoked_metadata = _loads_json(row.get("metadata"))
        if not isinstance(revoked_metadata, dict):
            revoked_metadata = {}
        stored_share_kind = str(revoked_metadata.get("share_kind") or "").strip().lower()
        revoked_via_sms = _is_sos_lane(stored_share_kind) or (
            not stored_share_kind and _classify_share_kind(revoked_metadata.get("reason")) == "sos"
        )
        # Only the emergency lane is named; everything else keeps the
        # "standard" projection it always had (the split is sos vs the rest).
        revoked_share_kind = "sos" if revoked_via_sms else ""
        self._insert_event(
            owner_user_id=str(row.get("owner_user_id") or owner_user_id),
            actor_user_id=owner_user_id,
            recipient_user_id=recipient_user_id,
            grant_id=grant_id,
            event_type="location_share_revoked",
            metadata={
                "reason": "owner_revoke" if actor_is_owner else "recipient_revoke",
                "counterpart_label": recipient_label,
                "share_kind": revoked_share_kind or "standard",
            },
            required=True,
        )
        return {
            "changed": True,
            "row": row,
            "actor_is_owner": actor_is_owner,
            "recipient_user_id": recipient_user_id,
            "owner_label": owner_label,
            "recipient_label": recipient_label,
            "revoked_share_kind": revoked_share_kind,
            "revoked_via_sms": revoked_via_sms,
        }

    def clear_received_grants(self, *, recipient_user_id: str, grant_ids: list[str]) -> list[str]:
        """Store the recipient's Feed clear of ended shares (the SOS card).

        Presentation state on the recipient's own received grants, so it holds
        on every device. Only the caller's grants are touched, never a live
        share; ``updated_at`` stays as it was, so the owner cannot see a clear.
        The matching recipient Feed receipt is hidden atomically, so source
        retention and stale Undo tokens cannot bring the cleared card back.
        Repeating the call returns the same ids: the requested grants that are
        cleared now.
        """
        requested = sorted({str(UUID(str(grant_id))) for grant_id in grant_ids})
        if not requested:
            return []
        rows = self._execute_many(
            with_cleared_feed_receipts("""
            WITH cleared AS (
              UPDATE one_location_share_grants AS g
                 SET recipient_cleared_at = NOW()
               WHERE g.recipient_user_id = :recipient_user_id
                 AND g.id = ANY(CAST(:grant_ids AS UUID[]))
                 AND g.recipient_cleared_at IS NULL
                 AND NOT (
                   g.status = 'active'
                   AND COALESCE(g.expires_at > NOW(), g.duration_mode = 'until_stopped', FALSE)
                 )
              RETURNING g.id AS grant_id, g.recipient_user_id, g.recipient_cleared_at AS cleared_at
            ), feed_clear_candidates AS (
              SELECT grant_id, recipient_user_id, cleared_at FROM cleared
              UNION
              SELECT g.id AS grant_id, g.recipient_user_id, g.recipient_cleared_at AS cleared_at FROM one_location_share_grants AS g
               WHERE g.recipient_user_id = :recipient_user_id
                 AND g.id = ANY(CAST(:grant_ids AS UUID[]))
                 AND g.recipient_cleared_at IS NOT NULL
            ), hidden_receipts AS (__CLEARED_FEED_RECEIPTS__)
            SELECT grant_id::TEXT AS id FROM feed_clear_candidates
            """),
            {"recipient_user_id": recipient_user_id, "grant_ids": requested},
        )
        return sorted(str(row["id"]) for row in rows)

    def _insert_replaced_grant_revoked_events(
        self,
        *,
        replaced_grant_ids: list[str],
        owner_user_id: str,
        recipient_user_id: str,
        counterpart_label: str,
        new_grant_id: str,
        is_sos_lane: bool,
    ) -> None:
        metadata = _replaced_revoked_event_metadata(
            is_sos_lane=is_sos_lane,
            new_grant_id=new_grant_id,
            counterpart_label=counterpart_label,
        )
        for replaced_id in replaced_grant_ids:
            self._insert_event(
                owner_user_id=owner_user_id,
                actor_user_id=owner_user_id,
                recipient_user_id=recipient_user_id,
                grant_id=replaced_id,
                event_type="location_share_revoked",
                metadata=metadata,
                required=True,
            )

    def _send_replaced_grant_revoked_notifications(
        self,
        *,
        replaced_grant_ids: list[str],
        owner_user_id: str,
        recipient_user_id: str,
        new_grant_id: str,
        is_sos_lane: bool,
        _notification_outbox: list[_MetadataNotification] | None = None,
    ) -> None:
        """Silently retire superseded grants on the recipient's devices.

        The new grant's own share or approval push is the one visible alert;
        a second alert for the same tap reads as two things happening. The
        grant is already committed, so a failure here must not skip that push.
        """
        if not replaced_grant_ids:
            return
        try:
            share_kind = "sos" if is_sos_lane else "standard"
            noun = "SMS location share" if is_sos_lane else "location share"
            owner_label = _identity_notification_label(self._identity_row(owner_user_id))
            for replaced_id in replaced_grant_ids:
                notification = _MetadataNotification(
                    user_id=recipient_user_id,
                    notification_type="location_share_revoked",
                    title=f"{noun[0].upper()}{noun[1:]} updated",
                    body=f"{owner_label} updated their {noun} with you.",
                    notification_tag=f"one-location-revoked:{replaced_id}",
                    request_url=_one_location_url(grantId=replaced_id, section="shared"),
                    data={
                        "grant_id": replaced_id,
                        "owner_user_id": owner_user_id,
                        "owner_display_label": owner_label,
                        "recipient_user_id": recipient_user_id,
                        "share_kind": share_kind,
                        "reason": "replaced",
                        "replaced_by_grant_id": new_grant_id or None,
                        "sync_only": "true",
                    },
                    show_alert=False,
                )
                if _notification_outbox is None:
                    self._send_metadata_notification(**notification)
                else:
                    _notification_outbox.append(notification)
        except Exception as exc:
            logger.warning(
                "one.location.replaced_revoke_notify_failed grant=%s error=%s",
                redact_log_value(new_grant_id),
                redact_log_value(str(exc)),
            )

    def revoke_grant(self, *, owner_user_id: str, grant_id: str) -> dict[str, Any]:
        with self._event_bound_writer():
            transition = self._revoke_grant_transition(
                owner_user_id=owner_user_id,
                grant_id=grant_id,
            )
        row = transition["row"]
        if not transition["changed"]:
            return self._grant_payload(row) or {}
        actor_is_owner = bool(transition["actor_is_owner"])
        recipient_user_id = str(transition["recipient_user_id"] or "") or None
        owner_label = str(transition["owner_label"] or "")
        recipient_label = str(transition["recipient_label"] or "")
        revoked_share_kind = str(transition["revoked_share_kind"] or "")
        revoked_via_sms = bool(transition["revoked_via_sms"])
        notification_user_id = str(
            (recipient_user_id if actor_is_owner else str(row.get("owner_user_id") or "")) or ""
        )
        self._send_metadata_notification(
            user_id=notification_user_id,
            notification_type="location_share_revoked",
            # "SMS location sharing" is the recipient's name for this, not
            # "SOS" -- an SMS alert is how it reached them, and the phrase has
            # to match what they remember receiving.
            title=(
                "SMS location sharing stopped" if revoked_via_sms else "Location access revoked"
            ),
            body=(
                (
                    f"{owner_label} stopped sharing their location with you over SMS."
                    if revoked_via_sms
                    else f"{owner_label} removed your location access."
                )
                if actor_is_owner
                else (
                    f"{recipient_label} stopped receiving your SMS location sharing."
                    if revoked_via_sms
                    else f"{recipient_label} stopped receiving your location share."
                )
            ),
            notification_tag=f"one-location-revoked:{grant_id}",
            request_url=_one_location_url(
                grantId=grant_id, section="shared" if actor_is_owner else "people"
            ),
            data={
                "grant_id": grant_id,
                "owner_user_id": str(row.get("owner_user_id") or owner_user_id),
                "owner_display_label": owner_label,
                "recipient_user_id": recipient_user_id,
                "recipient_display_label": recipient_label,
                # Carried so the client's own fallback copy can name the same
                # lane instead of re-deriving it from a grant it may no longer
                # be holding -- the grant is revoked by the time this arrives.
                "share_kind": revoked_share_kind or "standard",
            },
        )
        return self._grant_payload(row) or {}

    def shorten_grant(
        self,
        *,
        caller_user_id: str,
        grant_id: str,
        duration_hours: float,
        client_operation_id: str | None = None,
    ) -> dict[str, Any]:
        """Bring a grant's expiry earlier. Either side may do this; neither may extend.

        Shortening only ever reduces exposure, so it needs no fresh consent
        from the other party -- the owner already agreed to be seen at least
        this long, and the recipient giving back time early is just an
        early, partial revoke. Extending is a different question: it grows
        how long the recipient can see the owner, and that is the owner's
        consent to give again, not something either side can hand
        themselves through this endpoint. A person who wants more time goes
        through request_access instead, and the owner approves it like any
        other request.
        """
        try:
            duration = normalize_duration_hours(duration_hours)
        except ValueError as exc:
            raise OneLocationAgentError(
                "LOCATION_DURATION_INVALID",
                str(exc),
                status_code=422,
            ) from exc
        operation_id = str(client_operation_id or "").strip()[:160] or None
        with self._event_bound_writer():
            row = self._execute_one(
                """
                SELECT *
                FROM one_location_share_grants
                WHERE id = CAST(:grant_id AS UUID)
                  AND (owner_user_id = :owner_user_id OR recipient_user_id = :owner_user_id)
                LIMIT 1
                FOR UPDATE
                """,
                {"grant_id": grant_id, "owner_user_id": caller_user_id},
            )
            if row and (_loads_json(row.get("metadata")) or {}).get("share_kind") == "pin":
                raise OneLocationAgentError(
                    "LOCATION_PIN_IMMUTABLE",
                    "A shared location pin's expiry cannot be changed.",
                    status_code=409,
                )
            if not row:
                raise OneLocationAgentError(
                    "LOCATION_GRANT_NOT_FOUND",
                    "Location share was not found.",
                    status_code=404,
                )
            if str(row.get("status") or "") != "active":
                return self._grant_payload(row) or {}
            if operation_id and self._execute_one(
                """
                SELECT id
                FROM one_location_events
                WHERE grant_id = CAST(:grant_id AS UUID)
                  AND actor_user_id = :actor_user_id
                  AND event_type = 'location_share_shortened'
                  AND metadata->>'client_operation_id' = :client_operation_id
                LIMIT 1
                """,
                {
                    "grant_id": grant_id,
                    "actor_user_id": caller_user_id,
                    "client_operation_id": operation_id,
                },
            ):
                return self._grant_payload(row) or {}

            candidate_expires_at = _utcnow() + timedelta(hours=duration)
            current_expires_at = row.get("expires_at")
            if current_expires_at is not None:
                if current_expires_at.tzinfo is None:
                    current_expires_at = current_expires_at.replace(tzinfo=timezone.utc)
                if candidate_expires_at >= current_expires_at:
                    raise OneLocationAgentError(
                        "LOCATION_GRANT_SHORTEN_ONLY",
                        "This can only make a share end sooner, not later.",
                        status_code=422,
                    )

            updated = self._execute_one(
                """
                UPDATE one_location_share_grants
                SET duration_mode = 'timed',
                    duration_hours = :duration_hours,
                    expires_at = :new_expires_at,
                    updated_at = NOW()
                WHERE id = CAST(:grant_id AS UUID)
                  AND (owner_user_id = :owner_user_id OR recipient_user_id = :owner_user_id)
                  AND status = 'active'
                RETURNING *
                """,
                {
                    "grant_id": grant_id,
                    "owner_user_id": caller_user_id,
                    "duration_hours": duration,
                    "new_expires_at": candidate_expires_at,
                },
            )
            if not updated:
                existing_row = self._execute_one(
                    """
                    SELECT * FROM one_location_share_grants
                    WHERE id = CAST(:grant_id AS UUID)
                    LIMIT 1
                    """,
                    {"grant_id": grant_id},
                )
                return self._grant_payload(existing_row) or {}

            actor_is_owner = str(row.get("owner_user_id") or "") == caller_user_id
            recipient_user_id = str(row.get("recipient_user_id") or "") or None
            owner_identity = self._identity_row(str(row.get("owner_user_id") or caller_user_id))
            owner_label = _identity_notification_label(owner_identity)
            recipient_identity = self._identity_row(recipient_user_id or "")
            recipient_label = _identity_notification_label(recipient_identity)
            self._insert_event(
                owner_user_id=str(row.get("owner_user_id") or caller_user_id),
                actor_user_id=caller_user_id,
                recipient_user_id=recipient_user_id,
                grant_id=grant_id,
                event_type="location_share_shortened",
                metadata={
                    "reason": "owner_shorten" if actor_is_owner else "recipient_shorten",
                    "counterpart_label": recipient_label,
                    "owner_label": owner_label,
                    "client_operation_id": operation_id,
                },
                required=True,
            )
        notification_user_id = str(
            (recipient_user_id if actor_is_owner else str(row.get("owner_user_id") or "")) or ""
        )
        self._send_metadata_notification(
            user_id=notification_user_id,
            notification_type="location_share_shortened",
            title="Location access shortened",
            body=(
                f"{owner_label} shortened your location access."
                if actor_is_owner
                else f"{recipient_label} gave back some of their remaining time early."
            ),
            notification_tag=f"one-location-shortened:{grant_id}",
            request_url=_one_location_url(
                grantId=grant_id, section="shared" if actor_is_owner else "people"
            ),
            data={
                "grant_id": grant_id,
                "owner_user_id": str(row.get("owner_user_id") or caller_user_id),
                "owner_display_label": owner_label,
                "recipient_user_id": recipient_user_id,
                "recipient_display_label": recipient_label,
            },
        )
        return self._grant_payload(updated) or {}

    def _active_grant_between(
        self, *, owner_user_id: str, recipient_user_id: str, is_sos_lane: bool | None
    ) -> dict[str, Any] | None:
        """The live share from owner to recipient IN ONE LANE, if there is one.

        A pair can now hold two live grants at once -- one normal share and one
        SOS -- so "the live share between these two people" is no longer a
        single well-defined row and this read must say which one it means.
        ``is_sos_lane`` is required for exactly that reason: left implicit, the
        ``ORDER BY created_at DESC`` below silently resolves to whichever grant
        was created most recently, which during an emergency is the SOS grant.

        Pass ``False`` for the normal-share lane, ``True`` for the emergency
        lane, or ``None`` to deliberately mean "either lane, newest wins" --
        which is the pre-#5506 behaviour and is almost never what a caller
        wants.
        """
        lane_predicate = "" if is_sos_lane is None else _share_lane_match_sql()
        return self._execute_one(
            """
            SELECT id, expires_at, duration_mode, duration_hours
            FROM one_location_share_grants
            WHERE owner_user_id = :owner_user_id
              AND recipient_user_id = :recipient_user_id
              AND status = 'active'
              AND (expires_at IS NULL OR expires_at > NOW())"""  # nosec B608 -
            # `lane_predicate` is either empty or a module-level constant of static
            # SQL text, and the lane itself is BOUND as `:is_sos_lane`; nothing
            # caller-supplied reaches this statement.
            + lane_predicate
            + _scheduled_lane_match_sql(future_scheduled=False)
            + """
            ORDER BY created_at DESC
            LIMIT 1
            """,
            {
                "owner_user_id": owner_user_id,
                "recipient_user_id": recipient_user_id,
                "is_sos_lane": bool(is_sos_lane),
            },
        )

    def set_grant_duration(
        self,
        *,
        owner_user_id: str,
        grant_id: str,
        duration_hours: float | None,
        duration_mode: str = TIMED_LOCATION_SHARE_DURATION_MODE,
        client_operation_id: str | None = None,
        _reviewed_expires_at: datetime | None = None,
        _notify: bool = True,
    ) -> dict[str, Any]:
        """Set a new end time on a share that is already running. Owner only.

        `shorten_grant` refuses to move an expiry later, and that refusal is
        right for the person being shared *with*: more of somebody else's
        location is not a thing you hand yourself. It was wrong for the person
        doing the sharing. Picking 30 minutes and then wanting 45 is the owner
        revising their own consent about their own location, and there is no
        second party whose approval is missing -- so the app offered Stop and
        nothing else, and "make it a bit longer" meant ending the share and
        starting a new one.

        The invariant is unchanged and now stated where it belongs: only the
        owner may lengthen, and only ever their own share. The row is mutated
        in place rather than revoked-and-recreated, because the grant id is
        what the recipient's subscription, the stored envelope, and the SOS
        teardown set are all keyed on -- replacing it to add fifteen minutes
        blanks the recipient's map and sends them a share-ended alert for a
        share that never ended.
        """
        operation_id = str(client_operation_id or "").strip()[:160] or None
        with self._event_bound_writer():
            row = self._execute_one(
                """
                SELECT *
                FROM one_location_share_grants
                WHERE id = CAST(:grant_id AS UUID)
                  AND owner_user_id = :owner_user_id
                LIMIT 1
                FOR UPDATE
                """,
                {"grant_id": grant_id, "owner_user_id": owner_user_id},
            )
            if not row:
                raise OneLocationAgentError(
                    "LOCATION_GRANT_NOT_FOUND",
                    "Location share was not found.",
                    status_code=404,
                )
            if str(row.get("status") or "") != "active":
                return self._grant_payload(row) or {}
            if operation_id and self._execute_one(
                """
                SELECT id
                FROM one_location_events
                WHERE grant_id = CAST(:grant_id AS UUID)
                  AND actor_user_id = :actor_user_id
                  AND event_type = 'location_share_duration_changed'
                  AND metadata->>'client_operation_id' = :client_operation_id
                LIMIT 1
                """,
                {
                    "grant_id": grant_id,
                    "actor_user_id": owner_user_id,
                    "client_operation_id": operation_id,
                },
            ):
                return self._grant_payload(row) or {}

            metadata = row.get("metadata")
            if isinstance(metadata, str):
                try:
                    metadata = json.loads(metadata)
                except (TypeError, ValueError):
                    metadata = {}
            share_kind = str((metadata or {}).get("share_kind") or "") or "trusted"
            if share_kind == "pin":
                raise OneLocationAgentError(
                    "LOCATION_PIN_IMMUTABLE",
                    "A shared location pin's expiry cannot be changed.",
                    status_code=409,
                )
            now = _utcnow()
            if _reviewed_expires_at is None:
                duration, expires_at, resolved_mode = _resolve_share_duration(
                    duration_hours=duration_hours,
                    duration_mode=duration_mode,
                    share_kind=share_kind,
                    now=now,
                )
            else:
                expires_at = _reviewed_expires_at
                resolved_mode = TIMED_LOCATION_SHARE_DURATION_MODE
                duration = round((expires_at - now).total_seconds() / 3600, 2)
                if expires_at <= now or duration > MAX_LOCATION_SHARE_HOURS:
                    raise OneLocationAgentError(
                        "LOCATION_CHAT_PLAN_CHANGED",
                        "This sharing time changed. Review it again.",
                        status_code=409,
                    )
                duration = max(0.25, duration)
            updated_metadata = dict(metadata or {})
            updated_metadata["duration_mode"] = resolved_mode
            if duration is None:
                # Until-stopped grants intentionally rely on the durable row
                # rather than carrying a finite capability that will expire
                # while the owner still expects the share to be live.
                updated_metadata.pop("capability_token", None)
            else:
                capability = self._mint_grant_capability_token(
                    owner_user_id=owner_user_id,
                    recipient_user_id=str(row.get("recipient_user_id") or ""),
                    duration_hours=duration,
                    **({"expires_at": expires_at} if _reviewed_expires_at is not None else {}),
                )
                updated_metadata["capability_token"] = capability["token"]
            previous_expires_at = row.get("expires_at")
            updated = self._execute_one(
                """
                UPDATE one_location_share_grants
                SET duration_mode = :duration_mode,
                    duration_hours = :duration_hours,
                    expires_at = :new_expires_at,
                    ceiling_expires_at = CASE
                      WHEN :new_expires_at IS NULL THEN NULL
                      WHEN ceiling_expires_at IS NULL THEN :new_expires_at
                      ELSE GREATEST(ceiling_expires_at, :new_expires_at)
                    END,
                    metadata = CAST(:metadata_json AS JSONB),
                    updated_at = NOW()
                WHERE id = CAST(:grant_id AS UUID)
                  AND owner_user_id = :owner_user_id
                  AND status = 'active'
                RETURNING *
                """,
                {
                    "grant_id": grant_id,
                    "owner_user_id": owner_user_id,
                    "duration_mode": resolved_mode,
                    "duration_hours": duration,
                    "new_expires_at": expires_at,
                    "metadata_json": _json_param(updated_metadata),
                },
            )
            if not updated:
                existing_row = self._execute_one(
                    """
                    SELECT * FROM one_location_share_grants
                    WHERE id = CAST(:grant_id AS UUID)
                    LIMIT 1
                    """,
                    {"grant_id": grant_id},
                )
                return self._grant_payload(existing_row) or {}

            direction = _share_duration_change_direction(
                previous_expires_at=previous_expires_at,
                new_expires_at=expires_at,
                new_mode=resolved_mode,
            )
            recipient_user_id = str(row.get("recipient_user_id") or "") or None
            owner_identity = self._identity_row(owner_user_id)
            owner_label = _identity_notification_label(owner_identity)
            recipient_identity = self._identity_row(recipient_user_id or "")
            recipient_label = _identity_notification_label(recipient_identity)
            self._insert_event(
                owner_user_id=owner_user_id,
                actor_user_id=owner_user_id,
                recipient_user_id=recipient_user_id,
                grant_id=grant_id,
                event_type="location_share_duration_changed",
                metadata={
                    "direction": direction,
                    "duration_hours": _duration_metadata_value(duration),
                    "duration_mode": resolved_mode,
                    "counterpart_label": recipient_label,
                    "owner_label": owner_label,
                    "client_operation_id": operation_id,
                },
                required=True,
            )
        if not _notify:
            return self._grant_payload(updated) or {}
        self._send_metadata_notification(
            user_id=recipient_user_id or "",
            notification_type="location_share_duration_changed",
            title="Sharing time changed",
            body=(
                f"{owner_label} is sharing until they stop."
                if direction == "until_stopped"
                else f"{owner_label} gave you more time."
                if direction == "extended"
                else f"{owner_label} shortened your location access."
            ),
            notification_tag=f"one-location-duration:{grant_id}",
            request_url=_one_location_url(grantId=grant_id, section="people"),
            data={
                "grant_id": grant_id,
                "owner_user_id": owner_user_id,
                "owner_display_label": owner_label,
                "recipient_user_id": recipient_user_id,
                "recipient_display_label": recipient_label,
            },
        )
        return self._grant_payload(updated) or {}

    @contextmanager
    def _request_decision_writer(
        self, *, owner: str, requester: str, direct_timed_request: bool
    ) -> Iterator[int | None]:
        with self._event_bound_writer():
            if not direct_timed_request:
                yield None
                return
            # Serialize arrival with enabling, changing or revoking the rule,
            # even when the owner has never had a preference row.
            with self._key_bound_writer_guard(
                owner_user_id=owner, recipient_user_id=requester, lock_owner_settings=True
            ):
                self._execute_one(
                    "SELECT pg_advisory_xact_lock(hashtextextended(:lock_key, 0))",
                    {"lock_key": f"one-location-auto-approve:{owner}"},
                )
                rule = self.get_auto_approve_preference(user_id=owner)
                yield int(rule["ruleVersion"]) if rule["enabled"] else None

    def _apply_standing_location_rule(
        self, request: dict[str, Any], *, version: int, notifications: list[_MetadataNotification]
    ) -> dict[str, Any]:
        connection = getattr(self, "_key_writer_connection", None)
        try:
            # A late expiry can reject an approval after the tentative grant
            # write. Roll back that decision while retaining the original ask.
            with connection.begin_nested() if connection is not None else nullcontext():
                outcome = self.approve_request(
                    owner_user_id=request["ownerUserId"],
                    request_id=request["id"],
                    approval_mode="automatic",
                    duration_hours=None,
                    auto_approve_rule_version=version,
                    # This writer already holds the exact request row. For a
                    # chat extension approve_request also reads its saved terms.
                    _notification_outbox=notifications,
                )
                return cast(dict[str, Any], outcome["request"])
        except OneLocationAgentError as error:
            if error.status_code >= 500 or error.code == "LOCATION_REQUEST_BLOCKED":
                raise
            return request

    def request_access(
        self,
        *,
        requester_user_id: str,
        owner_user_id: str,
        message: str | None = None,
        referred_by_user_id: str | None = None,
        notify_owner: bool = True,
        require_requester_key_material: bool = False,
        enforce_peer_eligibility: bool = False,
        requested_duration_hours: float | None = None,
        requested_duration_mode: str | None = None,
        extends_grant_id: str | None = None,
        client_operation_id: str | None = None,
        command_operation_id: str | None = None,
        command_directive_id: str | None = None,
        _notification_outbox: list[_MetadataNotification] | None = None,
        _accounts_verified: bool = False,
        _expires_after_hours: float | None = LOCATION_REQUEST_EXPIRY_HOURS,
        _reviewed_grant: dict[str, Any] | None = None,
        _reviewed_circle_id: str | None = None,
    ) -> dict[str, Any]:
        """Ask an owner for location access -- optionally for a named duration.

        A request now carries the amount of time the requester actually wants,
        and, when they are already being shared with, the grant that time would
        be added to. For a direct ask, evaluate the owner's saved rule in the
        same transaction. Only ``approve_request`` may mint the grant.

        When the requester is already inside a live share, the ask is an
        EXTENSION whether or not the caller says so -- detected from the grant,
        not from the client -- so an older client that only sends a duration
        still produces "asking for 3 hours more" rather than a second, confusing
        "asking to view your location" for a person who is already visible.
        """
        if requester_user_id == owner_user_id:
            raise OneLocationAgentError(
                "LOCATION_REQUEST_SELF", "Request a different person's location.", status_code=422
            )
        if not _accounts_verified:
            self._assert_location_accounts_active(requester_user_id, owner_user_id)
        elif set((requester_user_id, owner_user_id)) - exclude_retired_account_ids(
            [requester_user_id, owner_user_id],
            self._execute_many,
        ):
            raise OneLocationAgentError(
                "LOCATION_PEER_UNAVAILABLE",
                "This account is no longer available.",
                status_code=409,
            )
        if require_requester_key_material:
            self._recipient_key_row(
                recipient_user_id=requester_user_id,
                require_phone_verified=False,
            )
        message_value = (message or "").strip()[:500] or None
        duration_hours_value, duration_mode_value = _normalized_requested_duration(
            duration_hours=requested_duration_hours,
            duration_mode=requested_duration_mode,
        )
        expires_after_hours = None if _expires_after_hours is None else float(_expires_after_hours)

        requested_grant_id = str(extends_grant_id or "").strip()
        operation_id = str(client_operation_id or "").strip()[:160] or None
        operation_fingerprint = hashlib.sha256(
            json.dumps(
                [
                    owner_user_id,
                    requester_user_id,
                    referred_by_user_id,
                    message_value,
                    duration_hours_value,
                    duration_mode_value,
                    requested_grant_id,
                ],
                separators=(",", ":"),
            ).encode()
        ).hexdigest()
        if command_operation_id and command_operation_id != operation_id:
            raise OneLocationAgentError(
                "LOCATION_COMMAND_CHANGED", "Review this request command.", status_code=409
            )
        transitioned = False
        requester_label = ""
        owner_label_for_feed = ""
        ask_summary = ""
        from hushh_mcp.services.product_value_receipts import (
            capture_value_epoch_sync,
            record_location_effect_sync,
        )

        value_epoch = (
            capture_value_epoch_sync(requester_user_id) if not command_operation_id else None
        )
        approval_notifications: list[_MetadataNotification] = []
        direct_timed_request = enforce_peer_eligibility and not _is_until_stopped_share(
            duration_mode_value
        )
        with self._request_decision_writer(
            owner=owner_user_id,
            requester=requester_user_id,
            direct_timed_request=direct_timed_request,
        ) as rule_version:
            command = None
            command_prior = None
            from hushh_mcp.services.location_command_audience_receipts import (
                CommandAudienceReceipt,
                audience_terms,
                command_operation_for_client,
            )

            connection = getattr(self, "_key_writer_connection", None)
            if connection is not None:
                AccountDeletionLifecycleService.lock_user_writes_in_transaction(
                    connection,
                    user_ids=(owner_user_id, requester_user_id, referred_by_user_id or ""),
                )
                if not direct_timed_request:
                    # The direct writer already holds this pair exclusively.
                    # Other intake must also serialize with blocking that peer.
                    connection.execute(
                        text("SELECT pg_advisory_xact_lock_shared(hashtextextended(:pair, 0))"),
                        {"pair": f"one-location-grant:{owner_user_id}:{requester_user_id}"},
                    )
            if self._is_location_peer_blocked(
                owner_user_id=owner_user_id, requester_user_id=requester_user_id
            ):
                raise OneLocationAgentError(
                    "LOCATION_REQUEST_BLOCKED",
                    "This person is not accepting location requests from you right now.",
                    status_code=403,
                )
            if connection is not None:
                command_operation_id = command_operation_for_client(
                    connection,
                    owner=requester_user_id,
                    operation=operation_id,
                    explicit=command_operation_id,
                )
            if command_operation_id:
                if connection is None:
                    raise OneLocationAgentError(
                        "LOCATION_COMMAND_CHANGED",
                        "The command writer is unavailable.",
                        status_code=409,
                    )
                command = CommandAudienceReceipt(
                    connection,
                    owner=requester_user_id,
                    operation=command_operation_id,
                    directive_id=command_directive_id,
                    action="location.send_request",
                    terms=audience_terms(
                        recipient=owner_user_id,
                        duration=duration_hours_value,
                        mode=duration_mode_value,
                        message=message_value,
                    ),
                )
                command_prior = command.claim()
            # Serialize this logical request even when no pending row exists
            # yet. A row lock cannot protect an absent row, so without this
            # transaction-scoped lock two simultaneous taps can both insert a
            # request and each fan out a separate Feed item.
            self._execute_one(
                """
                SELECT pg_advisory_xact_lock(hashtextextended(:lock_key, 0)) AS locked
                """,
                {
                    "lock_key": (
                        f"one-location-access-request:{owner_user_id}:"
                        f"{requester_user_id}:{referred_by_user_id or '-'}"
                    )
                },
            )
            if operation_id:
                # A committed operation is a receipt, not a new authorization
                # attempt. Return an exact replay before consulting current
                # relationship state: the original response may have been lost
                # and the peers may have disconnected after the write already
                # succeeded. Changed inputs still fail closed by fingerprint.
                prior = self._execute_one(
                    """SELECT *, metadata->'command_operations'->>:operation AS command_fingerprint
                    FROM one_location_access_requests WHERE owner_user_id=:owner AND requester_user_id=:requester
                    AND metadata->'command_operations' ? :operation LIMIT 1""",
                    {
                        "owner": owner_user_id,
                        "requester": requester_user_id,
                        "operation": operation_id,
                    },
                )
                if prior:
                    if prior["command_fingerprint"] != operation_fingerprint:
                        raise OneLocationAgentError(
                            "LOCATION_OPERATION_CONFLICT",
                            "This request operation has different inputs.",
                            status_code=409,
                        )
                    if command and not command_prior:
                        command.save(str(prior["id"]))
                    return self._request_payload(prior) or {}
            elif rule_version is not None:
                # Older clients retry a lost response without an operation ID.
                # An immediate replay must not turn the just-granted time into an extension.
                prior = self._execute_one(
                    """SELECT * FROM one_location_access_requests
                       WHERE owner_user_id=:owner AND requester_user_id=:requester
                         AND status='approved' AND resolved_at > clock_timestamp() - INTERVAL '1 minute'
                         AND metadata->>'unkeyed_auto_request'=:fingerprint
                       ORDER BY resolved_at DESC LIMIT 1""",
                    {
                        "owner": owner_user_id,
                        "requester": requester_user_id,
                        "fingerprint": operation_fingerprint,
                    },
                )
                if prior:
                    return self._request_payload(prior) or {}
            # Resolve which live share (if any) this ask is about. A client-supplied
            # id is a hint that must be verified -- it is only honoured when the
            # grant really is this owner's live share with this requester, so a
            # crafted id cannot attach an ask to somebody else's grant. When it does
            # not check out we fall back to the real active grant rather than
            # failing: the person is asking for time either way.
            # Scoped to the NORMAL-SHARE lane on purpose. An access request is an
            # ask for ordinary visibility, and the only grant it can sensibly be an
            # extension of is the ordinary one. Unscoped, this read returns the
            # newest live grant -- so while the owner has an SOS share running with
            # this same person, a client correctly naming the share it wants
            # extended was silently redirected onto the SOS grant by the mismatch
            # fallback below, and `remaining_label` then quoted the SOS grant's
            # hours back at them. Nobody may extend an emergency share by asking.
            active_grant = _reviewed_grant
            if active_grant is None:
                active_grant = self._active_grant_between(
                    owner_user_id=owner_user_id,
                    recipient_user_id=requester_user_id,
                    is_sos_lane=False,
                )
            active_grant_id = str(active_grant.get("id") or "") if active_grant else ""
            extends_grant_value = active_grant_id or None
            if requested_grant_id and requested_grant_id != active_grant_id:
                logger.info(
                    "one.location.extend_request_grant_mismatch owner=%s",
                    redact_log_field("user_id", owner_user_id),
                )
            remaining_label = (
                _remaining_label(active_grant.get("expires_at")) if active_grant else ""
            )
            is_extension = bool(extends_grant_value)

            if enforce_peer_eligibility:
                # Direct authenticated Ask flows have the same relationship
                # boundary as a private share. Lock that relationship inside
                # this event-bound transaction so connection/Circle removal
                # either wins first (and this request fails) or waits and then
                # observes/cancels the committed workflow. Public-link and
                # referral requests deliberately leave this flag false: their
                # live invite/grant is the authority instead of a connection.
                if connection is not None:
                    try:
                        self._lock_circle_share_eligibility(
                            connection,
                            owner_user_id=owner_user_id,
                            recipient_user_id=requester_user_id,
                            requested_circle_id=_reviewed_circle_id,
                        )
                    except OneLocationAgentError as error:
                        if (
                            _reviewed_circle_id is not None
                            or error.code != "LOCATION_RECIPIENT_NOT_CONNECTED"
                            or not self._lock_active_normal_grant_authority(
                                connection,
                                grant_id=extends_grant_value,
                                owner_user_id=owner_user_id,
                                recipient_user_id=requester_user_id,
                            )
                        ):
                            raise
                elif not (
                    self._is_location_peer_eligible(
                        owner_user_id=owner_user_id,
                        other_user_id=requester_user_id,
                    )
                    or is_extension
                ):
                    # In-memory test doubles do not expose the production
                    # transaction connection; preserve the same fail-closed
                    # contract through the canonical eligibility predicate.
                    raise OneLocationAgentError(
                        "LOCATION_RECIPIENT_NOT_CONNECTED",
                        LOCATION_PEER_NOT_ELIGIBLE_MESSAGE,
                        status_code=403,
                    )
            if command_prior:
                raise OneLocationAgentError(
                    "LOCATION_OPERATION_CONFLICT",
                    "The earlier request needs review.",
                    status_code=409,
                )
            self._repair_legacy_direct_request_deadlines(
                owner_user_id, requester_user_id=requester_user_id
            )
            row = self._execute_one(
                """
                SELECT *,
                       (expires_at IS NOT NULL AND expires_at <= clock_timestamp()) AS request_expired
                FROM one_location_access_requests
                WHERE owner_user_id = :owner_user_id
                  AND requester_user_id = :requester_user_id
                  AND status = 'pending'
                  AND referred_by_user_id IS NOT DISTINCT FROM :referred_by_user_id
                  AND (
                    (:has_request_expiry AND expires_at IS NOT NULL)
                    OR (NOT :has_request_expiry AND expires_at IS NULL)
                  )
                ORDER BY requested_at DESC
                LIMIT 1
                FOR UPDATE
                """,
                {
                    "owner_user_id": owner_user_id,
                    "requester_user_id": requester_user_id,
                    "referred_by_user_id": referred_by_user_id,
                    "has_request_expiry": expires_after_hours is not None,
                },
            )
            if row and bool(row.get("request_expired")):
                # Retire the old question before inserting the new one. Reusing
                # it would make an exact "Ask again" a no-op with no event or
                # notification, which is the failure the expired affordance is
                # specifically promising to repair.
                expired = self._execute_one(
                    """
                    UPDATE one_location_access_requests
                    SET status = 'expired',
                        resolved_at = COALESCE(resolved_at, expires_at)
                    WHERE id = CAST(:request_id AS UUID)
                      AND status = 'pending'
                      AND expires_at IS NOT NULL
                      AND expires_at <= clock_timestamp()
                    RETURNING *
                    """,
                    {"request_id": str(row.get("id") or "")},
                )
                if expired:
                    row = None
            if not row:
                row = self._execute_one(
                    """
                    INSERT INTO one_location_access_requests (
                      owner_user_id, requester_user_id, referred_by_user_id, status,
                      message, requested_at, expires_at, metadata,
                      requested_duration_hours, requested_duration_mode, extends_grant_id,
                      request_revision
                    )
                    VALUES (
                      :owner_user_id, :requester_user_id, :referred_by_user_id, 'pending',
                      :message, clock_timestamp(),
                      CASE
                        WHEN :expires_after_hours IS NULL THEN NULL
                        ELSE clock_timestamp() + (:expires_after_hours * INTERVAL '1 hour')
                      END,
                      jsonb_build_object('notify_owner', CAST(:notify_owner AS BOOLEAN)),
                      :requested_duration_hours, :requested_duration_mode,
                      CAST(:extends_grant_id AS UUID), 1
                    )
                    RETURNING *
                    """,
                    {
                        "owner_user_id": owner_user_id,
                        "requester_user_id": requester_user_id,
                        "referred_by_user_id": referred_by_user_id,
                        "message": message_value,
                        "requested_duration_hours": duration_hours_value,
                        "requested_duration_mode": duration_mode_value,
                        "extends_grant_id": extends_grant_value,
                        "expires_after_hours": expires_after_hours,
                        "notify_owner": notify_owner,
                    },
                )
                transitioned = row is not None
            else:
                # A pending ask already exists. Asking again for a DIFFERENT
                # amount is a new visible transition; an exact retry or a
                # message-only edit is not. This keeps the single pending row,
                # Feed item, and system notification aligned.
                existing_hours = (
                    float(row["requested_duration_hours"])
                    if row.get("requested_duration_hours") is not None
                    else None
                )
                existing_mode = str(row.get("requested_duration_mode") or "") or None
                existing_grant = str(row.get("extends_grant_id") or "") or None
                existing_message = str(row.get("message") or "") or None
                ask_changed = (
                    existing_hours != duration_hours_value
                    or existing_mode != duration_mode_value
                    or existing_grant != extends_grant_value
                )
                # A command reviews exact terms, including removal of a prior
                # note. Ordinary callers retain their historical omitted-note
                # behavior; they have not reviewed a replacement note.
                message_changed = (
                    bool(command) or bool(message_value)
                ) and existing_message != message_value
                if ask_changed or message_changed:
                    refreshed = self._execute_one(
                        """
                        UPDATE one_location_access_requests
                        SET message = CASE WHEN :exact_message THEN :message ELSE COALESCE(:message, message) END,
                            requested_duration_hours = :requested_duration_hours,
                            requested_duration_mode = :requested_duration_mode,
                            extends_grant_id = CAST(:extends_grant_id AS UUID),
                            request_revision = request_revision + CASE WHEN :ask_changed THEN 1 ELSE 0 END,
                            metadata = CASE WHEN :ask_changed THEN
                              COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('notify_owner', CAST(:notify_owner AS BOOLEAN))
                              ELSE metadata END,
                            requested_at = CASE
                              WHEN :ask_changed THEN clock_timestamp()
                              ELSE requested_at
                            END,
                            expires_at = CASE
                              WHEN :ask_changed AND :expires_after_hours IS NOT NULL
                                THEN clock_timestamp() + (:expires_after_hours * INTERVAL '1 hour')
                              ELSE expires_at
                            END
                        WHERE id = CAST(:request_id AS UUID)
                          AND status = 'pending'
                        RETURNING *
                        """,
                        {
                            "request_id": str(row.get("id") or ""),
                            "message": message_value,
                            "exact_message": bool(command),
                            "requested_duration_hours": duration_hours_value,
                            "requested_duration_mode": duration_mode_value,
                            "extends_grant_id": extends_grant_value,
                            "ask_changed": ask_changed,
                            "expires_after_hours": expires_after_hours,
                            "notify_owner": notify_owner,
                        },
                    )
                    if refreshed:
                        row = refreshed
                        transitioned = ask_changed
            if operation_id and row:
                # The existing event-bound writer commits the effect, its receipt,
                # and notifications atomically. A retry after approval still finds
                # this receipt and cannot create a second request.
                row = self._execute_one(
                    """UPDATE one_location_access_requests SET metadata=
                    COALESCE(metadata,'{}'::jsonb) || jsonb_build_object('command_operations',
                      COALESCE(metadata->'command_operations','{}'::jsonb) || jsonb_build_object(CAST(:operation AS TEXT),CAST(:fingerprint AS TEXT)))
                    WHERE id=CAST(:id AS UUID) RETURNING *""",
                    {
                        "id": str(row["id"]),
                        "operation": operation_id,
                        "fingerprint": operation_fingerprint,
                    },
                )
            request = self._request_payload(row)
            if not request:
                raise OneLocationAgentError(
                    "LOCATION_REQUEST_CREATE_FAILED",
                    "Could not create the access request.",
                    status_code=500,
                )
            # The joined column is absent on INSERT/UPDATE RETURNING, so fill
            # the live share's expiry from the grant we already read.
            if is_extension and active_grant is not None:
                request["extendsGrantExpiresAt"] = _iso(active_grant.get("expires_at"))
            if _reviewed_grant is not None:
                # Bind the reviewed chat terms before either automatic or manual approval.
                self._execute_one(
                    """UPDATE one_location_access_requests SET metadata =
                         COALESCE(metadata, '{}'::jsonb)
                         || jsonb_build_object('chat_plan_binding', CAST(:binding AS JSONB))
                       WHERE id=CAST(:id AS UUID)""",
                    {
                        "id": request["id"],
                        "binding": _json_param(
                            {
                                "requestRevision": request["requestRevision"],
                                "grantExpiresAt": _iso(_reviewed_grant.get("expires_at")),
                                "circleId": _reviewed_circle_id,
                            }
                        ),
                    },
                )
            if transitioned:
                requester_identity = self._identity_row(requester_user_id)
                requester_label = _identity_notification_label(
                    requester_identity, fallback="Someone"
                )
                owner_label_for_feed = _identity_notification_label(
                    self._identity_row(owner_user_id)
                )
                ask_summary = _access_ask_summary(
                    requested_duration_hours=request["requestedDurationHours"],
                    requested_duration_mode=request["requestedDurationMode"],
                    is_extension=is_extension,
                    remaining_label=remaining_label,
                )
                self._insert_event(
                    owner_user_id=owner_user_id,
                    actor_user_id=requester_user_id,
                    recipient_user_id=requester_user_id,
                    request_id=request["id"],
                    event_type="location_access_request",
                    metadata={
                        "referred": bool(referred_by_user_id),
                        "counterpart_label": requester_label,
                        "owner_label": owner_label_for_feed,
                        "requested_duration_hours": request["requestedDurationHours"],
                        "requested_duration_mode": request["requestedDurationMode"],
                        "is_extension": is_extension,
                        "extends_grant_id": extends_grant_value,
                        "request_revision": request["requestRevision"],
                    },
                    required=True,
                )

            if command:
                command.save(str(request["id"]))
            if transitioned and rule_version is not None:
                request = self._apply_standing_location_rule(
                    request, version=rule_version, notifications=approval_notifications
                )
                if not operation_id and request["status"] == "approved":
                    self._execute_one(
                        """UPDATE one_location_access_requests
                           SET metadata=metadata || jsonb_build_object('unkeyed_auto_request', CAST(:fp AS TEXT))
                           WHERE id=CAST(:id AS UUID)""",
                        {"id": request["id"], "fp": operation_fingerprint},
                    )

        if transitioned and not command_operation_id and not command and request.get("id"):
            self._after_location_commit(
                lambda: record_location_effect_sync(
                    user_id=requester_user_id,
                    kind="location_request",
                    source_id=f"{request['id']}:{request.get('requestRevision', 1)}",
                    generation=value_epoch,
                )
            )
        for approval_notification in approval_notifications:
            self._send_metadata_notification(**approval_notification)
        if transitioned and notify_owner and request["status"] == "pending":
            notification: _MetadataNotification = {
                "user_id": owner_user_id,
                "notification_type": "location_access_request",
                "title": (
                    "More location time requested" if is_extension else "Location access request"
                ),
                "body": f"{requester_label} {ask_summary}",
                "notification_tag": f"one-location-request:{request['id']}",
                "request_url": _one_location_url(requestId=request["id"], section="approvals"),
                "data": {
                    "request_id": request["id"],
                    "requester_user_id": requester_user_id,
                    "requester_display_label": requester_label,
                    "referred_by_user_id": referred_by_user_id,
                    "requested_duration_hours": request["requestedDurationHours"],
                    "requested_duration_mode": request["requestedDurationMode"],
                    "is_extension": "true" if is_extension else None,
                    "extends_grant_id": extends_grant_value,
                    "extends_grant_expires_at": request.get("extendsGrantExpiresAt"),
                    "notification_revision": str(request["requestRevision"]),
                },
            }
            if _notification_outbox is not None:
                _notification_outbox.append(notification)
            else:
                self._send_metadata_notification(**notification)
        return request

    def approve_request(
        self,
        *,
        owner_user_id: str,
        request_id: str,
        approval_mode: str,
        duration_hours: float | None,
        duration_mode: str | None = None,
        auto_approve_rule_version: int | None = None,
        expected_request_revision: int | None = None,
        precision: str | None = None,
        _reviewed_extension: tuple[str, datetime, datetime] | None = None,
        _reviewed_circle_id: str | None = None,
        _notification_outbox: list[_MetadataNotification] | None = None,
    ) -> dict[str, Any]:
        """Grant the requested access and resolve the ask in one transaction.

        ``duration_hours``/``duration_mode`` left as ``None`` means "give them
        what they asked for" -- the owner approved a request that named a
        number, and re-deriving a different number from a control they never
        touched is how an approval used to silently hand out an hour to someone
        who had asked for four. An explicitly supplied duration still wins: the
        owner is always free to grant less (or more) than was asked, and the
        approve control sends one whenever they adjust it.

        ``approval_mode`` is required: omission cannot silently turn a cached
        automatic call into manual consent. Manual approval is the owner's
        direct action and forbids a rule version. Automatic approval must cite
        the current server-owned standing-rule version. The pending row,
        standing rule, relationship, grant, and audit event remain locked until
        they commit together, so a concurrent denial, withdrawal, or rule
        revocation cannot be overwritten by a split write.
        """
        normalized_approval_mode = str(approval_mode or "").strip().lower()
        if normalized_approval_mode not in {"manual", "automatic"}:
            raise OneLocationAgentError(
                "LOCATION_APPROVAL_MODE_INVALID",
                "Refresh and review this request.",
                status_code=422,
            )
        automatic = normalized_approval_mode == "automatic"
        if automatic and auto_approve_rule_version is None:
            raise OneLocationAgentError(
                "LOCATION_AUTO_APPROVE_RULE_INVALID",
                "Auto-approve is unavailable. Review this request.",
                status_code=422,
            )
        # An approval starts a share, so the owner-level "off" posture applies.
        _assert_sharing_not_off(self._execute_one, owner_user_id=owner_user_id, share_kind="share")
        if not automatic and auto_approve_rule_version is not None:
            raise OneLocationAgentError(
                "LOCATION_APPROVAL_MODE_INVALID",
                "Refresh and review this request.",
                status_code=422,
            )
        if automatic:
            # The `automatic and ... is None` raise above already guarantees
            # this; mypy can't chain that proof across two separate
            # if-statements without narrowing the value directly.
            if auto_approve_rule_version is None:
                raise AssertionError("automatic approval reached with no rule version")
            if int(auto_approve_rule_version) < 1:
                raise OneLocationAgentError(
                    "LOCATION_AUTO_APPROVE_RULE_INVALID",
                    "Auto-approve is unavailable. Review this request.",
                    status_code=422,
                )
        if automatic and (duration_hours is not None or duration_mode is not None):
            raise OneLocationAgentError(
                "LOCATION_AUTO_APPROVE_DURATION_OVERRIDE_INVALID",
                "Automatic approval must use the requested duration.",
                status_code=422,
            )
        request_identity = self._execute_one(
            """
            SELECT requester_user_id, status, expires_at, extends_grant_id, request_revision, metadata,
                   (expires_at IS NOT NULL AND expires_at <= clock_timestamp()) AS request_expired
            FROM one_location_access_requests
            WHERE id = CAST(:request_id AS UUID)
              AND owner_user_id = :owner_user_id
            LIMIT 1
            """,
            {"owner_user_id": owner_user_id, "request_id": request_id},
        )
        if not request_identity:
            raise OneLocationAgentError(
                "LOCATION_REQUEST_NOT_FOUND",
                "Pending location access request was not found.",
                status_code=404,
            )
        if str(request_identity.get("status") or "") == "expired" or bool(
            request_identity.get("request_expired")
        ):
            raise OneLocationAgentError(
                "LOCATION_REQUEST_EXPIRED",
                "This location request expired. Ask them to send a new one.",
                status_code=410,
            )
        if str(request_identity.get("status") or "") != "pending":
            raise OneLocationAgentError(
                "LOCATION_REQUEST_NOT_FOUND",
                "Pending location access request was not found.",
                status_code=404,
            )
        expected_requester_user_id = str(request_identity.get("requester_user_id") or "")
        self._assert_location_accounts_active(owner_user_id, expected_requester_user_id)

        request_binding = (_loads_json(request_identity.get("metadata")) or {}).get(
            "chat_plan_binding"
        ) or {}
        initial_revision = int(request_identity.get("request_revision") or 1)
        if request_binding.get("requestRevision") != initial_revision:
            request_binding = {}
        bound_circle_id = _reviewed_circle_id or request_binding.get("circleId")
        if request_binding and expected_request_revision is None:
            expected_request_revision = initial_revision
        replaced_grant_ids: list[str] = []
        with self._key_bound_writer_guard(
            owner_user_id=owner_user_id,
            recipient_user_id=expected_requester_user_id,
            lock_owner_settings=automatic,
        ):
            connection = getattr(self, "_key_writer_connection", None)
            if automatic:
                settings = (
                    self._execute_one(
                        "SELECT *, clock_timestamp() AS checked_at FROM one_location_account_settings WHERE user_id=:user_id",
                        {"user_id": owner_user_id},
                    )
                    or {}
                )
                if settings.get("sharing_state") == "off":
                    raise OneLocationAgentError(
                        "LOCATION_SHARING_OFF", "Location sharing is turned off.", status_code=409
                    )
                if settings.get("paused_until") and settings["paused_until"] > (
                    settings.get("checked_at") or _utcnow()
                ):
                    raise OneLocationAgentError(
                        "LOCATION_UPDATES_PAUSED", "Location updates are paused.", status_code=409
                    )
                if self._is_location_peer_blocked(
                    owner_user_id=owner_user_id, requester_user_id=expected_requester_user_id
                ):
                    raise OneLocationAgentError(
                        "LOCATION_REQUEST_BLOCKED",
                        "Location requests from this person are blocked.",
                        status_code=403,
                    )
            if bound_circle_id and connection is not None:
                self._lock_circle_share_eligibility(
                    connection,
                    owner_user_id=owner_user_id,
                    recipient_user_id=expected_requester_user_id,
                    requested_circle_id=bound_circle_id,
                )
            # The primary Location screen sees chat requests in its existing
            # inbox. When it approves a chat extension, hold the same grant
            # row and exact expiry before locking the pending request.
            chat_extension_id = str(request_identity.get("extends_grant_id") or "")
            bound_expiry = request_binding.get("grantExpiresAt")
            if not automatic and _reviewed_extension is None and chat_extension_id and bound_expiry:
                expected_expiry = _parse_datetime(bound_expiry, field_name="extendsGrantExpiresAt")
                active = self._execute_one(
                    """SELECT id FROM one_location_share_grants
                    WHERE id = CAST(:grant_id AS UUID)
                      AND owner_user_id = :owner AND recipient_user_id = :recipient
                      AND status = 'active' AND expires_at = :expires_at
                      AND expires_at > clock_timestamp()
                      AND COALESCE(metadata->>'share_kind',
                        CASE WHEN metadata->>'reason'='sos_panic' THEN 'sos' ELSE 'share' END
                      ) NOT IN ('sos', 'pin')
                    FOR UPDATE""",
                    {
                        "grant_id": chat_extension_id,
                        "owner": owner_user_id,
                        "recipient": expected_requester_user_id,
                        "expires_at": expected_expiry,
                    },
                )
                if not active:
                    raise OneLocationAgentError(
                        "LOCATION_CHAT_PLAN_CHANGED",
                        "This share changed. Ask for the new terms before approving.",
                        status_code=409,
                    )
                # The actual increment is resolved from the locked request.
                workspace_extension = (chat_extension_id, expected_expiry)
            else:
                workspace_extension = None
            self._repair_legacy_direct_request_deadlines(
                owner_user_id, requester_user_id=expected_requester_user_id
            )
            request_row = self._execute_one(
                """
                SELECT *,
                       (expires_at IS NOT NULL AND expires_at <= clock_timestamp()) AS request_expired
                FROM one_location_access_requests
                WHERE id = CAST(:request_id AS UUID)
                  AND owner_user_id = :owner_user_id
                LIMIT 1
                FOR UPDATE
                """,
                {"owner_user_id": owner_user_id, "request_id": request_id},
            )
            if not request_row:
                raise OneLocationAgentError(
                    "LOCATION_REQUEST_NOT_FOUND",
                    "Pending location access request was not found.",
                    status_code=404,
                )
            if str(request_row.get("status") or "") == "expired" or bool(
                request_row.get("request_expired")
            ):
                raise OneLocationAgentError(
                    "LOCATION_REQUEST_EXPIRED",
                    "This location request expired. Ask them to send a new one.",
                    status_code=410,
                )
            if str(request_row.get("status") or "") != "pending":
                raise OneLocationAgentError(
                    "LOCATION_REQUEST_NOT_FOUND",
                    "Pending location access request was not found.",
                    status_code=404,
                )
            requester_user_id = str(request_row.get("requester_user_id") or "")
            if requester_user_id != expected_requester_user_id or (
                expected_request_revision is not None
                and int(request_row.get("request_revision") or 1) != expected_request_revision
            ):
                raise OneLocationAgentError(
                    "LOCATION_REQUEST_CHANGED",
                    "This request changed. Review it again.",
                    status_code=409,
                )
            if _reviewed_extension is not None and (
                automatic
                or str(request_row.get("extends_grant_id") or "") != _reviewed_extension[0]
            ):
                raise OneLocationAgentError(
                    "LOCATION_REQUEST_CHANGED",
                    "This request changed. Review it again.",
                    status_code=409,
                )
            if (
                expected_request_revision is not None
                and request_row.get("extends_grant_id")
                and _reviewed_extension is None
                and workspace_extension is None
                and not (automatic and bound_expiry)
            ):
                # Command receipts do not yet pin the mutable grant used by
                # extension arithmetic. Keep those approvals on the authored
                # review screen; never widen a confirmed timed command here.
                raise OneLocationAgentError(
                    "LOCATION_EXTENSION_REVIEW_REQUIRED",
                    "Review this extension against the current share before approving it.",
                    status_code=409,
                )

            automatic_preference: dict[str, Any] | None = None
            automatic_scope = ""
            automatic_circle_id: str | None = None
            automatic_enabled_at: datetime | None = None
            if automatic:
                # See the `automatic and ... is None` raise earlier in this
                # function -- same invariant, re-checked because it doesn't
                # carry across this closure's own `if automatic:` scope.
                if auto_approve_rule_version is None:
                    raise AssertionError("automatic approval reached with no rule version")
                if request_row.get("referred_by_user_id") or request_row.get("expires_at") is None:
                    # Public phone matches and referrals have their own parent
                    # workflow. They do not prove that the connection asked.
                    raise OneLocationAgentError(
                        "LOCATION_AUTO_APPROVE_REQUEST_OUT_OF_SCOPE",
                        "This request needs approval.",
                        status_code=403,
                    )
                automatic_preference = self._lock_current_auto_approve_preference(
                    user_id=owner_user_id,
                    expected_rule_version=int(auto_approve_rule_version),
                )
                automatic_scope = str(automatic_preference.get("scope_kind") or "")
                automatic_circle_id = str(automatic_preference.get("circle_id") or "") or None
                automatic_enabled_at = _parse_datetime(
                    automatic_preference.get("enabled_at"),
                    field_name="autoApproveEnabledAt",
                )
                requested_at = _parse_datetime(
                    request_row.get("requested_at"),
                    field_name="requestedAt",
                )
                if requested_at <= automatic_enabled_at or (
                    automatic_preference.get("expires_at")
                    and requested_at >= automatic_preference["expires_at"]
                ):
                    raise OneLocationAgentError(
                        "LOCATION_AUTO_APPROVE_REQUEST_OUT_OF_SCOPE",
                        "This request needs approval.",
                        status_code=403,
                    )
                if automatic_scope == "all_contacts":
                    # Sharing a Circle is enough for the owner to choose someone by hand. It
                    # does not make that person a contact. This holds the connection until the
                    # grant is written.
                    only_circle_id = self._lock_circle_share_eligibility(
                        connection,
                        owner_user_id=owner_user_id,
                        recipient_user_id=requester_user_id,
                        requested_circle_id=None,
                    )
                    if only_circle_id is not None:
                        raise OneLocationAgentError(
                            "LOCATION_AUTO_APPROVE_REQUEST_OUT_OF_SCOPE",
                            "This request needs approval.",
                            status_code=403,
                        )
                if automatic_scope == "circles":
                    automatic_circle_ids = [
                        str(value)
                        for value in (automatic_preference.get("circle_ids") or [])
                        if value
                    ]
                    automatic_circle_id = self._first_owned_circle_membership(
                        other_user_id=requester_user_id,
                        circle_ids=automatic_circle_ids,
                    )
                    if automatic_circle_id is None:
                        raise OneLocationAgentError(
                            "LOCATION_AUTO_APPROVE_REQUEST_OUT_OF_SCOPE",
                            "This request needs approval.",
                            status_code=403,
                        )
            requested_hours, requested_mode = _normalized_requested_duration(
                duration_hours=request_row.get("requested_duration_hours"),
                duration_mode=request_row.get("requested_duration_mode"),
            )
            was_extension = bool(str(request_row.get("extends_grant_id") or "").strip())
            if (
                automatic_preference
                and not was_extension
                and self._active_grant_between(
                    owner_user_id=owner_user_id,
                    recipient_user_id=requester_user_id,
                    is_sos_lane=False,
                )
            ):
                # An older pending request may predate a separate share the
                # owner granted later. It cannot replace that share's terms.
                raise OneLocationAgentError(
                    "LOCATION_AUTO_APPROVE_EXISTING_SHARE",
                    "Review the existing share before changing it.",
                    status_code=409,
                )
            # Annotated rather than inferred. mypy takes the type from whichever
            # of the three branches below it sees first, and they disagree
            # (`float` vs `None`) -- the same inference trap `create_grant`
            # documents around its two `grant` names.
            resolved_hours: float | None
            resolved_mode: str
            if automatic_preference is not None:
                # Standing permission answers the locked request exactly. A
                # browser-supplied override is not a fresh owner decision and
                # must not silently lengthen or reshape what was asked for.
                resolved_mode = requested_mode or TIMED_LOCATION_SHARE_DURATION_MODE
                resolved_hours = (
                    None
                    if _is_until_stopped_share(resolved_mode)
                    else (
                        requested_hours
                        if requested_hours is not None
                        else DEFAULT_APPROVAL_DURATION_HOURS
                    )
                )
            elif duration_hours is None and duration_mode is None:
                resolved_mode = requested_mode or TIMED_LOCATION_SHARE_DURATION_MODE
                resolved_hours = (
                    None
                    if _is_until_stopped_share(resolved_mode)
                    else (
                        requested_hours
                        if requested_hours is not None
                        else DEFAULT_APPROVAL_DURATION_HOURS
                    )
                )
            else:
                resolved_mode = duration_mode or TIMED_LOCATION_SHARE_DURATION_MODE
                resolved_hours = None if _is_until_stopped_share(resolved_mode) else duration_hours
            # AN EXTENSION ADDS TO WHAT IS STILL RUNNING.
            #
            # Every surface that words this ask already promises exactly that.
            # The recipient taps "30 min more". `_access_ask_summary` tells the
            # owner "is asking for 30 min more of your live location. They have
            # 1 hour 50 minutes left." The owner's button says "Approve 30 min
            # more". `deny_request` says the extra time was declined and "any
            # access you already have is unchanged" -- a sentence that only
            # parses if approving would have ADDED.
            #
            # Resolving the number as an absolute total is what turned 1h50m
            # into 30m (#6256): `create_grant` revokes the live grant in this
            # lane and inserts a new one, so an "extension" that named a smaller
            # number than was left destroyed the difference -- on the one tap
            # whose label says the opposite, and with a push telling the
            # recipient they had been given MORE.
            #
            # Read from the pair's live grant rather than the ask's pinned
            # `extends_grant_id`: the invariant is "an approval never destroys
            # time", so the read has to cover exactly the rows the revoke will
            # hit. Lane-scoped to the ordinary lane for the same reason
            # `request_access` is -- nobody extends an emergency share by
            # asking, and an SOS grant's hours must never enter this sum.
            if automatic_preference and was_extension and resolved_hours is not None:
                source_circle = self._lock_circle_share_eligibility(
                    connection,
                    owner_user_id=owner_user_id,
                    recipient_user_id=requester_user_id,
                    requested_circle_id=automatic_circle_id or bound_circle_id,
                    require_owned_person_circle=automatic_scope in {"circle", "circles"},
                )
                current = self._execute_one(
                    """SELECT * FROM one_location_share_grants
                       WHERE id = CAST(:grant_id AS UUID) AND owner_user_id = :owner_user_id
                         AND recipient_user_id = :recipient_user_id AND status='active'
                         AND expires_at > clock_timestamp() FOR UPDATE""",
                    {
                        "grant_id": str(request_row["extends_grant_id"]),
                        "owner_user_id": owner_user_id,
                        "recipient_user_id": requester_user_id,
                    },
                )
                if not current or str(current.get("source_circle_id") or "") != str(
                    source_circle or ""
                ):
                    raise OneLocationAgentError(
                        "LOCATION_EXTENSION_REVIEW_REQUIRED",
                        "Review this share before extending it.",
                        status_code=409,
                    )
                previous = _parse_datetime(current["expires_at"], field_name="expiresAt")
                if bound_expiry and previous != _parse_datetime(
                    bound_expiry, field_name="extendsGrantExpiresAt"
                ):
                    raise OneLocationAgentError(
                        "LOCATION_CHAT_PLAN_CHANGED",
                        "This share changed. Review it again.",
                        status_code=409,
                    )
                target = min(
                    previous + timedelta(hours=resolved_hours),
                    _utcnow() + timedelta(hours=MAX_LOCATION_SHARE_HOURS),
                )
                if automatic_preference.get("expires_at"):
                    target = min(target, automatic_preference["expires_at"])
                if target <= previous:
                    raise OneLocationAgentError(
                        "LOCATION_AUTO_APPROVE_EXISTING_SHARE",
                        "This share already lasts through the approval window.",
                        status_code=409,
                    )
                # Keep the same grant, key, precision and encrypted location.
                _reviewed_extension = (str(current["id"]), previous, target)
            if workspace_extension is not None:
                if resolved_hours is None:
                    raise OneLocationAgentError(
                        "LOCATION_EXTENSION_REVIEW_REQUIRED",
                        "Review this timed extension yourself.",
                        status_code=409,
                    )
                target = workspace_extension[1] + timedelta(hours=resolved_hours)
                if target > _utcnow() + timedelta(hours=MAX_LOCATION_SHARE_HOURS):
                    raise OneLocationAgentError(
                        "LOCATION_DURATION_INVALID",
                        "Choose a new end time within 24 hours.",
                        status_code=422,
                    )
                _reviewed_extension = (*workspace_extension, target)
            remaining_hours = 0.0
            if _reviewed_extension is not None:
                live_share = self._active_grant_between(
                    owner_user_id=owner_user_id,
                    recipient_user_id=requester_user_id,
                    is_sos_lane=False,
                )
                now = _utcnow()
                if (
                    not live_share
                    or str(live_share["id"]) != _reviewed_extension[0]
                    or not live_share.get("expires_at")
                    or _parse_datetime(live_share["expires_at"], field_name="expiresAt")
                    != _reviewed_extension[1]
                    or _reviewed_extension[1] <= now
                    or _reviewed_extension[2] <= _reviewed_extension[1]
                ):
                    raise OneLocationAgentError(
                        "LOCATION_CHAT_PLAN_CHANGED",
                        "This share changed. Review it again.",
                        status_code=409,
                    )
                remaining_hours = (
                    _parse_datetime(live_share["expires_at"], field_name="expiresAt") - now
                ).total_seconds() / 3600
            elif was_extension and not _is_until_stopped_share(resolved_mode):
                # Deliberately the UNLOCKED read, and deliberately the same one
                # `request_access` used to tell the owner "They have 1 hour 50
                # minutes left" -- so the promise and the arithmetic share a
                # source.
                #
                # A `SELECT ... FOR UPDATE` here would be the natural instinct,
                # and it is the wrong one: it takes a grant-row lock BEFORE
                # `create_grant` reaches `_lock_circle_share_eligibility`,
                # whose contract is "Circle first, memberships second -- the
                # same order as membership removal". Circle removal locks the
                # Circle and then the grant rows it sources; an approval that
                # locked the grant first would close the cycle, and a
                # circle-scoped auto-approve racing a member removal would
                # deadlock. One of the two aborts, and the likely casualty is
                # the owner being told they cannot remove somebody from their
                # own Circle.
                #
                # What the lock would have bought is small by comparison: a
                # `shorten_grant` committing inside this window would be added
                # to from its pre-shorten expiry, over-granting by the minutes
                # it gave back. Bounded by the day ceiling, needs the same pair
                # in the same second, and it errs toward more access rather
                # than the destroyed access this whole change is about.
                live_share = self._active_grant_between(
                    owner_user_id=owner_user_id,
                    recipient_user_id=requester_user_id,
                    is_sos_lane=False,
                )
                if live_share is None:
                    # Expired, revoked, or replaced between the ask and this
                    # tap. There is nothing to preserve, so the asked-for amount
                    # stands on its own -- which is also what the person asked
                    # for. `was_extension` stays true because the ledger records
                    # the ask, not the outcome.
                    pass
                elif live_share.get("expires_at") is None:
                    # The running share has no end. A timed top-up cannot be
                    # "more" than open-ended, and handing it one would be this
                    # same bug wearing a different hat. Falls through to the
                    # automatic guard below, which sends a standing rule back to
                    # the owner rather than deciding open-ended access for them.
                    resolved_mode = UNTIL_STOPPED_LOCATION_SHARE_DURATION_MODE
                    resolved_hours = None
                elif resolved_hours is not None:
                    # `max(0.0, ...)` is load-bearing: SQL NOW() is frozen at
                    # this transaction's first statement while `_utcnow()` keeps
                    # advancing, so a row can pass `expires_at > NOW()` above and
                    # still be past its expiry by the time it is measured here.
                    remaining_hours = max(
                        0.0,
                        (
                            _parse_datetime(live_share["expires_at"], field_name="expires_at")
                            - _utcnow()
                        ).total_seconds()
                        / 3600.0,
                    )
                    # Clamped, never refused. `normalize_duration_hours` inside
                    # `create_grant` rejects anything over the day ceiling, so a
                    # 23-hour share plus a 2-hour ask would fail the owner's tap
                    # with a validation error on a request they are saying yes
                    # to. The copy below names what was actually ADDED, so a
                    # clamped approval reports the smaller amount rather than
                    # the one that was asked for.
                    resolved_hours = min(
                        MAX_LOCATION_SHARE_HOURS,
                        remaining_hours + float(resolved_hours),
                    )

            if automatic_preference and (
                _is_until_stopped_share(requested_mode) or _is_until_stopped_share(resolved_mode)
            ):
                raise OneLocationAgentError(
                    "LOCATION_AUTO_APPROVE_DURATION_REQUIRES_APPROVAL",
                    "Approve ongoing access yourself.",
                    status_code=403,
                )
            grant = (
                self.set_grant_duration(
                    owner_user_id=owner_user_id,
                    grant_id=_reviewed_extension[0],
                    duration_hours=resolved_hours,
                    _reviewed_expires_at=_reviewed_extension[2],
                    _notify=False,
                )
                if _reviewed_extension is not None
                else self.create_grant(
                    owner_user_id=owner_user_id,
                    recipient_user_id=requester_user_id,
                    recipient_key_id=None,
                    duration_hours=resolved_hours,
                    duration_mode=resolved_mode,
                    reason="request_approved",
                    precision=precision,
                    source_circle_id=(
                        automatic_circle_id
                        if automatic_scope in {"circle", "circles"}
                        else bound_circle_id
                    ),
                    require_recipient_phone_verified=False,
                    # Manual approval is explicit owner consent. A standing rule is
                    # narrower and must recheck its relationship under this same
                    # transaction before the grant is inserted.
                    enforce_connection=automatic_preference is not None
                    or bound_circle_id is not None,
                    require_owned_source_circle=automatic_scope in {"circle", "circles"},
                    **(
                        {"_auto_approve_until": automatic_preference["expires_at"]}
                        if automatic_preference and automatic_preference.get("expires_at")
                        else {}
                    ),
                    _key_writer_guarded=True,
                    _replaced_grant_ids_out=replaced_grant_ids,
                )
            )
            if _reviewed_extension is not None and precision:
                self._execute_one(
                    """
                    UPDATE one_location_share_grants
                    SET metadata = COALESCE(metadata, '{}'::jsonb)
                        || jsonb_build_object('precision', CAST(:precision AS TEXT)),
                        updated_at = NOW()
                    WHERE id = CAST(:grant_id AS UUID)
                      AND owner_user_id = :owner_user_id
                    """,
                    {
                        "precision": precision,
                        "grant_id": grant["id"],
                        "owner_user_id": owner_user_id,
                    },
                )
                grant["precision"] = precision
            approved_recipient = self._recipient_payload(
                self._recipient_key_row(
                    recipient_user_id=requester_user_id,
                    recipient_key_id=str(grant.get("recipientKeyId") or "") or None,
                    require_phone_verified=False,
                ),
                allow_email_handle=True,
            )
            resolved = self._execute_one(
                """
                UPDATE one_location_access_requests
                SET status = 'approved',
                    resolved_at = clock_timestamp(),
                    approved_grant_id = CAST(:grant_id AS UUID)
                WHERE id = CAST(:request_id AS UUID)
                  AND owner_user_id = :owner_user_id
                  AND status = 'pending'
                  AND (expires_at IS NULL OR expires_at > clock_timestamp())
                  AND (CAST(:auto_approve_until AS timestamptz) IS NULL
                       OR CAST(:auto_approve_until AS timestamptz) > clock_timestamp())
                RETURNING *
                """,
                {
                    "owner_user_id": owner_user_id,
                    "request_id": request_id,
                    "grant_id": grant["id"],
                    "auto_approve_until": (automatic_preference or {}).get("expires_at"),
                },
            )
            if not resolved:
                if (
                    automatic_preference
                    and automatic_preference.get("expires_at")
                    and automatic_preference["expires_at"] <= _utcnow()
                ):
                    raise OneLocationAgentError(
                        "LOCATION_AUTO_APPROVE_RULE_STALE",
                        "The automatic approval window ended.",
                        status_code=409,
                    )
                if _request_expiry_has_passed(request_row):
                    raise OneLocationAgentError(
                        "LOCATION_REQUEST_EXPIRED",
                        "This location request expired. Ask them to send a new one.",
                        status_code=410,
                    )
                raise OneLocationAgentError(
                    "LOCATION_REQUEST_CHANGED",
                    "This request changed. Review it again.",
                    status_code=409,
                )
            requester_label = _identity_notification_label(self._identity_row(requester_user_id))
            owner_identity = self._identity_row(owner_user_id)
            owner_label = _identity_notification_label(owner_identity)
            granted_hours = _duration_metadata_value(grant.get("durationHours"))
            granted_mode = grant.get("durationMode") or TIMED_LOCATION_SHARE_DURATION_MODE
            granted_label = (
                "for as long as you need"
                if _is_until_stopped_share(str(granted_mode))
                else format_duration_label(granted_hours)
            )
            # What this approval ADDED -- the only number an extension may put
            # next to the word "more". Measured off the grant rather than off
            # `requested_hours`, so a sum clamped at the day ceiling reports the
            # smaller amount it really gave instead of the amount that was
            # asked for.
            added_hours = (
                round(max(0.0, granted_hours - remaining_hours), 2)
                if was_extension and granted_hours is not None
                else None
            )
            # format_duration_label lives in the still-quarantined
            # operons.location module, so its real `-> str` return erases to Any
            # without this cast -- the same reason `_remaining_label` casts.
            added_label = cast(str, format_duration_label(added_hours)) if added_hours else ""
            self._insert_event(
                owner_user_id=owner_user_id,
                actor_user_id=owner_user_id,
                recipient_user_id=requester_user_id,
                grant_id=grant["id"],
                request_id=request_id,
                event_type="location_access_approved",
                metadata={
                    # data is an FCM payload (str values only) -- stringify the
                    # float duration rather than pass it through raw.
                    "duration_hours": str(granted_hours) if granted_hours is not None else None,
                    "duration_mode": granted_mode,
                    "counterpart_label": requester_label,
                    "owner_label": owner_label,
                    "is_extension": was_extension,
                    # How much time this approval ADDED, so the Feed and the
                    # bell can say "gave them 30 min more" rather than reading
                    # the new total as if it were the increment.
                    "added_duration_hours": added_hours,
                    "requested_duration_hours": requested_hours,
                    "requested_duration_mode": requested_mode,
                    "approval_mode": "automatic" if automatic_preference else "manual",
                    "auto_approve_rule_version": (
                        int(automatic_preference.get("rule_version") or 0)
                        if automatic_preference
                        else None
                    ),
                    "auto_approve_enabled_at": (
                        _iso(automatic_preference.get("enabled_at"))
                        if automatic_preference
                        else None
                    ),
                    "auto_approve_scope_kind": automatic_scope or None,
                    "auto_approve_circle_id": (
                        automatic_circle_id if automatic_scope in {"circle", "circles"} else None
                    ),
                },
                required=True,
            )

        if was_extension and _is_until_stopped_share(str(granted_mode)):
            # An open-ended share cannot be given "more" of anything, and the
            # branch below used to try: `granted_label` is the phrase "for as
            # long as you need", which read as "gave you for as long as you
            # need more of their live location".
            approved_body = f"{owner_label} is now sharing their live location until they stop."
        elif was_extension and added_label:
            # The ADDED amount, not the new total. "gave you 30 min more" is
            # what the recipient asked for and what they got; naming the total
            # here would say "gave you 2 hours 20 min more" for a 30-minute
            # top-up.
            approved_body = f"{owner_label} gave you {added_label} more of their live location."
        elif automatic and granted_label and not was_extension:
            approved_body = f"{owner_label} approved your location request for {granted_label}."
        elif granted_label and not was_extension:
            approved_body = f"{owner_label} shared their live location with you {granted_label}."
        else:
            approved_body = f"{owner_label} approved your location request."
        self._send_replaced_grant_revoked_notifications(
            replaced_grant_ids=replaced_grant_ids,
            owner_user_id=owner_user_id,
            recipient_user_id=requester_user_id,
            new_grant_id=str(grant.get("id") or ""),
            is_sos_lane=_is_sos_lane(str(grant.get("shareKind") or "")),
            _notification_outbox=_notification_outbox,
        )
        notification = _MetadataNotification(
            user_id=requester_user_id,
            notification_type="location_access_approved",
            title=("More location time approved" if was_extension else "Location request approved"),
            body=approved_body,
            notification_tag=f"one-location-approved:{request_id}",
            request_url=_one_location_url(
                requestId=request_id,
                grantId=grant["id"],
                locationNotification="opened",
                section="shared",
            ),
            data={
                "request_id": request_id,
                "grant_id": grant["id"],
                "owner_user_id": owner_user_id,
                "owner_display_label": owner_label,
                # data is an FCM payload (str values only) -- stringify the
                # float duration rather than pass it through raw.
                "duration_hours": str(granted_hours) if granted_hours is not None else None,
                # The increment, beside the new total. Without it the client
                # bell can only re-word the total, which for a 30-minute top-up
                # of a 2-hour share reads as "2 hours 30 min more".
                "added_duration_hours": str(added_hours) if added_hours is not None else None,
                "duration_mode": granted_mode,
                "expires_at": grant.get("expiresAt"),
                "is_extension": "true" if was_extension else None,
            },
        )
        if _notification_outbox is None:
            self._send_metadata_notification(**notification)
        else:
            _notification_outbox.append(notification)
        if automatic:
            wakeup_tag = f"one-location-publish-requested:{grant['id']}"
            wakeup_data: dict[str, str | None] = {
                "sync_only": "true",
                "grant_id": str(grant["id"]),
                "request_id": request_id,
                "recipient_user_id": requester_user_id,
                "recipient_key_id": str(grant.get("recipientKeyId") or "") or None,
                "expires_at": grant.get("expiresAt"),
            }
            wakeup_notification = _MetadataNotification(
                user_id=owner_user_id,
                notification_type="location_publish_requested",
                title="Location share auto-approved",
                body=f"Publishing live location update for {requester_label}.",
                notification_tag=wakeup_tag,
                request_url=_one_location_url(grantId=grant["id"], section="sharing"),
                data=wakeup_data,
                show_alert=False,
            )

            def _emit_owner_sse_wakeup() -> None:
                try:
                    from api.consent_listener import publish_user_state_event_threadsafe

                    publish_user_state_event_threadsafe(
                        owner_user_id,
                        {
                            "type": "location_publish_requested",
                            "user_id": owner_user_id,
                            "request_url": _one_location_url(
                                grantId=grant["id"], section="sharing"
                            ),
                            "deep_link": "/one/location",
                            "notification_tag": wakeup_tag,
                            "notification_category": "ONE_LOCATION",
                            **{k: v for k, v in wakeup_data.items() if v is not None},
                        },
                    )
                except Exception as exc:  # noqa: BLE001 - best-effort owner wake-up
                    logger.warning("one.location.auto_approve_owner_sse_skipped error=%s", exc)

            if _notification_outbox is None:
                _emit_owner_sse_wakeup()
                self._send_metadata_notification(**wakeup_notification)
            else:
                self._after_location_commit(_emit_owner_sse_wakeup)
                _notification_outbox.append(wakeup_notification)
        return {
            "request": self._request_payload(resolved),
            "grant": grant,
            "recipient": approved_recipient,
        }

    def deny_request(
        self, *, owner_user_id: str, request_id: str, _expected_request_revision: int | None = None
    ) -> dict[str, Any]:
        with self._event_bound_writer():
            self._repair_legacy_direct_request_deadlines(owner_user_id)
            row = self._execute_one(
                """
                UPDATE one_location_access_requests
                SET status = 'denied', resolved_at = NOW()
                WHERE id = CAST(:request_id AS UUID)
                  AND owner_user_id = :owner_user_id
                  AND status = 'pending'
                  AND (CAST(:expected_revision AS INTEGER) IS NULL
                       OR request_revision = :expected_revision)
                  AND (expires_at IS NULL OR expires_at > clock_timestamp())
                RETURNING *
                """,
                {
                    "owner_user_id": owner_user_id,
                    "request_id": request_id,
                    "expected_revision": _expected_request_revision,
                },
            )
            if not row:
                existing = self._execute_one(
                    """
                    SELECT status, expires_at, request_revision,
                           (expires_at IS NOT NULL AND expires_at <= clock_timestamp()) AS request_expired
                    FROM one_location_access_requests
                    WHERE id = CAST(:request_id AS UUID)
                      AND owner_user_id = :owner_user_id
                    LIMIT 1
                    """,
                    {"owner_user_id": owner_user_id, "request_id": request_id},
                )
                if existing and (
                    str(existing.get("status") or "") == "expired"
                    or bool(existing.get("request_expired"))
                ):
                    raise OneLocationAgentError(
                        "LOCATION_REQUEST_EXPIRED",
                        "This location request has expired.",
                        status_code=410,
                    )
                if (
                    existing
                    and existing["status"] == "pending"
                    and _expected_request_revision is not None
                ):
                    raise OneLocationAgentError(
                        "LOCATION_REQUEST_CHANGED",
                        "This request changed. Review it again.",
                        status_code=409,
                    )
                raise OneLocationAgentError(
                    "LOCATION_REQUEST_NOT_FOUND",
                    "Pending location access request was not found.",
                    status_code=404,
                )
            requester_user_id = str(row.get("requester_user_id") or "") or None
            requester_label = _identity_notification_label(
                self._identity_row(requester_user_id or "")
            )
            denied_hours, denied_mode = _normalized_requested_duration(
                duration_hours=row.get("requested_duration_hours"),
                duration_mode=row.get("requested_duration_mode"),
            )
            was_extension = bool(str(row.get("extends_grant_id") or "").strip())
            owner_identity = self._identity_row(owner_user_id)
            owner_label = _identity_notification_label(owner_identity)
            self._insert_event(
                owner_user_id=owner_user_id,
                actor_user_id=owner_user_id,
                recipient_user_id=requester_user_id,
                request_id=request_id,
                event_type="location_access_denied",
                metadata={
                    "counterpart_label": requester_label,
                    "owner_label": owner_label,
                    "requested_duration_hours": denied_hours,
                    "requested_duration_mode": denied_mode,
                    "is_extension": was_extension,
                },
                required=True,
            )
        self._send_metadata_notification(
            user_id=str(row.get("requester_user_id") or ""),
            notification_type="location_access_denied",
            title=("Extra time declined" if was_extension else "Location request denied"),
            body=(
                f"{owner_label} declined the extra time. Any access you already have is unchanged."
                if was_extension
                else f"{owner_label} denied your location request."
            ),
            notification_tag=f"one-location-denied:{request_id}",
            request_url=_one_location_url(requestId=request_id, section="my_requests"),
            data={
                "request_id": request_id,
                "owner_user_id": owner_user_id,
                "owner_display_label": owner_label,
                # data is an FCM payload (str values only) -- stringify the
                # float duration rather than pass it through raw.
                "requested_duration_hours": str(denied_hours) if denied_hours is not None else None,
                "requested_duration_mode": denied_mode,
                "is_extension": "true" if was_extension else None,
            },
        )
        return self._request_payload(row) or {}

    def withdraw_request(self, *, requester_user_id: str, request_id: str) -> dict[str, Any]:
        """The asker takes back their own pending request.

        Approve and deny are the owner's verbs and both are keyed on
        ``owner_user_id``. This one is keyed on ``requester_user_id`` instead,
        which is the whole safety property: it can only ever end a request the
        caller themselves sent, and it can never touch a request sent TO them.
        Ending an ask you received is still ``deny_request``.

        Only ``pending`` moves. An approved request has already produced a
        grant, and taking the ask back would not take the access back -- that
        is ``revoke_grant``, a different act on a different object. A request
        already denied or already withdrawn has nothing left to end, so a
        second call is a 404 rather than a silent success.
        """
        with self._event_bound_writer():
            self._repair_legacy_direct_request_deadlines(requester_user_id)
            row = self._execute_one(
                """
                UPDATE one_location_access_requests
                SET status = 'cancelled', resolved_at = NOW()
                WHERE id = CAST(:request_id AS UUID)
                  AND requester_user_id = :requester_user_id
                  AND status = 'pending'
                  AND (expires_at IS NULL OR expires_at > clock_timestamp())
                RETURNING *
                """,
                {"requester_user_id": requester_user_id, "request_id": request_id},
            )
            if not row:
                existing = self._execute_one(
                    """
                    SELECT status, expires_at,
                           (expires_at IS NOT NULL AND expires_at <= clock_timestamp()) AS request_expired
                    FROM one_location_access_requests
                    WHERE id = CAST(:request_id AS UUID)
                      AND requester_user_id = :requester_user_id
                    LIMIT 1
                    """,
                    {"requester_user_id": requester_user_id, "request_id": request_id},
                )
                if existing and (
                    str(existing.get("status") or "") == "expired"
                    or bool(existing.get("request_expired"))
                ):
                    raise OneLocationAgentError(
                        "LOCATION_REQUEST_EXPIRED",
                        "This location request has expired.",
                        status_code=410,
                    )
                raise OneLocationAgentError(
                    "LOCATION_REQUEST_NOT_FOUND",
                    "Pending location access request was not found.",
                    status_code=404,
                )
            owner_user_id = str(row.get("owner_user_id") or "")
            owner_label = _identity_notification_label(self._identity_row(owner_user_id))
            requester_label = _identity_notification_label(
                self._identity_row(requester_user_id), fallback="Someone"
            )
            self._insert_event(
                owner_user_id=owner_user_id,
                actor_user_id=requester_user_id,
                recipient_user_id=requester_user_id,
                request_id=request_id,
                event_type="location_access_request_withdrawn",
                metadata={
                    "counterpart_label": requester_label,
                    "owner_label": owner_label,
                },
                required=True,
            )
        # Same notification tag as the original ask, so on the owner's device
        # this REPLACES "X is asking to view your location" instead of stacking
        # a second card under it. Leaving the first one in the tray is how
        # somebody taps through to approve a request that no longer exists.
        self._send_metadata_notification(
            user_id=owner_user_id,
            notification_type="location_access_request_withdrawn",
            title="Location request taken back",
            body=f"{requester_label} took back location request.",
            notification_tag=f"one-location-request:{request_id}",
            request_url=_one_location_url(requestId=request_id, section="approvals"),
            data={
                "request_id": request_id,
                "requester_user_id": requester_user_id,
                "requester_display_label": requester_label,
            },
        )
        return self._request_payload(row) or {}

    def refer_recipient(
        self,
        *,
        referring_user_id: str,
        grant_id: str,
        referred_user_id: str,
        message: str | None = None,
    ) -> dict[str, Any]:
        notifications: list[_MetadataNotification] = []
        referral_created = False
        with self._event_bound_writer():
            self._execute_one(
                """
                SELECT pg_advisory_xact_lock(hashtextextended(:lock_key, 0)) AS locked
                """,
                {
                    "lock_key": (
                        f"one-location-referral:{grant_id}:{referring_user_id}:{referred_user_id}"
                    )
                },
            )
            grant = self._execute_one(
                """
                SELECT *
                FROM one_location_share_grants
                WHERE id = CAST(:grant_id AS UUID)
                  AND recipient_user_id = :referring_user_id
                  AND status = 'active'
                  AND (expires_at IS NULL OR expires_at > NOW())
                LIMIT 1
                """,
                {"grant_id": grant_id, "referring_user_id": referring_user_id},
            )
            if not grant:
                raise OneLocationAgentError(
                    "LOCATION_REFERRAL_NOT_ALLOWED",
                    "Only an active approved recipient can refer another verified user.",
                    status_code=403,
                )
            owner_user_id = str(grant.get("owner_user_id") or "")
            request = self.request_access(
                requester_user_id=referred_user_id,
                owner_user_id=owner_user_id,
                message=message,
                referred_by_user_id=referring_user_id,
                _notification_outbox=notifications,
                _expires_after_hours=None,
            )
            # Keep the global request -> grant lock order used by approval.
            # If the grant ended after the first eligibility read, this second
            # read fails inside the same transaction and rolls the request back.
            grant = self._execute_one(
                """
                SELECT *
                FROM one_location_share_grants
                WHERE id = CAST(:grant_id AS UUID)
                  AND recipient_user_id = :referring_user_id
                  AND status = 'active'
                  AND (expires_at IS NULL OR expires_at > NOW())
                LIMIT 1
                FOR UPDATE
                """,
                {"grant_id": grant_id, "referring_user_id": referring_user_id},
            )
            if not grant:
                raise OneLocationAgentError(
                    "LOCATION_REFERRAL_NOT_ALLOWED",
                    "Only an active approved recipient can refer another verified user.",
                    status_code=403,
                )
            referral = self._execute_one(
                """
                SELECT *
                FROM one_location_referrals
                WHERE grant_id = CAST(:grant_id AS UUID)
                  AND owner_user_id = :owner_user_id
                  AND referring_user_id = :referring_user_id
                  AND referred_user_id = :referred_user_id
                  AND request_id = CAST(:request_id AS UUID)
                  AND status = 'pending_owner_approval'
                ORDER BY created_at DESC
                LIMIT 1
                FOR UPDATE
                """,
                {
                    "grant_id": grant_id,
                    "owner_user_id": owner_user_id,
                    "referring_user_id": referring_user_id,
                    "referred_user_id": referred_user_id,
                    "request_id": request["id"],
                },
            )
            if not referral:
                referral = self._execute_one(
                    """
                    INSERT INTO one_location_referrals (
                      grant_id, owner_user_id, referring_user_id, referred_user_id,
                      request_id, status, created_at, metadata
                    )
                    VALUES (
                      CAST(:grant_id AS UUID), :owner_user_id, :referring_user_id,
                      :referred_user_id, CAST(:request_id AS UUID),
                      'pending_owner_approval', NOW(), '{}'::jsonb
                    )
                    RETURNING *
                    """,
                    {
                        "grant_id": grant_id,
                        "owner_user_id": owner_user_id,
                        "referring_user_id": referring_user_id,
                        "referred_user_id": referred_user_id,
                        "request_id": request["id"],
                    },
                )
                referral_created = referral is not None
            referral_payload = self._referral_payload(referral)
            if not referral_payload:
                raise OneLocationAgentError(
                    "LOCATION_REFERRAL_CREATE_FAILED",
                    "Could not create the location referral.",
                    status_code=500,
                )
            owner_label = _identity_notification_label(self._identity_row(owner_user_id))
            referring_identity = self._identity_row(referring_user_id)
            referring_label = _identity_notification_label(referring_identity)
            if referral_created:
                self._insert_event(
                    owner_user_id=owner_user_id,
                    actor_user_id=referring_user_id,
                    recipient_user_id=referred_user_id,
                    grant_id=grant_id,
                    request_id=request["id"],
                    referral_id=referral_payload["id"],
                    event_type="location_referral_invite",
                    metadata={
                        "creates_access": False,
                        "request_id": request["id"],
                        "referral_id": referral_payload["id"],
                        "grant_id": grant_id,
                        "owner_label": owner_label,
                        "referring_label": referring_label,
                    },
                    required=True,
                )
                notifications.append(
                    {
                        "user_id": referred_user_id,
                        "notification_type": "location_referral_invite",
                        "title": "Location referral pending",
                        "body": f"{referring_label} referred you into a location request.",
                        "notification_tag": f"one-location-referral:{referral_payload['id']}",
                        "request_url": _one_location_url(
                            requestId=request["id"],
                            referralId=referral_payload["id"],
                            section="my_requests",
                        ),
                        "data": {
                            "request_id": request["id"],
                            "referral_id": referral_payload["id"],
                            "grant_id": grant_id,
                            "owner_user_id": owner_user_id,
                            "owner_display_label": owner_label,
                            "referring_user_id": referring_user_id,
                            "referring_display_label": referring_label,
                        },
                    }
                )
        for notification in notifications:
            self._send_metadata_notification(**notification)
        return {"referral": referral_payload, "request": request}

    def _is_location_peer_blocked(
        self,
        *,
        owner_user_id: str,
        requester_user_id: str,
    ) -> bool:
        """True when owner explicitly blocked location requests from requester (US-037)."""
        row = self._execute_one(
            """
            SELECT 1 AS blocked
            FROM one_location_request_blocks
            WHERE owner_user_id = :owner_user_id
              AND blocked_user_id = :requester_user_id
            LIMIT 1
            """,
            {"owner_user_id": owner_user_id, "requester_user_id": requester_user_id},
        )
        return bool(row)

    def block_location_peer(
        self,
        *,
        owner_user_id: str,
        blocked_user_id: str,
        reason: str | None = None,
    ) -> dict[str, Any]:
        """Block future location requests from a peer without disconnecting non-location Hussh access (US-037)."""
        if owner_user_id == blocked_user_id:
            raise OneLocationAgentError(
                "LOCATION_BLOCK_SELF",
                "You cannot block your own account.",
                status_code=422,
            )
        cleaned_reason = str(reason or "removed_from_trusted_location_circle").strip()[:160] or None
        with self._key_bound_writer_guard(
            owner_user_id=owner_user_id, recipient_user_id=blocked_user_id
        ):
            self._execute_one(
                """
                INSERT INTO one_location_request_blocks (owner_user_id, blocked_user_id, reason, created_at)
                VALUES (:owner_user_id, :blocked_user_id, :reason, clock_timestamp())
                ON CONFLICT (owner_user_id, blocked_user_id)
                DO UPDATE SET reason = EXCLUDED.reason
                RETURNING owner_user_id, blocked_user_id, reason, created_at
                """,
                {
                    "owner_user_id": owner_user_id,
                    "blocked_user_id": blocked_user_id,
                    "reason": cleaned_reason,
                },
            )
            # Revoke any active outgoing share grant to the blocked peer and decline pending requests.
            revoked = self._execute_many(
                """
                UPDATE one_location_share_grants
                SET status = 'revoked', revoked_at = clock_timestamp(), updated_at = clock_timestamp()
                WHERE owner_user_id = :owner_user_id
                  AND recipient_user_id = :blocked_user_id
                  AND status = 'active'
                RETURNING id
                """,
                {"owner_user_id": owner_user_id, "blocked_user_id": blocked_user_id},
            )
            self._execute_many(
                """
                UPDATE one_location_access_requests
                SET status = 'denied', resolved_at = clock_timestamp()
                WHERE owner_user_id = :owner_user_id
                  AND requester_user_id = :blocked_user_id
                  AND status = 'pending'
                RETURNING id
                """,
                {"owner_user_id": owner_user_id, "blocked_user_id": blocked_user_id},
            )
            self._insert_event(
                owner_user_id=owner_user_id,
                actor_user_id=owner_user_id,
                event_type="location_peer_blocked",
                metadata={
                    "blocked_user_id": blocked_user_id,
                    "revoked_grant_count": len(revoked),
                },
                required=True,
            )
        return {
            "blockedUserId": blocked_user_id,
            "blocked": True,
            "revokedGrantCount": len(revoked),
        }

    def unblock_location_peer(
        self,
        *,
        owner_user_id: str,
        blocked_user_id: str,
    ) -> dict[str, Any]:
        removed = self._execute_many(
            """
            DELETE FROM one_location_request_blocks
            WHERE owner_user_id = :owner_user_id
              AND blocked_user_id = :blocked_user_id
            RETURNING blocked_user_id
            """,
            {"owner_user_id": owner_user_id, "blocked_user_id": blocked_user_id},
        )
        if removed:
            try:
                self._insert_event(
                    owner_user_id=owner_user_id,
                    actor_user_id=owner_user_id,
                    event_type="location_peer_unblocked",
                    metadata={"blocked_user_id": blocked_user_id},
                    required=False,
                )
            except Exception:  # noqa: BLE001
                logger.warning("one_location.peer_unblock.audit_failed")
        return {"blockedUserId": blocked_user_id, "blocked": False, "changed": bool(removed)}

    def list_blocked_location_peers(self, *, owner_user_id: str) -> list[dict[str, Any]]:
        rows = self._execute_many(
            """
            SELECT blocked_user_id, reason, created_at
            FROM one_location_request_blocks
            WHERE owner_user_id = :owner_user_id
            ORDER BY created_at DESC
            LIMIT 100
            """,
            {"owner_user_id": owner_user_id},
        )
        return [
            {
                "blockedUserId": str(row.get("blocked_user_id") or ""),
                "reason": str(row.get("reason") or "") or None,
                "createdAt": _iso(row.get("created_at")),
            }
            for row in rows
            if row.get("blocked_user_id")
        ]

    def revoke_all_owner_grants(
        self,
        *,
        owner_user_id: str,
        include_sos: bool = False,
        include_public_links: bool = True,
        include_nearby_check_in: bool = False,
    ) -> dict[str, Any]:
        """Immediately revoke all active outgoing shares (US-022 instant stop / US-034 Home arrival)."""
        lane_filter = "" if include_sos else _SHARE_LANE_MATCH_SQL.format(alias="")
        query_params: dict[str, Any] = {"owner_user_id": owner_user_id}
        if not include_sos:
            query_params["is_sos_lane"] = False
        rows = self._execute_many(
            f"""
            UPDATE one_location_share_grants
            SET status = 'revoked', revoked_at = clock_timestamp(), updated_at = clock_timestamp()
            WHERE owner_user_id = :owner_user_id
              AND status = 'active'
              {lane_filter}
            RETURNING id, recipient_user_id, metadata
            """,  # nosec B608 - static lane filter fragment with bound :is_sos_lane
            query_params,
        )
        revoked_ids = [str(r["id"]) for r in rows if r.get("id")]
        revoked_recipient_ids: list[str] = []
        revoked_sos_recipient_ids: list[str] = []
        for r in rows:
            uid = str(r.get("recipient_user_id") or "")
            if not uid:
                continue
            if uid not in revoked_recipient_ids:
                revoked_recipient_ids.append(uid)
            meta = _loads_json(r.get("metadata"))
            meta_dict = meta if isinstance(meta, dict) else {}
            is_sos_row = str(meta_dict.get("share_kind") or "") == "sos" or str(
                meta_dict.get("reason") or ""
            ) in {"sos", "sos_panic", "emergency_override"}
            if is_sos_row and uid not in revoked_sos_recipient_ids:
                revoked_sos_recipient_ids.append(uid)
        revoked_recipient_names = self._resolve_recipient_display_names(revoked_recipient_ids)
        revoked_sos_recipient_names = self._resolve_recipient_display_names(
            revoked_sos_recipient_ids
        )
        if include_sos and revoked_sos_recipient_ids:
            self._notify_sos_safe_stopped(
                owner_user_id=owner_user_id,
                recipient_ids=revoked_sos_recipient_ids,
                stopped_count=len(revoked_sos_recipient_ids),
            )
        revoked_links: list[str] = []
        if include_public_links:
            link_rows = self._execute_many(
                """
                UPDATE one_location_public_invites
                SET status = 'revoked',
                    revoked_at = clock_timestamp(),
                    updated_at = clock_timestamp(),
                    metadata = COALESCE(metadata, '{}'::jsonb) - 'publicLocation'
                WHERE owner_user_id = :owner_user_id
                  AND status = 'active'
                RETURNING id
                """,
                {"owner_user_id": owner_user_id},
            )
            revoked_links = [str(r["id"]) for r in link_rows if r.get("id")]
        checked_out_place: str | None = None
        if include_nearby_check_in:
            try:
                from hushh_mcp.services.one_location_nearby_presence_service import (
                    OneLocationNearbyPresenceService,
                )

                nearby_svc = OneLocationNearbyPresenceService()
                nearby_state = nearby_svc.get_state(user_id=owner_user_id)
                presence = nearby_state.get("presence") if isinstance(nearby_state, dict) else None
                if isinstance(presence, dict) and presence.get("status") == "active":
                    checked_out_place = (
                        str(presence.get("placeLabel") or "Nearby check-in").strip()
                        or "Nearby check-in"
                    )
                    nearby_svc.checkout(user_id=owner_user_id)
            except Exception:  # noqa: BLE001
                logger.warning("one_location.revoke_all.nearby_checkout_failed")
        if revoked_ids or revoked_links or checked_out_place:
            try:
                self._insert_event(
                    owner_user_id=owner_user_id,
                    actor_user_id=owner_user_id,
                    event_type="location_share_revoked",
                    metadata={
                        "reason": "stop_all_chat",
                        "revoked_grant_count": len(revoked_ids),
                        "revoked_link_count": len(revoked_links),
                        "checked_out_nearby": bool(checked_out_place),
                    },
                    required=False,
                )
            except Exception:  # noqa: BLE001
                logger.warning("one_location.revoke_all.audit_failed")
        return {
            "revokedCount": len(revoked_ids),
            "revokedGrantIds": revoked_ids,
            "revokedLinkIds": revoked_links,
            "revokedRecipientNames": revoked_recipient_names,
            "revokedSosRecipientNames": revoked_sos_recipient_names,
            "checkedOutPlace": checked_out_place,
        }

    def _resolve_recipient_display_names(self, recipient_ids: list[str]) -> list[str]:
        if not recipient_ids:
            return []
        names: list[str] = []
        seen: set[str] = set()
        for uid in recipient_ids:
            label = ""
            try:
                row = self._identity_row(uid)
                if isinstance(row, dict):
                    label = str(row.get("display_name") or row.get("email") or "").strip()
            except Exception:  # noqa: BLE001
                label = ""
            if label and label not in seen:
                seen.add(label)
                names.append(label)
        return names

    def _notify_sos_safe_stopped(
        self,
        *,
        owner_user_id: str,
        recipient_ids: list[str],
        stopped_count: int,
        owner_label: str = "",
    ) -> tuple[int, int]:
        if recipient_ids and not owner_label:
            try:
                owner_label = _identity_notification_label(self._identity_row(owner_user_id))
            except Exception:  # noqa: BLE001
                owner_label = "Someone"
        notified_count = 0
        push_queued_count = 0
        for recipient_uid in recipient_ids:
            event_tag = f"one-location-sos-stopped:{owner_user_id}:{recipient_uid}"
            event_data: dict[str, str | None] = {
                "owner_user_id": owner_user_id,
                "owner_display_label": owner_label,
                "share_kind": "sos",
                "status": "sos_stopped",
                "stopped_grant_count": str(stopped_count),
            }
            sse_sent = False
            try:
                from api.consent_listener import publish_user_state_event_threadsafe

                publish_user_state_event_threadsafe(
                    recipient_uid,
                    {
                        "type": "location_sos_safe_stopped",
                        "user_id": recipient_uid,
                        "title": "Save My Soul ended",
                        "body": f"{owner_label} ended their Save My Soul alert.",
                        "request_url": _one_location_url(section="shared"),
                        "deep_link": "/one/location",
                        "notification_tag": event_tag,
                        "notification_category": "ONE_LOCATION",
                        **{k: v for k, v in event_data.items() if v is not None},
                    },
                )
                sse_sent = True
            except Exception:  # noqa: BLE001
                logger.warning("one_location.sos.safe_stop_sse_failed")
            push_queued = False
            try:
                push_queued = self._send_metadata_notification(
                    user_id=recipient_uid,
                    notification_type="location_sos_safe_stopped",
                    title="Save My Soul ended",
                    body=f"{owner_label} ended their Save My Soul alert.",
                    notification_tag=event_tag,
                    request_url=_one_location_url(section="shared"),
                    data=event_data,
                    show_alert=True,
                )
            except Exception:  # noqa: BLE001
                logger.warning("one_location.sos.safe_stop_push_failed")
            if push_queued:
                push_queued_count += 1
            if sse_sent or push_queued:
                notified_count += 1
        return notified_count, push_queued_count

    def start_emergency_override(
        self,
        *,
        owner_user_id: str,
        initial_envelopes: dict[str, dict[str, Any]] | None = None,
        duration_hours: float = 2.0,
    ) -> dict[str, Any]:
        """Start an immediate 2h emergency location share to trusted contacts (US-031).

        Audience priority: SMS emergency contacts first, then Trusted Circle / verified
        connections (`canReceiveLocation`), capped at 25 recipients. Every override is
        recorded in `one_location_events` as `location_emergency_override`.
        """
        from hushh_mcp.operons.location.policy import (
            EMERGENCY_OVERRIDE_DURATION_HOURS,
            EMERGENCY_OVERRIDE_MAX_RECIPIENTS,
        )

        hours = max(0.25, min(float(duration_hours or EMERGENCY_OVERRIDE_DURATION_HOURS), 2.0))
        priority_ids: list[str] = []
        try:
            from hushh_mcp.services.one_location_account_settings_service import (
                OneLocationAccountSettingsService,
            )

            settings = OneLocationAccountSettingsService(self).get(user_id=owner_user_id)
            priority_ids = list(settings.sos_priority_user_ids or ())
        except Exception:  # noqa: BLE001
            priority_ids = []
        sms_ids = self.list_sms_contact_ids(owner_user_id=owner_user_id)
        recipients = self.list_verified_recipients(owner_user_id=owner_user_id)
        by_id = {
            str(item["userId"]): item
            for item in recipients
            if item.get("userId") and item.get("keyId")
        }

        ordered_ids: list[str] = []
        for uid in (*priority_ids, *sms_ids):
            if uid in by_id and uid not in ordered_ids:
                ordered_ids.append(uid)
            if len(ordered_ids) >= EMERGENCY_OVERRIDE_MAX_RECIPIENTS:
                break
        for item in recipients:
            if len(ordered_ids) >= EMERGENCY_OVERRIDE_MAX_RECIPIENTS:
                break
            uid = str(item.get("userId") or "")
            if (
                uid
                and uid in by_id
                and uid not in ordered_ids
                and item.get("canReceiveLocation", True) is not False
            ):
                ordered_ids.append(uid)

        if not ordered_ids:
            raise OneLocationAgentError(
                "LOCATION_EMERGENCY_NO_CONTACTS",
                "No emergency or trusted contacts with Location keys are available.",
                status_code=409,
            )

        envelopes_map = initial_envelopes if isinstance(initial_envelopes, dict) else {}
        grants: list[dict[str, Any]] = []
        for recipient_uid in ordered_ids:
            rec = by_id[recipient_uid]
            grant = self.create_grant(
                owner_user_id=owner_user_id,
                recipient_user_id=recipient_uid,
                recipient_key_id=str(rec.get("keyId") or ""),
                duration_hours=hours,
                duration_mode=TIMED_LOCATION_SHARE_DURATION_MODE,
                reason="emergency_override",
                share_kind="sos",
                precision="precise",
                require_recipient_phone_verified=False,
                enforce_connection=False,
            )
            env = envelopes_map.get(recipient_uid)
            if isinstance(env, dict) and grant.get("id"):
                try:
                    self.store_encrypted_envelope(
                        owner_user_id=owner_user_id,
                        grant_id=str(grant["id"]),
                        envelope=env,
                    )
                except Exception:  # noqa: BLE001 - publisher bridge sends next fix
                    logger.warning("one_location.emergency_override.envelope_store_failed")
            grants.append(grant)

        try:
            self._insert_event(
                owner_user_id=owner_user_id,
                actor_user_id=owner_user_id,
                event_type="location_emergency_override",
                metadata={
                    "duration_hours": hours,
                    "recipient_count": len(grants),
                    "sms_contact_count": len(sms_ids),
                },
                required=False,
            )
        except Exception:  # noqa: BLE001
            logger.warning("one_location.emergency_override.audit_failed")

        return {
            "status": "active",
            "durationHours": hours,
            "recipientCount": len(grants),
            "grants": grants,
        }

    def get_owner_sharing_history_summary(
        self,
        *,
        owner_user_id: str,
        days: int = 7,
        limit: int = 50,
    ) -> dict[str, Any]:
        """Metadata-only sharing history for the owner over the past N days (LOC-033 / LOC-043).

        Returns zero coordinates; includes recipient label, status, timestamps, and precision.
        """
        bounded_days = max(1, min(int(days or 7), 30))
        bounded_limit = max(1, min(int(limit or 50), 100))
        cutoff = _utcnow() - timedelta(days=bounded_days)
        rows = self._execute_many(
            """
            SELECT
              g.id,
              g.recipient_user_id,
              g.status,
              g.duration_hours,
              g.duration_mode,
              g.created_at,
              g.expires_at,
              g.revoked_at,
              g.metadata,
              COALESCE(
                NULLIF(TRIM(aic.display_name), ''),
                NULLIF(TRIM(aic.email), ''),
                'Connection'
              ) AS recipient_label
            FROM one_location_share_grants g
            LEFT JOIN actor_identity_cache aic ON aic.user_id = g.recipient_user_id
            WHERE g.owner_user_id = :owner_user_id
              AND g.created_at >= :cutoff
            ORDER BY g.created_at DESC
            LIMIT :limit
            """,
            {
                "owner_user_id": owner_user_id,
                "cutoff": cutoff,
                "limit": bounded_limit,
            },
        )
        entries: list[dict[str, Any]] = []
        active_count = 0
        now = _utcnow()
        for row in rows:
            raw_meta = _loads_json(row.get("metadata"))
            meta = raw_meta if isinstance(raw_meta, dict) else {}
            expires_at = row.get("expires_at")
            raw_status = str(row.get("status") or "expired")
            is_live = raw_status == "active" and (
                expires_at is None or _parse_datetime(expires_at, field_name="expiresAt") > now
            )
            if is_live:
                active_count += 1
            entries.append(
                {
                    "recipientLabel": str(row.get("recipient_label") or "Connection"),
                    "status": "active"
                    if is_live
                    else ("expired" if raw_status == "active" else raw_status),
                    "shareMode": str(meta.get("share_mode") or meta.get("share_kind") or "live"),
                    "precision": meta.get("precision"),
                    "createdAt": _iso(row.get("created_at")),
                    "expiresAt": _iso(expires_at),
                    "revokedAt": _iso(row.get("revoked_at")),
                }
            )
        return {
            "days": bounded_days,
            "totalCount": len(entries),
            "activeCount": active_count,
            "entries": entries,
        }

    def forget_owner_sharing_history(
        self,
        *,
        owner_user_id: str,
        days: int = 7,
    ) -> dict[str, Any]:
        """Forget historical (expired/revoked) location shares and non-active audit events (LOC-042).

        Preserves any currently active live shares so forgetting history never drops
        live safety or ongoing travel tracking unexpectedly.
        """
        bounded_days = max(1, min(int(days or 7), 30))
        cutoff = _utcnow() - timedelta(days=bounded_days)
        deleted_grants = self._execute_many(
            """
            DELETE FROM one_location_share_grants
            WHERE owner_user_id = :owner_user_id
              AND created_at >= :cutoff
              AND (
                status IN ('revoked', 'expired')
                OR (status = 'active' AND expires_at IS NOT NULL AND expires_at <= NOW())
              )
            RETURNING id
            """,
            {"owner_user_id": owner_user_id, "cutoff": cutoff},
        )
        deleted_events = self._execute_many(
            """
            DELETE FROM one_location_events
            WHERE owner_user_id = :owner_user_id
              AND created_at >= :cutoff
              AND event_type IN (
                'location_share_created',
                'location_envelope_updated',
                'location_share_viewed',
                'location_share_revoked',
                'location_share_shortened',
                'location_share_duration_changed',
                'location_share_expired'
              )
            RETURNING id
            """,
            {"owner_user_id": owner_user_id, "cutoff": cutoff},
        )
        return {
            "days": bounded_days,
            "forgottenGrantCount": len(deleted_grants),
            "forgottenEventCount": len(deleted_events),
        }

    def list_eligible_location_recipients(self, *, owner_user_id: str) -> dict[str, Any]:
        """List Connections and Circles eligible for private Location sharing (LOC-045 / LOC-089).

        Returns names, circle memberships, trusted status, and readiness booleans only
        (zero coordinates, zero raw UUIDs).
        """
        from hushh_mcp.services.one_location_circle_service import OneLocationCircleService

        recipients = self.list_verified_recipients(owner_user_id=owner_user_id)
        blocked_ids = {
            str(b.get("blockedUserId") or "")
            for b in self.list_blocked_location_peers(owner_user_id=owner_user_id)
        }
        circle_svc = OneLocationCircleService()
        circles_raw = circle_svc.list_circles(user_id=owner_user_id)
        circles: list[dict[str, Any]] = []
        member_circles: dict[str, list[str]] = {}
        circle_ids: list[str] = []
        circle_name_by_id: dict[str, str] = {}
        for c in circles_raw:
            cname = str(c.get("name") or "").strip()
            cid = str(c.get("id") or "").strip()
            if not cname:
                continue
            circles.append(
                {
                    "name": cname,
                    "memberCount": int(c.get("memberCount") or 0),
                    "kind": str(c.get("kind") or "custom"),
                }
            )
            if cid:
                circle_ids.append(cid)
                circle_name_by_id[cid] = cname
        if circle_ids:
            try:
                membership_rows = self._execute_many(
                    """
                    SELECT
                      CAST(m.circle_id AS TEXT) AS circle_id,
                      m.user_id
                    FROM one_location_circle_memberships m
                    JOIN one_location_circles c ON c.id = m.circle_id
                    WHERE m.circle_id = ANY(CAST(:circle_ids AS UUID[]))
                      AND m.status = 'active'
                      AND c.status = 'active'
                      AND m.user_id <> :owner_user_id
                    """,
                    {"circle_ids": circle_ids, "owner_user_id": owner_user_id},
                )
                for row in membership_rows or []:
                    muid = str(row.get("user_id") or "").strip()
                    matched_cname = circle_name_by_id.get(str(row.get("circle_id") or "").strip())
                    if muid and matched_cname:
                        names = member_circles.setdefault(muid, [])
                        if matched_cname not in names:
                            names.append(matched_cname)
            except Exception:  # noqa: BLE001 - fallback for unit stubs without raw SQL table
                for fallback_cid, fallback_cname in circle_name_by_id.items():
                    try:
                        if hasattr(circle_svc, "list_circle_members"):
                            members = circle_svc.list_circle_members(
                                user_id=owner_user_id, circle_id=fallback_cid
                            )
                        elif hasattr(circle_svc, "get_circle"):
                            detail = circle_svc.get_circle(
                                user_id=owner_user_id, circle_id=fallback_cid
                            )
                            members = (detail or {}).get("members") or []
                        else:
                            members = []
                        for m in members or []:
                            muid = str(m.get("userId") or m.get("user_id") or "").strip()
                            if muid and muid != owner_user_id:
                                names = member_circles.setdefault(muid, [])
                                if fallback_cname not in names:
                                    names.append(fallback_cname)
                    except Exception:  # noqa: BLE001
                        pass
        people: list[dict[str, Any]] = []
        for item in recipients:
            uid = str(item.get("userId") or "")
            if not uid or uid in blocked_ids:
                continue
            label = str(
                item.get("displayName") or item.get("name") or item.get("email") or "Connection"
            ).strip()
            user_circles = member_circles.get(uid, [])
            people.append(
                {
                    "name": label,
                    "readyToReceive": bool(item.get("keyId"))
                    and item.get("canReceiveLocation", True) is not False,
                    "circles": user_circles,
                    "isTrusted": bool(user_circles),
                }
            )
        return {
            "people": people,
            "peopleCount": len(people),
            "circles": circles,
            "circlesCount": len(circles),
        }

    def stop_emergency_sos(
        self,
        *,
        owner_user_id: str,
        grant_ids: Sequence[str] | None = None,
    ) -> dict[str, Any]:
        """Stop active SOS and emergency_override shares, optionally scoped to confirmed grant ids."""
        scoped_ids = (
            None
            if grant_ids is None
            else sorted({str(UUID(str(gid))) for gid in grant_ids if str(gid).strip()})
        )
        if scoped_ids == []:
            return {
                "status": "sos_stopped",
                "revokedCount": 0,
                "revokedGrantIds": [],
                "notifiedRecipients": 0,
                "notifiedRecipientNames": [],
                "pushQueuedRecipients": 0,
            }
        params = {"owner_user_id": owner_user_id, "grant_ids": scoped_ids}
        active_sos_where = """
                WHERE owner_user_id = :owner_user_id
                  AND status = 'active'
                  AND (
                    COALESCE(metadata->>'share_kind', '') = 'sos'
                    OR (
                      COALESCE(metadata->>'share_kind', '') = ''
                      AND COALESCE(metadata->>'reason', '') IN ('sos', 'sos_panic')
                    )
                    OR COALESCE(metadata->>'reason', '') = 'emergency_override'
                  )
                  AND (
                    CAST(:grant_ids AS UUID[]) IS NULL
                    OR id = ANY(CAST(:grant_ids AS UUID[]))
                  )
        """
        # Identity reads run before the write transaction: a failed read
        # inside it would abort the revoke. A grant added in between falls
        # back to the generic label rather than reading under the lock.
        candidates = self._execute_many(
            "SELECT DISTINCT recipient_user_id FROM one_location_share_grants"  # nosec B608
            + active_sos_where,
            params,
        )
        unnamed = _identity_notification_label(None)
        owner_label = (
            _identity_notification_label(self._identity_row(owner_user_id))
            if candidates
            else unnamed
        )
        recipient_labels = {
            recipient_id: _identity_notification_label(self._identity_row(recipient_id))
            for recipient_id in {str(c["recipient_user_id"]) for c in candidates}
        }
        with self._event_bound_writer():
            rows = self._execute_many(
                "UPDATE one_location_share_grants"  # nosec B608 # static predicate, bound params
                " SET status = 'revoked', revoked_at = NOW(), updated_at = NOW()"
                + active_sos_where
                + " RETURNING id, recipient_user_id, metadata",
                params,
            )
            stopped_ids = [str(r.get("id") or "") for r in rows if r.get("id")]
            notices: list[_MetadataNotification] = []
            for row in rows:
                grant_id = str(row["id"])
                recipient_user_id = str(row["recipient_user_id"])
                recipient_label = recipient_labels.get(recipient_user_id, unnamed)
                stored_metadata = _loads_json(row.get("metadata"))
                if not isinstance(stored_metadata, dict):
                    stored_metadata = {}
                stored_share_kind = str(stored_metadata.get("share_kind") or "").strip().lower()
                stored_reason = str(stored_metadata.get("reason") or "").strip().lower()
                revoked_via_sms = _is_sos_lane(stored_share_kind) or (
                    not stored_share_kind and stored_reason in {"sos", "sos_panic"}
                )
                event_share_kind = "sos" if revoked_via_sms else "standard"
                connection = getattr(self, "_key_writer_connection", None)
                try:
                    with connection.begin_nested() if connection is not None else nullcontext():
                        self._insert_event(
                            owner_user_id=owner_user_id,
                            actor_user_id=owner_user_id,
                            recipient_user_id=recipient_user_id,
                            grant_id=grant_id,
                            event_type="location_share_revoked",
                            metadata={
                                "reason": "owner_revoke",
                                "counterpart_label": recipient_label,
                                "share_kind": event_share_kind,
                            },
                            required=True,
                        )
                except Exception as exc:
                    logger.warning(
                        "one_location.sos.stop_event_failed grant_id=%s error=%s",
                        grant_id,
                        type(exc).__name__,
                    )
                    if getattr(exc, "code", None) == LOCATION_PEER_UNAVAILABLE:
                        continue
                notices.append(
                    _MetadataNotification(
                        user_id=recipient_user_id,
                        notification_type="location_share_revoked",
                        title=(
                            "SMS location sharing stopped"
                            if revoked_via_sms
                            else "Location access revoked"
                        ),
                        body=(
                            f"{owner_label} stopped sharing their location with you over SMS."
                            if revoked_via_sms
                            else f"{owner_label} removed your location access."
                        ),
                        notification_tag=f"one-location-revoked:{grant_id}",
                        request_url=_one_location_url(grantId=grant_id, section="shared"),
                        data={
                            "grant_id": grant_id,
                            "owner_user_id": owner_user_id,
                            "owner_display_label": owner_label,
                            "recipient_user_id": recipient_user_id,
                            "recipient_display_label": recipient_label,
                            "share_kind": event_share_kind,
                            "sync_only": "true",
                        },
                        show_alert=False,
                    )
                )
        for notice in notices:
            try:
                self._send_metadata_notification(**notice)
            except Exception as exc:  # noqa: BLE001
                logger.warning(
                    "one_location.sos.safe_stop_notify_failed grant_id=%s error=%s",
                    notice["data"]["grant_id"],
                    exc,
                )
        recipient_ids = sorted({notice["user_id"] for notice in notices})
        recipient_names = dict.fromkeys(recipient_labels.get(uid, unnamed) for uid in recipient_ids)
        notified_recipient_names = [name for name in recipient_names if name != unnamed]
        notified_count, push_queued_count = self._notify_sos_safe_stopped(
            owner_user_id=owner_user_id,
            recipient_ids=recipient_ids,
            stopped_count=len(stopped_ids),
            owner_label=owner_label,
        )
        try:
            self._insert_event(
                owner_user_id=owner_user_id,
                actor_user_id=owner_user_id,
                event_type="location_sos_safe_stopped",
                metadata={
                    "stopped_grant_count": len(stopped_ids),
                    "notified_recipient_count": notified_count,
                    "push_queued_recipient_count": push_queued_count,
                },
                required=False,
            )
        except Exception:  # noqa: BLE001
            logger.warning("one_location.sos.safe_stop_audit_failed")
        return {
            "status": "sos_stopped",
            "revokedCount": len(stopped_ids),
            "revokedGrantIds": stopped_ids,
            "notifiedRecipients": notified_count,
            "notifiedRecipientNames": notified_recipient_names,
            "pushQueuedRecipients": push_queued_count,
        }

    def run_sos_dry_run_test(self, *, owner_user_id: str) -> dict[str, Any]:
        """Dry-run SOS readiness test without creating grants or alerting contacts (LOC-059)."""
        from hushh_mcp.services.one_location_account_settings_service import (
            OneLocationAccountSettingsService,
        )

        settings = OneLocationAccountSettingsService(self).get(user_id=owner_user_id)
        priority_ids = list(settings.sos_priority_user_ids or ())
        sms_ids = self.list_sms_contact_ids(owner_user_id=owner_user_id)
        sms_id_set = set(sms_ids)
        recipients = self.list_verified_recipients(owner_user_id=owner_user_id)
        by_id = {str(item.get("userId") or ""): item for item in recipients if item.get("userId")}
        ordered_names: list[str] = []
        seen: set[str] = set()
        # Match real Save My Soul eligibility: only configured emergency contacts
        # (ordered by priority first, then remaining emergency contacts) with a
        # registered Location encryption key receive an SOS alert.
        for uid in (*priority_ids, *sms_ids):
            if uid not in sms_id_set or uid in seen:
                continue
            rec = by_id.get(uid)
            if rec and rec.get("keyId") and rec.get("canReceiveLocation", True) is not False:
                seen.add(uid)
                ordered_names.append(str(rec.get("displayName") or "Emergency contact"))
            if len(ordered_names) >= 25:
                break
        try:
            self._insert_event(
                owner_user_id=owner_user_id,
                actor_user_id=owner_user_id,
                event_type="location_sos_tested",
                metadata={
                    "ready_contact_count": len(ordered_names),
                    "configured_sms_contact_count": len(sms_ids),
                    "location_sent": False,
                    "contacts_alerted": False,
                },
                required=False,
            )
        except Exception:  # noqa: BLE001
            logger.warning("one_location.sos.test_audit_failed")
        if ordered_names:
            summary = (
                f"SMS alert test done: no location sent, contacts not alerted. "
                f"{len(ordered_names)} emergency contact{'s' if len(ordered_names) != 1 else ''} ready."
            )
        elif sms_ids:
            summary = (
                "SMS alert test done: no location sent, contacts not alerted. "
                "Your emergency contacts are not yet ready to receive encrypted Location alerts."
            )
        else:
            summary = (
                "SMS alert test done: no location sent, contacts not alerted. "
                "No emergency contacts configured yet — add at least one emergency contact before sending an alert."
            )
        return {
            "status": "test_passed",
            "dryRun": True,
            "locationSent": False,
            "contactsAlerted": False,
            "recipientCount": len(ordered_names),
            "emergencyContactCount": len(sms_ids),
            "orderedContacts": ordered_names[:10],
            "sharingEnabled": settings.sharing_state == "on",
            "osPermissionReported": settings.os_permission_reported,
            "priorityConfigured": bool(priority_ids),
            "summary": summary,
        }

    def get_owner_checkin_history_summary(
        self,
        *,
        owner_user_id: str,
        days: int = 30,
        limit: int = 100,
    ) -> dict[str, Any]:
        """Metadata-only check-in history summary over the past 1-90 days (LOC-053)."""
        bounded_days = max(1, min(int(days or 30), 90))
        bounded_limit = max(1, min(int(limit or 100), 200))
        cutoff = _utcnow() - timedelta(days=bounded_days)
        rows = self._execute_many(
            """
            SELECT
              g.id,
              g.status,
              g.created_at,
              g.expires_at,
              g.task_label,
              g.metadata,
              COALESCE(
                NULLIF(TRIM(aic.display_name), ''),
                NULLIF(TRIM(aic.email), ''),
                'Connection'
              ) AS recipient_label
            FROM one_location_share_grants g
            LEFT JOIN actor_identity_cache aic ON aic.user_id = g.recipient_user_id
            WHERE g.owner_user_id = :owner_user_id
              AND g.created_at >= :cutoff
              AND (
                COALESCE(g.metadata->>'share_kind', '') = 'check_in'
                OR COALESCE(g.metadata->>'reason', '') IN (
                  'check_in', 'geofence_arrival_checkin', 'geofence_departure_checkin'
                )
              )
            ORDER BY g.created_at DESC
            LIMIT :limit
            """,
            {"owner_user_id": owner_user_id, "cutoff": cutoff, "limit": bounded_limit},
        )
        now = _utcnow()
        by_place: dict[str, int] = {}
        entries: list[dict[str, Any]] = []
        active_private_check_ins: list[dict[str, Any]] = []
        for row in rows:
            raw_meta = _loads_json(row.get("metadata"))
            meta = raw_meta if isinstance(raw_meta, dict) else {}
            place = (
                str(row.get("task_label") or meta.get("place_label") or "Check-in").strip()
                or "Check-in"
            )
            recipient_label = str(row.get("recipient_label") or "Connection")
            row_status = str(row.get("status") or "")
            expires_raw = row.get("expires_at")
            is_live_private = False
            remaining_private_minutes: int | None = None
            if row_status == "active":
                if expires_raw is None:
                    is_live_private = True
                else:
                    try:
                        exp_dt = _parse_datetime(expires_raw, field_name="expiresAt")
                        secs = int((exp_dt - now).total_seconds())
                        if secs > 0:
                            is_live_private = True
                            remaining_private_minutes = max(1, (secs + 59) // 60)
                    except Exception:  # noqa: BLE001
                        is_live_private = False
            by_place[place] = by_place.get(place, 0) + 1
            entry_payload: dict[str, Any] = {
                "place": place,
                "recipientLabel": recipient_label,
                "createdAt": _iso(row.get("created_at")),
                "kind": "private",
            }
            if is_live_private:
                entry_payload["status"] = "active"
                active_private_check_ins.append(
                    {
                        "place": place[:120],
                        "recipientLabel": recipient_label,
                        "checkedInAt": _iso(row.get("created_at")),
                        "expiresAt": _iso(expires_raw),
                        "remainingMinutes": remaining_private_minutes,
                        "kind": "private",
                    }
                )
            entries.append(entry_payload)
        active_check_in: dict[str, Any] | None = None
        try:
            from hushh_mcp.services.one_location_nearby_presence_service import (
                OneLocationNearbyPresenceService,
            )

            nearby_state = OneLocationNearbyPresenceService().get_state(user_id=owner_user_id)
            presence = nearby_state.get("presence") if isinstance(nearby_state, dict) else None
            if isinstance(presence, dict) and presence.get("status") == "active":
                place = str(presence.get("placeLabel") or "Nearby venue").strip() or "Nearby venue"
                checked_in_at = presence.get("checkedInAt")
                expires_at = presence.get("expiresAt")
                remaining_minutes: int | None = None
                is_expired = False
                if isinstance(expires_at, str) and expires_at.strip():
                    try:
                        exp_dt = datetime.fromisoformat(expires_at.strip().replace("Z", "+00:00"))
                        if exp_dt.tzinfo is None:
                            exp_dt = exp_dt.replace(tzinfo=timezone.utc)
                        secs = int((exp_dt - _utcnow()).total_seconds())
                        if secs <= 0:
                            is_expired = True
                        else:
                            remaining_minutes = max(1, (secs + 59) // 60)
                    except ValueError:
                        remaining_minutes = None
                if not is_expired:
                    active_check_in = {
                        "active": True,
                        "place": place[:120],
                        "checkedInAt": str(checked_in_at) if checked_in_at else None,
                        "expiresAt": str(expires_at) if expires_at else None,
                        "remainingMinutes": remaining_minutes,
                        "kind": "nearby",
                    }
                    by_place[place] = by_place.get(place, 0) + 1
                    entries.insert(
                        0,
                        {
                            "place": place[:120],
                            "recipientLabel": "Nearby check-in",
                            "createdAt": str(checked_in_at) if checked_in_at else None,
                            "kind": "nearby",
                            "status": "active",
                        },
                    )
        except Exception:  # noqa: BLE001 - nearby check-in lookup is additive and fault-isolated
            logger.debug("location.checkin_history.nearby_lookup_skipped", exc_info=False)
        if active_check_in is None and active_private_check_ins:
            latest_private = active_private_check_ins[0]
            private_recipients = list(
                dict.fromkeys(
                    item["recipientLabel"]
                    for item in active_private_check_ins
                    if item.get("recipientLabel")
                )
            )
            base_place = str(latest_private["place"] or "Check-in").strip() or "Check-in"
            if private_recipients:
                shown = ", ".join(private_recipients[:5])
                extra = len(private_recipients) - 5
                suffix = f" +{extra} more" if extra > 0 else ""
                place_summary = f"{base_place} (shared with {shown}{suffix})"[:120]
            else:
                place_summary = base_place[:120]
            active_check_in = {
                "active": True,
                "place": place_summary,
                "checkedInAt": latest_private["checkedInAt"],
                "expiresAt": latest_private["expiresAt"],
                "remainingMinutes": latest_private["remainingMinutes"],
                "kind": "private",
            }
        return {
            "days": bounded_days,
            "isCheckedIn": active_check_in is not None,
            "activeCheckIn": active_check_in,
            "activePrivateCheckIns": active_private_check_ins[:25],
            "totalCount": len(entries),
            "byPlace": by_place,
            "entries": entries[:25],
        }

    def get_last_sos_summary(self, *, owner_user_id: str) -> dict[str, Any]:
        """Metadata-only audit summary of the owner's most recent SOS / Save My Soul event (LOC-057)."""
        rows = self._execute_many(
            """
            SELECT
              g.id,
              g.status,
              g.duration_hours,
              g.created_at,
              g.expires_at,
              g.revoked_at,
              COALESCE(
                NULLIF(TRIM(aic.display_name), ''),
                NULLIF(TRIM(aic.email), ''),
                'Emergency contact'
              ) AS recipient_label
            FROM one_location_share_grants g
            LEFT JOIN actor_identity_cache aic ON aic.user_id = g.recipient_user_id
            WHERE g.owner_user_id = :owner_user_id
              AND (
                COALESCE(g.metadata->>'share_kind', '') = 'sos'
                OR COALESCE(g.metadata->>'reason', '') IN ('sos', 'emergency_override')
              )
            ORDER BY g.created_at DESC
            LIMIT 25
            """,
            {"owner_user_id": owner_user_id},
        )
        if not rows:
            return {"hasSosHistory": False, "recipientCount": 0, "recipients": []}
        latest_ts = _parse_datetime(rows[0].get("created_at"), field_name="createdAt")
        incident_rows = [
            r
            for r in rows
            if abs(
                (
                    latest_ts - _parse_datetime(r.get("created_at"), field_name="createdAt")
                ).total_seconds()
            )
            <= 120
        ]
        now = _utcnow()
        active_count = 0
        recipients: list[dict[str, Any]] = []
        for row in incident_rows:
            expires_at = row.get("expires_at")
            raw_status = str(row.get("status") or "expired")
            is_live = raw_status == "active" and (
                expires_at is None or _parse_datetime(expires_at, field_name="expiresAt") > now
            )
            if is_live:
                active_count += 1
            recipients.append(
                {
                    "recipientLabel": str(row.get("recipient_label") or "Emergency contact"),
                    "status": "active"
                    if is_live
                    else ("expired" if raw_status == "active" else raw_status),
                }
            )
        return {
            "hasSosHistory": True,
            "occurredAt": _iso(rows[0].get("created_at")),
            "durationHours": float(rows[0].get("duration_hours") or 2.0),
            "recipientCount": len(recipients),
            "activeCount": active_count,
            "allEnded": active_count == 0,
            "recipients": recipients,
        }

    def list_owner_public_links_summary(self, *, owner_user_id: str) -> dict[str, Any]:
        """List active public location links with relative expiry labels (LOC-062 / LOC-065).

        Never returns raw coordinates or bearer URLs to LLM memory.
        """
        try:
            state = self.list_state(user_id=owner_user_id, read_only=True)
        except TypeError:
            state = self.list_state(user_id=owner_user_id)
        now = _utcnow()
        links: list[dict[str, Any]] = []
        for invite in state.get("publicInvites", []):
            if invite.get("status") != "active":
                continue
            expires_raw = invite.get("expiresAt")
            remaining_minutes: int | None = None
            remaining_label = "active"
            if expires_raw:
                try:
                    exp_dt = _parse_datetime(expires_raw, field_name="expiresAt")
                    secs = int((exp_dt - now).total_seconds())
                    if secs <= 0:
                        continue
                    remaining_minutes = max(1, (secs + 59) // 60)
                    if remaining_minutes < 60:
                        remaining_label = f"{remaining_minutes} minute{'s' if remaining_minutes != 1 else ''} left"
                    else:
                        hrs = remaining_minutes // 60
                        mins = remaining_minutes % 60
                        remaining_label = (
                            f"{hrs}h {mins}m left"
                            if mins
                            else f"{hrs} hour{'s' if hrs != 1 else ''} left"
                        )
                except Exception:  # noqa: BLE001
                    remaining_label = "active"
            link_entry: dict[str, Any] = {
                "inviteId": str(invite.get("id") or ""),
                "status": "active",
                "remainingMinutes": remaining_minutes,
                "remainingLabel": remaining_label,
                "expiresAt": str(expires_raw or "") or None,
            }
            label_str = str(invite.get("linkLabel") or "").strip()
            audience_str = str(invite.get("intendedAudience") or "").strip()
            if label_str:
                link_entry["linkLabel"] = label_str
            if audience_str:
                link_entry["intendedAudience"] = audience_str
            if label_str and audience_str:
                link_entry["displayLabel"] = f'"{label_str}" for {audience_str}'
            elif label_str:
                link_entry["displayLabel"] = f'"{label_str}"'
            elif audience_str:
                link_entry["displayLabel"] = f"for {audience_str}"
            links.append(link_entry)
        return {"activeCount": len(links), "links": links}

    def list_incoming_shares_summary(
        self,
        *,
        recipient_user_id: str,
        include_expired: bool = False,
        days: int = 7,
        state: dict[str, Any] | None = None,
        read_only: bool = True,
    ) -> dict[str, Any]:
        """Metadata-only summary of incoming shares (active + optional expired window, LOC-067/069/073)."""
        if isinstance(state, dict):
            resolved_state = state
        else:
            try:
                resolved_state = self.list_state(
                    user_id=recipient_user_id,
                    read_only=read_only,
                )
            except TypeError:
                resolved_state = self.list_state(user_id=recipient_user_id)
        now = _utcnow()
        active: list[dict[str, Any]] = []
        for grant in resolved_state.get("receivedGrants", []):
            if grant.get("status") != "active":
                continue
            exp_raw = grant.get("expiresAt")
            if exp_raw:
                try:
                    if _parse_datetime(exp_raw, field_name="expiresAt") <= now:
                        continue
                except Exception:  # noqa: BLE001
                    pass
            active.append(
                {
                    "ownerDisplayName": str(grant.get("ownerDisplayName") or "Connection"),
                    "expiresAt": exp_raw,
                    "status": "active",
                }
            )
        result: dict[str, Any] = {"activeCount": len(active), "activeShares": active}
        if include_expired:
            bounded_days = max(1, min(int(days or 7), 30))
            cutoff = now - timedelta(days=bounded_days)
            expired_rows = self._execute_many(
                """
                SELECT
                  g.status,
                  g.created_at,
                  g.expires_at,
                  g.revoked_at,
                  COALESCE(
                    NULLIF(TRIM(aic.display_name), ''),
                    NULLIF(TRIM(aic.email), ''),
                    'Connection'
                  ) AS owner_label
                FROM one_location_share_grants g
                LEFT JOIN actor_identity_cache aic ON aic.user_id = g.owner_user_id
                WHERE g.recipient_user_id = :recipient_user_id
                  AND g.created_at >= :cutoff
                  AND (
                    g.status IN ('expired', 'revoked')
                    OR (g.status = 'active' AND g.expires_at IS NOT NULL AND g.expires_at <= NOW())
                  )
                ORDER BY g.created_at DESC
                LIMIT 30
                """,
                {"recipient_user_id": recipient_user_id, "cutoff": cutoff},
            )
            result["expiredWindowDays"] = bounded_days
            result["expiredCount"] = len(expired_rows)
            result["expiredShares"] = [
                {
                    "ownerDisplayName": str(r.get("owner_label") or "Connection"),
                    "status": "expired"
                    if str(r.get("status") or "") == "active"
                    else str(r.get("status") or "expired"),
                    "createdAt": _iso(r.get("created_at")),
                    "expiresAt": _iso(r.get("expires_at")),
                }
                for r in expired_rows
            ]
        return result

    def get_location_setup_status(self, *, owner_user_id: str) -> dict[str, Any]:
        """Read-only Location permission & availability diagnostic (LOC-076 / LOC-077)."""
        from hushh_mcp.services.one_location_account_settings_service import (
            OneLocationAccountSettingsService,
        )

        settings = OneLocationAccountSettingsService(self).get(user_id=owner_user_id)
        setup_required = (
            settings.sharing_state == "unset" or not settings.sharing_consent_accepted_at
        )
        unavailable_reason: str | None = None
        if setup_required:
            unavailable_reason = "setup_required"
        elif settings.sharing_state == "off":
            unavailable_reason = "sharing_off"
        elif settings.os_permission_reported == "denied":
            unavailable_reason = "device_permission_denied"
        elif settings.os_permission_reported in {"unknown", "prompt"}:
            unavailable_reason = "device_permission_unconfirmed"
        elif settings.is_paused:
            unavailable_reason = "updates_paused"
        return {
            "sharingState": settings.sharing_state,
            "precision": settings.precision,
            "consentAccepted": bool(settings.sharing_consent_accepted_at),
            "osPermissionReported": settings.os_permission_reported,
            "isPaused": settings.is_paused,
            "pausedUntil": settings.paused_until,
            "neverShareLocationHistory": settings.never_share_location_history,
            "setupRequired": setup_required,
            "available": unavailable_reason is None,
            "unavailableReason": unavailable_reason,
        }


_DEFAULT_LIVE_LOCATION_ACCOUNT_IDS = OneLocationAgentService._live_location_account_ids
_DEFAULT_ACTIVE_DIRECTORY_USER_IDS = OneLocationAgentService._active_directory_user_ids


def location_error_detail(exc: OneLocationAgentError) -> dict[str, str]:
    return {"code": exc.code, "message": exc.message}


_DB_UNAVAILABLE_HTTP_STATUS = 503
_DB_UNAVAILABLE_MESSAGE = "Location storage is temporarily unavailable. Try again shortly."
_DB_FAILED_MESSAGE = "Location request failed."


def database_error_detail(exc: DatabaseExecutionError) -> dict[str, str]:
    """Client-safe detail for a database failure.

    `exc.details` is `str(<the DBAPI error>)`, and SQLAlchemy appends the failing
    statement plus every bound value to that string (no engine here sets
    `hide_parameters`). Location binds phone numbers, display labels, invite
    tokens and coordinates, so the raw detail stays server-side: the caller gets
    the stable code and the static hint, which is all it can act on anyway.
    """
    code = getattr(exc, "code", "DATABASE_EXECUTION_ERROR")
    status_code = getattr(exc, "status_code", 500)
    logger.error(
        "one_location.database_error code=%s table=%s operation=%s",
        code,
        getattr(exc, "table_name", "unknown"),
        getattr(exc, "operation", "unknown"),
    )
    return {
        "code": code,
        "message": (
            _DB_UNAVAILABLE_MESSAGE
            if status_code == _DB_UNAVAILABLE_HTTP_STATUS
            else _DB_FAILED_MESSAGE
        ),
        "hint": getattr(exc, "hint", "") or "",
    }


__all__ = [
    "COORDINATE_METADATA_KEYS",
    "OneLocationAgentError",
    "OneLocationAgentService",
    "_contains_plaintext_location_key",
    "_json_param",
    "_mask_phone",
    "_redact_location_metadata",
    "_user_id",
    "database_error_detail",
    "location_error_detail",
]
