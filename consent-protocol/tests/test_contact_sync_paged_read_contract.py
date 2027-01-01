from __future__ import annotations

import inspect
from types import SimpleNamespace

import pytest

from api.routes.one import connections as connection_routes
from api.routes.one import location as location_routes
from hushh_mcp.services.connections_service import ConnectionsService
from hushh_mcp.services.one_location_agent_service import OneLocationAgentService
from hushh_mcp.services.one_location_circle_service import OneLocationCircleService


@pytest.fixture(autouse=True)
def _active_accounts_for_pagination_doubles(monkeypatch):
    monkeypatch.setattr(
        OneLocationCircleService, "_live_circle_account_ids", lambda self, uid, **kwargs: []
    )
    monkeypatch.setattr(
        OneLocationAgentService, "_live_location_account_ids", lambda self, ids: set(ids)
    )


def test_connections_page_is_bounded_stable_and_page_local_for_5000_rows(monkeypatch):
    service = ConnectionsService.__new__(ConnectionsService)
    captured: dict = {}
    active_ids = {"user-b", "user-c", *(f"person-{i}" for i in range(4998))}
    identity_reads = []

    def active_accounts(ids, **_):
        identity_reads.append(set(ids))
        return active_ids

    monkeypatch.setattr(
        "hushh_mcp.services.connections_service.active_directory_user_ids", active_accounts
    )

    def execute_many(sql, params):
        if "SELECT user_id FROM filtered" in sql:
            return [{"user_id": uid} for uid in active_ids | {"retired"}]
        if "offset" not in params:
            # Public person refs are fetched separately for the returned page.
            return []
        captured.update(sql=sql, params=params)
        return [
            {
                "connection_id": "cx-0101",
                "user_id": "user-b",
                "display_name": "Alex",
                "total_count": 5000,
                "connected_from_contacts": True,
                "is_ria": True,
            },
            {
                "connection_id": "cx-0102",
                "user_id": "user-c",
                "display_name": "Alex",
                "total_count": 5000,
                "connected_from_contacts": False,
                "is_ria": True,
            },
        ]

    service._execute_many = execute_many
    result = service.list_connections_page(
        "viewer", page=2, limit=100, query="alex", audience="ria"
    )

    assert captured["params"]["offset"] == 100
    assert captured["params"]["limit"] == 100
    assert captured["params"]["audience"] == "ria"
    assert identity_reads == [active_ids | {"retired"}]
    assert set(captured["params"]["active_user_ids"]) == active_ids
    assert result["totalCount"] == 5000
    assert result["hasMore"] is True
    assert [item["userId"] for item in result["items"]] == ["user-b", "user-c"]
    assert result["items"][0]["connectedFromContacts"] is True
    sql = captured["sql"]
    assert sql.index("ria_filter") < sql.index("OFFSET :offset")
    assert sql.index(":active_user_ids") < sql.index("SELECT COUNT(*)")
    assert "ORDER BY match_rank, normalized_name, user_id, connection_id" in sql
    assert "contact_origin.connection_id = page_rows.connection_id" in sql


def test_directory_relationship_reads_are_limited_to_the_returned_page():
    from hushh_mcp.services.connection_mutuals import PAGE_ROW_METADATA_SQL
    from hushh_mcp.services.connection_row_metadata import ConnectionRowMetadata

    source = inspect.getsource(ConnectionsService.search_directory)
    assert "ConnectionRowMetadata(" in source
    assert "for p in people" in source
    sql = inspect.getsource(ConnectionRowMetadata.__init__)
    assert '"page_user_ids": sorted(self.people)' in sql
    assert "profile.user_id = ANY(CAST(:page_user_ids AS TEXT[]))" in PAGE_ROW_METADATA_SQL


class _CircleDb:
    def __init__(self, rows):
        self.rows = rows
        self.calls: list[tuple[str, dict]] = []

    def execute_raw(self, sql, params=None):
        self.calls.append((sql, params or {}))
        return SimpleNamespace(data=self.rows)


def test_circle_member_page_bounds_5000_shape_and_keeps_provenance_on_page_two():
    service = OneLocationCircleService.__new__(OneLocationCircleService)
    service._db = _CircleDb(
        [
            {
                "authorized": True,
                "total_count": 5000,
                "user_id": "member-101",
                "display_name": "Alex",
                "role": "member",
                "phone_verified": True,
                "relationship": "connected",
                "connected_from_contacts": True,
            }
        ]
    )

    result = service.list_circle_members_page(
        user_id="viewer",
        circle_id="550e8400-e29b-41d4-a716-446655440000",
        query="alex",
        page=2,
        limit=5000,
    )

    sql, params = service._db.calls[0]
    assert params["limit"] == 100
    assert params["offset"] == 100
    assert result["totalCount"] == 5000
    assert result["items"][0]["connectedFromContacts"] is True
    assert sql.index("WHERE :query") < sql.index("OFFSET :offset")
    assert "ORDER BY match_rank, normalized_name, user_id" in sql


def test_eligible_page_filters_and_orders_before_its_bound():
    service = OneLocationCircleService.__new__(OneLocationCircleService)
    service._db = _CircleDb([{"authorized": True, "total_count": 5000, "connection_id": None}])
    result = service.list_eligible_direct_connections_page(
        actor_user_id="viewer",
        circle_id="550e8400-e29b-41d4-a716-446655440000",
        query="alex",
        page=50,
        limit=100,
    )
    sql, params = service._db.calls[0]
    assert params["offset"] == 4900
    assert result == {"items": [], "page": 50, "hasMore": True, "totalCount": 5000}
    assert sql.index("POSITION(:query IN normalized_name)") < sql.index("OFFSET :offset")
    assert "ORDER BY match_rank, normalized_name, user_id, connection_id" in sql


def test_trusted_summary_mode_provisions_without_populating_a_roster():
    source = inspect.getsource(OneLocationCircleService.ensure_trusted_system_circle)
    assert "if summary_only:" in source
    assert "get_circle_overview" in source
    assert source.index("if summary_only:") < source.index("return self.get_circle(")
    assert "FROM connections" not in source
    assert "one_location_circle_memberships" not in source


def test_circle_overview_and_member_page_are_distinct_from_complete_detail():
    overview = inspect.getsource(OneLocationCircleService.get_circle_overview)
    members = inspect.getsource(OneLocationCircleService.list_circle_members_page)
    detail = inspect.getsource(OneLocationCircleService.get_circle)
    assert 'circle["members"]' not in overview
    assert "OFFSET :offset LIMIT :limit" in members
    assert 'circle["members"]' in detail


def test_location_recipient_page_reuses_authority_and_bounds_5000_shape():
    service = OneLocationAgentService.__new__(OneLocationAgentService)
    captured: dict = {}

    def execute_many(sql, params):
        captured.update(sql=sql, params=params)
        return [
            {
                "user_id": "contact-101",
                "display_name": "Alex",
                "public_person_ref": "11111111-1111-4111-8111-111111111111",
                "phone_verified": True,
                "total_count": 5000,
                "connected_from_contacts": True,
                "finance_advisor_eligible": True,
            }
        ]

    service._execute_many = execute_many
    service._apply_kai_circle_recommendations = lambda **kw: kw["recipients"]
    result = service.list_verified_recipients_page(
        owner_user_id="viewer", query="alex", page=2, limit=5000
    )
    assert captured["params"]["limit"] == 100
    assert captured["params"]["offset"] == 100
    assert result["totalCount"] == 5000
    assert result["items"][0]["connectedFromContacts"] is True
    assert result["items"][0]["isFinanceAdvisor"] is True
    assert captured["params"]["finance_verified_statuses"] == [
        "active",
        "finra_verified",
        "verified",
    ]
    assert result["items"][0]["publicPersonRef"] == "11111111-1111-4111-8111-111111111111"
    sql = captured["sql"]
    assert "origin.origin_kind <> 'named_circle'" in sql
    assert "circle.system_kind IS DISTINCT FROM 'trusted'" in sql
    assert sql.index("WHERE :query") < sql.index("OFFSET :offset")
    # Chat addresses people by this ref. Keep its projection page-local, so
    # the picker cannot silently return null refs or change pagination counts.
    assert "profile.public_person_ref" in sql
    assert "LEFT JOIN actor_profiles profile ON profile.user_id = page_rows.user_id" in sql
    assert sql.index("OFFSET :offset") < sql.index("LEFT JOIN actor_profiles profile")
    assert "ORDER BY match_rank, readiness_rank, name_rank, normalized_name, user_id" in sql


def test_location_recipient_page_hydrates_missing_names_from_directory_auth_profiles():
    service = OneLocationAgentService.__new__(OneLocationAgentService)

    def execute_many(sql, params):
        if "SELECT user_id FROM eligible" in sql:
            return [{"user_id": "phone-first"}, {"user_id": "named-ready"}]
        return [
            {
                "user_id": "named-ready",
                "display_name": "Divya Rajendran",
                "phone_number": "+919876500001",
                "phone_verified": True,
                "key_id": "key-divya",
                "public_key_jwk": '{"kty":"EC"}',
                "total_count": 2,
            },
            {
                "user_id": "phone-first",
                "display_name": None,
                "email": None,
                "phone_number": "+919876544854",
                "phone_verified": True,
                "key_id": None,
                "public_key_jwk": None,
                "total_count": 2,
            },
        ]

    service._execute_many = execute_many
    service._live_location_account_ids_cached = lambda ids: set(ids)
    service._directory_auth_profiles = lambda ids: (
        {"phone-first": {"display_name": "Aarav Sharma", "photo_url": "https://cdn.test/aarav.jpg"}}
        if "phone-first" in ids
        else {}
    )
    service._apply_kai_circle_recommendations = lambda **kw: kw["recipients"]

    result = service.list_verified_recipients_page(owner_user_id="viewer")
    assert [item["displayName"] for item in result["items"]] == [
        "Divya Rajendran",
        "Aarav Sharma",
    ]
    assert result["items"][1]["photoUrl"] == "https://cdn.test/aarav.jpg"


def test_location_recipient_page_degrades_gracefully_when_profile_hydration_unavailable():
    service = OneLocationAgentService.__new__(OneLocationAgentService)

    def execute_many(sql, params):
        if "SELECT user_id FROM eligible" in sql:
            return [{"user_id": "phone-only"}]
        return [
            {
                "user_id": "phone-only",
                "display_name": None,
                "email": None,
                "phone_number": "+919876544854",
                "phone_verified": True,
                "key_id": None,
                "public_key_jwk": None,
                "total_count": 1,
            }
        ]

    def fail_profiles(_ids):
        raise RuntimeError("firebase unavailable")

    service._execute_many = execute_many
    service._live_location_account_ids_cached = lambda ids: set(ids)
    service._directory_auth_profiles = fail_profiles
    service._apply_kai_circle_recommendations = lambda **kw: kw["recipients"]

    result = service.list_verified_recipients_page(owner_user_id="viewer")
    assert len(result["items"]) == 1
    assert result["items"][0]["maskedPhone"].endswith("4854")


def test_location_recipient_route_preserves_no_param_legacy_and_adds_page_mode():
    source = inspect.getsource(location_routes.list_verified_location_recipients)
    assert 'return {"recipients": service.list_verified_recipients' in source
    assert "list_verified_recipients_page" in source
    assert "all(value is None for value in (page, limit, query))" in source
    assert 'response.headers["Cache-Control"] = "private, no-store"' in source


def test_location_recipient_search_cannot_query_hidden_domain_or_full_phone():
    service = OneLocationAgentService.__new__(OneLocationAgentService)
    captured_sql: list[str] = []

    def execute_many(sql, params):
        captured_sql.append(sql)
        if params["query"] not in {"alex", "priya", "3210"}:
            return [{"total_count": 0, "user_id": None}]
        return [
            {
                "user_id": "contact",
                "display_name": "Priya" if params["query"] == "priya" else None,
                "email": "alex@private.example",
                "phone_number": "+91 98765 43210",
                "phone_verified": True,
                "total_count": 1,
            }
        ]

    service._execute_many = execute_many
    service._apply_kai_circle_recommendations = lambda **kw: kw["recipients"]

    assert (
        service.list_verified_recipients_page(owner_user_id="viewer", query="private.example")[
            "items"
        ]
        == []
    )
    assert (
        service.list_verified_recipients_page(owner_user_id="viewer", query="919876543210")["items"]
        == []
    )
    assert (
        service.list_verified_recipients_page(owner_user_id="viewer", query="alex")["items"][0][
            "displayName"
        ]
        == "alex"
    )
    assert (
        service.list_verified_recipients_page(owner_user_id="viewer", query="priya")["items"][0][
            "displayName"
        ]
        == "Priya"
    )
    assert service.list_verified_recipients_page(owner_user_id="viewer", query="3210")["items"][0][
        "maskedPhone"
    ].endswith("3210")
    sql = captured_sql[0]
    assert "SPLIT_PART(identity.email, '@', 1)" in sql
    assert "REGEXP_REPLACE(identity.phone_number, '[^0-9]'" in sql
    assert "NULLIF(identity.email" not in sql
    assert "NULLIF(identity.phone_number" not in sql


class _VisibleCircleSearchDb:
    def __init__(self, *, kind: str):
        self.kind = kind
        self.sql = ""

    def execute_raw(self, sql, params=None):
        self.sql = sql
        query = (params or {}).get("query")
        matched = query in {"alex", "priya"}
        common = {
            "authorized": True,
            "total_count": 1 if matched else 0,
            "display_name": "Priya" if query == "priya" else None,
            "email": "alex@private.example",
            "connected_from_contacts": False,
        }
        if not matched:
            return SimpleNamespace(data=[{**common, "user_id": None, "connection_id": None}])
        if self.kind == "member":
            return SimpleNamespace(
                data=[
                    {
                        **common,
                        "user_id": "member",
                        "role": "member",
                        "phone_verified": True,
                        "relationship": "none",
                    }
                ]
            )
        return SimpleNamespace(
            data=[
                {
                    **common,
                    "user_id": "connection",
                    "connection_id": "cx",
                }
            ]
        )


def test_circle_member_search_uses_only_visible_name_or_email_handle():
    service = OneLocationCircleService.__new__(OneLocationCircleService)
    service._db = _VisibleCircleSearchDb(kind="member")
    hidden = service.list_circle_members_page(
        user_id="viewer", circle_id="550e8400-e29b-41d4-a716-446655440000", query="private.example"
    )
    handle = service.list_circle_members_page(
        user_id="viewer", circle_id="550e8400-e29b-41d4-a716-446655440000", query="alex"
    )
    name = service.list_circle_members_page(
        user_id="viewer", circle_id="550e8400-e29b-41d4-a716-446655440000", query="priya"
    )
    assert hidden["items"] == []
    assert handle["items"][0]["displayName"] == "alex"
    assert name["items"][0]["displayName"] == "Priya"
    assert "SPLIT_PART(identity.email, '@', 1)" in service._db.sql
    assert "NULLIF(identity.email" not in service._db.sql
    assert "identity.phone_number" not in service._db.sql


def test_eligible_search_matches_only_what_the_viewer_is_shown():
    """Name and email are returned for an existing connection. A phone number never is."""
    service = OneLocationCircleService.__new__(OneLocationCircleService)
    service._db = _VisibleCircleSearchDb(kind="eligible")
    circle_id = "550e8400-e29b-41d4-a716-446655440000"
    missed = service.list_eligible_direct_connections_page(
        actor_user_id="viewer", circle_id=circle_id, query="nobody"
    )
    found = service.list_eligible_direct_connections_page(
        actor_user_id="viewer", circle_id=circle_id, query="alex"
    )
    assert missed["items"] == []
    [person] = found["items"]
    assert person["displayName"] == "alex"
    assert person["email"] == "alex@private.example"
    assert not any("phone" in key.casefold() for key in person)

    sql = service._db.sql
    assert "SPLIT_PART(identity.email, '@', 1)" in sql
    columns = sql[sql.index("candidates AS (") : sql.index("FROM authorized_circle circle")]
    # Phones decide one thing only: whether a row is the viewer's own second account.
    own_account = sql[
        sql.index("FROM actor_identity_cache viewer_identity") : sql.index(
            "SELECT 1 FROM one_location_circle_memberships membership"
        )
    ]
    search = sql[sql.index("matched AS (") :]
    assert sql.count("phone_number") == own_account.count("phone_number") > 0
    for exposed in (columns, search):
        assert "phone" not in exposed
    assert "POSITION(:query IN normalized_name)" in search
    assert "POSITION(:query IN LOWER(COALESCE(candidates.email, '')))" in search


def test_viewer_relative_paged_reads_are_private_and_not_cacheable():
    connections_source = inspect.getsource(connection_routes.list_connections)
    eligible_source = inspect.getsource(location_routes.list_named_circle_eligible_connections)
    marker = 'response.headers["Cache-Control"] = "private, no-store"'
    assert marker in connections_source
    assert marker in eligible_source
