"""Offline owner, scope and connector isolation across consecutive operations."""

import sqlite3
from contextlib import closing
from secrets import token_bytes, token_hex
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from fastapi import HTTPException

from api.routes.one.pod_memory import (
    PodMemoryProviderConsentRequest,
    run_memory_provider_consent,
    run_memory_status,
)
from hushh_mcp.agents.location.command_read_tools import read_circles
from hushh_mcp.consent import token as consent_tokens
from hushh_mcp.constants import ConsentScope
from hushh_mcp.hushh_adk.context import HushhContext
from hushh_mcp.services import owner_placement_guard, pod_consent_client, pod_owner_cloud
from hushh_mcp.services.google_connection_contract import GoogleConnectionError
from hushh_mcp.services.google_connection_service import GoogleConnectionService
from hushh_mcp.services.location_command_reads import LocationCommandReadService
from hushh_mcp.services.pod_commit_log import LocalObjectStore, PodCommitLog
from hushh_mcp.services.pod_memory_service import PodMemoryError, build_pod_memory_service

_GOOGLE_SERVICES = ("gmail", "calendar", "drive")
_GOOGLE_OWNERS = ("synthetic-owner-a", "synthetic-owner-b")


@pytest.fixture
def _google_grants(monkeypatch):
    # Production issues its own snapshot joins on a worker thread. All operations
    # here are sequential, and the grant changes commit before the next call.
    with closing(sqlite3.connect(":memory:", check_same_thread=False, isolation_level=None)) as db:
        db.row_factory = sqlite3.Row
        db.executescript("""
            CREATE TABLE google_provider_connections (
                user_id TEXT, provider TEXT, status TEXT, access_token_ciphertext TEXT,
                access_token_iv TEXT, access_token_expires_at TEXT, PRIMARY KEY (user_id, provider)
            );
            CREATE TABLE google_service_grants (
                user_id TEXT, provider TEXT, service TEXT, status TEXT, access_level TEXT,
                scope_csv TEXT, PRIMARY KEY (user_id, provider, service)
            );
        """)

        def execute_raw(sql, params):
            return SimpleNamespace(data=[dict(row) for row in db.execute(sql, params)])

        connections = GoogleConnectionService(db=SimpleNamespace(execute_raw=execute_raw))
        # The test starts after account placement, at the Google grant boundary.
        monkeypatch.setattr(
            owner_placement_guard, "admit_hub_content", AsyncMock(return_value="hussh_pods")
        )
        monkeypatch.setattr(connections, "_token_key", lambda: bytes(range(32)))
        monkeypatch.setattr(connections, "_post_form", AsyncMock(side_effect=AssertionError))
        for owner in _GOOGLE_OWNERS:
            envelope = connections._encrypt(f"synthetic:{owner}", aad=f"google-connection:{owner}")
            db.execute(
                """INSERT INTO google_provider_connections VALUES
                   (?, 'google', 'connected', ?, ?, '2999-01-01T00:00:00Z')""",
                (owner, envelope["ciphertext"], envelope["iv"]),
            )
            for connector in _GOOGLE_SERVICES:
                db.execute(
                    """INSERT INTO google_service_grants VALUES
                       (?, 'google', ?, 'connected', 'read', ?)""",
                    (owner, connector, " ".join(connections.scopes(connector, "read"))),
                )
        yield connections, db


@pytest.mark.asyncio
@pytest.mark.parametrize("connector", _GOOGLE_SERVICES)
@pytest.mark.parametrize("change", ["disconnect", "remove_scope"])
async def test_google_revocation_precedes_cached_access_and_preserves_siblings(
    _google_grants, connector, change, monkeypatch
):
    connections, db = _google_grants
    owner, other = _GOOGLE_OWNERS
    required, *remaining = connections.scopes(connector, "read")

    async def check_allowed(user_id, service):
        assert await connections.has_service_scope(
            user_id=user_id, service=service, scope=connections.scopes(service, "read")[0]
        )
        result = await connections.access_token(
            user_id=user_id, service=service, access_level="read"
        )
        assert result == f"synthetic:{user_id}"

    await check_allowed(owner, connector)
    await check_allowed(other, connector)
    # Keep the connected provider and its unexpired bearer unchanged. Isolate
    # grant status from scope loss, including a Calendar grant retaining freebusy.
    if change == "disconnect":
        db.execute(
            """UPDATE google_service_grants SET status = 'disconnected'
               WHERE user_id = ? AND service = ?""",
            (owner, connector),
        )
    else:
        db.execute(
            """UPDATE google_service_grants SET scope_csv = ?
               WHERE user_id = ? AND service = ?""",
            (" ".join(remaining), owner, connector),
        )

    decrypt = Mock(wraps=connections._decrypt)
    monkeypatch.setattr(connections, "_decrypt", decrypt)

    async def check_revoked():
        assert not await connections.has_service_scope(
            user_id=owner, service=connector, scope=required
        )
        before = decrypt.call_count
        with pytest.raises(GoogleConnectionError) as refused:
            await connections.access_token(user_id=owner, service=connector, access_level="read")
        assert refused.value.status_code == 403
        assert refused.value.reason_code == "google_permission_required"
        assert decrypt.call_count == before

    await check_revoked()
    await check_allowed(other, connector)
    for sibling in _GOOGLE_SERVICES:
        if sibling != connector:
            await check_allowed(owner, sibling)
    await check_revoked()
    connections._post_form.assert_not_awaited()


@pytest.fixture
def _pod_grants(monkeypatch):
    """Replace only hub transport with a local issuer and its live revocation cache."""
    monkeypatch.setenv("HUSSH_POD_MODE", "1")
    monkeypatch.setenv("HUSSH_POD_TURN_ENABLED", "1")
    monkeypatch.setenv("CONSENT_TOKEN_SIGNING_ALG", "hmac")
    monkeypatch.setattr(consent_tokens, "APP_SIGNING_KEY", token_hex(32))
    # Exercise the hub consent door, not a device-local app session.
    monkeypatch.setattr(pod_owner_cloud, "private_pod_runtime", lambda: False)
    pods = {"synthetic-owner-a": "ha1_orchid", "synthetic-owner-b": "ha1_cedar"}

    async def verify(raw, *, expected_scope):
        valid, _, claims = consent_tokens.validate_token(raw, expected_scope=expected_scope)
        if not valid:
            return pod_consent_client.ConsentVerdict(valid=False, available=True)
        return pod_consent_client.ConsentVerdict(
            valid=True,
            available=True,
            user_id=claims.user_id,
            hushh_id=pods[claims.user_id],
            scope=claims.scope_str,
        )

    monkeypatch.setattr(pod_consent_client, "verify_consent", verify)
    return [
        SimpleNamespace(
            owner=owner,
            pod=pod,
            location=consent_tokens.issue_token(
                owner, "agent_location", ConsentScope.CAP_LOCATION_COMMAND_READ
            ).token,
            pkm=consent_tokens.issue_token(owner, "agent_one", ConsentScope.PKM_READ).token,
            provider=consent_tokens.issue_token(
                owner, "agent_one", ConsentScope.CAP_MEMORY_PROVIDER_PROCESS
            ).token,
        )
        for owner, pod in pods.items()
    ]


@pytest.mark.asyncio
async def test_location_revoked_in_open_context_blocks_followup_and_isolates_other_owner(
    _pod_grants, monkeypatch
):
    first, second = _pod_grants
    circles = Mock(
        side_effect=lambda *, user_id: [{"id": f"id-{user_id}", "name": f"circle-{user_id}"}]
    )

    def context(person, grant):
        port = LocationCommandReadService(
            user_id=person.owner,
            circles=SimpleNamespace(list_circles=circles),
            connections=object(),
            location=object(),
        )
        return HushhContext(
            user_id=person.owner,
            consent_token=grant,
            service_ports={"location_command_reads": port},
        )

    monkeypatch.setenv("HUSSH_ID", first.pod)
    with context(first, first.location):
        initial = await read_circles()
        assert [item["name"] for item in initial["items"]] == [f"circle-{first.owner}"]
        consent_tokens.revoke_token(first.location)
        with pytest.raises(PermissionError):
            await read_circles()
        with context(first, first.pkm), pytest.raises(PermissionError):
            await read_circles()
        with context(first, second.location), pytest.raises(PermissionError):
            await read_circles()
        circles.assert_called_once_with(user_id=first.owner)
        with monkeypatch.context() as other, context(second, second.location):
            other.setenv("HUSSH_ID", second.pod)
            result = await read_circles()
            assert [item["name"] for item in result["items"]] == [f"circle-{second.owner}"]
            assert first.owner not in str(result)
        with pytest.raises(PermissionError):
            await read_circles()
    assert circles.call_count == 2


@pytest.mark.asyncio
async def test_memory_provider_withdrawal_and_pkm_revocation_are_live_per_owner(
    _pod_grants, tmp_path, monkeypatch
):
    first, second = _pod_grants
    for person in _pod_grants:
        monkeypatch.setenv("HUSSH_ID", person.pod)
        person.fact = f"Favorite tree is {person.pod}"
        person.lookup = AsyncMock(
            return_value=SimpleNamespace(memories=[SimpleNamespace(content=person.fact)])
        )
        key = token_bytes(32)
        person.memory = build_pod_memory_service(
            hushh_id=person.pod,
            pod_key=key,
            log=PodCommitLog(
                LocalObjectStore(str(tmp_path / person.pod)), key, owner_id=person.pod
            ),
            bank=SimpleNamespace(search_memory=person.lookup),
        )
        await run_memory_provider_consent(
            consent_token=person.pkm,
            memory_service=person.memory,
            payload=PodMemoryProviderConsentRequest(
                granted=True, provider_consent_token=person.provider
            ),
        )
        hits = await person.memory.search_memory(app_name="one", user_id=person.pod, query="tree")
        assert [hit.content for hit in hits.memories] == [person.fact]

    monkeypatch.setenv("HUSSH_ID", first.pod)
    withdrawn = await run_memory_provider_consent(
        consent_token=first.pkm,
        memory_service=first.memory,
        payload=PodMemoryProviderConsentRequest(granted=False),
    )
    assert withdrawn["provider"]["consent"] == "revoked"
    hits = await first.memory.search_memory(app_name="one", user_id=first.pod, query="tree")
    assert not hits.memories
    assert first.memory.provider_report["recall"] == "skipped_no_consent"
    first.lookup.assert_awaited_once()
    # Withdrawing provider processing leaves the separate pkm.read grant intact.
    assert (await run_memory_status(consent_token=first.pkm, memory_service=first.memory))[
        "provider"
    ]["consent"] == "revoked"
    consent_tokens.revoke_token(first.pkm)
    for invalid in (first.pkm, second.pkm, first.location):
        with pytest.raises(HTTPException) as refused:
            await run_memory_status(consent_token=invalid, memory_service=first.memory)
        assert refused.value.status_code == 403

    monkeypatch.setenv("HUSSH_ID", second.pod)
    assert (await run_memory_status(consent_token=second.pkm, memory_service=second.memory))[
        "provider"
    ]["consent"] == "granted"
    with pytest.raises(PodMemoryError):
        await second.memory.search_memory(app_name="one", user_id=first.pod, query="tree")
    hits = await second.memory.search_memory(app_name="one", user_id=second.pod, query="tree")
    assert [hit.content for hit in hits.memories] == [second.fact]
    assert second.lookup.await_count == 2
