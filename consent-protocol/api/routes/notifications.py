"""
Push notification token registration for consent (FCM/APNs).

Stores device tokens so the notification worker can send push when consent
requests are created (WhatsApp-style delivery when app is closed).
"""

import base64
import logging
import re
from typing import Annotated, Literal, get_args
from uuid import UUID

from fastapi import APIRouter, Header, HTTPException, Request
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, ConfigDict, Field

from api.middlewares.rate_limit import limiter
from api.utils.firebase_auth import verify_firebase_bearer
from hushh_mcp.services import desktop_push
from hushh_mcp.services.omnichannel_notification_engine import (
    normalize_iana_timezone,
    record_push_notification_clicked,
    sync_device_timezone_sync,
)
from hushh_mcp.services.push_tokens_service import PushTokensService

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/notifications", tags=["Notifications"])

Platform = Literal["web", "ios", "android", "desktop"]


def _device_fields(body: dict) -> dict:
    fields: dict[str, str | int] = {}
    for key in ("device_id", "preview_key_id"):
        if body.get(key) is not None:
            try:
                fields[key] = str(UUID(body[key]))
            except (ValueError, TypeError, AttributeError):
                raise HTTPException(400, "Invalid notification device identity") from None
    public = body.get("preview_public_key")
    if bool(public) != bool(fields.get("preview_key_id")) or (
        public and not fields.get("device_id")
    ):
        raise HTTPException(400, "Preview key and device identity must be supplied together")
    if public:
        try:
            from cryptography.hazmat.primitives.asymmetric.ec import (
                SECP256R1,
                EllipticCurvePublicKey,
            )

            if not isinstance(public, str) or len(public) != 87:
                raise ValueError()
            raw = base64.urlsafe_b64decode(public + "=")
            if base64.urlsafe_b64encode(raw).decode().rstrip("=") != public:
                raise ValueError()
            EllipticCurvePublicKey.from_encoded_point(SECP256R1(), raw)
        except (ValueError, TypeError):
            raise HTTPException(400, "Invalid notification preview key") from None
        fields["preview_public_key"] = public
    alarm_version = body.get("sms_alarm_version", 0)
    if type(alarm_version) is not int or alarm_version not in (0, 1):
        raise HTTPException(400, "Invalid SMS alarm capability")
    if alarm_version:
        if (
            body.get("platform", "web") != "android"
            or not fields.get("device_id")
            or not fields.get("preview_key_id")
        ):
            raise HTTPException(
                400, "SMS alarm capability requires an Android installation identity"
            )
        fields["sms_alarm_version"] = alarm_version
    return fields


@router.post("/register")
async def register_push_token(request: Request):
    """
    Register FCM or APNs device token for the authenticated user.

    Call after login or when the user grants notification permission.
    One token per installation. Requires Firebase ID token.
    """
    auth_header = request.headers.get("Authorization")
    firebase_uid = await run_in_threadpool(verify_firebase_bearer, auth_header)

    try:
        body = await request.json()
    except Exception:
        raise HTTPException(status_code=400, detail="Invalid JSON body")

    if not isinstance(body, dict):
        raise HTTPException(400, "Invalid JSON body")
    user_id = body.get("user_id") or body.get("userId")
    token = body.get("token")
    platform = body.get("platform", "web")

    if (
        not isinstance(user_id, str)
        or not isinstance(token, str)
        or not token.strip()
        or len(token) > 4096
    ):
        raise HTTPException(
            status_code=400,
            detail="user_id and token are required",
        )
    if firebase_uid != user_id:
        raise HTTPException(
            status_code=403,
            detail="Cannot register token for another user",
        )
    if not isinstance(platform, str) or platform not in get_args(Platform):
        raise HTTPException(
            status_code=400,
            detail="platform must be one of: " + ", ".join(get_args(Platform)),
        )

    device_fields = _device_fields(body)
    if platform == "desktop" and (
        not re.fullmatch(r"desktop:[A-Za-z0-9_-]{43}", token.strip())
        or not device_fields.get("device_id")
    ):
        raise HTTPException(400, "Desktop registration requires its own token and device identity")
    raw_tz = body.get("time_zone") if body.get("time_zone") is not None else body.get("timeZone")
    normalized_tz = normalize_iana_timezone(raw_tz) if isinstance(raw_tz, str) else None
    if normalized_tz:
        device_fields["time_zone"] = normalized_tz
    try:
        service = PushTokensService()
        token_id = await run_in_threadpool(
            service.upsert_user_push_token,
            user_id=user_id,
            token=token.strip(),
            platform=platform,
            **device_fields,
        )
        if token_id is None:
            raise RuntimeError("Push registration was not persisted")
    except Exception as e:
        logger.error("Push token registration failed type=%s", type(e).__name__)
        raise HTTPException(status_code=500, detail="Failed to register token")

    if normalized_tz:
        try:
            await run_in_threadpool(sync_device_timezone_sync, user_id, normalized_tz)
        except Exception as tz_exc:  # noqa: BLE001
            logger.debug("push.device_timezone_sync_skipped error_type=%s", type(tz_exc).__name__)

    if device_fields.get("preview_key_id"):
        # Registration has committed. Repair only pending retries; a new key
        # never resurrects terminal work or invalidates an active lease.
        try:
            from hushh_mcp.services.chat_push_delivery import retry_registered_chat_pushes
            from hushh_mcp.services.circle_chat_notifications import wake_circle_chat_push_worker
            from hushh_mcp.services.direct_message_notifications import (
                wake_direct_message_push_worker,
            )

            if await run_in_threadpool(retry_registered_chat_pushes, user_id):
                wake_circle_chat_push_worker()
                wake_direct_message_push_worker()
        except Exception as exc:
            logger.warning(
                "chat_push.registration_recovery_failed error_type=%s", type(exc).__name__
            )

    logger.info("Push token registered platform=%s", platform)
    return {
        "ok": True,
        "user_id": user_id,
        "platform": platform,
        "id": token_id,
        **({"time_zone": normalized_tz} if normalized_tz else {}),
    }


@router.post("/clicked")
async def record_notification_clicked(request: Request):
    """Record Zero-PII push tap attribution and reset inactivity win-back state."""
    auth_header = request.headers.get("Authorization")
    firebase_uid = await run_in_threadpool(verify_firebase_bearer, auth_header)

    try:
        body = await request.json()
    except Exception:
        body = {}
    if not isinstance(body, dict):
        raise HTTPException(status_code=400, detail="Invalid JSON body")

    try:
        result = await record_push_notification_clicked(
            firebase_uid,
            delivery_id=body.get("delivery_id") or body.get("deliveryId"),
            outbox_id=body.get("outbox_id") or body.get("outboxId"),
            dedup_key=body.get("dedup_key") or body.get("dedupKey"),
            notification_type=body.get("notification_type")
            or body.get("notificationType")
            or body.get("type"),
            subagent_key=body.get("subagent_key") or body.get("subagentKey"),
            platform=body.get("platform"),
        )
    except PermissionError:
        raise HTTPException(status_code=403, detail="Account unavailable") from None
    except Exception as exc:
        logger.warning("push.click_attribution_failed error_type=%s", type(exc).__name__)
        return {"ok": True, "recorded": False}
    return result


@router.delete("/unregister")
async def unregister_push_token(request: Request):
    """
    Unregister all FCM tokens for the authenticated user (logout flow).

    If `platform` is provided in the body, only that platform's token is removed.
    Otherwise all tokens for the user are removed.
    """
    auth_header = request.headers.get("Authorization")
    firebase_uid = await run_in_threadpool(verify_firebase_bearer, auth_header)

    try:
        body = await request.json()
    except Exception:
        body = {}

    if not isinstance(body, dict):
        raise HTTPException(400, "Invalid JSON body")
    user_id = body.get("user_id") or body.get("userId") or firebase_uid
    platform = body.get("platform")

    if firebase_uid != user_id:
        raise HTTPException(
            status_code=403,
            detail="Cannot unregister tokens for another user",
        )

    if platform is not None and platform not in get_args(Platform):
        raise HTTPException(400, "Invalid notification platform")
    device_fields = _device_fields({"device_id": body.get("device_id")})
    try:
        service = PushTokensService()
        deleted = await run_in_threadpool(
            service.delete_user_push_tokens, user_id=user_id, platform=platform, **device_fields
        )
    except Exception as e:
        logger.error("Push token unregister failed type=%s", type(e).__name__)
        raise HTTPException(status_code=500, detail="Failed to unregister token(s)")

    logger.info(
        "Push token(s) unregistered for user=%s platform=%s deleted=%d", user_id, platform, deleted
    )
    return {"ok": True, "user_id": user_id, "deleted": deleted}


def _desktop_inbox_key(request: Request) -> str:
    # Per installation: every app reaches this route through the same web proxy.
    key: str = desktop_push.token_for_credential(request.headers.get("Authorization", ""))
    return key


class DesktopInboxRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    received: list[Annotated[int, Field(ge=1, le=2**63 - 1)]] = Field(
        default_factory=list, max_length=desktop_push.MAX_PENDING
    )


@router.post("/desktop/inbox")
@limiter.limit("120/minute", key_func=_desktop_inbox_key)
async def read_desktop_inbox(
    request: Request,
    body: DesktopInboxRequest,
    authorization: Annotated[str | None, Header()] = None,
):
    """Hand the desktop app its waiting notifications.

    The app may ask while no One page is open, so it uses the credential of its
    own registration instead of a Firebase token. It opens this inbox only.
    """
    match = re.fullmatch(r"Desktop ([A-Za-z0-9_-]{43})", authorization or "")
    if not match:
        raise HTTPException(401, "Desktop credential required")
    inbox = await run_in_threadpool(desktop_push.read_inbox, match[1], body.received)
    if inbox is None:
        raise HTTPException(401, "This desktop app is not registered")
    return inbox
