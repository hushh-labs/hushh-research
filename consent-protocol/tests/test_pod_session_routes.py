"""The pod's app surface over HTTP: challenge, admit, renew, revoke, status, config.

Driven through a real ASGI app with the ingress policy mounted, so the tests prove
the surface a browser or a device actually meets: which routes pass the wall, which
role each accepts, and that every refusal is the authority's own exact code.
"""

from __future__ import annotations

import base64
import json
import time
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from slowapi import _rate_limit_exceeded_handler
from slowapi.errors import RateLimitExceeded

from api.middlewares.pod_ingress import PodIngressPolicy
from api.middlewares.rate_limit import limiter
from api.routes.one import pod_session
from hushh_mcp.consent import token_signing
from hushh_mcp.services import pod_config
from hushh_mcp.services import pod_session_authority as psa
from hushh_mcp.services.pod_authority_store import (
    IncarnationLease,
    PodAuthorityStore,
    claim_incarnation,
)
from hushh_mcp.services.pod_commit_log import LocalObjectStore, PodCommitLog

OWNER = "ha1_owner"
USER = "uid-1"
POD_KEY_ID = "podk_route_test"
POD_PUBLIC_KEY = base64.b64encode(b"R" * 32).decode()
DEK = b"S" * 32
KID = "hushh-consent-routes"


@pytest.fixture
def hub_key(monkeypatch):
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

    private = Ed25519PrivateKey.generate()
    seed = private.private_bytes(
        serialization.Encoding.Raw, serialization.PrivateFormat.Raw, serialization.NoEncryption()
    )
    public = private.public_key().public_bytes(
        serialization.Encoding.Raw, serialization.PublicFormat.Raw
    )
    monkeypatch.setenv("CONSENT_ED25519_PRIVATE_KEY", base64.b64encode(seed).decode())
    monkeypatch.setenv("CONSENT_ED25519_KID", KID)
    monkeypatch.setenv(
        "CONSENT_ED25519_PUBLIC_KEYS", json.dumps({KID: base64.b64encode(public).decode()})
    )
    token_signing.reset_caches()
    yield
    token_signing.reset_caches()


class Subject:
    def __init__(self, subject_id: str, platform: str) -> None:
        from cryptography.hazmat.primitives import hashes, serialization
        from cryptography.hazmat.primitives.asymmetric import ec

        self.subject_id = subject_id
        self.platform = platform
        self._key = ec.generate_private_key(ec.SECP256R1())
        self._hashes, self._ec = hashes, ec
        self.public_key_b64 = base64.b64encode(
            self._key.public_key().public_bytes(
                serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo
            )
        ).decode()

    def sign(self, payload: str) -> str:
        return base64.b64encode(
            self._key.sign(payload.encode(), self._ec.ECDSA(self._hashes.SHA256()))
        ).decode()

    def binding(self, *, version=1, scopes=None) -> dict:
        role = psa.role_for_platform(self.platform)
        now = int(time.time() * 1000)
        return {
            "kind": psa.BINDING_KIND,
            "hushh_id": OWNER,
            "user_id": USER,
            "environment": "dev",
            "deployment_target": "user_gcp",
            "pod_key_id": POD_KEY_ID,
            "pod_public_key": POD_PUBLIC_KEY,
            "url": "https://pod.example",
            "subject_id": self.subject_id,
            "subject_kind": role,
            "subject_public_key": self.public_key_b64,
            "platform": self.platform,
            "role": role,
            "scopes": list(
                scopes
                if scopes is not None
                else (psa.APP_SCOPES if role == "app" else psa.DEVICE_INFERENCE_SCOPES)
            ),
            "version": version,
            "issued_at_ms": now,
            "expires_at_ms": now + 86_400_000,
        }


@pytest.fixture
def pod_environment():
    return "dev"


@pytest.fixture
async def pod(tmp_path, monkeypatch, hub_key, pod_environment):
    """A pod app with the session router, the wall and a live local authority."""
    # The shared SlowAPI limiter also serves other route tests in this worker.
    # Keep their TestClient admission traffic from exhausting this fixture's
    # 30/min budget before its own role assertions run.
    limiter.reset()
    monkeypatch.setattr(pod_session, "pod_mode", lambda: True)
    monkeypatch.setenv("HUSSH_POD_IMAGE_TAG", "dev-test")
    object_store = LocalObjectStore(str(tmp_path / "pod"))
    log = PodCommitLog(object_store, DEK, owner_id=OWNER)
    incarnation = await claim_incarnation(object_store, DEK, instance_id="rev-a")
    store = PodAuthorityStore(log, hushh_id=OWNER)
    await store.load()
    authority = psa.PodSessionAuthority(
        store=store,
        lease=IncarnationLease(object_store, incarnation),
        dek=DEK,
        pod_key_id=POD_KEY_ID,
        pod_public_key=POD_PUBLIC_KEY,
        environment=pod_environment,
    )
    psa.set_active_session_authority(authority)
    pod_config.set_active_pod_config(None)
    from hushh_mcp.services import pod_memory_service

    monkeypatch.setattr(pod_memory_service, "_resolve_log", lambda: log)

    app = FastAPI()
    app.state.limiter = limiter
    app.add_exception_handler(RateLimitExceeded, _rate_limit_exceeded_handler)
    app.include_router(pod_session.router)
    from api.middlewares.chat_key import ChatKeyMiddleware, chat_key_error_handler
    from api.routes.one.pod_agent_chat import router as chat_router
    from hushh_mcp.one_adk import pod_agui_context
    from hushh_mcp.services.chat_key import CHAT_KEY_ERRORS

    monkeypatch.setenv("HUSSH_ID", OWNER)
    monkeypatch.setenv("HUSSH_POD_MODE", "1")
    monkeypatch.setenv("HUSSH_POD_TURN_ENABLED", "true")
    monkeypatch.setattr(pod_agui_context, "_projection", None)
    from api.routes.one.pod_chat_tasks import router as tasks_router
    from api.routes.one.pod_first_tool_replay import router as replay_router

    app.include_router(replay_router)
    app.include_router(tasks_router)
    app.include_router(chat_router)
    app.add_middleware(ChatKeyMiddleware)
    for error in CHAT_KEY_ERRORS:
        app.add_exception_handler(error, chat_key_error_handler)
    app.add_middleware(PodIngressPolicy)
    client = TestClient(app, raise_server_exceptions=False)
    yield {"client": client, "authority": authority, "log": log, "store": store}
    limiter.reset()
    psa.set_active_session_authority(None)
    pod_config.set_active_pod_config(None)


def _sign(binding: dict) -> str:
    return token_signing.sign_payload(
        psa.canonical_json(binding), hmac_key="unused", require_asymmetric=True
    )


def _admit(client: TestClient, subject: Subject, binding: dict | None = None) -> dict:
    binding = binding or subject.binding()
    challenge = client.post(
        "/api/one/pod/session/challenge", json={"subjectId": subject.subject_id}
    )
    assert challenge.status_code == 200, challenge.text
    body = challenge.json()
    response = client.post(
        "/api/one/pod/session/admit",
        json={
            "binding": binding,
            "signature": _sign(binding),
            "challengeId": body["challengeId"],
            "nonce": body["nonce"],
            "proof": subject.sign(body["signingPayload"]),
            "epoch": body["epoch"],
        },
    )
    return (
        response.json()
        if response.status_code == 200
        else {"error": response.json(), "status": response.status_code}
    )


def _auth(session: dict) -> dict:
    return {"Authorization": f"Bearer {session['session']}"}


# -- admission --------------------------------------------------------------------


def test_challenge_and_admit_open_an_app_session(pod):
    app = Subject("tdv_web_1", "web")
    session = _admit(pod["client"], app)
    assert "session" in session, session
    assert session["role"] == "app" and session["epoch"] == pod["authority"].epoch
    assert set(psa.APP_SCOPES) <= set(session["scopes"])


def test_a_refused_admission_carries_the_exact_code(pod):
    app = Subject("tdv_web_1", "web")
    foreign = {**app.binding(), "hushh_id": "ha1_other"}
    result = _admit(pod["client"], app, foreign)
    assert result["status"] == 403
    assert result["error"]["detail"]["code"] == "foreign_owner"
    assert pod["store"].subject(app.subject_id).state == "unknown"


@pytest.mark.parametrize("placement", [None, "gcp"])
def test_device_admission_refuses_missing_or_hosted_placement(pod, placement):
    device = Subject("tdv_mac_refused", "macos")
    binding = device.binding()
    if placement is None:
        binding.pop("deployment_target")
    else:
        binding["deployment_target"] = placement
    result = _admit(pod["client"], device, binding)
    assert result["status"] == 403
    assert result["error"]["detail"]["code"] == "non_byoc_puppy"
    assert pod["store"].subject(device.subject_id).state == "unknown"


def test_admission_answers_503_when_no_local_authority_exists(pod):
    psa.set_active_session_authority(None)
    response = pod["client"].post("/api/one/pod/session/challenge", json={"subjectId": "x"})
    assert response.status_code == 503
    assert response.json()["detail"]["code"] == "LOCAL_AUTHORITY_UNAVAILABLE"


def test_renew_returns_a_fresh_session(pod):
    session = _admit(pod["client"], Subject("tdv_web_1", "web"))
    renewed = pod["client"].post("/api/one/pod/session/renew", headers=_auth(session))
    assert renewed.status_code == 200
    assert renewed.json()["sid"] != session["sid"]


# -- roles on the app surface ----------------------------------------------------------


def test_a_device_role_session_is_refused_on_app_routes(pod, monkeypatch):
    monkeypatch.setattr(
        pod_session, "resource_snapshot", lambda: pytest.fail("sampled before owner authorization")
    )
    device = _admit(pod["client"], Subject("tdv_mac_1", "macos"))
    assert device.get("role") == "device", device
    client = pod["client"]
    for method, path, body in (
        ("GET", "/api/one/pod/status", None),
        ("POST", "/api/one/pod/config", {"changes": {}}),
        ("POST", "/api/one/pod/session/revoke", {"subjectId": "tdv_mac_1"}),
    ):
        response = client.request(method, path, json=body, headers=_auth(device))
        assert response.status_code == 403, path
        assert response.json()["detail"]["code"] == "role_mismatch"


def test_no_bearer_and_a_hub_token_are_refused_by_shape(pod, monkeypatch):
    monkeypatch.setattr(
        pod_session, "resource_snapshot", lambda: pytest.fail("sampled before owner authorization")
    )
    client = pod["client"]
    assert client.get("/api/one/pod/status").status_code == 401
    assert client.get("/api/one/pod/status").json()["detail"]["code"] == "not_local_authority"
    hct = "HCT:" + base64.urlsafe_b64encode(b"u|a|s|1|2").decode() + ".abcd"
    response = client.get("/api/one/pod/status", headers={"Authorization": f"Bearer {hct}"})
    assert response.status_code == 401
    assert response.json()["detail"]["code"] == "not_local_authority"


# -- status and config -----------------------------------------------------------------


def test_status_reports_config_identity_epoch_subjects_and_image(pod, monkeypatch):
    snapshot = {"status": "unavailable", "observedAtMs": 123}
    monkeypatch.setattr(pod_session, "resource_snapshot", lambda: snapshot)
    app = Subject("tdv_web_1", "web")
    session = _admit(pod["client"], app)
    _admit(pod["client"], Subject("tdv_mac_1", "macos"))
    response = pod["client"].get("/api/one/pod/status", headers=_auth(session))
    assert response.status_code == 200
    body = response.json()
    assert body["podKeyId"] == POD_KEY_ID
    assert body["epoch"] == pod["authority"].epoch
    assert body["incarnation"] == "held"
    assert body["config"]["puppy_broker"] is True
    assert body["imageTag"] == "dev-test"
    subjects = {s["subjectId"]: s for s in body["subjects"]}
    assert subjects["tdv_web_1"]["role"] == "app" and subjects["tdv_mac_1"]["role"] == "device"
    assert "subject_public_key" not in response.text
    assert "puppy" in body
    assert body["resources"] == snapshot


def test_resource_snapshot_is_bounded_numeric_and_reports_missing_limits(tmp_path, monkeypatch):
    from types import SimpleNamespace

    from hushh_mcp.services import pod_resource_snapshot as resources

    monkeypatch.setattr(resources, "sys", SimpleNamespace(platform="linux"))
    monkeypatch.setattr(resources, "_CGROUP", tmp_path)
    monkeypatch.setattr(
        resources,
        "os",
        SimpleNamespace(
            statvfs=lambda _: SimpleNamespace(f_blocks=100, f_bfree=70, f_bavail=60, f_frsize=4096)
        ),
    )
    values = {
        "memory.current": "256",
        "memory.peak": "512",
        "memory.max": "1024",
        "memory.events": "low 0\nhigh 0\nmax 0\noom 0\noom_kill 0\nprivate_sentinel 99",
        "cpu.stat": "usage_usec 10\nuser_usec 6\nsystem_usec 4\nnr_periods 2\nnr_throttled 1\nthrottled_usec 3",
    }
    for name, value in values.items():
        (tmp_path / name).write_text(value)
    snapshot = resources.resource_snapshot()
    assert snapshot["status"] == "available"
    assert snapshot["memory"]["peakBytes"] == 512
    assert snapshot["memory"]["limitBytes"] == 1024
    assert snapshot["memory"]["unlimited"] is False
    assert snapshot["cpu"]["throttled_usec"] == 3
    assert snapshot["sharedMemory"]["usedBytes"] == 30 * 4096
    assert "private_sentinel" not in json.dumps(snapshot)
    (tmp_path / "memory.max").write_text("max")
    assert resources.resource_snapshot()["memory"]["unlimited"] is True
    (tmp_path / "memory.peak").unlink()
    (tmp_path / "memory.max").write_text("-1")
    (tmp_path / "cpu.stat").write_text("usage_usec " + "9" * 9000)
    partial = resources.resource_snapshot()
    assert partial["status"] == "partial"
    assert partial["memory"]["currentBytes"] == 256
    assert partial["memory"]["peakBytes"] is None
    assert partial["memory"]["limitBytes"] is None and partial["cpu"] == {}

    def absent_volume(_):
        raise OSError

    for file in tmp_path.iterdir():
        file.unlink()
    (tmp_path / "memory.max").write_text("max")
    monkeypatch.setattr(resources, "os", SimpleNamespace(statvfs=absent_volume))
    limit_only = resources.resource_snapshot()
    assert limit_only["status"] == "partial" and limit_only["memory"]["unlimited"] is True
    monkeypatch.setattr(resources, "sys", SimpleNamespace(platform="darwin"))
    monkeypatch.setattr(resources, "_read", lambda _: pytest.fail("off-Linux cgroup read"))
    assert resources.resource_snapshot()["status"] == "unavailable"


def test_config_write_updates_the_active_record_and_refuses_unknown_fields(pod):
    session = _admit(pod["client"], Subject("tdv_web_1", "web"))
    ok = pod["client"].post(
        "/api/one/pod/config",
        json={"changes": {"puppy_broker": False, "memory_review_max_records": 5}},
        headers=_auth(session),
    )
    assert ok.status_code == 200, ok.text
    assert ok.json()["config"]["puppy_broker"] is False
    assert pod_config.active_pod_config().memory_review_max_records == 5

    bad = pod["client"].post(
        "/api/one/pod/config", json={"changes": {"not_a_field": 1}}, headers=_auth(session)
    )
    assert bad.status_code == 400
    assert bad.json()["detail"]["code"] == "POD_CONFIG_INVALID"
    assert pod_config.active_pod_config().puppy_broker is False


def test_session_only_config_is_durable_before_browser_fence_and_failed_cleanup_retries(
    pod, monkeypatch
):
    from hushh_mcp.services.pod_browser.contracts import BrowserRefused
    from tests.helpers.pod_browser import task_runtime_fixture

    fixture = task_runtime_fixture(monkeypatch)
    pod["client"].app.state.browser_task_runtime = fixture.runtime
    calls = []

    async def suspend(*, pod_id):
        assert pod_id == OWNER
        assert pod_config.active_pod_config().session_only_lockdown
        stored = await pod_config.resolve_pod_config(pod["log"], hushh_id=OWNER)
        assert stored.session_only_lockdown
        calls.append(pod_id)
        if len(calls) == 1:
            raise BrowserRefused("BROWSER_CLOSE_UNCONFIRMED")

    monkeypatch.setattr(fixture.runtime, "suspend_private_contexts", suspend)
    client = pod["client"]
    restricted = Subject("tdv_config_readonly", "web")
    session = _admit(client, restricted, restricted.binding(scopes=[psa.SCOPE_POD_STATUS]))
    denied = client.post(
        "/api/one/pod/config",
        json={"changes": {"session_only_lockdown": True}},
        headers=_auth(session),
    )
    assert denied.status_code == 403 and not calls
    assert not pod_config.active_pod_config().session_only_lockdown
    session = _admit(client, Subject("tdv_config_owner", "web"))
    response = client.post(
        "/api/one/pod/config",
        json={"changes": {"session_only_lockdown": True}},
        headers=_auth(session),
    )
    assert response.status_code == 503
    assert response.json()["detail"] == {
        "code": "BROWSER_CLOSE_UNCONFIRMED",
        "config_retained": True,
    }
    assert pod_config.active_pod_config().session_only_lockdown
    retry = client.post(
        "/api/one/pod/config",
        json={"changes": {"session_only_lockdown": True}},
        headers=_auth(session),
    )
    assert retry.status_code == 200 and len(calls) == 2
    assert retry.json()["config"]["session_only_lockdown"]
    assert fixture.launcher.calls == 0  # changing config never starts Browser


async def _owner_session_cleanup_fixture(pod, monkeypatch):
    from types import SimpleNamespace
    from unittest.mock import AsyncMock

    from api.routes.one import pod_browser
    from hushh_mcp.services import pod_storage
    from hushh_mcp.services.pod_browser import composition
    from hushh_mcp.services.pod_browser.session_erasure import (
        browser_custody_key,
        install_session_cleanup,
    )
    from hushh_mcp.services.pod_browser.sessions import BrowserSessions
    from hushh_mcp.services.pod_upgrade_admission import PodUpgradeAdmission
    from tests.helpers.pod_browser import _remembered, binding, readiness

    pod["objects"] = pod["authority"].lease._store
    monkeypatch.setenv("POD_COMPUTER_USE_ENABLED", "false")
    monkeypatch.setattr(pod_storage, "resolve_pod_object_store", lambda: pod["objects"])
    monkeypatch.setattr(
        composition,
        "bind_browser_owner",
        AsyncMock(side_effect=AssertionError("erasure must not bind Browser")),
    )
    app = pod["client"].app
    app.include_router(pod_browser.router)
    admission = PodUpgradeAdmission(log_resolver=lambda: pod["log"])
    install_session_cleanup(
        app, log=pod["log"], dek=DEK, logger=pod_session.logger, admission=admission
    )
    cleanup = app.state.browser_session_cleanup
    # Seed an approved synthetic cookie object through the production writer.
    # This fixture does not stand in for website login or owner grant admission.
    sessions = BrowserSessions(
        owner_id=USER,
        store=pod["objects"],
        log=pod["log"],
        custody_key=browser_custody_key(DEK),
        consent=SimpleNamespace(check_binding=AsyncMock(), require=AsyncMock()),
        readiness=readiness(),
        fence_live_contexts=AsyncMock(),
        clock=lambda: 1000,
        mutations=cleanup.mutations,
    )
    sec_id, origins = "sec_" + "a" * 16, ["https://example.com"]
    site = sessions.site_id(origins[0], sec_id)
    saved = await sessions.remember(
        binding(owner_id=USER), site, _remembered(), approved_origins=frozenset(origins)
    )
    return cleanup, sessions, saved, admission, {"sec_id": sec_id, "origins": origins}


@pytest.mark.parametrize("delete_fault", [False, True])
async def test_owner_forget_after_restart_needs_no_task_browser_or_cookie_decryption(
    pod, monkeypatch, delete_fault
):
    from dataclasses import replace

    from hushh_mcp.services.pod_browser.session_cipher import BrowserSessionCipher
    from hushh_mcp.services.pod_browser.session_erasure import install_session_cleanup

    cleanup, _, saved, admission, body = await _owner_session_cleanup_fixture(pod, monkeypatch)
    app, client = pod["client"].app, pod["client"]
    owner = _admit(client, Subject("tdv_erase_owner", "web"))
    headers = _auth(owner)
    path = "/api/one/pod/browser/sessions/forget"
    ciphertext = await pod["objects"].get(saved.object_key)
    assert ciphertext and b"synthetic-session" not in ciphertext
    monkeypatch.setattr(
        BrowserSessionCipher, "open", lambda *_: pytest.fail("Forget must not decrypt cookies")
    )
    for subject, scopes in (
        (Subject("tdv_erase_device", "macos"), None),
        (Subject("tdv_erase_readonly", "web"), [psa.SCOPE_BROWSER_OBSERVE]),
    ):
        session = _admit(client, subject, subject.binding(scopes=scopes))
        denied = client.post(path, headers=_auth(session), json=body)
        assert denied.status_code == 403
        assert await pod["objects"].get(saved.object_key) == ciphertext
    for attribute in ("_pod", "_incarnation"):
        with monkeypatch.context() as context:
            context.setattr(cleanup, attribute, "foreign")
            assert client.post(path, headers=headers, json=body).status_code == 403
    with monkeypatch.context() as context:
        lease = pod["authority"].lease
        context.setattr(lease, "_incarnation", replace(lease.incarnation, epoch=lease.epoch + 1))
        assert client.post(path, headers=headers, json=body).status_code == 403
    for invalid in (
        {**body, "sec_id": "manual-label"},
        {**body, "origins": ["https://example.com/path"]},
        {**body, "origins": body["origins"] * 2},
        {**body, "origins": ["https://example.com"] * 17},
        {**body, "password": "CANARY_PRIVATE"},
    ):
        response = client.post(path, headers=headers, json=invalid)
        assert response.status_code == 422 and "CANARY_PRIVATE" not in response.text
    assert (
        client.post(
            "/api/one/pod/config",
            headers=headers,
            json={"changes": {"session_only_lockdown": True}},
        ).status_code
        == 200
    )
    cleanup.close()
    install_session_cleanup(
        app, log=pod["log"], dek=DEK, logger=pod_session.logger, admission=admission
    )
    assert app.state.browser_session_cleanup is not cleanup
    delete = pod["objects"].delete
    attempts = []

    async def maybe_delete(object_key):
        attempts.append(object_key)
        if delete_fault and len(attempts) == 1:
            raise RuntimeError("synthetic deletion failure")
        await delete(object_key)

    monkeypatch.setattr(pod["objects"], "delete", maybe_delete)
    response = client.post(path, headers=headers, json=body)
    assert response.status_code == 200, response.text
    assert response.headers["cache-control"] == "no-store, private"
    assert response.json() == {
        "fenced": True,
        "persisted": True,
        "deletion_requested": not delete_fault,
        "physical_deletion": "subject_to_cloud_retention",
        "remote_logout": False,
    }
    if delete_fault:
        assert await pod["objects"].get(saved.object_key) == ciphertext
    retried = client.post(path, headers=headers, json=body)
    assert retried.status_code == 200 and retried.json()["deletion_requested"]
    assert await pod["objects"].get(saved.object_key) is None
    records = await pod["log"].replay()
    assert (
        len(
            [
                record
                for record in records
                if record["kind"] == "browser_session_v1"
                and record["payload"]["operation"] == "forget"
            ]
        )
        == 1
    )
    assert not hasattr(app.state, "browser_task_runtime")
    assert all(state.active == 0 for state in admission._states.values())


@pytest.mark.parametrize("change", ["revoke", "epoch", "incarnation"])
async def test_owner_forget_rechecks_authority_after_inventory_await_before_tombstone(
    pod, monkeypatch, change
):
    import asyncio
    from dataclasses import replace

    from httpx import ASGITransport, AsyncClient

    from api.routes.one import pod_browser

    _, _, saved, admission, body = await _owner_session_cleanup_fixture(pod, monkeypatch)
    subject = Subject("tdv_erase_current", "web")
    owner = _admit(pod["client"], subject)
    entered, release = asyncio.Event(), asyncio.Event()
    fold = pod["log"].fold_since

    async def pause(*args, **kwargs):
        result = await fold(*args, **kwargs)
        entered.set()
        await release.wait()
        return result

    monkeypatch.setattr(pod["log"], "fold_since", pause)
    async with AsyncClient(
        transport=ASGITransport(app=pod["client"].app), base_url="https://pod"
    ) as client:
        work = asyncio.create_task(
            client.post("/api/one/pod/browser/sessions/forget", headers=_auth(owner), json=body)
        )
        try:
            await asyncio.wait_for(entered.wait(), 2)
            if change == "revoke":
                await pod["authority"].revoke_subject(subject.subject_id)
            elif change == "epoch":
                lease = pod["authority"].lease
                monkeypatch.setattr(
                    lease, "_incarnation", replace(lease.incarnation, epoch=lease.epoch + 1)
                )
            else:
                monkeypatch.setattr(pod_browser, "pod_incarnation", lambda: "replacement")
            release.set()
            response = await asyncio.wait_for(work, 2)
            assert response.status_code == 403
            assert response.json()["detail"]["code"] == "BROWSER_OWNER_REFUSED"
            assert await pod["objects"].get(saved.object_key) is not None
            assert not any(
                record["kind"] == "browser_session_v1"
                and record["payload"]["operation"] == "forget"
                for record in await pod["log"].replay()
            )
            assert all(state.active == 0 for state in admission._states.values())
        finally:
            release.set()
            await asyncio.gather(work, return_exceptions=True)


@pytest.mark.parametrize("overlap", [False, True])
async def test_owner_forget_fences_new_task_restore_until_erasure_finishes(
    pod, monkeypatch, overlap
):
    import asyncio

    from httpx import ASGITransport, AsyncClient
    from starlette.requests import Request

    from api.routes.one import pod_browser
    from hushh_mcp.services.pod_browser.sessions import BrowserSessions
    from tests.helpers.pod_browser import (
        _remembered,
        approved_task,
        readiness,
        task_runtime_fixture,
    )

    cleanup, _, saved, _, body = await _owner_session_cleanup_fixture(pod, monkeypatch)
    if not overlap:
        body["origins"].append("https://second.example")
    app = pod["client"].app
    admitted = _admit(pod["client"], Subject("tdv_erase_restore", "web"))
    headers = _auth(admitted)
    path = "/api/one/pod/browser/sessions/forget"
    access = await pod_browser.owner_access(
        Request({"type": "http", "app": app, "path": path, "headers": []}),
        headers["Authorization"],
        psa.SCOPE_BROWSER_CONTROL,
        bind_runtime=False,
    )
    fixture = task_runtime_fixture(monkeypatch, log=pod["log"])
    runtime = fixture.runtime
    runtime._owner, runtime._pod, runtime._incarnation = USER, OWNER, access.incarnation
    runtime._public_research_only = False
    runtime._session_mutations = cleanup.mutations
    fixture.owner = access
    fixture.request = fixture.request.model_copy(update={"allowed_origins": tuple(body["origins"])})

    async def check_binding(_):
        await access.check()

    monkeypatch.setattr(fixture.auth, "check_binding", check_binding)
    imported = []

    async def install(state, _origins):
        imported.append(state)

    monkeypatch.setattr(fixture.driver, "import_session", install, raising=False)
    runtime._sessions_factory = lambda consent: BrowserSessions(
        owner_id=USER,
        store=pod["objects"],
        log=pod["log"],
        custody_key=cleanup._key,
        consent=consent,
        readiness=readiness(),
        fence_live_contexts=runtime.fence_live_contexts,
        clock=lambda: 1000,
        mutations=cleanup.mutations,
    )
    app.state.browser_task_runtime = runtime
    fenced = [asyncio.Event(), asyncio.Event()]
    release = [asyncio.Event(), asyncio.Event()]
    close_calls = 0
    close_contexts = runtime.fence_live_contexts

    async def pause_after_close(site):
        nonlocal close_calls
        index = close_calls
        close_calls += 1
        await close_contexts(site)
        if index < (2 if overlap else 1):
            fenced[index].set()
            await release[index].wait()

    monkeypatch.setattr(runtime, "fence_live_contexts", pause_after_close)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="https://pod") as client:
        erasing = asyncio.create_task(client.post(path, headers=headers, json=body))
        overlapping = None
        try:
            await asyncio.wait_for(fenced[0].wait(), 2)
            if overlap:
                overlapping = asyncio.create_task(client.post(path, headers=headers, json=body))
                await asyncio.wait_for(fenced[1].wait(), 2)
            # A newly admitted public task remains usable while erasure closes
            # the prior context. Its new session port must share the fence.
            snapshot = await asyncio.wait_for(approved_task(fixture), 3)
            task = runtime._tasks[snapshot.binding.task_id]
            await asyncio.wait_for(
                runtime.control(access, task.binding.task_id, "takeover", snapshot.control_epoch), 3
            )
            site = task.sessions.site_id(body["origins"][0], body["sec_id"])
            terms = {
                "site": site,
                "generation": saved.generation,
                "object": saved.object_key,
                "digest": saved.digest,
                "origins": [body["origins"][0]],
            }
            fixture.reviews.grants.add(
                fixture.reviews.identity(task.binding, "session_restore", terms)
            )
            for origin in body["origins"]:
                with pytest.raises(pod_browser.BrowserRefused, match="FORGET_PENDING"):
                    await asyncio.wait_for(
                        runtime.session(
                            access, task.binding.task_id, "restore", origin, body["sec_id"]
                        ),
                        3,
                    )
            with pytest.raises(pod_browser.BrowserRefused, match="FORGET_PENDING"):
                await runtime.session(
                    access, task.binding.task_id, "remember", body["origins"][0], body["sec_id"]
                )
            assert not imported
            release[0].set()
            receipt = await asyncio.wait_for(erasing, 2)
            assert receipt.status_code == 200 and receipt.json()["fenced"]
            assert await pod["objects"].get(saved.object_key) is None
            if overlapping is not None:
                assert not overlapping.done()
                with pytest.raises(pod_browser.BrowserRefused, match="FORGET_PENDING"):
                    await runtime.session(
                        access, task.binding.task_id, "restore", body["origins"][0], body["sec_id"]
                    )
                release[1].set()
                second_receipt = await asyncio.wait_for(overlapping, 2)
                assert second_receipt.status_code == 200 and second_receipt.json()["fenced"]
            # Completion releases the temporary fence; an explicit new save
            # and review can create a new generation without a permanent drain.
            if task.closed:
                fixture.request = fixture.request.model_copy(update={"request_id": "new_request"})
                fixture.model.entered.clear()
                launches = fixture.launcher.calls
                snapshot = await runtime.start(access, fixture.request)
                await runtime._tasks[snapshot.binding.task_id].worker
                snapshot = await runtime.read(access, snapshot.binding.task_id)
                assert snapshot.phase == "needs_owner" and fixture.launcher.calls == launches
                await runtime.confirm_review(
                    access,
                    snapshot.binding.task_id,
                    snapshot.review.review_id,
                    "synthetic-owner-receipt-" + "x" * 32,
                )
                await asyncio.wait_for(fixture.model.entered.wait(), 3)
                assert fixture.launcher.calls == launches + 1
                snapshot = await runtime.read(access, snapshot.binding.task_id)
                task = runtime._tasks[snapshot.binding.task_id]
                await runtime.control(
                    access, task.binding.task_id, "takeover", snapshot.control_epoch
                )
            state = _remembered()
            remember_terms = {
                "site": site,
                "generation": 1,
                "origins": [body["origins"][0]],
                "state": state.model_dump(mode="json"),
            }
            fixture.reviews.grants.add(
                fixture.reviews.identity(task.binding, "session_remember", remember_terms)
            )
            current = await task.sessions.remember(
                task.binding, site, state, approved_origins=frozenset({body["origins"][0]})
            )
            assert current.generation == 1 and current.object_key != saved.object_key
        finally:
            for event in release:
                event.set()
            await asyncio.gather(
                erasing, *([overlapping] if overlapping is not None else []), return_exceptions=True
            )
            await asyncio.wait_for(runtime.drain(), 3)


# -- revocation -----------------------------------------------------------------------


def test_the_owner_revokes_a_device_at_the_pod_and_its_session_dies(pod):
    client = pod["client"]
    owner = _admit(client, Subject("tdv_web_1", "web"))
    device = _admit(client, Subject("tdv_mac_1", "macos"))
    response = client.post(
        "/api/one/pod/session/revoke", json={"subjectId": "tdv_mac_1"}, headers=_auth(owner)
    )
    assert response.status_code == 200
    assert response.json() == {"revoked": True, "subjectId": "tdv_mac_1", "atVersion": 1}
    renew = client.post("/api/one/pod/session/renew", headers=_auth(device))
    assert renew.status_code == 403
    assert renew.json()["detail"]["code"] == "revoked"
    status = client.get("/api/one/pod/status", headers=_auth(owner)).json()
    assert {s["subjectId"]: s["state"] for s in status["subjects"]}["tdv_mac_1"] == "revoked"


class _Turns:
    """Real pod chat turns with a scripted model whose first tool waits to be released."""

    def __init__(self, pod, monkeypatch, *, late=None, thinks_after_first=False, in_helper=False):
        import asyncio
        import threading

        from google.adk.agents import LlmAgent
        from google.adk.models.base_llm import BaseLlm
        from google.adk.models.llm_response import LlmResponse
        from google.adk.tools.agent_tool import AgentTool
        from google.genai import types

        from hushh_mcp.one_adk.pod_agui_context import PodChatContext

        self.pod, self.started = pod, []
        self.entered = {name: asyncio.Event() for name in ("a", "b")}
        self.release = asyncio.Event()
        self.thread_release, self.thread_done = threading.Event(), threading.Event()
        self.thinking = asyncio.Event()

        def call(name, **args):
            part = types.Part(function_call=types.FunctionCall(name=name, args=args))
            return LlmResponse(content=types.Content(role="model", parts=[part]))

        def head(chat):
            result = {"status": "ok", "note": "LATE-RESULT"}

            def in_thread() -> dict:
                self.thread_release.wait(10)
                self.thread_done.set()
                return result

            async def first_step() -> dict:
                self.started.append(f"{chat}:first")
                self.entered[chat].set()
                if late == "thread":
                    return await asyncio.to_thread(in_thread)
                try:
                    await self.release.wait()
                except asyncio.CancelledError:
                    if late != "ignores_cancel":
                        raise
                return result

            async def second_step() -> dict:
                self.started.append(f"{chat}:second")
                return {"status": "ok"}

            done = types.Content(role="model", parts=[types.Part(text="All done.")])
            self_ = self

            def agent(name, tools, *script):
                replies = iter([*script, LlmResponse(content=done)])

                class Scripted(BaseLlm):
                    async def generate_content_async(self, llm_request, stream=False):
                        if thinks_after_first and self_.started:
                            self_.thinking.set()
                            await asyncio.Event().wait()
                        yield next(replies)

                return LlmAgent(name=name, model=Scripted(model="offline"), tools=tools)

            steps = [first_step, second_step], call("first_step"), call("second_step")
            if in_helper:
                helper = AgentTool(agent=agent("helper", *steps))
                return agent("one", [helper], call("helper", request="Do both steps"))
            return agent("one", *steps)

        async def prepare(context, options, **_):
            async def no_memory(_turn):
                return None

            await context.require_access()
            context.runtime = SimpleNamespace(owner_user_id=USER)
            return head(context._active_conversation_id), None, no_memory

        monkeypatch.setattr(PodChatContext, "_prepare_text_head", prepare)

    def http(self):
        from httpx import ASGITransport, AsyncClient

        return AsyncClient(
            transport=ASGITransport(app=self.pod["client"].app), base_url="https://p"
        )

    def send(self, http, session, chat):
        import asyncio

        return asyncio.create_task(
            http.post(
                "/api/one/pod/agent-chat",
                headers={**_auth(session), "X-Hussh-Chat-Key": "hck1." + (b"c" * 32).hex()},
                json={
                    "transport": "native-adk-v1",
                    "threadId": chat,
                    "runId": f"run-{chat}",
                    "message": "Do both steps",
                    "forwardedProps": {},
                },
            )
        )


async def test_revoking_a_device_ends_its_reply_and_nobody_elses(pod, monkeypatch):
    import asyncio

    turns = _Turns(pod, monkeypatch)
    lost = _admit(pod["client"], Subject("tdv_lost", "web"))
    kept = _admit(pod["client"], Subject("tdv_kept", "web"))
    async with turns.http() as http:
        lost_reply, kept_reply = turns.send(http, lost, "a"), turns.send(http, kept, "b")
        for name in ("a", "b"):
            await asyncio.wait_for(turns.entered[name].wait(), 10)
        # The lost device also watches the other device's reply.
        watching = asyncio.create_task(
            http.get("/api/one/pod/agent-chat/runs/b/stream", headers=_auth(lost))
        )
        events = asyncio.create_task(
            http.get("/api/one/pod/agent-chat/events", headers=_auth(lost))
        )
        await asyncio.sleep(0.1)
        response = await http.post(
            "/api/one/pod/session/revoke", json={"subjectId": "tdv_lost"}, headers=_auth(kept)
        )
        assert response.status_code == 200
        # The first tool is never released, so only the revoke can end this reply.
        ended = await asyncio.wait_for(lost_reply, 5)
        assert b"All done." not in ended.content
        assert b"TEXT_AUTHORITY_ENDED" in ended.content
        assert b"All done." not in (await asyncio.wait_for(watching, 5)).content
        await asyncio.wait_for(events, 5)
        assert not kept_reply.done()
        turns.release.set()
        assert b"All done." in (await asyncio.wait_for(kept_reply, 10)).content
    assert sorted(turns.started) == ["a:first", "b:first", "b:second"]


async def test_a_revoke_between_two_steps_refuses_the_next_one_at_the_shared_gate(pod, monkeypatch):
    """Inside a helper that shares the chat's plugins, only its access check can refuse.

    The helper's steps never reach the reply's own checks. Ending the reply is off here.
    """
    import asyncio

    from hushh_mcp.services import pod_subject_work

    monkeypatch.setattr(pod_subject_work, "end_subject_work", lambda _subject: False)
    turns = _Turns(pod, monkeypatch, in_helper=True)
    lost = _admit(pod["client"], Subject("tdv_lost", "web"))
    async with turns.http() as http:
        reply = turns.send(http, lost, "a")
        await asyncio.wait_for(turns.entered["a"].wait(), 10)
        await pod["authority"].revoke_subject("tdv_lost")
        turns.release.set()
        assert b"All done." not in (await asyncio.wait_for(reply, 10)).content
    assert turns.started == ["a:first"]


async def test_a_removed_devices_queued_message_goes_back_and_never_runs(pod, monkeypatch):
    import asyncio

    turns = _Turns(pod, monkeypatch)
    lost = _admit(pod["client"], Subject("tdv_lost", "web"))
    kept = _admit(pod["client"], Subject("tdv_kept", "web"))
    queue = "/api/one/pod/agent-chat/runs/b/queue"
    async with turns.http() as http:
        reply = turns.send(http, kept, "b")
        await asyncio.wait_for(turns.entered["b"].wait(), 10)
        for session, key in ((lost, "msg_from_lost"), (kept, "msg_from_kept")):
            queued = await http.post(
                queue,
                json={"client_message_id": key, "text": f"QUEUED {key}"},
                headers=_auth(session),
            )
            assert queued.json()["status"] == "queued"
        await pod["authority"].revoke_subject("tdv_lost")
        status = await http.get(
            queue, params={"ids": ["msg_from_lost", "msg_from_kept"]}, headers=_auth(kept)
        )
        assert [row["status"] for row in status.json()["receipts"]] == ["returned", "queued"]
        turns.release.set()
        assert b"All done." in (await asyncio.wait_for(reply, 10)).content


async def test_work_that_starts_just_after_the_revoke_ends_at_once(pod):
    """The request was let in, then the revoke landed, then the work began."""
    import asyncio

    from hushh_mcp.one_adk.pod_chat_transport import subscribe_owner_run_events
    from hushh_mcp.services.pod_subject_work import SubjectRevoked, run_until_revoked

    _admit(pod["client"], Subject("tdv_lost", "web"))
    events = subscribe_owner_run_events(USER, subject_id="tdv_lost", keepalive_seconds=0.02)
    await pod["authority"].revoke_subject("tdv_lost")
    async with asyncio.timeout(2):
        assert [frame async for frame in events] == []
        with pytest.raises(SubjectRevoked):
            await run_until_revoked("tdv_lost", asyncio.sleep(30))


async def test_subject_context_resets_after_revoke_scoped_work(pod):
    """Caller tasks must not retain another device's subject_id after scoped work ends."""
    import asyncio

    from hushh_mcp.services.pod_subject_work import (
        CURRENT_SUBJECT,
        SubjectRevoked,
        ends_on_revoke,
        run_until_revoked,
    )

    _admit(pod["client"], Subject("tdv_keep", "web"))
    _admit(pod["client"], Subject("tdv_gone", "web"))
    await pod["authority"].revoke_subject("tdv_gone")

    assert CURRENT_SUBJECT.get() == ""
    with ends_on_revoke("tdv_keep"):
        assert CURRENT_SUBJECT.get() == "tdv_keep"
    assert CURRENT_SUBJECT.get() == ""

    async def read_subject() -> str:
        return CURRENT_SUBJECT.get()

    assert await run_until_revoked("tdv_keep", read_subject()) == "tdv_keep"
    assert CURRENT_SUBJECT.get() == ""

    with pytest.raises(SubjectRevoked):
        await run_until_revoked("tdv_gone", asyncio.sleep(30))
    assert CURRENT_SUBJECT.get() == ""


async def test_stop_after_a_finished_step_does_not_doubt_it(pod, monkeypatch):
    import asyncio

    turns = _Turns(pod, monkeypatch, thinks_after_first=True)
    turns.release.set()
    session = _admit(pod["client"], Subject("tdv_stop", "web"))
    async with turns.http() as http:
        reply = turns.send(http, session, "a")
        await asyncio.wait_for(turns.thinking.wait(), 10)
        stop = await http.post("/api/one/pod/agent-chat/runs/a/stop", headers=_auth(session))
        assert stop.json()["stopped"] is True
        assert "stepMayHaveFinished" not in stop.json()
        await asyncio.wait_for(reply, 10)


async def test_revoking_a_device_ends_its_voice_session(pod, monkeypatch):
    import asyncio
    from unittest.mock import AsyncMock

    from api.routes.one import adk_live, pod_live_direct, pod_live_session

    ended, talking = asyncio.Event(), asyncio.Event()

    async def talk(*_args, **_kwargs):
        talking.set()
        try:
            await asyncio.Event().wait()
        finally:
            ended.set()

    monkeypatch.setattr(adk_live, "run_one_live_session", talk)
    monkeypatch.setattr(pod_live_direct, "voice_available", lambda: True)
    monkeypatch.setattr(
        pod_live_session, "_validate_consent", AsyncMock(return_value={"user_id": USER})
    )
    monkeypatch.setattr(pod_live_session, "_resolve_log", lambda: pod["log"])
    _admit(pod["client"], Subject("tdv_voice", "web"))

    def socket():
        ticket, _ = pod_live_direct.issue_pod_live_ticket(
            user_id=USER,
            hushh_id=OWNER,
            consent_token="synthetic",  # noqa: S106
            subject_id="tdv_voice",
        )
        return SimpleNamespace(
            query_params={"ticket": ticket}, accept=AsyncMock(), close=AsyncMock()
        )

    live = socket()
    session = asyncio.create_task(pod_live_direct.pod_live_direct_websocket(live))
    await asyncio.wait_for(talking.wait(), 5)
    await pod["authority"].revoke_subject("tdv_voice")
    await asyncio.wait_for(session, 5)
    assert ended.is_set()
    live.close.assert_awaited_once()
    # A ticket taken before the revoke opens nothing after it.
    late = socket()
    await pod_live_direct.pod_live_direct_websocket(late)
    late.accept.assert_not_awaited()


@pytest.mark.parametrize("late", ["ignores_cancel", "thread"])
async def test_after_stop_no_step_starts_nothing_is_saved_and_the_answer_is_honest(
    pod, monkeypatch, late
):
    """The first step already left and finishes anyway, as a sent request would."""
    import asyncio

    from hushh_mcp.one_adk.agent_tree import ONE_APP_NAME
    from hushh_mcp.one_adk.pod_agui_context import PodChatContext
    from hushh_mcp.services.chat_key import RequestChatKey, bind_request_chat_key

    turns = _Turns(pod, monkeypatch, late=late)
    session = _admit(pod["client"], Subject("tdv_stop", "web"))
    async with turns.http() as http:
        reply = turns.send(http, session, "a")
        await asyncio.wait_for(turns.entered["a"].wait(), 10)
        stop = await http.post("/api/one/pod/agent-chat/runs/a/stop", headers=_auth(session))
        assert stop.json() == {
            "stopped": True,
            "returned": [],
            "reason": "cancelled",
            "stepMayHaveFinished": True,
        }
        ended = await asyncio.wait_for(reply, 10)
    assert ended.content.endswith(b"event: done\ndata: {}\n\n")
    if late == "thread":
        # Stop has answered and the thread is still running. Let it finish now.
        assert not turns.thread_done.is_set()
        turns.thread_release.set()
        assert await asyncio.to_thread(turns.thread_done.wait, 5)
        await asyncio.sleep(0.1)
    assert turns.started == ["a:first"]
    with bind_request_chat_key(RequestChatKey(b"c" * 32)):
        saved = await PodChatContext(_auth(session)["Authorization"]).sessions.get_session(
            app_name=ONE_APP_NAME, user_id=USER, session_id="a"
        )
    text = saved.model_dump_json()
    assert "Do both steps" in text and "LATE-RESULT" not in text


def test_the_wall_passes_the_app_surface_and_walls_the_rest(pod):
    client = pod["client"]
    assert client.get("/api/one/pod/status").status_code == 401  # the route answered
    assert client.get("/pod/info").status_code == 404  # the wall answered


async def test_private_chat_recovers_with_owner_key_and_refuses_device_or_other_owner(pod):
    from google.adk.events import Event
    from google.genai import types

    from hushh_mcp.one_adk.agent_tree import ONE_APP_NAME
    from hushh_mcp.one_adk.pod_agui_context import PodChatContext
    from hushh_mcp.services.chat_key import RequestChatKey, bind_request_chat_key

    client = pod["client"]
    app = _admit(client, Subject("tdv_chat_app", "web"))
    device = _admit(client, Subject("tdv_chat_device", "macos"))
    authorization = f"Bearer {app['session']}"
    with bind_request_chat_key(RequestChatKey(b"c" * 32)):
        owner = PodChatContext(authorization)
        session = await owner.sessions.create_session(
            app_name=ONE_APP_NAME, user_id=USER, session_id="synthetic-chat"
        )
        await owner.sessions.append_event(
            session,
            Event(
                author="user",
                content=types.Content(
                    role="user",
                    parts=[types.Part(text="Synthetic private note")],
                ),
            ),
        )
    headers = {"Authorization": authorization, "X-Hussh-Chat-Key": "hck1." + (b"c" * 32).hex()}
    path = "/api/one/pod/agent-chat/history/synthetic-chat"
    response = client.get(path, headers=headers)
    assert response.status_code == 200, response.text
    assert "Synthetic private note" in response.text
    # A cold request has its own key lifetime. Neither the previous session nor
    # the ciphertext cache can authorize a locked, wrong-key or device request.
    assert client.get(path, headers={"Authorization": authorization}).status_code == 403
    assert (
        client.get(
            path, headers={**headers, "X-Hussh-Chat-Key": "hck1." + (b"x" * 32).hex()}
        ).status_code
        == 403
    )
    assert (
        client.get(
            path, headers={**headers, "Authorization": f"Bearer {device['session']}"}
        ).status_code
        == 403
    )
    assert (
        client.get(
            "/api/one/pod/agent-chat/conversations/another-owner", headers=headers
        ).status_code
        == 403
    )
    assert (
        client.get(
            "/api/one/pod/agent-chat/history/synthetic-chat/admin", headers=headers
        ).status_code
        == 404
    )
    assert client.get(path, headers=headers).status_code == 200


@pytest.mark.parametrize("pod_environment", ["uat", "dev"])
async def test_signed_first_tool_replay(pod, pod_environment, monkeypatch):
    from unittest.mock import AsyncMock, Mock

    from api.routes.one import pod_first_tool_replay as replay

    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "uat")
    monkeypatch.setenv("HUSSH_SENTINEL_VERTEX_PROJECT", "hushh-pda-uat")
    # The offline Protocol runner supplies a CI project, not this simulated Pod's project.
    monkeypatch.setenv("GOOGLE_CLOUD_PROJECT", "hushh-pda-uat")
    for alias in ("APP_ENV", "ENVIRONMENT", "DEPLOY_ENV", "_DEPLOY_ENV"):
        monkeypatch.delenv(alias, raising=False)
    monkeypatch.setenv("HUSSH_POD_IMAGE_TAG", f"uat-{'a' * 40}-12345-1")
    monkeypatch.setenv("ACE_SANDBOX_ID", "sandbox-fixture")
    monkeypatch.setenv("ACE_SANDBOX_REVISION", "replay-fixture")
    monkeypatch.delenv("CONTAINER_APP_NAME", raising=False)
    managed = Mock(return_value=None)
    selection = AsyncMock(return_value=("list_active_grants", "b" * 64))
    monkeypatch.setattr(replay, "_managed_model", managed)
    monkeypatch.setattr(replay, "_selection", selection)
    client = pod["client"]
    path = "/api/one/pod/first-tool-replay"
    body = {"case_id": "consent.stop_sharing_finances", "attempt": 1}
    key = {"X-Hussh-Chat-Key": "hck1." + (b"c" * 32).hex()}

    def admit(name, platform="web", scopes=None):
        subject = Subject(f"tdv_replay_{name}", platform)
        binding = {**subject.binding(scopes=scopes), "environment": pod_environment}
        return _auth(_admit(client, subject, binding))

    owner = admit("owner")
    headers = {**owner, **key}
    if pod_environment == "dev":
        # A UAT deployment cannot authorize a different environment's session.
        assert client.post(path, headers=headers, json=body).status_code == 403
        managed.assert_not_called()
        selection.assert_not_awaited()
        return

    for refused in (
        owner,
        {**admit("device", "macos"), **key},
        {**admit("reader", scopes=[psa.SCOPE_PKM_READ]), **key},
        {**admit("status", scopes=[psa.SCOPE_POD_STATUS]), **key},
    ):
        response = client.post(path, headers=refused, json=body)
        assert response.status_code == 403, response.text
    with monkeypatch.context() as changed:
        changed.setenv("HUSHH_DEPLOY_ENV", "dev")
        assert client.post(path, headers=headers, json=body).status_code == 404
    managed.assert_not_called()
    selection.assert_not_awaited()

    response = client.post(path, headers=headers, json=body)
    assert response.status_code == 200, response.text
    assert response.json()["first_tool"] == "list_active_grants"
    assert response.json()["tools_executed"] == 0
    managed.assert_called_once_with()
    selection.assert_awaited_once_with(body["case_id"])


async def test_direct_chat_task_admission_and_recovery(pod, monkeypatch):
    from uuid import uuid4

    from hushh_mcp.one_adk.agent_tree import ONE_APP_NAME
    from hushh_mcp.one_adk.pod_agui_context import PodChatContext
    from hushh_mcp.services.chat_key import RequestChatKey, bind_request_chat_key
    from tests.test_pod_chat_tasks import fixture_model

    monkeypatch.setenv("ONE_CHAT_TASKS_ENABLED", "1")
    model = fixture_model(monkeypatch, [])
    client = pod["client"]
    app = _admit(client, Subject("tdv_tasks_app", "web"))
    device = _admit(client, Subject("tdv_tasks_device", "macos"))
    restricted = Subject("tdv_tasks_restricted", "web")
    limited = _admit(client, restricted, restricted.binding(scopes=["pod.act"]))
    reader = Subject("tdv_tasks_reader", "web")
    read_only = _admit(client, reader, reader.binding(scopes=["pkm.read"]))
    headers = {**_auth(app), "X-Hussh-Chat-Key": "hck1." + (b"c" * 32).hex()}
    with bind_request_chat_key(RequestChatKey(b"c" * 32)):
        owner = PodChatContext(headers["Authorization"])
        await owner.sessions.create_session(
            app_name=ONE_APP_NAME, user_id=USER, session_id="parent"
        )

    path = "/api/one/pod/chat-tasks"
    key = dict(conversation_id="parent", task_id=str(uuid4()))
    proposal = dict(**key, operation="propose", request="Make a plan")
    for refused in (
        _auth(app),
        {**headers, **_auth(limited)},
        {**headers, **_auth(read_only)},
        {**headers, **_auth(device)},
        {**headers, "X-Hussh-Chat-Key": "hck1." + (b"x" * 32).hex()},
    ):
        response = client.post(path, headers=refused, json=proposal)
        assert response.status_code == 403, response.text
        assert "Make a plan" not in response.text
    proposed = client.post(path, headers=headers, json=proposal)
    assert proposed.status_code == 200, proposed.text
    assert not model._advertised
    confirmed = client.post(
        path,
        headers=headers,
        json=dict(**key, operation="confirm", revision=1, runtimeCredential="offline-fixture"),
    )
    assert confirmed.status_code == 200, confirmed.text
    assert "offline-fixture" not in confirmed.text
    task = confirmed.json()["tasks"][0]
    assert task["state"] == "completed"
    for chat in ("parent", task["child_conversation_id"]):
        history = client.get("/api/one/pod/agent-chat/history/" + chat, headers=headers)
        assert history.status_code == 200
        assert "Chat task finished." in history.text
        assert "offline-fixture" not in history.text

    from unittest.mock import AsyncMock

    # Read the same owner's request through the actual Edge route and Pod ASGI
    # middleware. Substitute only local HTTP transport and the pre-leased address.
    import httpx

    from hushh_mcp.services.agent_sandbox.edge_gateway_app import (
        ActiveOwnerLease,
        SandboxEdgeGatewayManager,
        create_sandbox_edge_gateway_app,
    )

    manager = SandboxEdgeGatewayManager(
        claim_client=AsyncMock(),
        master_seed=b"m" * 32,
        deploy_env="dev",
        allowed_app_origins="https://dev.one.hussh.ai",
    )
    manager._leases[OWNER] = ActiveOwnerLease(
        hushh_id=OWNER,
        lease_id="lease-fixture",
        claim_name="claim-fixture",
        sandbox_name="sandbox-fixture",
        pod_ip="127.0.0.1",
        port=8000,
        pod_key_id=POD_KEY_ID,
        pod_public_key=POD_PUBLIC_KEY,
        last_activity_s=manager._clock_s(),
    )

    async def local_send(_client, request, **kwargs):
        assert request.url.path == path
        return await httpx.ASGITransport(app=client.app).handle_async_request(request)

    monkeypatch.setattr(httpx.AsyncClient, "send", local_send)
    with TestClient(create_sandbox_edge_gateway_app(manager, enable_reaper=False)) as edge:
        response = edge.post(
            f"/u/{OWNER}{path}",
            headers=headers,
            json={"operation": "status", "conversation_id": "parent"},
        )
        assert response.status_code == 200, response.text
        assert response.json()["tasks"] == [task]
        assert "offline-fixture" not in response.text


async def test_rename_and_single_use_undo_bind_current_owner_chat_and_title(pod, monkeypatch):
    from hushh_mcp.one_adk import pod_agui_context
    from hushh_mcp.one_adk.agent_tree import ONE_APP_NAME
    from hushh_mcp.one_adk.pod_chat_tools import (
        PodChatSessionAccess,
        pod_chat_session_scope,
        rename_chat,
    )
    from hushh_mcp.services.chat_key import RequestChatKey, bind_request_chat_key
    from tests.test_pod_chat_inspection import _context, _message

    client = pod["client"]
    app = _admit(client, Subject("tdv_title_app", "web"))
    auth = _auth(app)
    headers = {**auth, "X-Hussh-Chat-Key": "hck1." + (b"t" * 32).hex()}
    endpoint = "/api/one/pod/agent-chat/conversations/"
    with bind_request_chat_key(RequestChatKey(b"t" * 32)):
        owner = pod_agui_context.PodChatContext(auth["Authorization"])
        for chat in ("main", "secondary", "other"):
            if chat == "main":
                owner.sessions.request_main_chat(user_id=USER, session_id=chat)
            session = await owner.sessions.create_session(
                app_name=ONE_APP_NAME,
                user_id=USER,
                session_id=chat,
                state={"hussh:thread_summary_title": "Generated title"},
            )
            await owner.sessions.append_event(session, _message("first", "user", "Planning"))
        ctx = _context()
        ctx.user_id = USER
        ctx.state["hussh:user_id"] = USER
        with pod_chat_session_scope(
            PodChatSessionAccess(USER, owner.sessions, owner.require_access)
        ):
            result = await rename_chat("secondary", "Plans", ctx)
            previous_head = len(await pod["log"].replay())
            repeated = await rename_chat("secondary", "Plans", ctx)
            assert len(await pod["log"].replay()) == previous_head
            assert repeated["undoable"] is False
            assert repeated["directive"]["payload"]["titleRevision"] is None
        assert result["status"] == "ok" and result["undoable"]
        receipt = result["directive"]["payload"]
        assert receipt["previousTitle"] == "Generated title"
        revision = receipt["titleRevision"]
    monkeypatch.setattr(pod_agui_context, "_projection", None)
    listed = client.get(endpoint + USER, headers=headers).json()["conversations"]
    renamed = next(row for row in listed if row["id"] == "secondary")
    assert renamed["title"] == "Plans" and renamed["title_revision"] == revision

    def change(chat="secondary", **kwargs):
        return client.patch(endpoint + chat, headers=headers, json=kwargs)

    # No-op submissions must not reissue the prior action's Undo.
    for fields in ({"title": " Plans "}, {"title": "Plans", "category": "work"}):
        unchanged = change(**fields).json()
        assert unchanged["title"] == "Plans"
        if "category" in fields:
            assert unchanged["category"] == fields["category"]
        assert unchanged["title_revision"] is None and unchanged["undoable"] is False
    listed = client.get(endpoint + USER, headers=headers).json()["conversations"]
    assert next(row for row in listed if row["id"] == "secondary")["title_revision"] == revision

    undo = {"undo_title_revision": revision}
    assert change("other", **undo).status_code == 409
    assert change("main", **undo).status_code == 409
    assert change("main", title="Home").status_code == 409
    assert change(**undo, title="Override").status_code == 422
    assert change(**undo, category=None).status_code == 422
    assert client.patch(endpoint + "secondary", headers=auth, json=undo).status_code == 403
    assert change(category="other").status_code == 200
    restored = change(**undo).json()
    assert restored["title"] == "Generated title" and restored["title_revision"] is None
    assert not restored["undoable"]
    assert change(**undo).status_code == 409

    first = change(title="Version one").json()
    assert first["undoable"] and first["title_revision"]
    assert change(title="Version two").status_code == 200
    latest = change(title="Version one").json()
    assert first["title_revision"] != latest["title_revision"]
    assert change(undo_title_revision=first["title_revision"]).status_code == 409
    assert change(undo_title_revision=latest["title_revision"]).json()["title"] == "Version two"
    sealed = json.dumps(await pod["log"].replay())
    assert "Version two" not in sealed and revision not in sealed

    capped = client.get(f"{endpoint}{USER}?limit=2", headers=headers)
    assert capped.status_code == 200
    capped_payload = capped.json()
    assert len(capped_payload["conversations"]) == 2
    assert capped_payload["total_count"] == 3
    assert capped_payload["focused_count"] == 2


@pytest.mark.parametrize("placement", ["owner-cloud", "private-sandbox"])
def test_shopping_runs_only_for_this_pods_held_owner_app_session(pod, monkeypatch, placement):
    from api.routes.one import pod_shopping
    from hushh_mcp.services import pod_authority_store

    client = pod["client"]
    client.app.include_router(pod_shopping.router)
    if placement == "owner-cloud":
        monkeypatch.setenv("HUSSH_POD_KMS_KEY", "fixture-owner-kms-key")
    else:
        monkeypatch.setenv("HUSSH_SANDBOX_PROFILE", "virgin_pool_v1")
        monkeypatch.setenv("HUSSH_LEASE_ID", "test-lease")
    monkeypatch.setattr(pod_authority_store, "active_authority_store", lambda: pod["store"])
    url = "/api/one/pod/shopping/catalogs"
    assert client.get(url).status_code == 401
    assert client.get(url, headers={"X-Consent-Token": "hub-token"}).status_code == 403
    if placement == "owner-cloud":
        device = _admit(client, Subject("shopping_device", "macos"))
        assert client.get(url, headers=_auth(device)).status_code == 403
    app_subject = Subject("shopping_owner", "web")
    binding = app_subject.binding()
    if placement == "private-sandbox":
        binding["deployment_target"] = "ace"
    owner = _admit(client, app_subject, binding)
    assert "session" in owner, owner
    response = client.get(url, headers=_auth(owner))
    assert response.status_code == 200, response.text
    assert response.headers["cache-control"] == "private, no-store"
    assert any(row["id"] == "kitchen" for row in response.json()["catalogs"])
    # Only public retailer responses are fixtures. Admission, search, filtering and HTTP run live.
    from hushh_mcp.services.shopping import search
    from hushh_mcp.services.shopping.quote_cache import QuoteCache

    calls = []

    async def retailer_document(_client, target):
        from urllib.parse import parse_qs, urlparse

        uri = urlparse(target)
        assert uri.netloc == "fellowproducts.com"
        calls.append(uri.path)
        if uri.path == "/cart.js":
            return {"currency": "USD"}
        if uri.path == "/search/suggest.json":
            assert parse_qs(uri.query)["q"] == ["espresso press"]
            return {"resources": {"results": {"products": [{"handle": "press"}]}}}
        assert uri.path == "/products/press.js"
        return {
            "title": "Espresso press",
            "handle": "press",
            "variants": [{"id": 4, "title": "Steel", "price": 2900, "available": True}],
        }

    monkeypatch.setattr(search, "_json", retailer_document)
    monkeypatch.setattr(search, "quote_cache", QuoteCache())
    search_url = url.removesuffix("catalogs") + "search"
    body = {"product": "espresso press", "catalog": "kitchen", "budget_cents": 3000}
    assert client.post(search_url, json=body).status_code == 401
    matched = client.post(search_url, headers=_auth(owner), json=body)
    assert matched.status_code == 200 and matched.json()["offers"][0]["cents"] == 2900
    assert matched.headers["cache-control"] == "private, no-store"
    assert sorted(calls) == ["/cart.js", "/products/press.js", "/search/suggest.json"]
    rejected = client.post(search_url, headers=_auth(owner), json={**body, "budget_cents": 2899})
    assert rejected.json()["status"] == "no_match" and len(calls) == 3
    monkeypatch.setattr(pod_shopping, "pod_owner_user_id", lambda: "different-owner")
    assert client.get(url, headers=_auth(owner)).status_code == 403
    assert client.post(search_url, headers=_auth(owner), json=body).status_code == 403
    assert len(calls) == 3


@pytest.mark.parametrize(
    ("change", "status"),
    [
        ("stalled", 408),
        ("trickling", 408),
        ("revoked", 403),
        ("expired", 401),
        ("fenced", 503),
        ("placement", 404),
        ("inflight", 403),
    ],
)
async def test_shopping_rechecks_owner_after_request_body(pod, monkeypatch, change, status):
    import asyncio
    from unittest.mock import AsyncMock

    from httpx import ASGITransport, AsyncClient

    from api.routes.one import pod_shopping
    from hushh_mcp.services import pod_authority_store

    app = pod["client"].app
    app.include_router(pod_shopping.router)
    monkeypatch.setenv("HUSSH_POD_KMS_KEY", "fixture-owner-kms-key")
    monkeypatch.setattr(pod_authority_store, "active_authority_store", lambda: pod["store"])
    subject = Subject("shopping_stream_owner", "web")
    session = _admit(pod["client"], subject)
    authority = pod["authority"]

    async def completed_quote(*args, **kwargs):
        if change == "inflight":
            await authority.revoke_subject(subject.subject_id)
        return {"status": "found", "offers": [{"product": "kettle"}]}

    lookup = AsyncMock(side_effect=completed_quote)
    monkeypatch.setattr(pod_shopping, "search_offers", lookup)

    async def chunks():
        yield b'{"product":"kettle",'
        if change == "stalled":
            await asyncio.Event().wait()
        elif change == "trickling":
            for _ in range(20):
                await asyncio.sleep(0.01)
                yield b" "
        elif change == "revoked":
            await authority.revoke_subject(subject.subject_id)
        elif change == "expired":
            monkeypatch.setattr(authority, "_clock", lambda: time.time() + 86400)
        elif change == "fenced":
            await claim_incarnation(authority.lease._store, DEK, instance_id="replacement")
        elif change == "placement":
            monkeypatch.delenv("HUSSH_POD_KMS_KEY")
        yield b'"catalog":"kitchen"}'

    if change in {"stalled", "trickling"}:
        monkeypatch.setattr(pod_shopping, "SEARCH_BODY_TIMEOUT_SECONDS", 0.05)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="https://pod") as client:
        response = await asyncio.wait_for(
            client.post("/api/one/pod/shopping/search", headers=_auth(session), content=chunks()), 2
        )
    assert response.status_code == status, response.text
    if change == "inflight":
        lookup.assert_awaited_once()
        assert "offers" not in response.json()
    else:
        lookup.assert_not_awaited()
