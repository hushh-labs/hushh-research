# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Targeted regression tests for iPhone Build 208 backend P0/P1 remediations."""

from __future__ import annotations

import asyncio
import json
import logging
import ssl
import time
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock

import httpx
import pytest
from google.adk.events import Event
from google.genai import types

from api.routes.one.pod_mail_followups import brief_events
from hushh_mcp.agents.calendar import tools as calendar_tools
from hushh_mcp.one_adk import native_chat_stream, pod_chat_transport
from hushh_mcp.one_adk.agent_tree import (
    STATE_CONSENT_TOKEN,
    STATE_MEMORY_DIGEST,
    STATE_USER_ID,
    build_one_text_agent,
    forget_personal_memory,
)
from hushh_mcp.one_adk.plaid_connector_tools import (
    STATE_PLAID_CLIENT_READY,
    STATE_PLAID_PENDING,
    before_plaid_connector_tool,
    plaid_after_model,
    plaid_before_model,
    validate_plaid_tool_request,
)
from hushh_mcp.one_adk.queued_input import registry as queued_registry
from hushh_mcp.services.gmail_live_receipts_service import (
    GmailLiveReceiptsService,
    _validated_projection,
)
from hushh_mcp.services.gmail_receipts_service import GmailApiError
from hushh_mcp.services.pod_memory_service import build_pod_memory_service
from hushh_mcp.services.pod_upgrade_admission import PodUpgradeAdmission
from hushh_mcp.services.renaissance_service import RenaissanceService

# ---------------------------------------------------------------------------
# Defect 1a: Plaid connector alias normalization, stripping, and no-crash recovery
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("raw_mirror", "expected"),
    [
        ("investments", "portfolio"),
        ("HOLDINGS", "portfolio"),
        ("investment portfolio", "portfolio"),
        ("recurring", "cashflow"),
        ("cash-flow", "cashflow"),
        ("credit cards", "liabilities"),
        ("checking", "accounts"),
        ("net worth", "summary"),
        ("  ", "all"),
        (None, "all"),
    ],
)
def test_plaid_mirror_alias_normalization(raw_mirror: str | None, expected: str) -> None:
    validated = validate_plaid_tool_request("read_plaid_mirror", {"mirror": raw_mirror})
    assert validated == {"mirror": expected}


def test_plaid_validation_still_rejects_unknown_scope_and_tampered_keys() -> None:
    with pytest.raises(ValueError, match="Invalid Plaid mirror scope"):
        validate_plaid_tool_request("read_plaid_mirror", {"mirror": "crypto_secret_wallet"})
    with pytest.raises(ValueError, match="Unexpected Plaid connector parameters"):
        validate_plaid_tool_request("sync_plaid_connector", {"user_id": "other-owner"})


def test_plaid_before_model_strips_plaid_tools_when_client_not_ready() -> None:
    decls = [
        types.FunctionDeclaration(name="read_plaid_mirror", description="plaid"),
        types.FunctionDeclaration(name="sync_plaid_connector", description="plaid"),
        types.FunctionDeclaration(name="get_market_quotes", description="quotes"),
    ]
    llm_req = SimpleNamespace(
        contents=[],
        config=types.GenerateContentConfig(tools=[types.Tool(function_declarations=decls)]),
        tools_dict={
            "read_plaid_mirror": object(),
            "sync_plaid_connector": object(),
            "get_market_quotes": object(),
        },
    )
    cb_ctx = SimpleNamespace(state={"hussh:user_id": "owner-1", STATE_PLAID_CLIENT_READY: False})
    plaid_before_model(cb_ctx, llm_req)

    remaining_decls = [
        d.name for t in llm_req.config.tools for d in (t.function_declarations or [])
    ]
    assert remaining_decls == ["get_market_quotes"]
    assert set(llm_req.tools_dict) == {"get_market_quotes"}


def test_plaid_after_model_canonicalizes_investments_and_recovers_without_crashing(
    caplog: pytest.LogCaptureFixture,
) -> None:
    # 1. Valid alias ("investments") normalizes to "portfolio" and binds pending call.
    ready_state: dict[str, Any] = {
        "hussh:user_id": "owner-1",
        "hussh:consent_token": "tok",
        STATE_PLAID_CLIENT_READY: True,
        "temp:hussh:native_adk_chat": True,
    }
    call = types.FunctionCall(id="call-1", name="read_plaid_mirror", args={"mirror": "investments"})
    resp = SimpleNamespace(
        partial=False,
        content=types.Content(role="model", parts=[types.Part(function_call=call)]),
    )
    plaid_after_model(SimpleNamespace(state=ready_state), resp)
    assert call.args == {"mirror": "portfolio"}
    assert "call-1" in ready_state[STATE_PLAID_PENDING]

    # 2. Invalid mirror in native mode defers to before_plaid_connector_tool for clean recovery.
    bad_call = types.FunctionCall(id="call-2", name="read_plaid_mirror", args={"mirror": "bogus"})
    bad_resp = SimpleNamespace(
        partial=False,
        content=types.Content(role="model", parts=[types.Part(function_call=bad_call)]),
    )
    plaid_after_model(SimpleNamespace(state=ready_state), bad_resp)
    assert len(bad_resp.content.parts) == 1
    guard = before_plaid_connector_tool(
        SimpleNamespace(name="read_plaid_mirror"),
        {"mirror": "bogus"},
        SimpleNamespace(state=ready_state, function_call_id="call-2"),
    )
    assert guard is not None
    assert guard["status"] == "unavailable"
    assert guard["code"] == "invalid_plaid_request"
    assert "portfolio" in guard["message"]

    # 3. Unready client drops Plaid call and appends visible fallback text instead of raising.
    caplog.set_level(logging.WARNING)
    unready_state: dict[str, Any] = {
        "hussh:user_id": "owner-1",
        STATE_PLAID_CLIENT_READY: False,
    }
    unready_resp = SimpleNamespace(
        partial=False,
        content=types.Content(
            role="model",
            parts=[
                types.Part(
                    function_call=types.FunctionCall(
                        id="call-3", name="read_plaid_mirror", args={"mirror": "portfolio"}
                    )
                )
            ],
        ),
    )
    plaid_after_model(SimpleNamespace(state=unready_state), unready_resp)
    assert all(p.function_call is None for p in unready_resp.content.parts)
    assert any(p.text and "Vault portfolio" in p.text for p in unready_resp.content.parts)
    assert any(
        "one.plaid_call outcome=invalid_dropped reason=client_not_ready" in rec.message
        for rec in caplog.records
    )

    # 4. Exceeding 4 calls in a turn degrades cleanly instead of raising ValueError.
    now = time.time()
    limit_state: dict[str, Any] = {
        "hussh:user_id": "owner-1",
        STATE_PLAID_CLIENT_READY: True,
        STATE_PLAID_PENDING: {
            f"c{i}": {"operation": "read_plaid_mirror", "digest": "x", "issued_at": now}
            for i in range(4)
        },
    }
    fifth_resp = SimpleNamespace(
        partial=False,
        content=types.Content(
            role="model",
            parts=[
                types.Part(
                    function_call=types.FunctionCall(
                        id="c5", name="read_plaid_mirror", args={"mirror": "portfolio"}
                    )
                )
            ],
        ),
    )
    plaid_after_model(SimpleNamespace(state=limit_state), fifth_resp)
    assert any(p.text for p in fifth_resp.content.parts)


# ---------------------------------------------------------------------------
# Defect 1b: RenaissanceService graceful degradation in Private Pod runtime
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_renaissance_service_graceful_without_hub_db_credentials(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    for var in ("DB_USER", "DB_PASSWORD", "DB_HOST", "DB_UNIX_SOCKET", "DB_OFFLINE"):
        monkeypatch.delenv(var, raising=False)
    caplog.set_level(logging.INFO)

    svc = RenaissanceService()
    assert await svc._load_universe_snapshot() is None
    assert await svc.is_investable("IBM") == (False, None)
    assert await svc.get_screening_criteria() == []
    assert await svc.get_screening_context() == ""
    assert await svc.list_members("renaissance_avoid") == []

    avoid = await svc.get_avoid_context("IBM")
    assert avoid["is_avoid"] is False
    assert avoid["screening_available"] is False

    ctx = await svc.get_analysis_context("IBM")
    assert ctx["is_investable"] is False
    assert ctx["screening_available"] is False
    assert ctx["recommendation_bias"] == "NEUTRAL"

    # Zero ERROR logs / tracebacks, single INFO notice.
    assert not any(rec.levelno >= logging.ERROR for rec in caplog.records)
    info_msgs = [
        rec.message for rec in caplog.records if "renaissance_hub_db_unavailable" in rec.message
    ]
    assert len(info_msgs) == 1


@pytest.mark.asyncio
async def test_renaissance_service_keeps_fail_closed_avoid_when_db_injected() -> None:
    class _BrokenDB:
        def table(self, _name: str):
            raise RuntimeError("db offline")

    svc = RenaissanceService()
    svc._db = _BrokenDB()
    with pytest.raises(RuntimeError, match="Renaissance avoid screening unavailable"):
        await svc.get_avoid_context("IBM")


# ---------------------------------------------------------------------------
# Defect 2: Native ADK stream structured PII-free introspection & failure logs
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_native_chat_stream_emits_timing_telemetry_and_failure_warnings_without_pii(
    caplog: pytest.LogCaptureFixture,
) -> None:
    caplog.set_level(logging.INFO)
    admission = PodUpgradeAdmission()

    async def ok_source():
        yield Event(
            author="one",
            invocation_id="inv-1",
            content=types.Content(
                role="model",
                parts=[
                    types.Part(
                        function_call=types.FunctionCall(
                            id="fc-1", name="get_market_quotes", args={"symbols": ["IBM"]}
                        )
                    )
                ],
            ),
        )
        yield Event(
            author="one",
            invocation_id="inv-1",
            content=types.Content(
                role="model",
                parts=[types.Part.from_text(text="IBM secret answer for alice@example.com")],
            ),
        )

    frames = [
        frame
        async for frame in native_chat_stream.native_chat_frames(
            ok_source,
            owner_id="owner-obs",
            conversation_id="conv-obs-ok",
            require_access=AsyncMock(),
            settle=AsyncMock(),
            admission=admission,
        )
    ]
    assert frames[-1] == native_chat_stream._FINISHED
    complete_logs = [
        rec.message for rec in caplog.records if "one_native_chat_turn_complete" in rec.message
    ]
    assert len(complete_logs) == 1
    line = complete_logs[0]
    assert "outcome=done" in line
    assert "tool_calls=1" in line
    assert "tools=get_market_quotes" in line
    assert "visible=True" in line
    assert "error_code=none" in line
    assert "alice@example.com" not in line
    assert "secret answer" not in line

    # Failure via event.error_code / error_message must warn without leaking error_message PII.
    caplog.clear()

    async def err_source():
        yield Event(
            author="one",
            invocation_id="inv-2",
            error_code="VERTEX_QUOTA",
            error_message="Failed for private customer bob@example.com",
        )

    err_frames = [
        frame
        async for frame in native_chat_stream.native_chat_frames(
            err_source,
            owner_id="owner-obs",
            conversation_id="conv-obs-err",
            require_access=AsyncMock(),
            settle=AsyncMock(),
            admission=admission,
        )
    ]
    assert err_frames == [native_chat_stream._FAILED]
    warn_logs = [
        rec.message
        for rec in caplog.records
        if rec.levelno == logging.WARNING and "one_native_chat_failed" in rec.message
    ]
    assert len(warn_logs) == 1
    assert "reason=event_error" in warn_logs[0]
    assert "error_code=VERTEX_QUOTA" in warn_logs[0]
    assert "bob@example.com" not in warn_logs[0]

    # Failure via no visible output also logs structured warning + turn_complete.
    caplog.clear()

    async def empty_source():
        yield Event(author="one", invocation_id="inv-3")

    empty_frames = [
        frame
        async for frame in native_chat_stream.native_chat_frames(
            empty_source,
            owner_id="owner-obs",
            conversation_id="conv-obs-empty",
            require_access=AsyncMock(),
            settle=AsyncMock(),
            admission=admission,
        )
    ]
    assert empty_frames == [native_chat_stream._FAILED]
    assert any(
        "one_native_chat_failed reason=no_visible_output" in rec.message for rec in caplog.records
    )
    assert any(
        "one_native_chat_turn_complete" in rec.message and "outcome=failed" in rec.message
        for rec in caplog.records
    )


# ---------------------------------------------------------------------------
# Defect 3: Stop-then-send POD_CHAT_BUSY race vs true concurrent double-send
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_stop_then_send_waits_for_stopping_producer_while_concurrent_send_stays_busy(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(pod_chat_transport, "_SETTLE_WAIT_SECONDS", 1.5)
    owner = "owner-stop-race"
    conv = "conv-stop-race"

    # Case A: Stop requested via queued_input registry (active run stop) before Turn 2 arrives.
    started = asyncio.Event()
    release_cleanup = asyncio.Event()
    run_id = "run-stop-race-1"

    async def slow_turn_1():
        queued_registry.open_run(owner, conv, run_id, accepting=True)
        started.set()
        try:
            yield "event: start\ndata: {}\n\n"
            await asyncio.sleep(10)
        finally:
            try:
                await asyncio.sleep(0.05)
            finally:
                release_cleanup.set()
                queued_registry.close_run(owner, conv, run_id)

    async def fast_turn_2():
        yield "event: answer\ndata: 4\n\n"
        yield "event: done\ndata: {}\n\n"

    async def consume(gen):
        return [frame async for frame in gen]

    t1 = asyncio.create_task(
        consume(
            pod_chat_transport.stream_pod_chat_frames(
                slow_turn_1,
                owner_id=owner,
                conversation_id=conv,
                encode=lambda s: s.encode(),
                is_terminal=lambda s: s.startswith("event: done"),
                busy_frame=lambda: b"BUSY",
                error_frame=lambda _: b"ERR",
            )
        )
    )
    await asyncio.wait_for(started.wait(), timeout=1.0)
    assert queued_registry.request_stop(owner, conv) is not None

    turn2_frames = await consume(
        pod_chat_transport.stream_pod_chat_frames(
            fast_turn_2,
            owner_id=owner,
            conversation_id=conv,
            encode=lambda s: s.encode(),
            is_terminal=lambda s: s.startswith("event: done"),
            busy_frame=lambda: b"BUSY",
            error_frame=lambda _: b"ERR",
        )
    )
    assert turn2_frames == [b"event: answer\ndata: 4\n\n", b"event: done\ndata: {}\n\n"]
    await asyncio.wait_for(t1, timeout=1.0)

    # Case A2: Stop requested via stop_preparing_turn while Turn 1 is unwinding.
    conv_prep = "conv-stop-prep"
    prep_started = asyncio.Event()

    async def prep_turn():
        prep_started.set()
        try:
            await asyncio.sleep(10)
            yield "event: done\ndata: {}\n\n"
        finally:
            await asyncio.sleep(0.05)

    t_prep = asyncio.create_task(
        consume(
            pod_chat_transport.stream_pod_chat_frames(
                prep_turn,
                owner_id=owner,
                conversation_id=conv_prep,
                encode=lambda s: s.encode(),
                is_terminal=lambda s: s.startswith("event: done"),
                busy_frame=lambda: b"BUSY",
                error_frame=lambda _: b"ERR",
            )
        )
    )
    await asyncio.wait_for(prep_started.wait(), timeout=1.0)
    assert pod_chat_transport.stop_preparing_turn(owner, conv_prep) is True
    prep_next = await consume(
        pod_chat_transport.stream_pod_chat_frames(
            fast_turn_2,
            owner_id=owner,
            conversation_id=conv_prep,
            encode=lambda s: s.encode(),
            is_terminal=lambda s: s.startswith("event: done"),
            busy_frame=lambda: b"BUSY",
            error_frame=lambda _: b"ERR",
        )
    )
    assert prep_next == [b"event: answer\ndata: 4\n\n", b"event: done\ndata: {}\n\n"]
    await asyncio.wait_for(t_prep, timeout=1.0)

    # Case B: True concurrent double-send WITHOUT Stop still gets immediate BUSY.
    conv_busy = "conv-concurrent-busy"
    active_started = asyncio.Event()
    finish_active = asyncio.Event()

    async def active_turn():
        active_started.set()
        yield "event: start\ndata: {}\n\n"
        await finish_active.wait()
        yield "event: done\ndata: {}\n\n"

    t_active = asyncio.create_task(
        consume(
            pod_chat_transport.stream_pod_chat_frames(
                active_turn,
                owner_id=owner,
                conversation_id=conv_busy,
                encode=lambda s: s.encode(),
                is_terminal=lambda s: s.startswith("event: done"),
                busy_frame=lambda: b"BUSY",
                error_frame=lambda _: b"ERR",
            )
        )
    )
    await asyncio.wait_for(active_started.wait(), timeout=1.0)

    busy_frames = await consume(
        pod_chat_transport.stream_pod_chat_frames(
            fast_turn_2,
            owner_id=owner,
            conversation_id=conv_busy,
            encode=lambda s: s.encode(),
            is_terminal=lambda s: s.startswith("event: done"),
            busy_frame=lambda: b"BUSY",
            error_frame=lambda _: b"ERR",
        )
    )
    assert busy_frames == [b"BUSY"]
    finish_active.set()
    await asyncio.wait_for(t_active, timeout=1.0)


# ---------------------------------------------------------------------------
# Defect 4a: Receipt evidence ID hardening & consecutive-failure backoff
# ---------------------------------------------------------------------------


def _sample_receipt_evidence() -> dict[str, Any]:
    return {
        "subject": "Your Acme order receipt",
        "snippet": "Thank you for your order total $42.00",
        "body": "Thank you for your order from Acme. Order total $42.00 for headphones.",
        "headers": {"subject": "Your Acme order receipt", "from": "Acme <orders@acme.example>"},
        "from_name": "Acme",
        "from_email": "orders@acme.example",
        "sender_domain": "acme.example",
        "receipt_signals": [{"id": "receipt:subject", "quote": "receipt"}],
        "event_candidates": [{"id": "event:purchase", "event_type": "purchase"}],
        "order_candidates": [],
        "total_candidates": [
            {"id": "total:0", "amount": 42.0, "currency": "USD", "quote": "$42.00"}
        ],
        "verified_merchant": {
            "id": "merchant:sender_domain",
            "name": "Acme",
            "merchant_domain": "acme.example",
        },
        "received_at": "2026-10-01T12:00:00+00:00",
    }


def test_receipt_evidence_id_coercion_accepts_benign_formats_and_rejects_fabricated() -> None:
    evidence = _sample_receipt_evidence()
    message = {"id": "msg-1", "threadId": "thr-1", "internalDate": "1790856000000"}

    # Non-receipt with null receipt_evidence_ids coerces cleanly to None.
    assert (
        _validated_projection(
            message=message,
            evidence=evidence,
            model={"is_receipt": False, "confidence": 0.9, "receipt_evidence_ids": None},
            source_id="src-1",
        )
        is None
    )

    # Prefixed/mixed same-message valid IDs + case differences succeed cleanly.
    good_model = {
        "is_receipt": True,
        "confidence": 0.95,
        "receipt_evidence_ids": [" m1:RECEIPT:SUBJECT ", "event:purchase"],
        "category": "Shopping",
        "category_confidence": 0.9,
        "category_evidence": "Order total $42.00 for headphones",
        "event_type": "purchase",
        "event_evidence_id": "event:purchase",
        "merchant_name": "Acme",
        "merchant_evidence_id": "merchant:sender_domain",
        "amount_value": "42.00",
        "currency_code": "USD",
        "amount_quote": "$42.00",
        "amount_evidence_id": "total:0",
    }
    projected = _validated_projection(
        message=message, evidence=evidence, model=good_model, source_id="src-1"
    )
    assert projected is not None
    assert projected["merchant_name"] == "Acme"

    # Fabricated receipt ID or non-receipt ID alone MUST still fail closed.
    for bad_ids in (["receipt:invented"], ["event:purchase"], []):
        with pytest.raises(GmailApiError) as exc_info:
            _validated_projection(
                message=message,
                evidence=evidence,
                model={**good_model, "receipt_evidence_ids": bad_ids},
                source_id="src-1",
            )
        assert exc_info.value.code == "GMAIL_RECEIPT_EXTRACTION_UNVERIFIED"


def test_receipt_scanner_consecutive_failure_backoff_and_reset() -> None:
    svc = GmailLiveReceiptsService(
        gmail=SimpleNamespace(),  # type: ignore[arg-type]
        transport=httpx.MockTransport(lambda _r: httpx.Response(200, json={})),
        source_secret=b"0" * 32,
    )
    # First failure does not yet arm backoff (threshold=2 allows single transient retry).
    svc._record_scan_failure(
        user_id="owner-1", account_id="default", code="GMAIL_RECEIPT_EXTRACTION_TIMEOUT"
    )
    svc._check_scan_backoff(user_id="owner-1", account_id="default")

    # Second consecutive failure arms backoff and fails fast with 503.
    svc._record_scan_failure(
        user_id="owner-1", account_id="default", code="GMAIL_RECEIPT_EXTRACTION_UNAVAILABLE"
    )
    with pytest.raises(GmailApiError) as exc_info:
        svc._check_scan_backoff(user_id="owner-1", account_id="default")
    assert exc_info.value.status_code == 503
    assert exc_info.value.code == "GMAIL_RECEIPT_EXTRACTION_UNAVAILABLE"

    # Success resets the backoff state cleanly.
    svc._record_scan_success(user_id="owner-1", account_id="default")
    svc._check_scan_backoff(user_id="owner-1", account_id="default")


# ---------------------------------------------------------------------------
# Defect 4b: Mail brief stream SSLError retry-once and clean degradation
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_brief_events_retries_once_on_ssl_error_and_degrades_cleanly() -> None:
    check_calls = 0

    async def check() -> None:
        nonlocal check_calls
        check_calls += 1

    async def flaky_stream():
        yield {"scan": {"complete": False}, "items": []}
        raise ssl.SSLError("EOF occurred in violation of protocol")

    async def healthy_stream():
        yield {"scan": {"complete": True}, "items": [{"id": "m1"}]}

    reopened = 0

    async def reopen():
        nonlocal reopened
        reopened += 1
        return healthy_stream()

    frames = [
        frame
        async for frame in brief_events(flaky_stream(), reopen=reopen, check=check, retry_delay=0.0)
    ]
    assert reopened == 1
    assert check_calls == 1
    assert len(frames) == 2
    assert frames[0].startswith("event: brief\n")
    assert frames[1].startswith("event: brief\n")
    assert '"complete": true' in frames[1]

    # When retry ALSO raises SSLError, emits typed event: error cleanly.
    async def always_ssl_error():
        if False:
            yield {}
        raise ssl.SSLError("TLS handshake dropped")

    async def reopen_broken():
        return always_ssl_error()

    err_frames = [
        frame
        async for frame in brief_events(
            always_ssl_error(), reopen=reopen_broken, check=check, retry_delay=0.0
        )
    ]
    assert len(err_frames) == 1
    assert err_frames[0].startswith("event: error\n")
    payload = json.loads(err_frames[0].split("data: ", 1)[1])
    assert payload == {"code": "MAIL_FOLLOWUP_UNAVAILABLE"}


# ---------------------------------------------------------------------------
# Defect 5a: Inline memory forget tool in chat (agent_tree.py)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_forget_personal_memory_inline_revocation_and_owner_boundaries() -> None:
    agent_with_mem = build_one_text_agent(memory_available=True)
    tool_names = {
        getattr(t, "name", None) or getattr(t, "__name__", "") for t in agent_with_mem.tools
    }
    assert "load_memory" in tool_names
    assert "forget_personal_memory" in tool_names

    agent_no_mem = build_one_text_agent(memory_available=False)
    no_mem_names = {
        getattr(t, "name", None) or getattr(t, "__name__", "") for t in agent_no_mem.tools
    }
    assert "forget_personal_memory" not in no_mem_names

    owner_id = "owner-mem-1"
    mem_svc = build_pod_memory_service(hushh_id=owner_id, pod_key=b"k" * 32)
    await mem_svc.remember("Owner prefers oolong tea in the morning.")
    await mem_svc.remember("Owner lives in Seattle.")

    chat_context = SimpleNamespace(
        hushh_id=owner_id,
        owner=owner_id,
        claims={"scopes": ["pod.read", "pod.write", "pod.revoke"]},
        require_access=AsyncMock(),
    )
    wrapper = SimpleNamespace(context=chat_context, service=mem_svc)
    tool_ctx = SimpleNamespace(
        user_id=owner_id,
        state={
            STATE_USER_ID: owner_id,
            STATE_CONSENT_TOKEN: "tok-1",
            STATE_MEMORY_DIGEST: await mem_svc.digest(2000),
        },
        _invocation_context=SimpleNamespace(memory_service=wrapper),
    )

    result = await forget_personal_memory("the tea point", tool_ctx)
    assert result["status"] == "ok"
    assert result["forgotten_count"] == 1
    assert any("oolong tea" in fact for fact in result["forgotten_facts"])
    remaining = await mem_svc.fact_index(limit=20)
    assert len(remaining) == 1
    assert "Seattle" in remaining[0]["text"]
    assert "oolong tea" not in tool_ctx.state[STATE_MEMORY_DIGEST]
    assert "Seattle" in tool_ctx.state[STATE_MEMORY_DIGEST]

    # Owner mismatch fails closed.
    bad_owner_ctx = SimpleNamespace(
        user_id="other-owner",
        state={STATE_USER_ID: owner_id, STATE_CONSENT_TOKEN: "tok-1"},
        _invocation_context=SimpleNamespace(memory_service=wrapper),
    )
    denied = await forget_personal_memory("Seattle", bad_owner_ctx)
    assert denied["status"] == "unavailable"
    assert denied["reason_code"] == "owner_mismatch"
    assert len(await mem_svc.fact_index(limit=20)) == 1

    # Missing pod.revoke scope fails closed.
    no_revoke_wrapper = SimpleNamespace(
        context=SimpleNamespace(
            hushh_id=owner_id,
            owner=owner_id,
            claims={"scopes": ["pod.read"]},
            require_access=AsyncMock(),
        ),
        service=mem_svc,
    )
    no_revoke_ctx = SimpleNamespace(
        user_id=owner_id,
        state={STATE_USER_ID: owner_id, STATE_CONSENT_TOKEN: "tok-1"},
        _invocation_context=SimpleNamespace(memory_service=no_revoke_wrapper),
    )
    refused = await forget_personal_memory("Seattle", no_revoke_ctx)
    assert refused["status"] == "unavailable"
    assert refused["reason_code"] == "memory_revoke_scope_required"


# ---------------------------------------------------------------------------
# Defect 5b: Calendar multi-calendar and multi-account overlap coverage
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_calendar_events_and_summary_cover_secondary_calendars_and_overlaps(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class _MultiCalAccount:
        def __init__(self) -> None:
            self.connections = SimpleNamespace(read_grant_binding=self._binding)

        async def _binding(self, **_: object) -> tuple[str, ...]:
            return ("user-1", "calendar", "sub-1", "at", "rev", "grant")

        async def list_calendars(self, **_: object) -> dict[str, Any]:
            return {
                "calendars": [
                    {"id": "primary", "name": "Primary", "primary": True, "access_role": "owner"},
                    {
                        "id": "team@hushh.ai",
                        "name": "Hushh Team",
                        "primary": False,
                        "access_role": "reader",
                        "selected": True,
                        "hidden": False,
                    },
                    {
                        "id": "hidden@hushh.ai",
                        "name": "Hidden",
                        "primary": False,
                        "access_role": "reader",
                        "hidden": True,
                    },
                ],
                "truncated": False,
            }

        async def list_events(self, **kwargs: object) -> dict[str, Any]:
            cal_id = kwargs.get("calendar_id", "primary")
            if cal_id == "primary":
                return {
                    "events": [
                        {
                            "id": "ev-1",
                            "calendar_id": "primary",
                            "title": "Hushh <> Anthropic",
                            "status": "confirmed",
                            "start": {"dateTime": "2030-10-15T10:00:00Z"},
                            "end": {"dateTime": "2030-10-15T11:00:00Z"},
                            "attendees": [{"email": "secret-guest@example.com"}],
                        }
                    ],
                    "truncated": False,
                }
            if cal_id == "team@hushh.ai":
                return {
                    "events": [
                        {
                            "id": "ev-2",
                            "calendar_id": "team@hushh.ai",
                            "title": "Hushh Team Sync and Standup",
                            "status": "confirmed",
                            "start": {"dateTime": "2030-10-15T10:30:00Z"},
                            "end": {"dateTime": "2030-10-15T11:00:00Z"},
                        }
                    ],
                    "truncated": False,
                }
            raise AssertionError(f"Hidden calendar should not be read: {cal_id}")

    monkeypatch.setattr(calendar_tools, "get_google_calendar_service", lambda: _MultiCalAccount())
    ctx = SimpleNamespace(
        state={
            "hussh:user_id": "user-1",
            "hussh:timezone": "UTC",
            "hussh:conversation_id": "conv-cal-1",
        }
    )

    events_res = await calendar_tools.calendar_events(
        ctx,
        start_at="2030-10-14T00:00:00Z",
        end_at="2030-10-20T23:59:59Z",
    )
    assert events_res["status"] == "ok"
    titles = [ev["title"] for ev in events_res["events"]]
    assert titles == ["Hushh <> Anthropic", "Hushh Team Sync and Standup"]
    assert events_res["calendars_checked"] == ["primary", "team@hushh.ai"]
    overlaps = events_res["overlapping_meetings"]
    assert len(overlaps) == 1
    assert {overlaps[0]["left"]["title"], overlaps[0]["right"]["title"]} == {
        "Hushh <> Anthropic",
        "Hushh Team Sync and Standup",
    }
    assert "secret-guest@example.com" not in json.dumps(overlaps)

    summary_res = await calendar_tools.calendar_summary(ctx, days=7)
    assert summary_res["status"] == "ok"
    assert [ev["title"] for ev in summary_res["events"]] == [
        "Hushh <> Anthropic",
        "Hushh Team Sync and Standup",
    ]
    assert len(summary_res["overlapping_meetings"]) == 1


@pytest.mark.asyncio
async def test_calendar_events_and_insights_aggregate_across_connected_accounts(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class _AccountPort:
        def __init__(self, acct_id: str, events: list[dict[str, Any]]) -> None:
            self.acct_id = acct_id
            self._events = events
            self.db = SimpleNamespace()
            self.connections = SimpleNamespace(read_grant_binding=self._binding)

        async def _binding(self, **_: object) -> tuple[str, ...]:
            return ("user-1", "calendar", f"sub-{self.acct_id}", "at", "rev", "grant")

        async def _check_read_binding(self, *_: object) -> None:
            return None

        async def list_calendars(self, **_: object) -> dict[str, Any]:
            return {
                "calendars": [
                    {"id": "primary", "name": "Primary", "primary": True, "access_role": "owner"}
                ],
                "truncated": False,
            }

        async def list_events(self, **_: object) -> dict[str, Any]:
            return {"events": list(self._events), "truncated": False}

    work_port = _AccountPort(
        "default",
        [
            {
                "id": "w1",
                "ical_uid": "uid-anthro",
                "calendar_id": "primary",
                "title": "Hushh <> Anthropic",
                "status": "confirmed",
                "start": {"dateTime": "2030-10-15T10:00:00Z"},
                "end": {"dateTime": "2030-10-15T11:00:00Z"},
                "attendees": [{"email": "guest@anthropic.example"}],
            },
            {
                "id": "shared-1",
                "ical_uid": "uid-shared",
                "calendar_id": "primary",
                "title": "All Hands",
                "status": "confirmed",
                "start": {"dateTime": "2030-10-16T15:00:00Z"},
                "end": {"dateTime": "2030-10-16T16:00:00Z"},
            },
        ],
    )
    second_port = _AccountPort(
        "account-b",
        [
            {
                "id": "p1",
                "ical_uid": "uid-standup",
                "calendar_id": "primary",
                "title": "Hushh Team Sync and Standup",
                "status": "confirmed",
                "start": {"dateTime": "2030-10-15T10:30:00Z"},
                "end": {"dateTime": "2030-10-15T11:00:00Z"},
            },
            {
                "id": "shared-copy",
                "ical_uid": "uid-shared",
                "calendar_id": "primary",
                "title": "All Hands",
                "status": "confirmed",
                "start": {"dateTime": "2030-10-16T15:00:00Z"},
                "end": {"dateTime": "2030-10-16T16:00:00Z"},
            },
        ],
    )

    async def _inventory(**_: object) -> dict[str, Any]:
        return {
            "accounts": [
                {"account_id": "default", "google_email": "work@hushh.ai", "status": "connected"},
                {
                    "account_id": "account-b",
                    "google_email": "founder@gmail.com",
                    "status": "connected",
                },
            ]
        }

    work_port.connections.calendar_accounts_status = _inventory
    ports = {"default": work_port, "account-b": second_port}
    monkeypatch.setattr(calendar_tools, "get_google_calendar_service", lambda: work_port)
    monkeypatch.setattr(
        calendar_tools,
        "_calendar_service",
        lambda account_id, expected_email=None: ports[account_id],
    )
    monkeypatch.setattr(calendar_tools, "_multi_account_read_supported", lambda: True)

    ctx = SimpleNamespace(
        state={
            "hussh:user_id": "user-1",
            "hussh:timezone": "UTC",
            "hussh:conversation_id": "conv-multi-1",
        }
    )

    ev_res = await calendar_tools.calendar_events(
        ctx,
        start_at="2030-10-14T00:00:00Z",
        end_at="2030-10-20T23:59:59Z",
    )
    assert ev_res["status"] == "ok"
    assert ev_res["accounts_checked"] == ["default", "account-b"]
    # Shared All Hands invite deduplicated across accounts -> 3 unique meetings.
    assert [e["title"] for e in ev_res["events"]] == [
        "Hushh <> Anthropic",
        "Hushh Team Sync and Standup",
        "All Hands",
    ]
    assert len(ev_res["overlapping_meetings"]) == 1
    assert {
        ev_res["overlapping_meetings"][0]["left"]["title"],
        ev_res["overlapping_meetings"][0]["right"]["title"],
    } == {"Hushh <> Anthropic", "Hushh Team Sync and Standup"}

    insights_res = await calendar_tools.calendar_insights(ctx, week_of="2030-10-15")
    assert insights_res["status"] == "ok"
    assert insights_res["accounts_checked"] == ["default", "account-b"]
    assert insights_res["overlaps"] == 1
    assert len(insights_res["overlap_pairs"]) == 1
    assert "guest@anthropic.example" not in json.dumps(insights_res)
