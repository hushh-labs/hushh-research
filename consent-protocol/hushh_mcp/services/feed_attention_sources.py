"""Read current domain evidence for the opt-in Feed, without provider effects.

This adapter extends the existing owner projection. Missing authorities remain
workspace-only; a stored Feed label is never current-state proof by itself.
No information from these internal proof joins is copied to Feed storage.
"""

from __future__ import annotations

import hashlib
from dataclasses import replace
from datetime import datetime
from urllib.parse import urlencode

from hushh_mcp.services.feed_activity_policy import event_policy
from hushh_mcp.services.feed_attention_policy import (
    Actionability,
    AttentionConfig,
    AttentionEvent,
    Materiality,
)
from hushh_mcp.services.feed_group_queries import _GROUPED_FEED_PAGE_SELECT
from hushh_mcp.services.feed_source_context import _uuid

AUTHORITIES = {
    "account_deletion_tombstones": {"user_id_hash"},
    "connection_requests": {"id", "requester_user_id", "addressee_user_id", "status"},
    "advisor_review_requests": {"id", "owner_user_id", "advisor_user_id", "status", "expires_at"},
    "drive_share_requests": {"request_id", "user_id", "recipient_user_id", "status", "expires_at"},
    "pkm_answer_requests": {
        "request_id",
        "owner_user_id",
        "requester_user_id",
        "status",
        "expires_at",
    },
}


def person_key(owner: str, source_identity: str) -> str:
    return hashlib.sha256(
        (owner + "\x1fattention-person\x1f" + source_identity).encode()
    ).hexdigest()


def read_source_rows(reader, owner: str) -> list[dict]:
    columns = {key: set(value) for key, value in reader._feed_source_columns().items()}
    rows = (
        reader._get_db()
        .execute_raw(
            "SELECT table_name,column_name FROM information_schema.columns WHERE table_schema='public' AND table_name=ANY(CAST(:tables AS text[]))",
            {"tables": list(AUTHORITIES)},
        )
        .data
        or []
    )
    for row in rows:
        columns.setdefault(row["table_name"], set()).add(row["column_name"])
    joins, facts = [], ["'{}'::jsonb"]
    peer_select = "NULL::text AS attention_peer_user_id"
    if {"feed_event_id", "counterpart_user_id"} <= columns.get("feed_event_counterparts", set()):
        joins.append(
            "LEFT JOIN feed_event_counterparts attention_peer ON attention_peer.feed_event_id=f.id"
        )
        peer_select = "attention_peer.counterpart_user_id AS attention_peer_user_id"
    location_select = "'{}'::jsonb AS attention_location"
    if {"id", "owner_user_id", "recipient_user_id"} <= columns.get(
        "one_location_share_grants", set()
    ):
        joins.append(f"""LEFT JOIN one_location_share_grants attention_location_grant
          ON f.source_domain='location' AND attention_location_grant.id={_uuid("f.metadata->>'grant_id'")}
          AND :user_id IN(attention_location_grant.owner_user_id,attention_location_grant.recipient_user_id)""")
        location_select = """CASE WHEN attention_location_grant.id IS NOT NULL THEN jsonb_build_object(
          'operation_id',to_jsonb(attention_location_grant)->'metadata'->>'client_operation_id',
          'owner',attention_location_grant.owner_user_id=:user_id,
          'expires_at',to_jsonb(attention_location_grant)->>'expires_at') ELSE '{}'::jsonb END AS attention_location"""
    for table, alias, key, participants, selector in (
        (
            "connection_requests",
            "ac",
            "id",
            ("requester_user_id", "addressee_user_id"),
            "f.source_row_id",
        ),
        (
            "advisor_review_requests",
            "aa",
            "id",
            ("owner_user_id", "advisor_user_id"),
            "f.metadata->>'advisorReviewId'",
        ),
        (
            "drive_share_requests",
            "ad",
            "request_id",
            ("user_id", "recipient_user_id"),
            "f.metadata->>'request_id'",
        ),
        (
            "pkm_answer_requests",
            "ap",
            "request_id",
            ("owner_user_id", "requester_user_id"),
            "f.metadata->>'request_id'",
        ),
    ):
        if not AUTHORITIES[table] <= columns.get(table, set()):
            continue
        # Only closed, authored identifiers are interpolated. Owner and all
        # request values remain bound. to_jsonb supports additive source fields.
        domain = {
            "ac": "f.source_domain='connections'",
            "aa": "f.event_type LIKE 'advisor_review_%'",
            "ad": "f.event_type LIKE 'document_share_%'",
            "ap": "f.event_type LIKE 'answer_%'",
        }[alias]
        joins.append(
            f"LEFT JOIN {table} {alias} ON ({domain}) AND {alias}.{key}={_uuid(selector)} AND :user_id IN ({alias}.{participants[0]},{alias}.{participants[1]})"
        )
        expires = f"to_jsonb({alias})->>'expires_at'"
        facts.append(f"""CASE WHEN {alias}.{key} IS NOT NULL THEN jsonb_build_object(
          'authority','{table}','id',{alias}.{key}::text,'state',{alias}.status,
          'viewer_is_owner',{alias}.{participants[0]}=:user_id,
          'person',CASE WHEN {alias}.{participants[0]}=:user_id THEN {alias}.{participants[1]} ELSE {alias}.{participants[0]} END,
          'expires_at',{expires},'revision',COALESCE(to_jsonb({alias})->>'revision',''),
          'created_at',to_jsonb({alias})->>'created_at',
          'price',COALESCE(to_jsonb({alias})->>'quoted_amount_cents',to_jsonb({alias})->>'agreed_amount_cents',''),
          'negotiation',COALESCE(to_jsonb({alias})->>'negotiation_state','')) ELSE '{{}}'::jsonb END""")
    cte = reader._grouped_feed_sql(
        count=False, historical=True, include_dismissed=True
    ).removesuffix(_GROUPED_FEED_PAGE_SELECT)
    # The canonical grouped owner projection is read before attention pagination.
    # Routine progress is excluded in SQL; this is not filtering its first page.
    result = (
        reader._get_db()
        .execute_raw(
            cte
            + " SELECT f.*, "  # nosec B608
            + peer_select
            + ", "
            + location_select
            + ", ("
            + " || ".join(facts)
            + ") AS attention_source FROM grouped f "
            + " ".join(joins),  # nosec B608 -- authored schema identifiers/joins only; owner is bound.
            {"user_id": owner},
        )
        .data
        or []
    )
    # Reuse the participant-scoped payment/permission receipt adapter. Its
    # failure path removes stale delivery counts rather than trusting snapshots.
    # Keep its existing bounded query contract when reading full history.
    result = [
        row
        for offset in range(0, len(result), 100)
        for row in reader._with_drive_payment_status(owner, result[offset : offset + 100])
    ]
    for table, actor, peer, event, operation in (
        (
            "connection_requests",
            "addressee_user_id",
            "requester_user_id",
            "attention_connection_request",
            "connection-request:",
        ),
        (
            "connection_requests",
            "requester_user_id",
            "addressee_user_id",
            "attention_connection_outgoing",
            "connection-request:",
        ),
        (
            "advisor_review_requests",
            "advisor_user_id",
            "owner_user_id",
            "attention_advisor_request",
            "advisor-review:",
        ),
    ):
        if not AUTHORITIES[table] <= columns.get(table, set()):
            continue
        deleted_peer = (
            f"AND NOT EXISTS (SELECT 1 FROM account_deletion_tombstones deletion "  # nosec B608
            f"WHERE deletion.user_id_hash='sha256:' || encode(sha256(convert_to(request.{peer},'UTF8')),'hex'))"
            if "user_id_hash" in columns.get("account_deletion_tombstones", set())
            else ""
        )
        pending = (
            reader._get_db()
            .execute_raw(
                f"""SELECT id::text,{peer} AS peer,status,COALESCE((to_jsonb(request)->>'created_at')::timestamptz,now()) AS created_at,
              to_jsonb(request)->>'expires_at' AS expires_at
            FROM {table} request WHERE {actor}=:owner AND status IN ({"'pending','accepted'" if event == "attention_connection_outgoing" else "'pending'"})
              AND ({peer}<>:owner) {deleted_peer} AND (to_jsonb(request)->>'expires_at' IS NULL
                OR (to_jsonb(request)->>'expires_at')::timestamptz>now())""",  # nosec B608 -- closed table/column map only.
                {"owner": owner},
            )
            .data
            or []
        )
        result.extend(
            {
                "id": "request:" + row["id"],
                "user_id": owner,
                "source_domain": "connections",
                "event_type": event,
                "source_row_id": row["id"],
                "created_at": row["created_at"],
                "thread_key": operation + row["id"],
                "thread_revision": 1,
                "source_action_required": True,
                "metadata": {},
                "attention_source": {
                    "authority": table,
                    "id": row["id"],
                    "state": row["status"],
                    "viewer_is_owner": event == "attention_connection_outgoing",
                    "person": row["peer"],
                    "expires_at": row["expires_at"],
                    "created_at": row["created_at"],
                },
            }
            for row in pending
        )
    return result


def _time(value) -> datetime | None:
    if isinstance(value, datetime):
        return value if value.tzinfo else None
    try:
        parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
        return parsed if parsed.tzinfo else None
    except (TypeError, ValueError):
        return None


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
    state, intent, object_id, session = "", policy.get("operation", ""), operation, operation
    materiality: Materiality = "outcome"
    action: Actionability = "inform"
    next_action: str | None = None
    verified = False
    expires, exception, emergency = None, False, False
    peer = str(facts.get("person") or row.get("attention_peer_user_id") or "")
    owner_view = facts.get("viewer_is_owner") is True
    scope = policy.get("scope", "one")
    source_version = ""

    if row["source_domain"] == "location" and metadata.get("current_location_status"):
        state = str(metadata["current_location_status"])
        source = metadata.get("grant_id") or metadata.get("request_id")
        verified = bool(source)
        owner_view = metadata.get("feed_audience") == "owner"
        emergency = (
            metadata.get("share_kind") == "sos"
            and state == "active"
            and metadata.get("feed_audience") == "recipient"
            and metadata.get("feed_sms_confirmed") is True
        )
        intent = (
            "location_emergency"
            if emergency
            else "location_request"
            if metadata.get("request_id")
            else "location_check_in"
            if metadata.get("share_kind") == "check_in"
            else "location_share"
        )
        location = row.get("attention_location") or {}
        expires = _time(location.get("expires_at"))
        if (
            owner_view
            and not emergency
            and location.get("owner") is True
            and location.get("operation_id")
        ):
            object_id = str(location["operation_id"])
            session = object_id
        elif metadata.get("check_in_operation_id"):
            object_id = session = str(metadata["check_in_operation_id"])
        if state == "pending" and owner_view:
            materiality, action, next_action = "decision", "approve", "Review"
        elif state in {"revoked", "expired", "denied", "withdrawn"}:
            if intent == "location_request" and state == "expired" and not metadata.get("grant_id"):
                return None
            materiality = "change"
            exception = state in {"denied", "withdrawn"}
        source_version = (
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
            + str(expires or "")
        )
    elif facts.get("authority") == "connection_requests":
        state = str(facts["state"])
        verified = state in {"accepted", "rejected", "cancelled", "pending"}
        intent = "connect"
        batch_at = _time(facts.get("created_at")) or at
        if state == "pending":
            if not owner_view:
                intent, object_id, session = "review_connections", "incoming-connections", "open"
                materiality, action, next_action = "decision", "approve", "Review"
            else:
                object_id = "owner-network"
                session = str(
                    int(batch_at.timestamp()) // (config.informational_batch_hours * 3600)
                )
                materiality = "routine"
            expires = _time(facts.get("expires_at"))
        elif state == "accepted":
            # Approved informational batching: same owner network object and
            # closed intent in the configured window. Individual request IDs,
            # actors and permission decisions remain separate source children.
            object_id = "owner-network"
            session = str(int(batch_at.timestamp()) // (config.informational_batch_hours * 3600))
        else:
            materiality, exception = "change", True
        source_version = state
    elif facts.get("authority") in {"drive_share_requests", "pkm_answer_requests"}:
        state = str(facts["state"])
        expires = _time(facts.get("expires_at"))
        intent, object_id, session = "information_request", str(facts["id"]), str(facts["id"])
        total = metadata.get("current_delivery_total_count")
        available = metadata.get("current_delivery_confirmed_count")
        owner_pending = state in {
            "pending",
            "review_ready",
            "awaiting_owner",
            "awaiting_owner_engagement",
            "pending_resolution",
        }
        if not owner_view and metadata.get("current_payment_state") == "payable":
            verified, materiality, action, next_action = True, "decision", "act", "Review payment"
        elif owner_view and owner_pending:
            materiality, action, next_action = "decision", "approve", "Review"
            verified = expires is None or expires > now
        elif state in {"approved", "running", "answering", "preparing", "awaiting_payment"}:
            # Kept as the same searchable case, without a progress card or an
            # assertion that payment/delivery has completed.
            verified, materiality = True, "routine"
        elif state in {"declined", "cancelled", "revoked", "expired", "not_found"}:
            verified, materiality = True, "change"
        elif state in {"completed", "partial", "answered"}:
            # Only live participant-scoped permission effect receipts qualify.
            # Answer delivery has no qualified adapter here yet: fail closed.
            verified = (
                kind == "document_share_outcome"
                and type(total) is int
                and type(available) is int
                and total > 0
                and 0 < available <= total
                and metadata.get("current_access_stopped") is not True
            )
            if verified and type(available) is int and type(total) is int and available < total:
                state = "partial"
            if state == "partial":
                exception, materiality, action, next_action = (
                    True,
                    "blocker",
                    "act",
                    "Review remaining",
                )
        source_version = ":".join(
            str(facts.get(key) or "") for key in ("state", "price", "negotiation", "expires_at")
        )
        if verified and kind == "document_share_outcome" and state in {"partial", "completed"}:
            source_version += f":{total}:{available}"
    elif facts.get("authority") == "advisor_review_requests":
        state, expires = str(facts["state"]), _time(facts.get("expires_at"))
        intent, object_id, session = "advisor_review", str(facts["id"]), str(facts["id"])
        scope = "advisor"
        verified = state in {"accepted", "declined", "withdrawn", "stopped"}
        if state == "pending" and not owner_view:
            verified = expires is not None and expires > now
            materiality, action, next_action = "decision", "approve", "Review"
        elif state != "accepted":
            materiality = "change"
        source_version = state
    elif metadata.get("workflow_id") and metadata.get("send_state"):
        state, scope, verified = str(metadata["send_state"]), "kyc", True
        intent = "kyc_information_request"
        object_id = session = str(metadata["workflow_id"])
        if state in {"failed", "outcome_unknown"}:
            materiality, action, next_action = "blocker", "act", "Review reply"
        source_version = state
    if not verified or not intent:
        return None
    peer_key = person_key(owner, peer) if peer else None
    child = str(
        facts.get("id") or metadata.get("grant_id") or metadata.get("request_id") or operation
    )
    event = AttentionEvent(
        intent=intent,
        object_id=object_id,
        actors=(
            person_key(owner, owner)
            if metadata.get("actor_is_self") is True
            else peer_key or "source:" + scope,
        ),
        subagent=scope,
        actionability=action,
        urgency_deadline=expires,
        materiality=materiality,
        session_id=session,
        dedupe_key=child,
        receipt_id=str(row["id"]),
        expires_at=expires,
        sensitivity="safety" if emergency else "private",
        source_id=child,
        source_version=source_version or state,
        occurred_at=at,
        state=state,
        destination="/one/feed",
        verified=True,
        current=True,
        delegated=True,
        confirmed=materiality != "decision",
        next_action=next_action,
        exception=exception,
        active_emergency=emergency,
        person_key=peer_key,
        category=scope,
    )
    return replace(event, destination="/one/feed?" + urlencode({"attention_case": event.case_id}))
