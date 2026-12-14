"""Bounded recovery of verified usage, ended rounds and published standings."""

import time
from datetime import datetime, timezone

from sqlalchemy import text

from db.db_client import get_db_connection
from hushh_mcp.services.one_referral_activity_service import reconcile_product_activity
from hushh_mcp.services.one_referral_challenge_service import get_challenge_status
from hushh_mcp.services.one_referral_period_service import active_period
from hushh_mcp.services.one_referral_program_settings_service import get_active_program_settings
from hushh_mcp.services.one_referral_scoring_service import publish_leaderboard_snapshot
from hushh_mcp.services.one_referral_service import sync_referral_qualification_from_onboarding
from hushh_mcp.services.one_referral_weekly_award_service import finalize_reward_round

# Match get_presence_progress: completion and presence use the same owner,
# current signup, setup boundary, and exclusive qualification deadline. Generic
# replies deliberately supply neither expiry protection nor a recovery candidate.
_CURRENT_PERIOD_PROOF_SQL = """
 EXISTS (
   SELECT 1 FROM one_referral_active_period current_period
   JOIN one_referral_attributions attribution ON attribution.id=r.attribution_id
   JOIN vault_keys vault ON vault.user_id=r.referred_user_id
   JOIN actor_identity_cache identity ON identity.user_id=r.referred_user_id
   WHERE r.scoring_period_id=current_period.period_id
     AND attribution.first_seen_at>=current_period.starts_at
     AND identity.phone_verified AND vault.setup_completed
     AND vault.setup_completed_at IS NOT NULL
     AND (
       EXISTS (SELECT 1 FROM one_referral_completions completion
         WHERE completion.user_id=r.referred_user_id
           AND completion.id>current_period.completion_floor
           AND completion.completed_at>=GREATEST(current_period.starts_at,r.created_at,
             to_timestamp(vault.setup_completed_at/1000.0))
           AND completion.completed_at<r.created_at+policy.qualification_window_days*INTERVAL '1 day'
           AND completion.completed_at<=completion.recorded_at)
       OR EXISTS (SELECT 1 FROM one_referral_presence_progress progress
         WHERE progress.user_id=r.referred_user_id AND progress.relationship_id=r.id
           AND progress.period_id=current_period.period_id
           AND progress.credited_active_seconds>=current_period.required_active_seconds
           AND progress.ready_at>=GREATEST(current_period.starts_at,r.created_at,
             to_timestamp(vault.setup_completed_at/1000.0))
           AND progress.ready_at<r.created_at+policy.qualification_window_days*INTERVAL '1 day'
           AND NOT EXISTS (SELECT 1 FROM unnest(progress.covered_intervals) part
             WHERE lower(part)<GREATEST(current_period.starts_at,r.created_at,
               to_timestamp(vault.setup_completed_at/1000.0))))
     )
 )
"""


def _current_period_candidates(connection, limit):
    connection.execute(
        text(f"""
          WITH overdue AS (
            SELECT r.id FROM one_referral_relationships r
             JOIN one_referral_policies policy ON policy.version=r.policy_version
            WHERE r.status IN ('signed_up','phone_verified','onboarded','engaging')
              AND r.created_at+policy.qualification_window_days*INTERVAL '1 day'<=NOW()
              AND NOT EXISTS (SELECT 1 FROM account_deletion_tombstones t
                WHERE t.user_id_hash='sha256:'||encode(sha256(convert_to(r.referred_user_id,'UTF8')),'hex'))
              AND NOT ({_CURRENT_PERIOD_PROOF_SQL})
            ORDER BY r.created_at,r.id LIMIT :limit FOR UPDATE OF r SKIP LOCKED
          ) UPDATE one_referral_relationships SET status='expired',expired_at=NOW()
             WHERE id IN(SELECT id FROM overdue)
        """),  # nosec B608 -- fixed authored proof predicate; limit is bound.
        {"limit": limit},
    )
    return connection.execute(
        text(f"""
          SELECT r.referred_user_id AS user_id FROM one_referral_visible_relationships r
           JOIN one_referral_policies policy ON policy.version=r.policy_version
          WHERE r.status IN ('signed_up','phone_verified','onboarded','engaging')
            AND NOT EXISTS (SELECT 1 FROM account_deletion_tombstones t
              WHERE t.user_id_hash='sha256:'||encode(sha256(convert_to(r.referred_user_id,'UTF8')),'hex'))
            AND ({_CURRENT_PERIOD_PROOF_SQL})
          ORDER BY r.created_at,r.id LIMIT :limit
        """),  # nosec B608 -- fixed authored proof predicate; limit is bound.
        {"limit": limit},
    ).fetchall()


def reconcile_pending_activity(limit=20, deadline=None):
    if deadline is not None and time.monotonic() >= deadline:
        return 0
    with get_db_connection() as connection:
        connection.execute(text("SET LOCAL statement_timeout='10s'"))
        if active_period(connection):
            rows = _current_period_candidates(connection, limit)
            reconcile = sync_referral_qualification_from_onboarding
        else:
            rows = _legacy_candidates(connection, limit)
            reconcile = reconcile_product_activity
    for row in rows:
        if deadline is not None and time.monotonic() >= deadline:
            break
        reconcile(row.user_id)
    return len(rows)


def _legacy_candidates(connection, limit):
    connection.execute(
        text("""
          WITH overdue AS (
            SELECT r.id FROM one_referral_relationships r
             JOIN one_referral_policies p ON p.version=r.policy_version
            WHERE r.status IN ('signed_up','phone_verified','onboarded','engaging')
              AND r.created_at+p.qualification_window_days*INTERVAL '1 day'<=NOW()
              AND NOT EXISTS (SELECT 1 FROM one_referral_events e JOIN vault_keys v ON v.user_id=e.user_id
                JOIN actor_identity_cache i ON i.user_id=e.user_id
               WHERE e.user_id=r.referred_user_id AND e.event_type='product_usage'
                 AND i.phone_verified AND v.setup_completed
                 AND e.server_timestamp>=GREATEST(r.created_at,to_timestamp(v.setup_completed_at/1000.0))
                 AND e.server_timestamp<r.created_at+p.qualification_window_days*INTERVAL '1 day')
            ORDER BY r.created_at LIMIT :limit FOR UPDATE OF r SKIP LOCKED
          ) UPDATE one_referral_relationships SET status='expired',expired_at=NOW()
             WHERE id IN(SELECT id FROM overdue)
        """),
        {"limit": limit},
    )
    return connection.execute(
        text("""
          SELECT DISTINCT e.user_id FROM one_referral_events e
           LEFT JOIN one_referral_relationships r ON r.referred_user_id=e.user_id
          WHERE e.event_type='product_usage'
            AND NOT EXISTS (
              SELECT 1 FROM account_deletion_tombstones t
               WHERE t.user_id_hash='sha256:'||encode(sha256(convert_to(e.user_id,'UTF8')),'hex')
            )
            AND (
            e.scored_at IS NULL
            OR (r.status IN ('signed_up','phone_verified','onboarded','engaging')
                AND EXISTS (SELECT 1 FROM actor_identity_cache i JOIN vault_keys v ON v.user_id=i.user_id
                   WHERE i.user_id=e.user_id AND i.phone_verified AND v.setup_completed
                     AND e.server_timestamp>=to_timestamp(v.setup_completed_at/1000.0))
                AND e.server_timestamp>=r.created_at
                AND e.server_timestamp<r.created_at+(SELECT qualification_window_days*INTERVAL '1 day'
                   FROM one_referral_policies WHERE version=r.policy_version)))
          ORDER BY e.user_id LIMIT :limit
        """),
        {"limit": limit},
    ).fetchall()


def publish_dashboard_state():
    snapshot = publish_leaderboard_snapshot()
    get_challenge_status()
    settings = get_active_program_settings()
    if settings.feature_active:
        with get_db_connection() as connection:
            due = connection.execute(
                text("""
              SELECT cutoff_at,timezone FROM one_referral_reward_rounds
               WHERE cutoff_at<=:now AND status IN ('scheduled','ended','reconciling')
                 AND NOT EXISTS(SELECT 1 FROM one_referral_scoring_jobs j
                  JOIN one_referral_relationships r ON r.id=j.relationship_id
                  WHERE r.qualified_at<one_referral_reward_rounds.cutoff_at AND j.status<>'completed')
               ORDER BY cutoff_at LIMIT 3
            """),
                {"now": datetime.now(timezone.utc)},
            ).fetchall()
        for row in due:
            finalize_reward_round(row.cutoff_at, row.timezone)
    return snapshot.entry_count
