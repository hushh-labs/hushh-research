"""Referral attribution, owner summaries and verified qualification.

Direct referrers receive the member's privacy-safe profile display name,
status, calendar date and aggregate usage progress. No phone, email, device,
private reply content or internal risk reason leaves this service.
"""

from __future__ import annotations

import json
import logging
import os
from datetime import datetime, timedelta, timezone

from sqlalchemy import text

from db.db_client import get_db_connection
from hushh_mcp.operons.referral.policy import (
    ATTRIBUTED,
    ENGAGING,
    EXPIRED,
    ONBOARDED,
    PHONE_VERIFIED,
    QUALIFIED,
    REJECTED,
    SIGNED_UP,
    TERMINAL_STATES,
    UNDER_REVIEW,
    QualificationInput,
    ReferralPolicy,
    evaluate,
    public_status,
)
from hushh_mcp.operons.referral.slug import (
    generate_slug,
    is_valid_slug,
    normalize_slug,
)
from hushh_mcp.services.connection_graph_service import lock_connection_graph_users
from hushh_mcp.services.one_referral_scoring_service import enqueue_scoring_work

# What a referrer is told about where someone has reached. Deliberately about
# the STEP, never the person: no name, no phone, no agent, no device. Four words
# or fewer, and nothing that reads as an accusation.
FUNNEL_STEP_LABELS: dict[str, str] = {
    "attributed": "Opened your link",
    "signed_up": "Joined",
    "phone_verified": "Verified phone",
    "onboarded": "Finished setup",
    "engaging": "Using an agent",
    "under_review": "Under review",
    "qualified": "Qualified",
    "ineligible": "Expired",
    "rejected": "Expired",
    "expired": "Expired",
    "revoked": "Expired",
}


logger = logging.getLogger(__name__)

# How many times to retry a slug collision before giving up. With 27^4 suffixes
# per stem, needing more than a handful means something is wrong that another
# retry will not fix.
_SLUG_ATTEMPTS = 8


class ReferralProgramDisabled(RuntimeError):
    """The program is switched off by policy."""


class ReferralServiceError(RuntimeError):
    """A referral operation could not be completed."""


def _now() -> datetime:
    return datetime.now(timezone.utc)


def referral_base_url() -> str:
    """Where a referral link points.

    Read from runtime env, never from the browser's own origin: a link built
    from `window.location.origin` inside the native app is `App://localhost`,
    which is dead the moment it is shared.
    """
    configured = (
        os.getenv("HUSHH_ONE_PUBLIC_APP_URL") or os.getenv("NEXT_PUBLIC_APP_URL") or ""
    ).strip()
    return configured.rstrip("/") or "https://uat.one.hushh.ai"


def _row_to_policy(row) -> ReferralPolicy:
    return ReferralPolicy(
        version=row.version,
        required_product_event=getattr(row, "required_product_event", "completed_agent_reply"),
        program_enabled=bool(row.program_enabled),
        new_users_only=bool(row.new_users_only),
        attribution_window_days=row.attribution_window_days,
        qualification_window_days=row.qualification_window_days,
        required_active_seconds=row.required_active_seconds,
        minimum_meaningful_events=row.minimum_meaningful_events,
        eligible_agent_keys=tuple(row.eligible_agent_keys or ()),
        heartbeat_interval_seconds=row.heartbeat_interval_seconds,
        max_credit_per_heartbeat_secs=row.max_credit_per_heartbeat_secs,
        recent_interaction_window_secs=row.recent_interaction_window_secs,
        max_reporting_gap_seconds=row.max_reporting_gap_seconds,
    )


def get_active_policy() -> ReferralPolicy:
    """The one live policy version. Raises if the program is switched off."""
    with get_db_connection() as connection:
        row = connection.execute(
            text(
                """
                SELECT *
                  FROM one_referral_policies
                 WHERE activated_at IS NOT NULL AND retired_at IS NULL
                 LIMIT 1
                """
            )
        ).fetchone()
    if row is None:
        raise ReferralProgramDisabled("no active referral policy")
    policy = _row_to_policy(row)
    if not policy.program_enabled:
        raise ReferralProgramDisabled("referral program disabled by policy")
    if policy.required_product_event != "completed_agent_reply":
        raise ReferralProgramDisabled("unsupported referral qualification event")
    return policy


def _display_name_for(connection, user_id: str) -> str | None:
    row = connection.execute(
        text("SELECT display_name FROM actor_identity_cache WHERE user_id = :uid"),
        {"uid": user_id},
    ).fetchone()
    return row.display_name if row else None


def _active_referral_code(connection, user_id: str):
    return connection.execute(
        text("""
            SELECT id, slug, normalized_slug, created_at
              FROM one_referral_codes
             WHERE owner_user_id = :uid AND status = 'active'
             LIMIT 1
        """),
        {"uid": user_id},
    ).fetchone()


def _code_dict(row) -> dict:
    return {"id": str(row.id), "slug": row.slug, "normalized_slug": row.normalized_slug}


def _allocate_referral_code(connection, user_id: str, policy: ReferralPolicy) -> dict:
    """Allocate in the caller's transaction; collisions never abort that transaction."""
    display_name = _display_name_for(connection, user_id)
    for _ in range(_SLUG_ATTEMPTS):
        normalized = normalize_slug(generate_slug(display_name))
        if not is_valid_slug(normalized):
            continue
        row = connection.execute(
            text("""
                INSERT INTO one_referral_codes
                  (owner_user_id, slug, normalized_slug, policy_version)
                VALUES (:uid, :slug, :normalized, :version)
                ON CONFLICT (normalized_slug) DO NOTHING
                RETURNING id, slug, normalized_slug, created_at
            """),
            {
                "uid": user_id,
                "slug": normalized,
                "normalized": normalized,
                "version": policy.version,
            },
        ).fetchone()
        if row:
            return _code_dict(row)
    raise ReferralServiceError("could not allocate a referral slug")


def get_or_create_referral_code(user_id: str, policy: ReferralPolicy) -> dict:
    """One active code per owner, serialized with replacement and account reset."""
    with get_db_connection() as connection:
        lock_connection_graph_users(connection, user_ids=[user_id])
        existing = _active_referral_code(connection, user_id)
        return (
            _code_dict(existing)
            if existing
            else _allocate_referral_code(connection, user_id, policy)
        )


def rotate_referral_code(user_id: str, *, expected_slug: str) -> dict:
    """Invalidate the old invitation atomically; preserve all earned referral records.

    A repeat or stale request cannot invalidate a newer replacement. Failure to
    allocate rolls back the disable, so a failed operation never strands the owner.
    """
    policy = get_active_policy()
    with get_db_connection() as connection:
        lock_connection_graph_users(connection, user_ids=[user_id])
        existing = _active_referral_code(connection, user_id)
        if existing and existing.normalized_slug != normalize_slug(expected_slug):
            return _code_dict(existing)
        connection.execute(
            text("""
                UPDATE one_referral_codes
                   SET status = 'disabled', disabled_at = NOW()
                 WHERE owner_user_id = :uid AND status = 'active'
            """),
            {"uid": user_id},
        )
        replacement = _allocate_referral_code(connection, user_id, policy)
        connection.execute(
            text("SELECT pg_notify('one_referral_changed', :payload)"),
            {"payload": json.dumps({"referrer_user_id": user_id})},
        )
        return replacement


def get_referral_summary(user_id: str, *, offset: int = 0, limit: int = 50) -> dict:
    """Owner-scoped counts, invitation and paginated direct member progress."""
    policy = get_active_policy()
    code = get_or_create_referral_code(user_id, policy)
    required_minutes = 0

    with get_db_connection() as connection:
        from hushh_mcp.services.one_referral_period_service import active_period
        from hushh_mcp.services.one_referral_rewards_service import lifetime_joined_count

        period = active_period(connection)
        required_minutes = period.required_active_seconds // 60 if period else 0

        joined = lifetime_joined_count(connection, user_id)
        opens = connection.execute(
            text(
                """
                SELECT COUNT(*) AS link_open_count, MAX(first_seen_at) AS last_opened_at
                  FROM one_referral_attributions
                 WHERE referrer_user_id = :uid
                   AND referral_code_id = CAST(:code_id AS UUID)
                   AND status <> 'discarded'
                   AND (NOT EXISTS(SELECT 1 FROM one_referral_active_period)
                     OR first_seen_at >= (SELECT starts_at FROM one_referral_active_period))
                """
            ),
            {"uid": user_id, "code_id": code["id"]},
        ).fetchone()
        all_statuses = connection.execute(
            text(
                """
                SELECT r.status, COUNT(*) AS total
                  FROM one_referral_visible_relationships r
                 WHERE r.referrer_user_id = :uid GROUP BY r.status
                """
            ),
            {"uid": user_id},
        ).fetchall()

        rows = connection.execute(
            text(
                """
                SELECT r.id, r.status, COALESCE(NULLIF(BTRIM(i.display_name), ''), h.handle, 'Member') AS display_name,
                       r.created_at,
                       r.qualified_at,
                       COALESCE(e.credited_seconds, 0)  AS credited_seconds,
                       COALESCE(e.meaningful_events, 0) AS meaningful_events
                  FROM one_referral_visible_relationships r
                  LEFT JOIN actor_identity_cache i ON i.user_id = r.referred_user_id
                  LEFT JOIN one_referral_display_handles h ON h.user_id = r.referred_user_id
                  LEFT JOIN LATERAL (
                        SELECT COALESCE((SELECT credited_active_seconds FROM one_referral_presence_progress p
                          WHERE p.user_id=r.referred_user_id AND p.period_id=r.scoring_period_id
                            AND p.relationship_id=r.id),0) AS credited_seconds,
                        CASE WHEN r.scoring_period_id IS NULL THEN
                          (SELECT COUNT(*) FROM one_referral_events s
                            WHERE s.user_id=r.referred_user_id AND s.event_type='product_usage'
                              AND s.server_timestamp>=r.created_at)
                        ELSE (SELECT COUNT(*) FROM one_referral_completions c
                          JOIN one_referral_scoring_periods p ON p.period_id=r.scoring_period_id
                          WHERE c.user_id=r.referred_user_id AND c.id>p.completion_floor
                            AND c.completed_at>=r.created_at AND c.completed_at>=p.starts_at
                            AND c.completed_at<=c.recorded_at) END AS meaningful_events
                  ) e ON TRUE
                 WHERE r.referrer_user_id = :uid
                 ORDER BY r.created_at DESC, r.id DESC
                 LIMIT :limit OFFSET :offset
                """
            ),
            {"uid": user_id, "limit": limit, "offset": offset},
        ).fetchall()

    # Counts must cover every referral relationship, not just the 50 shown in
    # the Recent list below — a referrer with 63 referrals still sees 63
    # counted, even though only 50 render as rows.
    qualified = sum(row.total for row in all_statuses if row.status == QUALIFIED)
    in_progress = sum(
        row.total for row in all_statuses if public_status(row.status) == "In progress"
    )
    under_review = sum(
        row.total for row in all_statuses if public_status(row.status) == "Under review"
    )

    referrals = []
    for row in rows:
        credited = int(row.credited_seconds or 0)
        # Never show more than the bar itself: a person who somehow banked extra
        # seconds is still just "done", and 17 of 15 reads like a bug.
        active_minutes = min(credited // 60, required_minutes)
        referrals.append(
            {
                "id": str(row.id),
                "display_name": row.display_name,
                "status": public_status(row.status),
                "step": FUNNEL_STEP_LABELS.get(row.status, "In progress"),
                "started_on": (row.created_at or _now()).date().isoformat(),
                "active_minutes": active_minutes,
                "required_minutes": required_minutes,
                "meaningful_events": int(row.meaningful_events or 0),
                "required_events": 1,
            }
        )

    return {
        "slug": code["slug"],
        "link": f"{referral_base_url()}/r/{code['slug']}",
        # These are accepted link openings, including QR navigation. They are
        # not unique visitors; preview bots are excluded by the resolver.
        "link_open_count": int(opens.link_open_count or 0) if opens else 0,
        "last_opened_at": opens.last_opened_at.isoformat()
        if opens and opens.last_opened_at
        else None,
        "qualified_count": qualified,
        "joined_count": joined,
        "total_count": joined,
        "next_offset": offset + limit
        if offset + limit < sum(row.total for row in all_statuses)
        else None,
        "in_progress_count": in_progress,
        "under_review_count": under_review,
        "required_active_minutes": required_minutes,
        "new_users_only": policy.new_users_only,
        "referrals": referrals,
    }


# Link-preview bots and messaging crawlers open a referral URL the moment it is
# pasted into a chat. They must never consume an attribution: the first eligible
# attribution wins, so a crawler that took one would spend the invitation before
# the human ever clicked it.
_CRAWLER_MARKERS = (
    "bot",
    "crawler",
    "spider",
    "preview",
    "facebookexternalhit",
    "whatsapp",
    "telegrambot",
    "slackbot",
    "twitterbot",
    "linkedinbot",
    "discordbot",
    "embedly",
    "quora link preview",
    "pinterest",
    "redditbot",
    "applebot",
    "skypeuripreview",
    "vkshare",
    "w3c_validator",
    "curl",
    "wget",
    "python-requests",
)


def looks_like_a_crawler(user_agent: str | None) -> bool:
    text = (user_agent or "").strip().lower()
    if not text:
        # No user agent at all is not a browser either. Fail closed: refusing to
        # create an attribution costs a real person nothing (the link still
        # works, it just re-resolves), while creating one for a crawler costs
        # the referrer their invitation.
        return True
    return any(marker in text for marker in _CRAWLER_MARKERS)


def resolve_slug_for_attribution(
    slug: str,
    *,
    user_agent: str | None = None,
    source: str | None = None,
    campaign: str | None = None,
    landing_route: str | None = None,
    installation_reference_hash: str | None = None,
) -> dict:
    """Open a referral link. Creates the attribution server-side, before sign-in.

    Returns the SAME shape for an invalid slug, a disabled slug and a slug whose
    owner no longer exists: `{"status": "unavailable"}`. Distinguishing them
    would turn this endpoint into an oracle for which slugs are real, which is
    the first step of enumerating the people who hold them.
    """
    normalized = normalize_slug(slug)
    if not is_valid_slug(normalized):
        return {"status": "unavailable"}

    try:
        policy = get_active_policy()
    except ReferralProgramDisabled:
        return {"status": "unavailable"}

    if looks_like_a_crawler(user_agent):
        # Resolve nothing, record nothing, and say nothing different.
        return {"status": "unavailable"}

    with get_db_connection() as connection:
        code = connection.execute(
            text(
                """
                SELECT id, owner_user_id
                  FROM one_referral_codes
                 WHERE normalized_slug = :slug AND status = 'active'
                 LIMIT 1
                 FOR SHARE
                """
            ),
            {"slug": normalized},
        ).fetchone()
        if code is None:
            return {"status": "unavailable"}

        row = connection.execute(
            text(
                """
                INSERT INTO one_referral_attributions
                  (referral_code_id, referrer_user_id, source, campaign,
                   landing_route, installation_reference_hash, policy_version,
                   expires_at)
                VALUES
                  (:code_id, :owner, :source, :campaign,
                   :landing_route, :install_hash, :version,
                   NOW() + make_interval(days => :window_days))
                RETURNING id
                """
            ),
            {
                "code_id": code.id,
                "owner": code.owner_user_id,
                "source": (source or None),
                "campaign": (campaign or None),
                "landing_route": (landing_route or None),
                "install_hash": (installation_reference_hash or None),
                "version": policy.version,
                "window_days": policy.attribution_window_days,
            },
        ).fetchone()

    return {"status": "created", "attribution_id": str(row.id)}


def bind_attribution(attribution_id: str, user_id: str) -> dict:
    """Attach a pending attribution to the person who just signed in.

    Every rejection returns a reason the CALLER may see, because these are all
    things about the caller's own account rather than about the referrer.
    Nothing here says anything about who the referrer is.
    """
    with get_db_connection() as connection:
        connection.execute(text("SELECT pg_advisory_xact_lock(332,1)"))
        attribution = connection.execute(
            text(
                """
                SELECT id, referrer_user_id, policy_version, status, expires_at,first_seen_at
                  FROM one_referral_attributions
                 WHERE id = CAST(:aid AS UUID)
                 LIMIT 1 FOR UPDATE
                """
            ),
            {"aid": attribution_id},
        ).fetchone()

        if attribution is None:
            return {"status": "unavailable"}
        if attribution.status != "pending":
            return {"status": "already_used"}
        if attribution.expires_at <= _now():
            return {"status": "expired"}
        from hushh_mcp.services.one_referral_period_service import active_period

        period = active_period(connection)
        if period and attribution.first_seen_at < period.starts_at:
            return {"status": "expired"}
        if attribution.referrer_user_id == user_id:
            # Opening your own link is not fraud, it is curiosity. Say nothing
            # accusatory and simply do not create anything.
            connection.execute(
                text("""UPDATE one_referral_attributions SET status = 'discarded'
                        WHERE id = CAST(:aid AS UUID) AND status = 'pending'"""),
                {"aid": attribution_id},
            )
            return {"status": "self_referral"}

        existing = connection.execute(
            text(
                """
                SELECT 1 FROM one_referral_relationships
                 WHERE referred_user_id = :uid LIMIT 1
                """
            ),
            {"uid": user_id},
        ).fetchone()
        if existing:
            # First eligible attribution wins. A later link cannot replace it.
            return {"status": "already_referred"}

        policy = get_active_policy()
        if policy.new_users_only:
            predates = connection.execute(
                text(
                    """
                    SELECT 1
                      FROM actor_profiles ap
                     WHERE ap.user_id = :uid
                       AND ap.created_at < (
                             SELECT first_seen_at
                               FROM one_referral_attributions
                              WHERE id = CAST(:aid AS UUID)
                           )
                    """
                ),
                {"uid": user_id, "aid": attribution_id},
            ).fetchone()
            if predates:
                # The account existed before the link was ever opened, so this
                # is not a new member the referrer brought in.
                return {"status": "existing_user"}

        connection.execute(
            text(
                """
                UPDATE one_referral_attributions
                   SET bound_user_id = :uid, bound_at = NOW(), status = 'bound'
                 WHERE id = CAST(:aid AS UUID) AND status = 'pending'
                """
            ),
            {"uid": user_id, "aid": attribution_id},
        )
        inserted = connection.execute(
            text(
                """
                INSERT INTO one_referral_relationships
                  (attribution_id, referrer_user_id, referred_user_id,
                   policy_version, status, signed_up_at,scoring_period_id)
                VALUES
                  (CAST(:aid AS UUID), :referrer, :uid, :version,
                   'signed_up', NOW(),:period)
                ON CONFLICT DO NOTHING
                RETURNING id
                """
            ),
            {
                "aid": attribution_id,
                "referrer": attribution.referrer_user_id,
                "uid": user_id,
                "version": attribution.policy_version,
                "period": period.period_id if period else None,
            },
        ).fetchone()
        if inserted is not None:
            from hushh_mcp.services.one_referral_activity_service import record_referral_activity

            record_referral_activity(
                connection, user_id=attribution.referrer_user_id, relationship_id=str(inserted.id)
            )

    logger.info("referral.attribution_bound", extra={"policy_version": attribution.policy_version})
    return {"status": "bound"}


# ---------------------------------------------------------------------------
# Qualification: verified setup, phone and successful product usage
# ---------------------------------------------------------------------------
# Advance one legal state at a time so the database transition guard remains
# authoritative. `engaging` is reached only after verified product usage.
_FUNNEL_ORDER = (ATTRIBUTED, SIGNED_UP, PHONE_VERIFIED, ONBOARDED, ENGAGING)

_STEP_SQL = {
    SIGNED_UP: text(
        "UPDATE one_referral_relationships"
        "   SET status = 'signed_up', signed_up_at = COALESCE(signed_up_at, :ts)"
        " WHERE id = :rid"
    ),
    PHONE_VERIFIED: text(
        "UPDATE one_referral_relationships"
        "   SET status = 'phone_verified', phone_verified_at = COALESCE(phone_verified_at, :ts)"
        " WHERE id = :rid"
    ),
    ONBOARDED: text(
        "UPDATE one_referral_relationships"
        "   SET status = 'onboarded', onboarded_at = COALESCE(onboarded_at, :ts)"
        " WHERE id = :rid"
    ),
    ENGAGING: text(
        "UPDATE one_referral_relationships"
        "   SET status = 'engaging', engagement_started_at = COALESCE(engagement_started_at, :ts)"
        " WHERE id = :rid"
    ),
}

_TARGET_SQL = {
    QUALIFIED: text(
        "UPDATE one_referral_relationships"
        "   SET status = 'qualified', qualified_at = :ts"
        " WHERE id = :rid"
    ),
    UNDER_REVIEW: text(
        "UPDATE one_referral_relationships SET status = 'under_review' WHERE id = :rid"
    ),
    REJECTED: text(
        "UPDATE one_referral_relationships"
        "   SET status = 'rejected', rejected_at = :ts"
        " WHERE id = :rid"
    ),
    EXPIRED: text(
        "UPDATE one_referral_relationships"
        "   SET status = 'expired', expired_at = :ts"
        " WHERE id = :rid"
    ),
}


def sync_referral_qualification_from_onboarding(referred_user_id: str) -> dict:
    """Compatibility entrypoint for setup, identity and product-usage hooks.

    The same relationship lock protects status, the activity upgrade, the
    canonical qualification event and the durable scoring job. Login/setup
    alone never qualifies. Every prerequisite comes from persisted server state.
    """
    try:
        policy = get_active_policy()
    except ReferralProgramDisabled:
        return {"status": "program_disabled"}

    with get_db_connection() as connection:
        relationship = connection.execute(
            text(
                """
                SELECT id, status, referrer_user_id, created_at, internal_reason_code, policy_version,scoring_period_id
                  FROM one_referral_relationships
                 WHERE referred_user_id = :uid
                 LIMIT 1
                 FOR UPDATE
                """
            ),
            {"uid": referred_user_id},
        ).fetchone()
        if relationship is None:
            return {"status": "not_referred"}
        if relationship.status in TERMINAL_STATES or relationship.status == QUALIFIED:
            return {"status": "no_change", "relationship_status": relationship.status}
        from hushh_mcp.services.one_referral_period_service import active_period

        period = active_period(connection)
        if period and relationship.scoring_period_id != period.period_id:
            return {"status": "outside_scoring_period"}
        pinned = connection.execute(
            text("SELECT * FROM one_referral_policies WHERE version=:version"),
            {"version": relationship.policy_version},
        ).fetchone()
        if pinned is None:
            raise ReferralServiceError("relationship qualification policy is unavailable")
        policy = _row_to_policy(pinned)

        vault_row = connection.execute(
            text("SELECT setup_completed, setup_completed_at FROM vault_keys WHERE user_id = :uid"),
            {"uid": referred_user_id},
        ).fetchone()
        identity_row = connection.execute(
            text("SELECT phone_verified FROM actor_identity_cache WHERE user_id = :uid"),
            {"uid": referred_user_id},
        ).fetchone()

        onboarding_complete = bool(vault_row and vault_row.setup_completed)
        onboarded_at = (
            datetime.fromtimestamp(vault_row.setup_completed_at / 1000, tz=timezone.utc)
            if vault_row and vault_row.setup_completed_at
            else None
        )
        phone_verified = bool(identity_row and identity_row.phone_verified)
        usage = connection.execute(
            text("""
            SELECT server_timestamp FROM one_referral_events
             WHERE user_id=:uid AND event_type='product_usage'
               AND server_timestamp >= :joined
               AND server_timestamp >= :onboarded AND server_timestamp < :deadline
             ORDER BY server_timestamp LIMIT 1
        """),
            {
                "uid": referred_user_id,
                "joined": relationship.created_at,
                "onboarded": onboarded_at or _now(),
                "deadline": relationship.created_at
                + timedelta(days=policy.qualification_window_days),
            },
        ).fetchone()

        if period:
            from hushh_mcp.services.one_referral_presence_service import get_presence_progress

            progress = get_presence_progress(
                connection,
                user_id=referred_user_id,
                relationship_id=str(relationship.id),
                period_id=period.period_id,
                eligible_since=max(
                    period.starts_at, relationship.created_at, onboarded_at or _now()
                ),
                deadline=relationship.created_at + timedelta(days=policy.qualification_window_days),
            )
            # In this immutable period a completed activity OR bounded active
            # time is sufficient; generic replies never stand in for a task.
            verified_usage = bool(
                progress["verified_completed_actions"] or progress["qualified_by_presence"]
            )
        else:
            verified_usage = bool(usage)

        decision = evaluate(
            QualificationInput(
                status=relationship.status,
                phone_verified=phone_verified,
                onboarding_complete=onboarding_complete,
                risk_level="high"
                if relationship.internal_reason_code == "risk_high"
                else "medium"
                if relationship.internal_reason_code == "risk_medium"
                else "low",
                verified_product_usage=verified_usage,
            ),
            policy,
        )
        if not decision.changed:
            # Setup advances only through its real steps; engagement is a later event.
            if onboarding_complete and phone_verified and relationship.status in _FUNNEL_ORDER:
                start = _FUNNEL_ORDER.index(relationship.status)
                for step in _FUNNEL_ORDER[start + 1 : _FUNNEL_ORDER.index(ONBOARDED) + 1]:
                    connection.execute(
                        _STEP_SQL[step], {"ts": onboarded_at or _now(), "rid": relationship.id}
                    )
            return {"status": "no_change", "relationship_status": relationship.status}

        # Qualification occurs when every prerequisite is verified together.
        # A replay of old usage cannot backdate a time-limited flash award.
        now = _now()
        if relationship.status in _FUNNEL_ORDER:
            start = _FUNNEL_ORDER.index(relationship.status)
            for step in _FUNNEL_ORDER[start + 1 :]:
                step_ts = onboarded_at if step == ONBOARDED and onboarded_at else now
                connection.execute(_STEP_SQL[step], {"ts": step_ts, "rid": relationship.id})
        connection.execute(_TARGET_SQL[decision.target_status], {"ts": now, "rid": relationship.id})

        if decision.target_status == QUALIFIED:
            from hushh_mcp.services.one_referral_activity_service import record_referral_activity

            record_referral_activity(
                connection,
                user_id=relationship.referrer_user_id,
                relationship_id=str(relationship.id),
                qualified=True,
            )
            # Same transaction as the UPDATE above: the relationship
            # reaching `qualified`, the canonical qualification event, and
            # the durable scoring job either all commit together or none do.
            enqueue_scoring_work(
                connection,
                relationship_id=str(relationship.id),
                user_id=relationship.referrer_user_id,
            )

    logger.info(
        "referral.qualification_transition",
        extra={"policy_version": policy.version, "status": decision.target_status},
    )
    return {"status": "updated", "relationship_status": decision.target_status}
