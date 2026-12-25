"""Read current domain evidence for the opt-in Feed, without provider effects.

This adapter extends the existing owner projection. Missing authorities remain
workspace-only; a stored Feed label is never current-state proof by itself.
No information from these internal proof joins is copied to Feed storage.
"""

from __future__ import annotations

import hashlib
from dataclasses import dataclass, field, replace
from datetime import datetime
from urllib.parse import urlencode

from hushh_mcp.services.feed_activity_policy import POLICY, event_policy
from hushh_mcp.services.feed_attention_policy import (
    Actionability,
    AttentionConfig,
    AttentionEvent,
    Materiality,
)
from hushh_mcp.services.feed_attention_queries import read_source_rows as read_source_rows

# Authored producer contract for agents without a bespoke authority adapter.
# Each entry maps one closed event type to its attention facts. The source
# admission predicate (source_action_required) still proves current state.
PRODUCERS: dict[str, dict] = POLICY["attention_contract"].get("producers", {})
_MATERIALITY = {"decision", "change", "outcome", "requested_result", "blocker", "routine"}
_ACTIONABILITY = {"act", "approve", "inform"}
for _event, _rule in PRODUCERS.items():
    if (
        _rule.get("materiality") not in _MATERIALITY
        or _rule.get("actionability", "inform") not in _ACTIONABILITY
    ):
        raise ValueError("Invalid Feed attention producer: " + _event)
# Payout ledger states that need the owner, or close the money loop.
_PAYOUT_NEEDS_OWNER = {"awaiting_account"}
_PAYOUT_PAID = {"transferred"}
_PAYOUT_REVERSED = {"reversed", "reversal_due"}


def person_key(owner: str, source_identity: str) -> str:
    return hashlib.sha256(
        (owner + "\x1fattention-person\x1f" + source_identity).encode()
    ).hexdigest()


def _time(value) -> datetime | None:
    if isinstance(value, datetime):
        return value if value.tzinfo else None
    try:
        parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
        return parsed if parsed.tzinfo else None
    except (TypeError, ValueError):
        return None


@dataclass
class _Evidence:
    intent: str
    object_id: str
    session: str
    scope: str
    state: str = ""
    materiality: Materiality = "outcome"
    action: Actionability = "inform"
    next_action: str | None = None
    verified: bool = False
    expires: datetime | None = None
    exception: bool = False
    emergency: bool = False
    source_version: str = ""
    proof: dict = field(default_factory=dict)


def _location(evidence: _Evidence, row, metadata) -> None:
    evidence.state = str(metadata["current_location_status"])
    source = metadata.get("grant_id") or metadata.get("request_id")
    evidence.verified = bool(source)
    owner_view = metadata.get("feed_audience") == "owner"
    evidence.emergency = (
        metadata.get("share_kind") == "sos"
        and evidence.state == "active"
        and metadata.get("feed_audience") == "recipient"
        and metadata.get("feed_sms_confirmed") is True
    )
    evidence.intent = (
        "location_emergency"
        if evidence.emergency
        else "location_request"
        if metadata.get("request_id")
        else "location_check_in"
        if metadata.get("share_kind") == "check_in"
        else "location_share"
    )
    location = row.get("attention_location") or {}
    evidence.expires = _time(location.get("expires_at"))
    if (
        owner_view
        and not evidence.emergency
        and location.get("owner") is True
        and location.get("operation_id")
    ):
        evidence.object_id = str(location["operation_id"])
        evidence.session = evidence.object_id
    elif metadata.get("check_in_operation_id"):
        evidence.object_id = evidence.session = str(metadata["check_in_operation_id"])
    if evidence.state == "pending" and owner_view:
        evidence.materiality, evidence.action, evidence.next_action = (
            "decision",
            "approve",
            "Review",
        )
    elif evidence.state in {"revoked", "expired", "denied", "withdrawn"}:
        if (
            evidence.intent == "location_request"
            and evidence.state == "expired"
            and not metadata.get("grant_id")
        ):
            evidence.verified = False
            return
        evidence.materiality = "change"
        evidence.exception = evidence.state in {"denied", "withdrawn"}
    evidence.source_version = (
        ":".join(
            str(metadata.get(key) or "")
            for key in (
                "current_location_status",
                "duration_hours",
                "duration_mode",
                "reason",
                "scope_revision",
            )
        )
        + ":"
        + str(evidence.expires or "")
    )


def _connection(evidence: _Evidence, facts, owner_view, at, config) -> None:
    evidence.state = str(facts["state"])
    evidence.verified = evidence.state in {"accepted", "rejected", "cancelled", "pending"}
    evidence.intent = "connect"
    batch_at = _time(facts.get("created_at")) or at
    if evidence.state == "pending":
        if not owner_view:
            evidence.intent, evidence.object_id, evidence.session = (
                "review_connections",
                "incoming-connections",
                "open",
            )
            evidence.materiality, evidence.action, evidence.next_action = (
                "decision",
                "approve",
                "Review",
            )
        else:
            evidence.object_id = "owner-network"
            evidence.session = str(
                int(batch_at.timestamp()) // (config.informational_batch_hours * 3600)
            )
            evidence.materiality = "routine"
        evidence.expires = _time(facts.get("expires_at"))
    elif evidence.state == "accepted":
        # Approved informational batching: same owner network object and
        # closed intent in the configured window. Individual request IDs,
        # actors and permission decisions remain separate source children.
        evidence.object_id = "owner-network"
        evidence.session = str(
            int(batch_at.timestamp()) // (config.informational_batch_hours * 3600)
        )
    else:
        evidence.materiality, evidence.exception = "change", True
    evidence.source_version = evidence.state


def _information(evidence: _Evidence, facts, metadata, kind, owner_view, now) -> None:
    evidence.state = str(facts["state"])
    evidence.expires = _time(facts.get("expires_at"))
    evidence.intent, evidence.object_id, evidence.session = (
        "information_request",
        str(facts["id"]),
        str(facts["id"]),
    )
    total = metadata.get("current_delivery_total_count")
    available = metadata.get("current_delivery_confirmed_count")
    owner_pending = evidence.state in {
        "pending",
        "review_ready",
        "awaiting_owner",
        "awaiting_owner_engagement",
        "pending_resolution",
    }
    if not owner_view and metadata.get("current_payment_state") == "payable":
        evidence.verified, evidence.materiality, evidence.action, evidence.next_action = (
            True,
            "decision",
            "act",
            "Review payment",
        )
    elif owner_view and owner_pending:
        evidence.materiality, evidence.action, evidence.next_action = (
            "decision",
            "approve",
            "Review",
        )
        evidence.verified = evidence.expires is None or evidence.expires > now
    elif evidence.state in {"approved", "running", "answering", "preparing", "awaiting_payment"}:
        # Kept as the same searchable case, without a progress card or an
        # assertion that payment/delivery has completed.
        evidence.verified, evidence.materiality = True, "routine"
    elif evidence.state in {"declined", "cancelled", "revoked", "expired", "not_found"}:
        evidence.verified, evidence.materiality = True, "change"
    elif evidence.state in {"completed", "partial", "answered"}:
        # Only live participant-scoped permission effect receipts qualify.
        # Answer delivery has no qualified adapter here yet: fail closed.
        evidence.verified = (
            kind in {"document_share_outcome", "document_share_files_sent"}
            and type(total) is int
            and type(available) is int
            and total > 0
            and 0 < available <= total
            and metadata.get("current_access_stopped") is not True
        )
        if (
            evidence.verified
            and type(available) is int
            and type(total) is int
            and available < total
        ):
            evidence.state = "partial"
        if evidence.state == "partial":
            evidence.exception, evidence.materiality, evidence.action, evidence.next_action = (
                True,
                "blocker",
                "act",
                "Review remaining",
            )
    evidence.source_version = ":".join(
        str(facts.get(key) or "") for key in ("state", "price", "negotiation", "expires_at")
    )
    if (
        evidence.verified
        and kind in {"document_share_outcome", "document_share_files_sent"}
        and evidence.state in {"partial", "completed"}
    ):
        evidence.source_version += f":{total}:{available}"
    _commerce(evidence, facts, metadata, owner_view, owner_pending)


def _cents(value) -> int | None:
    if type(value) is int:
        return value if value > 0 else None
    if isinstance(value, str) and value.isdigit():
        return int(value) or None
    return None


def _commerce(evidence: _Evidence, facts, metadata, owner_view, owner_pending) -> None:
    """Price, term and payout facts for the same request case.

    Approval belongs to Consent and payment to the payment ledger: these are
    read-only presentation facts. Processing is never reported as paid.
    """
    price = _cents(facts.get("price")) or _cents(metadata.get("current_payment_amount_cents"))
    if price:
        evidence.proof["price_cents"] = price
    if facts.get("negotiation"):
        evidence.proof["negotiation"] = str(facts["negotiation"])
    if evidence.expires:
        evidence.proof["term_expires_at"] = evidence.expires.isoformat()
    if owner_view and owner_pending and evidence.next_action == "Review":
        evidence.next_action = "Review price" if price else "Set price"
    if not owner_view:
        return
    payout = metadata.get("owner_payout_status")
    earning = _cents(metadata.get("owner_earning_cents"))
    if not isinstance(payout, str):
        return
    evidence.proof["payout_state"] = payout
    if earning:
        evidence.proof["owner_earning_cents"] = earning
    if payout in _PAYOUT_NEEDS_OWNER:
        evidence.verified, evidence.materiality, evidence.action, evidence.next_action = (
            True,
            "decision",
            "act",
            "Set up payouts",
        )
    elif payout in _PAYOUT_PAID and earning:
        evidence.verified, evidence.materiality, evidence.state = True, "outcome", "paid"
    elif payout in _PAYOUT_REVERSED:
        evidence.verified, evidence.materiality, evidence.exception = True, "change", True
    evidence.source_version += f":payout:{payout}:{earning or ''}"


def _producer(evidence: _Evidence, kind: str, metadata) -> None:
    rule = PRODUCERS.get(kind)
    if not rule:
        return
    evidence.intent = rule["intent"]
    evidence.materiality = rule["materiality"]
    evidence.action = rule.get("actionability", "inform")
    evidence.next_action = rule.get("next_action") if evidence.action != "inform" else None
    evidence.exception = rule.get("exception") is True
    evidence.state = kind
    state_field = rule.get("state_field")
    if state_field:
        evidence.state = str(metadata.get(state_field) or "")
        if not evidence.state:
            return
        if evidence.state in rule.get("blocker_states", []):
            evidence.materiality, evidence.action, evidence.exception = "blocker", "act", True
            evidence.next_action = rule.get("next_action") or "Review"
        elif evidence.state != "completed":
            evidence.materiality = "routine"
    evidence.verified = True
    evidence.source_version = kind + ":" + evidence.state


def _advisor(evidence: _Evidence, facts, owner_view, now) -> None:
    evidence.state, evidence.expires = str(facts["state"]), _time(facts.get("expires_at"))
    evidence.intent, evidence.object_id, evidence.session = (
        "advisor_review",
        str(facts["id"]),
        str(facts["id"]),
    )
    evidence.scope = "advisor"
    evidence.verified = evidence.state in {"accepted", "declined", "withdrawn", "stopped"}
    if evidence.state == "pending" and not owner_view:
        evidence.verified = evidence.expires is not None and evidence.expires > now
        evidence.materiality, evidence.action, evidence.next_action = (
            "decision",
            "approve",
            "Review",
        )
    elif evidence.state != "accepted":
        evidence.materiality = "change"
    evidence.source_version = evidence.state


def _reply(evidence: _Evidence, metadata) -> None:
    evidence.state, evidence.scope, evidence.verified = str(metadata["send_state"]), "kyc", True
    evidence.intent = "kyc_information_request"
    evidence.object_id = evidence.session = str(metadata["workflow_id"])
    if evidence.state in {"failed", "outcome_unknown"}:
        evidence.materiality, evidence.action, evidence.next_action = (
            "blocker",
            "act",
            "Review reply",
        )
    evidence.source_version = evidence.state


def source_event(
    row: dict, owner: str, config: AttentionConfig, now: datetime
) -> AttentionEvent | None:
    metadata = row.get("metadata") or {}
    facts = row.get("attention_source") or {}
    kind = row["event_type"]
    policy = event_policy(kind)
    if policy["kind"] == "routine" or row.get("source_action_required") is not True:
        return None
    at = _time(row.get("created_at"))
    if at is None:
        return None
    operation = str(row.get("thread_key") or "")
    if not operation or operation.startswith("feed:"):
        return None
    resolved_scope = (
        POLICY.get("classified_scopes", {}).get(str(row.get("subagent_id") or ""))
        or (
            POLICY.get("connector_scopes", {}).get(str(metadata.get("connector_key") or ""))
            if kind == "connector_reconnect_required"
            else None
        )
        or policy.get("scope", "one")
    )
    evidence = _Evidence(policy.get("operation", ""), operation, operation, resolved_scope)
    peer = str(facts.get("person") or row.get("attention_peer_user_id") or "")
    owner_view = facts.get("viewer_is_owner") is True
    if row["source_domain"] == "location" and metadata.get("current_location_status"):
        _location(evidence, row, metadata)
    elif facts.get("authority") == "connection_requests":
        _connection(evidence, facts, owner_view, at, config)
    elif facts.get("authority") in {"drive_share_requests", "pkm_answer_requests"}:
        _information(evidence, facts, metadata, kind, owner_view, now)
    elif facts.get("authority") == "advisor_review_requests":
        _advisor(evidence, facts, owner_view, now)
    elif metadata.get("workflow_id") and metadata.get("send_state"):
        _reply(evidence, metadata)
    elif kind in PRODUCERS:
        _producer(evidence, kind, metadata)
    if not evidence.verified or not evidence.intent:
        return None
    # The owner's own completed action is not news unless it failed, changed
    # or still needs a decision.
    if (
        metadata.get("actor_is_self") is True
        and evidence.materiality in {"outcome", "requested_result"}
        and not evidence.exception
    ):
        return None
    peer_key = person_key(owner, peer) if peer else None
    child = str(
        facts.get("id") or metadata.get("grant_id") or metadata.get("request_id") or operation
    )
    event = AttentionEvent(
        intent=evidence.intent,
        object_id=evidence.object_id,
        actors=(
            person_key(owner, owner)
            if metadata.get("actor_is_self") is True
            else peer_key or "source:" + evidence.scope,
        ),
        subagent=evidence.scope,
        actionability=evidence.action,
        urgency_deadline=evidence.expires,
        materiality=evidence.materiality,
        session_id=evidence.session,
        dedupe_key=child,
        receipt_id=str(row["id"]),
        expires_at=evidence.expires,
        sensitivity="safety" if evidence.emergency else "private",
        source_id=child,
        source_version=evidence.source_version or evidence.state,
        occurred_at=at,
        state=evidence.state,
        destination="/one/feed",
        verified=True,
        current=True,
        delegated=True,
        confirmed=evidence.materiality != "decision",
        next_action=evidence.next_action,
        exception=evidence.exception,
        active_emergency=evidence.emergency,
        person_key=peer_key,
        category=evidence.scope,
        proof=dict(evidence.proof),
    )
    return replace(event, destination="/one/feed?" + urlencode({"attention_case": event.case_id}))
