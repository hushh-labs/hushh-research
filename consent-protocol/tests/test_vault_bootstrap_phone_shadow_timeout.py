"""Regression coverage for the advisory phone hint on vault bootstrap."""

from __future__ import annotations

import asyncio
from unittest.mock import AsyncMock

import pytest

from api.routes import db_proxy


class _VaultKeysService:
    async def get_pre_vault_state(self, user_id: str) -> dict[str, object]:
        return {
            "userId": user_id,
            "vaultStatus": "active",
            "loginCount": 1,
        }


@pytest.mark.asyncio
async def test_bootstrap_returns_when_advisory_phone_shadow_times_out(monkeypatch) -> None:
    from hushh_mcp.services import personal_agent_registry_repo, pooled_sandbox_cutover
    from tests.test_pooled_sandbox_cutover import _enable_cutover, _FakeRegistry

    _enable_cutover(monkeypatch)
    monkeypatch.setattr(personal_agent_registry_repo, "PersonalAgentRegistryRepo", _FakeRegistry)
    place = AsyncMock()
    monkeypatch.setattr(pooled_sandbox_cutover, "ensure_pooled_sandbox_placement", place)

    class _SlowIdentityService:
        async def get_many(self, _user_ids: list[str]) -> dict[str, dict[str, object]]:
            await asyncio.Event().wait()
            return {}

    monkeypatch.setattr(db_proxy, "VaultKeysService", _VaultKeysService)
    monkeypatch.setattr(db_proxy, "ActorIdentityService", _SlowIdentityService)
    monkeypatch.setattr(
        db_proxy,
        "VAULT_BOOTSTRAP_PHONE_SHADOW_TIMEOUT_SECONDS",
        0.001,
    )

    result = await db_proxy.vault_bootstrap_state(
        db_proxy.VaultBootstrapStateRequest(userId="fixture-user"),
        firebase_uid="fixture-user",
    )

    assert result.userId == "fixture-user"
    assert result.hasVault is True
    assert result.phoneVerified is None
    place.assert_not_awaited()


@pytest.mark.asyncio
async def test_bootstrap_includes_phone_hint_when_read_is_ready(monkeypatch) -> None:
    class _ReadyIdentityService:
        async def get_many(self, user_ids: list[str]) -> dict[str, dict[str, object]]:
            return {user_ids[0]: {"phone_verified": True}}

    monkeypatch.setattr(db_proxy, "VaultKeysService", _VaultKeysService)
    monkeypatch.setattr(db_proxy, "ActorIdentityService", _ReadyIdentityService)

    result = await db_proxy.vault_bootstrap_state(
        db_proxy.VaultBootstrapStateRequest(userId="fixture-user"),
        firebase_uid="fixture-user",
    )

    assert result.phoneVerified is True


@pytest.mark.parametrize("already_marked", [False, True])
async def test_bootstrap_repairs_replaced_address_once_even_with_cloud_marker(
    monkeypatch, already_marked
):
    from api.routes.one import personal_agent
    from hushh_mcp.services import owner_hosting_choice, personal_agent_registry_repo
    from tests.test_pooled_sandbox_cutover import (
        _NEW_DARK_EDGE,
        _OLD_DARK_EDGE,
        _placed_on,
    )

    owner = "existing"
    registry, placed = await _placed_on(monkeypatch, _OLD_DARK_EDGE, owner)
    monkeypatch.setenv("HUSSH_SANDBOX_EDGE_PUBLIC_URL", _NEW_DARK_EDGE)
    monkeypatch.setattr(personal_agent_registry_repo, "PersonalAgentRegistryRepo", lambda: registry)
    monkeypatch.setattr(personal_agent, "PersonalAgentRegistryRepo", lambda: registry)
    marker = AsyncMock(return_value=True)
    monkeypatch.setattr(owner_hosting_choice, "write_cloud_setup_marker", marker)
    monkeypatch.setattr(db_proxy.ActorIdentityService, "get_many", AsyncMock(return_value={}))
    monkeypatch.setattr(
        db_proxy.VaultKeysService,
        "get_pre_vault_state",
        AsyncMock(
            return_value={
                "vaultStatus": "active",
                "setupCapabilityIds": ["cloud"] if already_marked else [],
            }
        ),
    )
    move = AsyncMock(wraps=registry.move_hosted_address)
    monkeypatch.setattr(registry, "move_hosted_address", move)
    for _ in range(2):
        assert (await personal_agent.personal_agent_status_route(user_id=owner))[
            "state"
        ] == "active"
    assert registry.rows[owner] == placed
    move.assert_not_awaited()
    marker.assert_not_awaited()

    result = await db_proxy.vault_bootstrap_state(
        db_proxy.VaultBootstrapStateRequest(userId=owner), firebase_uid=owner
    )
    assert "cloud" in result.setupCapabilityIds
    assert registry.rows[owner]["a2a_route"] == f"{_NEW_DARK_EDGE}/u/{placed['hushh_id']}"
    assert registry.rows[owner]["pod_pubkey"] == placed["pod_pubkey"]
    assert len(registry.upserts) == 1
    move.assert_awaited_once()
    if already_marked:
        marker.assert_not_awaited()
    else:
        marker.assert_awaited_once_with(owner)


@pytest.mark.parametrize("failure", ["store", "tombstone", "byoc", "pending", "unknown"])
async def test_bootstrap_cannot_override_uncertain_or_protected_owner(monkeypatch, failure):
    from hushh_mcp.services import owner_hosting_choice, personal_agent_registry_repo
    from hushh_mcp.services.byoc_setup_job_service import ByocSetupJobRepo
    from tests.test_pooled_sandbox_cutover import _enable_cutover, _FakeGrants, _FakeRegistry

    _enable_cutover(monkeypatch)
    owner = "protected"
    registry = _FakeRegistry()
    if failure == "store":
        monkeypatch.setattr(registry, "get", AsyncMock(side_effect=RuntimeError("unavailable")))
    elif failure == "tombstone":
        from hushh_mcp.services.pooled_sandbox_cutover import mint_pooled_hushh_id

        registry.tombstoned.add(mint_pooled_hushh_id(owner))
    elif failure in {"pending", "unknown"}:
        registry.rows[owner] = {"user_id": owner, "status": "pending"}
    job = {"status": "running"} if failure == "byoc" else None
    monkeypatch.setattr(ByocSetupJobRepo, "_current", AsyncMock(return_value=job))
    monkeypatch.setattr(personal_agent_registry_repo, "PersonalAgentRegistryRepo", lambda: registry)
    marker = AsyncMock(return_value=True)
    grants = _FakeGrants()
    monkeypatch.setattr(owner_hosting_choice, "write_cloud_setup_marker", marker)
    monkeypatch.setattr(
        "hushh_mcp.services.personal_agent_grant_service.PersonalAgentGrantService", lambda: grants
    )
    monkeypatch.setattr(db_proxy, "VaultKeysService", _VaultKeysService)
    identities = {} if failure == "unknown" else {owner: {"phone_verified": failure != "pending"}}
    monkeypatch.setattr(
        db_proxy.ActorIdentityService, "get_many", AsyncMock(return_value=identities)
    )
    result = await db_proxy.vault_bootstrap_state(
        db_proxy.VaultBootstrapStateRequest(userId=owner), firebase_uid=owner
    )
    assert result.hasVault is True
    assert "cloud" not in result.setupCapabilityIds
    assert registry.upserts == []
    assert grants.issued == []
    marker.assert_not_awaited()


async def test_bootstrap_retries_missing_marker_without_reporting_a_failed_write(monkeypatch):
    from hushh_mcp.services import personal_agent_registry_repo
    from tests.test_pooled_sandbox_cutover import _LIVE_EDGE, _placed_on

    owner = "returning"
    registry, _ = await _placed_on(monkeypatch, _LIVE_EDGE, owner)
    monkeypatch.setattr(personal_agent_registry_repo, "PersonalAgentRegistryRepo", lambda: registry)
    monkeypatch.setattr(db_proxy.ActorIdentityService, "get_many", AsyncMock(return_value={}))
    keys = db_proxy.VaultKeysService
    monkeypatch.setattr(
        keys,
        "get_pre_vault_state",
        AsyncMock(return_value={"vaultStatus": "active", "setupCapabilityIds": ["gmail"]}),
    )
    monkeypatch.setattr(keys, "read_setup_capability_ids", AsyncMock(return_value=["gmail"]))
    update = AsyncMock(
        side_effect=[RuntimeError("unavailable"), {"setupCapabilityIds": ["cloud", "gmail"]}]
    )
    monkeypatch.setattr(keys, "update_pre_vault_state", update)
    request = db_proxy.VaultBootstrapStateRequest(userId=owner)
    first = await db_proxy.vault_bootstrap_state(request, firebase_uid=owner)
    assert first.setupCapabilityIds == ["gmail"]
    second = await db_proxy.vault_bootstrap_state(request, firebase_uid=owner)
    assert second.setupCapabilityIds == ["cloud", "gmail"]
    assert update.await_count == 2
    assert len(registry.upserts) == 1
