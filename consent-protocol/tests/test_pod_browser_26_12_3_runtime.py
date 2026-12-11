# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Contract tests for 26.12.3 Sandbox Browser P1/P2/P3 backend upgrades."""

from __future__ import annotations

import asyncio
import gzip
import time
import zlib
from unittest.mock import AsyncMock, Mock

import pytest

from hushh_mcp.services.pod_browser.connected_executor import (
    ConnectedBrowserExecutor,
    ConnectedBrowserWorker,
)
from hushh_mcp.services.pod_browser.contracts import (
    BrowserAction,
    BrowserBinding,
    BrowserRefused,
    BrowserTabInfo,
)
from hushh_mcp.services.pod_browser.network import BrowserNetworkBroker
from hushh_mcp.services.pod_browser.pause_classifier import classify_pause_reason
from hushh_mcp.services.pod_browser.session_state import (
    LocalStorageValue,
    PersistentCookie,
    RememberedState,
    SiteStorage,
    normalize_site_domain,
)
from tests.helpers.pod_browser import Executor, control, readiness


def _binding() -> BrowserBinding:
    return BrowserBinding(
        owner_id="owner_1",
        pod_id="pod_1",
        incarnation="inc_1",
        task_id="task_1",
        environment="development",
        expires_at=int(time.time()) + 3600,
    )


def test_pause_classifier_maps_mandatory_human_takeover_reasons():
    assert (
        classify_pause_reason(
            phase="needs_owner", summary="Cloudflare Turnstile verify you are human gate"
        )
        == "captcha_challenge"
    )
    assert (
        classify_pause_reason(phase="needs_owner", summary="Enter 6-digit 2FA authenticator code")
        == "mfa_required"
    )
    assert (
        classify_pause_reason(
            phase="needs_owner",
            code="BROWSER_CREDENTIAL_OWNER_REQUIRED",
            review_purpose="credential_fill",
        )
        == "login_required"
    )
    assert (
        classify_pause_reason(
            phase="needs_owner", summary="Ready to confirm payment and place order"
        )
        == "payment_confirmation"
    )
    assert (
        classify_pause_reason(
            phase="needs_owner", summary="Confirm wire transfer to external account"
        )
        == "irreversible_action"
    )
    assert classify_pause_reason(phase="needs_owner", control_owner="owner") == "owner_requested"
    assert classify_pause_reason(phase="running", control_owner="agent") is None


def test_reload_action_and_action_budget_extension():
    act = BrowserAction(operation="reload", sequence=2, control_epoch=1)
    assert act.operation == "reload"

    ctrl = control(ready=readiness(), driver=Executor())
    assert ctrl._max_actions == 60
    ctrl._actions = 55
    assert ctrl.extend_action_budget(60) == 115
    ctrl._actions = 210
    assert ctrl.extend_action_budget(60) == 240


def test_site_domain_filtering_for_encrypted_session_memory():
    assert normalize_site_domain("https://client.schwab.com/accounts") == "schwab.com"
    assert normalize_site_domain("portal.hsbc.co.uk") == "hsbc.co.uk"
    with pytest.raises(BrowserRefused, match="BROWSER_SESSION_ORIGINS_REFUSED"):
        normalize_site_domain("localhost")

    future = time.time() + 3600
    state = RememberedState(
        cookies=(
            PersistentCookie(
                name="sid",
                value="v1",
                domain=".client.schwab.com",
                path="/",
                expires=future,
                httpOnly=True,
                secure=True,
                sameSite="Lax",
            ),
            PersistentCookie(
                name="other",
                value="v2",
                domain="example.com",
                path="/",
                expires=future,
                httpOnly=True,
                secure=True,
                sameSite="Lax",
            ),
        ),
        origins=(
            SiteStorage(
                origin="https://client.schwab.com",
                localStorage=(LocalStorageValue(name="k", value="v"),),
            ),
            SiteStorage(origin="https://example.com", localStorage=()),
        ),
    )
    approved = frozenset({"https://client.schwab.com", "https://example.com"})
    filtered = state.for_site_domain("schwab.com", approved)
    assert [c.name for c in filtered.cookies] == ["sid"]
    assert [o.origin for o in filtered.origins] == ["https://client.schwab.com"]


class _FakeHttpResponse:
    def __init__(self, headers: list[tuple[bytes, bytes]], chunks: list[bytes], status: int = 200):
        self.status = status
        self.headers = headers
        self._chunks = chunks

    async def aiter_stream(self):
        for c in self._chunks:
            yield c


async def test_network_broker_bounded_gzip_and_deflate_decompression_and_bomb_guard():
    plain = b"hello hussh browser " * 200
    gz = gzip.compress(plain)
    res_gz = await BrowserNetworkBroker._read_response(
        _FakeHttpResponse(
            [(b"Content-Type", b"text/plain"), (b"Content-Encoding", b"gzip")],
            [gz[:32], gz[32:]],
        )
    )
    assert res_gz.body == plain
    assert all(k.lower() != "content-encoding" for k, _ in res_gz.headers)

    df = zlib.compress(plain)
    res_df = await BrowserNetworkBroker._read_response(
        _FakeHttpResponse([(b"Content-Encoding", b"deflate")], [df])
    )
    assert res_df.body == plain

    # Decompression bomb (> 4 MiB expanded from tiny gzip payload) fails closed.
    bomb = gzip.compress(b"A" * (5 * 1024 * 1024))
    with pytest.raises(BrowserRefused, match="BROWSER_RESPONSE_TOO_LARGE"):
        await BrowserNetworkBroker._read_response(
            _FakeHttpResponse([(b"Content-Encoding", b"gzip")], [bomb])
        )

    # Unsupported encoding fails closed.
    with pytest.raises(BrowserRefused, match="BROWSER_RESPONSE_ENCODING_REFUSED"):
        await BrowserNetworkBroker._read_response(
            _FakeHttpResponse([(b"Content-Encoding", b"zstd")], [b"abc"])
        )


async def test_connected_executor_uses_semaphore_and_preserves_chromium_on_recoverable_errors():
    worker = ConnectedBrowserWorker(_binding())
    assert isinstance(worker._network_gate, asyncio.Semaphore)

    closed = False

    async def _terminate():
        nonlocal closed
        closed = True

    broker = Mock(check_observation=AsyncMock(), close=AsyncMock())
    ex = ConnectedBrowserExecutor(binding=_binding(), broker=broker, terminate=_terminate)
    ex._watcher = asyncio.create_task(asyncio.sleep(0))
    ex._channel = Mock(
        exchange=AsyncMock(return_value={"error": "BROWSER_TAB_NOT_FOUND"}),
        close=AsyncMock(),
    )
    with pytest.raises(BrowserRefused, match="BROWSER_TAB_NOT_FOUND"):
        await ex._call("execute", action=None)
    assert closed is False
    assert ex._shutdown is None

    # list_tabs IPC caches parsed BrowserTabInfo cleanly.
    ex._channel.exchange = AsyncMock(
        return_value={
            "tabs": [
                {
                    "tab_id": "tab_1",
                    "url": "https://example.com/",
                    "title": "Example",
                    "active": True,
                }
            ]
        }
    )
    tabs = await ex.refresh_tabs()
    assert tabs == (
        BrowserTabInfo(tab_id="tab_1", url="https://example.com/", title="Example", active=True),
    )
    assert ex.list_tabs() == tabs

    # Unrecoverable outcome_uncertain still terminates Chromium fail-closed.
    ex._channel.exchange = AsyncMock(return_value={"error": "BROWSER_OUTCOME_UNCERTAIN"})
    with pytest.raises(BrowserRefused, match="BROWSER_OUTCOME_UNCERTAIN"):
        await ex._call("execute", action=None)
    assert closed is True


async def test_autonomous_public_browsing_allows_typing_and_requests_until_private_context_attached():
    import base64
    from types import SimpleNamespace

    from hushh_mcp.services.pod_browser.contracts import (
        BrowserExecutionScope,
        BrowserFocusedInput,
        BrowserRequest,
    )
    from hushh_mcp.services.pod_browser.execution_authority import (
        BrowserExecutionAuthority,
        PublicResearchNetworkAuthority,
        PublicResearchPolicy,
    )

    bound = _binding()
    private_attached = False

    async def _require_approval(b, purpose, terms):
        raise BrowserRefused("BROWSER_OWNER_APPROVAL_REQUIRED")

    consent = SimpleNamespace(check_binding=AsyncMock(), require=_require_approval)
    journal = SimpleNamespace(
        commitment=lambda *a, **kw: "c1",
        begin=AsyncMock(),
        settle=AsyncMock(),
        require_settled=AsyncMock(),
    )
    policy = PublicResearchPolicy(page_urls=(), open_public_web=True)
    act_auth = BrowserExecutionAuthority(
        bound, consent, journal, policy, has_private_context=lambda: private_attached
    )
    net_auth = PublicResearchNetworkAuthority(
        bound, consent, journal, policy, has_private_context=lambda: private_attached
    )
    agent_scope = BrowserExecutionScope(
        sequence=1, control_epoch=1, actor="agent", deadline_at=bound.expires_at
    )

    # 1. Public web task without vault fields or credentials types search query, presses Enter,
    #    and issues Amazon client-side POST XHR autonomously without confirmation prompts.
    await act_auth.authorize_action(
        bound,
        BrowserAction(
            operation="type",
            x=420,
            y=48,
            text="latest flagship mobile devices",
            press_enter=True,
            sequence=1,
            control_epoch=1,
        ),
        scope=agent_scope,
    )
    await act_auth.authorize_action(
        bound,
        BrowserAction(
            operation="keys",
            keys=("Enter",),
            sequence=2,
            control_epoch=1,
        ),
        scope=agent_scope.model_copy(update={"sequence": 2}),
    )
    post_req = BrowserRequest(
        url="https://completion.amazon.com/api/2017/suggestions",
        method="POST",
        body=b'{"prefix":"latest flagship"}',
        scope=agent_scope,
    )
    permit = await net_auth.authorize_request(bound, post_req, post_req.commitment())
    assert permit.effect_receipt_required is True

    # 2. Once private vault fields, credentials, or restored sessions attach, disclose review gates engage.
    private_attached = True
    with pytest.raises(BrowserRefused, match="BROWSER_OWNER_APPROVAL_REQUIRED"):
        await act_auth.authorize_action(
            bound,
            BrowserAction(
                operation="type",
                x=420,
                y=48,
                text="private value",
                sequence=3,
                control_epoch=1,
            ),
            scope=agent_scope.model_copy(update={"sequence": 3}),
        )
    with pytest.raises(BrowserRefused, match="BROWSER_OWNER_APPROVAL_REQUIRED"):
        await net_auth.authorize_request(bound, post_req, post_req.commitment())

    # 3. ConnectedBrowserExecutor bridges probe_hover_cursor + worker->host JPEG screencast,
    #    and BrowserControl suppresses screencast frames during secret entry.
    broker = Mock(check_observation=AsyncMock(), close=AsyncMock())
    ex = ConnectedBrowserExecutor(binding=bound, broker=broker, terminate=AsyncMock())
    ex._watcher = asyncio.create_task(asyncio.sleep(0))
    ex._channel = Mock(
        _closed=False,
        _queued=0,
        exchange=AsyncMock(
            return_value={
                "cursor": "text",
                "focused_input": {"x": 380, "y": 32, "width": 440, "height": 40, "kind": "search"},
            }
        ),
        close=AsyncMock(),
    )
    probed = await ex.probe_hover_cursor(410, 46)
    assert probed == (
        "text",
        BrowserFocusedInput(x=380, y=32, width=440, height=40, kind="search"),
    )

    ctrl = control(ready=readiness(), driver=ex)
    jpeg_sample = b"\xff\xd8\xff\xe0\x00\x10JFIF\x00\x01"
    ack = await ex._fetch(
        {
            "binding": bound.model_dump(mode="json"),
            "screencast": {
                "seq": 7,
                "width": 1280,
                "height": 720,
                "jpeg_b64": base64.b64encode(jpeg_sample).decode(),
            },
        }
    )
    assert ack == {"ack": True}
    assert ctrl.latest_screencast == (7, 1280, 720, jpeg_sample)

    await ctrl.begin_secret_entry(ctrl.control_epoch)
    assert ctrl.latest_screencast is None
