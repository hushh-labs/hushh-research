# api/routes/consent.py
"""
Consent management endpoints (pending, approve, deny, revoke, history, active).

NOTE: Uses dynamic attr.{domain}.* scopes instead of legacy vault wildcard scopes.
Legacy scopes are mapped to dynamic scopes for backward compatibility.

SECURITY: All consent management endpoints require VAULT_OWNER token authentication.
The consent page is vault-gated, so users must unlock their vault first.
This ensures consistent consent-first architecture throughout the system.
"""

import logging
import os
import re
import secrets
import time
from datetime import datetime, timezone
from typing import Any, Dict

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, ConfigDict, Field, ValidationError, model_validator
from sqlalchemy.exc import OperationalError as SqlalchemyOperationalError

from api.middleware import require_firebase_auth, require_vault_owner_token
from api.routes.consent_commerce_support import (
    commit_refreshed_export,
    is_developer_information_requester,
    paid_owner_approval,
)
from api.utils.firebase_auth import verify_firebase_bearer
from hushh_mcp.consent.connector_crypto_profiles import (
    X25519_AES256_GCM,
    get_connector_crypto_profile,
)
from hushh_mcp.consent.consent_schemas import ConsentExpiredError
from hushh_mcp.consent.export_envelope import (
    ConsentExportEnvelopeSubmissionV2,
    connector_key_fingerprint,
    enforce_raw_byte_limit,
    normalize_refresh_policy,
    scope_handle_for_machine_scope,
    validate_export_envelope_submission,
)
from hushh_mcp.consent.paid_admission import validate_free_grant_commit
from hushh_mcp.consent.pkm_scope_policy import (
    consent_token_scope_value,
    is_owner_item_grant_scope,
    is_private_pkm_export_scope,
)
from hushh_mcp.consent.scope_helpers import get_scope_description as get_dynamic_scope_description
from hushh_mcp.consent.scope_helpers import resolve_scope_to_enum
from hushh_mcp.consent.token import (
    issue_token,
    revoke_token,
    validate_owner_renewal_proof,
    validate_token_with_db,
)
from hushh_mcp.constants import ConsentScope
from hushh_mcp.services.actor_identity_service import ActorIdentityService
from hushh_mcp.services.consent_center_service import ConsentCenterService
from hushh_mcp.services.consent_commerce_ports import ConsentRequestNotPending, commit_free_event
from hushh_mcp.services.consent_db import ConsentDBService, VaultOwnerRenewalRejected
from hushh_mcp.services.consent_history_clear import save_cleared_at
from hushh_mcp.services.consent_lifecycle_service import (
    ConsentLifecycleError,
    ConsentLifecycleService,
    identifier_filter_kwargs,
    owned_consent_identifiers,
)
from hushh_mcp.services.environment_enrollment import stamp_environment_enrollment
from hushh_mcp.services.ria_iam_service import (
    IAMSchemaNotReadyError,
    RIAIAMPolicyError,
    RIAIAMService,
)
from hushh_mcp.services.trusted_device_service import (
    TrustedDeviceError,
    TrustedDeviceService,
    trusted_devices_enabled,
)

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/consent", tags=["Consent Management"])

# NOTE: Export data is now persisted to database via ConsentDBService.store_consent_export()
# The in-memory dict is kept as a fast cache but database is the source of truth
_consent_exports: Dict[str, Dict] = {}

# Consent tokens are valid for 24 hours.  Keep cache entries for the token
# lifetime plus a one-hour grace period, then drop them.  Without this bound,
# tokens that expire naturally (without explicit revocation) leave stale blobs
# in the process heap indefinitely.
_CONSENT_EXPORT_TTL_MS: int = 25 * 60 * 60 * 1000  # 24 h token lifetime + 1 h grace


def _evict_stale_consent_exports() -> int:
    """Remove entries whose token has certainly expired (created_at older than TTL).

    Caller does NOT need to hold any lock — dict mutation in CPython is protected
    by the GIL for single operations, and this sweep is only triggered from
    request-handling coroutines (one event-loop thread).

    Returns the number of entries evicted.
    """
    now_ms = int(time.time() * 1000)
    stale = [
        k
        for k, v in _consent_exports.items()
        if now_ms - int(v.get("created_at") or 0) >= _CONSENT_EXPORT_TTL_MS
    ]
    for k in stale:
        del _consent_exports[k]
    if stale:
        logger.debug(
            "consent_exports.ttl_eviction evicted=%s remaining=%s",
            len(stale),
            len(_consent_exports),
        )
    return len(stale)


_UUID_LIKE_PATTERN = re.compile(
    r"^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$",
    re.IGNORECASE,
)
_CONSENT_STORAGE_ERROR_PATTERNS = (
    "connection refused",
    "server closed the connection unexpectedly",
    "db operation failed",
    "timed out",
    "timeout",
)
_CONNECTOR_WRAPPING_ALG = X25519_AES256_GCM
_CONSENT_EXPORT_MAX_RAW_BYTES = max(
    1,
    min(
        int(os.getenv("HUSHH_CONSENT_EXPORT_MAX_RAW_BYTES", str(16 * 1024 * 1024))),
        64 * 1024 * 1024,
    ),
)


async def _owned_consent_identifiers(user_id: str) -> list[str]:
    return await owned_consent_identifiers(user_id)


def _identifier_filter_kwargs(user_id: str, identifiers: list[str]) -> dict[str, list[str]]:
    return identifier_filter_kwargs(user_id, identifiers)


def _clean_text(value: object | None) -> str:
    return str(value or "").strip()


def _require_non_empty_text(value: object | None, field_name: str) -> str:
    cleaned = _clean_text(value)
    if not cleaned:
        raise HTTPException(status_code=400, detail=f"{field_name} is required.")
    return cleaned


def _expected_connector_key_id(metadata: dict | None) -> str:
    return _clean_text((metadata or {}).get("connector_key_id"))


def _expected_connector_wrapping_alg(metadata: dict | None) -> str:
    return _clean_text((metadata or {}).get("connector_wrapping_alg")) or _CONNECTOR_WRAPPING_ALG


def _resolve_approval_expiry_hours(
    *,
    metadata: dict | None,
    requested_duration_hours: int | None,
    is_developer_request: bool,
) -> int:
    try:
        requested_expiry_hours = int((metadata or {}).get("expiry_hours", 24))
    except (TypeError, ValueError):
        requested_expiry_hours = 24
    expiry_hours = requested_expiry_hours
    if isinstance(requested_duration_hours, int) and requested_duration_hours > 0:
        max_duration_hours = requested_expiry_hours if is_developer_request else 24 * 365
        expiry_hours = min(requested_duration_hours, max_duration_hours)
    return expiry_hours


def _build_verified_wrapped_key_bundle(
    *,
    metadata: dict | None,
    wrapped_export_key: str | None,
    wrapped_key_iv: str | None,
    wrapped_key_tag: str | None,
    sender_public_key: str | None,
    wrapping_alg: str | None,
    connector_key_id: str | None,
) -> dict:
    wrapped_export_key = _require_non_empty_text(wrapped_export_key, "wrappedExportKey")
    wrapped_key_iv = _require_non_empty_text(wrapped_key_iv, "wrappedKeyIv")
    wrapped_key_tag = _require_non_empty_text(wrapped_key_tag, "wrappedKeyTag")
    sender_public_key = _require_non_empty_text(sender_public_key, "senderPublicKey")
    expected_key_id = _expected_connector_key_id(metadata)
    provided_key_id = _clean_text(connector_key_id)
    if expected_key_id and not provided_key_id:
        raise HTTPException(status_code=400, detail="Connector key id is required.")
    if expected_key_id and provided_key_id != expected_key_id:
        raise HTTPException(status_code=400, detail="Connector key id does not match request.")
    normalized_alg = _clean_text(wrapping_alg) or _expected_connector_wrapping_alg(metadata)
    expected_alg = _expected_connector_wrapping_alg(metadata)
    if normalized_alg != expected_alg:
        raise HTTPException(
            status_code=400,
            detail="Connector wrapping algorithm does not match request.",
        )
    try:
        profile = get_connector_crypto_profile(normalized_alg)
    except ValueError as exc:
        raise HTTPException(
            status_code=400,
            detail="Connector wrapping algorithm is not enabled.",
        ) from exc
    if profile.envelope_version != 2:
        raise HTTPException(
            status_code=400,
            detail="Connector wrapping algorithm does not match export envelope version.",
        )
    return {
        "wrapped_export_key": wrapped_export_key,
        "wrapped_key_iv": wrapped_key_iv,
        "wrapped_key_tag": wrapped_key_tag,
        "sender_public_key": sender_public_key,
        "wrapping_alg": normalized_alg,
        "connector_key_id": provided_key_id or expected_key_id or None,
    }


def _require_encrypted_export_payload(
    *,
    encrypted_data: object | None,
    encrypted_iv: object | None,
    encrypted_tag: object | None,
) -> tuple[str, str, str]:
    return (
        _require_non_empty_text(encrypted_data, "encryptedData"),
        _require_non_empty_text(encrypted_iv, "encryptedIv"),
        _require_non_empty_text(encrypted_tag, "encryptedTag"),
    )


def _is_consent_storage_unavailable(exc: Exception) -> bool:
    current: BaseException | None = exc
    seen: set[int] = set()
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        if current.__class__.__name__ == "DatabaseExecutionError":
            return True
        if isinstance(current, SqlalchemyOperationalError):
            return True
        if isinstance(current, (ConnectionError, OSError, TimeoutError)):
            return True
        message = str(current).strip().lower()
        if message and any(pattern in message for pattern in _CONSENT_STORAGE_ERROR_PATTERNS):
            return True
        current = current.__cause__ or current.__context__
    return False


def get_scope_description(scope: str) -> str:
    """
    Human-readable scope descriptions.

    Delegated to centralized dynamic scope resolution.
    """
    return get_dynamic_scope_description(scope)


def _looks_technical_requester_label(
    value: object | None, *, counterpart_id: str | None = None
) -> bool:
    normalized = str(value or "").strip()
    if not normalized:
        return True
    if counterpart_id and normalized == counterpart_id:
        return True
    if normalized.lower().startswith("ria:"):
        return True
    if _UUID_LIKE_PATTERN.match(normalized):
        return True
    return False


async def _hydrate_pending_requester_labels(pending_items: list[dict]) -> list[dict]:
    if not pending_items:
        return pending_items

    identity_ids: list[str] = []
    pending_identity_map: list[str | None] = []
    for item in pending_items:
        metadata = item.get("metadata")
        metadata = metadata if isinstance(metadata, dict) else {}
        agent_id = str(item.get("agent_id") or item.get("developer") or "").strip()
        counterpart_id = str(metadata.get("requester_entity_id") or "").strip() or None
        requester_actor_type = str(metadata.get("requester_actor_type") or "").strip().lower()
        identity_id: str | None = None
        if requester_actor_type == "ria" or agent_id.lower().startswith("ria:"):
            identity_id = counterpart_id
            if not identity_id and agent_id.lower().startswith("ria:"):
                identity_id = agent_id.split(":", 1)[1].strip() or None
        pending_identity_map.append(identity_id)
        if identity_id:
            identity_ids.append(identity_id)

    identities = await ActorIdentityService().ensure_many(identity_ids)

    for item, identity_id in zip(pending_items, pending_identity_map, strict=False):
        if not identity_id:
            continue
        identity = identities.get(identity_id) or {}
        display_name = str(identity.get("display_name") or "").strip()
        photo_url = str(identity.get("photo_url") or "").strip()
        current_label = str(item.get("requesterLabel") or "").strip()
        if display_name and _looks_technical_requester_label(
            current_label, counterpart_id=identity_id
        ):
            item["requesterLabel"] = display_name
        if photo_url and not str(item.get("requesterImageUrl") or "").strip():
            item["requesterImageUrl"] = photo_url
    return pending_items


# ============================================================================
# PENDING CONSENT MANAGEMENT
# ============================================================================


class CancelConsentRequest(BaseModel):
    userId: str = Field(min_length=1, max_length=128)
    requestId: str = Field(min_length=1, max_length=128)


class PendingConsentOpenedRequest(BaseModel):
    userId: str = Field(min_length=1, max_length=128)
    requestId: str | None = Field(default=None, max_length=128)
    bundleId: str | None = Field(default=None, max_length=128)
    openedVia: str | None = Field(default=None, max_length=64)


class GenericConsentRequestCreate(BaseModel):
    subject_user_id: str = Field(min_length=1, max_length=128)
    requester_actor_type: str = Field(default="ria", max_length=64)
    subject_actor_type: str = Field(default="investor", max_length=64)
    scope_template_id: str = Field(min_length=1, max_length=256)
    selected_scope: str | None = Field(default=None, max_length=256)
    duration_mode: str = Field(default="preset", max_length=64)
    duration_hours: int | None = Field(default=None, ge=1, le=8760)
    firm_id: str | None = Field(default=None, max_length=128)
    reason: str | None = Field(default=None, max_length=1000)


class RelationshipDisconnectRequest(BaseModel):
    investor_user_id: str | None = Field(default=None, max_length=128)
    ria_profile_id: str | None = Field(default=None, max_length=128)


class RefreshExportUploadRequest(BaseModel):
    userId: str = Field(min_length=1, max_length=128)
    jobClaimId: str = Field(min_length=32, max_length=64)
    expectedPriorRevision: int = Field(ge=1, le=10_000_000)
    encryptedData: str = Field(min_length=1, max_length=100_000_000)
    encryptedIv: str = Field(min_length=1, max_length=256)
    encryptedTag: str = Field(min_length=1, max_length=256)
    wrappedExportKey: str = Field(min_length=1, max_length=8192)
    wrappedKeyIv: str = Field(min_length=1, max_length=256)
    wrappedKeyTag: str = Field(min_length=1, max_length=256)
    senderPublicKey: str = Field(min_length=1, max_length=8192)
    wrappingAlg: str | None = Field(default=None, max_length=64)
    connectorKeyId: str | None = Field(default=None, max_length=128)
    sourceContentRevision: int | None = Field(default=None, ge=1)
    sourceManifestRevision: int | None = Field(default=None, ge=1)
    exportEnvelope: ConsentExportEnvelopeSubmissionV2


class RefreshExportFailureRequest(BaseModel):
    userId: str = Field(min_length=1, max_length=128)
    jobClaimId: str = Field(min_length=32, max_length=64)
    lastError: str | None = Field(default=None, max_length=2000)


@router.get("/pending")
async def get_pending_consents(
    userId: str = Query(..., min_length=1, max_length=128),
    token_data: dict = Depends(require_vault_owner_token),
):
    """
    Get all pending consent requests for a user.

    SECURITY: Requires VAULT_OWNER token. User can only view their own pending requests.
    """
    # Verify user is requesting their own data
    if token_data["user_id"] != userId:
        raise HTTPException(status_code=403, detail="User ID does not match authenticated user")

    service = ConsentDBService()
    try:
        owned_identifiers = await _owned_consent_identifiers(userId)
        pending_from_db = await service.get_pending_requests(
            userId,
            **_identifier_filter_kwargs(userId, owned_identifiers),
        )
        pending_from_db = await _hydrate_pending_requester_labels(pending_from_db)
        logger.info("consent.pending_fetched count=%s", len(pending_from_db))
        return {"pending": pending_from_db}
    except Exception as exc:
        if _is_consent_storage_unavailable(exc):
            logger.warning(
                "consent.pending_degraded user_id=%s reason=%s",
                userId,
                exc,
            )
            return {"pending": [], "degraded": True}
        raise


@router.get("/pending/lookup")
async def lookup_pending_consents(
    userId: str = Query(..., max_length=128),
    request_id: list[str] | None = Query(default=None),
    token_data: dict = Depends(require_vault_owner_token),
):
    """
    Resolve specific pending consent requests by canonical request id.

    This is intentionally uncached and request-id scoped so product surfaces that
    hold cross-links to consent requests do not reconstruct consent payloads from
    feature-local workflow state.
    """
    if token_data["user_id"] != userId:
        raise HTTPException(status_code=403, detail="User ID does not match authenticated user")

    request_ids = []
    seen: set[str] = set()
    for value in request_id or []:
        normalized = _clean_text(value)
        if not normalized or normalized in seen:
            continue
        if len(normalized) > 128:
            raise HTTPException(status_code=400, detail="request_id is too long.")
        seen.add(normalized)
        request_ids.append(normalized)

    if not request_ids:
        raise HTTPException(status_code=400, detail="At least one request_id is required.")
    if len(request_ids) > 25:
        raise HTTPException(status_code=400, detail="At most 25 request ids can be looked up.")

    service = ConsentDBService()
    owned_identifiers = await _owned_consent_identifiers(userId)
    items = []
    missing_request_ids = []
    for request_id_value in request_ids:
        pending = await service.get_pending_by_request_id(
            userId,
            request_id_value,
            **_identifier_filter_kwargs(userId, owned_identifiers),
        )
        if pending and not is_private_pkm_export_scope(str(pending.get("scope") or "")):
            items.append(pending)
        else:
            missing_request_ids.append(request_id_value)

    logger.info(
        "consent.pending_lookup user_id=%s requested=%s found=%s missing=%s",
        userId,
        len(request_ids),
        len(items),
        len(missing_request_ids),
    )
    return {"items": items, "missing_request_ids": missing_request_ids}


@router.post("/pending/opened")
async def mark_pending_consent_opened(
    body: PendingConsentOpenedRequest,
    token_data: dict = Depends(require_vault_owner_token),
):
    if token_data["user_id"] != body.userId:
        raise HTTPException(status_code=403, detail="User ID does not match authenticated user")

    service = ConsentDBService()
    owned_identifiers = await _owned_consent_identifiers(body.userId)
    opened = await service.mark_pending_request_opened(
        user_id=body.userId,
        request_id=body.requestId,
        bundle_id=body.bundleId,
        opened_via=body.openedVia,
        **_identifier_filter_kwargs(body.userId, owned_identifiers),
    )
    if opened is None:
        return {"ok": True, "acknowledged": False}
    return {"ok": True, "acknowledged": True, **opened}


class ConsentApprovalPayload(BaseModel):
    """Versioned, field-validated consent-approval request body.

    Field constraints and the agent_id/X-Client-Id identity check ensure
    callers supply well-formed, consistent data before any DB or token
    logic runs.  FastAPI returns 422 on field violations; the handler
    returns 403 on identity mismatch.

    agent_id
        Optional identifier the calling agent declares about itself.
        When present AND the ``X-Client-Id`` header is also present, the
        two values MUST match — a mismatch returns HTTP 403
        ``AGENT_ID_CLIENT_ID_MISMATCH`` before any further processing.

    Canonical surface: api.routes.consent — no separate validation service.
    Integrated by Abdul Gaffar — canonical field-level validation logic.
    """

    # Reject unknown fields with HTTP 422 rather than silently storing them.
    # extra="allow" let callers inject arbitrary keys into __pydantic_extra__,
    # which propagated to downstream DB writes and log entries (CWE-915 / DoS).
    model_config = ConfigDict(extra="forbid")

    modelProcessingAllowed: bool = Field(default=False, strict=True)

    version: int = Field(default=1, ge=1, le=2)

    userId: str = Field(..., min_length=1, max_length=128, pattern=r"^\S+$")
    requestId: str = Field(..., min_length=1, max_length=128, pattern=r"^\S+$")

    # Temporal expiry guard — rejects payloads whose approval window has closed.
    # Prevents stale consent replay.  Integrated by Abdul Gaffar — canonical
    # temporal-consent boundary (hushh_mcp/consent/consent_schemas.py).
    expiresAt: datetime | None = Field(
        default=None,
        description=(
            "UTC datetime after which this approval payload is rejected. "
            "Stale payloads are refused before any DB or token logic runs. "
            "[Temporal Governance by Abdul Gaffar]"
        ),
    )

    @model_validator(mode="after")
    def _check_not_expired(self) -> "ConsentApprovalPayload":
        if self.expiresAt is not None:
            dt = self.expiresAt
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            if datetime.now(timezone.utc) > dt:
                raise ConsentExpiredError(dt)
        return self

    agent_id: str | None = Field(
        default=None,
        min_length=1,
        max_length=256,
        pattern=r"^\S+$",
        description=(
            "Agent identifier declared by the caller. "
            "Must equal the X-Client-Id header when both are present."
        ),
    )

    encryptedData: str | None = Field(default=None, max_length=100_000_000)
    encryptedIv: str | None = Field(default=None, max_length=512)
    encryptedTag: str | None = Field(default=None, max_length=512)
    wrappedExportKey: str | None = Field(default=None, max_length=10_000_000)
    wrappedKeyIv: str | None = Field(default=None, max_length=512)
    wrappedKeyTag: str | None = Field(default=None, max_length=512)
    senderPublicKey: str | None = Field(default=None, max_length=4096)
    connectorPublicKey: str | None = Field(default=None, max_length=8192)
    wrappingAlg: str | None = Field(default=None, max_length=64)
    connectorKeyId: str | None = Field(default=None, max_length=256)
    durationHours: int | None = Field(default=None, ge=1, le=8760)
    sourceContentRevision: int | None = Field(default=None, ge=0)
    sourceManifestRevision: int | None = Field(default=None, ge=0)
    exportEnvelope: ConsentExportEnvelopeSubmissionV2 | None = None

    @model_validator(mode="before")
    @classmethod
    def _stamp_missing_version(cls, values: Any) -> Any:
        if isinstance(values, dict) and "version" not in values:
            values = {**values, "version": 1}
        return values


_CONSENT_BUNDLE_UUID_RE = re.compile(
    r"^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$",
    flags=re.IGNORECASE,
)


async def _notify_consent_approval_requester(
    *,
    subject_user_id: str,
    request_id: str,
    requested_scope: str,
    bundle_id: str,
    metadata: dict[str, Any] | None,
) -> None:
    """Emit feed event + Zero-PII push for non-bundle person-to-person consent approvals.

    UUID bundle approvals receive their Zero-PII push from ``consent_listener``
    (``information_request_updated``); non-bundle approvals emit a Zero-PII
    ``consent_granted`` push here with no plaintext ``scope_desc`` or raw ``user_id``.
    """
    from hushh_mcp.services.consent_db import resolve_approval_requester_notification_target_sync

    notification_target = await run_in_threadpool(
        resolve_approval_requester_notification_target_sync,
        bundle_id=bundle_id,
        metadata=metadata,
        subject_user_id=subject_user_id,
    )
    if not notification_target:
        return
    requester_user_id = notification_target["requester_user_id"]
    subject_display_name = notification_target["subject_display_name"]
    subject_person_ref = notification_target["subject_person_ref"]
    subject_photo_url = notification_target["subject_photo_url"]
    scope_desc = get_dynamic_scope_description(requested_scope) or requested_scope

    from hushh_mcp.services.feed_service import FeedService

    try:
        await run_in_threadpool(
            FeedService().record_event,
            user_id=requester_user_id,
            source_domain="consent",
            event_type="consent_granted",
            actor_label=subject_display_name,
            metadata={
                "person_ref": subject_person_ref,
                "display_name": subject_display_name,
                "counterpart_photo_url": subject_photo_url,
                "scope": requested_scope,
                "scope_description": scope_desc,
                "request_id": request_id,
                "bundle_id": bundle_id,
            },
            source_row_id=request_id,
        )
    except Exception as feed_exc:  # noqa: BLE001
        logger.warning("consent.approve.feed_event_failed error=%s", feed_exc)

    if not _CONSENT_BUNDLE_UUID_RE.fullmatch(bundle_id):
        from hushh_mcp.services.push_notifications import send_user_data_push

        deep_link = (
            f"/people/{subject_person_ref}?section=shared"
            if subject_person_ref
            else "/one/consent?tab=history"
        )
        await run_in_threadpool(
            send_user_data_push,
            requester_user_id,
            notification_type="consent_granted",
            title="Access request approved",
            body="Your access request was approved in One. Tap to view.",
            deep_link=deep_link,
            notification_tag=f"consent-granted:{request_id}",
            notification_category="CONSENT_GRANTED",
            data={
                "request_id": request_id,
                "subagent_key": "consent",
                **({"person_ref": subject_person_ref} if subject_person_ref else {}),
            },
            show_alert=True,
            include_user_id=False,
        )


_REQUEST_CLOSED = "This request is no longer pending."


@router.post("/pending/approve")
async def approve_consent(
    request: Request,
    token_data: dict = Depends(require_vault_owner_token),
    x_client_id: str | None = Header(None, alias="X-Client-Id"),
):
    """
    User approves a pending consent request (Zero-Knowledge).

    SECURITY: Requires VAULT_OWNER token. User can only approve their own consent requests.

    Browser sends encrypted export data (server never sees plaintext).
    For connector-backed approvals, the export key is wrapped to the connector public key
    and the backend never persists a plaintext decrypt key.
    """
    try:
        _body = ConsentApprovalPayload.model_validate(await request.json())
    except ValidationError as exc:
        raise HTTPException(status_code=422, detail=exc.errors(include_url=False))

    # Granular field-level validation: agent_id in payload must match
    # X-Client-Id header when both are supplied.  A mismatch indicates the
    # caller is misrepresenting its identity and is rejected before any
    # further auth or DB logic runs.
    # Integrated by Abdul Gaffar — canonical field-level validation logic.
    if _body.agent_id is not None and x_client_id is not None:
        if _body.agent_id != x_client_id:
            logger.warning(
                "consent.approve.agent_id_mismatch payload=%s header=%s",
                _body.agent_id,
                x_client_id,
            )
            raise HTTPException(
                status_code=403,
                detail={
                    "error_code": "AGENT_ID_CLIENT_ID_MISMATCH",
                    "message": (
                        "agent_id in payload does not match X-Client-Id header. "
                        "Ensure both values identify the same agent."
                    ),
                },
            )

    userId = _body.userId
    requestId = _body.requestId
    encryptedData = _body.encryptedData  # Base64 ciphertext
    encryptedIv = _body.encryptedIv  # Base64 IV
    encryptedTag = _body.encryptedTag  # Base64 auth tag
    wrappedExportKey = _body.wrappedExportKey
    wrappedKeyIv = _body.wrappedKeyIv
    wrappedKeyTag = _body.wrappedKeyTag
    senderPublicKey = _body.senderPublicKey
    wrappingAlg = _body.wrappingAlg
    connectorKeyId = _body.connectorKeyId
    requested_duration_hours = _body.durationHours
    source_content_revision = _body.sourceContentRevision
    source_manifest_revision = _body.sourceManifestRevision
    export_envelope = _body.exportEnvelope

    # Verify user is approving their own consent
    if token_data["user_id"] != userId:
        raise HTTPException(status_code=403, detail="User ID does not match authenticated user")

    from hushh_mcp.services.product_value_receipts import capture_value_epoch, record_owner_decision

    value_epoch = await capture_value_epoch(userId)
    logger.info("consent.approve_requested")
    logger.info("consent.approve_export_attached=%s", bool(encryptedData))

    # Get pending request from database
    service = ConsentDBService()
    owned_identifiers = await _owned_consent_identifiers(userId)
    pending_request = await service.get_pending_by_request_id(
        userId,
        requestId,
        **_identifier_filter_kwargs(userId, owned_identifiers),
    )

    if not pending_request:
        if requestId.startswith("one_person_") and await service.get_request_status(
            userId, requestId
        ):
            raise HTTPException(status_code=409, detail=_REQUEST_CLOSED)
        raise HTTPException(status_code=404, detail="Consent request not found")
    subject_user_id = str(pending_request.get("user_id") or userId).strip() or userId

    # Issue consent token - map scope to ConsentScope enum using centralized resolver
    requested_scope = pending_request["scope"]
    if is_private_pkm_export_scope(requested_scope) and not is_owner_item_grant_scope(
        requested_scope
    ):
        raise HTTPException(
            status_code=410,
            detail={
                "error_code": "SCOPE_RETIRED",
                "message": "This PKM scope is not externally shareable.",
            },
        )
    try:
        _consent_scope = resolve_scope_to_enum(requested_scope)
    except Exception as e:
        logger.error("consent.scope_resolution_failed scope=%r: %s", requested_scope, e)
        raise HTTPException(status_code=400, detail="Invalid consent scope")

    # Requester metadata never grants model-processing permission.
    from hushh_mcp.consent.model_processing import owner_model_processing

    raw_metadata = pending_request.get("metadata")
    metadata = dict(raw_metadata) if isinstance(raw_metadata, dict) else {}
    owner_item = is_owner_item_grant_scope(requested_scope)
    if owner_item:
        from hushh_mcp.services.owner_item_grants import OwnerItemGrantRefused, owner_item_binding

        try:
            binding = owner_item_binding(metadata, userId, requested_scope)
            if (
                pending_request["developer"] != metadata.get("recipient_agent_id", "agent_one")
                or _body.modelProcessingAllowed
                or source_content_revision != binding["source_content_revision"]
                or source_manifest_revision != binding["source_manifest_revision"]
            ):
                raise OwnerItemGrantRefused("OWNER_ITEM_AUTHORITY_REFUSED")
        except OwnerItemGrantRefused:
            raise HTTPException(
                403, detail={"error_code": "OWNER_ITEM_AUTHORITY_REFUSED"}
            ) from None
    metadata["model_processing"] = owner_model_processing(_body.modelProcessingAllowed)
    developer_label = (
        metadata.get("developer_app_display_name") if isinstance(metadata, dict) else None
    ) or pending_request["developer"]
    connector_public_key = (
        metadata.get("connector_public_key") if isinstance(metadata, dict) else None
    )
    is_developer_request = is_developer_information_requester(metadata, connector_public_key)
    is_developer_information_request = is_developer_request and requested_scope.startswith("attr.")
    expiry_hours = _resolve_approval_expiry_hours(
        metadata=metadata if isinstance(metadata, dict) else None,
        requested_duration_hours=requested_duration_hours,
        is_developer_request=is_developer_request,
    )

    paid_approval = (
        None
        if owner_item
        else await paid_owner_approval(
            subject_user_id,
            requestId,
            requested_scope,
            metadata,
            expiry_hours,
            model_processing_allowed=_body.modelProcessingAllowed,
        )
    )
    if paid_approval is not None:
        return paid_approval

    person_request = metadata.get("requester_actor_type") == "person" or pending_request[
        "developer"
    ].startswith("one_person:")
    existing_token = None
    if not owner_item and not person_request:
        existing_token = await service.find_covering_active_token(
            userId,
            agent_id=pending_request["developer"],
            requested_scope=requested_scope,
            **_identifier_filter_kwargs(userId, owned_identifiers),
        )
    if existing_token and is_developer_information_request:
        existing_export = await service.get_consent_export_metadata(
            str(existing_token.get("token_id") or "")
        )
        if not (
            isinstance(existing_export, dict) and existing_export.get("is_strict_zero_knowledge")
        ):
            logger.warning(
                "consent.token_reuse_skipped_missing_strict_export scope=%s token=%s",
                requested_scope,
                str(existing_token.get("token_id") or "")[:32],
            )
            existing_token = None
        elif existing_token.get("scope") != requested_scope:
            logger.info(
                "consent.token_reuse_skipped_developer_superset requested_scope=%s token_scope=%s",
                requested_scope,
                existing_token.get("scope"),
            )
            existing_token = None
        elif existing_export.get("refresh_status") != "current":
            logger.info(
                "consent.token_reuse_skipped_stale_export scope=%s token=%s",
                requested_scope,
                str(existing_token.get("token_id") or "")[:32],
            )
            existing_token = None
        elif requested_scope.startswith("attr.") and not isinstance(
            existing_export.get("source_content_revision"), int
        ):
            logger.info(
                "consent.token_reuse_skipped_missing_source_revision scope=%s token=%s",
                requested_scope,
                str(existing_token.get("token_id") or "")[:32],
            )
            existing_token = None
        elif _expected_connector_key_id(metadata) and existing_export.get(
            "connector_key_id"
        ) != _expected_connector_key_id(metadata):
            logger.warning(
                "consent.token_reuse_skipped_connector_key_mismatch scope=%s token=%s",
                requested_scope,
                str(existing_token.get("token_id") or "")[:32],
            )
            existing_token = None
        elif existing_export.get("connector_wrapping_alg") != _expected_connector_wrapping_alg(
            metadata
        ):
            logger.warning(
                "consent.token_reuse_skipped_connector_wrapping_mismatch scope=%s token=%s",
                requested_scope,
                str(existing_token.get("token_id") or "")[:32],
            )
            existing_token = None

    if existing_token:
        # IDEMPOTENT RETURN: Reuse existing token
        logger.info("consent.token_reused scope=%s", requested_scope)

        reuse_metadata = dict(metadata) if isinstance(metadata, dict) else {}
        reuse_metadata["reused_consent_token"] = True
        reuse_metadata["decision_owner_uid"] = userId
        try:
            for identifier in dict.fromkeys((subject_user_id, userId)):
                await service.insert_event(
                    user_id=identifier,
                    agent_id=pending_request["developer"],
                    scope=requested_scope,
                    action="CONSENT_GRANTED",
                    token_id=existing_token.get("token_id"),
                    request_id=requestId,
                    scope_description=get_scope_description(requested_scope),
                    expires_at=existing_token.get("expires_at"),
                    metadata=reuse_metadata,
                )
        except ConsentRequestNotPending as exc:
            raise HTTPException(status_code=409, detail=_REQUEST_CLOSED) from exc
        return {
            "status": "approved",
            "message": f"Consent granted to {developer_label} (Existing)",
            "consent_token": existing_token.get("token_id"),
            "expires_at": existing_token.get("expires_at"),
            "bundle_id": metadata.get("bundle_id"),
            "granted_scope": existing_token.get("scope"),
            "coverage_kind": "exact"
            if existing_token.get("scope") == requested_scope
            else "superset",
        }

    # SECURITY: Validate the export payload BEFORE issuing a token.  If we
    # issued the token first and a validation or storage step then raised an
    # HTTP exception, a cryptographically valid token would already exist but
    # would have no DB audit record and no way to revoke it.  All validation
    # must complete successfully before any token string is materialised.

    # Build the wrapped key bundle (validation-only, no side effects yet)
    wrapped_key_bundle = None
    if connector_public_key:
        wrapped_key_bundle = _build_verified_wrapped_key_bundle(
            metadata=metadata,
            wrapped_export_key=wrappedExportKey,
            wrapped_key_iv=wrappedKeyIv,
            wrapped_key_tag=wrappedKeyTag,
            sender_public_key=senderPublicKey,
            wrapping_alg=wrappingAlg,
            connector_key_id=connectorKeyId,
        )
    elif is_developer_information_request and encryptedData:
        raise HTTPException(
            status_code=400,
            detail="Developer consent approvals must include a connector-backed wrapped export key bundle.",
        )

    if is_developer_information_request and not encryptedData:
        raise HTTPException(
            status_code=400,
            detail="Developer consent approvals must include an encrypted export payload.",
        )

    encrypted_export_payload = None
    if is_developer_information_request:
        encrypted_export_payload = _require_encrypted_export_payload(
            encrypted_data=encryptedData,
            encrypted_iv=encryptedIv,
            encrypted_tag=encryptedTag,
        )

    exact_expires_at_ms: int | None = None
    if is_developer_information_request:
        if export_envelope is None:
            raise HTTPException(
                status_code=400,
                detail={
                    "error_code": "EXPORT_ENVELOPE_V2_REQUIRED",
                    "message": "Encrypted attr.* approvals require ConsentExportEnvelopeV2.",
                },
            )
        metadata_map = metadata if isinstance(metadata, dict) else {}
        expected_app_id = str(metadata_map.get("developer_app_id") or "").strip()
        expected_scope_handle = str(metadata_map.get("scope_handle") or "").strip() or (
            scope_handle_for_machine_scope(userId, requested_scope)
        )
        try:
            expected_fingerprint = connector_key_fingerprint(str(connector_public_key or ""))
            if str(metadata_map.get("recipient_key_fingerprint") or "").strip() not in {
                "",
                expected_fingerprint,
            }:
                raise ValueError("pending_request_recipient_fingerprint_mismatch")
            validate_export_envelope_submission(
                envelope=export_envelope,
                encrypted_data=str(encryptedData or ""),
                expected_app_id=expected_app_id,
                expected_grant_id=requestId,
                expected_revision=1,
                expected_scope=requested_scope,
                expected_scope_handle=expected_scope_handle,
                expected_recipient_fingerprint=expected_fingerprint,
            )
            enforce_raw_byte_limit(
                export_envelope.ciphertext_bytes,
                _CONSENT_EXPORT_MAX_RAW_BYTES,
            )
        except HTTPException:
            raise
        except ValueError as exc:
            if str(exc) == "PAYLOAD_TOO_LARGE":
                raise HTTPException(
                    status_code=413,
                    detail={
                        "error_code": "PAYLOAD_TOO_LARGE",
                        "message": "Encrypted export exceeds the server-advertised raw-byte maximum.",
                        "maximum_raw_bytes": _CONSENT_EXPORT_MAX_RAW_BYTES,
                    },
                ) from exc
            raise HTTPException(
                status_code=400,
                detail={
                    "error_code": "INVALID_EXPORT_AAD",
                    "message": "The encrypted export envelope does not match this consent grant.",
                },
            ) from exc

        now_ms = int(time.time() * 1000)
        exact_expires_at_ms = export_envelope.aad.expires_at_ms
        expected_expires_at_ms = now_ms + (expiry_hours * 60 * 60 * 1000)
        if abs(exact_expires_at_ms - expected_expires_at_ms) > 5 * 60 * 1000:
            raise HTTPException(
                status_code=400,
                detail={
                    "error_code": "INVALID_EXPORT_EXPIRY",
                    "message": "The export expiry does not match the duration shown for approval.",
                },
            )

    if person_request and not (export_envelope and wrapped_key_bundle and encryptedData):
        raise HTTPException(
            status_code=400, detail="A sealed copy is required to share this information."
        )

    # All validation passed - now safe to issue the token.  Scope is passed as
    # the original string (not the enum) so that 'attr.financial.*' is preserved
    # verbatim in the signed payload rather than being collapsed to 'pkm.read'.
    try:
        token = issue_token(
            user_id=userId,
            # Keep agent_id aligned with consent_audit so DB revocation checks are
            # deterministic across Cloud Run instances.
            agent_id=pending_request["developer"],
            scope=requested_scope,
            expires_in_ms=expiry_hours * 60 * 60 * 1000,
            expires_at_ms=exact_expires_at_ms,
        )
    except ValueError as exc:
        # A stale or structurally invalid catalog entry must not turn approval
        # into an opaque server error. Discovery filters these entries, but the
        # mutation boundary remains defensive for old pending requests and
        # concurrent catalog changes.
        logger.warning("consent.scope_not_requestable_on_approval: %s", type(exc).__name__)
        raise HTTPException(
            status_code=422,
            detail={
                "error_code": "SCOPE_NOT_REQUESTABLE",
                "message": "This information is no longer requestable. Refresh and try again.",
            },
        ) from exc

    grant = {
        "user_id": subject_user_id,
        "agent_id": pending_request["developer"],
        "scope": requested_scope,
        "action": "CONSENT_GRANTED",
        "token_id": token.token,
        "request_id": requestId,
        "expires_at": token.expires_at,
        "metadata": {
            **metadata,
            "approved_duration_hours": expiry_hours,
            "decision_owner_uid": userId,
            "owner_decision": "approve",
        },
    }
    if encryptedData and wrapped_key_bundle:
        payload_data, payload_iv, payload_tag = encrypted_export_payload or (
            _clean_text(encryptedData),
            _clean_text(encryptedIv),
            _clean_text(encryptedTag),
        )
        export = dict(
            consent_token=token.token,
            user_id=subject_user_id if person_request else userId,
            encrypted_data=payload_data,
            iv=payload_iv,
            tag=payload_tag,
            export_key=None,
            wrapped_key_bundle=wrapped_key_bundle,
            scope=pending_request["scope"],
            expires_at_ms=token.expires_at,
            source_content_revision=source_content_revision
            if isinstance(source_content_revision, int)
            else None,
            source_manifest_revision=source_manifest_revision
            if isinstance(source_manifest_revision, int)
            else None,
            refresh_status="current",
            refresh_policy=normalize_refresh_policy(
                (metadata if isinstance(metadata, dict) else {}).get("refresh_policy")
            ),
            export_id=export_envelope.export_id if export_envelope else None,
            envelope_version=2 if export_envelope else 1,
            grant_id=requestId if export_envelope else None,
            app_id=(
                str((metadata if isinstance(metadata, dict) else {}).get("developer_app_id") or "")
                or None
            ),
            scope_handle=export_envelope.aad.scope_handle if export_envelope else None,
            recipient_key_fingerprint=(
                export_envelope.aad.recipient_key_fingerprint if export_envelope else None
            ),
            payload_algorithm=(
                export_envelope.aad.payload_algorithm if export_envelope else "AES-256-GCM"
            ),
            envelope_aad=export_envelope.aad.model_dump(mode="json") if export_envelope else None,
            envelope_aad_sha256=export_envelope.aad_sha256 if export_envelope else None,
            ciphertext_sha256=export_envelope.ciphertext_sha256 if export_envelope else None,
            ciphertext_bytes=export_envelope.ciphertext_bytes if export_envelope else None,
        )
        if person_request:
            try:
                await commit_free_event(service, grant, validate_free_grant_commit, export=export)
            except ConsentRequestNotPending as exc:
                raise HTTPException(status_code=409, detail=_REQUEST_CLOSED) from exc
        elif not await service.store_consent_export(**export):
            raise HTTPException(status_code=500, detail="Failed to store encrypted consent export")

    if encryptedData and wrapped_key_bundle and not person_request:
        _evict_stale_consent_exports()
        _consent_exports[token.token] = {
            "encrypted_data": payload_data,
            "iv": payload_iv,
            "tag": payload_tag,
            "wrapped_key_bundle": wrapped_key_bundle,
            "connector_key_id": wrapped_key_bundle.get("connector_key_id"),
            "connector_wrapping_alg": wrapped_key_bundle.get("wrapping_alg"),
            "scope": pending_request["scope"],
            "export_revision": 1,
            "export_generated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "refresh_status": "current",
            "refresh_policy": normalize_refresh_policy(
                (metadata if isinstance(metadata, dict) else {}).get("refresh_policy")
            ),
            "export_id": export_envelope.export_id if export_envelope else None,
            "envelope_version": 2 if export_envelope else 1,
            "grant_id": requestId if export_envelope else None,
            "app_id": (
                str((metadata if isinstance(metadata, dict) else {}).get("developer_app_id") or "")
                or None
            ),
            "scope_handle": export_envelope.aad.scope_handle if export_envelope else None,
            "recipient_key_fingerprint": (
                export_envelope.aad.recipient_key_fingerprint if export_envelope else None
            ),
            "payload_algorithm": (
                export_envelope.aad.payload_algorithm if export_envelope else "AES-256-GCM"
            ),
            "envelope_aad": export_envelope.aad.model_dump(mode="json")
            if export_envelope
            else None,
            "envelope_aad_sha256": export_envelope.aad_sha256 if export_envelope else None,
            "ciphertext_sha256": export_envelope.ciphertext_sha256 if export_envelope else None,
            "ciphertext_bytes": export_envelope.ciphertext_bytes if export_envelope else None,
            "is_strict_zero_knowledge": True,
            "created_at": int(time.time() * 1000),
        }
        logger.info("   Stored encrypted export for token (DB + cache)")

    if not person_request:
        try:
            for identifier in dict.fromkeys((subject_user_id, userId)):
                await service.insert_event(**{**grant, "user_id": identifier})
        except ConsentRequestNotPending as exc:
            if encryptedData and wrapped_key_bundle:
                _consent_exports.pop(token.token, None)
                await service.delete_consent_export(token.token)
            raise HTTPException(status_code=409, detail=_REQUEST_CLOSED) from exc
    logger.info("consent.granted_event_saved")
    await record_owner_decision(
        user_id=userId, request_id=requestId, generation=value_epoch, decision="approve"
    )

    superseded_scopes: list[str] = []
    superseded_tokens = await service.get_superseded_active_tokens(
        userId,
        agent_id=pending_request["developer"],
        requested_scope=requested_scope,
        **_identifier_filter_kwargs(userId, owned_identifiers),
    )
    for index, superseded_token in enumerate(superseded_tokens):
        superseded_scope = str(superseded_token.get("scope") or "").strip()
        superseded_token_id = str(superseded_token.get("token_id") or "").strip()
        if not superseded_scope or not superseded_token_id:
            continue

        revoke_token(superseded_token_id)
        await service.delete_consent_export(superseded_token_id)
        _consent_exports.pop(superseded_token_id, None)

        superseded_metadata = {
            "superseded_by_broader_scope": True,
            "superseded_by_request_id": requestId,
            "superseded_by_scope": requested_scope,
            "superseded_by_token_id": token.token,
        }
        await service.insert_event(
            user_id=str(superseded_token.get("user_id") or subject_user_id),
            agent_id=pending_request["developer"],
            scope=superseded_scope,
            action="REVOKED",
            token_id=f"REVOKED_SUPERSEDED_{int(time.time() * 1000)}_{index}",
            request_id=superseded_token.get("request_id"),
            metadata=superseded_metadata,
        )
        superseded_scopes.append(superseded_scope)

    if superseded_scopes:
        logger.info(
            "consent.superseded_narrower_tokens scope=%s superseded_scopes=%s",
            requested_scope,
            superseded_scopes,
        )

    # Notify requester via feed and push notification if this was a person-to-person request
    bundle_id = str(metadata.get("bundle_id") or "").strip() if isinstance(metadata, dict) else ""
    try:
        await _notify_consent_approval_requester(
            subject_user_id=userId,
            request_id=requestId,
            requested_scope=requested_scope,
            bundle_id=bundle_id,
            metadata=metadata if isinstance(metadata, dict) else None,
        )
    except Exception as exc:  # noqa: BLE001
        logger.warning("consent.approve.notification_dispatch_failed error=%s", exc)

    return {
        "status": "approved",
        "message": f"Consent granted to {developer_label}",
        "consent_token": token.token,
        "expires_at": token.expires_at,
        "bundle_id": metadata.get("bundle_id"),
        "granted_scope": requested_scope,
        "coverage_kind": "exact",
        "superseded_scopes": superseded_scopes,
    }


@router.post("/pending/deny")
async def deny_consent(
    userId: str = Query(..., min_length=1, max_length=128),
    requestId: str = Query(..., min_length=1, max_length=128),
    token_data: dict = Depends(require_vault_owner_token),
):
    """
    User denies a pending consent request.

    SECURITY: Requires VAULT_OWNER token. User can only deny their own consent requests.
    """
    # Verify user is denying their own consent
    if token_data["user_id"] != userId:
        raise HTTPException(status_code=403, detail="User ID does not match authenticated user")

    logger.info("consent.deny_requested")
    try:
        return await ConsentLifecycleService(
            consent_db=ConsentDBService(), identifiers_resolver=_owned_consent_identifiers
        ).deny_pending_request(userId, requestId)
    except ConsentRequestNotPending as exc:
        raise HTTPException(status_code=409, detail=_REQUEST_CLOSED) from exc
    except ConsentLifecycleError as exc:
        detail = "Consent request not found" if exc.status_code == 404 else exc.message
        raise HTTPException(status_code=exc.status_code, detail=detail) from exc


@router.post("/cancel")
async def cancel_consent(
    payload: CancelConsentRequest,
    token_data: dict = Depends(require_vault_owner_token),
):
    """
    Cancel a pending consent request.

    SECURITY: Requires VAULT_OWNER token. User can only cancel their own consent requests.

    Implementation: insert a terminal audit action so the request no longer
    appears as pending (pending = latest action == REQUESTED).
    """
    # Verify user is cancelling their own consent
    if token_data["user_id"] != payload.userId:
        raise HTTPException(status_code=403, detail="User ID does not match authenticated user")

    logger.info("consent.cancel_requested")

    service = ConsentDBService()
    owned_identifiers = await _owned_consent_identifiers(payload.userId)
    pending_request = await service.get_pending_by_request_id(
        payload.userId,
        payload.requestId,
        **_identifier_filter_kwargs(payload.userId, owned_identifiers),
    )
    if not pending_request:
        raise HTTPException(status_code=404, detail="Consent request not found")
    subject_user_id = (
        str(pending_request.get("user_id") or payload.userId).strip() or payload.userId
    )

    try:
        await service.insert_event(
            user_id=subject_user_id,
            agent_id=pending_request["developer"],
            scope=pending_request["scope"],
            action="CANCELLED",
            request_id=payload.requestId,
            scope_description=pending_request.get("scope_description"),
        )
    except ConsentRequestNotPending as exc:
        raise HTTPException(status_code=409, detail=_REQUEST_CLOSED) from exc
    return {"status": "cancelled", "requestId": payload.requestId}


@router.get("/center")
async def get_consent_center(firebase_uid: str = Depends(require_firebase_auth)):
    service = ConsentCenterService()
    return await service.get_center(firebase_uid)


@router.get("/center/summary")
async def get_consent_center_summary(
    actor: str | None = Query(default=None, max_length=50),
    mode: str = Query(default="consents", max_length=50),
    firebase_uid: str = Depends(require_firebase_auth),
):
    service = ConsentCenterService(read_only=True, hide_cleared_history=True)
    return await service.get_center_summary(firebase_uid, actor=actor, mode=mode)


@router.get("/center/source-fence")
async def get_consent_source_fence(firebase_uid: str = Depends(require_firebase_auth)):
    try:
        fence = await ConsentCenterService(require_complete=True).source_fence(firebase_uid)
    except Exception:
        raise HTTPException(
            status_code=503, detail="Consent source inventory unavailable"
        ) from None
    from fastapi.responses import JSONResponse

    return JSONResponse(
        {"user_id": firebase_uid, "fence": fence}, headers={"Cache-Control": "private, no-store"}
    )


@router.get("/center/list")
async def get_consent_center_list(
    actor: str | None = Query(default=None, max_length=50),
    surface: str = Query(default="pending", max_length=50),
    mode: str = Query(default="consents", max_length=50),
    q: str | None = Query(default=None, max_length=200),
    top: int | None = Query(default=None, ge=1, le=10),
    page: int = Query(default=1, ge=1, le=1_000),
    limit: int = Query(default=20, ge=1, le=100),
    request_view: str = Query(default="received", pattern="^(received|sent)$"),
    source_read: bool = Query(default=False),
    firebase_uid: str = Depends(require_firebase_auth),
):
    service = (
        ConsentCenterService(require_complete=True)
        if source_read
        else ConsentCenterService(hide_cleared_history=True)
    )
    return await service.list_center(
        firebase_uid,
        actor=actor,
        surface=surface,
        mode=mode,
        query=q,
        top=top,
        page=page,
        limit=limit,
        request_view=request_view,
    )


@router.post("/history/clear")
async def clear_consent_history(firebase_uid: str = Depends(require_firebase_auth)):
    """Hide the signed-in owner's finished History entries. No record is deleted."""
    try:
        cleared_at = await run_in_threadpool(save_cleared_at, firebase_uid)
    except Exception as exc:
        logger.warning("consent.history_clear_failed type=%s", type(exc).__name__)
        raise HTTPException(status_code=503, detail="History could not be cleared") from None
    return {"cleared_at": cleared_at}


@router.get("/requests/outgoing")
async def get_outgoing_requests(firebase_uid: str = Depends(require_firebase_auth)):
    service = ConsentCenterService()
    return {"items": await service.list_outgoing_requests(firebase_uid)}


@router.post("/requests")
async def create_generic_consent_request(
    payload: GenericConsentRequestCreate,
    firebase_uid: str = Depends(require_firebase_auth),
):
    # If the requester is an RIA, enforce verification before allowing
    # consent requests to investors (mirrors the gate on POST /api/ria/requests).
    if payload.requester_actor_type == "ria":
        service = RIAIAMService()
        try:
            await service.require_ria_verified(firebase_uid)
        except IAMSchemaNotReadyError as exc:
            raise HTTPException(status_code=503, detail="Verification service unavailable") from exc
        except RIAIAMPolicyError as exc:
            raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc

    try:
        return await RIAIAMService().create_ria_consent_request(
            firebase_uid,
            subject_user_id=payload.subject_user_id,
            requester_actor_type=payload.requester_actor_type,
            subject_actor_type=payload.subject_actor_type,
            scope_template_id=payload.scope_template_id,
            selected_scope=payload.selected_scope,
            duration_mode=payload.duration_mode,
            duration_hours=payload.duration_hours,
            firm_id=payload.firm_id,
            reason=payload.reason,
        )
    except RIAIAMPolicyError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc


@router.post("/owner-items/requests")
async def create_owner_item_consent_request(
    request: Request,
    token_data: dict = Depends(require_vault_owner_token),
):
    """Start an exact owner-reviewed item grant; approval remains separate."""
    from hushh_mcp.services.owner_item_grants import (
        OwnerItemGrantRefused,
        OwnerItemRequest,
        create_owner_item_request,
    )

    try:
        payload = OwnerItemRequest.model_validate(await request.json())
    except (ValueError, TypeError):
        # Unexpected fields must not echo an accidentally pasted secret.
        raise HTTPException(422, detail={"error_code": "OWNER_ITEM_REQUEST_INVALID"}) from None
    try:
        return await create_owner_item_request(str(token_data["user_id"]), payload)
    except OwnerItemGrantRefused:
        raise HTTPException(409, detail={"error_code": "OWNER_ITEM_REQUEST_REFUSED"}) from None


@router.get("/handshake/history")
async def get_handshake_history(
    counterpart_id: str = Query(..., min_length=1, max_length=128),
    actor: str = Query(default="investor", max_length=50),
    page: int = Query(default=1, ge=1, le=1_000),
    limit: int = Query(default=50, ge=1, le=200),
    firebase_uid: str = Depends(require_firebase_auth),
):
    """Consent handshake timeline between the caller and a counterpart."""
    service = ConsentCenterService()
    return await service.get_handshake_history(
        firebase_uid,
        counterpart_id=counterpart_id,
        actor=actor,
        page=page,
        limit=limit,
    )


@router.post("/relationships/disconnect")
async def disconnect_relationship(
    payload: RelationshipDisconnectRequest,
    firebase_uid: str = Depends(require_firebase_auth),
):
    try:
        return await RIAIAMService().disconnect_relationship(
            firebase_uid,
            investor_user_id=payload.investor_user_id,
            ria_profile_id=payload.ria_profile_id,
        )
    except RIAIAMPolicyError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc


async def _issue_or_reuse_vault_owner_token(
    *, user_id: str, agent_id: str = "self", expires_in_ms: int = 7 * 24 * 60 * 60 * 1000
) -> dict[str, Any]:
    now_ms = int(time.time() * 1000)
    service = ConsentDBService()
    if agent_id == "self" or agent_id.startswith("device:"):
        # Unlocking here is what makes a person discoverable in THIS environment.
        await stamp_environment_enrollment(user_id)
    # Browser/web unlocks ('self') must receive session-distinct grants so
    # passphrase rotation (CASA AL2 2.2.2) can revoke other browser sessions
    # without sharing one token across browsers. Trusted devices already carry
    # unique per-device agent_ids ('device:<id>').
    if agent_id != "self":
        active_tokens = await service.get_active_internal_tokens(
            user_id,
            agent_id=agent_id,
            scope=ConsentScope.VAULT_OWNER.value,
        )
        for token_row in active_tokens:
            expires_at = int(token_row.get("expires_at") or 0)
            if expires_at <= now_ms + min(60 * 60 * 1000, expires_in_ms // 4):
                continue
            candidate_token = str(token_row.get("token_id") or "")
            if not candidate_token:
                continue
            is_valid, _reason, payload = await validate_token_with_db(
                candidate_token, ConsentScope.VAULT_OWNER
            )
            if is_valid and payload:
                return {
                    "token": candidate_token,
                    "expiresAt": expires_at,
                    "scope": ConsentScope.VAULT_OWNER.value,
                }

    effective_ttl_ms = expires_in_ms
    if agent_id == "self" and expires_in_ms > 10_000:
        # Bounded sub-10s jitter guarantees distinct signed token strings even
        # when two browsers unlock within the same millisecond, without ever
        # exceeding the configured TTL.
        effective_ttl_ms = expires_in_ms - secrets.randbelow(10_000)

    token_obj = issue_token(
        user_id=user_id,
        agent_id=agent_id,
        scope=ConsentScope.VAULT_OWNER,
        expires_in_ms=effective_ttl_ms,
    )
    await service.insert_internal_event(
        user_id=user_id,
        agent_id=agent_id,
        scope=ConsentScope.VAULT_OWNER.value,
        action="CONSENT_GRANTED",
        token_id=token_obj.token,
        expires_at=token_obj.expires_at,
        scope_description=(
            "Trusted device vault owner session"
            if agent_id.startswith("device:")
            else "Vault owner session"
        ),
    )
    return {
        "token": token_obj.token,
        "expiresAt": token_obj.expires_at,
        "scope": ConsentScope.VAULT_OWNER.value,
    }


class TrustedDeviceVaultOwnerRequest(BaseModel):
    user_id: str = Field(min_length=1, max_length=128)
    device_id: str = Field(min_length=20, max_length=128)
    challenge_id: str = Field(min_length=20, max_length=128)
    nonce: str = Field(min_length=20, max_length=256)
    signature: str = Field(min_length=40, max_length=2048)


@router.post("/vault-owner-token/device")
async def issue_trusted_device_vault_owner_token(
    payload: TrustedDeviceVaultOwnerRequest,
    firebase_uid: str = Depends(require_firebase_auth),
):
    """Issue a short-lived owner capability after device proof-of-possession."""
    if not trusted_devices_enabled():
        raise HTTPException(status_code=404, detail="Trusted-device authorization is disabled")
    if firebase_uid != payload.user_id:
        raise HTTPException(status_code=403, detail="Cannot access another user's vault")
    try:
        await run_in_threadpool(
            TrustedDeviceService().verify_challenge,
            user_id=firebase_uid,
            device_id=payload.device_id,
            challenge_id=payload.challenge_id,
            nonce=payload.nonce,
            signature_b64=payload.signature,
        )
    except TrustedDeviceError as exc:
        raise HTTPException(
            status_code=exc.status_code,
            detail={"code": exc.code, "message": exc.message},
        ) from exc
    result = await _issue_or_reuse_vault_owner_token(
        user_id=firebase_uid,
        agent_id=f"device:{payload.device_id}",
        expires_in_ms=24 * 60 * 60 * 1000,
    )
    still_active = await run_in_threadpool(
        TrustedDeviceService().is_active_device,
        user_id=firebase_uid,
        device_id=payload.device_id,
    )
    if not still_active:
        # Close the race where revocation lands after proof verification but
        # before capability persistence. If revocation lands after this check,
        # the revocation route sees the already-persisted token and revokes it.
        revoke_token(result["token"])
        await ConsentDBService().insert_internal_event(
            user_id=firebase_uid,
            agent_id=f"device:{payload.device_id}",
            scope=ConsentScope.VAULT_OWNER.value,
            action="REVOKED",
            token_id=result["token"],
            metadata={"reason": "trusted_device_revoked_during_issuance"},
        )
        raise HTTPException(
            status_code=403,
            detail={
                "code": "TRUSTED_DEVICE_NOT_ACTIVE",
                "message": "The trusted device is not active.",
            },
        )
    await run_in_threadpool(
        TrustedDeviceService().audit_event,
        user_id=firebase_uid,
        device_id=payload.device_id,
        event_type="owner_capability_issued",
        metadata={"expires_at": result["expiresAt"], "scope": result["scope"]},
    )
    logger.info("trusted_device.vault_owner_issued")
    return result


@router.post("/vault-owner-token")
async def issue_vault_owner_token(request: Request):
    """
    Issue VAULT_OWNER consent token for authenticated user.

    This is the master token that grants vault owners full access
    to their own encrypted data. Issued after passphrase verification.

    Security:
    - Requires Firebase ID token verification
    - Only issued to the user for their own vault
    - 24-hour expiry (renewable)
    - Logged to the internal access ledger

    CONSENT-FIRST ARCHITECTURE:
    - Vault owners use this token instead of bypassing authentication
    - Maintains protocol integrity (no auth bypasses)
    - All access logged for compliance
    """
    try:
        auth_header = request.headers.get("Authorization")
        if not auth_header or not auth_header.startswith("Bearer "):
            raise HTTPException(
                status_code=401, detail="Missing Authorization header with Firebase ID token"
            )
        from api.utils.vault_owner_request import read_owner_request

        body, user_id = await read_owner_request(request)

        firebase_uid = await run_in_threadpool(
            verify_firebase_bearer, auth_header, require_independent_signin=True
        )

        # Ensure user is requesting token for their own vault
        if firebase_uid != user_id:
            raise HTTPException(
                status_code=403, detail="Cannot issue VAULT_OWNER token for another user"
            )

        if "renewalOfToken" in body:
            prior_token = body["renewalOfToken"]
            if not isinstance(prior_token, str) or not prior_token or len(prior_token) > 8192:
                raise HTTPException(status_code=400, detail="Invalid renewalOfToken")
            valid, _, _ = validate_owner_renewal_proof(prior_token, user_id)
            if not valid:
                raise HTTPException(
                    status_code=403,
                    detail={
                        "code": "AUTH_VAULT_OWNER_INVALID",
                        "message": "Vault owner renewal proof is invalid.",
                    },
                )
            try:
                result = await ConsentDBService().renew_vault_owner_token(user_id, prior_token)
                result = {**result, "renewalValidated": True}
            except VaultOwnerRenewalRejected as exc:
                raise HTTPException(
                    status_code=403,
                    detail={
                        "code": "AUTH_VAULT_OWNER_INVALID",
                        "message": "Vault owner session was revoked. Unlock again to continue.",
                    },
                ) from exc
            except Exception as exc:
                logger.warning("vault_owner.renewal_unavailable")
                raise HTTPException(
                    status_code=503,
                    detail={
                        "code": "AUTH_ACCOUNT_STATUS_UNAVAILABLE",
                        "message": "Vault session renewal is temporarily unavailable.",
                    },
                    headers={"Cache-Control": "no-store", "Retry-After": "30"},
                ) from exc
        else:
            result = await _issue_or_reuse_vault_owner_token(user_id=user_id)
        logger.info("vault_owner.token_issued_or_reused")
        return result

    except HTTPException:
        raise
    except Exception:
        logger.exception("vault_owner.issue_failed")
        raise HTTPException(status_code=500, detail="Failed to issue vault owner token")


@router.post("/revoke")
async def revoke_consent(
    request: Request,
    token_data: dict = Depends(require_vault_owner_token),
):
    """
    User revokes an active consent token.

    SECURITY: Requires VAULT_OWNER token. User can only revoke their own consent.
    This removes access for the app that was previously granted consent.
    For VAULT_OWNER tokens, this effectively locks the vault.
    """
    try:
        body = await request.json()
        userId = body.get("userId")
        scope = body.get("scope")
        request_id_filter = str(body.get("requestId") or "").strip() or None

        if not userId or not scope:
            raise HTTPException(status_code=400, detail="userId and scope are required")

        # Verify user is revoking their own consent
        if token_data["user_id"] != userId:
            raise HTTPException(status_code=403, detail="User ID does not match authenticated user")

        logger.info("consent.revoke_requested scope=%s", scope)
        try:
            result = await ConsentLifecycleService(
                consent_db=ConsentDBService(), identifiers_resolver=_owned_consent_identifiers
            ).revoke_active_grant(
                userId,
                scope=scope,
                request_id=request_id_filter,
                export_cache=_consent_exports,
            )
        except ConsentLifecycleError as exc:
            # The stable code lets the app tell "no live grant matched" apart
            # from a missing route or proxy, which also answers 404.
            raise HTTPException(
                status_code=exc.status_code,
                detail={"code": exc.code, "message": exc.message},
            ) from exc
        # Return special flag for VAULT_OWNER revocation so client knows to lock vault
        return {
            "status": result["status"],
            "message": result["message"],
            "lockVault": result["lockVault"],  # Signal client to lock vault
        }

    except HTTPException:
        raise
    except Exception as e:
        logger.error("consent.revoke_failed: %s", type(e).__name__)
        logger.exception("consent.revoke_failed_trace")
        raise HTTPException(status_code=500, detail="Internal error")


@router.get("/data")
async def get_consent_export_data(
    request: Request,
):
    """
    Retrieve encrypted export data for a consent token (Zero-Knowledge).

    MCP calls this with a valid consent token.
    Returns encrypted data + wrapped export key bundle for client-side decryption.
    Server NEVER sees plaintext and only returns wrapped-key export packages.

    Person grants are available only through the signed-in requester's bundle.
    """
    authorization = str(request.headers.get("authorization") or "").strip()
    bearer_token = (
        authorization.removeprefix("Bearer ").strip()
        if authorization.lower().startswith("bearer ")
        else ""
    )
    consent_token = bearer_token
    if not consent_token:
        raise HTTPException(
            status_code=401,
            detail="Missing consent token",
            headers={"WWW-Authenticate": "Bearer"},
        )

    logger.info("consent.export_requested token_transport=bearer")

    # Validate the consent token — DB-backed revocation check.
    valid, reason, token_obj = await validate_token_with_db(consent_token)
    if not valid:
        logger.warning("consent.export_invalid_token reason=%s", reason)
        if reason == "SCOPE_RETIRED":
            raise HTTPException(
                status_code=410,
                detail={
                    "error_code": "SCOPE_RETIRED",
                    "message": "This export is no longer available.",
                },
            )
        raise HTTPException(
            status_code=401,
            detail="Invalid token",
            headers={"WWW-Authenticate": "Bearer"},
        )
    if str(getattr(token_obj, "agent_id", "")).startswith("one_person:"):
        raise HTTPException(status_code=403, detail="Open this information from your request.")
    if token_obj is not None and is_private_pkm_export_scope(consent_token_scope_value(token_obj)):
        raise HTTPException(
            status_code=410,
            detail={
                "error_code": "SCOPE_RETIRED",
                "message": "This export is no longer available.",
            },
        )

    # Database is the only freshness and authorization source. Process-local
    # cache entries cannot suppress pending/failed refresh state across workers.
    service = ConsentDBService()
    export_data = await service.get_consent_export(consent_token)

    if not export_data:
        logger.warning("No active export data found for token")
        raise HTTPException(status_code=404, detail="No export data for this token")
    if is_private_pkm_export_scope(str(export_data.get("scope") or "")):
        raise HTTPException(
            status_code=410,
            detail={
                "error_code": "SCOPE_RETIRED",
                "message": "This export is no longer available.",
            },
        )
    if not export_data.get("is_strict_zero_knowledge"):
        raise HTTPException(
            status_code=410,
            detail="Legacy plaintext export format is no longer supported. Request consent again.",
        )

    refresh_status = str(export_data.get("refresh_status") or "current")
    if refresh_status != "current":
        error_code = {
            "refresh_pending": "EXPORT_REFRESH_PENDING",
            "refresh_failed": "EXPORT_REFRESH_FAILED",
            "scope_retired": "SCOPE_RETIRED",
            "key_rebind_required": "CONNECTOR_KEY_REBIND_REQUIRED",
        }.get(refresh_status, "EXPORT_NOT_CURRENT")
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": error_code,
                "message": "The current encrypted export is not available for retrieval.",
            },
        )

    logger.info("consent.export_served_from_db")

    return {
        "status": "success",
        "encrypted_data": export_data["encrypted_data"],
        "iv": export_data["iv"],
        "tag": export_data["tag"],
        "wrapped_key_bundle": export_data.get("wrapped_key_bundle"),
        "scope": export_data["scope"],
        "export_revision": export_data.get("export_revision"),
        "export_generated_at": export_data.get("export_generated_at"),
        "export_refresh_status": export_data.get("refresh_status"),
        "export_envelope": {
            "version": export_data.get("envelope_version"),
            "export_id": export_data.get("export_id"),
            "aad": export_data.get("envelope_aad"),
            "aad_sha256": export_data.get("envelope_aad_sha256"),
            "ciphertext_sha256": export_data.get("ciphertext_sha256"),
            "ciphertext_bytes": export_data.get("ciphertext_bytes"),
        },
    }


@router.get("/export-refresh/jobs")
async def list_export_refresh_jobs(
    userId: str = Query(..., max_length=128),
    token_data: dict = Depends(require_vault_owner_token),
):
    if token_data["user_id"] != userId:
        raise HTTPException(status_code=403, detail="User ID does not match authenticated user")

    service = ConsentDBService()
    try:
        jobs = await service.claim_consent_export_refresh_jobs(userId)
    except Exception as exc:
        logger.warning("consent.export_refresh.claim_failed: %s", exc)
        raise HTTPException(
            status_code=503,
            detail={
                "error_code": "EXPORT_REFRESH_CLAIM_UNAVAILABLE",
                "message": "Refresh work could not be claimed safely. Try again after unlock.",
            },
        ) from exc
    active_tokens = await service.get_active_tokens(userId)
    active_by_token = {
        str(token.get("token_id") or "").strip(): token
        for token in active_tokens
        if str(token.get("token_id") or "").strip()
    }

    payload = []
    for job in jobs:
        consent_token = str(job.get("consent_token") or "").strip()
        active = active_by_token.get(consent_token)
        if not active:
            continue
        if is_private_pkm_export_scope(str(active.get("scope") or job.get("granted_scope") or "")):
            continue
        metadata = active.get("metadata") if isinstance(active.get("metadata"), dict) else {}
        export_metadata_raw = await service.get_consent_export_metadata(consent_token)
        export_metadata = export_metadata_raw if isinstance(export_metadata_raw, dict) else {}
        connector_public_key = str(metadata.get("connector_public_key") or "").strip()
        if not connector_public_key:
            continue
        if (
            export_metadata.get("refresh_policy") != "continuous_until_expiry"
            or int(export_metadata.get("envelope_version") or 1) != 2
        ):
            continue
        payload.append(
            {
                "jobClaimId": str(job.get("claim_id") or ""),
                "grantedScope": active.get("scope") or job.get("granted_scope"),
                "connectorPublicKey": connector_public_key,
                "connectorKeyId": metadata.get("connector_key_id")
                or export_metadata.get("connector_key_id"),
                "connectorWrappingAlg": metadata.get("connector_wrapping_alg")
                or export_metadata.get("connector_wrapping_alg")
                or "X25519-AES256-GCM",
                "status": job.get("status"),
                "triggerDomain": job.get("trigger_domain"),
                "triggerPaths": job.get("trigger_paths") or [],
                "requestedAt": job.get("requested_at"),
                "attemptCount": job.get("attempt_count"),
                "lastError": job.get("last_error"),
                "exportRevision": export_metadata.get("export_revision"),
                "exportRefreshStatus": export_metadata.get("refresh_status"),
                "exportId": export_metadata.get("export_id"),
                "grantId": export_metadata.get("grant_id"),
                "appId": export_metadata.get("app_id"),
                "scopeHandle": export_metadata.get("scope_handle"),
                "recipientKeyFingerprint": export_metadata.get("recipient_key_fingerprint"),
                "expiresAtMs": active.get("expires_at"),
                "refreshPolicy": export_metadata.get("refresh_policy"),
            }
        )

    return {"jobs": payload}


@router.post("/export-refresh/upload")
async def upload_refreshed_export(
    request: RefreshExportUploadRequest,
    token_data: dict = Depends(require_vault_owner_token),
):
    if token_data["user_id"] != request.userId:
        raise HTTPException(status_code=403, detail="User ID does not match authenticated user")

    service = ConsentDBService()
    job = await service.get_claimed_consent_export_refresh_job(
        user_id=request.userId,
        claim_id=request.jobClaimId,
    )
    if not job:
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "EXPORT_REFRESH_CLAIM_INVALID",
                "message": "The refresh lease expired or belongs to another session.",
            },
        )
    consent_token = str(job.get("consent_token") or "").strip()
    valid, reason, token_obj = await validate_token_with_db(consent_token)
    if not valid or token_obj is None:
        logger.warning("consent.export_refresh.token_invalid reason=%s", reason)
        if reason == "SCOPE_RETIRED":
            raise HTTPException(
                status_code=410,
                detail={
                    "error_code": "SCOPE_RETIRED",
                    "message": "This export cannot be refreshed.",
                },
            )
        raise HTTPException(
            status_code=401,
            detail="Invalid or expired consent token",
            headers={"WWW-Authenticate": "Bearer"},
        )
    if is_private_pkm_export_scope(consent_token_scope_value(token_obj)):
        raise HTTPException(
            status_code=410,
            detail={"error_code": "SCOPE_RETIRED", "message": "This export cannot be refreshed."},
        )
    if str(token_obj.user_id) != request.userId:
        raise HTTPException(status_code=403, detail="Consent token user mismatch")

    if is_owner_item_grant_scope(consent_token_scope_value(token_obj)):
        # The previous source is necessarily stale while a refresh is pending.
        # Only bounded internal metadata may bypass that freshness check; token,
        # exact owner-item lineage and current recipient remain mandatory.
        existing_export = await service.get_consent_export_metadata(
            consent_token, _include_grant_metadata=True
        )
    else:
        existing_export = await service.get_consent_export(consent_token)
    if not existing_export:
        raise HTTPException(status_code=404, detail="Consent export no longer exists")
    if is_private_pkm_export_scope(str(existing_export.get("scope") or "")):
        raise HTTPException(
            status_code=410,
            detail={"error_code": "SCOPE_RETIRED", "message": "This export cannot be refreshed."},
        )
    if existing_export.get("refresh_policy") != "continuous_until_expiry":
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "SNAPSHOT_EXPORT_IMMUTABLE",
                "message": "Snapshot grants cannot be refreshed.",
            },
        )
    if existing_export.get("refresh_status") != "refresh_pending":
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "EXPORT_REFRESH_NOT_PENDING",
                "message": "This export is not awaiting a new revision.",
            },
        )
    granted_scope = (
        (
            str(existing_export.get("scope") or "").strip()
            if isinstance(existing_export, dict)
            else ""
        )
        or token_obj.scope_str
        or token_obj.scope.value
    )
    prior_revision = int(existing_export.get("export_revision") or 1)
    if (
        request.expectedPriorRevision != prior_revision
        or int(job.get("expected_export_revision") or 0) != prior_revision
    ):
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "EXPORT_REVISION_CONFLICT",
                "message": "The export advanced while this refresh was being prepared.",
            },
        )
    export_revision = prior_revision + 1
    existing_metadata = {
        "connector_key_id": existing_export.get("connector_key_id") if existing_export else None,
        "connector_wrapping_alg": existing_export.get("connector_wrapping_alg")
        if existing_export
        else None,
    }
    wrapped_key_bundle = _build_verified_wrapped_key_bundle(
        metadata=existing_metadata,
        wrapped_export_key=request.wrappedExportKey,
        wrapped_key_iv=request.wrappedKeyIv,
        wrapped_key_tag=request.wrappedKeyTag,
        sender_public_key=request.senderPublicKey,
        wrapping_alg=request.wrappingAlg,
        connector_key_id=request.connectorKeyId,
    )
    try:
        validate_export_envelope_submission(
            envelope=request.exportEnvelope,
            encrypted_data=request.encryptedData,
            expected_app_id=str(existing_export.get("app_id") or ""),
            expected_grant_id=str(existing_export.get("grant_id") or ""),
            expected_revision=export_revision,
            expected_scope=granted_scope,
            expected_scope_handle=str(existing_export.get("scope_handle") or ""),
            expected_recipient_fingerprint=str(
                existing_export.get("recipient_key_fingerprint") or ""
            ),
            expected_expires_at_ms=token_obj.expires_at,
            expected_export_id=str(existing_export.get("export_id") or ""),
        )
        enforce_raw_byte_limit(
            request.exportEnvelope.ciphertext_bytes,
            _CONSENT_EXPORT_MAX_RAW_BYTES,
        )
    except HTTPException:
        raise
    except ValueError as exc:
        if str(exc) == "PAYLOAD_TOO_LARGE":
            raise HTTPException(
                status_code=413,
                detail={
                    "error_code": "PAYLOAD_TOO_LARGE",
                    "message": "Encrypted export exceeds the server-advertised raw-byte maximum.",
                    "maximum_raw_bytes": _CONSENT_EXPORT_MAX_RAW_BYTES,
                },
            ) from exc
        raise HTTPException(
            status_code=400,
            detail={
                "error_code": "INVALID_EXPORT_AAD",
                "message": "The refreshed export envelope does not match the active grant.",
            },
        ) from exc

    stored = await commit_refreshed_export(
        service, request, prior_revision, wrapped_key_bundle, existing_export
    )
    if not stored:
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "EXPORT_REFRESH_CONFLICT",
                "message": "The refresh lease or expected revision changed before commit.",
            },
        )

    _consent_exports.pop(consent_token, None)
    return {
        "success": True,
        "exportRevision": export_revision,
    }


@router.post("/export-refresh/fail")
async def fail_export_refresh(
    request: RefreshExportFailureRequest,
    token_data: dict = Depends(require_vault_owner_token),
):
    if token_data["user_id"] != request.userId:
        raise HTTPException(status_code=403, detail="User ID does not match authenticated user")

    service = ConsentDBService()
    updated = await service.fail_consent_export_refresh_job(
        user_id=request.userId,
        claim_id=request.jobClaimId,
        last_error=request.lastError,
    )
    if not updated:
        raise HTTPException(
            status_code=409,
            detail={
                "error_code": "EXPORT_REFRESH_CLAIM_INVALID",
                "message": "The refresh lease expired or belongs to another user.",
            },
        )
    return {"success": True}


@router.get("/receipts/verify")
async def verify_consent_receipt_chain(
    firebase_uid: str = Depends(require_firebase_auth),
    ledger: str = Query("consent", pattern="^(consent|internal)$"),
    expected_head_seq: int | None = Query(None, ge=0),
    expected_head_hash: str | None = Query(None, max_length=64),
) -> Dict[str, Any]:
    """Verify the owner's tamper-evident audit chain, and say which key vouched.

    WHY THIS ROUTE EXISTS. The chain shipped with `verify_chain` reachable from
    nothing: no route, no worker, no script. A tamper-evident ledger nobody can
    verify proves exactly as much as no ledger at all, and it looks healthier
    while doing it. The Fabric sibling has had `GET /fabric/receipts/verify`
    since it shipped; this is the same shape for the consent chain.

    THE OWNER IS THE VERIFIER. The chain covers what was done to THIS person's
    permissions, so the subject is taken from the authenticated identity and is
    not a parameter. Nobody can ask about anybody else's ledger here.

    HEAD ANCHORING. A prev_hash walk proves every surviving link and nothing about
    links that no longer exist, so a wiped chain verifies perfectly. The client
    pins the last head it saw and passes it back; a head that regressed or diverged
    fails closed.

    `ledger=internal` is the agent's own operations, kept as a separate sequence
    so the head an owner pins does not advance on every turn.
    """
    from hushh_mcp.services.consent_audit_chain_service import (
        get_consent_audit_chain_service,
    )

    return await get_consent_audit_chain_service().verify_chain(
        firebase_uid,
        expected_head_seq=expected_head_seq,
        expected_head_hash=expected_head_hash,
        ledger=ledger,
    )


# Expose _consent_exports for other modules that need it
def get_consent_exports() -> Dict[str, Dict]:
    """Get the consent exports dictionary (for cross-module access)."""
    return _consent_exports
