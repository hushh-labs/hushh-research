"""Owner-bound server presence, without activity awards or client durations.

Every accepted interval ends at the server clock. One locked owner/period row
unions intervals from all devices; the original session model holds replay state.
The authenticated owner comes from the route, never a request-body owner field.
"""

from datetime import datetime, timedelta
from uuid import UUID

from sqlalchemy import text

from db.db_client import get_db_connection

REQUIRED_SECONDS = 900
MAX_INTERVAL_SECONDS = 30
MAX_GAP_SECONDS = 90
RECENT_INTERACTION_SECONDS = 60
MAX_SESSIONS = 64
_PENDING = ("attributed", "signed_up", "phone_verified", "onboarded", "engaging", "under_review")

_ELIGIBILITY_SQL = """
 SELECT r.id AS relationship_id,r.status,p.period_id,p.starts_at,p.completion_floor,
   GREATEST(p.starts_at,r.created_at,to_timestamp(v.setup_completed_at/1000.0)) AS eligible_since,
   r.created_at+rules.qualification_window_days*INTERVAL '1 day' AS deadline,
   COALESCE(v.setup_completed,FALSE) AND v.setup_completed_at IS NOT NULL
     AND COALESCE(identity.phone_verified,FALSE) AS eligible
 FROM one_referral_relationships r
 JOIN one_referral_attributions a ON a.id=r.attribution_id
 CROSS JOIN one_referral_active_period p
 JOIN one_referral_policies rules ON rules.version=r.policy_version
 LEFT JOIN vault_keys v ON v.user_id=r.referred_user_id
 LEFT JOIN actor_identity_cache identity ON identity.user_id=r.referred_user_id
 WHERE r.referred_user_id=:uid AND r.scoring_period_id=p.period_id
   AND a.first_seen_at>=p.starts_at
   AND NOT EXISTS(SELECT 1 FROM account_deletion_tombstones t
     WHERE t.user_id_hash='sha256:'||encode(sha256(convert_to(:uid,'UTF8')),'hex'))
"""


def _server_now(connection) -> datetime:
    return connection.execute(text("SELECT date_trunc('second',clock_timestamp())")).scalar_one()


def _empty_progress() -> dict:
    return {
        "credited_seconds": 0,
        "required_seconds": REQUIRED_SECONDS,
        "ready_at": None,
        "qualified_by_presence": False,
        "meaningful_events": 0,
        "verified_completed_actions": 0,
    }


def get_presence_progress(
    connection,
    *,
    user_id: str,
    relationship_id: str,
    period_id: str,
    eligible_since: datetime,
    deadline: datetime,
) -> dict:
    """Read trusted evidence in the caller's qualification transaction.

    The caller may already hold the relationship lock. This read takes no
    presence/session locks, so it cannot reverse the writer's lock order.
    Persisted readiness remains usable after the deadline if it was earned before it.
    """
    eligibility = connection.execute(text(_ELIGIBILITY_SQL), {"uid": user_id}).fetchone()
    if (
        eligibility is None
        or not eligibility.eligible
        or str(eligibility.relationship_id) != str(relationship_id)
        or eligibility.period_id != period_id
        or eligibility.status not in (*_PENDING, "qualified")
    ):
        return _empty_progress()
    start = max(eligible_since, eligibility.eligible_since)
    end = min(deadline, eligibility.deadline)
    row = connection.execute(
        text("""SELECT credited_active_seconds,ready_at,
          COALESCE((SELECT MIN(lower(part)) FROM unnest(covered_intervals) part),:start) AS first_at
          FROM one_referral_presence_progress
          WHERE user_id=:uid AND period_id=:period AND relationship_id=CAST(:rid AS UUID)"""),
        {"uid": user_id, "period": period_id, "rid": str(relationship_id), "start": start},
    ).fetchone()
    completed = connection.execute(
        text("""SELECT COUNT(*) FROM one_referral_completions
          WHERE user_id=:uid AND id>:floor AND completed_at>=:start
            AND completed_at<:deadline AND completed_at<=recorded_at"""),
        {"uid": user_id, "floor": eligibility.completion_floor, "start": start, "deadline": end},
    ).scalar_one()
    # A later setup boundary must not reuse time credited before that boundary.
    seconds = int(row.credited_active_seconds) if row and row.first_at >= start else 0
    ready = row.ready_at if row and seconds >= REQUIRED_SECONDS and row.ready_at < end else None
    return {
        "credited_seconds": seconds,
        "required_seconds": REQUIRED_SECONDS,
        "ready_at": ready,
        "qualified_by_presence": ready is not None,
        "meaningful_events": int(completed),
        "verified_completed_actions": int(completed),
    }


def _progress(connection, user_id, eligibility):
    return get_presence_progress(
        connection,
        user_id=user_id,
        relationship_id=str(eligibility.relationship_id),
        period_id=eligibility.period_id,
        eligible_since=eligibility.eligible_since,
        deadline=eligibility.deadline,
    )


def _response(progress, now, *, status, recorded=False, period_id=None, sequence=None):
    return {
        **progress,
        "ready_at": progress["ready_at"].isoformat() if progress["ready_at"] else None,
        "server_now": now.isoformat(),
        "status": status,
        "recorded": recorded,
        "period_id": period_id,
        "sequence": sequence,
    }


def _session(connection, *, user_id, eligibility, client_session_id, now):
    params = {"uid": user_id, "period": eligibility.period_id, "client": client_session_id}
    row = connection.execute(
        text("""SELECT * FROM one_agent_engagement_sessions
          WHERE user_id=:uid AND presence_period_id=:period AND client_session_id=:client
          FOR UPDATE"""),
        params,
    ).fetchone()
    if row:
        return row
    # Client restarts cannot grow the replay table without bound in one period.
    count = connection.execute(
        text("""SELECT COUNT(*) FROM one_agent_engagement_sessions
      WHERE user_id=:uid AND presence_period_id=:period"""),
        params,
    ).scalar_one()
    if count >= MAX_SESSIONS:
        deleted = connection.execute(
            text("""DELETE FROM one_agent_engagement_sessions WHERE id=(
              SELECT id FROM one_agent_engagement_sessions WHERE user_id=:uid
                AND presence_period_id=:period AND last_heartbeat_at<:stale
              ORDER BY last_heartbeat_at LIMIT 1) RETURNING id"""),
            {**params, "stale": now - timedelta(seconds=MAX_GAP_SECONDS)},
        ).fetchone()
        if deleted is None:
            return None
    return connection.execute(
        text("""INSERT INTO one_agent_engagement_sessions
          (user_id,agent_key,client_session_id,started_at,last_heartbeat_at,
            presence_period_id,presence_relationship_id)
          VALUES(:uid,'referral_presence',:client,:now,:now,:period,CAST(:rid AS UUID))
          RETURNING *"""),
        {**params, "now": now, "rid": str(eligibility.relationship_id)},
    ).fetchone()


def _interval_start(session, eligibility, now, foreground):
    elapsed = (now - session.last_heartbeat_at).total_seconds()
    interaction = session.presence_last_interaction_at
    if (
        not foreground
        or not session.presence_foreground
        or interaction is None
        or not 0 < elapsed <= MAX_GAP_SECONDS
        or not 0 <= (now - interaction).total_seconds() <= RECENT_INTERACTION_SECONDS
    ):
        return None
    start = max(
        session.last_heartbeat_at,
        now - timedelta(seconds=MAX_INTERVAL_SECONDS),
        interaction,
        eligibility.eligible_since,
    )
    if start.microsecond:
        start = start.replace(microsecond=0) + timedelta(seconds=1)
    return start if start < now else None


def record_presence(
    user_id: str,
    *,
    client_session_id: UUID,
    sequence: int,
    foreground: bool,
    recent_interaction: bool,
) -> dict:
    """Accept one authenticated presence beat; never qualify or award inline.

    Relationship -> owner/period progress -> session is the write lock order.
    The route calls qualification only after this transaction has committed.
    """
    if not isinstance(user_id, str) or not user_id.strip():
        raise ValueError("presence_owner_required")
    if type(sequence) is not int or not 0 <= sequence <= 2**63 - 1:
        raise ValueError("presence_sequence_invalid")
    if type(foreground) is not bool or type(recent_interaction) is not bool:
        raise ValueError("presence_flags_require_booleans")
    try:
        client_id = str(UUID(str(client_session_id)))
    except (ValueError, TypeError, AttributeError) as exc:
        raise ValueError("presence_client_session_invalid") from exc
    with get_db_connection() as connection:
        eligibility = connection.execute(
            text(_ELIGIBILITY_SQL + " FOR UPDATE OF r"),
            {"uid": user_id},
        ).fetchone()
        now = _server_now(connection)
        if eligibility is None:
            return _response(_empty_progress(), now, status="not_referred")
        progress = _progress(connection, user_id, eligibility)
        if not eligibility.eligible or eligibility.status not in _PENDING:
            return _response(progress, now, status="not_eligible", period_id=eligibility.period_id)
        if progress["qualified_by_presence"]:
            return _response(progress, now, status="ready", period_id=eligibility.period_id)
        if now >= eligibility.deadline or now < eligibility.eligible_since:
            return _response(
                progress, now, status="outside_window", period_id=eligibility.period_id
            )
        connection.execute(
            text("""INSERT INTO one_referral_presence_progress
          (user_id,period_id,relationship_id,updated_at)
          VALUES(:uid,:period,CAST(:rid AS UUID),:now) ON CONFLICT DO NOTHING"""),
            {
                "uid": user_id,
                "period": eligibility.period_id,
                "rid": str(eligibility.relationship_id),
                "now": now,
            },
        )
        connection.execute(
            text("""SELECT user_id FROM one_referral_presence_progress
          WHERE user_id=:uid AND period_id=:period FOR UPDATE"""),
            {"uid": user_id, "period": eligibility.period_id},
        ).fetchone()
        session = _session(
            connection,
            user_id=user_id,
            eligibility=eligibility,
            client_session_id=client_id,
            now=now,
        )
        if session is None:
            return _response(progress, now, status="session_limit", period_id=eligibility.period_id)
        if sequence <= session.presence_sequence:
            return _response(
                progress,
                now,
                status="replayed",
                period_id=eligibility.period_id,
                sequence=session.presence_sequence,
            )
        if now < session.last_heartbeat_at:
            return _response(
                progress,
                now,
                status="clock_reversed",
                period_id=eligibility.period_id,
                sequence=session.presence_sequence,
            )
        start = _interval_start(session, eligibility, now, foreground)
        connection.execute(
            text("""UPDATE one_agent_engagement_sessions
          SET last_heartbeat_at=:now,presence_sequence=:seq,presence_foreground=:foreground,
            presence_last_interaction_at=CASE WHEN :interaction AND :foreground THEN :now
              ELSE presence_last_interaction_at END,
            credited_active_seconds=credited_active_seconds+:credit
          WHERE id=:id"""),
            {
                "id": session.id,
                "now": now,
                "seq": sequence,
                "foreground": foreground,
                "interaction": recent_interaction,
                "credit": int((now - start).total_seconds()) if start else 0,
            },
        )
        if start is not None:
            connection.execute(
                text("""UPDATE one_referral_presence_progress
              SET covered_intervals=covered_intervals+tstzmultirange(tstzrange(:start,:now,'[)')),
                  updated_at=:now WHERE user_id=:uid AND period_id=:period"""),
                {"start": start, "now": now, "uid": user_id, "period": eligibility.period_id},
            )
        return _response(
            _progress(connection, user_id, eligibility),
            now,
            status="recorded",
            recorded=True,
            period_id=eligibility.period_id,
            sequence=sequence,
        )
