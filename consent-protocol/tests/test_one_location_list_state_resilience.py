"""Resilience tests for OneLocationAgentService.list_state.

These are hermetic: they stub the low-level DB executors so no database is
required. They lock in the guarantee that a single failing/drifted section query
degrades to an empty list instead of 500-ing the whole /api/one/location/state
endpoint (which previously cascaded into empty consent-center tabs and a broken
One Location page).
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

import pytest

from hushh_mcp.services.one_location_agent_service import OneLocationAgentService
from hushh_mcp.services.one_location_circle_service import OneLocationCircleService


@pytest.fixture(autouse=True)
def _isolate_list_state_dependencies(monkeypatch):
    """Keep this resilience suite DB-free as its module contract promises."""

    # These executor doubles represent live accounts. Lifecycle filtering has
    # its own database tests; do not reach the real directory from this suite.
    monkeypatch.setattr(
        OneLocationAgentService, "_live_location_account_ids", lambda self, ids: set(ids)
    )

    monkeypatch.setattr(
        OneLocationAgentService,
        "get_auto_approve_preference",
        lambda self, *, user_id: {  # noqa: ARG005
            "enabled": False,
            "scope": None,
            "enabledAt": None,
            "ruleVersion": 0,
        },
    )
    monkeypatch.setattr(
        OneLocationAgentService,
        "get_nearby_check_in_defaults",
        lambda self, *, user_id: {  # noqa: ARG005
            "durationMinutes": 120,
            "savedAt": None,
        },
    )
    monkeypatch.setattr(
        OneLocationAgentService,
        "get_sos_voice_preference",
        lambda self, *, user_id: {"defaultAction": "open", "updatedAt": None},
    )
    monkeypatch.setattr(
        OneLocationCircleService,
        "list_circles",
        lambda self, *, user_id: [],  # noqa: ARG005
    )
    monkeypatch.setattr(
        OneLocationCircleService,
        "list_member_invites",
        lambda self, **kwargs: [],  # noqa: ARG005
    )


class _PartialFailureService(OneLocationAgentService):
    """Service whose received_grants query raises, all others return empty."""

    def __init__(self) -> None:
        self.section_calls: list[str] = []

    # Housekeeping + recommendations are no-ops / empty in this harness.
    def _expire_stale_grants(self, user_id: str) -> None:  # noqa: ARG002
        return None

    def list_verified_recipients(self, *, owner_user_id: str, limit: int = 50):  # noqa: ARG002
        return []

    def _execute_many(self, sql: str, params=None):  # noqa: ARG002
        # The received_grants section selects "o.display_name AS owner_display_name".
        if "owner_display_name" in sql:
            raise RuntimeError("simulated schema drift on received_grants join")
        return []


class _RecipientsFailureService(OneLocationAgentService):
    """Service whose recipients lookup raises; sections return empty."""

    def _expire_stale_grants(self, user_id: str) -> None:  # noqa: ARG002
        return None

    def list_verified_recipients(self, *, owner_user_id: str, limit: int = 50):  # noqa: ARG002
        raise RuntimeError("simulated recipients failure")

    def _execute_many(self, sql: str, params=None):  # noqa: ARG002
        return []


def test_list_state_degrades_when_one_section_fails():
    state = _PartialFailureService().list_state(user_id="user_a")
    # The endpoint must still return a well-formed payload (no exception).
    assert isinstance(state, dict)
    # The failing section degrades to an empty list...
    assert state["receivedGrants"] == []
    # ...while the rest of the contract is intact.
    for key in (
        "recipients",
        "ownerGrants",
        "requests",
        "referrals",
        "publicInvites",
        "circleInvites",
        "circleMemberInvites",
        "networkConnections",
        "smsContactUserIds",
        "publicInviteSubmissions",
        "capabilityScopes",
    ):
        assert key in state


@pytest.mark.parametrize(
    ("pool_size", "configured_limit", "expected"),
    [
        ("2", None, 1),
        ("5", None, 4),
        ("5", "2", 2),
    ],
)
def test_parallel_location_reads_reserve_sqlalchemy_pool_capacity(
    monkeypatch, pool_size, configured_limit, expected
):
    monkeypatch.setenv("DB_SQLALCHEMY_POOL_SIZE", pool_size)
    if configured_limit is None:
        monkeypatch.delenv("ONE_LOCATION_READ_MAX_WORKERS", raising=False)
    else:
        monkeypatch.setenv("ONE_LOCATION_READ_MAX_WORKERS", configured_limit)

    service = OneLocationAgentService()
    assert service._location_read_worker_limit(max_workers=8) == expected


def test_list_state_degrades_when_recipients_fail():
    state = _RecipientsFailureService().list_state(user_id="user_a")
    assert isinstance(state, dict)
    assert state["recipients"] == []
    # Capability scopes are always present so the client can render.
    assert "capabilityScopes" in state


def test_list_state_raises_nothing_for_clean_empty_user():
    class _EmptyService(OneLocationAgentService):
        def _expire_stale_grants(self, user_id: str) -> None:  # noqa: ARG002
            return None

        def list_verified_recipients(self, *, owner_user_id: str, limit: int = 50):  # noqa: ARG002
            return []

        def _execute_many(self, sql: str, params=None):  # noqa: ARG002
            return []

    state = _EmptyService().list_state(user_id="user_a")
    assert state["ownerGrants"] == []
    assert state["receivedGrants"] == []
    assert state["requests"] == []


def test_list_state_network_connections_sourced_from_trusted():
    """networkConnections must be sourced from trusted_connections, not the legacy table."""

    class _TrustedConnectionsService(OneLocationAgentService):
        def _expire_stale_grants(self, user_id: str) -> None:  # noqa: ARG002
            return None

        def list_verified_recipients(self, *, owner_user_id: str, limit: int = 50):  # noqa: ARG002
            return []

        def _execute_many(self, sql: str, params=None):  # noqa: ARG002
            if "trusted_connections" in sql:
                return [
                    {
                        "id": "e1",
                        "owner_user_id": "owner",
                        "trusted_user_id": "friend",
                        "status": "active",
                        "created_at": None,
                        "updated_at": None,
                        "revoked_at": None,
                    }
                ]
            return []

    state = _TrustedConnectionsService().list_state(user_id="owner")
    conns = state["networkConnections"]
    assert conns, "networkConnections must be non-empty when trusted_connections returns a row"
    assert conns[0]["userAId"] == "owner"
    assert conns[0]["userBId"] == "friend"
    assert conns[0]["status"] == "active"


def test_list_state_is_read_only_and_projects_expired_invites(monkeypatch):
    monkeypatch.setenv("ONE_LOCATION_READ_ONLY_STATE_ENABLED", "true")

    class _ReadOnlyService(OneLocationAgentService):
        def list_verified_recipients(self, *, owner_user_id: str, limit: int = 50):  # noqa: ARG002
            return []

        def _execute_many(self, sql: str, params=None):  # noqa: ARG002
            normalized = sql.strip().upper()
            assert not normalized.startswith(("UPDATE", "INSERT", "DELETE", "WITH STALE"))
            if "FROM ONE_LOCATION_PUBLIC_INVITES" in normalized:
                return [
                    {
                        "id": "invite-1",
                        "owner_user_id": "owner",
                        "status": "active",
                        "expired_by_db_clock": True,
                        "expires_at": datetime.now(timezone.utc) - timedelta(minutes=1),
                    }
                ]
            return []

    state = _ReadOnlyService().list_state(user_id="owner")
    assert state["publicInvites"][0]["status"] == "expired"


def test_list_state_is_read_only_and_projects_expired_grants(monkeypatch):
    monkeypatch.setenv("ONE_LOCATION_READ_ONLY_STATE_ENABLED", "true")

    class _ReadOnlyGrantService(OneLocationAgentService):
        def list_verified_recipients(self, *, owner_user_id: str, limit: int = 50):  # noqa: ARG002
            return []

        def _execute_many(self, sql: str, params=None):  # noqa: ARG002
            normalized = sql.strip().upper()
            assert not normalized.startswith(("UPDATE", "INSERT", "DELETE", "WITH STALE"))
            if "FROM ONE_LOCATION_SHARE_GRANTS G" in normalized:
                return [
                    {
                        "id": "grant-1",
                        "owner_user_id": "owner",
                        "recipient_user_id": "recipient",
                        "status": "active",
                        "expires_at": datetime.now(timezone.utc) - timedelta(minutes=1),
                    }
                ]
            return []

    state = _ReadOnlyGrantService().list_state(user_id="owner")
    assert state["ownerGrants"][0]["status"] == "expired"


@pytest.mark.parametrize("configured_value", [None, ""])
def test_list_state_defaults_to_read_only_without_effective_flag(monkeypatch, configured_value):
    if configured_value is None:
        monkeypatch.delenv("ONE_LOCATION_READ_ONLY_STATE_ENABLED", raising=False)
    else:
        monkeypatch.setenv("ONE_LOCATION_READ_ONLY_STATE_ENABLED", configured_value)

    class _DefaultReadOnlyService(OneLocationAgentService):
        def _expire_stale_grants(self, user_id: str) -> None:  # noqa: ARG002
            raise AssertionError("GET state must not expire or notify by default")

        def list_verified_recipients(self, *, owner_user_id: str, limit: int = 50):  # noqa: ARG002
            return []

        def get_auto_approve_preference(self, *, user_id: str):  # noqa: ARG002
            return {"enabled": False, "scope": None, "enabledAt": None, "ruleVersion": 0}

        def _execute_many(self, sql: str, params=None):  # noqa: ARG002
            return []

    state = _DefaultReadOnlyService().list_state(user_id="owner")
    assert state["ownerGrants"] == []
    assert state["receivedGrants"] == []


def test_list_state_explicit_false_retains_rollback_housekeeping(monkeypatch):
    monkeypatch.setenv("ONE_LOCATION_READ_ONLY_STATE_ENABLED", "false")

    class _CompatibilityService(OneLocationAgentService):
        def __init__(self) -> None:
            self.expire_calls: list[str] = []

        def _expire_stale_grants(self, user_id: str) -> None:
            self.expire_calls.append(user_id)

        def list_verified_recipients(self, *, owner_user_id: str, limit: int = 50):  # noqa: ARG002
            return []

        def get_auto_approve_preference(self, *, user_id: str):  # noqa: ARG002
            return {"enabled": False, "scope": None, "enabledAt": None, "ruleVersion": 0}

        def _execute_many(self, sql: str, params=None):  # noqa: ARG002
            return []

    service = _CompatibilityService()
    service.list_state(user_id="owner")
    assert service.expire_calls == ["owner"]


def test_strict_source_state_never_expires_records_even_with_ui_rollback_flag(monkeypatch):
    from unittest.mock import Mock

    monkeypatch.setenv("ONE_LOCATION_READ_ONLY_STATE_ENABLED", "false")
    service = _PartialFailureService()
    service._run_read_queries_parallel = Mock(
        side_effect=lambda queries, **kwargs: {name: [] for name, _, _ in queries}
    )
    service._expire_stale_requests = Mock(side_effect=AssertionError("source write"))
    service._expire_stale_grants = Mock(side_effect=AssertionError("source write"))
    member_read = Mock(return_value=[])
    monkeypatch.setattr(OneLocationCircleService, "list_member_invites", member_read)
    service.list_state(user_id="owner", require_complete=True)
    service._expire_stale_requests.assert_not_called()
    service._expire_stale_grants.assert_not_called()
    assert member_read.call_args.kwargs["expire_stale"] is False
    assert member_read.call_args.kwargs["require_complete"] is True


def test_consent_projection_skips_unrelated_authority_reads_and_preserves_caps(monkeypatch):
    service = OneLocationAgentService()
    unrelated_reads = []

    def unexpected(*args, **kwargs):
        unrelated_reads.append((args, kwargs))
        raise AssertionError("Count projection loaded unrelated information")

    for name in (
        "list_verified_recipients",
        "get_auto_approve_preference",
        "get_nearby_check_in_defaults",
        "get_sos_voice_preference",
    ):
        monkeypatch.setattr(service, name, unexpected)
    monkeypatch.setattr(OneLocationCircleService, "list_circles", unexpected)
    captured = []

    def batch(tasks, **kwargs):
        captured.extend(tasks)
        return {name: [] for name, _, _ in tasks}

    monkeypatch.setattr(service, "_run_batched_read_queries", batch)
    assert service.list_consent_state(user_id="owner")["ownerGrants"] == []
    assert unrelated_reads == []
    assert {name for name, _, _ in captured} == {
        "owner_grants",
        "received_grants",
        "requests",
        "public_invites",
    }
    assert all(params["user_id"] == "owner" for _, _, params in captured)
    assert {name: params["source_limit"] for name, _, params in captured} == {
        "owner_grants": 50,
        "received_grants": 50,
        "requests": 50,
        "public_invites": 20,
    }


def test_owner_receipts_do_not_crowd_out_consent_signals(monkeypatch):
    """The read keeps the newest 100 rows, and receipts are not sharing history."""
    from unittest.mock import Mock

    from hushh_mcp.services.pod_access_audit import OWNER_RECEIPT_ACTIONS

    service = OneLocationAgentService()
    batch = Mock(side_effect=lambda reads, **_: {name: [] for name, _, _ in reads})
    monkeypatch.setattr(service, "_run_batched_read_queries", batch)
    service._apply_kai_circle_recommendations(owner_user_id="o", recipients=[{"userId": "f"}])
    reads = {name: (query, params) for name, query, params in batch.call_args.args[0]}
    query, params = reads["consent_audit"]
    assert "action <> ALL(:receipt_actions)" in query
    assert params["receipt_actions"] == sorted(OWNER_RECEIPT_ACTIONS)


def test_batched_reads_keep_bound_values_timestamp_parity_and_independent_fallback(monkeypatch):
    service = OneLocationAgentService()
    tasks = [
        ("first", "SELECT :owner AS owner_user_id LIMIT :limit", {"owner": "one", "limit": 50}),
        ("second", "SELECT :owner AS owner_user_id LIMIT :limit", {"owner": "two", "limit": 20}),
    ]
    calls = []

    def execute(query, params):
        calls.append((query, params))
        return [{"section_0": [{"created_at": "2026-10-16T00:00:00+00:00"}], "section_1": []}]

    monkeypatch.setattr(service, "_execute_many", execute)
    result = service._run_batched_read_queries(tasks)
    assert result["first"][0]["created_at"] == datetime(2026, 10, 16, tzinfo=timezone.utc)
    assert len(calls) == 1
    assert calls[0][1] == {
        "section_0_owner": "one",
        "section_0_limit": 50,
        "section_1_owner": "two",
        "section_1_limit": 20,
    }
    assert ":section_0_owner" in calls[0][0] and ":section_1_owner" in calls[0][0]

    # One optional-section failure still preserves the other section's result.
    def partial(query, params):
        if "jsonb_agg" in query or params["owner"] == "two":
            raise RuntimeError("schema rollout")
        return [{"owner_user_id": "one"}]

    monkeypatch.setattr(service, "_execute_many", partial)
    assert service._run_batched_read_queries(tasks) == {
        "first": [{"owner_user_id": "one"}],
        "second": [],
    }


def test_list_state_excludes_self_shares_from_owner_and_received_grants():
    """A user must never appear as sharing their own live location with themselves."""

    now = datetime.now(timezone.utc)
    later = now + timedelta(hours=1)
    captured_sql: list[str] = []

    class _SelfGrantService(OneLocationAgentService):
        def _expire_stale_grants(self, user_id: str) -> None:  # noqa: ARG002
            return None

        def list_verified_recipients(self, *, owner_user_id: str, limit: int = 50):  # noqa: ARG002
            return []

        def _execute_many(self, sql: str, params=None):  # noqa: ARG002
            captured_sql.append(sql)
            if "r.display_name AS recipient_display_name" in sql:
                return [
                    {
                        "id": "grant-self",
                        "owner_user_id": "user_self",
                        "recipient_user_id": "user_self",
                        "recipient_key_id": "key_self",
                        "status": "active",
                        "consent_scope": "cap.location.live.view",
                        "duration_hours": 1,
                        "created_at": now,
                        "expires_at": later,
                        "metadata": {"share_kind": "share"},
                        "recipient_display_name": "Self User",
                    },
                    {
                        "id": "grant-peer",
                        "owner_user_id": "user_self",
                        "recipient_user_id": "user_peer",
                        "recipient_key_id": "key_peer",
                        "status": "active",
                        "consent_scope": "cap.location.live.view",
                        "duration_hours": 1,
                        "created_at": now,
                        "expires_at": later,
                        "metadata": {"share_kind": "share"},
                        "recipient_display_name": "Peer User",
                    },
                ]
            if "o.display_name AS owner_display_name" in sql:
                return [
                    {
                        "id": "recv-self",
                        "owner_user_id": "user_self",
                        "recipient_user_id": "user_self",
                        "recipient_key_id": "key_self",
                        "status": "active",
                        "consent_scope": "cap.location.live.view",
                        "duration_hours": 1,
                        "created_at": now,
                        "expires_at": later,
                        "metadata": {"share_kind": "share"},
                        "owner_display_name": "Self User",
                    },
                    {
                        "id": "recv-peer",
                        "owner_user_id": "user_peer",
                        "recipient_user_id": "user_self",
                        "recipient_key_id": "key_self",
                        "status": "active",
                        "consent_scope": "cap.location.live.view",
                        "duration_hours": 1,
                        "created_at": now,
                        "expires_at": later,
                        "metadata": {"share_kind": "share"},
                        "owner_display_name": "Peer User",
                    },
                ]
            return []

    state = _SelfGrantService().list_state(user_id="user_self")
    assert [g["id"] for g in state["ownerGrants"]] == ["grant-peer"]
    assert [g["id"] for g in state["receivedGrants"]] == ["recv-peer"]
    owner_sql = next(
        s
        for s in captured_sql
        if "jsonb_agg" not in s and "r.display_name AS recipient_display_name" in s
    )
    assert "g.recipient_user_id <> :user_id" in owner_sql


def test_narrow_active_grant_queries_exclude_self_shares():
    captured: list[str] = []

    class _NarrowGrantService(OneLocationAgentService):
        def _execute_many(self, sql: str, params=None):  # noqa: ARG002
            captured.append(sql)
            return []

    svc = _NarrowGrantService()
    svc.list_active_owner_grants(owner_user_id="user_self")
    svc.list_active_recipient_grants(recipient_user_id="user_self")
    assert len(captured) == 2
    assert "g.recipient_user_id <> :owner_user_id" in captured[0]
    assert "g.owner_user_id <> :recipient_user_id" in captured[1]


def test_list_verified_recipients_excludes_same_verified_phone_self_account():
    captured: list[str] = []

    class _PhoneSelfService(OneLocationAgentService):
        def _execute_many(self, sql: str, params=None):  # noqa: ARG002
            captured.append(sql)
            return []

    svc = _PhoneSelfService()
    svc.list_verified_recipients(owner_user_id="user_self", include_recommendations=False)
    assert captured
    assert "owner_identity.phone_verified" in captured[0]
    assert "a.phone_verified" in captured[0]


def test_search_directory_excludes_verified_self_email_and_phone_only():
    from unittest.mock import patch

    from hushh_mcp.services.connections_service import ConnectionsService

    candidate_people = [
        {
            "userId": "user_alt_email",
            "displayName": "Neelesh Alt",
            "email": "neelesh@example.com",
            "phoneNumber": None,
            "phoneVerified": False,
        },
        {
            "userId": "user_alt_phone",
            "displayName": "Neelesh Phone",
            "email": "other@example.com",
            "phoneNumber": "+919876543210",
            "phoneVerified": True,
        },
        {
            "userId": "user_friend",
            "displayName": "Ankit Friend",
            "email": "ankit@example.com",
            "phoneNumber": "+919999999999",
            "phoneVerified": True,
        },
    ]
    settled_meta = {p["userId"]: {"relationship": "none"} for p in candidate_people}

    def _make_service(viewer_row: dict):
        svc = ConnectionsService(
            directory_search=lambda *_args, **_kwargs: {
                "items": list(candidate_people),
                "hasMore": False,
            }
        )
        svc._verified_ria_user_ids = lambda _ids: set()
        svc._public_person_refs = lambda ids: {uid: f"ref_{uid}" for uid in ids}

        def _fake_execute_many(sql, _params=None):
            if "FROM actor_identity_cache" in sql:
                return [viewer_row]
            return []

        svc._execute_many = _fake_execute_many
        return svc

    with patch("hushh_mcp.services.connections_service.ConnectionRowMetadata") as metadata:
        metadata.return_value.settle.return_value = settled_meta

        # Verified email + verified phone exclude both alternate self accounts.
        verified_svc = _make_service(
            {
                "email": "neelesh@example.com",
                "email_verified": True,
                "phone_number": "+919876543210",
                "phone_verified": True,
                "display_name": "Neelesh Meena",
            }
        )
        verified_ids = [
            item["userId"] for item in verified_svc.search_directory("user_self")["items"]
        ]
        assert verified_ids == ["user_friend"]

        # Unverified email + unverified phone must NOT suppress another user's account.
        unverified_svc = _make_service(
            {
                "email": "neelesh@example.com",
                "email_verified": False,
                "phone_number": "+919876543210",
                "phone_verified": False,
                "display_name": "Neelesh Meena",
            }
        )
        unverified_ids = [
            item["userId"] for item in unverified_svc.search_directory("user_self")["items"]
        ]
        assert unverified_ids == ["user_alt_email", "user_alt_phone", "user_friend"]


def test_search_directory_degrades_gracefully_when_viewer_lookup_unavailable():
    from unittest.mock import patch

    from hushh_mcp.services.connections_service import ConnectionsService

    svc = ConnectionsService(
        directory_search=lambda *_args, **_kwargs: {
            "items": [{"userId": "user_friend", "displayName": "Ankit Friend"}],
            "hasMore": False,
        }
    )
    svc._verified_ria_user_ids = lambda _ids: set()
    svc._public_person_refs = lambda ids: {uid: f"ref_{uid}" for uid in ids}

    def _raise_db(_sql, _params=None):
        raise OSError("Database credentials not set")

    svc._execute_many = _raise_db
    with patch("hushh_mcp.services.connections_service.ConnectionRowMetadata") as metadata:
        metadata.return_value.settle.return_value = {
            "user_friend": {"relationship": "none"},
        }
        result = svc.search_directory("user_self")
    assert [item["userId"] for item in result["items"]] == ["user_friend"]
