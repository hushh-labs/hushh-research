"""Fresh visible progression without rewriting earned history.

Only completion receipts minted by authoritative product writers enter the
active score projection. Analytics, signup and generic agent replies do not.
"""

from sqlalchemy import text

from db.db_client import get_db_connection
from hushh_mcp.services.one_referral_completion_coverage import (
    VERIFIED_UAT_SOURCES,
    CompletionRuntime,
    completion_coverage_blockers,
)

_REQUIRED_CAPABILITIES = frozenset(
    {
        "hub_completions",
        "confirmed_task_saves",
        "active_time_qualification",
        "matrix_period_projection",
    }
)
_IMPLEMENTED_CAPABILITIES = frozenset(
    {
        "hub_completions",
        "confirmed_task_saves",
        "active_time_qualification",
        "matrix_period_projection",
    }
)


def activation_blockers(coverage_scope="all_features") -> list[str]:
    """An inert installation must never silently become a partial rollout."""
    if coverage_scope not in {"all_features", "verified_sources"}:
        raise ValueError("unsupported scoring coverage")
    coverage = (
        completion_coverage_blockers((CompletionRuntime.SHARED,), sources=VERIFIED_UAT_SOURCES)
        if coverage_scope == "verified_sources"
        else completion_coverage_blockers()
    )
    return sorted(_REQUIRED_CAPABILITIES - _IMPLEMENTED_CAPABILITIES) + coverage


def active_period(connection):
    return connection.execute(text("SELECT * FROM one_referral_active_period")).fetchone()


def get_scoring_period_policy() -> dict | None:
    with get_db_connection() as connection:
        period = active_period(connection)
    if period is None:
        return None
    return {
        "period_id": period.period_id,
        "starts_at": period.starts_at.isoformat(),
        "points_per_completion": period.points_per_completion,
        "required_active_seconds": period.required_active_seconds,
        "qualification_rule": "completed_activity_or_active_time",
        "coverage_scope": period.coverage_scope,
    }


def matrix_projection_is_period_aware(connection) -> bool:
    """Require the installed, reviewed reader; code in another repo is not installation."""
    return bool(
        connection.execute(
            text("""
      SELECT COUNT(*)=2 FROM pg_proc p WHERE p.oid=ANY(ARRAY[
        to_regprocedure('metrics_dashboard.referral_rankings(integer,uuid)')::OID,
        to_regprocedure('metrics_dashboard.referral_rankings_for_viewer(integer,uuid,text)')::OID])
        AND p.prosecdef AND p.provolatile='s'
        AND strpos(pg_get_functiondef(p.oid),'one_referral_active_period')>0
        AND strpos(pg_get_functiondef(p.oid),'scoring_period_id')>0
    """)
        ).scalar()
    )


def activate_period(
    connection,
    *,
    period_id: str,
    environment: str,
    deployment_sha: str,
    coverage_scope="all_features",
):
    """Operator-only transaction; never called from a public route or migration.

    Deploy and verify the candidate first, drain writers, then activate. NOWAIT
    fences refuse a busy source rather than deadlocking with its award writer.
    Replaying the same identity returns its original start and watermarks.
    """
    if coverage_scope == "verified_sources" and environment != "uat":
        raise ValueError("verified-source rollout is authorized for UAT only")
    blockers = activation_blockers(coverage_scope)
    if blockers:
        raise RuntimeError("scoring activation unavailable: " + ", ".join(blockers))
    if not connection.in_transaction() or connection.connection.driver_connection.autocommit:
        raise ValueError("activation requires an explicit database transaction")
    if not matrix_projection_is_period_aware(connection):
        raise RuntimeError("install and verify the period-aware Matrix projection first")
    connection.execute(text("SET LOCAL lock_timeout='5s'"))
    connection.execute(text("SELECT pg_advisory_xact_lock(332,1)"))
    connection.execute(text("SELECT pg_advisory_xact_lock(332,2)"))
    connection.execute(text("LOCK TABLE one_referral_scoring_periods IN EXCLUSIVE MODE"))
    existing = connection.execute(
        text("SELECT * FROM one_referral_scoring_periods WHERE period_id=:period"),
        {"period": period_id},
    ).fetchone()
    if existing:
        if (
            existing.environment != environment
            or existing.deployment_sha != deployment_sha
            or existing.coverage_scope != coverage_scope
        ):
            raise ValueError("period identity is already bound to another deployment")
        return existing
    connection.execute(
        text("""
        LOCK TABLE one_referral_completions,one_referral_score_events,
          one_referral_attributions IN SHARE ROW EXCLUSIVE MODE NOWAIT
    """)
    )
    period = connection.execute(
        text("""
        INSERT INTO one_referral_scoring_periods
          (period_id,starts_at,completion_floor,score_floor,environment,deployment_sha,coverage_scope)
        SELECT :period,clock_timestamp(),
          COALESCE((SELECT MAX(id) FROM one_referral_completions),0),
          COALESCE((SELECT MAX(id) FROM one_referral_score_events),0),:env,:sha,:coverage
        RETURNING *
    """),
        {
            "period": period_id,
            "env": environment,
            "sha": deployment_sha,
            "coverage": coverage_scope,
        },
    ).fetchone()
    # Publish zero in the same fenced transaction. Matrix never falls back to a
    # historical publication while waiting for a scheduler or the first app read.
    published = connection.execute(
        text("""
      INSERT INTO one_referral_leaderboard_snapshots
        (settings_version,entry_count,source_event_id,period_id,generated_at)
      SELECT version,0,:floor,:period,clock_timestamp() FROM one_referral_program_settings
      WHERE activated_at IS NOT NULL AND retired_at IS NULL RETURNING snapshot_id
    """),
        {"floor": period.score_floor, "period": period.period_id},
    ).fetchone()
    if published is None:
        raise RuntimeError("active program settings required for the zero publication")
    return period
