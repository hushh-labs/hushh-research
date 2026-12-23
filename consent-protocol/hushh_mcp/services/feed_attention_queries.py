"""Participant-scoped joins for the read-only Feed projection."""

from hushh_mcp.services.feed_group_queries import _GROUPED_FEED_PAGE_SELECT
from hushh_mcp.services.feed_source_context import _integer, _uuid

AUTHORITIES = {
    "account_deletion_tombstones": {"user_id_hash"},
    "consent_audit": {"id", "user_id", "request_id", "action", "scope", "issued_at"},
    "scope_commerce_purchases": {
        "purchase_id",
        "request_id",
        "owner_user_id",
        "payer_user_id",
        "machine_scope",
        "status",
        "erased_at",
    },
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


def _source_columns(reader):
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
    return columns


def _projection(columns):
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
          'id',attention_location_grant.id::text,
          'owner',attention_location_grant.owner_user_id=:user_id,
          'active',attention_location_grant.status='active' AND (attention_location_grant.expires_at IS NULL OR attention_location_grant.expires_at>now()),
          'kind',COALESCE(to_jsonb(attention_location_grant)->'metadata'->>'share_kind','share'),
          'expires_at',to_jsonb(attention_location_grant)->>'expires_at',
          'circle_id',to_jsonb(attention_location_grant)->>'source_circle_id') ELSE '{}'::jsonb END AS attention_location"""
    _join_requests(columns, joins, facts)
    _join_consent(columns, joins, facts)
    return peer_select, location_select, joins, facts


def _join_requests(columns, joins, facts):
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
          'requested_access_days',to_jsonb({alias})->'requested_access_days',
          'approved_access_days',to_jsonb({alias})->'approved_access_days',
          'access_expires_at',to_jsonb({alias})->>'access_expires_at',
          'price',COALESCE(to_jsonb({alias})->>'quoted_amount_cents',to_jsonb({alias})->>'agreed_amount_cents',to_jsonb({alias})->>'amount_cents',''),
          'negotiation',COALESCE(to_jsonb({alias})->>'negotiation_state','')) ELSE '{{}}'::jsonb END""")


def _join_consent(columns, joins, facts):
    if not AUTHORITIES["consent_audit"] <= columns.get("consent_audit", set()):
        return
    joins.append(f"""LEFT JOIN consent_audit attention_consent
      ON f.source_domain='consent' AND attention_consent.id={_integer("f.source_row_id")}
      AND attention_consent.user_id=:user_id
      LEFT JOIN LATERAL (SELECT c.* FROM consent_audit c
        WHERE c.user_id=attention_consent.user_id AND c.request_id=attention_consent.request_id
          AND c.scope=attention_consent.scope AND c.action IN ('REQUESTED','CONSENT_PAID_APPROVED',
            'CONSENT_PAID_FUNDED','CONSENT_GRANTED','CONSENT_DENIED','REVOKED','CANCELLED','TIMEOUT')
        ORDER BY c.issued_at DESC,c.id DESC LIMIT 1) attention_consent_latest ON TRUE""")  # nosec B608 -- _integer receives a fixed SQL column expression; identity is bound.
    purchase = "'{}'::jsonb"
    if AUTHORITIES["scope_commerce_purchases"] <= columns.get("scope_commerce_purchases", set()):
        joins.append("""LEFT JOIN LATERAL (SELECT p.* FROM scope_commerce_purchases p
          WHERE p.owner_user_id=:user_id AND p.request_id=attention_consent.request_id
            AND p.machine_scope=attention_consent.scope AND p.erased_at IS NULL
          ORDER BY p.purchase_id LIMIT 1) attention_purchase ON TRUE""")
        purchase = """CASE WHEN attention_purchase.purchase_id IS NOT NULL THEN jsonb_build_object(
          'status',attention_purchase.status,'purchase_id',attention_purchase.purchase_id::text,
          'price_cents',to_jsonb(attention_purchase)->'price_cents',
          'fee_micro_usd',to_jsonb(attention_purchase)->'fee_micro_usd',
          'refunded_cents',to_jsonb(attention_purchase)->'refunded_cents',
          'earnings_settled_at',to_jsonb(attention_purchase)->>'earnings_settled_at',
          'expires_at',to_jsonb(attention_purchase)->>'expires_at',
          'activation_at',to_jsonb(attention_purchase)->>'activation_at') ELSE '{}'::jsonb END"""
    facts.append(f"""CASE WHEN attention_consent_latest.id IS NOT NULL THEN jsonb_build_object(
      'authority','consent_audit','id',attention_consent.request_id,
      'state',attention_consent_latest.action,'scope',attention_consent.scope,
      'recorded_at',attention_consent_latest.issued_at,'purchase',({purchase})) ELSE '{{}}'::jsonb END""")


def read_source_rows(reader, owner: str) -> list[dict]:
    columns = _source_columns(reader)
    peer_select, location_select, joins, facts = _projection(columns)
    cte = reader._grouped_feed_sql(
        count=False, historical=True, include_dismissed=True
    ).removesuffix(_GROUPED_FEED_PAGE_SELECT)
    # Legacy rows represent whole Check-Ins. Keep the same eligible threads,
    # but select the highest ranked authorized event for each verified grant.
    # The operation ID is supplied by the owner projection, never by the client.
    cte += """
    , attention_rows AS (
      SELECT * FROM grouped WHERE thread_key NOT LIKE 'check-in:%'
      UNION ALL
      (SELECT DISTINCT ON (r.thread_key, r.metadata->>'grant_id')
              r.*, g.displayed_unread_count
       FROM ranked r JOIN grouped g ON g.thread_key = r.thread_key
       WHERE r.thread_key LIKE 'check-in:%' AND r.source_domain = 'location'
         AND r.user_id = :user_id AND r.metadata->>'grant_id' IS NOT NULL
         AND r.dismissed_at IS NULL AND (r.last_dismissed_id IS NULL OR r.id > r.last_dismissed_id)
       ORDER BY r.thread_key, r.metadata->>'grant_id', r.thread_rank)
    )
    """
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
            + ") AS attention_source FROM attention_rows f "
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
    result.extend(_request_rows(reader, owner, columns))
    return result


def _request_rows(reader, owner, columns):
    result = []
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
