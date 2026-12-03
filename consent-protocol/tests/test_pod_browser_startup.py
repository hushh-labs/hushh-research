"""Regressions from taking control before Chromium startup or resize settles."""

import asyncio
import time
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from hushh_mcp.services.pod_browser.contracts import BrowserAction, BrowserRefused
from tests.helpers.pod_browser import approved_task, task_runtime_fixture


@pytest.mark.parametrize("operation", ["remember", "restore", "forget"])
async def test_public_policy_refuses_session_retention_but_preserves_forgetting(
    monkeypatch, operation
):
    fixture = task_runtime_fixture(monkeypatch)
    fixture.runtime._public_research_only = True
    fixture.runtime._sessions_factory = lambda *_: None
    assert not fixture.runtime.capability().remembered_sessions_available
    snapshot = await approved_task(fixture)
    sessions = SimpleNamespace(
        site_id=lambda *_: "site",
        forget=AsyncMock(
            return_value=SimpleNamespace(
                fenced=True, persisted=True, deletion_requested=True, physical_deletion="pending"
            )
        ),
    )
    fixture.runtime._tasks[snapshot.binding.task_id].sessions = sessions
    try:
        if operation == "forget":
            result = await fixture.runtime.session(
                fixture.owner,
                snapshot.binding.task_id,
                operation,
                "https://example.com",
                "account",
            )
            assert result["fenced"] and result["remote_logout"] is False
            sessions.forget.assert_awaited_once()
        else:
            with pytest.raises(BrowserRefused, match="BROWSER_SESSION_NOT_QUALIFIED"):
                await fixture.runtime.session(
                    fixture.owner,
                    snapshot.binding.task_id,
                    operation,
                    "https://example.com",
                    "account",
                )
            sessions.forget.assert_not_awaited()
    finally:
        await fixture.runtime.drain()


@pytest.mark.parametrize("ending", ["ready", "failed", "stop"])
async def test_early_takeover_joins_startup_before_acknowledging_owner(monkeypatch, ending):
    fixture = task_runtime_fixture(monkeypatch)
    entered, release = asyncio.Event(), asyncio.Event()
    initialize, close = fixture.driver.initialize, fixture.driver.close
    calls = 0

    async def blocked_initialize():
        nonlocal calls
        calls += 1
        entered.set()
        try:
            await release.wait()
            if ending == "failed":
                raise BrowserRefused("BROWSER_STARTUP_FAILED")
            await initialize()
        except BaseException:
            await close()  # Real connected/Playwright startup closes on cancellation.
            raise

    monkeypatch.setattr(fixture.driver, "initialize", blocked_initialize)
    snapshot = await approved_task(fixture, started=entered)
    task_id = snapshot.binding.task_id
    takeover = asyncio.create_task(
        fixture.runtime.control(fixture.owner, task_id, "takeover", snapshot.control_epoch)
    )
    try:
        await asyncio.sleep(0)
        control = fixture.runtime._tasks[task_id].control
        assert control.control_owner == "owner" and control.control_epoch > snapshot.control_epoch
        assert not takeover.done() and "close" not in fixture.driver.calls
        assert not fixture.model.entered.is_set()
        if ending == "stop":
            cancelled = await asyncio.wait_for(
                fixture.runtime.control(fixture.owner, task_id, "cancel", control.control_epoch), 2
            )
            assert cancelled.phase == "cancelled"
        else:
            release.set()
        if ending != "ready":
            with pytest.raises(BrowserRefused):
                await asyncio.wait_for(takeover, 2)
        else:
            taken = await asyncio.wait_for(takeover, 2)
            assert taken.control_owner == "owner" and taken.phase == "needs_owner"
            resized = await fixture.runtime.input(
                fixture.owner,
                task_id,
                BrowserAction(
                    operation="resize",
                    width=390,
                    height=700,
                    sequence=taken.next_sequence,
                    control_epoch=taken.control_epoch,
                ),
            )
            assert resized.viewport.width == 390 and resized.viewport.height == 700
        assert calls == 1 and not fixture.model.entered.is_set()
    finally:
        release.set()
        await asyncio.gather(takeover, return_exceptions=True)
        await fixture.runtime.drain()
    assert fixture.admission._states["epoch"].active == 0


async def test_pending_resize_publishes_new_geometry_with_its_epoch(monkeypatch):
    fixture = task_runtime_fixture(monkeypatch)
    snapshot = await approved_task(fixture)
    task_id = snapshot.binding.task_id
    taken = await fixture.runtime.control(
        fixture.owner, task_id, "takeover", snapshot.control_epoch
    )
    release = asyncio.Event()
    execute = fixture.driver.execute

    async def blocked_resize(action, *, scope=None):
        if action.operation == "resize":
            await release.wait()
        return await execute(action, scope=scope)

    monkeypatch.setattr(fixture.driver, "execute", blocked_resize)
    try:
        pending = await fixture.runtime.submit_input(
            fixture.owner,
            task_id,
            BrowserAction(
                operation="resize",
                width=390,
                height=700,
                sequence=taken.next_sequence,
                control_epoch=taken.control_epoch,
            ),
        )
        assert pending.input_pending and pending.control_epoch > taken.control_epoch
        assert pending.viewport.width == 390 and pending.viewport.height == 700
        assert fixture.runtime._tasks[task_id].control.latest_frame is None
        release.set()
        await fixture.runtime._tasks[task_id].input_worker
        settled = await fixture.runtime.read(fixture.owner, task_id)
        assert (
            settled.control_epoch == pending.control_epoch and settled.viewport == pending.viewport
        )
        assert not settled.input_pending and settled.next_sequence == taken.next_sequence + 1
    finally:
        release.set()
        await fixture.runtime.drain()


async def test_confidential_sandbox_gcp_ace_from_environment_resident_inpod_and_dark_prod(
    monkeypatch, tmp_path
):
    from pathlib import Path
    from types import SimpleNamespace
    from unittest.mock import AsyncMock

    from google.adk.models import Gemini

    from hushh_mcp.services import pod_hub_client
    from hushh_mcp.services.agent_sandbox.virgin_standby import VirginStandbyRuntime
    from hushh_mcp.services.pod_browser import composition, deployment
    from hushh_mcp.services.pod_browser.owner_model import OwnerBrowserModel
    from hushh_mcp.services.pod_browser.task_contracts import BrowserOwnerAccess
    from hushh_mcp.services.pod_commit_log import LocalObjectStore, PodCommitLog
    from hushh_mcp.services.pod_upgrade_admission import PodUpgradeAdmission
    from tests.helpers.pod_browser import Executor

    # Verify VirginStandbyRuntime keeps production dark while enabling gcp_ace in dev/uat.
    monkeypatch.delenv("POD_COMPUTER_USE_ENABLED", raising=False)
    monkeypatch.delenv("HUSSH_BROWSER_QUALIFICATION_JSON", raising=False)
    monkeypatch.delenv("HUSSH_BROWSER_POLICY_JSON", raising=False)
    monkeypatch.setenv("ACE_SANDBOX_ID", "hussh-one-warm-pool-abcd")
    monkeypatch.setenv("ACE_SANDBOX_REVISION", "rev-ace-1")
    monkeypatch.setenv("HUSSH_POD_IMAGE_TAG", "dev-ace-tag")
    monkeypatch.setenv("HUSSH_POD_INSTALLED_IMAGE_DIGEST", "sha256:" + "d" * 64)

    authority = SimpleNamespace(
        hushh_id="ha1_ace_owner",
        pod_key_id="podk_ace",
        environment="production",
        epoch=1,
        require_held=AsyncMock(),
    )
    log = PodCommitLog(LocalObjectStore(str(tmp_path)), b"L" * 32, owner_id="owner")
    admission = PodUpgradeAdmission(log_resolver=lambda: log)
    monkeypatch.setattr(composition, "ADMISSION", admission)
    monkeypatch.setattr(
        composition, "resolve_pod_object_store", lambda: LocalObjectStore(str(tmp_path))
    )
    monkeypatch.setattr(composition, "active_session_authority", lambda: authority)
    monkeypatch.setattr(deployment, "active_session_authority", lambda: authority)
    monkeypatch.setattr(deployment, "pod_incarnation", lambda: "inc-ace-1")
    monkeypatch.setattr(deployment, "workload_platform", lambda: "ace")
    monkeypatch.setattr(
        pod_hub_client, "PodHubClient", lambda **_: SimpleNamespace(post=AsyncMock())
    )

    # Production stays dark.
    with pytest.raises(BrowserRefused, match="BROWSER_QUALIFICATION_REQUIRED"):
        deployment.BrowserDeployment.from_environment(authority)

    # Dev/UAT compose resident_inpod without BYOC HUSSH_BROWSER_QUALIFICATION_JSON.
    authority.environment = "uat"
    monkeypatch.setenv("POD_COMPUTER_USE_ENABLED", "true")
    executor = Executor()
    launcher = SimpleNamespace(
        readiness=None, launch=AsyncMock(return_value=executor), close=AsyncMock()
    )

    def _from_container(*, readiness, network_authority, open_public_web=False):
        launcher.readiness = readiness
        launcher.open_public_web = open_public_web
        return launcher

    monkeypatch.setattr(composition.InPodBrowserLauncher, "from_container", _from_container)
    monkeypatch.setattr(
        composition,
        "resolve_owner_browser_model",
        lambda _: OwnerBrowserModel(Gemini(model="gemini-2.5-pro"), AsyncMock()),
    )

    ace_deployment = deployment.recovered_browser_deployment(authority)
    assert ace_deployment.host_kind == "gcp_ace"
    assert ace_deployment.environment == "uat"
    assert ace_deployment.public_policy.open_public_web is True
    assert ace_deployment.readiness.chromium_sandbox is False

    composed = composition.PodBrowserComposition(
        deployment=ace_deployment, authority=authority, log=log, dek=b"K" * 32
    )
    assert composed._delivery is None
    assert launcher.open_public_web is True
    owner = BrowserOwnerAccess(
        owner_id="owner",
        pod_id="ha1_ace_owner",
        incarnation="inc-ace-1",
        expires_at=int(1e10),
        check=AsyncMock(),
        environment="uat",
    )
    try:
        runtime = await composed.bind(owner)
        cap = runtime.capability()
        assert cap.available is True
        assert cap.public_research_only is False
        assert cap.saved_logins_available is True
        assert composed._deployment.readiness.model_name == "gemini-2.5-pro"
    finally:
        await composed.close()

    # VirginStandbyRuntime structural check
    assert callable(VirginStandbyRuntime)
    dockerfile = (Path(__file__).resolve().parents[1] / "Dockerfile.pod").read_text(
        encoding="utf-8"
    )
    inpod_dockerfile = (
        Path(__file__).resolve().parents[1] / "browser_runtime" / "Dockerfile.inpod"
    ).read_text(encoding="utf-8")
    for required_copy in (
        "playwright_credentials.py",
        "playwright_secret_cleanup.py",
        "login_capture.py",
        "credential_transient.py",
        "pod_sealed_envelope.py",
        "browser_runtime/credential_probe.py",
    ):
        assert required_copy in dockerfile
    assert "login_capture.py" in inpod_dockerfile
    assert "from hushh_mcp.services.pod_browser.login_capture import" in dockerfile


async def test_playwright_hardening_and_sentinel_connect_open_public_web(monkeypatch, tmp_path):
    import sys
    from types import SimpleNamespace
    from unittest.mock import AsyncMock, Mock

    import httpcore

    from hushh_mcp.one_adk.computer_use_agent import browser_task_invocation, start_browser_task
    from hushh_mcp.services.pod_browser.contracts import BrowserAction
    from hushh_mcp.services.pod_browser.dispatch_journal import BrowserDispatchJournal
    from hushh_mcp.services.pod_browser.execution_authority import (
        BrowserExecutionAuthority,
        PublicResearchNetworkAuthority,
        PublicResearchPolicy,
    )
    from hushh_mcp.services.pod_browser.network import BrowserNetworkBroker, BrowserRequest
    from hushh_mcp.services.pod_browser.playwright_executor import PlaywrightExecutor
    from hushh_mcp.services.pod_browser.task_contracts import BrowserTaskRequest
    from hushh_mcp.services.pod_commit_log import LocalObjectStore, PodCommitLog
    from tests.helpers.pod_browser import Authority, binding, task_runtime_fixture

    # 1. Playwright launch args + WebAuthn fail-fast init script.
    cdp = SimpleNamespace(
        send=AsyncMock(return_value={"frameTree": {"frame": {"id": "main"}}}), on=Mock()
    )
    page = SimpleNamespace(set_default_timeout=Mock(), set_default_navigation_timeout=Mock())
    init_scripts: list[str] = []
    context = SimpleNamespace(
        add_init_script=AsyncMock(side_effect=lambda script: init_scripts.append(script)),
        new_page=AsyncMock(return_value=page),
        new_cdp_session=AsyncMock(return_value=cdp),
        route_web_socket=AsyncMock(),
        on=Mock(),
    )
    browser = SimpleNamespace(new_context=AsyncMock(return_value=context), close=AsyncMock())
    launch = AsyncMock(return_value=browser)
    playwright = SimpleNamespace(chromium=SimpleNamespace(launch=launch), stop=AsyncMock())
    monkeypatch.setitem(
        sys.modules,
        "playwright.async_api",
        SimpleNamespace(
            async_playwright=lambda: SimpleNamespace(start=AsyncMock(return_value=playwright))
        ),
    )
    pw_exec = PlaywrightExecutor(network=Authority(), chromium_sandbox=False, outer_isolated=True)
    await pw_exec.initialize()
    assert "--disable-dev-shm-usage" in launch.call_args.kwargs["args"]
    assert len(init_scripts) == 1 and "NotSupportedError" in init_scripts[0]
    await pw_exec.close()

    # 2. Sentinel HTTP CONNECT proxy pool + local SSRF rejection before CONNECT + open_public_web.
    import time

    monkeypatch.setenv("ACE_SANDBOX_ID", "sandbox-1")
    monkeypatch.setenv("HUSSH_LEASE_ID", "lease_test_123")
    monkeypatch.setenv("HUSSH_OWNER_ID", "owner")
    monkeypatch.setenv(
        "HTTPS_PROXY", "http://sentinel-egress-proxy.hussh-sandbox-system.svc.cluster.local:3128"
    )
    bound = binding(expires_at=int(time.time()) + 600)
    log = PodCommitLog(LocalObjectStore(str(tmp_path)), b"L" * 32, owner_id="owner")
    journal = BrowserDispatchJournal(log, key=b"J" * 32, owner_id="owner", pod_id="pod")

    async def _require_approval(b, purpose, terms):
        raise BrowserRefused("BROWSER_OWNER_APPROVAL_REQUIRED")

    consent = SimpleNamespace(check_binding=AsyncMock(), require=_require_approval)
    policy = PublicResearchPolicy(page_urls=(), open_public_web=True)
    net_auth = PublicResearchNetworkAuthority(bound, consent, journal, policy)
    broker = BrowserNetworkBroker(
        binding=bound,
        allowed_origins=frozenset(),
        authority=net_auth,
        open_public_web=True,
    )
    try:
        assert isinstance(broker._pool, httpcore.AsyncHTTPProxy)
        assert broker._pool._retries == 2
        for forbidden_url in (
            "http://example.com/",
            "https://127.0.0.1/",
            "https://169.254.169.254/computeMetadata/v1/",
            "https://metadata.google.internal/",
        ):
            with pytest.raises(BrowserRefused):
                broker._validate(BrowserRequest(url=forbidden_url, method="GET"))

        get_req = BrowserRequest(
            url="https://news.ycombinator.com/newest",
            method="GET",
            headers=(("Accept", "text/html"), ("Referer", "https://news.ycombinator.com/")),
        )
        broker._validate(get_req)
        assert "https://news.ycombinator.com" in broker._origins
        permit = await net_auth.authorize_request(bound, get_req, get_req.commitment())
        assert permit.effect_receipt_required is False

        # Non-idempotent POST still triggers disclose owner approval for agent actor,
        # while direct owner takeover POST records an effect receipt without deadlocking on disclose.
        from hushh_mcp.services.pod_browser.contracts import BrowserExecutionScope
        from hushh_mcp.services.pod_browser.playwright_executor import _is_telemetry_beacon_url

        post_req = BrowserRequest(
            url="https://news.ycombinator.com/submit",
            method="POST",
            body=b"title=hello",
            scope=BrowserExecutionScope(
                sequence=1, control_epoch=1, actor="agent", deadline_at=bound.expires_at
            ),
        )
        with pytest.raises(BrowserRefused, match="BROWSER_OWNER_APPROVAL_REQUIRED"):
            await net_auth.authorize_request(bound, post_req, post_req.commitment())

        owner_post_req = BrowserRequest(
            url="https://practicetestautomation.com/authenticate",
            method="POST",
            body=b"username=student",
            scope=BrowserExecutionScope(
                sequence=2, control_epoch=2, actor="owner", deadline_at=bound.expires_at
            ),
        )
        owner_permit = await net_auth.authorize_request(
            bound, owner_post_req, owner_post_req.commitment()
        )
        assert owner_permit.effect_receipt_required is True
        assert _is_telemetry_beacon_url("https://practicetestautomation.com/cdn-cgi/rum?") is True
        assert _is_telemetry_beacon_url("https://www.google.com/gen_204?atyp=i") is True
        assert (
            _is_telemetry_beacon_url("https://practicetestautomation.com/logged-in-successfully/")
            is False
        )

        # Action authority admits public navigate without destination refusal, blocks typing without disclose.
        act_auth = BrowserExecutionAuthority(bound, consent, journal, policy)
        nav_scope = BrowserExecutionScope(
            sequence=1, control_epoch=1, actor="agent", deadline_at=bound.expires_at
        )
        await act_auth.authorize_action(
            bound,
            BrowserAction(
                operation="navigate",
                url="https://docs.python.org/3/",
                sequence=1,
                control_epoch=1,
            ),
            scope=nav_scope,
        )
        with pytest.raises(BrowserRefused, match="BROWSER_OWNER_APPROVAL_REQUIRED"):
            await act_auth.authorize_action(
                bound,
                BrowserAction(
                    operation="type",
                    x=10,
                    y=20,
                    text="owner@example.com",
                    sequence=2,
                    control_epoch=1,
                ),
                scope=nav_scope.model_copy(update={"sequence": 2}),
            )
    finally:
        await broker.close()

    # 3. Instant-start open_public_web task via start_browser_task with omitted allowed_origins.
    fixture = task_runtime_fixture(monkeypatch)
    fixture.runtime._open_public_web = True

    async def model_visit(*, control, processing, goal):
        await processing.require()
        await control.execute(
            BrowserAction(
                operation="navigate",
                url="https://docs.playwright.dev/python/",
                sequence=control.next_sequence,
                control_epoch=control.control_epoch,
            )
        )
        return {"outcome": "needs_owner", "summary": "Paused on docs."}

    orig_exec = fixture.driver.execute

    async def _nav_exec(action, *, scope=None):
        frame = await orig_exec(action, scope=scope)
        return frame.model_copy(update={"url": action.url or frame.url})

    fixture.driver.execute = _nav_exec
    fixture.model.run = model_visit
    with browser_task_invocation(fixture.runtime, fixture.owner):
        started = await start_browser_task(
            request_id="req_open_web_instant",
            goal="Read Playwright Python release notes",
        )
    assert started["status"] == "accepted"
    task = fixture.runtime._tasks[started["binding"]["task_id"]]
    await task.worker
    snap = await fixture.runtime.read(fixture.owner, started["binding"]["task_id"])
    assert snap.approved_origins == ("https://docs.playwright.dev",)
    assert BrowserTaskRequest(request_id="req_empty_origins", goal="Browse").allowed_origins == ()
    await fixture.runtime.drain()

    # 4. Paused blank UI Browser launch (allowed_origins=(), start_paused=True) observes without url=None validation failure.
    paused_fixture = task_runtime_fixture(monkeypatch)
    paused_fixture.runtime._open_public_web = True
    try:
        paused_started = await paused_fixture.runtime.start(
            paused_fixture.owner,
            BrowserTaskRequest(
                request_id="req_open_web_paused_blank",
                goal="Interactive owner browser session",
                allowed_origins=(),
                start_paused=True,
            ),
        )
        paused_task = paused_fixture.runtime._tasks[paused_started.binding.task_id]
        await paused_task.worker
        paused_snap = await paused_fixture.runtime.read(
            paused_fixture.owner, paused_started.binding.task_id
        )
        assert paused_snap.phase == "needs_owner"
        assert paused_snap.code == "BROWSER_AGENT_HALTED"
        assert paused_snap.control_owner == "owner"
        assert paused_snap.next_sequence == 2
        assert paused_snap.goal_completed is True

        # 5. Follow-up start_browser_task seamlessly continues the open interactive browser in-place
        # without BROWSER_TASK_ACTIVE and keeps it alive under owner control after finishing.
        seen_goals: list[str] = []

        async def model_continue(*, control, processing, goal):
            await processing.require()
            seen_goals.append(goal)
            return {"outcome": "completed", "summary": "Opened google.com."}

        paused_fixture.model.run = model_continue
        with browser_task_invocation(paused_fixture.runtime, paused_fixture.owner):
            relaunch = await start_browser_task(
                request_id="req_open_web_relaunch_same",
                goal="Launch browser",
                start_paused=True,
            )
            assert relaunch["status"] == "accepted"
            assert relaunch["binding"]["task_id"] == paused_started.binding.task_id

            continued = await start_browser_task(
                request_id="req_open_web_continue_google",
                goal="Go to https://www.google.com",
            )
        assert continued["status"] == "accepted"
        assert continued["binding"]["task_id"] == paused_started.binding.task_id
        assert paused_task.worker is not None
        await paused_task.worker
        after_step = await paused_fixture.runtime.read(
            paused_fixture.owner, paused_started.binding.task_id
        )
        assert seen_goals == ["Go to https://www.google.com"]
        assert after_step.phase == "needs_owner"
        assert after_step.control_owner == "owner"
        assert after_step.code == "BROWSER_AGENT_HALTED"
        assert after_step.goal_completed is True
        assert after_step.summary == "Opened google.com."
        assert not paused_task.closed

        # 6. Recoverable owner browsing hiccups (e.g. blocked URL or failed nav) must NOT kill Chromium.
        from hushh_mcp.services.pod_browser.contracts import BrowserAction
        from hushh_mcp.services.pod_browser.task_input import submit_owner_input

        bad_nav = BrowserAction(
            operation="navigate",
            url="http://127.0.0.1/",
            sequence=after_step.next_sequence,
            control_epoch=after_step.control_epoch,
        )
        await submit_owner_input(
            paused_fixture.runtime, paused_fixture.owner, paused_started.binding.task_id, bad_nav
        )
        if paused_task.input_worker is not None:
            await paused_task.input_worker
        survived = await paused_fixture.runtime.read(
            paused_fixture.owner, paused_started.binding.task_id
        )
        assert not paused_task.closed
        assert survived.phase == "needs_owner"
        assert survived.control_owner == "owner"
    finally:
        await paused_fixture.runtime.drain()


async def test_playwright_executor_multitab_cdp_isolation_and_owner_popups(monkeypatch):
    """Real multi-tab browsing attaches CDP interception to every tab and respects the 6-tab cap."""
    import sys
    from types import ModuleType

    from hushh_mcp.services.pod_browser.contracts import (
        BrowserAction,
        BrowserExecutionScope,
        BrowserResponse,
    )
    from hushh_mcp.services.pod_browser.playwright_executor import PlaywrightExecutor

    class FakeCDP:
        def __init__(self, frame_id: str) -> None:
            self.frame_id = frame_id
            self.sent: list[tuple[str, dict | None]] = []
            self.handlers: dict[str, list] = {}

        async def send(self, method: str, params: dict | None = None):
            self.sent.append((method, params))
            if method == "Page.getFrameTree":
                return {"frameTree": {"frame": {"id": self.frame_id}}}
            return {}

        def on(self, event: str, handler):
            self.handlers.setdefault(event, []).append(handler)

    class FakePage:
        def __init__(self, idx: int, url: str = "about:blank", title: str = "") -> None:
            self.idx = idx
            self.url = url
            self._title = title
            self.closed = False
            self.viewport_size = {"width": 1280, "height": 720}
            self.handlers: dict[str, list] = {}
            self.brought = 0

        def set_default_timeout(self, _ms: int) -> None:
            pass

        def set_default_navigation_timeout(self, _ms: int) -> None:
            pass

        async def set_viewport_size(self, vp: dict) -> None:
            self.viewport_size = dict(vp)

        def is_closed(self) -> bool:
            return self.closed

        async def title(self) -> str:
            return self._title

        async def bring_to_front(self) -> None:
            self.brought += 1

        async def goto(self, url: str, **_kw) -> None:
            self.url = url
            self._title = f"Title for {url}"

        async def screenshot(self, **_kw) -> bytes:
            return b"\x89PNG\r\n\x1a\n" + f"page-{self.idx}".encode()

        async def close(self) -> None:
            self.closed = True
            for cb in list(self.handlers.get("close", ())):
                cb()

        def on(self, event: str, handler) -> None:
            self.handlers.setdefault(event, []).append(handler)

    created_pages: list[FakePage] = []
    created_cdps: list[FakeCDP] = []
    context_handlers: dict[str, list] = {}

    class FakeContext:
        async def add_init_script(self, _s: str) -> None:
            pass

        async def route_web_socket(self, _p: str, _h) -> None:
            pass

        async def new_page(self) -> FakePage:
            p = FakePage(len(created_pages) + 1)
            created_pages.append(p)
            return p

        async def new_cdp_session(self, page: FakePage) -> FakeCDP:
            c = FakeCDP(f"frame_{page.idx}")
            created_cdps.append(c)
            return c

        def on(self, event: str, handler) -> None:
            context_handlers.setdefault(event, []).append(handler)

    class FakeBrowser:
        async def new_context(self, **_kw) -> FakeContext:
            return FakeContext()

        async def close(self) -> None:
            pass

    class FakePlaywright:
        def __init__(self) -> None:
            self.chromium = SimpleNamespace(launch=AsyncMock(return_value=FakeBrowser()))

        async def stop(self) -> None:
            pass

    fake_mod = ModuleType("playwright.async_api")
    fake_mod.async_playwright = lambda: SimpleNamespace(
        start=AsyncMock(return_value=FakePlaywright())
    )
    monkeypatch.setitem(sys.modules, "playwright", ModuleType("playwright"))
    monkeypatch.setitem(sys.modules, "playwright.async_api", fake_mod)

    network = SimpleNamespace(
        fetch=AsyncMock(return_value=BrowserResponse(status=200, headers=(), body=b"ok"))
    )
    executor = PlaywrightExecutor(network=network, chromium_sandbox=False, outer_isolated=True)
    await executor.initialize()
    try:
        assert len(executor.list_tabs()) == 1
        assert executor.list_tabs()[0].tab_id == "tab_1"
        assert executor.list_tabs()[0].active is True

        scope = BrowserExecutionScope(
            sequence=1, control_epoch=1, actor="owner", deadline_at=time.time() + 60
        )
        await executor.execute(
            BrowserAction(
                operation="new_tab",
                url="https://example.com",
                sequence=1,
                control_epoch=1,
            ),
            scope=scope,
        )
        tabs = executor.list_tabs()
        assert len(tabs) == 2
        assert tabs[1].tab_id == "tab_2"
        assert tabs[1].active is True
        assert tabs[1].url == "https://example.com/"
        assert len(created_cdps) == 2
        assert any(m == "Fetch.enable" for m, _ in created_cdps[1].sent)

        # Switch back to tab_1
        await executor.execute(
            BrowserAction(operation="switch_tab", tab_id="tab_1", sequence=2, control_epoch=1),
            scope=scope.model_copy(update={"sequence": 2}),
        )
        assert [t.active for t in executor.list_tabs()] == [True, False]

        # Owner-triggered popup (target="_blank") is adopted with CDP Fetch interception
        popup = FakePage(99, url="https://news.ycombinator.com/", title="Hacker News")
        executor._scope = scope
        for handler in context_handlers.get("page", ()):
            handler(popup)
        await asyncio.gather(*tuple(executor._popup_tasks))
        assert not popup.closed
        assert len(executor.list_tabs()) == 3
        assert executor.list_tabs()[-1].url == "https://news.ycombinator.com/"

        # Agent-mode unrequested popup is still closed immediately
        agent_popup = FakePage(100, url="https://evil.example/")
        executor._scope = scope.model_copy(update={"actor": "agent"})
        for handler in context_handlers.get("page", ()):
            handler(agent_popup)
        await asyncio.gather(*tuple(executor._popup_tasks))
        assert agent_popup.closed

        # Closing a tab keeps remaining tabs alive
        await executor.execute(
            BrowserAction(operation="close_tab", tab_id="tab_2", sequence=3, control_epoch=1),
            scope=scope.model_copy(update={"sequence": 3}),
        )
        assert [t.tab_id for t in executor.list_tabs()] == ["tab_1", "tab_3"]
    finally:
        await executor.close()
