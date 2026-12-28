# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Unified 24/7/366 Agent Event Umbrella combining push delivery and MicroVM wakes.

One always-on multi-tenant control-plane dispatcher sits in front of every
external signal aimed at a hussh One user: incoming open-ended requests,
counter-offers, escrow settlements, delivered answers, scheduled recurring
tasks, circle events, and connector webhooks.

Each event declares an explicit ``WakePolicy`` so users get a responsive
24/7/366 personal agent at strict scale-to-zero unit economics:

* ``notify_only``: emits an uncapped, zero-PII transactional push notification
  (and relies on hub Feed / Consent Center state + live SSE) while keeping the
  owner's personal MicroVM hibernated at 0 CPU and 0 LLM tokens.
* ``wake_fast``: routes through ``pod_wake_coalescer`` with 0s debounce (for
  scheduled tasks, urgent VIP events, circle requests, or an explicit owner tap
  on "Check with One") and optionally dispatches a zero-PII push.
* ``wake_batch``: coalesces connector webhook bursts over a 15-minute quiet
  window (honoring quiet hours and per-owner daily wake caps).
"""

from __future__ import annotations

import logging
from dataclasses import dataclass
from typing import Any, Literal, Mapping

from hushh_mcp.services.pod_wake_coalescer import (
    FORBIDDEN_CONTENT_KEYS,
    ZeroContentWakeCoalescer,
)
from hushh_mcp.services.push_notifications import send_user_data_push

logger = logging.getLogger(__name__)

WakePolicy = Literal["notify_only", "wake_fast", "wake_batch"]


@dataclass(frozen=True, slots=True)
class EventPolicySpec:
    event_type: str
    wake_policy: WakePolicy
    wake_channel: str | None = None
    push_category: str = "CONSENT_REQUEST"
    default_title: str = "hussh One"
    default_body: str = "You have a new update in One."
    deep_link_template: str = "/one/consent?tab=requests"


EVENT_WAKE_POLICIES: Mapping[str, EventPolicySpec] = {
    "answer_request_received": EventPolicySpec(
        event_type="answer_request_received",
        wake_policy="notify_only",
        push_category="CONSENT_REQUEST",
        default_title="Someone asked you a question",
        default_body="Tap to review the request and decide if you'll reply.",
        deep_link_template="/one/consent?tab=requests&answerRequestId={resource_id}",
    ),
    "answer_request_counter_offer": EventPolicySpec(
        event_type="answer_request_counter_offer",
        wake_policy="notify_only",
        push_category="CONSENT_REQUEST",
        default_title="New offer on your request",
        default_body="Tap to review the updated offer and accept or decline.",
        deep_link_template="/one/consent?tab=requests&answerRequestId={resource_id}",
    ),
    "answer_request_offer_accepted": EventPolicySpec(
        event_type="answer_request_offer_accepted",
        wake_policy="notify_only",
        push_category="CONSENT_REQUEST",
        default_title="Your offer was accepted",
        default_body="Tap to move forward with your private request.",
        deep_link_template="/one/consent?tab=requests&answerRequestId={resource_id}",
    ),
    "answer_request_payment_ready": EventPolicySpec(
        event_type="answer_request_payment_ready",
        wake_policy="notify_only",
        push_category="CONSENT_REQUEST",
        default_title="Payment needed to unlock",
        default_body="Complete payment in One to unlock your private reply.",
        deep_link_template="/one/feed?answerPaymentRequestId={resource_id}",
    ),
    "answer_delivered": EventPolicySpec(
        event_type="answer_delivered",
        wake_policy="notify_only",
        push_category="CONSENT_REQUEST",
        default_title="Your private answer is here",
        default_body="Tap to open and read your private reply in One.",
        deep_link_template="/one/feed?answerRequestId={resource_id}",
    ),
    "answer_payment_settled": EventPolicySpec(
        event_type="answer_payment_settled",
        wake_policy="notify_only",
        push_category="CONSENT_REQUEST",
        default_title="You got paid in One",
        default_body="Payment for your reply went through. Tap for receipt.",
        deep_link_template="/one/consent?tab=history&answerRequestId={resource_id}",
    ),
    "answer_request_not_found": EventPolicySpec(
        event_type="answer_request_not_found",
        wake_policy="notify_only",
        push_category="CONSENT_REQUEST",
        default_title="No match found (not charged)",
        default_body="No matching info was found, so you weren't charged.",
        deep_link_template="/one/consent?tab=history&answerRequestId={resource_id}",
    ),
    "answer_request_revoked": EventPolicySpec(
        event_type="answer_request_revoked",
        wake_policy="notify_only",
        push_category="CONSENT_REQUEST",
        default_title="Shared reply removed",
        default_body="The owner removed access to a previously shared reply.",
        deep_link_template="/one/consent?tab=history&answerRequestId={resource_id}",
    ),
    "answer_request_owner_engage": EventPolicySpec(
        event_type="answer_request_owner_engage",
        wake_policy="wake_fast",
        wake_channel="scheduled_goal",
    ),
    "scheduled_goal": EventPolicySpec(
        event_type="scheduled_goal",
        wake_policy="wake_fast",
        wake_channel="scheduled_goal",
    ),
    "monthly_request_reminder": EventPolicySpec(
        event_type="monthly_request_reminder",
        wake_policy="wake_fast",
        wake_channel="scheduled_goal",
        default_title="Time for your monthly update",
        default_body="Tap to review and refresh your recurring shared info.",
        deep_link_template="/one/consent?tab=requests&answerRequestId={resource_id}",
    ),
    "circle_request": EventPolicySpec(
        event_type="circle_request",
        wake_policy="wake_fast",
        wake_channel="circle_request",
    ),
    "urgent_vip": EventPolicySpec(
        event_type="urgent_vip",
        wake_policy="wake_fast",
        wake_channel="urgent_vip",
    ),
    "connector_gmail": EventPolicySpec(
        event_type="connector_gmail",
        wake_policy="wake_batch",
        wake_channel="gmail",
    ),
    "connector_calendar": EventPolicySpec(
        event_type="connector_calendar",
        wake_policy="wake_batch",
        wake_channel="calendar",
    ),
    "connector_drive": EventPolicySpec(
        event_type="connector_drive",
        wake_policy="wake_batch",
        wake_channel="drive",
    ),
    "connector_contacts": EventPolicySpec(
        event_type="connector_contacts",
        wake_policy="wake_batch",
        wake_channel="contacts",
    ),
    "connector_mcp": EventPolicySpec(
        event_type="connector_mcp",
        wake_policy="wake_batch",
        wake_channel="mcp",
    ),
}


def resolve_event_policy(event_type: str) -> EventPolicySpec:
    spec = EVENT_WAKE_POLICIES.get(str(event_type or "").strip())
    if spec is None:
        raise ValueError(f"Unsupported agent event type: {event_type!r}")
    return spec


def _assert_zero_pii_metadata(metadata: Mapping[str, Any] | None) -> dict[str, str]:
    if not metadata:
        return {}
    clean: dict[str, str] = {}
    for raw_key, raw_val in metadata.items():
        key = str(raw_key).strip()
        if not key:
            continue
        if key.lower() in FORBIDDEN_CONTENT_KEYS:
            raise ValueError(f"Zero-PII umbrella rejected forbidden metadata key: {key}")
        if raw_val is None:
            continue
        val = str(raw_val).strip()
        if not val:
            continue
        clean[key] = val[:128]
    return clean


def dispatch_agent_event(
    *,
    recipient_user_id: str,
    event_type: str,
    resource_id: str,
    revision: str = "1",
    metadata: Mapping[str, Any] | None = None,
    emit_push: bool = True,
    coalescer: ZeroContentWakeCoalescer | Any | None = None,
    wake_enabled: bool = True,
) -> dict[str, Any]:
    """Route one zero-PII signal across push and coalesced MicroVM wake policy.

    Never raises on downstream FCM transport errors so transactional database
    commits remain isolated from transient device notification outages.
    Rejects any payload carrying forbidden PII/content keys synchronously.
    """
    spec = resolve_event_policy(event_type)
    safe_meta = _assert_zero_pii_metadata(metadata)
    safe_resource = str(resource_id or "").strip()[:128]
    safe_revision = str(revision or "1").strip()[:64] or "1"

    pushed_count = 0
    woke_microvm = False
    wake_decision = "skipped_notify_only"

    if emit_push and spec.default_body:
        deep_link = spec.deep_link_template.format(resource_id=safe_resource)
        push_data = {
            "event_type": spec.event_type,
            "resource_id": safe_resource,
            "request_id": safe_resource,
            "revision": safe_revision,
            "wake_policy": spec.wake_policy,
            **safe_meta,
        }
        try:
            pushed_count = int(
                send_user_data_push(
                    recipient_user_id,
                    notification_type=spec.event_type,
                    title=spec.default_title,
                    body=spec.default_body,
                    deep_link=deep_link,
                    notification_tag=f"{spec.event_type}:{safe_resource}",
                    notification_category=spec.push_category,
                    data=push_data,
                    show_alert=True,
                    include_user_id=False,
                )
                or 0
            )
        except Exception as exc:
            logger.warning(
                "agent_event_umbrella.push_failed event=%s resource=%s err=%s",
                spec.event_type,
                safe_resource,
                type(exc).__name__,
            )

    if spec.wake_policy in ("wake_fast", "wake_batch"):
        if not wake_enabled or coalescer is None or not spec.wake_channel:
            wake_decision = "deferred_no_coalescer"
        else:
            record_fn = getattr(coalescer, "record_trigger", None) or getattr(
                coalescer, "enqueue", None
            )
            if callable(record_fn):
                try:
                    record_fn(
                        owner_user_id=recipient_user_id,
                        trigger=spec.wake_channel,
                        event_id=f"{spec.event_type}:{safe_resource}:{safe_revision}",
                    )
                    woke_microvm = spec.wake_policy == "wake_fast"
                    wake_decision = spec.wake_policy
                except Exception as exc:
                    wake_decision = "wake_error"
                    logger.warning(
                        "agent_event_umbrella.wake_failed event=%s resource=%s err=%s",
                        spec.event_type,
                        safe_resource,
                        type(exc).__name__,
                    )
            else:
                wake_decision = "deferred_no_handler"

    return {
        "eventType": spec.event_type,
        "wakePolicy": spec.wake_policy,
        "resourceId": safe_resource,
        "pushedDevices": pushed_count,
        "wokeMicrovm": woke_microvm,
        "wakeDecision": wake_decision,
    }


async def dispatch_agent_event_async(
    *,
    recipient_user_id: str,
    event_type: str,
    resource_id: str,
    revision: str = "1",
    metadata: Mapping[str, Any] | None = None,
    emit_push: bool = True,
    coalescer: ZeroContentWakeCoalescer | None = None,
    wake_enabled: bool = True,
    quiet_hours_active: bool = False,
) -> dict[str, Any]:
    """Async entrypoint wiring real ZeroContentWakeCoalescer.ingest_signal + zero-PII push."""
    result = dispatch_agent_event(
        recipient_user_id=recipient_user_id,
        event_type=event_type,
        resource_id=resource_id,
        revision=revision,
        metadata=metadata,
        emit_push=emit_push,
        coalescer=None,
        wake_enabled=False,
    )
    spec = resolve_event_policy(event_type)
    if (
        spec.wake_policy in ("wake_fast", "wake_batch")
        and wake_enabled
        and coalescer
        and spec.wake_channel
    ):
        outcome = await coalescer.ingest_signal(
            owner_user_id=recipient_user_id,
            signal={
                "trigger_kind": spec.wake_channel,
                "signal_id": f"{spec.event_type}:{result['resourceId']}:{revision}"[:128],
                "quiet_hours_active": bool(quiet_hours_active),
            },
        )
        result["wakeDecision"] = str(outcome.get("outcome") or spec.wake_policy)
        result["wokeMicrovm"] = outcome.get("outcome") in {"dispatched", "woke"} or (
            spec.wake_policy == "wake_fast" and outcome.get("outcome") != "throttled_daily_cap"
        )
        result["coalescerOutcome"] = outcome
    return result
