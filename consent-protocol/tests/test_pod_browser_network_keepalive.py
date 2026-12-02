# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Regression tests for BrowserNetworkBroker keep-alive expiry and stale-tunnel recovery."""

from __future__ import annotations

import time

import httpcore
import pytest

from hushh_mcp.services.pod_browser.contracts import (
    BrowserBinding,
    BrowserExecutionScope,
    BrowserNetworkPermit,
    BrowserRefused,
    BrowserRequest,
)
from hushh_mcp.services.pod_browser.network import BrowserNetworkBroker


class _StubNetworkAuthority:
    def __init__(self) -> None:
        self.dispatched: list[str] = []
        self.settled: list[tuple[str, bool]] = []

    async def check_binding(self, binding: BrowserBinding) -> None:
        return None

    async def check_no_pending_dispatch(self, binding: BrowserBinding) -> None:
        return None

    async def authorize_request(
        self, binding: BrowserBinding, request: BrowserRequest, commitment: str
    ) -> BrowserNetworkPermit:
        return BrowserNetworkPermit(effect_receipt_required=(request.method not in {"GET", "HEAD"}))

    async def authorize_credential_request(
        self, binding: BrowserBinding, request: BrowserRequest, commitment: str, credential
    ) -> BrowserNetworkPermit:
        return BrowserNetworkPermit(effect_receipt_required=True)

    async def journal_dispatch(
        self, binding: BrowserBinding, request: BrowserRequest, commitment: str
    ) -> None:
        self.dispatched.append(commitment)

    async def settle_dispatch(
        self, binding: BrowserBinding, request: BrowserRequest, commitment: str, *, uncertain: bool
    ) -> None:
        self.settled.append((commitment, uncertain))


def _binding() -> BrowserBinding:
    return BrowserBinding(
        task_id="browser_" + "a" * 32,
        owner_id="ha1_owner_keepalive",
        pod_id="pod_keepalive",
        incarnation="inc_1",
        environment="development",
        expires_at=int(time.time()) + 600,
    )


@pytest.mark.asyncio
async def test_browser_network_broker_sets_bounded_keepalive_expiry() -> None:
    authority = _StubNetworkAuthority()
    direct_broker = BrowserNetworkBroker(
        binding=_binding(),
        allowed_origins=frozenset(),
        authority=authority,
        open_public_web=True,
    )
    proxy_broker = BrowserNetworkBroker(
        binding=_binding(),
        allowed_origins=frozenset(),
        authority=authority,
        open_public_web=True,
        proxy_url="http://127.0.0.1:3128",
    )
    try:
        assert getattr(direct_broker._pool, "_keepalive_expiry", None) == 4.0
        assert getattr(proxy_broker._pool, "_keepalive_expiry", None) == 4.0
    finally:
        await direct_broker.close()
        await proxy_broker.close()


@pytest.mark.asyncio
async def test_stale_keepalive_disconnect_retries_once_for_unjournaled_get_only() -> None:
    authority = _StubNetworkAuthority()
    broker = BrowserNetworkBroker(
        binding=_binding(),
        allowed_origins=frozenset(),
        authority=authority,
        open_public_web=True,
        proxy_url="http://127.0.0.1:3128",
    )
    broker.bind_scope_validator(lambda sc: sc.remaining())
    calls = {"get": 0, "post": 0}

    async def fake_handle(req: httpcore.Request) -> httpcore.Response:
        if req.method == b"GET":
            calls["get"] += 1
            if calls["get"] == 1:
                raise httpcore.RemoteProtocolError(
                    "Server disconnected without sending a response."
                )
            return httpcore.Response(200, headers=[(b"content-type", b"text/html")], content=b"ok")
        calls["post"] += 1
        raise httpcore.RemoteProtocolError("Server disconnected during POST.")

    broker._pool.handle_async_request = fake_handle  # type: ignore[method-assign]
    scope = BrowserExecutionScope(
        sequence=1, control_epoch=2, actor="owner", deadline_at=time.time() + 60
    )
    try:
        res = await broker.fetch(
            BrowserRequest(
                scope=scope,
                url="https://practicetestautomation.com/logged-in-successfully/",
                method="GET",
                body=b"",
                headers=(),
            )
        )
        assert res.status == 200
        assert res.body == b"ok"
        assert calls["get"] == 2
        assert authority.dispatched == []

        with pytest.raises(BrowserRefused) as post_err:
            await broker.fetch(
                BrowserRequest(
                    scope=scope,
                    url="https://practicetestautomation.com/submit",
                    method="POST",
                    body=b"username=student",
                    headers=(("Content-Type", "application/x-www-form-urlencoded"),),
                )
            )
        assert post_err.value.code == "BROWSER_OUTCOME_UNCERTAIN"
        assert calls["post"] == 1
        assert len(authority.dispatched) == 1
        assert authority.settled == [(authority.dispatched[0], True)]
    finally:
        await broker.close()
