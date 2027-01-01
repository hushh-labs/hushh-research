"""Wake hints cannot replace an owner's deployment-bound Puppy grant."""

from copy import deepcopy

import pytest

from hushh_mcp.services.puppy_activation import current_activation


def approved_row():
    hint = {
        "id": "a" * 32,
        "ownerId": "owner",
        "hushhId": "ha1_owner",
        "deviceId": "device",
        "podKeyId": "pod-key",
        "serviceUid": "service",
        "expiresAt": 101_000,
    }
    return {
        "user_id": "owner",
        "hushh_id": "ha1_owner",
        "status": "provisioned",
        "deployment_target": "user_gcp",
        "pod_key_id": "pod-key",
        "backend_metadata": {
            "url": "https://pod.example",
            "serviceUid": "service",
            "ingress": "direct",
            "directReadiness": {
                "verified": True,
                "url": "https://pod.example",
                "podKeyId": "pod-key",
                "serviceUid": "service",
            },
            "puppyAccess": {
                "device": {"enabled": True, "podKeyId": "pod-key", "serviceUid": "service"}
            },
            "puppyActivation": {"device": hint},
        },
    }


def test_hint_requires_current_owner_device_pod_and_unexpired_grant():
    row = approved_row()
    assert current_activation(row, "device", now_ms=100_000)
    assert current_activation(row, "other-device", now_ms=100_000) is None
    for field in ("ownerId", "hushhId", "deviceId", "podKeyId", "serviceUid"):
        altered = deepcopy(row)
        altered["backend_metadata"]["puppyActivation"]["device"][field] = "other"
        assert current_activation(altered, "device", now_ms=100_000) is None
    assert current_activation(row, "device", now_ms=101_000) is None
    assert current_activation(row, "device", now_ms=-100_000) is None


@pytest.mark.parametrize("change", ["withdrawn", "replacement", "shared", "pending", "unverified"])
def test_stale_hint_cannot_reactivate_after_authority_changes(change):
    row = approved_row()
    if change == "withdrawn":
        row["backend_metadata"]["puppyAccess"]["device"]["enabled"] = False
    elif change == "replacement":
        row["backend_metadata"]["serviceUid"] = "new-incarnation"
    elif change == "shared":
        row["deployment_target"] = "gcp"
    elif change == "pending":
        row["status"] = "provisioning"
    else:
        row["backend_metadata"]["directReadiness"]["verified"] = False
    assert current_activation(row, "device", now_ms=100_000) is None


@pytest.mark.asyncio
async def test_activation_wait_subscribes_before_read_and_rechecks_revocation():
    import asyncio

    from hushh_mcp.services import puppy_activation as activation

    first = asyncio.Event()
    calls = 0

    async def status(device, owner):
        nonlocal calls
        calls += 1
        first.set()
        if calls == 1:
            return {"status": "active", "puppyActivation": {"id": "old"}}
        return {"status": "revoked"}

    task = asyncio.create_task(activation.wait_for_activation("owner", "device", "old", status))
    await first.wait()
    activation.signal_activation("owner", "other")
    activation.signal_activation("other", "device")
    await asyncio.sleep(0)
    assert not task.done() and calls == 1
    activation.signal_activation("owner", "device")
    assert (await asyncio.wait_for(task, 1))["status"] == "revoked"
    assert ("owner", "device") not in activation._waiters


@pytest.mark.asyncio
@pytest.mark.parametrize("platform", ["macos", "windows", "linux"])
async def test_request_activation_gates_windows_and_linux_on_pod_capability(
    monkeypatch, platform: str
):
    from types import SimpleNamespace

    from db import db_client
    from hushh_mcp.services import (
        personal_agent_registry_repo,
        pod_binding_service,
        puppy_activation,
        trusted_device_service,
    )

    row = approved_row()
    captured: list[tuple[str, dict]] = []

    class _FakeDb:
        def execute_raw(self, sql: str, params: dict):
            captured.append((sql, params))
            return SimpleNamespace(data=[{"user_id": "owner"}])

    class _FakeRepo:
        async def get(self, _user_id: str):
            return row

    class _FakeDevices:
        def active_device(self, *, user_id: str, device_id: str):
            return {"device_id": device_id, "user_id": user_id, "platform": platform}

    monkeypatch.setattr(db_client, "get_db", lambda: _FakeDb())
    monkeypatch.setattr(personal_agent_registry_repo, "PersonalAgentRegistryRepo", _FakeRepo)
    monkeypatch.setattr(trusted_device_service, "TrustedDeviceService", _FakeDevices)
    monkeypatch.setattr(
        pod_binding_service.PodBindingService,
        "puppy_access_approved",
        staticmethod(lambda *_: True),
    )

    if platform in {"windows", "linux"}:
        with pytest.raises(
            pod_binding_service.PodBindingError, match="Update your private agent"
        ) as exc:
            await puppy_activation.request_activation("owner", "device")
        assert exc.value.code == "TRUSTED_DEVICE_UNSUPPORTED_PLATFORM"
        assert exc.value.status == 409
        assert captured == []
        row["backend_metadata"]["observed"] = {
            "podCapabilities": {"desktop_device_platforms_v1": True}
        }

    hint = await puppy_activation.request_activation("owner", "device")
    assert hint["deviceId"] == "device"
    sql, params = captured[-1]
    assert "d.platform IN ('macos', 'windows', 'linux')" in sql
    assert params["desktop_platforms_cap"] == "desktop_device_platforms_v1"
