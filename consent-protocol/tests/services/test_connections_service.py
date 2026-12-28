import inspect
import json
from contextlib import nullcontext
from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import patch

import pytest

from hushh_mcp.services.connection_graph_service import ORIGIN_DIRECT_REQUEST
from hushh_mcp.services.connections_service import (
    _RIA_ACTIVE_PICKS_CAPABILITY,
    ConnectionsError,
    ConnectionsService,
)


@pytest.fixture(autouse=True)
def stub_connection_account_status(monkeypatch):
    monkeypatch.setattr(
        "hushh_mcp.services.connections_service.active_directory_user_ids",
        lambda ids, **_: set(ids),
    )


def _svc():
    service = ConnectionsService.__new__(ConnectionsService)
    service._directory_profiles = lambda viewer, ids: []
    return service


def _row_metadata(params, relationships=None):
    return [
        {
            "candidate_id": uid,
            "public_person_ref": None,
            "relationship": (relationships or {}).get(uid, "none"),
            "mutual_count": 0,
            "preview_user_ids": [],
            "previews_valid": True,
        }
        for uid in params["page_user_ids"]
    ]


def test_network_row_metadata_batches_fifty_rows_into_one_bounded_preview_lookup():
    from hushh_mcp.services.connection_row_metadata import ConnectionRowMetadata

    people = [{"userId": f"person-{i}", "publicPersonRef": f"public-{i}"} for i in range(50)]
    reads, lookups = [], []

    def read(sql, params):
        reads.append(params)
        return [
            {
                "candidate_id": person["userId"],
                "public_person_ref": person["publicPersonRef"],
                "relationship": "none",
                "mutual_count": 9,
                "preview_user_ids": [f"peer-{i}-a", f"peer-{i}-b"],
                "previews_valid": True,
            }
            for i, person in enumerate(people)
        ]

    def profiles(viewer, ids):
        lookups.append((viewer, ids))
        return [
            {
                "userId": uid,
                "publicPersonRef": f"public-{uid}",
                "displayName": "Peer",
                "photoUrl": None,
            }
            for uid in ids
        ]

    projection = ConnectionRowMetadata(
        SimpleNamespace(_execute_many=read), "viewer", people, profiles
    )
    result = projection.settle()
    assert len(reads) == 2
    assert len(lookups) == 1 and len(lookups[0][1]) == 100
    assert len(result) == 50
    assert all(
        item["mutualConnectionCount"] == 9 and len(item["mutualConnectionPreviews"]) == 2
        for item in result.values()
    )
    with pytest.raises(ConnectionsError):
        ConnectionRowMetadata(
            SimpleNamespace(_execute_many=read), "viewer", people + [{"userId": "extra"}], profiles
        )


def test_mutual_list_requires_visible_target_and_projects_only_public_identity():
    service = _svc()
    service._execute_one = lambda sql, params: {"user_id": "target"}
    service._execute_many = lambda sql, params: (
        [
            {
                "candidate_id": "internal-peer",
                "public_person_ref": "public-peer",
                "relationship": "connected",
                "mutual_count": 0,
                "preview_user_ids": [],
                "previews_valid": True,
                "degree": 1,
                "overflow": False,
                "target_available": True,
                "total_count": 2,
            }
        ]
        if "AS previews_valid" in sql
        else [{"mutual_count": 2}]
    )
    service._directory_profiles = lambda viewer, ids: [
        {"userId": "target", "displayName": "Target"}
    ]
    with patch(
        "hushh_mcp.services.one_location_agent_service.OneLocationAgentService"
    ) as directory:
        directory.return_value.search_directory_candidates.return_value = {
            "items": [
                {
                    "userId": "internal-peer",
                    "publicPersonRef": "public-peer",
                    "displayName": "Peer",
                    "photoUrl": None,
                    "email": "private@example.test",
                }
            ],
            "page": 1,
            "hasMore": False,
        }
        result = service.list_mutual_connections_page("viewer", person_ref="public-target")
        directory.return_value.search_directory_candidates.assert_called_once_with(
            owner_user_id="viewer",
            mutual_target_user_id="target",
            page=1,
            limit=20,
        )
        assert result["items"] == [
            {
                "publicPersonRef": "public-peer",
                "displayName": "Peer",
                "photoUrl": None,
                "relationship": "connected",
                "networkDegree": 1,
                "mutualConnectionCount": 0,
                "mutualConnectionPreview": None,
                "mutualConnectionPreviews": [],
            }
        ]
        assert result["totalCount"] == 2
        service._directory_profiles = lambda viewer, ids: []
        with pytest.raises(ConnectionsError, match="unavailable"):
            service.list_mutual_connections_page("viewer", person_ref="public-target")
        service._execute_one = lambda sql, params: {"user_id": "viewer"}
        with pytest.raises(ConnectionsError, match="unavailable"):
            service.list_mutual_connections_page("viewer", person_ref="viewer-ref")


def test_unavailable_scope_authority_returns_retryable_error_not_empty_catalog():
    from unittest.mock import AsyncMock

    from hushh_mcp.consent.scope_generator import (
        DynamicScopeGenerator,
        ScopeCatalogUnavailableError,
    )
    from hushh_mcp.services.connections_service import _default_scope_entries_lookup

    with patch.object(
        DynamicScopeGenerator,
        "get_available_scope_entries",
        new=AsyncMock(side_effect=ScopeCatalogUnavailableError("unavailable")),
    ):
        with pytest.raises(ConnectionsError) as caught:
            _default_scope_entries_lookup("synthetic-owner")
    assert caught.value.status_code == 503
    assert "could not be checked" in str(caught.value)


def _db_returning(rows):
    """Mock get_db() whose execute_raw returns the given rows for every call."""
    db = SimpleNamespace(execute_raw=lambda sql, params=None: SimpleNamespace(data=rows))
    return lambda: db


@pytest.mark.parametrize(
    "connected,status,requester,relationship",
    [
        (False, "pending", "viewer", "pending_outgoing"),
        (False, "pending", "counterpart", "pending_incoming"),
        (False, "accepted", "viewer", "none"),
        (True, "accepted", "viewer", "connected"),
    ],
)
def test_person_context_is_pair_bound_and_uses_current_connection(
    connected, status, requester, relationship
):
    svc = _svc()
    svc._directory_profiles = lambda viewer, ids: [
        {
            "userId": "counterpart",
            "publicPersonRef": "public-counterpart",
            "displayName": "Canonical Person",
            "photoUrl": "https://example.test/canonical.jpg",
        }
    ]
    queries = []

    def read(sql, params):
        queries.append((sql, params))
        if "AS connected" in sql:
            return {"connected": connected}
        return {
            "id": "request",
            "requester_user_id": requester,
            "addressee_user_id": "counterpart" if requester == "viewer" else "viewer",
            "status": status,
        }

    svc._execute_one = read
    result = svc.get_person_context("viewer", "counterpart")
    assert result["person"]["relationship"] == relationship
    assert result["person"]["publicPersonRef"] == "public-counterpart"
    assert result["person"]["displayName"] == "Canonical Person"
    assert result["person"]["photoUrl"] == "https://example.test/canonical.jpg"
    assert result["person"]["email"] is None
    assert all(
        params == {"viewer": "viewer", "counterpart": "counterpart"} for _, params in queries
    )
    assert "requester_user_id=:viewer AND addressee_user_id=:counterpart" in queries[1][0]
    assert "requester_user_id=:counterpart AND addressee_user_id=:viewer" in queries[1][0]
    assert "LIMIT 1" in queries[1][0]


def test_person_context_rejects_hidden_or_self_before_request_lookup():
    svc = _svc()
    svc._directory_profiles = lambda viewer, ids: []
    svc._execute_one = lambda *args: pytest.fail("Hidden identity must not be queried")
    for target in ("hidden", "viewer", ""):
        with pytest.raises(ConnectionsError):
            svc.get_person_context("viewer", target)


def test_feed_identity_label_uses_canonical_name_then_email_handle() -> None:
    svc = _svc()
    opaque_uid = "RPNmQAmVdlNz84GVfXxta50wnYx1"
    svc._execute_one = lambda _sql, _params=None: {
        "user_id": opaque_uid,
        "display_name": opaque_uid,
        "email": "alice@example.com",
    }

    assert svc._display_name_for(opaque_uid) == "alice"

    svc._execute_one = lambda _sql, _params=None: {
        "user_id": opaque_uid,
        "display_name": opaque_uid,
        "email": f"{opaque_uid}@example.com",
    }
    assert svc._display_name_for(opaque_uid) is None


def test_create_request_inserts_pending_with_explicit_id():
    svc = _svc()
    responses = iter(
        [
            SimpleNamespace(data=[]),  # idempotency SELECT -> none
            SimpleNamespace(data=[{"id": "req-1"}]),  # INSERT ... RETURNING id
        ]
    )
    db = SimpleNamespace(execute_raw=lambda sql, params=None: next(responses))
    with patch("hushh_mcp.services.connections_service.get_db", lambda: db):
        out = svc.create_request("user-a", addressee_user_id="user-b", message="hi")
    assert out["id"] == "req-1"
    assert out["requesterUserId"] == "user-a"
    assert out["addresseeUserId"] == "user-b"
    assert out["status"] == "pending"


def test_create_request_returns_existing_reverse_direction_request():
    svc = _svc()
    # A pending request already exists in the reverse direction (user-b -> user-a).
    existing_row = {
        "id": "req-9",
        "requester_user_id": "user-b",
        "addressee_user_id": "user-a",
        "status": "pending",
        "message": "hey",
    }
    with patch(
        "hushh_mcp.services.connections_service.get_db",
        _db_returning([existing_row]),
    ):
        out = svc.create_request("user-a", addressee_user_id="user-b")
    assert out["id"] == "req-9"
    assert out["requesterUserId"] == "user-b"
    assert out["addresseeUserId"] == "user-a"
    assert out["status"] == "pending"


def test_create_request_rejects_self():
    svc = _svc()
    with pytest.raises(ConnectionsError) as exc:
        svc.create_request("user-a", addressee_user_id="user-a")
    assert exc.value.code == "CONNECTION_NO_SELF"


def test_verified_self_identity_is_excluded_in_request_insert():
    from hushh_mcp.services.directory_candidate_statement import DIRECTORY_VIEWER_SELF_EXCLUSION_SQL

    service = _svc()
    db = _RecordingDB([[], []])
    with patch("hushh_mcp.services.connections_service.get_db", lambda: db):
        with pytest.raises(ConnectionsError) as exc:
            service.create_request("viewer", addressee_user_id="alternate")
    assert exc.value.code == "CONNECTION_UNAVAILABLE"
    sql, params = db.calls[-1]
    assert "INSERT INTO connection_requests" in sql
    assert DIRECTORY_VIEWER_SELF_EXCLUSION_SQL.replace(":owner_user_id", ":requester") in sql
    assert params["requester"] == "viewer" and params["addressee"] == "alternate"


@pytest.mark.parametrize("more", [False, True, None])
def test_request_requires_a_complete_unambiguous_directory_match(more):
    first = {"userId": "first", "displayName": "Sharukhan"}
    second = {"userId": "second", "displayName": "Sharu Khan"}
    service = ConnectionsService(
        directory_search=lambda *_args, **_kwargs: {
            "items": [{"userId": "viewer"}, first, first] + ([second] if more is False else []),
            "hasMore": more,
        },
    )
    db = _RecordingDB([])
    with patch("hushh_mcp.services.connections_service.get_db", lambda: db):
        with pytest.raises(ConnectionsError) as exc:
            service.create_request("viewer", query="Sharukhan")
    assert exc.value.code == "CONNECTION_IDENTITY_UNRESOLVED"
    expected = ["first", "second"] if more is False else ["first"]
    assert [candidate["userId"] for candidate in exc.value.candidates] == expected
    assert not any("INSERT INTO connection_requests" in sql for sql, _ in db.calls)


def test_create_request_requires_identifier():
    svc = _svc()
    with pytest.raises(ConnectionsError) as exc:
        svc.create_request("user-a")
    assert exc.value.status_code == 422


def test_scope_catalog_is_directory_bounded_and_separates_offerable_scopes():
    svc = _svc()
    svc._directory_lookup = lambda _viewer: [{"userId": "ria-user", "displayName": "Ria"}]
    svc._scope_catalog_for_owner = lambda owner: [
        {"handle": f"scp-{owner}", "label": "RIA Picks", "description": "Picks"}
    ]

    result = svc.get_scope_catalog("investor-user", "ria-user")

    assert result["items"] == [
        {"handle": "scp-ria-user", "label": "RIA Picks", "description": "Picks"}
    ]
    assert result["offerableItems"] == [
        {"handle": "scp-investor-user", "label": "RIA Picks", "description": "Picks"}
    ]

    with pytest.raises(ConnectionsError) as exc:
        svc.get_scope_catalog("investor-user", "hidden-user")
    assert exc.value.code == "CONNECTION_SCOPE_TARGET_FORBIDDEN"


def test_scope_catalog_gate_accepts_every_verified_status():
    """Regression: the catalog gate must accept the exact status the RIA
    verification success path writes ('verified'). Migration 028 retired
    'finra_verified' and 'active' is never written, so a gate that omitted
    'verified' handed a genuinely verified RIA an empty catalog — the root
    cause of "no capabilities available yet" for real advisors."""
    from hushh_mcp.services.ria_iam_service import RIAIAMService

    _RIA_VERIFIED_STATUSES = RIAIAMService._RIA_VERIFIED_STATUSES

    svc = _svc()
    captured = {}

    def fake_execute_one(sql, params=None):
        captured["sql"] = sql
        return {"id": "ria-1"}

    svc._execute_one = fake_execute_one
    items = svc._scope_catalog_for_owner("ria-user")

    for status in _RIA_VERIFIED_STATUSES:
        assert f"'{status}'" in captured["sql"], f"catalog gate omits '{status}'"
    assert len(items) == 1
    assert items[0]["capabilityKey"] == _RIA_ACTIVE_PICKS_CAPABILITY
    assert items[0]["label"] == "RIA Picks"
    assert items[0]["description"]


def test_scope_catalog_empty_for_unverified_owner():
    svc = _svc()
    svc._execute_one = lambda _sql, _params=None: None
    assert svc._scope_catalog_for_owner("nobody") == []


def test_activate_ria_picks_gate_accepts_every_verified_status():
    """The activation gate mirrors the catalog gate: a 'verified' RIA whose
    capability we just offered must not fail closed at accept time."""
    from hushh_mcp.services.ria_iam_service import RIAIAMService

    _RIA_VERIFIED_STATUSES = RIAIAMService._RIA_VERIFIED_STATUSES

    svc = _svc()
    sqls: list[str] = []

    def fake_execute_one(sql, _params=None):
        sqls.append(sql)
        return None  # RIA lookup returns nothing -> activation returns False

    svc._execute_one = fake_execute_one
    result = svc._activate_ria_picks_scope(
        {"owner_user_id": "ria-user", "receiver_user_id": "investor-user"}, "req-1"
    )

    assert result is False
    gate_sql = sqls[0]
    for status in _RIA_VERIFIED_STATUSES:
        assert f"'{status}'" in gate_sql, f"activation gate omits '{status}'"


def test_proposal_items_distinct_capabilities_have_distinct_labels():
    """Two distinct capability handles must never collapse to the same label.
    The previous hardcoded fallback labelled every non-RIA capability
    "Requested capability", so any two future capabilities would be
    indistinguishable in the receiver's review dialog."""
    svc = _svc()
    rows = [
        {
            "id": "p1",
            "scope_handle": "scp-alpha",
            "capability_key": "alpha_feed_v1",
            "direction": "requested",
            "status": "pending",
            "created_at": None,
            "expires_at": None,
            "resolved_at": None,
        },
        {
            "id": "p2",
            "scope_handle": "scp-beta",
            "capability_key": "beta_feed_v1",
            "direction": "requested",
            "status": "pending",
            "created_at": None,
            "expires_at": None,
            "resolved_at": None,
        },
    ]
    svc._execute_many = lambda _sql, _params=None: rows

    items = svc._proposal_items("req-1")
    handles = [item["scopeHandle"] for item in items]
    labels = [item["label"] for item in items]

    assert len(set(handles)) == len(handles)
    assert len(set(labels)) == len(labels), f"distinct scope ids share a label: {labels}"
    assert all(item["description"] for item in items)


def test_proposal_items_ria_picks_label_matches_catalog():
    """The receiver-facing proposal view and the offer catalog read the same
    single source of capability metadata, so labels cannot drift apart."""
    svc = _svc()
    svc._execute_many = lambda _sql, _params=None: [
        {
            "id": "p1",
            "scope_handle": "scp-ria",
            "capability_key": _RIA_ACTIVE_PICKS_CAPABILITY,
            "direction": "requested",
            "status": "pending",
            "created_at": None,
            "expires_at": None,
            "resolved_at": None,
        }
    ]
    items = svc._proposal_items("req-1")
    assert items[0]["label"] == "RIA Picks"
    assert "picks" in items[0]["description"].lower()


def test_information_scope_catalog_is_connection_independent_and_filters_private_entries():
    svc = ConnectionsService(
        scope_entries_lookup=lambda _owner: [
            {
                "scope": "attr.financial.holdings",
                "registry_handle": "s_owner_holdings",
                "label": "Holdings",
                "domain": "financial",
                "path": "holdings",
                "wildcard": False,
                "exposure_eligibility": True,
                "consumer_visible": True,
                "internal_only": False,
                "visibility_posture": "consent_required",
            },
            {
                "scope": "attr.financial.tax_id",
                "label": "Tax ID",
                "domain": "financial",
                "path": "tax_id",
                "exposure_eligibility": True,
                "consumer_visible": True,
                "internal_only": False,
                "visibility_posture": "private",
            },
        ]
    )
    svc._execute_one = lambda _sql, _params=None: {"id": "connection-1"}

    result = svc.get_information_scope_catalog("user-a", "user-b", query="hold")

    assert [entry["scope"] for entry in result["items"]] == ["attr.financial.holdings"]
    assert result["items"][0]["match_reason"] == "substring_match"
    assert "registry_handle" not in result["items"][0]
    assert (
        svc.get_exact_requestable_scope_entries("user-a", "user-b")[0]["registry_handle"]
        == "s_owner_holdings"
    )

    svc._execute_one = lambda _sql, _params=None: None
    without_connection = svc.get_information_scope_catalog("user-a", "user-b")
    assert [entry["scope"] for entry in without_connection["items"]] == ["attr.financial.holdings"]


def test_information_scope_catalog_pages_more_than_500_entries_and_resets_on_revision():
    entries = [
        {
            "scope": f"attr.professional.field_{index}",
            "registry_handle": f"s_owner_field_{index}",
            "label": f"Professional field {index}",
            "description": "Synthetic test metadata",
            "domain": "professional",
            "path": f"field_{index}",
            "exposure_eligibility": True,
            "consumer_visible": True,
            "internal_only": False,
            "visibility_posture": "consent_required",
        }
        for index in range(601)
    ]
    svc = ConnectionsService(scope_entries_lookup=lambda _owner: entries)

    pages = [
        svc.get_information_scope_catalog("user-a", "user-b", page=page, limit=100)
        for page in range(1, 8)
    ]
    assert [len(page["items"]) for page in pages] == [100] * 6 + [1]
    assert all(page["hasMore"] for page in pages[:-1])
    assert pages[-1]["hasMore"] is False
    assert pages[-1]["nextPage"] is None
    assert pages[0]["totalCount"] == 601
    assert pages[0]["domains"] == [{"domain": "professional", "count": 601}]
    assert len({page["catalogRevision"] for page in pages}) == 1
    assert {item["scope"] for page in pages for item in page["items"]} == {
        entry["scope"] for entry in entries
    }
    entries[0]["registry_handle"] = "s_rotated_owner_field"
    rotated = svc.get_information_scope_catalog(
        "user-a", "user-b", catalog_revision=pages[0]["catalogRevision"]
    )
    assert rotated["paginationReset"] is True
    assert rotated["catalogRevision"] != pages[0]["catalogRevision"]
    assert all("registry_handle" not in item for item in rotated["items"])
    entries.pop()
    refreshed = svc.get_information_scope_catalog(
        "user-a",
        "user-b",
        page=7,
        limit=100,
        catalog_revision=pages[0]["catalogRevision"],
    )
    assert refreshed["page"] == 1
    assert refreshed["paginationReset"] is True
    assert refreshed["totalCount"] == 600
    assert refreshed["catalogRevision"] != pages[0]["catalogRevision"]


def test_exact_requestable_scope_entries_do_not_depend_on_ranked_page():
    entries = [
        {
            "scope": f"attr.professional.field_{index}",
            "label": f"Professional field {index}",
            "domain": "professional",
            "exposure_eligibility": True,
            "consumer_visible": True,
            "internal_only": False,
            "visibility_posture": "consent_required",
        }
        for index in range(60)
    ]
    svc = ConnectionsService(scope_entries_lookup=lambda _owner: entries)

    exact = svc.get_exact_requestable_scope_entries("user-a", "user-b")

    assert len(exact) == 60
    assert exact[-1]["scope"] == "attr.professional.field_59"


def _requestable_entry(scope: str, label: str, domain: str, path: str = "") -> dict:
    return {
        "scope": scope,
        "label": label,
        "domain": domain,
        "path": path,
        "exposure_eligibility": True,
        "consumer_visible": True,
        "internal_only": False,
        "visibility_posture": "consent_required",
    }


def test_secrets_are_never_requestable_by_another_person_in_catalog_or_validation():
    """Contract C4. UAT 2026-09-28 offered "Runtime Secrets" to another person."""
    from hushh_mcp.consent.requestable_scope_policy import is_scope_requestable_by_others

    entries = [
        _requestable_entry(
            "attr.food.preferences.*",
            "Preferences Entities Entities Summary",
            "food",
            "preferences",
        ),
        _requestable_entry("attr.runtime_secrets.*", "Runtime Secrets", "runtime_secrets"),
        _requestable_entry("attr.runtime_secrets.llm.*", "Llm", "runtime_secrets", "llm"),
        _requestable_entry("attr.passwords.*", "Passwords", "passwords"),
        _requestable_entry("attr.health.api_keys.*", "Api Keys", "health", "api_keys"),
    ]
    # Negative control: the grammar filter that ran before this check lets the
    # runtime-secrets rows through, so the new check is what removes them.
    assert ConnectionsService._is_requestable_dynamic_scope("attr.runtime_secrets.*")
    assert ConnectionsService._is_requestable_dynamic_scope("attr.runtime_secrets.llm.*")
    svc = ConnectionsService(scope_entries_lookup=lambda _owner: entries)

    listed = svc.get_information_scope_catalog("user-a", "user-b", limit=100)
    searched = svc.get_information_scope_catalog("user-a", "user-b", query="secret")
    # Request creation validates opaque refs against exactly this list.
    exact = svc.get_exact_requestable_scope_entries("user-a", "user-b")

    assert [entry["scope"] for entry in listed["items"]] == ["attr.food.preferences.*"]
    assert searched["items"] == []
    assert [entry["scope"] for entry in exact] == ["attr.food.preferences.*"]
    assert exact[0]["label"] == "Food preferences"
    assert is_scope_requestable_by_others("attr.food.preferences.*")
    assert is_scope_requestable_by_others("attr.wallet.summary.*")
    assert not is_scope_requestable_by_others("attr.vault.recovery.*")
    assert not is_scope_requestable_by_others("not-a-scope")


class _RecordingDB:
    """Captures every (sql, params) and returns queued rows per call."""

    def __init__(self, results):
        self._results = list(results)
        self.calls = []

    def execute_raw(self, sql, params=None):
        self.calls.append((sql, params or {}))
        if "AS previews_valid" in sql:
            return SimpleNamespace(data=_row_metadata(params, getattr(self, "relationships", {})))
        rows = self._results.pop(0) if self._results else []
        return SimpleNamespace(data=rows)


class _TransactionalResult:
    def __init__(self, rows):
        self._rows = list(rows)

    def fetchall(self):
        return list(self._rows)

    def mappings(self):
        return self

    def first(self):
        return self._rows[0] if self._rows else None


class _TransactionalConnection:
    def __init__(self, results, events):
        self._results = list(results)
        self.events = events
        self.calls = []

    def execute(self, statement, params=None):
        sql = str(statement)
        self.calls.append((sql, params or {}))
        self.events.append(("execute", sql))
        rows = self._results.pop(0) if self._results else []
        return _TransactionalResult(rows)


class _TransactionContext:
    def __init__(self, connection, events):
        self._connection = connection
        self._events = events

    def __enter__(self):
        self._events.append(("begin", None))
        return self._connection

    def __exit__(self, exc_type, _exc, _traceback):
        self._events.append(("rollback" if exc_type else "commit", None))
        return False


class _TransactionalDB:
    def __init__(self, results, events):
        self.connection = _TransactionalConnection(results, events)
        self.engine = SimpleNamespace(
            begin=lambda: _TransactionContext(self.connection, events),
        )


def test_create_request_rejects_unscoped_request_for_active_pair_under_graph_gate():
    svc = _svc()
    notifications: list[dict] = []
    svc._notifier = lambda **kwargs: notifications.append(kwargs)
    events: list = []
    db = _TransactionalDB(
        [
            [],  # graph advisory lock
            [{"id": "conn-1"}],  # active canonical pair
        ],
        events,
    )

    with patch("hushh_mcp.services.connections_service.get_db", lambda: db):
        with pytest.raises(ConnectionsError) as exc:
            svc.create_request("user-a", addressee_user_id="user-b")

    assert exc.value.code == "CONNECTION_ALREADY_CONNECTED"
    assert exc.value.status_code == 409
    assert notifications == []
    sql_calls = [sql for sql, _ in db.connection.calls]
    assert "pg_advisory_xact_lock" in sql_calls[0]
    assert "FROM connections" in sql_calls[1]
    assert "FOR UPDATE" not in sql_calls[1]
    assert not any("INSERT INTO connection_requests" in sql for sql in sql_calls)
    assert events[-1][0] == "rollback"


def test_create_request_allows_valid_scoped_review_for_active_pair():
    svc = _svc()
    svc._directory_visible = lambda _viewer, _target: True
    svc._scope_catalog_for_owner = lambda _owner: [
        {
            "handle": "scp-ria",
            "capabilityKey": _RIA_ACTIVE_PICKS_CAPABILITY,
        }
    ]
    events: list = []
    db = _TransactionalDB(
        [
            [],  # graph advisory lock
            [{"id": "conn-1"}],  # active canonical pair
            [],  # no pending request
            [{"id": "req-1"}],
            [{"id": "proposal-1"}],
            [{"id": "event-1"}],
        ],
        events,
    )

    with patch("hushh_mcp.services.connections_service.get_db", lambda: db):
        result = svc.create_request(
            "user-a",
            addressee_user_id="user-b",
            requested_scope_handles=["scp-ria"],
        )

    assert result["id"] == "req-1"
    sql_calls = [sql for sql, _ in db.connection.calls]
    assert any("INSERT INTO connection_requests" in sql for sql in sql_calls)
    assert any("INSERT INTO connection_scope_proposals" in sql for sql in sql_calls)
    assert events[-1][0] == "commit"


def test_create_request_treats_only_invalid_scope_handles_as_unscoped():
    svc = _svc()
    svc._directory_visible = lambda _viewer, _target: True
    svc._scope_catalog_for_owner = lambda _owner: []
    events: list = []
    db = _TransactionalDB(
        [
            [],  # graph advisory lock
            [{"id": "conn-1"}],  # active canonical pair
        ],
        events,
    )

    with patch("hushh_mcp.services.connections_service.get_db", lambda: db):
        with pytest.raises(ConnectionsError) as exc:
            svc.create_request(
                "user-a",
                addressee_user_id="user-b",
                requested_scope_handles=["not-a-real-scope"],
            )

    assert exc.value.code == "CONNECTION_ALREADY_CONNECTED"
    assert not any("INSERT INTO connection_requests" in sql for sql, _ in db.connection.calls)


def test_create_request_rechecks_connection_after_waiting_on_pending_request():
    svc = _svc()
    notifications: list[dict] = []
    svc._notifier = lambda **kwargs: notifications.append(kwargs)
    events: list = []
    db = _TransactionalDB(
        [
            [],  # graph advisory lock
            [],  # no active pair before the concurrent accept commits
            [],  # pending request changed to accepted while this SELECT waited
            [{"id": "conn-accepted-concurrently"}],  # post-wait graph recheck
        ],
        events,
    )

    with patch("hushh_mcp.services.connections_service.get_db", lambda: db):
        with pytest.raises(ConnectionsError) as exc:
            svc.create_request("user-a", addressee_user_id="user-b")

    assert exc.value.code == "CONNECTION_ALREADY_CONNECTED"
    assert notifications == []
    connection_reads = [sql for sql, _ in db.connection.calls if "FROM connections" in sql]
    assert len(connection_reads) == 2
    assert all("FOR UPDATE" not in sql for sql in connection_reads)
    assert not any("INSERT INTO connection_requests" in sql for sql, _ in db.connection.calls)
    assert events[-1][0] == "rollback"


def test_create_request_returns_exact_same_direction_scope_retry():
    svc = _svc()
    svc._directory_visible = lambda _viewer, _target: True
    svc._scope_catalog_for_owner = lambda _owner: [
        {"handle": "scp-alpha", "capabilityKey": "alpha_feed_v1"}
    ]
    proposal = {
        "id": "proposal-alpha",
        "scope_handle": "scp-alpha",
        "capability_key": "alpha_feed_v1",
        "direction": "requested",
        "owner_user_id": "user-b",
        "receiver_user_id": "user-a",
        "status": "pending",
    }
    events: list = []
    db = _TransactionalDB(
        [
            [],  # graph advisory lock
            [],  # no active pair
            [
                {
                    "id": "req-1",
                    "requester_user_id": "user-a",
                    "addressee_user_id": "user-b",
                    "status": "pending",
                    "message": None,
                }
            ],
            [proposal],  # locked reviewable proposal set
            [],  # no expired proposals
            [proposal],  # response payload proposal history
        ],
        events,
    )

    with patch("hushh_mcp.services.connections_service.get_db", lambda: db):
        result = svc.create_request(
            "user-a",
            addressee_user_id="user-b",
            requested_scope_handles=["scp-alpha"],
        )

    assert result["id"] == "req-1"
    assert result["scopes"][0]["scopeHandle"] == "scp-alpha"
    connection_reads = [sql for sql, _ in db.connection.calls if "FROM connections" in sql]
    request_reads = [sql for sql, _ in db.connection.calls if "FROM connection_requests" in sql]
    assert all("FOR UPDATE" not in sql for sql in connection_reads)
    assert request_reads and "FOR UPDATE" in request_reads[0]
    assert not any("INSERT INTO connection_requests" in sql for sql, _ in db.connection.calls)
    assert events[-1][0] == "commit"


@pytest.mark.parametrize(
    ("existing_requester", "existing_direction"),
    [
        ("user-a", "requested"),
        ("user-b", "offered"),
    ],
)
def test_create_request_rejects_different_or_reverse_pending_scope_envelope(
    existing_requester: str,
    existing_direction: str,
):
    svc = _svc()
    svc._directory_visible = lambda _viewer, _target: True
    svc._scope_catalog_for_owner = lambda _owner: [
        {"handle": "scp-alpha", "capabilityKey": "alpha_feed_v1"},
        {"handle": "scp-beta", "capabilityKey": "beta_feed_v1"},
    ]
    caller_handle = "scp-beta" if existing_requester == "user-a" else "scp-alpha"
    events: list = []
    db = _TransactionalDB(
        [
            [],  # graph advisory lock
            [],  # no active pair
            [
                {
                    "id": "req-1",
                    "requester_user_id": existing_requester,
                    "addressee_user_id": ("user-b" if existing_requester == "user-a" else "user-a"),
                    "status": "pending",
                    "message": None,
                }
            ],
            [
                {
                    "id": "proposal-alpha",
                    "scope_handle": "scp-alpha",
                    "capability_key": "alpha_feed_v1",
                    "direction": existing_direction,
                    "owner_user_id": "user-b",
                    "receiver_user_id": "user-a",
                    "status": "pending",
                }
            ],
            [],  # no expired proposals
        ],
        events,
    )

    with patch("hushh_mcp.services.connections_service.get_db", lambda: db):
        with pytest.raises(ConnectionsError) as exc:
            svc.create_request(
                "user-a",
                addressee_user_id="user-b",
                requested_scope_handles=[caller_handle],
            )

    assert exc.value.code == "CONNECTION_SCOPE_REVIEW_ALREADY_PENDING"
    assert exc.value.status_code == 409
    assert not any("INSERT INTO connection_requests" in sql for sql, _ in db.connection.calls)
    assert events[-1][0] == "rollback"


def test_create_request_replaces_an_all_expired_scope_envelope_atomically():
    svc = _svc()
    svc._directory_visible = lambda _viewer, _target: True
    svc._scope_catalog_for_owner = lambda _owner: [
        {"handle": "scp-alpha", "capabilityKey": "alpha_feed_v1"}
    ]
    events: list = []
    db = _TransactionalDB(
        [
            [],  # graph advisory lock
            [{"id": "conn-1"}],  # active pair; scoped review remains valid
            [
                {
                    "id": "req-expired",
                    "requester_user_id": "user-a",
                    "addressee_user_id": "user-b",
                    "status": "pending",
                    "message": None,
                }
            ],
            [],  # no current reviewable proposals
            [{"id": "proposal-expired"}],  # expired proposal transition
            [{"id": "expired-event"}],
            [{"id": "req-expired"}],  # cancel stale parent request
            [{"id": "req-fresh"}],
            [{"id": "proposal-fresh"}],
            [{"id": "proposed-event"}],
        ],
        events,
    )

    with patch("hushh_mcp.services.connections_service.get_db", lambda: db):
        result = svc.create_request(
            "user-a",
            addressee_user_id="user-b",
            requested_scope_handles=["scp-alpha"],
        )

    assert result["id"] == "req-fresh"
    request_updates = [
        (sql, params) for sql, params in db.connection.calls if "UPDATE connection_requests" in sql
    ]
    assert request_updates[0][1] == {"request_id": "req-expired"}
    event_types = [
        params["event_type"]
        for sql, params in db.connection.calls
        if "INSERT INTO connection_scope_proposal_events" in sql
    ]
    assert event_types == ["EXPIRED", "PROPOSED"]
    assert events[-1][0] == "commit"


def test_create_request_replaces_scope_envelope_expired_by_maintenance():
    svc = _svc()
    svc._directory_visible = lambda _viewer, _target: True
    svc._scope_catalog_for_owner = lambda _owner: [
        {"handle": "scp-alpha", "capabilityKey": "alpha_feed_v1"}
    ]
    events: list = []
    db = _TransactionalDB(
        [
            [],  # graph advisory lock
            [{"id": "conn-1"}],  # active pair; capability review is valid
            [
                {
                    "id": "req-pre-expired",
                    "requester_user_id": "user-a",
                    "addressee_user_id": "user-b",
                    "status": "pending",
                    "message": None,
                }
            ],
            [],  # maintenance already removed every reviewable proposal
            [],  # this transaction has nothing left to expire
            [{"id": "proposal-pre-expired"}],  # durable scope-envelope history
            [{"id": "req-pre-expired"}],  # cancel stale parent request
            [{"id": "req-fresh"}],
            [{"id": "proposal-fresh"}],
            [{"id": "proposed-event"}],
        ],
        events,
    )

    with patch("hushh_mcp.services.connections_service.get_db", lambda: db):
        result = svc.create_request(
            "user-a",
            addressee_user_id="user-b",
            requested_scope_handles=["scp-alpha"],
        )

    assert result["id"] == "req-fresh"
    history_reads = [
        (sql, params)
        for sql, params in db.connection.calls
        if "FROM connection_scope_proposals" in sql
        and "ORDER BY created_at ASC, id ASC" in sql
        and "status = 'pending'" not in sql
    ]
    assert history_reads[0][1] == {"request_id": "req-pre-expired"}
    assert not any(
        params.get("event_type") == "EXPIRED"
        for sql, params in db.connection.calls
        if "INSERT INTO connection_scope_proposal_events" in sql
    )
    assert events[-1][0] == "commit"


def test_expire_pending_scope_proposals_records_each_transition_once():
    svc = _svc()
    captured: dict[str, object] = {}
    events: list[dict[str, object]] = []

    def execute_many(sql, params=None):
        captured["sql"] = sql
        captured["params"] = params
        return [{"id": "proposal-1"}, {"id": "proposal-2"}]

    svc._execute_many = execute_many
    svc._record_scope_event = lambda proposal_id, **kwargs: events.append(
        {"proposal_id": proposal_id, **kwargs}
    )

    assert svc._expire_pending_scope_proposals("req-1") == 2
    assert "status = 'pending'" in str(captured["sql"])
    assert "expires_at <= NOW()" in str(captured["sql"])
    assert captured["params"] == {"request_id": "req-1"}
    assert [event["proposal_id"] for event in events] == ["proposal-1", "proposal-2"]
    assert {event["event_type"] for event in events} == {"EXPIRED"}
    assert {event["reason"] for event in events} == {"scope_review_window_expired"}


def test_reviewable_scope_proposals_locks_only_unexpired_pending_rows():
    svc = _svc()
    captured: dict[str, object] = {}

    def execute_many(sql, params=None):
        captured["sql"] = sql
        captured["params"] = params
        return []

    svc._execute_many = execute_many

    assert svc._reviewable_scope_proposals("req-1") == []
    sql = str(captured["sql"])
    assert "status = 'pending'" in sql
    assert "expires_at > NOW()" in sql
    assert "FOR UPDATE" in sql
    assert captured["params"] == {"request_id": "req-1"}


def test_expire_due_capabilities_sweeps_pending_and_active_proposals():
    svc = _svc()
    calls: list[tuple[str, object]] = []
    svc._transaction = nullcontext

    def execute_many(sql, params=None):
        calls.append((sql, params))
        return []

    svc._execute_many = execute_many

    assert svc.expire_due_capabilities() == 0
    assert "status IN ('pending', 'active')" in calls[0][0]
    assert "expires_at <= NOW()" in calls[0][0]


def test_accept_settles_expired_scopes_without_granting_them():
    svc = _svc()
    db = _RecordingDB(
        [
            [
                {
                    "id": "req-1",
                    "requester_user_id": "user-a",
                    "addressee_user_id": "user-b",
                    "status": "pending",
                }
            ],
            [{"id": "proposal-expired"}],
            [{"id": "event-expired"}],
            [],
            [{"id": "conn-1", "user_a_id": "user-a", "user_b_id": "user-b"}],
            [{"id": "trusted-a-b"}],
            [{"id": "trusted-b-a"}],
            [{"id": "req-1"}],
        ]
    )

    with patch("hushh_mcp.services.connections_service.get_db", lambda: db):
        result = svc.accept_request(
            "user-b",
            "req-1",
            selected_requested_scope_handles=[],
            selected_offered_scope_handles=[],
        )

    assert result["status"] == "accepted"
    assert result["scopeResults"] == []
    assert any(
        "UPDATE connection_scope_proposals" in sql and "expires_at <= NOW()" in sql
        for sql, _ in db.calls
    )
    expired_events = [
        params for sql, params in db.calls if "INSERT INTO connection_scope_proposal_events" in sql
    ]
    assert expired_events == [
        {
            "proposal_id": "proposal-expired",
            "event_type": "EXPIRED",
            "actor_user_id": None,
            "reason": "scope_review_window_expired",
        }
    ]
    assert not any(
        "INSERT INTO relationship_share_grants" in sql
        or "INSERT INTO ria_investor_relationships" in sql
        for sql, _ in db.calls
    )


def test_accept_takes_graph_gate_before_locking_request_row():
    svc = _svc()
    svc._transaction = nullcontext
    transaction_connection = object()
    svc._transaction_connection = transaction_connection
    events: list[tuple[str, object]] = []
    request = {
        "id": "req-1",
        "requester_user_id": "user-a",
        "addressee_user_id": "user-b",
        "status": "accepted",
    }

    def load_request(_request_id: str, *, for_update: bool = False):
        events.append(("request", for_update))
        return request

    svc._load_request = load_request
    svc._proposal_items = lambda _request_id: []

    def lock_graph(connection, *, user_ids):
        events.append(("graph", (connection, user_ids)))

    with patch(
        "hushh_mcp.services.connections_service.lock_connection_graph_users",
        lock_graph,
    ):
        result = svc.accept_request("user-b", "req-1")

    assert result["status"] == "accepted"
    assert [event[0] for event in events] == ["request", "graph", "request"]
    assert events[0] == ("request", False)
    assert events[2] == ("request", True)
    assert events[1][1] == (transaction_connection, {"user-a", "user-b"})


def test_accept_rejects_participant_change_after_graph_gate():
    svc = _svc()
    svc._transaction = nullcontext
    svc._transaction_connection = object()
    responses = iter(
        [
            {
                "id": "req-1",
                "requester_user_id": "user-a",
                "addressee_user_id": "user-b",
                "status": "pending",
            },
            {
                "id": "req-1",
                "requester_user_id": "user-c",
                "addressee_user_id": "user-b",
                "status": "pending",
            },
        ]
    )
    svc._load_request = lambda _request_id, *, for_update=False: next(responses)

    with (
        patch(
            "hushh_mcp.services.connections_service.lock_connection_graph_users",
            lambda *_args, **_kwargs: None,
        ),
        pytest.raises(ConnectionsError) as exc,
    ):
        svc.accept_request("user-b", "req-1")

    assert exc.value.code == "CONNECTION_REQUEST_CHANGED"
    assert exc.value.status_code == 409


def test_accept_creates_connection_and_two_trusted_edges():
    svc = _svc()
    # 1) load request row -> addressee is user-b (the acceptor)
    # 2) no scope proposals
    # 3) insert connections -> returns id
    # 4) insert trusted edge a->b
    # 5) insert trusted edge b->a
    # 6) update request -> accepted
    db = _RecordingDB(
        [
            [
                {
                    "id": "req-1",
                    "requester_user_id": "user-a",
                    "addressee_user_id": "user-b",
                    "status": "pending",
                }
            ],
            [],  # no expired scope proposals
            [],  # proposal review -> no scopes
            [{"id": "conn-1"}],
            [{"id": "tc-1"}],
            [{"id": "tc-2"}],
            [{"id": "req-1"}],
        ]
    )
    svc._display_name_for = lambda user_id: {"user-a": "Alice", "user-b": "Bob"}[user_id]
    with patch("hushh_mcp.services.connections_service.get_db", lambda: db):
        out = svc.accept_request("user-b", "req-1")
    assert out["status"] == "accepted"
    assert out["connectionId"] == "conn-1"
    # Two trusted_connections INSERTs happened.
    trusted_inserts = [c for c in db.calls if "INSERT INTO trusted_connections" in c[0]]
    assert len(trusted_inserts) == 2
    # Regression guard: accepting a connection must never touch location
    # sharing on its own. A newly accepted connection used to silently
    # fan out a bidirectional live-location grant to both people with no
    # request involved (auto_start_share_for_new_peer, removed). Location
    # sharing may only ever be created by an explicit
    # OneLocationAgentService.approve_request call against a real,
    # explicit OneLocationAccessRequest.
    assert not any("one_location_share_grants" in c[0] for c in db.calls)
    assert not any("one_location_map_preferences" in c[0] for c in db.calls)
    feed_inserts = [(sql, params) for sql, params in db.calls if "INSERT INTO feed_events" in sql]
    assert len(feed_inserts) == 2
    assert {params["owner_user_id"] for _, params in feed_inserts} == {"user-a", "user-b"}
    assert {params["source_row_id"] for _, params in feed_inserts} == {"req-1"}
    assert {params["counterpart_label"] for _, params in feed_inserts} == {"Alice", "Bob"}
    assert all("counterpart_user_id" not in params for _, params in feed_inserts)


def test_accept_notifies_the_requester_not_the_acceptor():
    """#6507: accept_request had no notifier call at all before this.

    The nudge must go to the ORIGINAL requester (user-a), not the person who
    just acted (user-b, the addressee) -- they already know what they did.
    """
    svc = _svc()
    db = _RecordingDB(
        [
            [
                {
                    "id": "req-1",
                    "requester_user_id": "user-a",
                    "addressee_user_id": "user-b",
                    "status": "pending",
                }
            ],
            [],  # no expired scope proposals
            [],  # proposal review -> no scopes
            [{"id": "conn-1"}],
            [{"id": "tc-1"}],
            [{"id": "tc-2"}],
            [{"id": "req-1"}],
        ]
    )
    svc._display_name_for = lambda user_id: {"user-a": "Alice", "user-b": "Bob"}[user_id]
    calls = []
    svc._resolution_notifier = lambda **kw: calls.append(kw)
    with patch("hushh_mcp.services.connections_service.get_db", lambda: db):
        svc.accept_request("user-b", "req-1")

    assert calls == [
        {
            "requester_user_id": "user-a",
            "resolver_user_id": "user-b",
            "accepted": True,
            "connection_request_id": "req-1",
        }
    ]


def test_accept_does_not_notify_on_idempotent_replay():
    """Re-accepting an already-accepted request must not fire a second push."""
    svc = _svc()
    svc._transaction = nullcontext
    svc._load_request = lambda _request_id, *, for_update=False: {
        "id": "req-1",
        "requester_user_id": "user-a",
        "addressee_user_id": "user-b",
        "status": "accepted",
    }
    svc._proposal_items = lambda _request_id: []
    calls = []
    svc._resolution_notifier = lambda **kw: calls.append(kw)

    svc.accept_request("user-b", "req-1")

    assert calls == []


def test_accept_resolution_notify_failure_does_not_break_the_write():
    """A failing resolution notifier is swallowed; acceptance still succeeds."""
    svc = _svc()
    db = _RecordingDB(
        [
            [
                {
                    "id": "req-1",
                    "requester_user_id": "user-a",
                    "addressee_user_id": "user-b",
                    "status": "pending",
                }
            ],
            [],
            [],
            [{"id": "conn-1"}],
            [{"id": "tc-1"}],
            [{"id": "tc-2"}],
            [{"id": "req-1"}],
        ]
    )
    svc._display_name_for = lambda user_id: {"user-a": "Alice", "user-b": "Bob"}[user_id]

    def _boom(**_kw):
        raise RuntimeError("fcm down")

    svc._resolution_notifier = _boom
    with patch("hushh_mcp.services.connections_service.get_db", lambda: db):
        out = svc.accept_request("user-b", "req-1")

    assert out["status"] == "accepted"
    assert out["connectionId"] == "conn-1"


def test_accept_request_never_imports_or_calls_location_service():
    """Structural guard against re-wiring auto-share into accept_request.

    This is what actually broke: a prior commit imported
    OneLocationAgentService inside accept_request and called
    auto_start_share_for_new_peer as a bidirectional post-commit side
    effect, with no explicit location request anywhere in the path. Assert
    directly on the source so a future edit that reintroduces an import of
    or a call into the location service from here fails loudly instead of
    silently. (Comments in accept_request are allowed to *mention*
    OneLocationAgentService.approve_request as a pointer for readers --
    only real imports/calls are checked here.)
    """
    import inspect

    from hushh_mcp.services.connections_service import ConnectionsService

    lines = inspect.getsource(ConnectionsService.accept_request).splitlines()
    code_only = "\n".join(line for line in lines if not line.strip().startswith("#"))
    assert "one_location_agent_service" not in code_only.lower()
    assert "OneLocationAgentService" not in code_only
    assert "auto_start_share_for_new_peer" not in code_only
    assert "auto_share" not in code_only.lower()


def test_accept_rejected_when_not_addressee():
    svc = _svc()
    db = _RecordingDB(
        [
            [
                {
                    "id": "req-1",
                    "requester_user_id": "user-a",
                    "addressee_user_id": "user-b",
                    "status": "pending",
                }
            ]
        ]
    )
    with patch("hushh_mcp.services.connections_service.get_db", lambda: db):
        with pytest.raises(ConnectionsError) as exc:
            svc.accept_request("user-c", "req-1")
    assert exc.value.status_code == 403


def test_accept_with_scope_proposals_requires_explicit_bilateral_selection():
    svc = _svc()
    db = _RecordingDB(
        [
            [
                {
                    "id": "req-1",
                    "requester_user_id": "ria-user",
                    "addressee_user_id": "investor-user",
                    "status": "pending",
                }
            ],
            [],  # no expired scope proposals
            [
                {
                    "id": "proposal-1",
                    "scope_handle": "scp-ria",
                    "capability_key": "ria_active_picks_feed_v1",
                    "direction": "requested",
                    "owner_user_id": "ria-user",
                    "receiver_user_id": "investor-user",
                    "status": "pending",
                }
            ],
        ]
    )
    with patch("hushh_mcp.services.connections_service.get_db", lambda: db):
        with pytest.raises(ConnectionsError) as exc:
            svc.accept_request("investor-user", "req-1")

    assert exc.value.code == "CONNECTION_SCOPE_SELECTION_REQUIRED"
    assert not any("INSERT INTO connections" in sql for sql, _ in db.calls)


def test_scope_proposal_history_hides_authority_columns():
    svc = _svc()
    db = _RecordingDB(
        [
            [
                {
                    "id": "req-1",
                    "requester_user_id": "ria-user",
                    "addressee_user_id": "investor-user",
                    "status": "accepted",
                }
            ],
            [
                {
                    "id": "proposal-1",
                    "scope_handle": "scp-ria",
                    "capability_key": "ria_active_picks_feed_v1",
                    "direction": "requested",
                    "owner_user_id": "ria-user",
                    "receiver_user_id": "investor-user",
                    "status": "active",
                    "created_at": "2026-07-30T00:00:00Z",
                    "resolved_at": "2026-07-30T00:01:00Z",
                }
            ],
            [
                {
                    "connection_scope_proposal_id": "proposal-1",
                    "event_type": "ACTIVATED",
                    "reason": None,
                    "created_at": "2026-07-30T00:01:00Z",
                }
            ],
        ]
    )
    with patch("hushh_mcp.services.connections_service.get_db", lambda: db):
        result = svc.get_scope_proposal_history("investor-user", "req-1")

    item = result["items"][0]
    assert item["scopeHandle"] == "scp-ria"
    assert item["history"] == [
        {"type": "ACTIVATED", "reason": None, "createdAt": "2026-07-30T00:01:00Z"}
    ]
    assert "id" not in item
    assert "capabilityKey" not in item
    assert "ownerUserId" not in item


def test_cancel_rejected_when_not_requester():
    svc = _svc()
    db = _RecordingDB(
        [
            [
                {
                    "id": "req-1",
                    "requester_user_id": "user-a",
                    "addressee_user_id": "user-b",
                    "status": "pending",
                }
            ]
        ]
    )
    with patch("hushh_mcp.services.connections_service.get_db", lambda: db):
        with pytest.raises(ConnectionsError) as exc:
            svc.cancel_request("user-b", "req-1")
    assert exc.value.status_code == 403


def test_cancel_marks_request_and_pending_scope_proposals_declined():
    svc = _svc()
    db = _RecordingDB(
        [
            [
                {
                    "id": "req-1",
                    "requester_user_id": "user-a",
                    "addressee_user_id": "user-b",
                    "status": "pending",
                }
            ],
            [{"id": "req-1"}],
            [{"id": "proposal-1"}],
            [{"id": "event-1"}],
        ]
    )
    with patch("hushh_mcp.services.connections_service.get_db", lambda: db):
        out = svc.cancel_request("user-a", "req-1")

    assert out == {"status": "cancelled", "requestId": "req-1"}
    feed_params = [params for sql, params in db.calls if "INSERT INTO feed_events" in sql]
    assert [(p["owner_user_id"], p["actor_is_self"]) for p in feed_params] == [
        ("user-a", True),
        ("user-b", False),
    ]
    assert all(
        p["event_type"] == "connection_withdrawn" and p["source_row_id"] == "req-1"
        for p in feed_params
    )
    proposal_update = next(
        (sql, params) for sql, params in db.calls if "UPDATE connection_scope_proposals" in sql
    )
    assert proposal_update[1] == {"status": "declined", "request_id": "req-1"}
    _, event_params = next(
        (sql, params)
        for sql, params in db.calls
        if "INSERT INTO connection_scope_proposal_events" in sql
    )
    assert event_params == {
        "proposal_id": "proposal-1",
        "event_type": "DECLINED",
        "actor_user_id": "user-a",
        "reason": "connection_cancelled",
    }


def test_cancel_notifies_the_addressee_not_the_requester():
    # Cancelling used to write the DB and tell nobody -- the addressee's
    # pending request just sat there, indistinguishable from one still
    # awaiting a reply, until their next reconcile.
    svc = _svc()
    db = _RecordingDB(
        [
            [
                {
                    "id": "req-1",
                    "requester_user_id": "user-a",
                    "addressee_user_id": "user-b",
                    "status": "pending",
                }
            ],
            [{"id": "req-1"}],
            [],
            [],
        ]
    )
    notify_calls: list[dict] = []
    svc._cancel_notifier = lambda **kwargs: notify_calls.append(kwargs)
    with patch("hushh_mcp.services.connections_service.get_db", lambda: db):
        out = svc.cancel_request("user-a", "req-1")

    assert out == {"status": "cancelled", "requestId": "req-1"}
    assert notify_calls == [
        {
            "addressee_user_id": "user-b",
            "requester_user_id": "user-a",
            "connection_request_id": "req-1",
        }
    ]


def test_cancel_does_not_notify_when_the_request_was_already_resolved():
    # A race: the addressee accepted/declined right before the cancel
    # arrived, so the guarded UPDATE affects no row. Nothing to tell them.
    svc = _svc()
    db = _RecordingDB(
        [
            [
                {
                    "id": "req-1",
                    "requester_user_id": "user-a",
                    "addressee_user_id": "user-b",
                    "status": "pending",
                }
            ],
            [],
            [],
            [],
        ]
    )
    notify_calls: list[dict] = []
    svc._cancel_notifier = lambda **kwargs: notify_calls.append(kwargs)
    with patch("hushh_mcp.services.connections_service.get_db", lambda: db):
        with pytest.raises(ConnectionsError) as stale:
            svc.cancel_request("user-a", "req-1")
        assert stale.value.status_code == 409
    assert not any("UPDATE connection_scope_proposals" in sql for sql, _ in db.calls)

    assert notify_calls == []
    assert not any("INSERT INTO feed_events" in sql for sql, _ in db.calls)


def test_cancel_notify_failure_does_not_break_the_write():
    svc = _svc()
    db = _RecordingDB(
        [
            [
                {
                    "id": "req-1",
                    "requester_user_id": "user-a",
                    "addressee_user_id": "user-b",
                    "status": "pending",
                }
            ],
            [{"id": "req-1"}],
            [],
            [],
        ]
    )

    def _boom(**_kwargs):
        raise RuntimeError("fcm is down")

    svc._cancel_notifier = _boom
    with patch("hushh_mcp.services.connections_service.get_db", lambda: db):
        out = svc.cancel_request("user-a", "req-1")

    assert out == {"status": "cancelled", "requestId": "req-1"}


def test_reject_rejected_when_not_addressee():
    svc = _svc()
    db = _RecordingDB(
        [
            [
                {
                    "id": "req-1",
                    "requester_user_id": "user-a",
                    "addressee_user_id": "user-b",
                    "status": "pending",
                }
            ]
        ]
    )
    with patch("hushh_mcp.services.connections_service.get_db", lambda: db):
        with pytest.raises(ConnectionsError) as exc:
            svc.reject_request("user-c", "req-1")
    assert exc.value.status_code == 403


@pytest.mark.parametrize("terminal_status", ["accepted", "cancelled"])
def test_reject_refuses_non_pending_terminal_requests(terminal_status: str) -> None:
    svc = _svc()
    svc._transaction = nullcontext
    svc._load_request = lambda _request_id, *, for_update=False: {
        "id": "req-1",
        "requester_user_id": "user-a",
        "addressee_user_id": "user-b",
        "status": terminal_status,
    }
    svc._execute_one = lambda *_args, **_kwargs: pytest.fail(
        "a terminal request must not be mutated or projected"
    )

    with pytest.raises(ConnectionsError) as exc:
        svc.reject_request("user-b", "req-1")

    assert exc.value.code == "CONNECTION_NOT_PENDING"
    assert exc.value.status_code == 409


def test_reject_retry_is_idempotent_without_duplicate_projection() -> None:
    svc = _svc()
    svc._transaction = nullcontext
    svc._load_request = lambda _request_id, *, for_update=False: {
        "id": "req-1",
        "requester_user_id": "user-a",
        "addressee_user_id": "user-b",
        "status": "rejected",
    }
    svc._execute_one = lambda *_args, **_kwargs: pytest.fail(
        "an already-rejected request must not be mutated or projected"
    )

    assert svc.reject_request("user-b", "req-1") == {
        "status": "rejected",
        "requestId": "req-1",
    }


def test_reject_projects_only_after_the_guarded_update_succeeds() -> None:
    svc = _svc()
    svc._transaction = nullcontext
    svc._load_request = lambda _request_id, *, for_update=False: {
        "id": "req-1",
        "requester_user_id": "user-a",
        "addressee_user_id": "user-b",
        "status": "pending",
    }
    svc._execute_one = lambda _sql, _params=None: None
    svc._resolve_pending_scope_proposals = lambda *_args, **_kwargs: pytest.fail(
        "a lost pending transition must not resolve proposals"
    )
    svc._record_connection_feed_transition = lambda **_kwargs: pytest.fail(
        "a lost pending transition must not create Feed history"
    )

    with pytest.raises(ConnectionsError) as exc:
        svc.reject_request("user-b", "req-1")

    assert exc.value.code == "CONNECTION_NOT_PENDING"
    assert exc.value.status_code == 409


def test_reject_feed_projection_is_idempotent_and_omits_user_ids() -> None:
    svc = _svc()
    svc._transaction = nullcontext
    svc._load_request = lambda _request_id, *, for_update=False: {
        "id": "req-1",
        "requester_user_id": "user-a",
        "addressee_user_id": "user-b",
        "status": "pending",
    }
    calls: list[tuple[str, dict]] = []

    def execute_one(sql, params=None):
        calls.append((sql, params or {}))
        return {"id": "req-1"}

    svc._execute_one = execute_one
    svc._resolve_pending_scope_proposals = lambda *_args, **_kwargs: None
    svc._display_name_for = lambda user_id: {"user-a": "Alice", "user-b": "Bob"}[user_id]
    assert svc.reject_request("user-b", "req-1") == {
        "status": "rejected",
        "requestId": "req-1",
    }

    feed_inserts = [(sql, params) for sql, params in calls if "INSERT INTO feed_events" in sql]
    assert len(feed_inserts) == 2
    assert {params["source_row_id"] for _, params in feed_inserts} == {"req-1"}
    assert all("counterpart_user_id" not in params for _, params in feed_inserts)


def test_reject_notifies_the_requester_not_the_rejecter():
    """#6507: reject_request had no notifier call at all before this."""
    svc = _svc()
    svc._transaction = nullcontext
    svc._load_request = lambda _request_id, *, for_update=False: {
        "id": "req-1",
        "requester_user_id": "user-a",
        "addressee_user_id": "user-b",
        "status": "pending",
    }
    svc._execute_one = lambda _sql, _params=None: {"id": "req-1"}
    svc._resolve_pending_scope_proposals = lambda *_args, **_kwargs: None
    svc._display_name_for = lambda user_id: {"user-a": "Alice", "user-b": "Bob"}[user_id]
    calls = []
    svc._resolution_notifier = lambda **kw: calls.append(kw)

    svc.reject_request("user-b", "req-1")

    assert calls == [
        {
            "requester_user_id": "user-a",
            "resolver_user_id": "user-b",
            "accepted": False,
            "connection_request_id": "req-1",
        }
    ]


def test_reject_does_not_notify_on_idempotent_replay():
    """Re-rejecting an already-rejected request must not fire a second push."""
    svc = _svc()
    svc._transaction = nullcontext
    svc._load_request = lambda _request_id, *, for_update=False: {
        "id": "req-1",
        "requester_user_id": "user-a",
        "addressee_user_id": "user-b",
        "status": "rejected",
    }
    svc._execute_one = lambda *_args, **_kwargs: pytest.fail(
        "an already-rejected request must not be mutated or projected"
    )
    calls = []
    svc._resolution_notifier = lambda **kw: calls.append(kw)

    svc.reject_request("user-b", "req-1")

    assert calls == []


def test_reject_resolution_notify_failure_does_not_break_the_write():
    """A failing resolution notifier is swallowed; rejection still succeeds."""
    svc = _svc()
    svc._transaction = nullcontext
    svc._load_request = lambda _request_id, *, for_update=False: {
        "id": "req-1",
        "requester_user_id": "user-a",
        "addressee_user_id": "user-b",
        "status": "pending",
    }
    svc._execute_one = lambda _sql, _params=None: {"id": "req-1"}
    svc._resolve_pending_scope_proposals = lambda *_args, **_kwargs: None
    svc._display_name_for = lambda user_id: {"user-a": "Alice", "user-b": "Bob"}[user_id]

    def _boom(**_kw):
        raise RuntimeError("fcm down")

    svc._resolution_notifier = _boom

    out = svc.reject_request("user-b", "req-1")

    assert out == {"status": "rejected", "requestId": "req-1"}


def test_reject_feed_failure_rolls_back_the_relationship_transition() -> None:
    """A durable relationship state may not commit without its Feed history."""

    svc = _svc()
    request_row = {
        "id": "req-1",
        "requester_user_id": "user-a",
        "addressee_user_id": "user-b",
        "status": "pending",
    }
    events: list[tuple[str, object]] = []
    db = _TransactionalDB(
        [
            [request_row],
            [{"id": "req-1"}],
        ],
        events,
    )
    original_execute = db.connection.execute

    def fail_feed_insert(statement, params=None):
        sql = str(statement)
        if "INSERT INTO feed_events" in sql:
            db.connection.calls.append((sql, params or {}))
            events.append(("execute", sql))
            raise RuntimeError("simulated Feed write failure")
        return original_execute(statement, params)

    db.connection.execute = fail_feed_insert
    svc._resolve_pending_scope_proposals = lambda *_args, **_kwargs: None
    svc._display_name_for = lambda user_id: {"user-a": "Alice", "user-b": "Bob"}[user_id]

    with (
        patch("hushh_mcp.services.connections_service.get_db", lambda: db),
        pytest.raises(RuntimeError, match="Feed write failure"),
    ):
        svc.reject_request("user-b", "req-1")

    assert events[-1] == ("rollback", None)
    update_index = next(
        index
        for index, (_kind, sql) in enumerate(events)
        if isinstance(sql, str) and "UPDATE connection_requests" in sql
    )
    feed_index = next(
        index
        for index, (_kind, sql) in enumerate(events)
        if isinstance(sql, str) and "INSERT INTO feed_events" in sql
    )
    assert update_index < feed_index


def test_remove_connection_feed_projection_uses_connection_id() -> None:
    svc = _svc()
    notifications: list[dict] = []
    svc._disconnect_notifier = lambda **kwargs: notifications.append(kwargs)
    svc._transaction = nullcontext
    rows = iter(
        [
            {
                "id": "conn-1",
                "user_a_id": "user-a",
                "user_b_id": "user-b",
                "status": "active",
            },
            {"id": "conn-1", "revoked_at": "2026-08-26T12:00:00+00:00"},
            {"id": "conn-1"},  # final disconnect episode after Circle cleanup
        ]
    )
    calls: list[tuple[str, dict]] = []

    def execute_one(sql, params=None):
        calls.append((sql, params or {}))
        if "INSERT INTO feed_events" in sql:
            return None
        return next(rows)

    svc._execute_one = execute_one
    svc._execute_many = lambda _sql, _params=None: []
    svc._revoke_pair_capabilities = lambda **_kwargs: None
    svc._end_one_location_circle_memberships = lambda **_kwargs: None
    svc._display_name_for = lambda user_id: {"user-a": "Alice", "user-b": "Bob"}[user_id]
    assert svc.remove_connection("user-a", "conn-1") == {"removed": 1}

    feed_inserts = [(sql, params) for sql, params in calls if "INSERT INTO feed_events" in sql]
    assert len(feed_inserts) == 2
    assert {params["source_row_id"] for _, params in feed_inserts} == {
        "conn-1:2026-08-26T12:00:00+00:00"
    }
    assert all("counterpart_user_id" not in params for _, params in feed_inserts)
    assert notifications == [
        {
            "recipient_user_id": "user-a",
            "counterpart_user_id": "user-b",
            "actor_user_id": "user-a",
            "connection_id": "conn-1",
            "revocation_id": "2026-08-26T12:00:00+00:00",
        },
        {
            "recipient_user_id": "user-b",
            "counterpart_user_id": "user-a",
            "actor_user_id": "user-a",
            "connection_id": "conn-1",
            "revocation_id": "2026-08-26T12:00:00+00:00",
        },
    ]


def test_connection_removed_notifier_failure_never_rolls_back_disconnect() -> None:
    svc = _svc()
    svc._transaction = nullcontext
    rows = iter(
        [
            {
                "id": "conn-1",
                "user_a_id": "user-a",
                "user_b_id": "user-b",
                "status": "active",
            },
            {"id": "conn-1", "revoked_at": "2026-08-26T12:00:00+00:00"},
            {"id": "conn-1"},
        ]
    )

    def execute_one(sql, params=None):
        if "INSERT INTO feed_events" in sql:
            return None
        return next(rows)

    svc._execute_one = execute_one
    svc._execute_many = lambda _sql, _params=None: []
    svc._revoke_pair_capabilities = lambda **_kwargs: None
    svc._end_one_location_circle_memberships = lambda **_kwargs: None
    svc._display_name_for = lambda user_id: {"user-a": "Alice", "user-b": "Bob"}[user_id]
    svc._disconnect_notifier = lambda **_kwargs: (_ for _ in ()).throw(RuntimeError("push down"))

    assert svc.remove_connection("user-a", "conn-1") == {"removed": 1}


def test_search_directory_reuses_ready_people_and_annotates_relationship():
    svc = _svc()
    # People come from the One Location "Ready people" lookup (list_verified_recipients),
    # which resolves display names — never a raw user id.
    svc._directory_lookup = lambda owner_user_id: [
        {"userId": "user-b", "displayName": "Bob"},
        {"userId": "user-c", "displayName": "Cara"},
        {"userId": "user-d", "displayName": "Dan"},
        {"userId": "user-e", "displayName": "Eve"},
    ]
    db = _RecordingDB([])
    db.relationships = {
        "user-b": "pending_outgoing",
        "user-d": "pending_incoming",
        "user-c": "connected",
    }
    with patch("hushh_mcp.services.connections_service.get_db", lambda: db):
        out = svc.search_directory("user-a", query="", page=1, limit=20)
    by_id = {i["userId"]: i for i in out["items"]}
    assert by_id["user-b"]["displayName"] == "Bob"
    assert by_id["user-b"]["relationship"] == "pending_outgoing"
    assert by_id["user-c"]["relationship"] == "connected"
    assert by_id["user-d"]["relationship"] == "pending_incoming"
    assert by_id["user-e"]["relationship"] == "none"


def test_search_directory_filters_by_query_against_display_name():
    svc = _svc()
    svc._directory_lookup = lambda owner_user_id: [
        {"userId": "user-b", "displayName": "Bob"},
        {"userId": "user-c", "displayName": "Cara"},
    ]
    db = _RecordingDB([[], [], []])  # no pending / connections
    with patch("hushh_mcp.services.connections_service.get_db", lambda: db):
        out = svc.search_directory("user-a", query="car", page=1, limit=20)
    assert [i["userId"] for i in out["items"]] == ["user-c"]


def test_search_directory_fallback_matches_prefixes_and_ranks_them():
    """The in-memory fallback mirrors SQL prefix tiers and 1-char anti-enumeration."""
    svc = _svc()
    svc._directory_lookup = lambda owner_user_id: [
        {"userId": "u-anand", "displayName": "Anand"},  # contains n, starts with a
        {"userId": "u-nirmal", "displayName": "Nirmal"},
        {"userId": "u-abdul", "displayName": "Abdul Nasser"},  # second word starts with n
        {"userId": "u-nilesh", "displayName": "Nilesh"},
    ]
    # 1-char query against pure strangers returns nothing (blocks A-Z scraping).
    stranger_db = _RecordingDB([[], [], []])
    with patch("hushh_mcp.services.connections_service.get_db", lambda: stranger_db):
        stranger_out = svc.search_directory("user-a", query="n", page=1, limit=20)
    assert stranger_out["items"] == []
    assert stranger_out["hasMore"] is False

    # Within the viewer's own relationship graph, 1-char prefix tiers still resolve,
    # ranking first-name prefixes above second-word prefixes and excluding substring-only "Anand".
    graph_db = _RecordingDB([[], [], []])
    graph_db.relationships = {
        "u-anand": "connected",
        "u-nirmal": "pending_outgoing",
        "u-abdul": "connected",
        "u-nilesh": "pending_incoming",
    }
    with patch("hushh_mcp.services.connections_service.get_db", lambda: graph_db):
        out = svc.search_directory(
            "user-a", query="n", page=1, limit=20, rotation_seed="fixed-seed"
        )

    names = [i["displayName"] for i in out["items"]]
    assert set(names[:2]) == {"Nilesh", "Nirmal"}
    assert names[2] == "Abdul Nasser"
    assert out["hasMore"] is False


def test_search_directory_fallback_folds_separators_like_the_sql_path():
    svc = _svc()
    svc._directory_lookup = lambda owner_user_id: [
        {"userId": "u-hyphen", "displayName": "Abdul-Rashid"},
        {"userId": "u-initial", "displayName": "Abdul R."},
        {"userId": "u-spaced", "displayName": "  Rashid Ahmed"},
        {"userId": "u-stranger", "displayName": "Rachel Stranger"},
    ]
    db = _RecordingDB([[], [], []])
    db.relationships = {
        "u-hyphen": "connected",
        "u-initial": "pending_outgoing",
        "u-spaced": "connected",
    }
    with patch("hushh_mcp.services.connections_service.get_db", lambda: db):
        out = svc.search_directory("user-a", query="r", page=1, limit=20)

    # "  Rashid Ahmed" is trimmed into tier 1; hyphen and period fold into tier 2;
    # the unconnected stranger is excluded on a 1-character query.
    found = [i["userId"] for i in out["items"]]
    assert found[0] == "u-spaced"
    assert sorted(found[1:]) == ["u-hyphen", "u-initial"]


@pytest.mark.parametrize(
    "query",
    [
        "ku",
        "kushaltrivedi54",
        "kushaltrivedi54@",
        "TRIVEDI54@GMAIL",
        "gmail.com",
        "kushaltrivedi54@gmail.com",
    ],
)
def test_search_directory_fallback_matches_partial_mail_and_names(query):
    svc = _svc()
    svc._directory_lookup = lambda owner_user_id: [
        {
            "userId": "user-c",
            "displayName": "Kushal",
            "email": "kushaltrivedi54@gmail.com",
            "phoneNumber": "+1 (555) 010-0002",
            "phoneVerified": True,
        },
        {
            "userId": "user-d",
            "displayName": "Another person",
            "email": "other@example.com",
            "phoneNumber": "+1 (555) 010-0002",
            "phoneVerified": False,
        },
    ]
    db = _RecordingDB([[], [], []])
    with patch("hushh_mcp.services.connections_service.get_db", lambda: db):
        out = svc.search_directory("user-a", query=query, page=1, limit=20)

    assert [item["userId"] for item in out["items"]] == ["user-c"]
    assert out["items"][0]["maskedPhone"] == "55******02"
    assert "phoneNumber" not in out["items"][0]
    with patch("hushh_mcp.services.connections_service.get_db", lambda: _RecordingDB([[], [], []])):
        single_letter_stranger = svc.search_directory("user-a", query="k")
        single_digit_stranger = svc.search_directory("user-a", query="5")
        phone = svc.search_directory("user-a", query="+1 555 010 0002")
        prefix = svc.search_directory("user-a", query="kushaltrivedi54@", name_only=True)
        partial_phone = svc.search_directory("user-a", query="555010", typed_search=True)
        mail_only = svc.search_directory(
            "user-a", query="trivedi54", typed_search=True, mail_only=True
        )
        name_in_mail_mode = svc.search_directory("user-a", query="Another", mail_only=True)
        name = svc.search_directory("user-a", query="Kushal")
    assert single_letter_stranger["items"] == []
    assert single_digit_stranger["items"] == []
    assert phone["items"] == []
    assert [item["userId"] for item in name["items"]] == ["user-c"]
    assert prefix["items"] == []
    assert partial_phone["items"] == []
    assert [item["userId"] for item in mail_only["items"]] == ["user-c"]
    assert name_in_mail_mode["items"] == []


def test_search_directory_fallback_pages_the_ranked_list_not_the_raw_one():
    svc = _svc()
    svc._directory_lookup = lambda owner_user_id: [
        {"userId": f"u-{name}", "displayName": name}
        for name in ["Abdul Nilay", "Anand", "Nil", "Chandan", "Nilesh"]
    ]
    db = _RecordingDB([[], [], []])
    with patch("hushh_mcp.services.connections_service.get_db", lambda: db):
        first = svc.search_directory("user-a", query="nil", page=1, limit=2, rotation_seed="seed-1")
        second = svc.search_directory(
            "user-a", query="nil", page=2, limit=2, rotation_seed="seed-1"
        )

    # Exact match ("Nil") outranks prefix ("Nilesh"), which outranks word-prefix ("Abdul Nilay").
    assert [i["displayName"] for i in first["items"]] == ["Nil", "Nilesh"]
    assert first["hasMore"] is True
    assert [i["displayName"] for i in second["items"]] == ["Abdul Nilay"]
    assert second["hasMore"] is False


def test_search_directory_fallback_enforces_suggested_cap_rotation_and_two_char_anti_scraping():
    svc = _svc()
    svc._directory_lookup = lambda owner_user_id: [
        *[
            {"userId": f"stranger-{idx:02d}", "displayName": f"Bobby {idx:02d}"}
            for idx in range(25)
        ],
        {"userId": "exact-bo", "displayName": "Bo"},
        {"userId": "word-bo", "displayName": "Chen Bo"},
        {"userId": "friend-bob", "displayName": "Bob Friend"},
    ]
    db = _RecordingDB([[], [], []])
    db.relationships = {"friend-bob": "pending_outgoing"}
    with patch("hushh_mcp.services.connections_service.get_db", lambda: db):
        suggested_a = svc.search_directory("user-a", query="", page=1, limit=50, rotation_seed="s1")
        suggested_b = svc.search_directory("user-a", query="", page=1, limit=50, rotation_seed="s2")
        past_cap = svc.search_directory("user-a", query="", page=2, limit=20, rotation_seed="s1")
        two_char = svc.search_directory("user-a", query="bo", page=1, limit=50, rotation_seed="s1")
        three_char = svc.search_directory(
            "user-a", query="bobby", page=1, limit=50, rotation_seed="s1"
        )

    assert len(suggested_a["items"]) == 15
    assert suggested_a["hasMore"] is False
    assert suggested_a["items"][0]["userId"] == "friend-bob"
    assert [i["userId"] for i in suggested_a["items"]] != [
        i["userId"] for i in suggested_b["items"]
    ]
    assert past_cap["items"] == [] and past_cap["hasMore"] is False

    two_char_ids = [i["userId"] for i in two_char["items"]]
    assert {"friend-bob", "exact-bo", "word-bo"} <= set(two_char_ids)
    assert len([uid for uid in two_char_ids if uid.startswith("stranger-")]) == 5
    assert two_char["hasMore"] is False

    assert len(three_char["items"]) == 20
    assert three_char["hasMore"] is False


def test_search_directory_name_only_excludes_contact_matches_before_pagination():
    svc = _svc()
    svc._directory_lookup = lambda owner: [
        {"userId": "contact", "displayName": "Aaron Peer", "email": "priya@example.test"},
        {"userId": "name", "displayName": "Priya Nair"},
    ]
    with patch("hushh_mcp.services.connections_service.get_db", lambda: _RecordingDB([])):
        result = svc.search_directory("owner", query="priya", name_only=True, limit=1)
    assert [item["userId"] for item in result["items"]] == ["name"]
    assert result["hasMore"] is False


def test_request_by_name_asks_the_directory_for_that_name_not_the_first_page():
    """A name past the first 50 people must resolve; two matches must not."""
    asked: list[dict[str, object]] = []

    def directory_search(owner_user_id: str, **options: object) -> dict[str, object]:
        asked.append(options)
        people = {
            "zed": [{"userId": "user-z", "displayName": "Zed Zimmer"}],
            "sam": [
                {"userId": "user-s1", "displayName": "Sam One"},
                {"userId": "user-s2", "displayName": "Sam Two"},
            ],
        }
        return {"items": people.get(str(options["query"]), []), "page": 1, "hasMore": False}

    svc = ConnectionsService(directory_search=directory_search)
    db = _RecordingDB([[], [], []])
    with patch("hushh_mcp.services.connections_service.get_db", lambda: db):
        assert svc._resolve_query("user-a", "Zed") == "user-z"
        with pytest.raises(ConnectionsError) as ambiguous:
            svc._resolve_query("user-a", "Sam")
    assert [call["query"] for call in asked] == ["zed", "sam"]
    assert ambiguous.value.code == "CONNECTION_IDENTITY_UNRESOLVED"
    assert len(ambiguous.value.candidates) == 2


def test_search_directory_delegates_pagination_to_eligible_directory_query():
    calls: list[tuple[str, dict[str, object]]] = []

    def directory_search(owner_user_id: str, **options: object) -> dict[str, object]:
        calls.append((owner_user_id, options))
        return {
            "items": [
                {
                    "userId": "user-c",
                    "displayName": "Cara",
                    "maskedPhone": "55******55",
                    "phoneVerified": True,
                    "maskedEmail": "c***a@example.com",
                }
            ],
            "page": 2,
            "hasMore": True,
        }

    svc = ConnectionsService(directory_search=directory_search)
    db = _RecordingDB([[], [], []])  # no pending / connections
    with patch("hushh_mcp.services.connections_service.get_db", lambda: db):
        out = svc.search_directory("user-a", query="cara", page=2, limit=20)

    assert calls == [("user-a", {"query": "cara", "page": 2, "limit": 20})]
    assert out == {
        "items": [
            {
                "userId": "user-c",
                "publicPersonRef": None,
                "displayName": "Cara",
                "photoUrl": None,
                "email": None,
                "maskedPhone": "55******55",
                "maskedEmail": "c***a@example.com",
                "relationship": "none",
                "mutualConnectionCount": 0,
                "mutualConnectionPreview": None,
                "mutualConnectionPreviews": [],
                "isRia": False,
            }
        ],
        "page": 2,
        "hasMore": True,
        "audience": "all",
    }


class _RiaAwareDB:
    """Answers by what the statement asks, not by call order.

    The directory read now issues an RIA lookup as well as the three
    connection-graph reads, and their order is an implementation detail; a
    queue-based double would make these tests fail whenever that order moved.
    """

    def __init__(self, ria_user_ids: set[str]):
        self._ria_user_ids = set(ria_user_ids)
        self.calls: list[tuple[str, dict]] = []

    def execute_raw(self, sql, params=None):
        self.calls.append((sql, params or {}))
        if "AS previews_valid" in sql:
            return SimpleNamespace(data=_row_metadata(params))
        if "ria_profiles" in sql:
            requested = set((params or {}).get("user_ids") or [])
            return SimpleNamespace(
                data=[{"user_id": uid} for uid in sorted(self._ria_user_ids & requested)]
            )
        return SimpleNamespace(data=[])


def test_search_directory_passes_audience_to_a_directory_that_understands_it():
    """The advisor split belongs in the query, not in a filter over the page.

    A filter applied after LIMIT can only subtract from a page that was already
    chosen wrongly: "advisors, page 2" would be page 2 of everyone with the
    non-advisors removed -- pages of uneven size, and every advisor past the
    first page unreachable.
    """
    calls: list[dict[str, object]] = []

    def directory_search(
        owner_user_id: str,
        *,
        query: str,
        page: int,
        limit: int,
        audience: str = "all",
    ) -> dict[str, object]:
        calls.append({"query": query, "page": page, "limit": limit, "audience": audience})
        return {"items": [], "page": page, "hasMore": False}

    svc = ConnectionsService(directory_search=directory_search)
    db = _RecordingDB([[], [], []])
    with patch("hushh_mcp.services.connections_service.get_db", lambda: db):
        out = svc.search_directory("user-a", query="", page=1, limit=8, audience="ria")

    assert calls == [{"query": "", "page": 1, "limit": 8, "audience": "ria"}]
    assert out["audience"] == "ria"


def test_search_directory_still_splits_when_the_directory_predates_audience():
    """A directory double that never declared `audience` must not silently
    return everyone to the advisor tab."""
    people = [
        {"userId": "u-ria", "displayName": "Ada Advisor"},
        {"userId": "u-person", "displayName": "Ben Person"},
    ]

    def legacy_directory_search(
        owner_user_id: str, *, query: str, page: int, limit: int
    ) -> dict[str, object]:
        return {"items": people, "page": page, "hasMore": False}

    svc = ConnectionsService(directory_search=legacy_directory_search)
    db = _RiaAwareDB({"u-ria"})
    with patch("hushh_mcp.services.connections_service.get_db", lambda: db):
        out = svc.search_directory("user-a", page=1, limit=8, audience="ria")

    assert [i["userId"] for i in out["items"]] == ["u-ria"]
    assert out["items"][0]["isRia"] is True


def test_search_directory_audiences_partition_the_directory():
    """Everyone lands in exactly one tab, so separating advisors never makes a
    person unreachable."""
    people = [
        {"userId": "u-ria", "displayName": "Ada Advisor"},
        {"userId": "u-person", "displayName": "Ben Person"},
    ]

    def legacy_directory_search(
        owner_user_id: str, *, query: str, page: int, limit: int
    ) -> dict[str, object]:
        return {"items": people, "page": page, "hasMore": False}

    svc = ConnectionsService(directory_search=legacy_directory_search)
    db = _RiaAwareDB({"u-ria"})
    with patch("hushh_mcp.services.connections_service.get_db", lambda: db):
        out = svc.search_directory("user-a", page=1, limit=8, audience="people")

    assert [i["userId"] for i in out["items"]] == ["u-person"]
    assert out["items"][0]["isRia"] is False


def test_search_directory_unknown_audience_widens_instead_of_hiding_people():
    """A typo in a caller must not silently empty the directory."""

    def legacy_directory_search(
        owner_user_id: str, *, query: str, page: int, limit: int
    ) -> dict[str, object]:
        return {
            "items": [{"userId": "u-person", "displayName": "Ben Person"}],
            "page": page,
            "hasMore": False,
        }

    svc = ConnectionsService(directory_search=legacy_directory_search)
    db = _RecordingDB([[], [], []])
    with patch("hushh_mcp.services.connections_service.get_db", lambda: db):
        out = svc.search_directory("user-a", page=1, limit=8, audience="advisors")

    assert out["audience"] == "all"
    assert [i["userId"] for i in out["items"]] == ["u-person"]


def test_directory_audience_gate_matches_the_capability_gate():
    """The advisor tab and the capability catalog must agree on who is an RIA.

    If the tab used a looser rule, it would list people whose only possible
    outcome is an empty capability sheet -- an advisor directory whose rows
    cannot advise.
    """
    from hushh_mcp.services.connections_service import _RIA_VERIFIED_STATUS_SQL
    from hushh_mcp.services.ria_iam_service import RIAIAMService

    for status in RIAIAMService._RIA_VERIFIED_STATUSES:
        assert f"'{status}'" in _RIA_VERIFIED_STATUS_SQL, f"audience gate omits '{status}'"

    svc = _svc()
    captured: dict[str, str] = {}

    def fake_execute_many(sql, params=None):
        captured["sql"] = sql
        return []

    svc._execute_many = fake_execute_many
    svc._verified_ria_user_ids(["u-1"])

    for status in RIAIAMService._RIA_VERIFIED_STATUSES:
        assert f"'{status}'" in captured["sql"], f"annotation gate omits '{status}'"


def test_list_connections_maps_rows():
    svc = _svc()
    rows = [
        {
            "connection_id": "conn-1",
            "user_id": "user-b",
            "display_name": "Bob",
            "photo_url": None,
            "created_at": "2026-07-09T00:00:00Z",
        }
    ]
    with patch("hushh_mcp.services.connections_service.get_db", _db_returning(rows)):
        out = svc.list_connections("user-a")
    assert out[0]["userId"] == "user-b"
    assert out[0]["connectionId"] == "conn-1"


def test_list_connections_annotates_ria_status_per_row():
    """The RIAs tab lists your connections above its search results.

    Without a per-row flag it had nothing to filter them by, so it listed every
    connection you have -- and someone who never finished RIA onboarding was
    shown under "RIAs", which is the one claim that tab makes.
    """
    svc = _svc()
    connection_rows = [
        {
            "connection_id": "conn-1",
            "user_id": "user-advisor",
            "display_name": "Ada",
            "photo_url": None,
            "created_at": "2026-07-09T00:00:00Z",
        },
        {
            "connection_id": "conn-2",
            "user_id": "user-plain",
            "display_name": "Bob",
            "photo_url": None,
            "created_at": "2026-07-08T00:00:00Z",
        },
    ]
    # After account admission and the row read, only the advisor is annotated.
    db = _RecordingDB([connection_rows, connection_rows, [{"user_id": "user-advisor"}]])
    with patch("hushh_mcp.services.connections_service.get_db", lambda: db):
        out = svc.list_connections("user-a")

    by_id = {row["userId"]: row for row in out}
    assert by_id["user-advisor"]["isRia"] is True
    assert by_id["user-plain"]["isRia"] is False


def test_list_connections_uses_the_same_verified_gate_as_the_directory():
    """One definition of "verified", or the two lists on the RIAs tab disagree.

    The directory half already gates on `_RIA_VERIFIED_STATUS_SQL`; the
    connections half must resolve through the same helper rather than growing a
    second status list that can drift.
    """
    svc = _svc()
    connection_rows = [
        {
            "connection_id": "conn-1",
            "user_id": "user-advisor",
            "display_name": "Ada",
            "photo_url": None,
            "created_at": "2026-07-09T00:00:00Z",
        }
    ]
    db = _RecordingDB([connection_rows, connection_rows, []])
    with patch("hushh_mcp.services.connections_service.get_db", lambda: db):
        svc.list_connections("user-a")

    from hushh_mcp.services.ria_iam_service import RIAIAMService

    annotation_sql = db.calls[2][0]
    assert "ria_profiles" in annotation_sql
    for status in RIAIAMService._RIA_VERIFIED_STATUSES:
        assert f"'{status}'" in annotation_sql, f"annotation gate omits '{status}'"


def test_list_connections_makes_no_ria_query_when_you_have_none():
    """No connections means no ids to annotate, so no second round trip."""
    svc = _svc()
    db = _RecordingDB([[]])
    with patch("hushh_mcp.services.connections_service.get_db", lambda: db):
        out = svc.list_connections("user-a")

    assert out == []
    assert len(db.calls) == 1


def test_list_connections_stringifies_a_real_driver_datetime():
    """The DB driver hands back a real datetime, not the string these fixtures
    use elsewhere. The voice read tool serializes this dict with plain
    json.dumps (no FastAPI encoder to save it) -- a raw datetime here crashes
    the whole live session with no result ever reaching the user, which is
    exactly what happened when asking to check a connection by voice."""
    svc = _svc()
    rows = [
        {
            "connection_id": "conn-1",
            "user_id": "user-b",
            "display_name": "Bob",
            "photo_url": None,
            "created_at": datetime(2026, 7, 9, 0, 0, 0, tzinfo=timezone.utc),
        }
    ]
    db = _RecordingDB([rows, rows, []])
    with patch("hushh_mcp.services.connections_service.get_db", lambda: db):
        out = svc.list_connections("user-a")
    assert out[0]["createdAt"] == "2026-07-09T00:00:00+00:00"
    json.dumps(out)


def test_list_requests_stringifies_a_real_driver_datetime():
    """Same crash, the other read tool: list_pending_connection_requests hands
    this dict to the same plain json.dumps path, including the nested
    proposal 'scopes' rows, which carry three datetime columns of their own."""
    svc = _svc()
    now = datetime(2026, 7, 9, 0, 0, 0, tzinfo=timezone.utc)
    request_rows = [
        {
            "id": "req-1",
            "requester_user_id": "user-a",
            "addressee_user_id": "user-b",
            "status": "pending",
            "message": None,
            "created_at": now,
            "metadata": None,
            "counterpart_user_id": "user-b",
            "counterpart_display_name": "Bob",
            "counterpart_photo_url": "https://example.test/bob.png",
        }
    ]
    proposal_rows = [
        {
            "connection_request_id": "req-1",
            "id": "prop-1",
            "scope_handle": "handle-1",
            "capability_key": "cap.demo",
            "direction": "requester_to_addressee",
            "status": "pending",
            "created_at": now,
            "expires_at": now,
            "resolved_at": None,
        }
    ]
    db = _RecordingDB([request_rows, proposal_rows])
    with patch("hushh_mcp.services.connections_service.get_db", lambda: db):
        out = svc.list_requests("user-a", direction="outgoing")
    assert out[0]["createdAt"] == "2026-07-09T00:00:00+00:00"
    assert out[0]["counterpartPhotoUrl"] == "https://example.test/bob.png"
    assert out[0]["scopes"][0]["createdAt"] == "2026-07-09T00:00:00+00:00"
    assert out[0]["scopes"][0]["expiresAt"] == "2026-07-09T00:00:00+00:00"
    assert out[0]["scopes"][0]["resolvedAt"] is None
    json.dumps(out)


def test_remove_connection_revokes_connection_and_trusted_edges():
    svc = _svc()
    # Call sequence: SELECT, revoke proposals/grants, demote stale RIA relation,
    # trusted edges, provenance origins, connection.
    db = _RecordingDB(
        [
            [
                {
                    "id": "conn-1",
                    "user_a_id": "user-a",
                    "user_b_id": "user-b",
                    "status": "active",
                }
            ],  # SELECT
            [],  # explicit scope proposals -> none
            [],  # explicit share grants -> none
            [],  # RIA relation projection -> none
            [{"id": "tc-1"}],  # UPDATE trusted_connections
            [],  # UPDATE connection_origins
            [{"id": "conn-1", "revoked_at": "2026-08-26T12:00:00+00:00"}],  # UPDATE connections
        ]
    )
    with patch("hushh_mcp.services.connections_service.get_db", lambda: db):
        out = svc.remove_connection("user-a", "conn-1")
    assert out == {"removed": 1}
    trusted_update_indices = [
        i for i, (sql, _) in enumerate(db.calls) if "UPDATE trusted_connections" in sql
    ]
    conn_update_indices = [i for i, (sql, _) in enumerate(db.calls) if "UPDATE connections" in sql]
    assert len(trusted_update_indices) >= 1, "UPDATE trusted_connections was not called"
    assert len(conn_update_indices) >= 1, "UPDATE connections was not called"
    # Trusted-edge revoke must happen BEFORE the connection revoke.
    assert trusted_update_indices[0] < conn_update_indices[0], (
        "UPDATE trusted_connections must precede UPDATE connections"
    )


def test_disconnect_cancels_and_audits_pending_pair_scope_reviews():
    svc = _svc()
    captured: dict[str, object] = {}

    def execute_many(sql, params=None):
        captured["sql"] = sql
        captured["params"] = params
        return [{"id": "req-1"}]

    svc._execute_many = execute_many

    assert (
        svc._cancel_pending_pair_requests(
            user_a_id="user-a",
            user_b_id="user-b",
            actor_user_id="user-a",
        )
        == 1
    )
    sql = str(captured["sql"])
    assert "FOR UPDATE" in sql
    assert "expired_proposals AS" in sql
    assert "declined_proposals AS" in sql
    assert "'EXPIRED'" in sql
    assert "'DECLINED'" in sql
    assert "'connection_disconnected'" in sql
    assert "UPDATE connection_requests" in sql
    assert captured["params"] == {
        "user_a": "user-a",
        "user_b": "user-b",
        "actor_user_id": "user-a",
    }


def test_disconnecting_ends_the_pairs_one_location_circle_memberships():
    """Revoking the connection is not enough to stop the location.

    One Location permits a delivery when there is an active non-Circle
    connection origin OR the two share an active Circle. Leaving the
    memberships behind keeps the second arm of that OR true, so the person who
    disconnected keeps receiving live location -- and, because SOS reads the
    system Circle's roster, an address in an emergency SMS.
    """
    svc = _svc()
    db = _RecordingDB(
        [
            [
                {
                    "id": "conn-1",
                    "user_a_id": "user-a",
                    "user_b_id": "user-b",
                    "status": "active",
                }
            ],  # SELECT
            [],  # explicit scope proposals -> none
            [],  # explicit share grants -> none
            [],  # RIA relation projection -> none
            [{"id": "tc-1"}],  # UPDATE trusted_connections
            [],  # UPDATE connection_origins
            [{"id": "conn-1", "revoked_at": "2026-08-26T12:00:00+00:00"}],  # UPDATE connections
        ]
    )
    calls: list[dict] = []
    with (
        patch("hushh_mcp.services.connections_service.get_db", lambda: db),
        patch.object(
            svc,
            "_end_one_location_circle_memberships",
            lambda **kwargs: calls.append(kwargs),
        ),
    ):
        out = svc.remove_connection("user-a", "conn-1")

    assert out == {"removed": 1}
    assert calls == [{"user_a_id": "user-a", "user_b_id": "user-b"}]


def test_disconnecting_ends_the_pairs_document_request_allows():
    """An owner's Allow on a document request never outlives the connection.

    Allow lets a request from outside the owner's Trusted circle run automatic
    Drive search and sharing while the two stay connected. Reconnecting must
    not quietly bring it back, as it never brings back revoked scope grants or
    named Circles, so the disconnect transaction ends it.
    """
    svc = _svc()
    db = _RecordingDB(
        [
            [
                {
                    "id": "conn-1",
                    "user_a_id": "user-a",
                    "user_b_id": "user-b",
                    "status": "active",
                }
            ],  # SELECT
            [],  # explicit scope proposals -> none
            [],  # explicit share grants -> none
            [],  # RIA relation projection -> none
            [{"id": "tc-1"}],  # UPDATE trusted_connections
            [],  # UPDATE connection_origins
            [{"id": "conn-1", "revoked_at": "2026-08-26T12:00:00+00:00"}],  # UPDATE connections
        ]
    )
    calls: list[dict] = []
    with (
        patch("hushh_mcp.services.connections_service.get_db", lambda: db),
        patch.object(svc, "_end_one_location_circle_memberships", lambda **_kwargs: None),
        patch.object(svc, "_end_drive_owner_allows", lambda **kwargs: calls.append(kwargs)),
    ):
        out = svc.remove_connection("user-a", "conn-1")

    assert out == {"removed": 1}
    assert calls == [{"user_a_id": "user-a", "user_b_id": "user-b"}]

    # The cleanup runs on the disconnect's own transaction connection.
    transaction_connection = object()
    svc._transaction_connection = transaction_connection
    ended: list[tuple[object, dict]] = []
    with patch(
        "hushh_mcp.services.drive_owner_allowed.end_owner_allows_for_disconnected_pair",
        lambda connection, **kwargs: ended.append((connection, kwargs)),
    ):
        svc._end_drive_owner_allows(user_a_id="user-a", user_b_id="user-b")
    assert ended == [(transaction_connection, {"user_a_id": "user-a", "user_b_id": "user-b"})]


def test_a_disconnect_that_changed_nothing_evicts_nobody():
    """An already-revoked connection is not a fresh disconnect.

    remove_connection is idempotent -- a second call finds the row already
    revoked and reports removed: 0. Treating that as a disconnect would evict
    people from Circles on a no-op retry.
    """
    svc = _svc()
    db = _RecordingDB(
        [
            [
                {
                    "id": "conn-1",
                    "user_a_id": "user-a",
                    "user_b_id": "user-b",
                    "status": "active",
                }
            ],  # SELECT
            [],
            [],
            [],
            [],  # trusted edges already revoked
            [],  # provenance origins already revoked
            [],  # UPDATE connections matched nothing
        ]
    )
    calls: list[dict] = []
    with (
        patch("hushh_mcp.services.connections_service.get_db", lambda: db),
        patch.object(
            svc,
            "_end_one_location_circle_memberships",
            lambda **kwargs: calls.append(kwargs),
        ),
        # Nor does a no-op retry end anyone's document request Allow.
        patch.object(svc, "_end_drive_owner_allows", lambda **kwargs: calls.append(kwargs)),
    ):
        out = svc.remove_connection("user-a", "conn-1")

    assert out == {"removed": 0}
    assert calls == []


def test_circle_cleanup_runs_after_the_connection_is_revoked():
    """Order is load-bearing, not stylistic.

    The cleanup reconciles grants the Circle authorized, and that
    reconciliation asks whether an INDEPENDENT relationship still supports each
    share. Run before the connection row is revoked, it would find the
    connection this very statement is in the middle of ending and answer yes --
    preserving a share as a connection-scoped one, moments before that
    connection stops existing.
    """
    import inspect

    from hushh_mcp.services.connections_service import ConnectionsService

    source = inspect.getsource(ConnectionsService.remove_connection)
    revoke_index = source.index("UPDATE connections")
    cleanup_index = source.index("_end_one_location_circle_memberships")
    assert revoke_index < cleanup_index


def test_disconnect_takes_graph_gate_before_locking_the_connection_row():
    """Disconnect and contact sync must use one lock order.

    Contact sync takes the per-user advisory gate before locking canonical
    connection rows. Disconnect must do the same or the two transactions can
    cross: contact sync waits on the row while disconnect waits on the gate,
    leaving either a deadlock retry or a stale connection row.
    """
    import inspect

    from hushh_mcp.services.connections_service import ConnectionsService

    source = inspect.getsource(ConnectionsService.remove_connection)
    gate_index = source.index("lock_connection_graph_users(")
    row_lock_index = source.index("\n                    FOR UPDATE")
    assert gate_index < row_lock_index


def test_remove_connection_returns_zero_when_not_member_or_missing():
    svc = _svc()
    # SELECT returns no row — caller is not a member or id is unknown.
    db = _RecordingDB(
        [
            [],  # SELECT -> no row
        ]
    )
    with patch("hushh_mcp.services.connections_service.get_db", lambda: db):
        out = svc.remove_connection("user-x", "conn-999")
    assert out == {"removed": 0}
    trusted_updates = [sql for sql, _ in db.calls if "UPDATE trusted_connections" in sql]
    assert len(trusted_updates) == 0, (
        "No trusted_connections UPDATE should occur when member check fails"
    )


def test_link_circle_invite_creates_connection_with_claim_proof():
    svc = _svc()
    responses = iter(
        [
            SimpleNamespace(data=[{"exists": 1}]),  # SELECT trusted edge (claim proof) -> found
            SimpleNamespace(data=[{"id": "conn-7"}]),  # INSERT connections RETURNING id
            SimpleNamespace(data=[{"id": "te-1"}]),  # _mirror_trusted_edge (caller -> peer)
            SimpleNamespace(data=[{"id": "te-2"}]),  # _mirror_trusted_edge (peer -> caller)
        ]
    )
    db = SimpleNamespace(execute_raw=lambda sql, params=None: next(responses))
    with patch("hushh_mcp.services.connections_service.get_db", lambda: db):
        out = svc.link_circle_invite("claimant", peer_user_id="inviter")
    assert out["status"] == "connected"
    assert out["connectionId"] == "conn-7"


def test_link_circle_invite_requires_claim_proof():
    svc = _svc()
    # No claim-sourced trusted edge exists -> reject.
    with patch(
        "hushh_mcp.services.connections_service.get_db",
        _db_returning([]),
    ):
        with pytest.raises(ConnectionsError) as err:
            svc.link_circle_invite("claimant", peer_user_id="stranger")
    assert err.value.code == "CONNECTION_CIRCLE_INVITE_REQUIRED"
    assert err.value.status_code == 403


def test_link_circle_invite_rejects_self_peer():
    svc = _svc()
    with pytest.raises(ConnectionsError) as err:
        svc.link_circle_invite("me", peer_user_id="me")
    assert err.value.code == "CONNECTION_INVALID_PEER"
    assert err.value.status_code == 422


def test_remove_connection_self_heals_when_already_revoked():
    svc = _svc()
    # SELECT returns the row with status='revoked' (partial-failure state).
    # The trusted-edge UPDATE should still run (self-healing), but the
    # connection UPDATE finds status != 'active' and returns no row.
    db = _RecordingDB(
        [
            [
                {
                    "id": "conn-1",
                    "user_a_id": "user-a",
                    "user_b_id": "user-b",
                    "status": "revoked",
                }
            ],  # SELECT
            [],  # explicit scope proposals -> none
            [],  # explicit share grants -> none
            [],  # RIA relation projection -> none
            [],  # UPDATE trusted_connections -> already clean, 0 rows (no-op)
            [],  # UPDATE connection_origins -> already clean, 0 rows (no-op)
            [],  # UPDATE connections -> status != 'active', no row returned
        ]
    )
    with patch("hushh_mcp.services.connections_service.get_db", lambda: db):
        out = svc.remove_connection("user-a", "conn-1")
    # Connection was already revoked, so removed=0.
    assert out == {"removed": 0}
    # The trusted-edge cleanup must still have been attempted (self-healing).
    trusted_updates = [sql for sql, _ in db.calls if "UPDATE trusted_connections" in sql]
    assert len(trusted_updates) >= 1, (
        "Trusted-edge revoke must run even when connection is already revoked"
    )


def test_create_request_notifies_addressee_on_new_insert():
    """A brand-new pending request nudges the addressee's client (best-effort)."""
    svc = _svc()
    calls = []
    svc._notifier = lambda **kw: calls.append(kw)
    responses = iter(
        [
            SimpleNamespace(data=[]),  # idempotency SELECT -> none
            SimpleNamespace(data=[{"id": "req-1"}]),  # INSERT ... RETURNING id
        ]
    )
    db = SimpleNamespace(execute_raw=lambda sql, params=None: next(responses))
    with patch("hushh_mcp.services.connections_service.get_db", lambda: db):
        svc.create_request("user-a", addressee_user_id="user-b")
    # The new row's id rides along so the push can deep-link to the review sheet
    # instead of the Connections list (issue #5422).
    assert calls == [
        {
            "addressee_user_id": "user-b",
            "requester_user_id": "user-a",
            "connection_request_id": "req-1",
        }
    ]


def test_create_request_does_not_notify_on_idempotent_existing():
    """Re-sending an already-pending request must NOT fire a duplicate nudge."""
    svc = _svc()
    calls = []
    svc._notifier = lambda **kw: calls.append(kw)
    existing = {
        "id": "req-9",
        "requester_user_id": "user-b",
        "addressee_user_id": "user-a",
        "status": "pending",
        "message": None,
    }
    db = SimpleNamespace(execute_raw=lambda sql, params=None: SimpleNamespace(data=[existing]))
    with patch("hushh_mcp.services.connections_service.get_db", lambda: db):
        svc.create_request("user-a", addressee_user_id="user-b")
    assert calls == []


def test_create_request_notify_failure_does_not_break_write():
    """A failing notifier is swallowed; the request is still created."""
    svc = _svc()

    def _boom(**_kw):
        raise RuntimeError("fcm down")

    svc._notifier = _boom
    responses = iter([SimpleNamespace(data=[]), SimpleNamespace(data=[{"id": "req-2"}])])
    db = SimpleNamespace(execute_raw=lambda sql, params=None: next(responses))
    with patch("hushh_mcp.services.connections_service.get_db", lambda: db):
        out = svc.create_request("user-a", addressee_user_id="user-b")
    assert out["id"] == "req-2"
    assert out["status"] == "pending"


def test_nearby_alias_request_atomically_revalidates_versions_and_inserts():
    svc = _svc()
    events = []
    notifications = []

    def _record_notification(**kwargs):
        events.append(("notify", None))
        notifications.append(kwargs)

    svc._notifier = _record_notification
    db = _TransactionalDB(
        [
            [
                {"owner_user_id": "user-a"},
                {"owner_user_id": "user-b"},
            ],
            [],  # shared graph advisory gate
            [
                {
                    "target_user_id": "user-b",
                    "relationship": "pending_outgoing",
                    "created": True,
                    "created_request_id": "req-nearby-1",
                }
            ],
        ],
        events,
    )

    with patch("hushh_mcp.services.connections_service.get_db", lambda: db):
        result = svc.create_request_from_nearby_alias(
            "user-a",
            participant_alias="6f80b5ee-85b8-4678-a663-9f84ae985ed5",
            requester_presence_version=4,
            target_presence_version=7,
        )

    assert result == {"relationship": "pending_outgoing"}
    assert len(db.connection.calls) == 3
    candidate_sql, candidate_params = db.connection.calls[0]
    gate_sql, gate_params = db.connection.calls[1]
    mutation_sql, mutation_params = db.connection.calls[2]
    normalized_candidate_sql = " ".join(candidate_sql.split()).lower()
    normalized_mutation_sql = " ".join(mutation_sql.split()).lower()
    assert "order by p.owner_user_id" in normalized_candidate_sql
    assert "for update" not in normalized_candidate_sql
    assert "pg_advisory_xact_lock" in gate_sql
    assert "order by p.owner_user_id for update of p" in normalized_mutation_sql
    assert "viewer.version = :requester_presence_version" in normalized_mutation_sql
    assert "target.version = :target_presence_version" in normalized_mutation_sql
    assert "target.owner_user_id = :target_user_id" in normalized_mutation_sql
    assert "viewer_identity.user_id = :requester_user_id" in normalized_mutation_sql
    assert "viewer_identity.email_verified = true" in normalized_mutation_sql
    assert "viewer_identity.phone_verified = true" in normalized_mutation_sql
    assert "insert into connection_requests" in normalized_mutation_sql
    assert "target.allow_connection_requests" in normalized_mutation_sql
    assert "'pending', null" in normalized_mutation_sql
    # The CTE must surface the inserted id, otherwise this path can only ever
    # send the unscoped Connections-list link (issue #5422).
    assert "returning id, requester_user_id, addressee_user_id" in normalized_mutation_sql
    assert "as created_request_id" in normalized_mutation_sql
    expected_params = {
        "requester_user_id": "user-a",
        "participant_alias": "6f80b5ee-85b8-4678-a663-9f84ae985ed5",
        "requester_presence_version": 4,
        "target_presence_version": 7,
    }
    assert candidate_params == expected_params
    assert gate_params["user_ids"] == ["user-a", "user-b"]
    assert mutation_params == {**expected_params, "target_user_id": "user-b"}
    assert [event[0] for event in events] == [
        "begin",
        "execute",
        "execute",
        "execute",
        "commit",
        "notify",
    ]
    assert notifications == [
        {
            "addressee_user_id": "user-b",
            "requester_user_id": "user-a",
            "connection_request_id": "req-nearby-1",
        }
    ]


def test_nearby_alias_request_returns_reverse_pending_without_notification():
    svc = _svc()
    svc._notifier = lambda **_kwargs: pytest.fail("must not notify")
    events = []
    db = _TransactionalDB(
        [
            [
                {"owner_user_id": "user-a"},
                {"owner_user_id": "user-b"},
            ],
            [],  # shared graph advisory gate
            [
                {
                    "target_user_id": "user-b",
                    "relationship": "pending_incoming",
                    "created": False,
                }
            ],
        ],
        events,
    )

    with patch("hushh_mcp.services.connections_service.get_db", lambda: db):
        result = svc.create_request_from_nearby_alias(
            "user-a",
            participant_alias="6f80b5ee-85b8-4678-a663-9f84ae985ed5",
            requester_presence_version=4,
            target_presence_version=7,
        )

    assert result == {"relationship": "pending_incoming"}
    assert [event[0] for event in events] == [
        "begin",
        "execute",
        "execute",
        "execute",
        "commit",
    ]


def test_nearby_alias_request_fails_closed_without_current_eligibility():
    svc = _svc()
    svc._notifier = lambda **_kwargs: pytest.fail("must not notify")
    events = []
    db = _TransactionalDB(
        [
            [{"owner_user_id": "user-a"}],
        ],
        events,
    )

    with patch("hushh_mcp.services.connections_service.get_db", lambda: db):
        result = svc.create_request_from_nearby_alias(
            "user-a",
            participant_alias="6f80b5ee-85b8-4678-a663-9f84ae985ed5",
            requester_presence_version=4,
            target_presence_version=7,
        )

    assert result is None
    assert [event[0] for event in events] == [
        "begin",
        "execute",
        "commit",
    ]


# --- Receiver scope modification: intersection enforcement (accept path) -----
#
# The accept transaction defers all scope authority to _resolve_scope_proposals.
# These exercise that resolver directly so the security-critical intersection
# (requested x receiver-approved) and its fail-closed edges are pinned down
# without coupling to the full transaction's SQL ordering.


def _pending_proposal(scope_handle, capability_key, direction="requested"):
    return {
        "id": scope_handle,
        "scope_handle": scope_handle,
        "capability_key": capability_key,
        "direction": direction,
        "owner_user_id": "ria-user",
        "receiver_user_id": "investor-user",
        "status": "pending",
    }


def _wire_resolver(svc, pending_rows):
    """Record proposal UPDATEs and audit events emitted by the resolver."""
    updates: list[dict[str, object]] = []
    events: list[dict[str, object]] = []
    svc._execute_many = lambda _sql, _params=None: pending_rows

    def fake_execute_one(_sql, params=None):
        updates.append(dict(params or {}))
        return {"id": (params or {}).get("proposal_id")}

    def fake_record_event(proposal_id, *, event_type, actor_user_id, reason=None):
        events.append({"proposal_id": proposal_id, "event_type": event_type, "reason": reason})

    svc._execute_one = fake_execute_one
    svc._record_scope_event = fake_record_event
    return updates, events


def test_resolve_scope_proposals_activates_only_receiver_selected_subset():
    """Receiver approves a subset: only selected scopes activate; every
    deselected scope is declined. Effective access is the intersection of the
    requested scopes and the receiver-approved scopes."""
    svc = _svc()
    pending = [
        _pending_proposal("scp-alpha", "alpha_feed_v1"),
        _pending_proposal("scp-beta", "beta_feed_v1"),
    ]
    updates, events = _wire_resolver(svc, pending)

    results = svc._resolve_scope_proposals(
        request_id="req-1",
        actor_user_id="investor-user",
        selected_requested_scope_handles=["scp-alpha"],
        selected_offered_scope_handles=[],
    )

    by_handle = {r["scopeHandle"]: r for r in results}
    assert by_handle["scp-alpha"]["status"] == "active"
    assert by_handle["scp-beta"]["status"] == "declined"
    # Each pending proposal resolved exactly once, to the expected status.
    assert {u["proposal_id"]: u["status"] for u in updates} == {
        "scp-alpha": "active",
        "scp-beta": "declined",
    }
    # Audit trail names the deselected scope as declined, not silently dropped.
    assert {e["proposal_id"]: e["event_type"] for e in events} == {
        "scp-alpha": "ACTIVATED",
        "scp-beta": "DECLINED",
    }


def test_resolve_scope_proposals_rejects_scope_not_in_request():
    """A selected handle that was never part of the pending request is refused
    with 409 before any proposal is mutated: the requester cannot receive a
    scope they never asked for, and the receiver cannot invent one."""
    svc = _svc()
    updates, events = _wire_resolver(svc, [_pending_proposal("scp-alpha", "alpha_feed_v1")])

    with pytest.raises(ConnectionsError) as exc:
        svc._resolve_scope_proposals(
            request_id="req-1",
            actor_user_id="investor-user",
            selected_requested_scope_handles=["scp-alpha", "scp-forged"],
            selected_offered_scope_handles=[],
        )

    assert exc.value.code == "CONNECTION_SCOPE_SELECTION_INVALID"
    assert exc.value.status_code == 409
    # Fail closed: nothing was resolved or audited.
    assert updates == []
    assert events == []


def test_resolve_scope_proposals_rolls_back_when_review_transition_is_stale():
    svc = _svc()
    proposal = _pending_proposal("scp-alpha", "alpha_feed_v1")
    events: list[dict[str, object]] = []
    svc._execute_one = lambda _sql, _params=None: None
    svc._record_scope_event = lambda proposal_id, **kwargs: events.append(
        {"proposal_id": proposal_id, **kwargs}
    )

    with pytest.raises(ConnectionsError) as exc:
        svc._resolve_scope_proposals(
            request_id="req-1",
            actor_user_id="investor-user",
            selected_requested_scope_handles=["scp-alpha"],
            selected_offered_scope_handles=[],
            proposals=[proposal],
        )

    assert exc.value.code == "CONNECTION_SCOPE_REVIEW_STALE"
    assert exc.value.status_code == 409
    assert events == []


def test_resolve_scope_proposals_declines_reserved_scope_when_activation_fails():
    """A selected RIA-reserved capability that cannot be materialized fails
    closed: the scope is declined, never granted. Authorization is not bypassed
    just because a downstream capability step failed."""
    svc = _svc()
    updates, events = _wire_resolver(
        svc, [_pending_proposal("scp-ria", _RIA_ACTIVE_PICKS_CAPABILITY)]
    )
    svc._activate_ria_picks_scope = lambda _proposal, _request_id: False

    results = svc._resolve_scope_proposals(
        request_id="req-1",
        actor_user_id="investor-user",
        selected_requested_scope_handles=["scp-ria"],
        selected_offered_scope_handles=[],
    )

    assert results[0]["status"] == "declined"
    assert results[0]["activated"] is False
    assert updates[0]["status"] == "declined"
    assert events[0]["event_type"] == "DECLINED"
    assert events[0]["reason"] == "capability_activation_failed"


def test_resolve_pending_scope_proposals_declines_all_and_audits():
    """Full rejection: every still-pending proposal is marked declined and an
    audit event is written for each, so no proposal is left dangling."""
    svc = _svc()
    svc._execute_many = lambda _sql, _params=None: [{"id": "p1"}, {"id": "p2"}]
    events: list[dict[str, object]] = []

    def fake_record_event(proposal_id, *, event_type, actor_user_id, reason=None):
        events.append({"proposal_id": proposal_id, "event_type": event_type, "reason": reason})

    svc._record_scope_event = fake_record_event

    svc._resolve_pending_scope_proposals(
        "req-1",
        status="declined",
        actor_user_id="investor-user",
        reason="connection_rejected",
    )

    assert [e["proposal_id"] for e in events] == ["p1", "p2"]
    assert {e["event_type"] for e in events} == {"DECLINED"}
    assert {e["reason"] for e in events} == {"connection_rejected"}


def test_accept_records_the_direct_request_origin_location_needs():
    """Accepting must materialize Location eligibility, not just Connect's row.

    Connect lists anyone with an active `connections` row. Location requires
    that AND an active non-circle `connection_origins` row. Acceptance wrote
    only the first, so a person could be connected in Connect and absent from
    Location's recipient list -- One answering "nobody in your connections
    matches that name" about someone plainly there, and "connect with X then
    share my location with X" breaking at a step that looked successful.

    The origin has to be written on the transaction connection, inside the same
    transaction that activates the connection, or the two can disagree.
    """
    svc = _svc()
    events: list = []
    request_row = {
        "id": "req-1",
        "requester_user_id": "user-a",
        "addressee_user_id": "user-b",
        "status": "pending",
    }
    db = _TransactionalDB(
        [
            [request_row],  # unlocked participant read
            [],  # graph advisory gate
            [request_row],  # locked request revalidation
            [],  # no expired scope proposals
            [],  # no scope proposals
            [{"id": "conn-1"}],
            [{"id": "tc-1"}],
            [{"id": "tc-2"}],
            [{"id": "req-1"}],
        ],
        events,
    )

    recorded: list[dict] = []

    def _capture_origin(conn, **kwargs):
        recorded.append({"conn": conn, **kwargs})
        return {"origin_kind": kwargs.get("kind")}

    with (
        patch("hushh_mcp.services.connections_service.get_db", lambda: db),
        patch(
            "hushh_mcp.services.connections_service.ensure_connection_origin",
            _capture_origin,
        ),
    ):
        out = svc.accept_request("user-b", "req-1")

    assert out["status"] == "accepted"
    assert len(recorded) == 1, "acceptance must record exactly one origin"
    origin = recorded[0]
    # `direct_request`, never a circle kind: Location's eligibility query
    # excludes circle-derived origins, so recording one of those would leave
    # the same invisible-recipient bug in place while looking fixed.
    assert origin["kind"] == ORIGIN_DIRECT_REQUEST
    assert {origin["user_a_id"], origin["user_b_id"]} == {"user-a", "user-b"}
    # Traceable back to the request that authorized it.
    assert origin["source_ref"] == "req-1"
    # On the TRANSACTION's connection, so it commits or rolls back with the
    # connection row rather than landing independently.
    assert origin["conn"] is db.connection


# The pair from the live failure. Not invented: accepting Abdul Rashid's
# request returned 500 three times, and these are the two real Firebase UIDs.
_UPPER_FIRST = "RPNmQAmVdlNz84GVfXxta50wnYx1"
_LOWER_FIRST = "oGltkj09rMcRnru7sBvfziC94px1"


def test_python_orders_this_pair_the_way_the_database_will_reject():
    """The disagreement, pinned so the fix cannot be "simplified" back.

    `connections` declares CHECK (user_a_id < user_b_id), and that `<` is
    Postgres's, under the database collation (en_US.UTF8), which compares
    case-insensitively at the primary level. Python's `<` is bytewise, so every
    uppercase letter sorts before every lowercase one.

    Ordering in Python and inserting the result produced CheckViolation, so
    accepting a connection failed whenever two UIDs differed in case at the
    first distinguishing character. Measured on UAT: 88 of 390 pending requests
    could never have been accepted, and the route logged nothing, so the only
    symptom was "That didn't go through. Try again."

    The survivorship trap is worth knowing: every row in `connections` agrees
    with Python's ordering, which reads as proof the code is fine. It is the
    opposite -- disagreeing pairs were refused at INSERT, so they were never
    written.
    """
    svc = _svc()

    # Python puts the uppercase-leading id first. Postgres does not, which is
    # why this ordering must never reach an INSERT.
    assert svc._canonical_pair(_UPPER_FIRST, _LOWER_FIRST) == (
        _UPPER_FIRST,
        _LOWER_FIRST,
    )


def test_every_connections_writer_lets_the_database_order_the_pair():
    """Ordering happens in the statement the constraint judges -- in all four.

    Reads are order-agnostic: every one matches
    `user_a_id = :id OR user_b_id = :id`, so existing rows stay findable
    whichever way round they were stored. Only the INSERTs must satisfy
    `connections_canonical_order`.

    There are four, including the set-based contact-sync writer in
    `ConnectionGraphService`. It uses `INSERT ... SELECT` rather than a VALUES
    clause, but the pair still has to be ordered inside the SQL statement the
    database constraint judges.
    """
    import inspect
    import re

    from hushh_mcp.services import connection_graph_service, connections_service

    writers = []
    for module in (connections_service, connection_graph_service):
        source = inspect.getsource(module)
        for match in re.finditer(r"INSERT INTO connections\s*\(", source):
            # The VALUES clause belonging to this INSERT.
            tail = source[match.end() : match.end() + 600]
            writers.append((module.__name__, tail))

    assert len(writers) == 4, f"expected 4 connections writers, found {len(writers)}"

    for module_name, tail in writers:
        assert "LEAST(" in tail and "GREATEST(" in tail, (
            f"{module_name}: a connections INSERT orders its pair outside SQL. "
            "Python's `<` is bytewise and disagrees with the en_US.UTF8 "
            "collation the CHECK uses, which is the CheckViolation this guards."
        )

    # The Python helpers survive for other callers, but nothing may use one to
    # choose the columns of a row the CHECK will judge.
    service_source = inspect.getsource(connections_service)
    assert "self._canonical_pair(requester, user_id)" not in service_source
    assert "self._canonical_pair(user_id, peer_user_id)" not in service_source


def test_accepting_a_connection_does_not_project_it_into_trusted_circle():
    """A connection and a Circle membership are separate user choices."""

    from hushh_mcp.services import connections_service as module

    source = inspect.getsource(module.ConnectionsService.accept_request)
    module_source = inspect.getsource(module)

    assert "one_location_circle_memberships" not in source
    assert "OneLocationCircleService" not in source
    assert "_join_trusted_system_circles" not in module_source
    assert "ensure_trusted_membership_for_pair" not in module_source


def test_get_voice_preferences_defaults_share_scopes_off_when_no_row():
    svc = _svc()
    with patch("hushh_mcp.services.connections_service.get_db", _db_returning([])):
        preference = svc.get_voice_preferences(user_id="user-a")

    assert preference == {"shareScopesFromLastRequest": False, "updatedAt": None}


def test_update_voice_preferences_upserts_and_returns_stored_row():
    svc = _svc()
    calls = []
    updated_at = datetime.now(timezone.utc)

    def execute_raw(sql, params=None):
        calls.append((sql, dict(params or {})))
        if "INSERT INTO connection_voice_preferences" in sql:
            return SimpleNamespace(
                data=[{"share_scopes_from_last_request": True, "updated_at": updated_at}]
            )
        return SimpleNamespace(data=[])

    db = SimpleNamespace(execute_raw=execute_raw)
    with patch("hushh_mcp.services.connections_service.get_db", lambda: db):
        preference = svc.update_voice_preferences(
            user_id="user-a", share_scopes_from_last_request=True
        )

    upsert_sql, upsert_params = next(
        (sql, params) for sql, params in calls if "INSERT INTO connection_voice_preferences" in sql
    )
    assert "ON CONFLICT (user_id) DO UPDATE SET" in upsert_sql
    assert upsert_params == {
        "user_id": "user-a",
        "share_scopes_from_last_request": True,
    }
    assert preference == {
        "shareScopesFromLastRequest": True,
        "updatedAt": updated_at.isoformat(),
    }


def test_update_voice_preferences_raises_when_upsert_returns_nothing():
    svc = _svc()
    with patch("hushh_mcp.services.connections_service.get_db", _db_returning([])):
        with pytest.raises(ConnectionsError) as excinfo:
            svc.update_voice_preferences(user_id="user-a", share_scopes_from_last_request=True)

    assert excinfo.value.code == "CONNECTION_VOICE_PREFERENCES_UPDATE_FAILED"


def test_get_last_request_scope_handles_splits_by_direction():
    svc = _svc()
    responses = iter(
        [
            SimpleNamespace(data=[{"id": "req-9"}]),  # latest request lookup
            SimpleNamespace(
                data=[
                    {"scope_handle": "location.live", "direction": "requested"},
                    {"scope_handle": "calendar.busy", "direction": "offered"},
                    {"scope_handle": "location.history", "direction": "requested"},
                ]
            ),
        ]
    )
    db = SimpleNamespace(execute_raw=lambda sql, params=None: next(responses))
    with patch("hushh_mcp.services.connections_service.get_db", lambda: db):
        handles = svc.get_last_request_scope_handles(
            requester_user_id="user-a", addressee_user_id="user-b"
        )

    assert handles == {
        "requestedScopeHandles": ["location.live", "location.history"],
        "offeredScopeHandles": ["calendar.busy"],
    }


def test_get_last_request_scope_handles_is_empty_for_a_first_time_recipient():
    svc = _svc()
    with patch("hushh_mcp.services.connections_service.get_db", _db_returning([])):
        handles = svc.get_last_request_scope_handles(
            requester_user_id="user-a", addressee_user_id="user-b"
        )

    assert handles == {"requestedScopeHandles": [], "offeredScopeHandles": []}


def test_directory_mutual_preview_uses_eligible_profile_outside_current_page():
    svc = _svc()
    svc._directory_lookup = lambda _: [
        {"userId": "candidate", "displayName": "Candidate", "maskedEmail": "c***@example.com"},
        {"userId": "peer", "displayName": "Peer", "photoUrl": "https://example.com/avatar.png"},
    ]
    svc._verified_ria_user_ids = lambda _: set()
    svc._public_person_refs = lambda _: {}
    preview_calls = []

    def profiles(owner, ids):
        preview_calls.append((owner, ids))
        return [
            {
                "userId": "peer",
                "displayName": "Peer",
                "photoUrl": "https://example.com/avatar.png",
                "publicPersonRef": "person_peer",
            }
        ]

    svc._directory_profiles = profiles
    queries = []

    def read(sql, params):
        queries.append((sql, params))
        if "AS previews_valid" in sql:
            return [
                {**row, "mutual_count": 2, "preview_user_ids": ["peer"]}
                if row["candidate_id"] == "candidate"
                else row
                for row in _row_metadata(params)
            ]
        return []

    svc._execute_many = read
    items = svc.search_directory("owner")["items"]
    assert items[0]["mutualConnectionCount"] == 2
    assert items[0]["mutualConnectionPreview"] == {
        "displayName": "Peer",
        "photoUrl": "https://example.com/avatar.png",
        "publicPersonRef": "person_peer",
    }
    assert items[0]["email"] is None
    assert items[0]["maskedEmail"] == "c***@example.com"
    assert items[1]["mutualConnectionCount"] == 0
    svc._directory_lookup = lambda _: [{"userId": "candidate", "displayName": "Candidate"}]
    item = svc.search_directory("owner")["items"][0]
    assert item["mutualConnectionCount"] == 2
    assert item["mutualConnectionPreview"]["publicPersonRef"] == "person_peer"
    assert preview_calls[-1] == ("owner", ["peer"])
    # A hidden or disabled mutual keeps its count but never exposes identity.
    svc._directory_profiles = lambda owner, ids: []
    item = svc.search_directory("owner")["items"][0]
    assert item["mutualConnectionCount"] == 2
    assert item["mutualConnectionPreview"] is None
    assert queries[-1][1]["page_user_ids"] == ["candidate"]


def test_tombstone_sealed_pending_requests_feed_transition_and_accept_retirement():
    svc = _svc()
    svc._display_name_for = lambda uid: f"Name:{uid}"
    executed: list[tuple[str, dict]] = []

    def record_one(sql, params=None):
        executed.append((sql, dict(params or {})))
        return {"id": "feed-row-1"}

    svc._execute_one = record_one
    svc._record_connection_feed_transition(
        owner_user_id="deleted-requester",
        counterpart_user_id="active-addressee",
        actor_user_id="active-addressee",
        event_type="connection_rejected",
        source_row_id="req-123",
    )
    assert len(executed) == 1
    assert "account_deletion_tombstones" in executed[0][0]
    assert executed[0][1]["owner_user_id"] == "deleted-requester"

    many_queries: list[tuple[str, dict]] = []

    def record_many(sql, params=None):
        many_queries.append((sql, dict(params or {})))
        return []

    svc._execute_many = record_many
    assert svc.list_requests("active-addressee", direction="incoming") == []
    assert "account_deletion_tombstones" in many_queries[-1][0]
    assert "cr.requester_user_id" in many_queries[-1][0]

    # When accepting a cached pending request from a tombstoned requester on a real DB
    # transaction, the service retires the request as cancelled and raises 410 cleanly.
    class _FakeTxConn:
        engine = object()

        def execute(self, stmt, params=None):
            return SimpleNamespace(first=lambda: None)

    fake_conn = _FakeTxConn()
    svc._transaction = lambda: nullcontext()
    svc._transaction_connection = fake_conn
    svc._load_request = lambda req_id, for_update=False: {
        "id": req_id,
        "requester_user_id": "deleted-requester",
        "addressee_user_id": "active-addressee",
        "status": "pending",
    }
    svc._expire_pending_scope_proposals = lambda req_id: None
    svc._reviewable_scope_proposals = lambda req_id: []
    resolved_proposals: list[tuple[str, str, str]] = []
    svc._resolve_pending_scope_proposals = lambda req_id, *, status, actor_user_id, reason: (
        resolved_proposals.append((req_id, status, reason))
    )
    cancel_writes: list[tuple[str, dict]] = []

    def fake_exec_one(sql, params=None):
        cancel_writes.append((sql, dict(params or {})))
        if "INSERT INTO connections" in sql:
            return None
        return {"id": "req-dead-1"}

    svc._execute_one = fake_exec_one

    with patch("hushh_mcp.services.connections_service.lock_connection_graph_users"):
        with pytest.raises(ConnectionsError) as exc_info:
            svc.accept_request("active-addressee", "req-dead-1")

    assert exc_info.value.code == "CONNECTION_REQUESTER_DELETED"
    assert exc_info.value.status_code == 410
    assert any("SET status = 'cancelled'" in sql for sql, _ in cancel_writes)
    assert resolved_proposals == [("req-dead-1", "declined", "requester_account_deleted")]


def test_cancel_retry_only_replays_an_actual_cancellation():
    service = _svc()
    db = _RecordingDB([[{"id": "r", "requester_user_id": "a", "status": "cancelled"}]])
    with patch("hushh_mcp.services.connections_service.get_db", lambda: db):
        assert service.cancel_request("a", "r") == {"requestId": "r", "status": "cancelled"}
    assert len(db.calls) == 1


def test_pending_page_is_bounded_and_scopes_are_batched():
    service = _svc()
    db = _RecordingDB(
        [
            [{"id": str(i)} for i in range(3)],
            [{"id": "scope", "connection_request_id": "1"}],
        ]
    )
    with patch("hushh_mcp.services.connections_service.get_db", lambda: db):
        page = service.list_requests("a", direction="incoming", limit=3)
    assert len(db.calls) == 2
    assert "LIMIT" in db.calls[0][0]
    assert [len(row["scopes"]) for row in page] == [0, 1, 0]


def test_connection_budget_enforces_both_windows_with_no_local_fallback():
    from hushh_mcp.services.connection_budget import admit

    db = _RecordingDB([[{"used": 11, "is_owner": False}, {"used": 12, "is_owner": True}], []])
    with pytest.raises(ConnectionsError) as limited:
        admit(db, "owner", "chat", "write")
    assert limited.value.status_code == 429
    params = db.calls[0][1]
    assert params["user_id"] == "owner"
    assert params["owner"] != params["chat"]
    for key in ("owner", "chat"):
        assert len(bytes.fromhex(params[key])) == 32
    with pytest.raises(ConnectionsError) as unavailable:
        admit(db, "owner", "chat", "read")
    assert unavailable.value.status_code == 503


def test_pending_reference_never_targets_a_replacement_request(monkeypatch):
    from hushh_mcp.services import connect_person_ref as refs

    card = SimpleNamespace(relationship="pending_outgoing", target="other", issued_at_ms=500)
    monkeypatch.setattr(refs, "open_connect_person", lambda *a, **kw: card)
    db = _RecordingDB([[]])
    with patch("hushh_mcp.services.connections_service.get_db", lambda: db):
        with pytest.raises(ConnectionsError) as stale:
            _svc().pending_from_ref("a", "opaque", "chat")
    assert stale.value.status_code == 409
    sql, args = db.calls[0]
    assert "created_at <=" in sql and args["issued"] == 500
    assert args["sender"] == "a" and args["receiver"] == "other"


def test_expired_connection_worker_cannot_start_a_write():
    from hushh_mcp.services.connection_budget import deadline

    token = deadline.set(1.0)
    try:
        with patch("hushh_mcp.services.connections_service.get_db") as database:
            with pytest.raises(ConnectionsError) as timed_out:
                _svc().admit_request("owner", write=True)
            assert timed_out.value.status_code == 504
            database.assert_not_called()
    finally:
        deadline.reset(token)


def test_consent_history_keeps_an_older_pending_request_after_101_resolutions():
    history = [{"id": str(i), "status": "accepted"} for i in range(101)]
    history.append({"id": "older", "status": "pending"})

    def query(sql, params):
        if "FROM connection_requests" in sql:
            return history[: params["limit"]]
        assert "older" in params["ids"]
        return [{"connection_request_id": "older", "scope_handle": "profile"}]

    service = _svc()
    with patch.object(service, "_execute_many", side_effect=query):
        rows = service.list_requests("owner", direction="incoming", include_resolved=True)
    assert [(row["id"], len(row["scopes"])) for row in rows if row["status"] == "pending"] == [
        ("older", 1)
    ]


@pytest.mark.parametrize(("operation", "cap"), [("read", 120), ("write", 30)])
def test_standalone_connect_charges_only_the_owner(operation, cap):
    from hushh_mcp.services.connection_budget import admit

    db = _RecordingDB([[{"used": count, "is_owner": True}] for count in (cap, cap + 1)])
    admit(db, "owner", "", operation)
    assert db.calls[0][1]["chat"] is None
    with pytest.raises(ConnectionsError) as limited:
        admit(db, "owner", "", operation)
    assert limited.value.status_code == 429


@pytest.mark.asyncio
@pytest.mark.parametrize(("total", "more"), [(100, False), (400, True)])
async def test_pod_request_page_bounds_the_scope_batch_before_projection(total, more):
    from hushh_mcp.services.pod_information_discovery import (
        InformationDiscoveryOptions,
        read_information_discovery,
    )

    rows = [{"id": str(i), "counterpart_user_id": f"user-{i}"} for i in range(total)]
    batches = []

    def query(sql, params):
        if "FROM connection_requests" in sql:
            return rows[: params["limit"]]
        batches.append(params["ids"])
        return []

    with (
        patch.object(ConnectionsService, "admit_request"),
        patch.object(ConnectionsService, "_execute_many", side_effect=query),
    ):
        result = await read_information_discovery(
            "owner", InformationDiscoveryOptions(operation="connection_requests")
        )
    assert len(result["connectionRequests"]) == 100
    assert result["hasMore"] is more
    assert batches == [[str(i) for i in range(min(total, 101))]]
