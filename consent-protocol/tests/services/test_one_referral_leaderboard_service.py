"""Leaderboard reads composed from the latest published snapshot (PR4).

Pins the two contracts that matter most here:

  * a referrer with no chosen handle renders as the anonymous placeholder,
    while a separate display_name may contain a profile permitted to the viewer;
  * the viewer's own row is included even when it falls outside the
    requested page, and is never duplicated when it IS on the page.
"""

from __future__ import annotations

from contextlib import contextmanager
from datetime import date, datetime, timezone
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest

from hushh_mcp.services import one_referral_activity_service as activity_service
from hushh_mcp.services import one_referral_leaderboard_service as leaderboard_service


@pytest.fixture(autouse=True)
def snapshot_publication(monkeypatch):
    from hushh_mcp.services import one_referral_scoring_service

    monkeypatch.setattr(one_referral_scoring_service, "publish_leaderboard_snapshot", lambda: None)
    monkeypatch.setattr(leaderboard_service, "get_leaderboard_profiles", lambda *args, **kwargs: {})
    monkeypatch.setattr(
        leaderboard_service, "active_directory_user_ids", lambda ids, **kwargs: set(ids)
    )
    monkeypatch.setattr(leaderboard_service, "_current_name_owners", lambda ids: set(ids))


SNAPSHOT_ID = "33333333-3333-3333-3333-333333333333"
GENERATED_AT = datetime(2026, 11, 9, tzinfo=timezone.utc)


class _Result:
    def __init__(self, rows):
        self._rows = rows

    def fetchone(self):
        return self._rows[0] if self._rows else None

    def fetchall(self):
        return self._rows


@contextmanager
def _db(conn):
    yield conn


def test_get_individual_leaderboard_is_honestly_empty_with_no_snapshot_yet():
    conn = MagicMock()
    conn.execute.return_value = _Result([])  # no snapshot header exists

    with patch.object(leaderboard_service, "get_db_connection", side_effect=lambda: _db(conn)):
        result = leaderboard_service.get_individual_leaderboard(viewer_user_id="user_viewer")

    assert result["stale"] is True
    assert result["entries"] == []
    assert result["viewer"] is None
    assert result["snapshot_generated_at"] is None


def test_a_referrer_with_no_handle_renders_as_the_anonymous_placeholder(monkeypatch):
    page_rows = [SimpleNamespace(user_id="user_no_handle", cumulative_points=300, rank=1)]
    conn = MagicMock()

    def execute(query, params=None):
        sql = str(query)
        if "FROM one_referral_leaderboard_snapshots" in sql:
            return _Result([SimpleNamespace(snapshot_id=SNAPSHOT_ID, generated_at=GENERATED_AT)])
        if "FROM one_referral_leaderboard_snapshot_entries" in sql and "rank >" in sql:
            return _Result(page_rows)
        if "FROM one_referral_leaderboard_snapshot_entries" in sql and "user_id = :uid" in sql:
            return _Result([])  # viewer has no row in this snapshot yet
        raise AssertionError(f"unexpected query: {sql}")

    conn.execute.side_effect = execute
    monkeypatch.setattr(leaderboard_service, "get_display_handles", lambda ids: {})

    with patch.object(leaderboard_service, "get_db_connection", side_effect=lambda: _db(conn)):
        result = leaderboard_service.get_individual_leaderboard(viewer_user_id="someone_else")

    assert result["entries"][0]["handle"] == leaderboard_service.ANONYMOUS_PLACEHOLDER
    assert "user_no_handle" not in str(result)


def test_a_referrer_keeps_their_handle_when_no_firebase_name_is_permitted(monkeypatch):
    identity_read = MagicMock(return_value={})
    monkeypatch.setattr(leaderboard_service, "get_leaderboard_profiles", identity_read)
    page_rows = [SimpleNamespace(user_id="user_with_handle", cumulative_points=500, rank=1)]
    conn = MagicMock()

    def execute(query, params=None):
        sql = str(query)
        if "FROM one_referral_leaderboard_snapshots" in sql:
            return _Result([SimpleNamespace(snapshot_id=SNAPSHOT_ID, generated_at=GENERATED_AT)])
        if "FROM one_referral_leaderboard_snapshot_entries" in sql and "rank >" in sql:
            return _Result(page_rows)
        if "FROM one_referral_leaderboard_snapshot_entries" in sql and "user_id = :uid" in sql:
            return _Result([])  # viewer has no row in this snapshot yet
        raise AssertionError(f"unexpected query: {sql}")

    conn.execute.side_effect = execute
    monkeypatch.setattr(
        leaderboard_service, "get_display_handles", lambda ids: {"user_with_handle": "top-dog"}
    )

    with patch.object(leaderboard_service, "get_db_connection", side_effect=lambda: _db(conn)):
        result = leaderboard_service.get_individual_leaderboard(viewer_user_id="someone_else")

    assert result["entries"][0]["handle"] == "top-dog"
    assert result["entries"][0]["photo_url"] is None
    identity_read.assert_called_once_with(["user_with_handle"], viewer_user_id="someone_else")


def test_viewer_row_included_when_outside_the_page(monkeypatch):
    monkeypatch.setattr(
        leaderboard_service,
        "get_leaderboard_profiles",
        lambda *args, **kwargs: {
            "user_viewer": {
                "display_name": "My profile",
                "photo_url": "https://example.test/me.png",
            },
            "user_rank_1": {
                "display_name": "Visible peer",
                "photo_url": "https://example.test/peer.png",
            },
        },
    )
    page_rows = [SimpleNamespace(user_id="user_rank_1", cumulative_points=1000, rank=1)]
    viewer_row = SimpleNamespace(user_id="user_viewer", cumulative_points=20, rank=47)
    conn = MagicMock()

    def execute(query, params=None):
        sql = str(query)
        if "FROM one_referral_leaderboard_snapshots" in sql:
            return _Result([SimpleNamespace(snapshot_id=SNAPSHOT_ID, generated_at=GENERATED_AT)])
        if "FROM one_referral_leaderboard_snapshot_entries" in sql and "rank >" in sql:
            return _Result(page_rows)
        if "FROM one_referral_leaderboard_snapshot_entries" in sql and "user_id = :uid" in sql:
            return _Result([viewer_row])
        raise AssertionError(f"unexpected query: {sql}")

    conn.execute.side_effect = execute
    monkeypatch.setattr(leaderboard_service, "get_display_handles", lambda ids: {})

    with patch.object(leaderboard_service, "get_db_connection", side_effect=lambda: _db(conn)):
        result = leaderboard_service.get_individual_leaderboard(viewer_user_id="user_viewer")

    assert result["viewer"]["rank"] == 47
    assert result["viewer"]["is_viewer"] is True
    assert result["viewer"]["photo_url"] == "https://example.test/me.png"
    assert result["entries"][0]["photo_url"] == "https://example.test/peer.png"
    assert len(result["entries"]) == 1  # the page itself is untouched


def test_viewer_row_not_duplicated_when_already_on_the_page(monkeypatch):
    page_rows = [SimpleNamespace(user_id="user_viewer", cumulative_points=900, rank=2)]
    conn = MagicMock()
    viewer_lookup_calls = []

    def execute(query, params=None):
        sql = str(query)
        if "FROM one_referral_leaderboard_snapshots" in sql:
            return _Result([SimpleNamespace(snapshot_id=SNAPSHOT_ID, generated_at=GENERATED_AT)])
        if "FROM one_referral_leaderboard_snapshot_entries" in sql and "rank >" in sql:
            return _Result(page_rows)
        if "FROM one_referral_leaderboard_snapshot_entries" in sql and "user_id = :uid" in sql:
            viewer_lookup_calls.append(params)
            raise AssertionError(
                "should not look up the viewer separately when already on the page"
            )
        raise AssertionError(f"unexpected query: {sql}")

    conn.execute.side_effect = execute
    monkeypatch.setattr(leaderboard_service, "get_display_handles", lambda ids: {})

    with patch.object(leaderboard_service, "get_db_connection", side_effect=lambda: _db(conn)):
        result = leaderboard_service.get_individual_leaderboard(viewer_user_id="user_viewer")

    assert result["viewer"] is None
    assert result["entries"][0]["is_viewer"] is True
    assert viewer_lookup_calls == []


@pytest.mark.parametrize("total", [0, 10, 11, 20, 21])
def test_leaderboard_continues_only_when_a_following_row_exists(monkeypatch, total):
    all_rows = [
        SimpleNamespace(user_id=f"member-{rank}", cumulative_points=100 - rank, rank=rank)
        for rank in range(1, total + 1)
    ]
    conn = MagicMock()
    hydrated = []

    def execute(query, params=None):
        if "FROM one_referral_leaderboard_snapshots" in str(query):
            return _Result([SimpleNamespace(snapshot_id=SNAPSHOT_ID, generated_at=GENERATED_AT)])
        if "rank >" in str(query):
            return _Result(
                [row for row in all_rows if row.rank > params["after_rank"]][: params["limit"]]
            )
        raise AssertionError(str(query))

    conn.execute.side_effect = execute
    monkeypatch.setattr(
        leaderboard_service, "get_display_handles", lambda ids: hydrated.extend(ids) or {}
    )
    seen = []
    after = 0
    with patch.object(leaderboard_service, "get_db_connection", side_effect=lambda: _db(conn)):
        while True:
            result = leaderboard_service.get_individual_leaderboard(limit=10, after_rank=after)
            page = [row["rank"] for row in result["entries"]]
            assert page == list(range(after + 1, min(after + 10, total) + 1))
            seen.extend(page)
            expected = seen[-1] if len(seen) < total else None
            assert result["next_after_rank"] == expected
            if expected is None:
                break
            after = result["next_after_rank"]
    assert seen == list(range(1, total + 1))
    assert len(hydrated) == total


def test_get_milestone_progress_reports_earned_and_the_nearest_next_milestone(monkeypatch):
    earned_row = SimpleNamespace(
        milestone_key="tee_5",
        reward="hushh_tee",
        earned_at=datetime(2026, 10, 1, tzinfo=timezone.utc),
        claimed_at=None,
        fulfillment_status="pending_review",
    )
    conn = MagicMock()

    def execute(query, params=None):
        sql = str(query)
        if "FROM one_referral_visible_relationships" in sql:
            return _Result([SimpleNamespace(total=7)])
        if "FROM one_referral_milestone_entitlements" in sql:
            return _Result([earned_row])
        raise AssertionError(f"unexpected query: {sql}")

    conn.execute.side_effect = execute

    with patch.object(leaderboard_service, "get_db_connection", side_effect=lambda: _db(conn)):
        progress = leaderboard_service.get_milestone_progress(
            "user_a",
            settings_milestones=[
                {"milestone_key": "tee_5", "threshold": 5, "reward": "hushh_tee"},
                {"milestone_key": "backpack_15", "threshold": 15, "reward": "hushh_backpack"},
            ],
        )

    assert progress["lifetime_qualified_count"] == 7
    assert progress["earned"] == [
        {
            "milestone_key": "tee_5",
            "reward": "hushh_tee",
            "earned_at": "2026-10-01T00:00:00+00:00",
            "claimed_at": None,
            "fulfillment_status": "pending_review",
        }
    ]
    assert progress["next_milestone"] == {
        "milestone_key": "backpack_15",
        "threshold": 15,
        "reward": "hushh_backpack",
        "progress": 7,
    }


def test_get_engagement_status_reports_live_streak_and_no_active_flash(monkeypatch):
    conn = MagicMock()
    conn.execute.return_value = _Result(
        [
            SimpleNamespace(qualifying_date=date(2026, 11, 8)),
            SimpleNamespace(qualifying_date=date(2026, 11, 9)),
        ]
    )

    class _FrozenDateTime(datetime):
        @classmethod
        def now(cls, tz=None):
            return datetime(2026, 11, 9, 12, 0, tzinfo=tz or timezone.utc)

    monkeypatch.setattr(leaderboard_service, "datetime", _FrozenDateTime)
    monkeypatch.setattr(
        activity_service,
        "get_daily_streak",
        lambda *_args: {"current_run_days": 2, "longest_run_days": 2},
    )

    with patch.object(leaderboard_service, "get_db_connection", side_effect=lambda: _db(conn)):
        status = leaderboard_service.get_engagement_status(
            "user_a", flash_windows=[], program_timezone="UTC"
        )

    assert status["streak"]["current_run_days"] == 2
    assert status["flash"]["active"] is False
    assert status["flash"]["ends_at"] is None


def test_get_engagement_status_reports_an_active_flash_window(monkeypatch):
    conn = MagicMock()
    conn.execute.return_value = _Result([])

    class _FrozenDateTime(datetime):
        @classmethod
        def now(cls, tz=None):
            return datetime(2026, 11, 8, 15, 0, tzinfo=tz or timezone.utc)

    monkeypatch.setattr(leaderboard_service, "datetime", _FrozenDateTime)
    monkeypatch.setattr(
        activity_service,
        "get_daily_streak",
        lambda *_args: {"current_run_days": 2, "longest_run_days": 2},
    )
    windows = [
        {
            "start": datetime(2026, 11, 8, 12, 0, tzinfo=timezone.utc).isoformat(),
            "end": datetime(2026, 11, 8, 18, 0, tzinfo=timezone.utc).isoformat(),
        }
    ]

    with patch.object(leaderboard_service, "get_db_connection", side_effect=lambda: _db(conn)):
        status = leaderboard_service.get_engagement_status(
            "user_a", flash_windows=windows, program_timezone="UTC"
        )

    assert status["flash"]["active"] is True
    assert status["flash"]["ends_at"] == "2026-11-08T18:00:00+00:00"


def test_get_milestone_progress_has_no_next_milestone_once_everything_is_earned():
    conn = MagicMock()

    def execute(query, params=None):
        sql = str(query)
        if "FROM one_referral_visible_relationships" in sql:
            return _Result([SimpleNamespace(total=20)])
        if "FROM one_referral_milestone_entitlements" in sql:
            return _Result(
                [
                    SimpleNamespace(
                        milestone_key="tee_5",
                        reward="hushh_tee",
                        earned_at=GENERATED_AT,
                        claimed_at=None,
                        fulfillment_status="pending_review",
                    ),
                    SimpleNamespace(
                        milestone_key="backpack_15",
                        reward="hushh_backpack",
                        earned_at=GENERATED_AT,
                        claimed_at=None,
                        fulfillment_status="pending_review",
                    ),
                ]
            )
        raise AssertionError(f"unexpected query: {sql}")

    conn.execute.side_effect = execute

    with patch.object(leaderboard_service, "get_db_connection", side_effect=lambda: _db(conn)):
        progress = leaderboard_service.get_milestone_progress(
            "user_a",
            settings_milestones=[
                {"milestone_key": "tee_5", "threshold": 5, "reward": "hushh_tee"},
                {"milestone_key": "backpack_15", "threshold": 15, "reward": "hushh_backpack"},
            ],
        )

    assert progress["next_milestone"] is None


@pytest.mark.parametrize(
    "joined,threshold",
    [
        (2, 10),
        (9, 10),
        (10, 100),
        (99, 100),
        (100, 500),
        (499, 500),
        (500, 10000),
        (9999, 10000),
        (10000, None),
    ],
)
def test_featured_reward_uses_joined_threshold_even_when_entitlements_lag(joined, threshold):
    conn = MagicMock()

    def execute(query, params=None):
        sql = str(query)
        if "COUNT(DISTINCT" in sql:
            return _Result([SimpleNamespace(total=joined)])
        if "FROM one_referral_relationships" in sql:
            return _Result([SimpleNamespace(total=0)])
        return _Result([])

    conn.execute.side_effect = execute
    with patch.object(leaderboard_service, "get_db_connection", side_effect=lambda: _db(conn)):
        result = leaderboard_service.get_milestone_progress(
            "owner",
            settings_milestones=[
                {"milestone_key": str(n), "threshold": n, "reward": str(n)}
                for n in (10, 100, 500, 10000)
            ],
        )
    assert result["joined_referral_count"] == joined
    assert result["lifetime_qualified_count"] == 0
    assert result["earned"] == []
    assert (
        result["next_milestone"]["threshold"] if result["next_milestone"] else None
    ) == threshold
    if threshold:
        assert result["next_milestone"]["progress"] == joined


@pytest.mark.parametrize("provider_failed", [False, True])
def test_inactive_or_unverifiable_aliases_cannot_masquerade_as_current_members(
    monkeypatch, provider_failed
):
    rows = [SimpleNamespace(user_id="old-owner", cumulative_points=500, rank=1)]
    conn = MagicMock()

    def execute(query, params=None):
        sql = str(query)
        if "FROM one_referral_leaderboard_snapshots" in sql:
            return _Result([SimpleNamespace(snapshot_id=SNAPSHOT_ID, generated_at=GENERATED_AT)])
        if "rank >" in sql:
            return _Result(rows)
        if "user_id = :uid" in sql:
            return _Result([])
        raise AssertionError(sql)

    conn.execute.side_effect = execute
    lifecycle = MagicMock(return_value=set())
    if provider_failed:
        lifecycle.side_effect = leaderboard_service.DirectoryIdentityUnavailableError()
    monkeypatch.setattr(leaderboard_service, "active_directory_user_ids", lifecycle)
    aliases = MagicMock(side_effect=lambda ids: {uid: "Old public alias" for uid in ids})
    profiles = MagicMock(return_value={})
    monkeypatch.setattr(leaderboard_service, "get_display_handles", aliases)
    monkeypatch.setattr(leaderboard_service, "get_leaderboard_profiles", profiles)
    with patch.object(leaderboard_service, "get_db_connection", side_effect=lambda: _db(conn)):
        result = leaderboard_service.get_individual_leaderboard(viewer_user_id="viewer")
    lifecycle.assert_called_once_with(["old-owner"], use_cache=False, notify_connections=False)
    aliases.assert_called_once_with([])
    profiles.assert_called_once_with([], viewer_user_id="viewer")
    assert result["entries"][0]["rank"] == 1
    assert result["entries"][0]["points"] == 500
    assert result["entries"][0]["handle"] == leaderboard_service.ANONYMOUS_PLACEHOLDER
    assert result["entries"][0]["display_name"] is None


@pytest.mark.parametrize("alias,remaining", [("Old alias", {"viewer"}), (None, {"member"})])
def test_names_are_masked_if_member_or_viewer_retires_during_the_provider_read(
    monkeypatch, alias, remaining
):
    conn = MagicMock()

    def execute(query, params=None):
        sql = str(query)
        if "FROM one_referral_leaderboard_snapshots" in sql:
            return _Result([SimpleNamespace(snapshot_id=SNAPSHOT_ID, generated_at=GENERATED_AT)])
        if "rank >" in sql:
            return _Result([SimpleNamespace(user_id="member", cumulative_points=500, rank=1)])
        if "user_id = :uid" in sql:
            return _Result([])
        raise AssertionError(sql)

    conn.execute.side_effect = execute
    monkeypatch.setattr(
        leaderboard_service, "get_display_handles", lambda ids: {"member": alias} if alias else {}
    )
    monkeypatch.setattr(
        leaderboard_service,
        "get_leaderboard_profiles",
        lambda *args, **kwargs: {
            "member": {"display_name": "Previously visible", "photo_url": None}
        },
    )
    recheck = MagicMock(return_value=remaining)
    monkeypatch.setattr(leaderboard_service, "_current_name_owners", recheck)
    with patch.object(leaderboard_service, "get_db_connection", side_effect=lambda: _db(conn)):
        result = leaderboard_service.get_individual_leaderboard(viewer_user_id="viewer")
    recheck.assert_called_once_with(["member", "viewer"])
    assert result["entries"][0]["handle"] == leaderboard_service.ANONYMOUS_PLACEHOLDER
    assert result["entries"][0]["display_name"] is None
    assert result["entries"][0]["points"] == 500
