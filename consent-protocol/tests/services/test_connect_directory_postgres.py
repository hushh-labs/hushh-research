"""Real-Postgres proof of the Connect directory's vault eligibility rule.

Run with ONE_COMMAND_TEST_DATABASE_URL pointing to an isolated test database.

Founder ruling 2026-09-28: a stranger appears in the Connect directory only
after finishing sign-up in THIS environment, meaning a ``vault_keys`` row with
``vault_status = 'active'``. Someone the viewer already has a relationship with
(an active connection, a pending request, or an active trusted edge, either
direction) stays reachable, vault or not. The in-memory directory double can
only restate that rule; executing the production statement is the only way to
prove it runs inside the SQL, before ``LIMIT``, so pages stay full and
``hasMore`` stays true to the rows a reader can reach.
"""

from __future__ import annotations

import hashlib
import os
import re
from collections.abc import Iterator
from contextlib import asynccontextmanager
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock
from uuid import uuid4

import pytest
from sqlalchemy import create_engine, text
from sqlalchemy.engine import Connection

from hushh_mcp.services.account_deletion_lifecycle_service import account_deletion_user_hash
from hushh_mcp.services.connections_service import ConnectionsService
from hushh_mcp.services.one_location_agent_service import OneLocationAgentService
from hushh_mcp.services.one_location_circle_service import OneLocationCircleService
from hushh_mcp.services.person_profile_service import (
    PersonProfileNotFoundError,
    PersonProfileService,
)

OWNER = "owner"


def test_advisor_service_and_blocks_filter_the_entire_corpus_before_pagination(connection):
    """A matching advisor after many nonmatches/blocks must still fill page one."""
    connection.execute(
        text("""
        ALTER TABLE ria_profiles ADD COLUMN services_offered TEXT[];
        ALTER TABLE marketplace_public_profiles ADD COLUMN metadata JSONB DEFAULT '{}'::jsonb;
        CREATE TABLE direct_message_blocks(blocker_user_id TEXT, blocked_user_id TEXT);
    """)
    )
    matching = []
    for index in range(100):
        uid = f"ria-{index:03}"
        _person(connection, uid, f"Sample advisor {index:03}", enrolled=index != 99)
        service = "Portfolio Management" if index >= 40 else "Financial planning"
        status = "draft" if index == 98 else "verified"
        connection.execute(
            text(
                "INSERT INTO ria_profiles(user_id,verification_status,services_offered) VALUES(:id,:status,ARRAY[:service])"
            ),
            {"id": uid, "status": status, "service": service},
        )
        if 40 <= index < 98:
            matching.append(uid)
    # A test profile is excluded even with a valid service and active account.
    connection.execute(
        text(
            "INSERT INTO marketplace_public_profiles(user_id,metadata) VALUES('ria-097',jsonb_build_object('is_test_profile',true))"
        )
    )
    matching.remove("ria-097")
    seed = f"{OWNER}:portfolio_management"
    matching.sort(
        key=lambda uid: (hashlib.md5((uid + seed).encode(), usedforsecurity=False).hexdigest(), uid)
    )
    blocked = matching[:35]
    for index, uid in enumerate(blocked):
        blocker, target = (OWNER, uid) if index % 2 else (uid, OWNER)
        connection.execute(
            text("INSERT INTO direct_message_blocks VALUES(:blocker,:target)"),
            {"blocker": blocker, "target": target},
        )
    # An existing workspace is managed in history. Expired invitations can be retried.
    for uid, status, expiry in [
        (matching[35], "pending", "1 day"),
        (matching[36], "accepted", "-1 day"),
        (matching[37], "pending", "-1 day"),
    ]:
        connection.execute(
            text("""INSERT INTO advisor_review_requests VALUES
                (:owner,:advisor,:status,clock_timestamp()+CAST(:expiry AS interval))"""),
            {"owner": OWNER, "advisor": uid, "status": status, "expiry": expiry},
        )
    directory = _Directory(connection)

    def page(number):
        return directory.search_directory_candidates(
            owner_user_id=OWNER,
            page=number,
            limit=5,
            audience="ria",
            name_only=True,
            include_recommendations=False,
            advisor_service="portfolio_management",
        )

    first, second = page(1), page(2)
    assert [row["userId"] for row in first["items"]] == matching[37:42]
    assert [row["userId"] for row in second["items"]] == matching[42:47]
    assert first["hasMore"] is True
    assert not ({row["userId"] for row in first["items"]} & set(blocked))
    assert not (
        {row["userId"] for row in first["items"]} & {row["userId"] for row in second["items"]}
    )


def test_all_rias_rotate_with_suggested_cap_and_search_filters_before_recommendation_limit(
    connection,
):
    connection.execute(
        text("""
        ALTER TABLE ria_profiles ADD COLUMN services_offered TEXT[];
        CREATE TABLE direct_message_blocks(blocker_user_id TEXT, blocked_user_id TEXT);
    """)
    )
    for index in range(75):
        uid = f"all-ria-{index:03}"
        _person(connection, uid, f"Advisor {index:03}")
        connection.execute(
            text(
                "INSERT INTO ria_profiles(user_id,verification_status,services_offered) VALUES(:id,'verified',:services)"
            ),
            {"id": uid, "services": ["Portfolio Management"] if index else []},
        )
    # An open review stays in All; the recommendation path excludes it separately.
    connection.execute(
        text(
            "INSERT INTO advisor_review_requests VALUES(:owner,'all-ria-001','pending',clock_timestamp()+interval '1 day')"
        ),
        {"owner": OWNER},
    )
    directory = _Directory(connection)
    first_slate = directory.search_directory_candidates(
        owner_user_id=OWNER, audience="ria", name_only=True, page=1, limit=30, rotation_seed="s1"
    )
    second_slate = directory.search_directory_candidates(
        owner_user_id=OWNER, audience="ria", name_only=True, page=1, limit=30, rotation_seed="s2"
    )
    overflow_page = directory.search_directory_candidates(
        owner_user_id=OWNER, audience="ria", name_only=True, page=2, limit=30, rotation_seed="s1"
    )
    assert len(first_slate["items"]) == 15
    assert first_slate["hasMore"] is False
    assert [p["userId"] for p in first_slate["items"]] != [
        p["userId"] for p in second_slate["items"]
    ]
    # Verify rotation samples across the full 000..074 advisor table, not only 000..014.
    assert any(int(p["userId"].rsplit("-", 1)[1]) >= 25 for p in first_slate["items"])
    assert overflow_page["items"] == [] and overflow_page["hasMore"] is False
    connection.execute(
        text(
            "UPDATE marketplace_public_profiles SET display_name='Sharu Khan' WHERE user_id='all-ria-074'"
        )
    )
    connection.execute(
        text(
            "UPDATE actor_identity_cache SET display_name='Sharu Khan' WHERE user_id='all-ria-074'"
        )
    )
    matched = directory.search_directory_candidates(
        owner_user_id=OWNER,
        audience="ria",
        name_only=True,
        typed_search=True,
        query="SHARUKHAN",
        advisor_service="portfolio_management",
        include_recommendations=False,
        limit=5,
    )
    assert [person["userId"] for person in matched["items"]] == ["all-ria-074"]


def test_advisor_service_missing_in_legacy_profile_is_not_inferred(connection):
    _person(connection, "legacy-ria", "Legacy advisor")
    connection.execute(
        text(
            "INSERT INTO ria_profiles(user_id,verification_status) VALUES('legacy-ria','verified')"
        )
    )
    connection.execute(
        text("CREATE TABLE direct_message_blocks(blocker_user_id TEXT, blocked_user_id TEXT)")
    )
    result = _Directory(connection).search_directory_candidates(
        owner_user_id=OWNER,
        audience="ria",
        name_only=True,
        advisor_service="retirement_planning",
        include_recommendations=False,
    )
    assert result["items"] == []


# Only the columns the directory statement reads. vault_status keeps the
# CHECK that migration 019 put on the real table.
_SCHEMA = """
CREATE TABLE actor_profiles (
  user_id TEXT PRIMARY KEY,
  public_person_ref TEXT,
  public_profile_status TEXT NOT NULL DEFAULT 'active',
  directory_listed BOOLEAN,
  connection_list_shared BOOLEAN NOT NULL DEFAULT FALSE,
  role_label TEXT,
  contact_discoverable BOOLEAN NOT NULL DEFAULT FALSE,
  contact_sync_consent_enabled_at TIMESTAMPTZ,
  contact_sync_consent_rule_version BIGINT NOT NULL DEFAULT 0,
  contact_sync_consent_contract_version TEXT
);
CREATE TABLE actor_identity_cache (
  user_id TEXT PRIMARY KEY,
  display_name TEXT,
  email TEXT,
  phone_number TEXT,
  phone_verified BOOLEAN,
  email_verified BOOLEAN DEFAULT FALSE,
  source TEXT DEFAULT 'test',
  last_synced_at TIMESTAMPTZ DEFAULT NOW(),
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  photo_url TEXT,
  custom_photo_url TEXT
);
CREATE TABLE marketplace_public_profiles (
  user_id TEXT PRIMARY KEY, display_name TEXT, is_discoverable BOOLEAN
);
CREATE TABLE ria_profiles (
  user_id TEXT PRIMARY KEY, display_name TEXT, verification_status TEXT, finra_crd TEXT
);
CREATE TABLE connections (
  user_a_id TEXT NOT NULL,
  user_b_id TEXT NOT NULL,
  status TEXT NOT NULL,
  CHECK (user_a_id < user_b_id)
);
CREATE TABLE connection_requests (
  requester_user_id TEXT NOT NULL,
  addressee_user_id TEXT NOT NULL,
  status TEXT NOT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE TABLE trusted_connections (
  owner_user_id TEXT NOT NULL,
  trusted_user_id TEXT NOT NULL,
  status TEXT NOT NULL
);
CREATE TABLE one_location_recipient_keys (
  user_id TEXT NOT NULL,
  key_id TEXT NOT NULL,
  public_key_jwk JSONB,
  algorithm TEXT,
  status TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE vault_keys (
  user_id TEXT PRIMARY KEY,
  vault_status TEXT NOT NULL DEFAULT 'active'
    CHECK (vault_status IN ('placeholder', 'active')),
  environment_enrolled_at TIMESTAMPTZ
);
CREATE TABLE advisor_review_requests (
  owner_user_id TEXT, advisor_user_id TEXT, status TEXT, expires_at TIMESTAMPTZ
);
"""


class _Directory(OneLocationAgentService):
    """The production statement on a real connection; Firebase and ranking stubbed."""

    def __init__(self, connection: Connection) -> None:
        self._key_writer_connection = connection

    def _active_directory_user_ids(self, user_ids: list[str]) -> set[str]:
        return set(user_ids)

    def _directory_auth_profiles(self, user_ids: list[str]) -> dict[str, dict[str, str]]:
        return {}

    def _apply_kai_circle_recommendations(self, **kwargs: Any) -> list[dict[str, Any]]:
        return list(kwargs["recipients"])


@pytest.fixture
def connection() -> Iterator[Connection]:
    url = os.getenv("ONE_COMMAND_TEST_DATABASE_URL")
    if not url:
        pytest.skip("An isolated PostgreSQL database is required.")
    engine = create_engine(url)
    schema = f"connect_directory_{uuid4().hex}"
    try:
        with engine.connect() as conn:
            conn.execute(text(f'CREATE SCHEMA "{schema}"'))
            conn.execute(text(f'SET search_path TO "{schema}"'))
            conn.execute(text(_SCHEMA))
            conn.commit()
            yield conn
            conn.rollback()
            conn.execute(text(f'DROP SCHEMA "{schema}" CASCADE'))
            conn.commit()
    finally:
        engine.dispose()


def _person(
    conn: Connection,
    user_id: str,
    name: str,
    *,
    vault: str | None = "active",
    discoverable: bool | None = None,
    trusted_by_owner: bool = False,
    enrolled: bool = True,
    email: str | None = None,
    phone: str | None = None,
    phone_verified: bool = False,
) -> None:
    params = {
        "uid": user_id,
        "name": name,
        "discoverable": discoverable,
        "email": email,
        "phone": phone,
        "phone_verified": phone_verified,
    }
    conn.execute(text("INSERT INTO actor_profiles (user_id) VALUES (:uid)"), params)
    conn.execute(
        text(
            "INSERT INTO actor_identity_cache"
            " (user_id, display_name, email, phone_number, phone_verified)"
            " VALUES (:uid, :name, :email, :phone, :phone_verified)"
        ),
        params,
    )
    if discoverable is not None:
        conn.execute(
            text(
                "INSERT INTO marketplace_public_profiles (user_id, is_discoverable)"
                " VALUES (:uid, :discoverable)"
            ),
            params,
        )
    if vault is not None:
        conn.execute(
            text(
                "INSERT INTO vault_keys (user_id, vault_status, environment_enrolled_at)"
                " VALUES (:uid, :status, CASE WHEN :enrolled THEN NOW() END)"
            ),
            {"uid": user_id, "status": vault, "enrolled": enrolled},
        )
    if trusted_by_owner:
        _trusted(conn, OWNER, user_id)


def _trusted(conn: Connection, owner: str, trusted: str) -> None:
    conn.execute(
        text(
            "INSERT INTO trusted_connections (owner_user_id, trusted_user_id, status)"
            " VALUES (:owner, :trusted, 'active')"
        ),
        {"owner": owner, "trusted": trusted},
    )


def _connected(conn: Connection, other: str, status: str = "active") -> None:
    user_a, user_b = sorted((OWNER, other))
    conn.execute(
        text("INSERT INTO connections (user_a_id, user_b_id, status) VALUES (:a, :b, :status)"),
        {"a": user_a, "b": user_b, "status": status},
    )


def _requested(conn: Connection, requester: str, addressee: str, status: str = "pending") -> None:
    conn.execute(
        text(
            "INSERT INTO connection_requests (requester_user_id, addressee_user_id, status)"
            " VALUES (:requester, :addressee, :status)"
        ),
        {"requester": requester, "addressee": addressee, "status": status},
    )


@pytest.mark.parametrize("retirement", ["provider", "local", "during_lookup"])
def test_location_and_circle_reads_remove_retired_accounts_before_paging(
    connection, monkeypatch, retirement
):
    connection.execute(text("CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA public"))
    connection.execute(
        text("SELECT set_config('search_path', current_schema() || ',public', true)")
    )
    connection.execute(
        text("""
        ALTER TABLE connections ADD COLUMN id TEXT DEFAULT gen_random_uuid()::text;
        ALTER TABLE connections ADD COLUMN created_at TIMESTAMPTZ DEFAULT now();
        CREATE TABLE connection_origins (connection_id TEXT, status TEXT, origin_kind TEXT, source_ref TEXT);
        CREATE TABLE account_deletion_tombstones (user_id_hash TEXT PRIMARY KEY);
        CREATE TABLE one_location_sms_contacts (owner_user_id TEXT, contact_user_id TEXT);
        CREATE TABLE one_location_circles (
          id UUID PRIMARY KEY, owner_user_id TEXT, name TEXT, kind TEXT DEFAULT 'friends',
          status TEXT DEFAULT 'active', system_kind TEXT, is_system BOOLEAN DEFAULT FALSE,
          photo_url TEXT, metadata JSONB DEFAULT '{}', member_limit INT DEFAULT 100,
          created_at TIMESTAMPTZ DEFAULT now(), updated_at TIMESTAMPTZ DEFAULT now()
        );
        CREATE TABLE one_location_circle_memberships (
          circle_id UUID, user_id TEXT, status TEXT DEFAULT 'active', role TEXT DEFAULT 'member',
          joined_at TIMESTAMPTZ DEFAULT now(), metadata JSONB DEFAULT '{}'
        );
        CREATE TABLE one_location_circle_invite_codes (
          id UUID, circle_id UUID, code_hash TEXT, status TEXT, expires_at TIMESTAMPTZ,
          metadata JSONB, created_at TIMESTAMPTZ
        );
        CREATE TABLE one_location_circle_member_invites (
          circle_id UUID, invitee_user_id TEXT, status TEXT, expires_at TIMESTAMPTZ
        );
    """)
    )
    circle_id, invite_circle_id = str(uuid4()), str(uuid4())
    for uid, name in [
        (OWNER, "Owner"),
        ("retired", "A Retired"),
        ("active", "Z Active"),
        ("circle-only", "Y Circle Only"),
    ]:
        _person(connection, uid, name)
    for uid in ("retired", "active"):
        _connected(connection, uid)
    connection.execute(
        text(
            "INSERT INTO connection_origins SELECT id, 'active', 'direct_request', NULL FROM connections"
        )
    )
    connection.execute(
        text(
            "INSERT INTO one_location_sms_contacts VALUES (:owner, 'retired'), (:owner, 'active')"
        ),
        {"owner": OWNER},
    )
    for cid in (circle_id, invite_circle_id):
        connection.execute(
            text(
                "INSERT INTO one_location_circles (id, owner_user_id, name) VALUES (CAST(:id AS UUID), :owner, 'Friends')"
            ),
            {"id": cid, "owner": OWNER},
        )
        connection.execute(
            text(
                "INSERT INTO one_location_circle_memberships (circle_id,user_id,role) VALUES (CAST(:id AS UUID),:owner,'owner')"
            ),
            {"id": cid, "owner": OWNER},
        )
    for uid in ("retired", "active", "circle-only"):
        connection.execute(
            text(
                "INSERT INTO one_location_circle_memberships (circle_id,user_id) VALUES (CAST(:id AS UUID),:uid)"
            ),
            {"id": circle_id, "uid": uid},
        )

    def execute_many(sql, params):
        # The disposable schema owns this test's tombstone table.
        sql = sql.replace("public.account_deletion_tombstones", "account_deletion_tombstones")
        return [dict(row) for row in connection.execute(text(sql), params).mappings()]

    service = OneLocationAgentService()
    monkeypatch.setattr(service, "_execute_many", execute_many)
    monkeypatch.setattr(service, "_apply_kai_circle_recommendations", lambda **kw: kw["recipients"])
    enabled = {OWNER, "retired", "active", "circle-only"}
    retire_during_lookup = False

    def active_accounts(ids, **_):
        nonlocal retire_during_lookup
        if retire_during_lookup and "retired" in ids:
            retire_during_lookup = False
            mark_retired()
        return set(ids) & enabled

    def mark_retired():
        connection.execute(
            text("INSERT INTO account_deletion_tombstones VALUES (:hash) ON CONFLICT DO NOTHING"),
            {"hash": account_deletion_user_hash("retired")},
        )

    monkeypatch.setattr(service, "_active_directory_user_ids", active_accounts)
    monkeypatch.setattr(
        "hushh_mcp.services.one_location_circle_service.active_directory_user_ids", active_accounts
    )
    circle = OneLocationCircleService(
        db=SimpleNamespace(
            execute_raw=lambda sql, params=None: SimpleNamespace(
                data=execute_many(sql, params or {})
            ),
        )
    )
    # Negative controls prove these exact statements previously admitted the account.
    assert (
        service.list_verified_recipients_page(owner_user_id=OWNER, limit=1)["items"][0]["userId"]
        == "retired"
    )
    assert circle.get_circle(user_id=OWNER, circle_id=circle_id)["memberCount"] == 4
    if retirement == "provider":
        enabled.remove("retired")
    elif retirement == "local":
        mark_retired()
    else:
        retire_during_lookup = True
    result = service.list_verified_recipients_page(owner_user_id=OWNER, limit=1)
    assert result["items"][0]["userId"] == "circle-only"
    assert result["totalCount"] == 2 and result["hasMore"]
    assert service.list_sms_contact_ids(owner_user_id=OWNER) == ["active"]
    assert {row["userId"] for row in service.list_verified_recipients(owner_user_id=OWNER)} == {
        "active",
        "circle-only",
    }
    detail = circle.get_circle(user_id=OWNER, circle_id=circle_id)
    assert {row["userId"] for row in detail["members"]} == {OWNER, "active", "circle-only"}
    assert detail["memberCount"] == 3
    assert circle.get_circle_overview(user_id=OWNER, circle_id=circle_id)["memberCount"] == 3
    assert (
        next(row for row in circle.list_circles(user_id=OWNER) if row["id"] == circle_id)[
            "memberCount"
        ]
        == 3
    )
    page = circle.list_circle_members_page(user_id=OWNER, circle_id=circle_id, page=1, limit=2)
    assert page["totalCount"] == 3 and page["hasMore"]
    assert "retired" not in {row["userId"] for row in page["items"]}
    assert [
        row["userId"]
        for row in circle.list_eligible_direct_connections(
            actor_user_id=OWNER, circle_id=invite_circle_id
        )
    ] == ["active"]
    page = circle.list_eligible_direct_connections_page(
        actor_user_id=OWNER, circle_id=invite_circle_id, limit=1
    )
    assert page["totalCount"] == 1 and not page["hasMore"]
    assert page["items"][0]["userId"] == "active"
    from hushh_mcp.services.one_location_agent_service import OneLocationAgentError

    with pytest.raises(OneLocationAgentError) as failure:
        service._assert_location_accounts_active(OWNER, "retired")
    assert failure.value.code == "LOCATION_PEER_UNAVAILABLE"
    from hushh_mcp.services.one_location_circle_service import OneLocationCircleError

    circle._assert_circle_accounts_active([OWNER, "active"])
    for method, key in [
        (circle.create_member_invites, "invitee_user_ids"),
        (circle.add_direct_connections, "user_ids"),
    ]:
        with pytest.raises(OneLocationCircleError) as failure:
            method(actor_user_id=OWNER, circle_id=circle_id, **{key: ["retired"]})
        assert failure.value.code == "LOCATION_PEER_UNAVAILABLE"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "retirement",
    ["local", "provider", "local_during_page", "local_during_legacy", "local_during_profile"],
)
async def test_deleted_people_are_excluded_before_connections_pagination(
    connection, monkeypatch, retirement
):
    connection.execute(
        text("""
        ALTER TABLE actor_profiles ALTER COLUMN public_person_ref TYPE UUID
            USING public_person_ref::UUID;
        ALTER TABLE connections ADD COLUMN id TEXT DEFAULT gen_random_uuid()::text;
        ALTER TABLE connections ADD COLUMN created_at TIMESTAMPTZ DEFAULT now();
        CREATE TABLE connection_origins (
            connection_id TEXT, status TEXT, origin_kind TEXT, source_ref TEXT
        );
        CREATE TABLE account_deletion_tombstones (user_id_hash TEXT PRIMARY KEY);
    """)
    )
    for owner, name in [("retired", "Aardvark Person"), ("active", "Zebra Person")]:
        _person(connection, owner, name)
        _connected(connection, owner)
    retired_ref = str(uuid4())
    active_ref = str(uuid4())
    for owner, person_ref in [("retired", retired_ref), ("active", active_ref)]:
        connection.execute(
            text(
                "UPDATE actor_profiles SET public_person_ref=CAST(:ref AS UUID) WHERE user_id=:owner"
            ),
            {"ref": person_ref, "owner": owner},
        )

    def execute_many(sql, params):
        return [dict(row) for row in connection.execute(text(sql), params).mappings()]

    graph = ConnectionsService()
    monkeypatch.setattr(graph, "_execute_many", execute_many)
    profile = PersonProfileService(connections=graph, consent_db=object())
    monkeypatch.setattr(
        profile, "_execute_one", lambda sql, params: next(iter(execute_many(sql, params)), None)
    )
    provider_active = {"retired", "active"}
    retire_on_lookup = False

    def mark_deleted():
        connection.execute(
            text("INSERT INTO account_deletion_tombstones (user_id_hash) VALUES (:hash)"),
            {"hash": account_deletion_user_hash("retired")},
        )

    def active_accounts(owners, **_):
        nonlocal retire_on_lookup
        if retire_on_lookup and "retired" in owners:
            retire_on_lookup = False
            mark_deleted()
        return set(owners) & provider_active

    for service in ("connections_service", "person_profile_service"):
        monkeypatch.setattr(
            f"hushh_mcp.services.{service}.active_directory_user_ids", active_accounts
        )

    # An active control proves the same rows and pagination really were eligible.
    assert graph.list_connections_page(OWNER, limit=1)["items"][0]["userId"] == "retired"
    assert profile.get_public_profile(retired_ref)["displayName"] == "Aardvark Person"
    if retirement == "provider":
        provider_active.remove("retired")
    elif retirement == "local":
        mark_deleted()
    else:
        retire_on_lookup = True

    if retirement == "local_during_legacy":
        assert [row["userId"] for row in graph.list_connections(OWNER)] == ["active"]
    if retirement == "local_during_profile":
        with pytest.raises(PersonProfileNotFoundError):
            profile.get_public_profile(retired_ref)
    page = graph.list_connections_page(OWNER, limit=1)
    assert [row["userId"] for row in page["items"]] == ["active"]
    assert page["totalCount"] == 1
    assert page["hasMore"] is False
    assert [row["userId"] for row in graph.list_connections(OWNER)] == ["active"]
    search = graph.list_connections_page(OWNER, query="aardvark")
    assert search["items"] == [] and search["totalCount"] == 0
    assert graph.list_connections_page("unconnected")["items"] == []
    with pytest.raises(PersonProfileNotFoundError):
        profile.get_public_profile(retired_ref)
    with pytest.raises(PersonProfileNotFoundError):
        await profile.get_viewer_profile(viewer_user_id=OWNER, public_person_ref=retired_ref)
    assert profile.get_public_profile(active_ref)["displayName"] == "Zebra Person"


def test_pending_circle_invite_hides_a_retained_tombstoned_owner(connection, monkeypatch):
    """Execute the real invite projections while provider cleanup is pending."""
    from hushh_mcp.services.one_location_circle_service import OneLocationCircleError

    connection.execute(text("CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA public"))
    connection.execute(
        text("SELECT set_config('search_path', current_schema() || ',public', true)")
    )
    circle_id, invite_id = str(uuid4()), str(uuid4())
    connection.execute(
        text("""
        CREATE TABLE account_deletion_tombstones(user_id_hash text PRIMARY KEY);
        CREATE TABLE one_location_circles(id uuid PRIMARY KEY,owner_user_id text,status text,name text,kind text);
        CREATE TABLE one_location_circle_member_invites(id uuid PRIMARY KEY,circle_id uuid,
          inviter_user_id text,invitee_user_id text,status text,expires_at timestamptz,
          created_at timestamptz DEFAULT now(),responded_at timestamptz);
    """)
    )
    for user in (OWNER, "retired"):
        _person(connection, user, user.title())
    connection.execute(
        text(
            "INSERT INTO one_location_circles VALUES(CAST(:circle AS uuid),'retired','active','Family','family')"
        ),
        {"circle": circle_id},
    )
    connection.execute(
        text("""INSERT INTO one_location_circle_member_invites
        (id,circle_id,inviter_user_id,invitee_user_id,status,expires_at)
        VALUES(CAST(:invite AS uuid),CAST(:circle AS uuid),'retired',:viewer,'pending',now()+interval '1 hour')"""),
        {"invite": invite_id, "circle": circle_id, "viewer": OWNER},
    )

    def execute(sql, params=None):
        sql = sql.replace("public.account_deletion_tombstones", "account_deletion_tombstones")
        return SimpleNamespace(
            data=[dict(row) for row in connection.execute(text(sql), params or {}).mappings()]
        )

    monkeypatch.setattr(
        "hushh_mcp.services.one_location_circle_service.active_directory_user_ids",
        lambda ids, **kwargs: set(ids),
    )
    circle = OneLocationCircleService(db=SimpleNamespace(execute_raw=execute))
    assert len(circle.list_member_invites(user_id=OWNER, expire_stale=False)) == 1
    assert circle.get_member_invite(user_id=OWNER, invite_id=invite_id)["id"] == invite_id
    connection.execute(
        text("INSERT INTO account_deletion_tombstones VALUES(:hash)"),
        {"hash": account_deletion_user_hash("retired")},
    )
    assert circle.list_member_invites(user_id=OWNER, expire_stale=False) == []
    with pytest.raises(OneLocationCircleError) as missing:
        circle.get_member_invite(user_id=OWNER, invite_id=invite_id)
    assert missing.value.status_code == 404
    assert len(circle.list_member_invites(user_id=OWNER, require_complete=True)) == 1
    assert (
        connection.execute(
            text("SELECT count(*) FROM one_location_circle_member_invites")
        ).scalar_one()
        == 1
    )


@pytest.mark.asyncio
async def test_account_visibility_hints_reach_all_connected_peers_after_commit(
    connection, monkeypatch
):
    import asyncio
    import json
    from contextlib import nullcontext

    import asyncpg

    from api.consent_listener import USER_STATE_CHANNEL
    from hushh_mcp.services.connection_graph_service import (
        publish_connection_account_visibility_changes,
        publish_connection_graph_events,
    )

    for a, b, status in (
        ("a-peer", "retired", "active"),
        ("retired", "z-peer", "active"),
        ("ignored-peer", "retired", "revoked"),
        ("other-peer", "z-peer", "active"),
    ):
        _network_edge(connection, a, b, status)
    connection.commit()
    monkeypatch.setattr("db.db_client.get_db_connection", lambda: nullcontext(connection))
    dsn = os.environ["ONE_COMMAND_TEST_DATABASE_URL"].replace("postgresql+psycopg2:", "postgresql:")
    listener = await asyncpg.connect(dsn)
    messages: asyncio.Queue = asyncio.Queue()

    def capture(_conn, _pid, _channel, payload):
        messages.put_nowait(json.loads(payload))

    try:
        await listener.add_listener(USER_STATE_CHANNEL, capture)
        publish_connection_graph_events(connection, {"rollback-peer"})
        connection.rollback()
        publish_connection_account_visibility_changes({"retired"})
        assert messages.empty()
        connection.commit()
        delivered = [await asyncio.wait_for(messages.get(), timeout=2) for _ in range(2)]
        assert delivered == [
            {"type": "connection_graph_changed", "user_id": "a-peer"},
            {"type": "connection_graph_changed", "user_id": "z-peer"},
        ]
    finally:
        await listener.close()


def _network(connection: Connection):
    from hushh_mcp.services.connection_network_service import ConnectionNetworkService
    from hushh_mcp.services.connections_service import ConnectionsService

    service = ConnectionsService.__new__(ConnectionsService)
    service._transaction_connection = connection
    directory = _Directory(connection)
    network = ConnectionNetworkService(service)
    network._directory = directory
    return network


def _network_edge(connection: Connection, a: str, b: str, status: str = "active") -> None:
    a, b = sorted((a, b))
    connection.execute(
        text("INSERT INTO connections VALUES (:a, :b, :status)"), {"a": a, "b": b, "status": status}
    )


@pytest.mark.parametrize(
    "change", [None, "disconnect", "block", "disabled", "reference", "unlisted"]
)
def test_row_metadata_has_two_public_previews_and_rejects_mid_read_revocation(connection, change):
    from hushh_mcp.services.connection_row_metadata import ConnectionRowMetadata
    from hushh_mcp.services.connections_service import ConnectionsError

    network = _network(connection)
    for uid in (OWNER, "target", "mutual-a", "mutual-b", "mutual-c"):
        _person(connection, uid, f"Person {uid}")
    connection.execute(
        text("UPDATE actor_profiles SET public_person_ref = gen_random_uuid()::text")
    )
    for peer in ("mutual-a", "mutual-b", "mutual-c"):
        _network_edge(connection, OWNER, peer)
        _network_edge(connection, "target", peer)
    people = network.profiles(OWNER, ["target"])
    calls = []

    def profiles(viewer, ids):
        calls.append(ids)
        result = network.profiles(viewer, ids)
        if change == "disconnect":
            connection.execute(
                text(
                    "UPDATE connections SET status='revoked' WHERE user_a_id='mutual-b' AND user_b_id='target'"
                )
            )
        elif change == "block":
            connection.execute(
                text(
                    "INSERT INTO connection_requests VALUES ('target','mutual-b','rejected','{\"blocked_by\":\"target\"}')"
                )
            )
        elif change == "disabled":
            connection.execute(
                text(
                    "UPDATE actor_profiles SET public_profile_status='disabled' WHERE user_id='mutual-b'"
                )
            )
        elif change == "reference":
            connection.execute(
                text(
                    "UPDATE actor_profiles SET public_person_ref=gen_random_uuid()::text WHERE user_id='mutual-b'"
                )
            )
        elif change == "unlisted":
            connection.execute(
                text("UPDATE actor_profiles SET directory_listed=FALSE WHERE user_id='target'")
            )
        return result

    projection = ConnectionRowMetadata(network.connections, OWNER, people, profiles)
    assert calls == [["mutual-a", "mutual-b"]]
    if change:
        with pytest.raises(ConnectionsError) as failure:
            projection.settle()
        assert failure.value.status_code == 503
    else:
        item = projection.settle()["target"]
        assert item["relationship"] == "none"
        assert item["mutualConnectionCount"] == 3
        assert len(item["mutualConnectionPreviews"]) == 2
        assert all(
            set(peer) == {"publicPersonRef", "displayName", "photoUrl"}
            for peer in item["mutualConnectionPreviews"]
        )
        # Relationship metadata settles from the current graph, not an old read.
        connection.execute(
            text("INSERT INTO connection_requests VALUES ('target',:viewer,'pending','{}')"),
            {"viewer": OWNER},
        )
        assert projection.settle()["target"]["relationship"] == "pending_incoming"
        connection.execute(
            text("INSERT INTO connection_requests VALUES (:viewer,'target','pending','{}')"),
            {"viewer": OWNER},
        )
        assert projection.settle()["target"]["relationship"] == "pending_outgoing"
        _network_edge(connection, OWNER, "target")
        assert projection.settle()["target"]["relationship"] == "connected"


def test_directory_excludes_blocked_people_before_pagination(connection):
    _person(connection, "blocked", "Aaron Blocked")
    _person(connection, "visible", "Bella Visible")
    connection.execute(
        text(
            "INSERT INTO connection_requests VALUES (:viewer,'blocked','rejected','{\"blocked_by\":\"owner\"}')"
        ),
        {"viewer": OWNER},
    )
    result = _Directory(connection).search_directory_candidates(owner_user_id=OWNER, limit=1)
    assert [person["userId"] for person in result["items"]] == ["visible"]
    assert result["hasMore"] is False


@pytest.mark.parametrize("empty", [False, True])
def test_mutual_list_settles_target_authority_even_on_empty_pages(connection, monkeypatch, empty):
    from hushh_mcp.services import one_location_agent_service
    from hushh_mcp.services.connections_service import ConnectionsError

    network = _network(connection)
    for uid in (OWNER, "target", "peer-a", "peer-b"):
        _person(connection, uid, f"Person {uid}")
    connection.execute(text("UPDATE actor_profiles SET public_person_ref=gen_random_uuid()::text"))
    connection.execute(
        text(
            "ALTER TABLE actor_profiles ALTER COLUMN public_person_ref TYPE UUID USING public_person_ref::uuid"
        )
    )
    for peer in ("peer-a", "peer-b"):
        _network_edge(connection, OWNER, peer)
        _network_edge(connection, "target", peer)
    target_ref = str(
        connection.execute(
            text("SELECT public_person_ref FROM actor_profiles WHERE user_id='target'")
        ).scalar_one()
    )
    directory = network.directory()
    network.connections._directory_profiles = network.profiles
    monkeypatch.setattr(one_location_agent_service, "OneLocationAgentService", lambda: directory)
    # Page beyond the end still returns a current count and validates the target.
    page = 3 if empty else 1
    result = network.connections.list_mutual_connections_page(
        OWNER, person_ref=target_ref, page=page, limit=1
    )
    assert result["totalCount"] == 2
    assert len(result["items"]) == (0 if empty else 1)
    original = directory.search_directory_candidates

    def read_then_unlist(**kwargs):
        result = original(**kwargs)
        if "mutual_target_user_id" in kwargs:
            connection.execute(
                text("UPDATE actor_profiles SET directory_listed=FALSE WHERE user_id='target'")
            )
        return result

    monkeypatch.setattr(directory, "search_directory_candidates", read_then_unlist)
    with pytest.raises(ConnectionsError) as failure:
        network.connections.list_mutual_connections_page(
            OWNER, person_ref=target_ref, page=page, limit=1
        )
    assert failure.value.status_code == 503


def test_extended_network_shortest_degrees_ignore_legacy_flags_and_require_live_accounts(
    connection,
):
    network = _network(connection)
    for uid in (OWNER, "alice", "bob", "carol", "dave", "hidden", "disabled", "stranger"):
        _person(connection, uid, uid.title())
    for a, b in (
        (OWNER, "alice"),
        ("alice", "bob"),
        ("bob", "carol"),
        ("carol", "dave"),
        (OWNER, "bob"),
        ("bob", "hidden"),
        ("hidden", "stranger"),
        ("alice", "disabled"),
        ("disabled", "dave"),
    ):
        _network_edge(connection, a, b)
    _network_edge(connection, OWNER, "stranger", "revoked")
    _requested(connection, OWNER, "dave")  # pending is not a graph edge
    connection.execute(
        text("UPDATE actor_profiles SET public_profile_status='disabled' WHERE user_id='hidden'")
    )
    directory = _Directory(connection)
    directory._active_directory_user_ids = lambda ids: set(ids) - {"disabled"}
    network._directory = directory
    assert network.preference(OWNER) == {"shareConnectionList": True, "automaticDiscovery": True}
    expected = {"alice": 1, "bob": 1, "carol": 2, "dave": 3}
    assert network.degrees(OWNER) == expected
    for uid in ("bob", "carol"):
        assert network.set_preference(uid, False) == network.preference(uid)
    assert network.degrees(OWNER) == expected
    assert (
        connection.execute(
            text("SELECT COUNT(*) FROM actor_profiles WHERE connection_list_shared")
        ).scalar_one()
        == 0
    )
    # Any blocked path segment is excluded in either direction.
    connection.execute(
        text(
            "INSERT INTO connection_requests VALUES ('carol','dave','rejected', '{\"blocked_by\":\"carol\"}')"
        )
    )
    assert "dave" not in network.degrees(OWNER)


@pytest.mark.parametrize("include_suggestions", [False, True])
def test_extended_network_contains_only_exact_third_degree_people(connection, include_suggestions):
    network = _network(connection)
    for uid in (OWNER, "first", "second", "third", "fourth", "unrelated"):
        _person(connection, uid, uid.title(), email=f"{uid}@example.test")
    connection.execute(text("UPDATE actor_profiles SET public_person_ref=user_id"))
    assert network.browse(OWNER, degree=3, include_suggestions=include_suggestions)["items"] == []
    for a, b in ((OWNER, "first"), ("first", "second"), ("second", "third"), ("third", "fourth")):
        _network_edge(connection, a, b)
    _requested(connection, OWNER, "unrelated")
    result = network.browse(OWNER, degree=3, include_suggestions=include_suggestions)
    assert [(p["publicPersonRef"], p["networkDegree"]) for p in result["items"]] == [("third", 3)]
    assert set(result["items"][0]) == {
        "publicPersonRef",
        "displayName",
        "photoUrl",
        "networkDegree",
        "relationship",
        "mutualConnectionCount",
        "mutualConnectionPreview",
        "mutualConnectionPreviews",
    }
    assert network.browse(OWNER, degree=3, query="Third")["items"] == result["items"]
    for query in ("Unrelated", "First", "Fourth", "third@example.test"):
        assert network.browse(OWNER, degree=3, query=query, include_suggestions=True)["items"] == []
    _network_edge(connection, OWNER, "third")
    assert network.browse(OWNER, degree=3, include_suggestions=True)["items"] == []
    assert network.browse(OWNER, degree=1)["items"]
    assert network.browse(OWNER, degree=2)["items"]


def test_extended_network_pages_only_eligible_third_degree_people(connection):
    network = _network(connection)
    for uid in (OWNER, "first", "second"):
        _person(connection, uid, uid.title())
    _network_edge(connection, OWNER, "first")
    _network_edge(connection, "first", "second")
    expected = []
    for index in range(23):
        uid = f"third-{index:02}"
        _person(connection, uid, f"Person {index // 2:02}")
        _network_edge(connection, "second", uid)
        expected.append(uid)
    for uid in ("blocked", "unlisted", "unfinished", "disabled", "retired", "unrelated"):
        _person(
            connection, uid, f"A {uid}", vault="placeholder" if uid == "unfinished" else "active"
        )
        if uid != "unrelated":
            _network_edge(connection, "second", uid)
    connection.execute(text("UPDATE actor_profiles SET public_person_ref=user_id"))
    connection.execute(
        text("UPDATE actor_profiles SET directory_listed=FALSE WHERE user_id='unlisted'")
    )
    connection.execute(
        text("UPDATE actor_profiles SET public_profile_status='disabled' WHERE user_id='retired'")
    )
    connection.execute(
        text("""INSERT INTO connection_requests
        VALUES ('blocked','owner','rejected','{"blocked_by":"blocked"}')""")
    )
    network.directory()._active_directory_user_ids = lambda ids: set(ids) - {"disabled"}
    pages = [
        network.browse(OWNER, degree=3, include_suggestions=True, page=p, limit=5)
        for p in range(1, 6)
    ]
    assert [[p["publicPersonRef"] for p in page["items"]] for page in pages] == [
        expected[i : i + 5] for i in range(0, 23, 5)
    ]
    assert [p["hasMore"] for p in pages] == [True, True, True, True, False]
    assert all(person["networkDegree"] == 3 for page in pages for person in page["items"])
    assert network.browse(OWNER, degree=3, include_suggestions=True, page=6, limit=5)["items"] == []
    assert [
        p["publicPersonRef"] for p in network.browse(OWNER, degree=3, query="Person 11")["items"]
    ] == ["third-22"]


@pytest.mark.parametrize(
    "change",
    [
        None,
        "block",
        "sharing",
        "unlist",
        "enrollment",
        "connect",
        "mutual",
        "mutual-hidden",
        "retire",
    ],
)
def test_extended_network_rechecks_paths_after_provider_reads(connection, monkeypatch, change):
    from hushh_mcp.services.connections_service import ConnectionsError

    network = _network(connection)
    for uid in (OWNER, "first", "second", "third", "new-mutual"):
        _person(connection, uid, uid.title())
    connection.execute(text("UPDATE actor_profiles SET public_person_ref=user_id"))
    for a, b in ((OWNER, "first"), ("first", "second"), ("second", "third")):
        _network_edge(connection, a, b)
    if change == "mutual-hidden":
        for uid in ("a-hidden", "b-hidden"):
            _person(connection, uid, uid.title())
            _network_edge(connection, OWNER, uid)
            _network_edge(connection, uid, "third")
        connection.execute(
            text(
                "UPDATE actor_profiles SET public_profile_status='disabled' WHERE user_id IN ('a-hidden', 'b-hidden')"
            )
        )
    original = network.directory().search_directory_candidates

    def read_then_change(**kwargs):
        result = original(**kwargs)
        if "network_user_ids" in kwargs:
            if change == "block":
                connection.execute(
                    text("""INSERT INTO connection_requests
                    VALUES ('second','third','rejected','{"blocked_by":"second"}')""")
                )
            elif change == "sharing":
                network.set_preference("second", False)
            elif change == "unlist":
                connection.execute(
                    text("UPDATE actor_profiles SET directory_listed=FALSE WHERE user_id='second'")
                )
            elif change == "enrollment":
                connection.execute(
                    text(
                        "UPDATE vault_keys SET environment_enrolled_at=NULL WHERE user_id='second'"
                    )
                )
            elif change == "connect":
                _network_edge(connection, OWNER, "third")
            elif change in ("mutual", "mutual-hidden"):
                _network_edge(connection, OWNER, "new-mutual")
                _network_edge(connection, "new-mutual", "third")
            elif change == "retire":
                connection.execute(
                    text(
                        "UPDATE actor_profiles SET public_profile_status='disabled' WHERE user_id='third'"
                    )
                )
        return result

    monkeypatch.setattr(network.directory(), "search_directory_candidates", read_then_change)
    if change and change != "sharing":
        with pytest.raises(ConnectionsError) as failure:
            network.browse(OWNER, degree=3, include_suggestions=True)
        assert failure.value.status_code == 503
    else:
        assert [
            p["publicPersonRef"]
            for p in network.browse(OWNER, degree=3, include_suggestions=True)["items"]
        ] == ["third"]


def test_network_cycles_do_not_extend_degrees_or_include_viewer(connection):
    network = _network(connection)
    for uid in (OWNER, "a", "b", "c", "d"):
        _person(connection, uid, f"Person {uid}")
    for a, b in ((OWNER, "a"), ("a", "b"), ("b", "c"), ("c", "a"), ("c", "d")):
        _network_edge(connection, a, b)
    assert network.degrees(OWNER) == {"a": 1, "b": 2, "c": 2, "d": 3}


def test_network_directory_filter_applies_before_pagination(connection):
    ids = []
    for index in range(125):
        uid = f"network-{index:03}"
        _person(connection, uid, f"Network {index:03}")
        ids.append(uid)
    _person(connection, "stranger", "A Stranger")
    directory = _Directory(connection)
    result = directory.search_directory_candidates(
        owner_user_id=OWNER, network_user_ids=ids, page=2, limit=20
    )
    assert [p["userId"] for p in result["items"]] == ids[20:40]
    assert result["hasMore"] is True
    assert (
        directory.search_directory_candidates(owner_user_id=OWNER, network_user_ids=[], limit=20)[
            "items"
        ]
        == []
    )


@pytest.mark.parametrize("relationship", ["none", "pending", "revoked", "blocked"])
def test_connection_list_requires_an_accepted_unblocked_relationship(connection, relationship):
    from hushh_mcp.services.connections_service import ConnectionsError

    network = _network(connection)
    for uid in (OWNER, "target", "peer"):
        _person(connection, uid, f"Person {uid}")
    connection.execute(
        text("""
        ALTER TABLE actor_profiles ALTER COLUMN public_person_ref TYPE UUID
          USING public_person_ref::uuid;
        UPDATE actor_profiles SET public_person_ref = gen_random_uuid();
        """)
    )
    target_ref = str(
        connection.execute(
            text("SELECT public_person_ref FROM actor_profiles WHERE user_id = 'target'")
        ).scalar_one()
    )
    _network_edge(connection, "target", "peer")
    if relationship == "pending":
        _requested(connection, OWNER, "target")
    elif relationship == "revoked":
        _network_edge(connection, OWNER, "target", "revoked")
    elif relationship == "blocked":
        _network_edge(connection, OWNER, "target")
        connection.execute(
            text("""INSERT INTO connection_requests VALUES
              (:viewer, 'target', 'rejected', '{"blocked_by":"viewer"}')"""),
            {"viewer": OWNER},
        )

    assert network.can_browse(OWNER, "target") is False
    with pytest.raises(ConnectionsError) as caught:
        network.browse(OWNER, person_ref=target_ref)
    assert caught.value.status_code == 404
    if relationship != "blocked":
        summary = network.summary(OWNER, target_ref)
        assert summary["canBrowseConnections"] is False
        assert summary["visibleConnectionCount"] is None


@pytest.mark.parametrize(
    "change", ["opt_out", "disconnect", "block", "peer_disconnect", "peer_block"]
)
@pytest.mark.parametrize("operation", ["browse", "summary"])
def test_shared_network_rechecks_permission_after_directory_work(connection, change, operation):
    from hushh_mcp.services.connections_service import ConnectionsError

    network = _network(connection)
    for uid in (OWNER, "target", "peer"):
        _person(connection, uid, f"Person {uid}")
    connection.execute(
        text(
            "ALTER TABLE actor_profiles ALTER COLUMN public_person_ref TYPE UUID USING public_person_ref::uuid"
        )
    )
    target_ref = str(uuid4())
    connection.execute(
        text(
            "UPDATE actor_profiles SET public_person_ref = CAST(:ref AS UUID) WHERE user_id='target'"
        ),
        {"ref": target_ref},
    )
    connection.execute(
        text(
            "UPDATE actor_profiles SET public_person_ref = gen_random_uuid() WHERE public_person_ref IS NULL"
        )
    )
    _network_edge(connection, OWNER, "target")
    _network_edge(connection, "target", "peer")
    assert network.preference("target")["automaticDiscovery"] is True
    # Accepted connections see the count and list with the default-false preference.
    assert network.summary(OWNER, target_ref)["canBrowseConnections"] is True
    page = network.browse(OWNER, person_ref=target_ref)
    assert len(page["items"]) == 1
    assert page["items"][0]["networkDegree"] == 2
    assert network.summary(OWNER, target_ref)["visibleConnectionCount"] == len(page["items"])
    assert set(page["items"][0]) == {
        "publicPersonRef",
        "displayName",
        "photoUrl",
        "networkDegree",
        "relationship",
        "mutualConnectionCount",
        "mutualConnectionPreview",
        "mutualConnectionPreviews",
    }
    network.set_preference("target", True)
    original = network.directory().search_directory_candidates

    def read_then_revoke(**kwargs):
        result = original(**kwargs)
        if "network_user_ids" in kwargs or kwargs.get("candidate_user_ids") == ["peer"]:
            if change == "opt_out":
                network.set_preference("target", False)
            elif change in ("disconnect", "peer_disconnect"):
                a, b = sorted((OWNER if change == "disconnect" else "peer", "target"))
                connection.execute(
                    text(
                        "UPDATE connections SET status='revoked' WHERE user_a_id=:a AND user_b_id=:b"
                    ),
                    {"a": a, "b": b},
                )
            else:
                a, b = (OWNER, "target") if change == "block" else ("peer", "target")
                connection.execute(
                    text(
                        "INSERT INTO connection_requests VALUES (:a,:b,'rejected','{\"blocked_by\":\"test\"}')"
                    ),
                    {"a": a, "b": b},
                )
        return result

    network.directory().search_directory_candidates = read_then_revoke
    if change == "opt_out":
        if operation == "summary":
            summary = network.summary(OWNER, target_ref)
            assert summary["canBrowseConnections"] is True
            assert summary["visibleConnectionCount"] == 1
        else:
            assert len(network.browse(OWNER, person_ref=target_ref)["items"]) == 1
        return

    if operation == "summary" and change in ("peer_disconnect", "peer_block"):
        summary = network.summary(OWNER, target_ref)
        assert summary["canBrowseConnections"] is True
        assert summary["visibleConnectionCount"] == 0
        return

    with pytest.raises(ConnectionsError) as caught:
        if operation == "summary":
            network.summary(OWNER, target_ref)
        else:
            network.browse(OWNER, person_ref=target_ref)
    assert caught.value.status_code in (404, 503)


def test_shared_network_summary_counts_only_browsable_profiles(connection):
    network = _network(connection)
    for uid in (OWNER, "target", "visible", "disabled", "hidden", "blocked"):
        _person(connection, uid, f"Person {uid}")
    connection.execute(
        text("""
        ALTER TABLE actor_profiles ALTER COLUMN public_person_ref TYPE UUID
          USING public_person_ref::uuid;
        UPDATE actor_profiles SET public_person_ref = gen_random_uuid();
        UPDATE actor_profiles SET public_profile_status = 'disabled' WHERE user_id = 'disabled';
        UPDATE actor_profiles SET directory_listed = FALSE WHERE user_id = 'hidden';
        """)
    )
    target_ref = str(
        connection.execute(
            text("SELECT public_person_ref FROM actor_profiles WHERE user_id = 'target'")
        ).scalar_one()
    )
    _network_edge(connection, OWNER, "target")
    for peer in ("visible", "disabled", "hidden", "blocked"):
        _network_edge(connection, "target", peer)
    connection.execute(
        text(
            "INSERT INTO connection_requests VALUES "
            "(:viewer, 'blocked', 'rejected', '{\"blocked_by\":\"viewer\"}')"
        ),
        {"viewer": OWNER},
    )
    network.set_preference("target", True)

    page = network.browse(OWNER, person_ref=target_ref)
    assert [item["displayName"] for item in page["items"]] == ["Person visible"]
    assert network.summary(OWNER, target_ref)["visibleConnectionCount"] == 1

    _network_edge(connection, OWNER, "visible")
    assert network.browse(OWNER, person_ref=target_ref)["items"][0]["relationship"] == "connected"
    assert network.summary(OWNER, target_ref)["visibleConnectionCount"] == 1


def test_network_summary_previews_two_mutuals_and_keeps_the_first_as_the_single_preview(connection):
    network = _network(connection)
    for uid in (OWNER, "target", "mutual_a", "mutual_b", "mutual_c"):
        _person(connection, uid, f"Person {uid}")
    connection.execute(
        text("""
        ALTER TABLE actor_profiles ALTER COLUMN public_person_ref TYPE UUID
          USING public_person_ref::uuid;
        UPDATE actor_profiles SET public_person_ref = gen_random_uuid();
        """)
    )
    target_ref = str(
        connection.execute(
            text("SELECT public_person_ref FROM actor_profiles WHERE user_id = 'target'")
        ).scalar_one()
    )
    for peer in ("mutual_a", "mutual_b", "mutual_c"):
        _network_edge(connection, OWNER, peer)
        _network_edge(connection, peer, "target")

    summary = network.summary(OWNER, target_ref)

    assert summary["mutualConnectionCount"] == 3
    assert [item["displayName"] for item in summary["mutualConnectionPreviews"]] == [
        "Person mutual_a",
        "Person mutual_b",
    ]
    assert summary["mutualConnectionPreview"] == summary["mutualConnectionPreviews"][0]


def test_shared_network_display_cap_preserves_pagination(connection):
    network = _network(connection)
    _person(connection, OWNER, "Viewer")
    _person(connection, "target", "Target")
    connection.execute(
        text("""
        ALTER TABLE actor_profiles ALTER COLUMN public_person_ref TYPE UUID
          USING public_person_ref::uuid;
        UPDATE actor_profiles SET public_person_ref = gen_random_uuid();
        INSERT INTO actor_profiles (user_id, public_person_ref, directory_listed)
          SELECT 'member-' || n, gen_random_uuid(), TRUE FROM generate_series(1, 502) n;
        INSERT INTO actor_identity_cache (user_id, display_name)
          SELECT user_id, 'Member ' || lpad(substr(user_id, 8), 4, '0')
          FROM actor_profiles WHERE user_id LIKE 'member-%';
        INSERT INTO connections (user_a_id, user_b_id, status)
          SELECT user_id, 'target', 'active'
          FROM actor_profiles WHERE user_id LIKE 'member-%';
        """)
    )
    target_ref = str(
        connection.execute(
            text("SELECT public_person_ref FROM actor_profiles WHERE user_id = 'target'")
        ).scalar_one()
    )
    _network_edge(connection, OWNER, "target")
    network.set_preference("target", True)

    assert network.summary(OWNER, target_ref)["visibleConnectionCount"] == 501
    page = network.browse(OWNER, person_ref=target_ref, page=11, limit=50)
    assert [item["displayName"] for item in page["items"]] == ["Member 0501", "Member 0502"]
    assert page["hasMore"] is False


def test_network_budget_refuses_partial_or_invented_degrees(connection, monkeypatch):
    from hushh_mcp.services.connections_service import ConnectionsError

    network = _network(connection)
    for uid in (OWNER, "a", "b", "c"):
        _person(connection, uid, f"Person {uid}")
    for uid in ("a", "b", "c"):
        _network_edge(connection, OWNER, uid)
    monkeypatch.setattr("hushh_mcp.services.connection_network_service.MAX_NETWORK_NODES", 2)
    with pytest.raises(ConnectionsError) as caught:
        network.degrees(OWNER)
    assert caught.value.status_code == 503


@pytest.mark.parametrize(
    "change",
    ["disconnect", "block", "disable", "preview_disconnect", "preview_disable", "unlisted"],
)
def test_network_summary_rechecks_authority_after_preview_read(connection, change):
    from hushh_mcp.services.connections_service import ConnectionsError

    network = _network(connection)
    for uid in (OWNER, "target", "preview"):
        _person(connection, uid, f"Person {uid}")
    connection.execute(
        text(
            "ALTER TABLE actor_profiles ALTER COLUMN public_person_ref TYPE UUID USING public_person_ref::uuid"
        )
    )
    connection.execute(text("UPDATE actor_profiles SET public_person_ref=gen_random_uuid()"))
    target_ref = str(
        connection.execute(
            text("SELECT public_person_ref FROM actor_profiles WHERE user_id='target'")
        ).scalar_one()
    )
    if change != "unlisted":
        for a, b in ((OWNER, "target"), (OWNER, "preview"), ("preview", "target")):
            _network_edge(connection, a, b)
    assert network.summary(OWNER, target_ref)["networkDegree"] == (
        None if change == "unlisted" else 1
    )
    original = network.profiles

    def read_then_revoke(viewer, ids):
        people = original(viewer, ids)
        if change == "unlisted" and ids == ["target"]:
            connection.execute(
                text("UPDATE actor_profiles SET directory_listed=FALSE WHERE user_id='target'")
            )
        if ids == ["preview"]:
            if change == "block":
                connection.execute(
                    text(
                        "INSERT INTO connection_requests VALUES (:owner,'target','rejected','{\"blocked_by\":\"target\"}')"
                    ),
                    {"owner": OWNER},
                )
            elif change in ("disable", "preview_disable"):
                connection.execute(
                    text(
                        "UPDATE actor_profiles SET public_profile_status='disabled' WHERE user_id=:uid"
                    ),
                    {"uid": "target" if change == "disable" else "preview"},
                )
            else:
                a, b = sorted((OWNER if change == "disconnect" else "preview", "target"))
                connection.execute(
                    text(
                        "UPDATE connections SET status='revoked' WHERE user_a_id=:a AND user_b_id=:b"
                    ),
                    {"a": a, "b": b},
                )
        return people

    network.profiles = read_then_revoke
    with pytest.raises(ConnectionsError) as caught:
        network.summary(OWNER, target_ref)
    assert caught.value.status_code in (404, 503)


def test_final_network_qualification_enforces_edge_budget_on_unexpanded_leaves(
    connection, monkeypatch
):
    from hushh_mcp.services.connections_service import ConnectionsError

    network = _network(connection)
    ids = [OWNER, "a", "b", "c", "d"]
    for uid in ids:
        _person(connection, uid, f"Person {uid}")
    for a, b in ((OWNER, "a"), ("a", "b"), ("b", "c"), ("b", "d"), ("c", "d")):
        _network_edge(connection, a, b)
    # Five undirected edges become nine eligible directed edges. Qualification
    # must refuse an overflow instead of returning paths from a truncated graph.
    network._admitted = ids
    monkeypatch.setattr("hushh_mcp.services.connection_network_service.MAX_NETWORK_EDGES", 8)
    with pytest.raises(ConnectionsError) as caught:
        network.qualify_degrees(OWNER, ["c", "d"])
    assert caught.value.status_code == 503


def test_mutual_directory_pages_all_eligible_shared_peers_on_postgres(
    connection: Connection,
) -> None:
    _person(connection, OWNER, "Viewer")
    _person(connection, "target", "Target")
    for index in range(25):
        uid = f"peer-{index:02}"
        _person(connection, uid, f"Mutual {index:02}", vault=None)
        _connected(connection, uid)
        a, b = sorted(("target", uid))
        connection.execute(
            text("INSERT INTO connections VALUES (:a, :b, 'active')"), {"a": a, "b": b}
        )
    _person(connection, "stranger", "A Stranger")
    _person(connection, "revoked", "A Revoked")
    _connected(connection, "revoked")
    connection.execute(text("INSERT INTO connections VALUES ('revoked', 'target', 'revoked')"))
    connection.execute(
        text("UPDATE actor_profiles SET public_profile_status='inactive' WHERE user_id='peer-00'")
    )
    connection.execute(
        text("UPDATE actor_profiles SET directory_listed=FALSE WHERE user_id='peer-03'")
    )
    connection.execute(
        text(
            "INSERT INTO connection_requests VALUES ('peer-01', 'target', 'rejected', '{\"blocked_by\":\"target\"}')"
        )
    )

    class ActiveDirectory(_Directory):
        def _active_directory_user_ids(self, user_ids: list[str]) -> set[str]:
            return set(user_ids) - {"peer-02"}

    service = ActiveDirectory(connection)
    first = service.search_directory_candidates(
        owner_user_id=OWNER, mutual_target_user_id="target", limit=20
    )
    last = service.search_directory_candidates(
        owner_user_id=OWNER, mutual_target_user_id="target", limit=20, page=2
    )
    assert len(first["items"]) == 20
    assert first["hasMore"] is True
    assert last["hasMore"] is False
    assert [person["userId"] for person in first["items"] + last["items"]] == [
        f"peer-{index:02}" for index in range(3, 25)
    ]
    # Negative control: the discovery directory (excluding already-connected peers)
    # includes the unrelated stranger.
    assert any(
        person["userId"] == "stranger"
        for person in service.search_directory_candidates(
            owner_user_id=OWNER,
            exclude_network_user_ids=[*(f"peer-{index:02}" for index in range(25)), "revoked"],
            limit=50,
        )["items"]
    )


def test_directory_hides_only_strangers_without_an_active_vault_on_postgres(
    connection: Connection,
) -> None:
    _person(connection, OWNER, "Owen Owner")
    _person(connection, "active", "Alex Active")
    # Strangers who never finished sign-up.
    _person(connection, "placeholder", "Pat Placeholder", vault="placeholder")
    _person(connection, "no-vault", "Nora Novault", vault=None)
    # A resolved relationship is history, not a relationship.
    _person(connection, "revoked", "Rita Revoked", vault=None)
    _connected(connection, "revoked", status="revoked")
    _person(connection, "rejected", "Reed Rejected", vault=None)
    _requested(connection, OWNER, "rejected", status="rejected")
    # People the viewer already has a relationship with, none holding a vault.
    _person(connection, "connected", "Cora Connected", vault=None)
    _connected(connection, "connected")
    _person(connection, "asked-them", "Olly Outgoing", vault=None)
    _requested(connection, OWNER, "asked-them")
    _person(connection, "asked-me", "Ivy Incoming", vault="placeholder")
    _requested(connection, "asked-me", OWNER)
    _person(connection, "trusted-no-vault", "Tess Trusted", vault=None, trusted_by_owner=True)
    _person(connection, "trusts-me", "Uma Reverse", vault=None)
    _trusted(connection, "trusts-me", OWNER)
    # A marketplace opt-out is not a request to leave the Connect directory, so
    # it hides nobody by name -- stranger, connected, trusted or otherwise. It
    # only keeps a person out of email and phone lookups (tested below).
    _person(connection, "opted-out", "Olive Optout", discoverable=False)
    _person(connection, "trusted-hidden", "Hana Hidden", discoverable=False, trusted_by_owner=True)
    _person(connection, "connected-hidden", "Cody Hidden", discoverable=False)
    _connected(connection, "connected-hidden")
    _person(connection, "revoked-hidden", "Rhea Hidden", discoverable=False)
    _connected(connection, "revoked-hidden", status="revoked")
    _person(connection, "asked-hidden", "Asa Hidden", discoverable=False, vault="active")
    _requested(connection, OWNER, "asked-hidden")
    service = _Directory(connection)

    listed = service.search_directory_candidates(
        owner_user_id=OWNER, limit=50, rotation_seed="vault-gate"
    )

    listed_ids = [item["userId"] for item in listed["items"]]
    relationship_ids = {
        "asked-hidden",
        "connected-hidden",
        "connected",
        "trusted-hidden",
        "asked-me",
        "asked-them",
        "trusted-no-vault",
        "trusts-me",
    }
    stranger_ids = {"active", "opted-out", "revoked-hidden"}
    assert len(listed_ids) == 11
    assert set(listed_ids[: len(relationship_ids)]) == relationship_ids
    assert set(listed_ids[len(relationship_ids) :]) == stranger_ids
    assert listed["hasMore"] is False
    # The single-person lookup behind person context, the scope catalog and
    # scope-bearing requests is the same statement, so it answers the same way.
    visible = {
        uid
        for uid in (
            "active",
            "placeholder",
            "no-vault",
            "revoked",
            "rejected",
            "connected",
            "asked-them",
            "asked-me",
            "opted-out",
            "connected-hidden",
            "revoked-hidden",
            "asked-hidden",
        )
        if service.is_directory_candidate(owner_user_id=OWNER, candidate_user_id=uid)
    }
    assert visible == {
        "active",
        "connected",
        "asked-them",
        "asked-me",
        "opted-out",
        "connected-hidden",
        "revoked-hidden",
        "asked-hidden",
    }


def test_a_vault_copied_from_another_environment_does_not_list_a_stranger(
    connection: Connection,
) -> None:
    """Dev began as a UAT copy (2026-07-10), production as a UAT restore (2026-07-28).

    Their active vaults look like real sign-ups; only a first unlock in THIS
    environment stamps ``environment_enrolled_at``. People the viewer already
    knows stay listed either way.
    """
    _person(connection, OWNER, "Owen Owner")
    _person(connection, "used-here", "Una Usedhere")
    _person(connection, "copied-in", "Cole Copied", enrolled=False)
    _person(connection, "copied-friend", "Faye Friend", enrolled=False)
    _connected(connection, "copied-friend")
    service = _Directory(connection)

    listed = service.search_directory_candidates(owner_user_id=OWNER, limit=50)

    assert {item["userId"] for item in listed["items"]} == {"used-here", "copied-friend"}
    assert not service.is_directory_candidate(owner_user_id=OWNER, candidate_user_id="copied-in")
    # The first unlock here makes them discoverable with no other change.
    connection.execute(
        text("UPDATE vault_keys SET environment_enrolled_at = NOW() WHERE user_id = 'copied-in'")
    )
    assert service.is_directory_candidate(owner_user_id=OWNER, candidate_user_id="copied-in")


@pytest.mark.parametrize("query", ["", "member"])
def test_directory_pages_stay_full_with_no_vault_rows_interleaved_on_postgres(
    connection: Connection, query: str
) -> None:
    """Negative control for placement: filtered after LIMIT, pages would come
    back short or carry unfinished sign-ups, and ``hasMore`` would lie."""
    _person(connection, OWNER, "Owen Owner")
    expected: list[str] = []
    # 230 people A-Z; every other one never finished sign-up, alternating
    # between no vault row and a placeholder row. Spans three 100-row scans.
    for index in range(230):
        uid = f"member-{index:03}"
        if index % 2 == 0:
            _person(connection, uid, f"Member {index:03}")
            expected.append(uid)
        else:
            _person(
                connection,
                uid,
                f"Member {index:03}",
                vault=None if index % 4 == 1 else "placeholder",
            )
    service = _Directory(connection)

    assert len(expected) == 115
    expected_set = set(expected)
    if query == "":
        slate_a = service.search_directory_candidates(
            owner_user_id=OWNER, query="", page=1, limit=20, rotation_seed="slate-a"
        )
        slate_b = service.search_directory_candidates(
            owner_user_id=OWNER, query="", page=1, limit=20, rotation_seed="slate-b"
        )
        beyond = service.search_directory_candidates(
            owner_user_id=OWNER, query="", page=2, limit=20, rotation_seed="slate-a"
        )
        ids_a = [item["userId"] for item in slate_a["items"]]
        ids_b = [item["userId"] for item in slate_b["items"]]
        assert len(ids_a) == 15
        assert slate_a["hasMore"] is False
        assert set(ids_a) <= expected_set
        assert set(ids_b) <= expected_set
        assert ids_a != ids_b
        assert any(int(uid.rsplit("-", 1)[1]) >= 100 for uid in ids_a + ids_b)
        assert beyond["items"] == [] and beyond["hasMore"] is False
    else:
        seen: list[str] = []
        pages: list[tuple[int, bool]] = []
        for page in range(1, 5):
            result = service.search_directory_candidates(
                owner_user_id=OWNER,
                query=query,
                page=page,
                limit=10,
                rotation_seed="search-cap",
            )
            seen.extend(item["userId"] for item in result["items"])
            pages.append((len(result["items"]), result["hasMore"]))
            if not result["hasMore"]:
                break
        assert pages == [(10, True), (10, False)]
        assert len(set(seen)) == 20
        assert set(seen) <= expected_set
        beyond = service.search_directory_candidates(
            owner_user_id=OWNER,
            query=query,
            page=3,
            limit=10,
            rotation_seed="search-cap",
        )
        assert beyond["items"] == [] and beyond["hasMore"] is False


def test_mutuals_use_active_edges_in_both_directions_and_exclude_blocks(connection):
    from hushh_mcp.services.connection_mutuals import MUTUAL_CONNECTIONS_SQL

    edges = [
        ("a-peer", "owner", "active"),
        ("owner", "z-peer", "active"),
        ("a-peer", "candidate", "active"),
        ("candidate", "z-peer", "active"),
        ("candidate", "revoked-peer", "active"),
        ("owner", "revoked-peer", "revoked"),
        ("a-peer", "outside-page", "active"),
    ]
    for a, b, status in edges:
        connection.execute(
            text("INSERT INTO connections VALUES (:a, :b, :status)"),
            {"a": a, "b": b, "status": status},
        )
    params = {"user_id": "owner", "page_user_ids": ["candidate", "a-peer", "owner", "zero"]}
    rows = connection.execute(text(MUTUAL_CONNECTIONS_SQL), params).mappings().all()
    assert [dict(row) for row in rows] == [
        {"candidate_id": "candidate", "mutual_count": 2, "preview_user_id": "a-peer"}
    ]
    connection.execute(
        text(
            "INSERT INTO connection_requests VALUES ('candidate', 'a-peer', 'rejected', CAST(:metadata AS JSONB))"
        ),
        {"metadata": '{"blocked_by":"a-peer"}'},
    )
    rows = connection.execute(text(MUTUAL_CONNECTIONS_SQL), params).mappings().all()
    assert [dict(row) for row in rows] == [
        {"candidate_id": "candidate", "mutual_count": 1, "preview_user_id": "z-peer"}
    ]
    connection.execute(
        text(
            "UPDATE connections SET status='revoked' WHERE user_a_id='owner' AND user_b_id='z-peer'"
        )
    )
    assert connection.execute(text(MUTUAL_CONNECTIONS_SQL), params).mappings().all() == []


@pytest.mark.parametrize(
    ("viewer_status", "candidate_status", "expected_count"),
    [
        (None, "active", 0),
        ("active", None, 0),
        ("revoked", "active", 0),
        ("active", "revoked", 0),
        ("active", "active", 1),
    ],
)
def test_mutual_requires_both_active_connections(
    connection, viewer_status, candidate_status, expected_count
):
    from hushh_mcp.services.connection_mutuals import MUTUAL_CONNECTIONS_SQL

    for person, status in [("owner", viewer_status), ("candidate", candidate_status)]:
        if status is not None:
            connection.execute(
                text("INSERT INTO connections VALUES (:person, 'peer', :status)"),
                {"person": person, "status": status},
            )
        else:
            connection.execute(
                text(
                    "INSERT INTO connection_requests VALUES (:person, 'peer', 'pending', '{}'::jsonb)"
                ),
                {"person": person},
            )
    rows = (
        connection.execute(
            text(MUTUAL_CONNECTIONS_SQL),
            {"user_id": "owner", "page_user_ids": ["candidate"]},
        )
        .mappings()
        .all()
    )
    assert sum(row["mutual_count"] for row in rows) == expected_count
    if expected_count:
        assert rows[0]["preview_user_id"] == "peer"


def test_bounded_directory_profile_lookup_keeps_visibility_and_empty_list_boundary(connection):
    _person(connection, OWNER, "Owner")
    _person(connection, "visible", "Visible Peer")
    _person(connection, "hidden", "Hidden Peer", discoverable=False)
    _person(connection, "outside", "Outside Selection")
    service = _Directory(connection)
    result = service.search_directory_candidates(
        owner_user_id=OWNER,
        candidate_user_ids=["visible", "hidden"],
        limit=50,
    )
    # Names are not gated by the marketplace flag; the lookup stays bounded to
    # the ids asked for.
    assert [item["userId"] for item in result["items"]] == ["hidden", "visible"]
    assert (
        service.search_directory_candidates(owner_user_id=OWNER, candidate_user_ids=[])["items"]
        == []
    )


def test_typed_directory_search_matches_spacing_variants_before_paging(connection, monkeypatch):
    names = ["Sharu Khan", "Sharukhan", "Sharu  Khan", "SHARUKHAN", "Sharu\u00a0Khan"]
    for index, name in enumerate(names):
        _person(connection, f"match-{index}", name)
    _person(connection, "contact-only", "Other Person", email="sharukhan@example.test")
    _person(connection, "unlisted", "Sharukhan", vault=None)
    _person(connection, "recovered", "")
    service = _Directory(connection)
    monkeypatch.setattr(
        service,
        "_directory_auth_profiles",
        lambda ids: (
            {"recovered": {"display_name": "Sharu Khan", "photo_url": None}}
            if "recovered" in ids
            else {}
        ),
    )

    previous_ids = None
    for query in ("Sharu", "Sharu K", "Sharu Khan", "Sharukhan", "SHARUKHA", "  Sharu\t Khan  "):
        ids = []
        for page in range(1, 4):
            result = service.search_directory_candidates(
                owner_user_id=OWNER, query=query, typed_search=True, page=page, limit=2
            )
            assert result["hasMore"] == (page < 3)
            ids.extend(row["userId"] for row in result["items"])
        assert len(ids) == 6
        assert set(ids) == {*(f"match-{index}" for index in range(5)), "recovered"}
        if previous_ids is not None:
            assert ids == previous_ids
        previous_ids = ids


def test_typed_directory_search_uses_literal_short_name_matches_and_explicit_contacts(
    connection, monkeypatch
):
    from hushh_mcp.services import one_location_agent_service
    from hushh_mcp.services.connections_service import _default_directory_search

    _person(connection, "prefix", "Neelesh Meena")
    _person(connection, "substring", "Dinesh Kumar")
    _person(connection, "joined-only", "John Ellis")
    _person(
        connection,
        "contact-only",
        "Other Person",
        email="ne@example.test",
        phone="+14155550100",
        phone_verified=True,
    )
    _person(
        connection, "private-contact", "Hidden Person", email="ne@example.test", discoverable=False
    )
    service = _Directory(connection)

    def search(query):
        return service.search_directory_candidates(
            owner_user_id=OWNER, query=query, typed_search=True
        )

    assert [row["userId"] for row in search("NE")["items"]] == ["prefix", "substring"]
    # 1-char query never leaks unconnected strangers, while matching connected peers.
    assert search("n")["items"] == []
    _person(connection, "friend-n", "Neha Friend")
    _connected(connection, "friend-n")
    assert [row["userId"] for row in search("n")["items"]] == ["friend-n"]
    assert [row["userId"] for row in search("ne@")["items"]] == ["contact-only"]
    assert [row["userId"] for row in search("415 555")["items"]] == ["contact-only"]
    assert search("%")["items"] == []

    monkeypatch.setattr(one_location_agent_service, "OneLocationAgentService", lambda: service)

    def search_connect(query, *, typed_search=True, **kwargs):
        return _default_directory_search(
            OWNER, query=query, page=1, limit=20, typed_search=typed_search, **kwargs
        )["items"]

    for query in ("+1 (415) 555-0100", "14155550100", "4155550100", "415 555", "415"):
        assert search_connect(query) == []
        assert search_connect(query, typed_search=False) == []
        assert search_connect(query, mail_only=True) == []
    assert {row["userId"] for row in search_connect("NE", name_only=True)} == {
        "friend-n",
        "prefix",
        "substring",
    }
    assert [row["userId"] for row in search_connect("ne@")] == ["contact-only"]
    assert [row["userId"] for row in search_connect("ne", mail_only=True)] == ["contact-only"]


def test_directory_email_typeahead_ranks_names_and_pages_contact_matches(connection, monkeypatch):
    email = "mailbox.alias+tag@example.test"
    _person(connection, OWNER, "Owner", email=email)
    _person(connection, "target", "Zoe Peer", email=email)
    _person(connection, "second", "Aaron Peer", email="mailbox.other@example.test")
    _person(connection, "name", "Mailbox Person", email="unrelated@elsewhere.test")
    _person(connection, "hidden", "Hidden Peer", email=email, discoverable=False)
    _person(connection, "unfinished", "Unfinished Peer", email=email, vault=None)
    _person(connection, "disabled", "Disabled Peer", email=email)
    service = _Directory(connection)
    monkeypatch.setattr(service, "_active_directory_user_ids", lambda ids: set(ids) - {"disabled"})

    for length in range(1, len(email) + 1):
        result = service.search_directory_candidates(
            owner_user_id=OWNER, query=email[:length], rotation_seed="email-seed"
        )
        ids = [item["userId"] for item in result["items"]]
        if length == 1:
            assert ids == []
        else:
            assert "target" in ids, email[:length]
        assert not {OWNER, "hidden", "unfinished", "disabled"}.intersection(ids)
        assert all("phoneNumber" not in item and not item.get("email") for item in result["items"])

    for query in ("MAILBOX.ALIAS@", "  ALIAS+TAG@EXAMPLE  ", "@example.test"):
        result = service.search_directory_candidates(
            owner_user_id=OWNER, query=query, rotation_seed="email-seed"
        )
        if query == "MAILBOX.ALIAS@":
            assert [item["userId"] for item in result["items"]] == []
        elif query == "@example.test":
            assert {item["userId"] for item in result["items"]} == {"second", "target"}
        else:
            assert [item["userId"] for item in result["items"]] == ["target"]

    pages = [
        service.search_directory_candidates(
            owner_user_id=OWNER,
            query="mailbox",
            page=page,
            limit=1,
            rotation_seed="email-seed",
        )
        for page in range(1, 4)
    ]
    assert pages[0]["items"][0]["userId"] == "name"
    assert {pages[1]["items"][0]["userId"], pages[2]["items"][0]["userId"]} == {
        "second",
        "target",
    }
    assert [page["hasMore"] for page in pages] == [True, True, False]
    names = service.search_directory_candidates(
        owner_user_id=OWNER, query="mailbox", limit=1, name_only=True
    )
    assert [item["userId"] for item in names["items"]] == ["name"]
    assert names["hasMore"] is False


def test_directory_contact_search_recovers_provider_names_before_paging(connection, monkeypatch):
    _person(connection, "recovered", "", email="match@example.test")
    _person(connection, "cached", "Zoe Peer", email="match@example.test")
    _person(connection, "private-recovered", "", email="match@example.test", discoverable=False)
    service = _Directory(connection)
    auth_profiles = {
        "recovered": {"display_name": "Aaron Peer", "photo_url": None},
        "private-recovered": {"display_name": "Private Peer", "photo_url": None},
    }
    monkeypatch.setattr(
        service,
        "_directory_auth_profiles",
        lambda ids: {uid: auth_profiles[uid] for uid in ids if uid in auth_profiles},
    )
    first = service.search_directory_candidates(
        owner_user_id=OWNER, query="match@", limit=1, rotation_seed="contact-seed"
    )
    second = service.search_directory_candidates(
        owner_user_id=OWNER, query="match@", limit=1, page=2, rotation_seed="contact-seed"
    )
    assert first["hasMore"] is True
    assert second["hasMore"] is False
    assert {first["items"][0]["userId"], second["items"][0]["userId"]} == {"recovered", "cached"}
    mail_only = service.search_directory_candidates(
        owner_user_id=OWNER, query="match", typed_search=True, mail_only=True
    )
    assert {row["userId"] for row in mail_only["items"]} == {"recovered", "cached"}
    name_only = service.search_directory_candidates(owner_user_id=OWNER, query="Private Peer")
    assert [row["userId"] for row in name_only["items"]] == ["private-recovered"]


@pytest.mark.parametrize(
    ("phone", "national"),
    [
        ("+91 98765-43210", "9876543210"),
        ("+1 (415) 555-0123", "4155550123"),
        ("+44 7700 900123", "7700900123"),
        ("+358 40 1234567", "401234567"),
        ("+39 06 6982", "066982"),
    ],
)
def test_directory_phone_typeahead_with_and_without_country_code(connection, phone, national):
    _person(connection, "target", "Zoe Peer", phone=phone, phone_verified=True)
    _person(connection, "unverified", "Unverified Peer", phone=phone, phone_verified=False)
    _person(
        connection, "hidden", "Hidden Peer", phone=phone, phone_verified=True, discoverable=False
    )
    _person(connection, "other", "Other Peer", phone="+33 612 345678", phone_verified=True)
    service = _Directory(connection)
    international = "".join(char for char in phone if char.isdigit())
    for query in [
        phone,
        international,
        national,
        "00" + international,
        f"{national[:3]} {national[3:6]}-{national[6:]}",
    ]:
        result = service.search_directory_candidates(owner_user_id=OWNER, query=query)
        assert [item["userId"] for item in result["items"]] == ["target"], query
        assert national not in str(result)
        assert (
            result["items"][0]["maskedPhone"]
            == national[:2] + "*" * (len(national) - 4) + national[-2:]
        )
    for digits in (national, international):
        for length in range(1, len(digits) + 1):
            result = service.search_directory_candidates(owner_user_id=OWNER, query=digits[:length])
            ids = [item["userId"] for item in result["items"]]
            if length == 1:
                assert ids == []
            else:
                assert "target" in ids, digits[:length]
            assert not {"unverified", "hidden"}.intersection(ids)
    for query in ("+999" + national, "call " + national, "+", "()"):
        assert service.search_directory_candidates(owner_user_id=OWNER, query=query)["items"] == []


@pytest.mark.parametrize(
    "query",
    [
        "09876543210",
        "0091 (0) 98765",
        "+91 (0) 98765",
        "+९१ ९८७६५ ४३२१०",
        "＋９１ ９８７６５ ４３２１０",
        "+91\u200e 98765\u201143210",
    ],
)
def test_directory_normalized_phone_variants_run_before_sql_pagination(connection, query):
    _person(connection, "target", "Zoe Peer", phone="+919876543210", phone_verified=True)
    _person(
        connection, "unverified", "Unverified Peer", phone="+919876543210", phone_verified=False
    )
    _person(connection, "decoy", "Aaron Peer", phone="+14155550123", phone_verified=True)
    result = _Directory(connection).search_directory_candidates(
        owner_user_id=OWNER, query=query, limit=1
    )
    assert [item["userId"] for item in result["items"]] == ["target"]
    assert result["hasMore"] is False
    assert result["items"][0]["maskedPhone"] == "98******10"


def test_directory_email_punctuation_is_literal(connection):
    _person(connection, "target", "Target Peer", email="odd_%!+tag@example.test")
    _person(connection, "decoy", "Other Peer", email="oddABtag@example.test")
    service = _Directory(connection)
    for query in ("_", "%", "%!"):
        assert service.search_directory_candidates(owner_user_id=OWNER, query=query)["items"] == []
    for query in ("odd_%!+", "odd_%!+tag@example.test"):
        result = service.search_directory_candidates(owner_user_id=OWNER, query=query)
        assert [item["userId"] for item in result["items"]] == ["target"], query
    _connected(connection, "target")
    _connected(connection, "decoy")
    for query in ("_", "%", "%!"):
        result = service.search_directory_candidates(owner_user_id=OWNER, query=query)
        assert [item["userId"] for item in result["items"]] == ["target"], query


def test_directory_social_discovery_and_anti_enumeration_on_postgres(
    connection: Connection,
) -> None:
    _person(connection, OWNER, "Owen Owner")
    _person(connection, "bridge-1", "Bridge One")
    _person(connection, "bridge-2", "Bridge Two")
    _connected(connection, "bridge-1")
    _connected(connection, "bridge-2")

    # 130 A..Z strangers so a naive LIMIT 100 alphabetical scan would miss Z people.
    letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ"
    for idx in range(130):
        letter = letters[idx % len(letters)]
        _person(connection, f"stranger-{idx:03d}", f"{letter}person {idx:03d}")

    _person(connection, "pending-alex", "Alex Pending")
    _requested(connection, OWNER, "pending-alex")

    _person(connection, "mutual-two", "Zara TwoMutuals")
    for bridge in ("bridge-1", "bridge-2"):
        a, b = sorted((bridge, "mutual-two"))
        connection.execute(
            text("INSERT INTO connections VALUES (:a, :b, 'active')"), {"a": a, "b": b}
        )

    _person(connection, "mutual-one", "Yash OneMutual")
    a, b = sorted(("bridge-1", "mutual-one"))
    connection.execute(text("INSERT INTO connections VALUES (:a, :b, 'active')"), {"a": a, "b": b})

    _person(connection, "exact-bo", "Bo")
    _person(connection, "surname-bo", "Chen Bo")
    _person(connection, "mutual-bobby", "Bobby Mutual")
    a, b = sorted(("bridge-1", "mutual-bobby"))
    connection.execute(text("INSERT INTO connections VALUES (:a, :b, 'active')"), {"a": a, "b": b})
    for idx in range(12):
        _person(connection, f"bobby-{idx:02d}", f"Bobby Stranger {idx:02d}")

    _person(connection, "exact-kushal", "Kushal")
    _person(connection, "mutual-kushal", "Kushal Trivedi")
    a, b = sorted(("bridge-1", "mutual-kushal"))
    connection.execute(text("INSERT INTO connections VALUES (:a, :b, 'active')"), {"a": a, "b": b})
    _person(connection, "short-kushal", "Kushal S")
    for idx in range(25):
        _person(connection, f"kushal-long-{idx:02d}", f"Kushalendra Pratap {idx:02d}")

    service = _Directory(connection)
    excluded = ["bridge-1", "bridge-2"]

    # 1. Empty query: capped at 15, social proximity first, rotating across A-Z via seed.
    slate_1 = service.search_directory_candidates(
        owner_user_id=OWNER,
        exclude_network_user_ids=excluded,
        limit=50,
        rotation_seed="seed-alpha",
    )
    slate_2 = service.search_directory_candidates(
        owner_user_id=OWNER,
        exclude_network_user_ids=excluded,
        limit=50,
        rotation_seed="seed-beta",
    )
    ids_1 = [item["userId"] for item in slate_1["items"]]
    ids_2 = [item["userId"] for item in slate_2["items"]]
    assert len(ids_1) == 15
    assert slate_1["hasMore"] is False
    assert ids_1[0] == "pending-alex"
    assert ids_1[1] == "mutual-two"
    assert set(ids_1[2:5]) == {"mutual-one", "mutual-bobby", "mutual-kushal"}
    assert ids_1[5:] != ids_2[5:]

    # 2. 1-char query: returns ONLY social-graph matches ("pending-alex"), 0 strangers.
    one_char = service.search_directory_candidates(
        owner_user_id=OWNER, exclude_network_user_ids=excluded, query="a"
    )
    assert [item["userId"] for item in one_char["items"]] == ["pending-alex"]
    assert one_char["hasMore"] is False

    # 3. 2-char query: admits mutual + exact "Bo" + exact word "Chen Bo" + max 5 strangers.
    two_char = service.search_directory_candidates(
        owner_user_id=OWNER,
        exclude_network_user_ids=excluded,
        query="bo",
        limit=50,
        rotation_seed="seed-alpha",
    )
    two_char_ids = [item["userId"] for item in two_char["items"]]
    assert {"exact-bo", "surname-bo", "mutual-bobby"} <= set(two_char_ids)
    assert len([uid for uid in two_char_ids if uid.startswith("bobby-")]) == 5
    assert two_char["hasMore"] is False

    # 4. >=3-char query: exact -> mutual -> shorter specificity -> seeded tie-break, capped at 20.
    three_plus = service.search_directory_candidates(
        owner_user_id=OWNER,
        exclude_network_user_ids=excluded,
        query="kushal",
        limit=50,
        rotation_seed="seed-alpha",
    )
    three_plus_ids = [item["userId"] for item in three_plus["items"]]
    assert len(three_plus_ids) == 20
    assert three_plus["hasMore"] is False
    assert three_plus_ids[:3] == ["exact-kushal", "mutual-kushal", "short-kushal"]


@pytest.mark.parametrize("concurrent_claim", [False, True])
async def test_missing_provider_phone_repair_becomes_searchable_without_replacing_claims(
    connection, monkeypatch, concurrent_claim
):
    import hushh_mcp.services.actor_identity_service as identities

    _person(connection, "target", "Zoe Peer", phone_verified=False)

    class Adapter:
        def statement(self, sql, args):
            return connection.execute(
                text(re.sub(r"\$(\d+)", lambda match: f":arg_{match[1]}", sql)),
                {f"arg_{index}": value for index, value in enumerate(args, 1)},
            )

        async def execute(self, sql, *args):
            self.statement(sql, args)

        async def fetch(self, sql, *args):
            return [dict(row) for row in self.statement(sql, args).mappings()]

        async def fetchrow(self, sql, *args):
            row = self.statement(sql, args).mappings().first()
            return dict(row) if row else None

        @asynccontextmanager
        async def transaction(self):
            with connection.begin_nested():
                yield

    @asynccontextmanager
    async def acquire():
        yield Adapter()

    monkeypatch.setattr(
        identities, "get_pool", AsyncMock(return_value=SimpleNamespace(acquire=acquire))
    )
    service = identities.ActorIdentityService()
    monkeypatch.setattr(service, "_ensure_actor_spine", AsyncMock())
    monkeypatch.setattr(service, "_sync_referral_qualification_best_effort", AsyncMock())
    monkeypatch.setattr(
        service, "get_many", AsyncMock(return_value={"target": {"phone_verified": False}})
    )

    async def provider(*args, **kwargs):
        if concurrent_claim:
            connection.execute(
                text(
                    "UPDATE actor_identity_cache SET phone_number='+14155550199', phone_verified=TRUE WHERE user_id='target'"
                )
            )
        return SimpleNamespace(phone_number="+919876543210", disabled=False)

    monkeypatch.setattr(service, "_get_firebase_user_record", provider)
    await service.sync_verified_phone_from_firebase("target", missing_only=True)
    phone = "+14155550199" if concurrent_claim else "+919876543210"
    assert (
        connection.execute(
            text("SELECT phone_number FROM actor_identity_cache WHERE user_id='target'")
        ).scalar_one()
        == phone
    )
    result = _Directory(connection).search_directory_candidates(owner_user_id=OWNER, query=phone)
    assert [item["userId"] for item in result["items"]] == ["target"]
