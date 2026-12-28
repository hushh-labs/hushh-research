"""Tests for the 24h -> 72h -> 7d -> 14d -> 30d Inactivity Win-Back Ladder."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

from hushh_mcp.services.one_inactivity_winback_service import (
    SUBAGENT_WINBACK_CATALOG,
    compute_due_winback_stage,
    select_winback_pitch,
)


def test_winback_ladder_stage_transitions_and_cooldowns():
    now = datetime(2026, 12, 27, 15, 0, tzinfo=timezone.utc)

    # Under 24h -> not due
    assert (
        compute_due_winback_stage(
            last_active_at=now - timedelta(hours=23),
            current_stage="active",
            last_winback_sent_at=None,
            now=now,
        )
        is None
    )

    # 25h inactive -> 24h stage due
    assert (
        compute_due_winback_stage(
            last_active_at=now - timedelta(hours=25),
            current_stage="active",
            last_winback_sent_at=None,
            now=now,
        )
        == "24h"
    )

    # Already sent 24h stage -> does not re-fire at 36h
    assert (
        compute_due_winback_stage(
            last_active_at=now - timedelta(hours=36),
            current_stage="24h",
            last_winback_sent_at=now - timedelta(hours=10),
            now=now,
        )
        is None
    )

    # 75h inactive with 24h sent > 44h ago -> advances to 72h
    assert (
        compute_due_winback_stage(
            last_active_at=now - timedelta(hours=75),
            current_stage="24h",
            last_winback_sent_at=now - timedelta(hours=50),
            now=now,
        )
        == "72h"
    )

    # 8 days inactive -> advances to 7d weekly win-back
    assert (
        compute_due_winback_stage(
            last_active_at=now - timedelta(days=8),
            current_stage="72h",
            last_winback_sent_at=now - timedelta(days=5),
            now=now,
        )
        == "7d"
    )

    # 15 days inactive -> advances to 14d
    assert (
        compute_due_winback_stage(
            last_active_at=now - timedelta(days=15),
            current_stage="7d",
            last_winback_sent_at=now - timedelta(days=7),
            now=now,
        )
        == "14d"
    )

    # 31 days inactive -> advances to 30d
    assert (
        compute_due_winback_stage(
            last_active_at=now - timedelta(days=31),
            current_stage="14d",
            last_winback_sent_at=now - timedelta(days=16),
            now=now,
        )
        == "30d"
    )


def test_winback_subagent_benefit_pitch_rotation_and_weekly_return_route():
    assert len(SUBAGENT_WINBACK_CATALOG) == 11

    # 24h pitch prioritizes untouched highest-value subagent (Connect tab)
    sub1, title1, body1, link1 = select_winback_pitch(
        stage="24h",
        touched_subagents=set(),
        muted_subagents=set(),
        last_pitched_subagent=None,
    )
    assert sub1 == "connect"
    assert title1 == "Keep family in the loop" and len(title1) <= 28
    assert "Circle" in body1 and len(body1) <= 68
    assert link1 == "/one/connect?tab=circles"
    assert "kai" not in body1.lower() and "nav" not in body1.lower()

    # Next stage MUST NOT repeat last_pitched_subagent ("connect")
    sub2, _, _, link2 = select_winback_pitch(
        stage="72h",
        touched_subagents=set(),
        muted_subagents=set(),
        last_pitched_subagent=sub1,
    )
    assert sub2 != sub1
    assert sub2 == "mail"
    assert link2 == "/one/email"

    # 7d weekly return routes directly to /?brief=weekly_return and honors muted subagents
    sub3, title3, body3, link3 = select_winback_pitch(
        stage="7d",
        touched_subagents={"connect", "mail"},
        muted_subagents={"calendar"},
        last_pitched_subagent=sub2,
    )
    assert sub3 not in {"mail", "calendar"}
    assert sub3 == "finance"
    assert link3 == "/?brief=weekly_return"
    assert title3 and body3
