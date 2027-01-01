from __future__ import annotations

import hashlib
import time
from datetime import UTC, datetime, timedelta
from typing import Any

from hushh_mcp.services.desktop_push import MAX_TTL_SECONDS, DesktopPush

CONSENT_NOTIFICATION_CATEGORY = "CONSENT_REQUEST"
CONSENT_NOTIFICATION_ACTION_REVIEW = "CONSENT_REVIEW"
CONSENT_NOTIFICATION_ACTION_APPROVE = "CONSENT_APPROVE"
CONSENT_NOTIFICATION_ACTION_DENY = "CONSENT_DENY"
ONE_LOCATION_SMS_EMERGENCY_PROFILE = "one_location_sms_emergency"
ONE_LOCATION_SMS_EMERGENCY_CATEGORY = "ONE_LOCATION_SMS_EMERGENCY"
ONE_LOCATION_SMS_EMERGENCY_ANDROID_CHANNEL = "one_location_sms_emergency_v1"
ONE_LOCATION_SMS_EMERGENCY_IOS_SOUND = "one_location_sms_alarm.wav"
SYSTEM_ALERT_ANDROID_CHANNEL = "hushh_activity_alerts_v1"
DAILY_BRIEF_ANDROID_CHANNEL = "hushh_daily_briefs_v1"
PROACTIVE_COLLAPSE_TAG = "one-daily-pulse"
ONE_LOCATION_FEED_ONLY_TRANSPORT_TYPES: frozenset[str] = frozenset(
    {
        "location_share_revoked",
        "location_share_shortened",
        "location_share_duration_changed",
        "location_share_expired",
        "location_access_request_withdrawn",
    }
)
_TIME_SENSITIVE_TYPES: frozenset[str] = frozenset(
    {
        "consent_request",
        "location_access_request",
        "calendar.meeting_prep_15m",
    }
)
ALERT_PRESENTATION_DATA_KEYS: frozenset[str] = frozenset({"title", "body", "image"})


def _webpush_link(request_url: str) -> str | None:
    """Absolute HTTPS target for WebpushFCMOptions, or None when impossible.

    FCM rejects a non-HTTPS ``WebpushFCMOptions.link`` outright, and that
    rejection fails the whole ``messaging.send`` -- so a relative deep link
    (every caller passes one) silently killed the entire notification rather
    than just its click target. Callers keep passing app-relative paths, so
    resolve them against the configured frontend origin here, and drop
    fcm_options when the result still is not HTTPS (local http dev). The
    click target survives either way: WebpushNotification.data carries the
    same URL for the service worker to handle.
    """

    url = str(request_url or "").strip()
    if url.lower().startswith("https://"):
        return url
    if not url.startswith("/"):
        return None
    try:
        from hushh_mcp.services.consent_request_links import frontend_origin

        origin = str(frontend_origin() or "").strip().rstrip("/")
    except Exception:  # noqa: BLE001 - never let link resolution break a push
        return None
    if not origin.lower().startswith("https://"):
        return None
    return f"{origin}{url}"


def _is_one_location_sms_emergency(data: dict[str, str]) -> bool:
    profile = str(data.get("notification_profile") or "").strip().lower()
    category = str(data.get("notification_category") or "").strip().upper()
    share_kind = str(data.get("share_kind") or "").strip().lower()
    notification_type = str(data.get("type") or "").strip().lower()
    if profile == ONE_LOCATION_SMS_EMERGENCY_PROFILE:
        return True
    if category == ONE_LOCATION_SMS_EMERGENCY_CATEGORY:
        return True
    return share_kind == "sos" and notification_type == "location_share_created"


def _is_one_location_feed_only_transport(
    normalized_type: str,
) -> bool:
    # Ending location access must never create or acknowledge a recipient alarm.
    return normalized_type in ONE_LOCATION_FEED_ONLY_TRANSPORT_TYPES


def _presentation_data(
    data: dict[str, str],
    *,
    platform: str,
    sms_created: bool,
    show_alert: bool,
    alarm_version: int,
    title: str,
    body: str,
    feed_only: bool,
) -> tuple[dict[str, str], bool]:
    if feed_only:
        data = {
            key: value
            for key, value in data.items()
            if key.strip().lower() not in ALERT_PRESENTATION_DATA_KEYS
        }
    # Presentation is part of the transport contract, not something a client
    # should infer from missing title/body fields. In particular, consent
    # bookkeeping events are intentionally data-only and must never be turned
    # into a generic browser notification by a background service worker.
    message_data = {
        **data,
        "notification_presentation": "alert" if show_alert else "silent",
    }
    native_sms_alarm = platform == "android" and sms_created and show_alert and alarm_version == 1
    if native_sms_alarm:
        message_data.update(
            {"sms_alarm_version": "1", "notification_title": title, "notification_body": body}
        )
    return message_data, native_sms_alarm


def build_push_message(
    messaging: Any,
    *,
    token: str,
    platform: str,
    data: dict[str, str],
    title: str,
    body: str,
    request_url: str,
    notification_tag: str,
    show_alert: bool,
    sms_alarm_version: int = 0,
):
    normalized_platform = str(platform or "").strip().lower()
    normalized_type = str(data.get("type") or "").strip().lower()
    is_chat = normalized_type in {"direct_message", "location_circle_message"}
    is_chat_read = normalized_type in {"direct_message_read", "location_circle_chat_read"}
    is_location_publish = normalized_type == "location_publish_requested"
    is_proactive_brief = (
        str(data.get("proactive_brief") or "").strip().lower() == "true"
        or normalized_type.startswith(("habit.", "winback.", "checkpoint."))
        or notification_tag == PROACTIVE_COLLAPSE_TAG
    )
    try:
        chat_badge = (
            max(0, min(9999, int(data["chat_badge_count"]))) if is_chat or is_chat_read else None
        )
    except (KeyError, ValueError, TypeError):
        chat_badge = None
    try:
        explicit_badge = (
            max(0, min(9999, int(data["badge_count"])))
            if "badge_count" in data and data.get("badge_count") is not None
            else None
        )
    except (KeyError, ValueError, TypeError):
        explicit_badge = None
    expiry = int(data.get("chat_expires_at") or (int(time.time()) + 86400)) if is_chat else 0
    chat_ttl = max(0, min(86400, expiry - int(time.time())))
    is_sms_emergency = _is_one_location_sms_emergency(data)
    is_sms_created = is_sms_emergency and normalized_type == "location_share_created"
    sms_expiry = 0
    sms_expired = False
    if is_sms_created and data.get("expires_at"):
        try:
            deadline = datetime.fromisoformat(data["expires_at"].replace("Z", "+00:00"))
            if deadline.tzinfo is None:
                deadline = deadline.replace(tzinfo=UTC)
            sms_expiry = int(deadline.timestamp())
            sms_expired = sms_expiry <= int(time.time())
        except (ValueError, OverflowError, TypeError):
            sms_expired = True
    # Legacy undated alerts may deliver now but must never queue for weeks.
    sms_ttl = max(0, min(28 * 86400, sms_expiry - int(time.time())))
    alert_ttl = sms_ttl if is_sms_created else chat_ttl

    force_feed_only_transport = _is_one_location_feed_only_transport(
        normalized_type,
    )
    show_alert = bool(show_alert) and not force_feed_only_transport and not sms_expired
    message_data, native_sms_alarm = _presentation_data(
        data,
        platform=normalized_platform,
        sms_created=is_sms_created,
        show_alert=show_alert,
        alarm_version=sms_alarm_version,
        title=title,
        body=body,
        feed_only=force_feed_only_transport,
    )
    if normalized_platform == "desktop":
        return DesktopPush(
            token=token,
            slot=f"{normalized_type}:{notification_tag}",
            title=title,
            body=body,
            data={"notification_tag": notification_tag, **message_data},
            ttl_seconds=alert_ttl if is_chat or is_sms_created else MAX_TTL_SECONDS,
        )
    notification = messaging.Notification(title=title, body=body) if show_alert else None
    if native_sms_alarm:
        notification = None
    # Android chat is rendered by the native MessagingStyle service; automatic
    # FCM notification payloads bypass that service while the app is closed.
    if is_chat and (
        normalized_platform == "web"
        or normalized_platform == "android"
        and data.get("recipient_key_id")
    ):
        notification = None

    webpush = None
    webpush_link = _webpush_link(request_url)
    if normalized_platform == "web" and (show_alert or is_sms_created):
        webpush_notif = None
        if not is_chat and show_alert:
            notif_kwargs: dict[str, Any] = {
                "title": title,
                "body": body,
                "tag": notification_tag,
                "require_interaction": not is_proactive_brief,
                "data": {"url": request_url},
                "renotify": is_sms_emergency or is_proactive_brief,
                "silent": False,
                "vibrate": [240, 120, 240, 120, 520] if is_sms_emergency else None,
            }
            try:
                webpush_notif = messaging.WebpushNotification(
                    **notif_kwargs,
                    icon="/quiet-emoji-icon.png",
                    badge="/quiet-emoji-icon.png",
                )
            except TypeError:
                webpush_notif = messaging.WebpushNotification(**notif_kwargs)
        webpush = messaging.WebpushConfig(
            headers={
                "Urgency": "high",
                **({"TTL": str(alert_ttl)} if is_chat or is_sms_created else {}),
            },
            notification=webpush_notif,
            fcm_options=(
                messaging.WebpushFCMOptions(link=webpush_link)
                if webpush_link and not is_chat and show_alert
                else None
            ),
        )

    android = None
    if normalized_platform == "android" and is_chat_read:
        android = messaging.AndroidConfig(priority="high")
    if normalized_platform == "android" and is_location_publish:
        android = messaging.AndroidConfig(priority="high", ttl=timedelta(seconds=120))
    if normalized_platform == "android" and is_chat and data.get("recipient_key_id"):
        android = messaging.AndroidConfig(priority="high", ttl=timedelta(seconds=chat_ttl))
    if normalized_platform == "android" and (show_alert or is_sms_created):
        android_channel = (
            ONE_LOCATION_SMS_EMERGENCY_ANDROID_CHANNEL
            if is_sms_emergency
            else (
                DAILY_BRIEF_ANDROID_CHANNEL if is_proactive_brief else SYSTEM_ALERT_ANDROID_CHANNEL
            )
        )
        android = android or messaging.AndroidConfig(
            priority="high",
            ttl=timedelta(seconds=alert_ttl) if is_chat or is_sms_created else None,
            notification=messaging.AndroidNotification(
                title=title,
                body=body,
                channel_id=android_channel,
                tag=notification_tag,
                ticker="Emergency SMS alert" if is_sms_emergency else None,
                sound="default",
                priority="max" if is_sms_emergency else "high",
                visibility="public" if is_sms_emergency else None,
                vibrate_timings_millis=([0, 240, 120, 240, 120, 520] if is_sms_emergency else None),
            )
            if show_alert and not native_sms_alarm
            else None,
        )

    apns = None
    custom_category = str(data.get("notification_category") or "").strip() or None
    subagent_thread = str(data.get("subagent_key") or "").strip().lower()
    semantic_thread_id = (
        (data.get("conversation_id") or data.get("circle_id") or notification_tag)
        if is_chat
        else (
            PROACTIVE_COLLAPSE_TAG
            if is_proactive_brief
            else (f"one-{subagent_thread}" if subagent_thread else notification_tag)
        )
    )
    if normalized_platform == "ios" and show_alert:
        apns_headers: dict[str, str] = {
            "apns-push-type": "alert",
            "apns-priority": "10",
            **({"apns-expiration": str(sms_expiry)} if is_sms_created else {}),
            **(
                {
                    "apns-expiration": str(expiry),
                    "apns-collapse-id": hashlib.sha256(
                        str(data.get("message_id") or notification_tag).encode()
                    ).hexdigest(),
                }
                if is_chat
                else {}
            ),
            **(
                {"apns-collapse-id": PROACTIVE_COLLAPSE_TAG}
                if is_proactive_brief and notification_tag == PROACTIVE_COLLAPSE_TAG and not is_chat
                else {}
            ),
        }
        interruption_level = (
            "time-sensitive"
            if (is_sms_emergency or normalized_type in _TIME_SENSITIVE_TYPES)
            else "active"
        )
        resolved_category = (
            ONE_LOCATION_SMS_EMERGENCY_CATEGORY
            if is_sms_emergency
            else (
                CONSENT_NOTIFICATION_CATEGORY
                if normalized_type == "consent_request"
                else custom_category
            )
        )
        aps_kwargs: dict[str, Any] = {
            "alert": messaging.ApsAlert(title=title, body=body),
            "sound": (ONE_LOCATION_SMS_EMERGENCY_IOS_SOUND if is_sms_emergency else "default"),
            # Never clobber real iOS unread badges with hardcoded badge=1 on non-chat alerts.
            "badge": chat_badge if is_chat else explicit_badge,
            "mutable_content": True if is_chat or is_sms_created else None,
            "category": resolved_category,
            "thread_id": semantic_thread_id,
        }
        try:
            aps_obj = messaging.Aps(
                **aps_kwargs,
                custom_data={"interruption-level": interruption_level},
            )
        except TypeError:
            aps_obj = messaging.Aps(**aps_kwargs)
        apns = messaging.APNSConfig(
            headers=apns_headers,
            payload=messaging.APNSPayload(
                aps=aps_obj,
                **message_data,
            ),
        )
    elif normalized_platform == "ios":
        silent_aps_kwargs: dict[str, Any] = {
            "content_available": True,
            "badge": chat_badge,
            "thread_id": semantic_thread_id,
        }
        apns = messaging.APNSConfig(
            headers={
                "apns-push-type": "alert" if chat_badge is not None else "background",
                "apns-priority": "5",
                **({"apns-expiration": str(sms_expiry)} if is_sms_created else {}),
            },
            payload=messaging.APNSPayload(
                aps=messaging.Aps(**silent_aps_kwargs),
                **message_data,
            ),
        )

    return messaging.Message(
        token=token,
        data=message_data,
        notification=notification,
        webpush=webpush,
        apns=apns,
        android=android,
    )
