# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Tests for parked migration 991, reconciled usage allowance ledger, phone gate, and Live Voice guards."""

from __future__ import annotations

import asyncio
import base64
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from ag_ui.core import EventType, RunAgentInput, RunFinishedEvent, UserMessage
from fastapi import FastAPI
from fastapi.testclient import TestClient

from api.middleware import require_firebase_auth_read_only, require_vault_owner_token
from api.routes.one import personal_agent as pa
from api.routes.one import usage as usage_route
from api.routes.one import voice as voice_route
from hushh_mcp.one_adk.agui_turn_timing import HEAD_ONE, TimedADKAgent, TurnTiming
from hushh_mcp.one_adk.run_errors import (
    ONE_ALLOWANCE_EXHAUSTED_CODE,
    ONE_HIGH_DEMAND_CODE,
)
from hushh_mcp.one_voice import live_client, protocol
from hushh_mcp.one_voice.config import OneVoiceLiveConfig
from hushh_mcp.one_voice.live_client import LiveEvent
from hushh_mcp.one_voice.session import (
    PCM16_16K_BYTES_PER_SECOND,
    PCM16_24K_BYTES_PER_SECOND,
    AuthResult,
    VoiceSession,
)
from hushh_mcp.one_voice.tickets import TicketClaims
from hushh_mcp.services.one_usage_allowance_service import (
    DEFAULT_SPILLOVER_24H_CEILING_USD,
    DEFAULT_SPILLOVER_HOURLY_SPIKE_USD,
    MICROUSD_PER_USD,
    ONE_VOICE_ALREADY_ACTIVE_CODE,
    PHONE_NOT_UNIQUE_CODE,
    PHONE_NOT_VERIFIED_CODE,
    OneUsageAllowanceService,
    SpilloverAlertEvent,
    UsageConfig,
    estimate_live_voice_cost_microusd,
    has_active_server_sos_incident,
    set_usage_allowance_service,
    verify_unique_phone_for_allocation,
)
from tests.one_voice.fakes import (
    FakeLive,
    FakeTransport,
    MemoryConversationStore,
    MemoryPendingStore,
)

ROOT = Path(__file__).resolve().parents[1]
CONV_ID = "11111111-1111-4111-8111-111111111111"


class _FakeIdentity:
    def __init__(
        self,
        records: dict[str, dict],
        holders: dict[str, list[str]] | None = None,
    ) -> None:
        self._records = records
        self._holders = holders or {}

    async def get_many(self, ids):
        return {uid: self._records[uid] for uid in ids if uid in self._records}

    async def find_verified_phone_holders(self, phone: str) -> list[str]:
        return list(self._holders.get(phone, []))


@pytest.fixture(autouse=True)
def _isolated_usage_service():
    svc = OneUsageAllowanceService(use_memory=True)
    set_usage_allowance_service(svc)
    yield svc
    set_usage_allowance_service(None)


def test_migration_991_schema_and_deletion_guard_contract() -> None:
    sql_path = ROOT / "db" / "migrations" / "parked" / "991_one_usage_allowance_ledger.sql"
    assert sql_path.is_file()
    ddl = sql_path.read_text(encoding="utf-8")
    for table in (
        "one_usage_allowance_accounts",
        "one_usage_allowance_ledger",
        "one_usage_reconciliation_daily",
        "one_usage_spillover_alerts",
    ):
        assert f"CREATE TABLE IF NOT EXISTS public.{table}" in ddl
    for lane in ("gsu_dedicated", "payg_spillover", "live_voice_payg", "owner_byok"):
        assert f"'{lane}'" in ddl
    assert "PRIMARY KEY (usage_day, project, model, billing_lane, sku)" in ddl
    assert "SELECT public.install_account_deletion_write_guards();" in ddl
    assert "ON DELETE SET NULL" not in ddl.upper()


@pytest.mark.asyncio
async def test_safe_rollout_defaults_and_neutral_unconfigured_spillover_ceiling(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Defaults must stay safe (observe/false) with neutral unconfigured spillover ceiling."""
    for key in (
        "ONE_USAGE_ENFORCEMENT_MODE",
        "ONE_USAGE_PHONE_GATE_ENABLED",
        "ONE_SPILLOVER_24H_CEILING_USD",
        "ONE_SPILLOVER_HOURLY_SPIKE_USD",
        "ONE_MONTHLY_ALLOWANCE_USD",
    ):
        monkeypatch.delenv(key, raising=False)

    assert DEFAULT_SPILLOVER_24H_CEILING_USD == 0.0
    assert DEFAULT_SPILLOVER_HOURLY_SPIKE_USD == 0.0

    cfg = UsageConfig.from_environment()
    assert cfg.enforcement_mode == "observe"
    assert cfg.phone_gate_enabled is False
    assert cfg.spillover_24h_ceiling_microusd == 0
    assert cfg.spillover_hourly_spike_microusd == 0

    # With unconfigured ceiling (0.0), spillover guard never trips or emits threshold alerts.
    alerts: list[SpilloverAlertEvent] = []
    svc = OneUsageAllowanceService(use_memory=True, alert_observer=alerts.append)
    svc.settle_turn_sync(
        user_id="observe-user",
        surface="text_chat",
        project="hushh-pda",
        model="gemini-helium",
        billing_lane="payg_spillover",
        actual_microusd=500 * MICROUSD_PER_USD,
    )
    guard = svc.evaluate_spillover_guard()
    assert guard.ceiling_microusd == 0
    assert guard.ceiling_tripped is False
    assert alerts == []

    # In default observe mode, even an exhausted user is NOT blocked on reserve_turn.
    monkeypatch.setenv("ONE_MONTHLY_ALLOWANCE_USD", "0.01")
    res = await svc.reserve_turn(
        user_id="observe-user",
        surface="text_chat",
        project="hushh-pda",
        model="gemini-helium",
        billing_lane="payg_spillover",
    )
    assert res.admitted is True
    assert res.bypass_reason == "observe_mode"


@pytest.mark.asyncio
async def test_monthly_allowance_atomic_reserve_settle_idempotency_and_rollover(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("ONE_MONTHLY_ALLOWANCE_USD", "15.0")
    monkeypatch.setenv("ONE_USAGE_ENFORCEMENT_MODE", "enforce")
    monkeypatch.setenv("ONE_USAGE_PHONE_GATE_ENABLED", "true")
    now = datetime(2026, 12, 30, 12, 0, tzinfo=UTC)
    svc = OneUsageAllowanceService(use_memory=True, clock=lambda: now)
    verified = _FakeIdentity(
        {"user-1": {"phone_verified": True, "phone_number": "+14255550101"}},
        {"+14255550101": ["user-1"]},
    )

    res = await svc.reserve_turn(
        user_id="user-1",
        surface="text_chat",
        project="hushh-pda",
        model="gemini-helium",
        billing_lane="gsu_dedicated",
        estimated_microusd=100_000,
        identity_service=verified,
    )
    assert res.admitted is True
    assert res.reservation_id is not None
    assert res.allowance_microusd == 15 * MICROUSD_PER_USD

    first_settle = await svc.settle_turn(
        reservation_id=res.reservation_id,
        user_id="user-1",
        surface="text_chat",
        project="hushh-pda",
        model="gemini-helium",
        billing_lane="gsu_dedicated",
        prompt_tokens=100_000,
        cached_tokens=50_000,
        output_tokens=20_000,
        thoughts_tokens=0,
    )
    assert first_settle is not None
    assert first_settle.already_settled is False
    assert first_settle.incremental_payg_microusd == 0  # GSU is not PAYG spillover!
    assert first_settle.settled_microusd > 0

    # Idempotent duplicate settle must not double-charge.
    dup = await svc.settle_turn(
        reservation_id=res.reservation_id,
        user_id="user-1",
        surface="text_chat",
        project="hushh-pda",
        model="gemini-helium",
        billing_lane="gsu_dedicated",
        prompt_tokens=100_000,
        output_tokens=20_000,
    )
    assert dup is not None
    assert dup.already_settled is True

    # Monthly rollover resets to 100% remaining on 2027-01-01.
    next_month = datetime(2027, 1, 1, 0, 1, tzinfo=UTC)
    status_jan = await svc.get_allowance_status("user-1", identity_service=verified, now=next_month)
    assert status_jan["periodMonth"] == "2027-01"
    assert status_jan["remainingPct"] == 100.0
    assert status_jan["resetAt"] == "2027-02-01T00:00:00Z"


def test_concurrent_reservations_cannot_overspend_monthly_allowance(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("ONE_MONTHLY_ALLOWANCE_USD", "0.10")  # $0.10 = 100_000 microUSD
    monkeypatch.setenv("ONE_USAGE_ENFORCEMENT_MODE", "enforce")
    monkeypatch.setenv("ONE_USAGE_PHONE_GATE_ENABLED", "false")
    svc = OneUsageAllowanceService(use_memory=True)

    def _try_reserve(_idx: int) -> bool:
        import asyncio

        res = asyncio.run(
            svc.reserve_turn(
                user_id="race-user",
                surface="text_chat",
                project="hushh-pda",
                model="gemini-helium",
                billing_lane="gsu_dedicated",
                estimated_microusd=100_000,
                require_verified_phone=False,
            )
        )
        return res.admitted

    with ThreadPoolExecutor(max_workers=8) as pool:
        outcomes = list(pool.map(_try_reserve, range(8)))
    assert outcomes.count(True) == 1
    assert outcomes.count(False) == 7


@pytest.mark.asyncio
async def test_catastrophic_24h_spillover_ceiling_pauses_only_payg_and_emits_alerts(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("ONE_MONTHLY_ALLOWANCE_USD", "10000.0")
    monkeypatch.setenv("ONE_SPILLOVER_24H_CEILING_USD", "100.0")
    monkeypatch.setenv("ONE_SPILLOVER_HOURLY_SPIKE_USD", "40.0")
    monkeypatch.setenv("ONE_USAGE_ENFORCEMENT_MODE", "enforce")
    monkeypatch.setenv("ONE_USAGE_PHONE_GATE_ENABLED", "false")
    alerts: list[SpilloverAlertEvent] = []
    t0 = datetime(2026, 12, 30, 15, 0, tzinfo=UTC)
    svc = OneUsageAllowanceService(
        use_memory=True,
        clock=lambda: t0,
        alert_observer=alerts.append,
    )

    # Settle $55 of PAYG spillover -> triggers threshold_50 + hourly_burn_spike.
    svc.settle_turn_sync(
        user_id="u-a",
        surface="text_chat",
        project="hushh-pda",
        model="gemini-helium",
        billing_lane="payg_spillover",
        actual_microusd=55 * MICROUSD_PER_USD,
        now=t0,
    )
    assert {"threshold_50", "hourly_burn_spike"} <= {a.alert_kind for a in alerts}

    # Settle another $46 -> hits $101 >= $100 ceiling -> triggers 75, 90, ceiling_tripped!
    svc.settle_turn_sync(
        user_id="u-b",
        surface="live_voice",
        project="hushh-pda",
        model="gemini-live",
        billing_lane="live_voice_payg",
        actual_microusd=46 * MICROUSD_PER_USD,
        now=t0,
    )
    kinds = {a.alert_kind for a in alerts}
    assert {"threshold_50", "threshold_75", "threshold_90", "ceiling_tripped"} <= kinds

    # PAYG spillover text turn is calmly refused with ONE_HIGH_DEMAND.
    payg_refused = await svc.reserve_turn(
        user_id="u-c",
        surface="text_chat",
        project="hushh-pda",
        model="gemini-helium",
        billing_lane="payg_spillover",
        require_verified_phone=False,
        now=t0,
    )
    assert payg_refused.admitted is False
    assert payg_refused.code == ONE_HIGH_DEMAND_CODE
    assert payg_refused.retryable is True

    # Live Voice PAYG is also paused for non-emergency...
    voice_refused = await svc.reserve_turn(
        user_id="u-c",
        surface="live_voice",
        project="hushh-pda",
        model="gemini-live",
        billing_lane="live_voice_payg",
        require_verified_phone=False,
        now=t0,
    )
    assert voice_refused.admitted is False
    assert voice_refused.code == ONE_HIGH_DEMAND_CODE

    # ...WHILE reserved Helium GSU (`gsu_dedicated`) keeps flowing cleanly!
    gsu_ok = await svc.reserve_turn(
        user_id="u-c",
        surface="text_chat",
        project="hushh-pda",
        model="gemini-helium",
        billing_lane="gsu_dedicated",
        require_verified_phone=False,
        now=t0,
    )
    assert gsu_ok.admitted is True

    # ...AND owner BYOK keeps flowing cleanly!
    byok_ok = await svc.reserve_turn(
        user_id="u-c",
        surface="text_chat",
        project="owner_byok",
        model="gemini-helium",
        owner_byok=True,
        require_verified_phone=False,
        now=t0,
    )
    assert byok_ok.admitted is True

    # ...AND emergency/SOS safety flows are NEVER blocked!
    sos_ok = await svc.reserve_turn(
        user_id="u-c",
        surface="live_voice",
        project="hushh-pda",
        model="gemini-live",
        billing_lane="live_voice_payg",
        is_emergency=True,
        require_verified_phone=False,
        now=t0,
    )
    assert sos_ok.admitted is True

    # Rolling 24h recovery: 25 hours later, PAYG resumes cleanly!
    t_later = t0 + timedelta(hours=25)
    recovered = await svc.reserve_turn(
        user_id="u-c",
        surface="text_chat",
        project="hushh-pda",
        model="gemini-helium",
        billing_lane="payg_spillover",
        require_verified_phone=False,
        now=t_later,
    )
    assert recovered.admitted is True


@pytest.mark.asyncio
async def test_upfront_unique_phone_gate_and_governed_reviewer_bypasses(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("ONE_USAGE_PHONE_GATE_ENABLED", "true")
    monkeypatch.delenv("REVIEWER_UID", raising=False)
    monkeypatch.delenv("HUSSH_TEST_BYPASS_PHONE_GATE", raising=False)

    # Unverified user -> blocked.
    unverified = _FakeIdentity({"u-unv": {"phone_verified": False}})
    v1 = await verify_unique_phone_for_allocation("u-unv", identity_service=unverified)
    assert v1.admitted is False
    assert v1.refusal_code == PHONE_NOT_VERIFIED_CODE

    # Duplicate phone holder -> blocked as PHONE_NOT_UNIQUE.
    duplicate = _FakeIdentity(
        {"u-dup": {"phone_verified": True, "phone_number": "+14255550111"}},
        {"+14255550111": ["u-original", "u-dup"]},
    )
    v2 = await verify_unique_phone_for_allocation("u-dup", identity_service=duplicate)
    assert v2.admitted is False
    assert v2.refusal_code == PHONE_NOT_UNIQUE_CODE

    # Unique verified user -> admitted.
    unique = _FakeIdentity(
        {"u-ok": {"phone_verified": True, "phone_number": "+14255550112"}},
        {"+14255550112": ["u-ok"]},
    )
    v3 = await verify_unique_phone_for_allocation("u-ok", identity_service=unique)
    assert v3.admitted is True
    assert v3.phone_e164 == "+14255550112"

    # Governed REVIEWER_UID bypass -> admitted.
    monkeypatch.setenv("REVIEWER_UID", "reviewer-uid-9")
    v4 = await verify_unique_phone_for_allocation("reviewer-uid-9", identity_service=unverified)
    assert v4.admitted is True
    assert v4.bypass_reason == "reviewer_uid"
    monkeypatch.delenv("REVIEWER_UID", raising=False)

    # Test bypass works in dev/test, FAILS CLOSED in production!
    monkeypatch.setenv("HUSSH_TEST_BYPASS_PHONE_GATE", "1")
    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "production")
    v5 = await verify_unique_phone_for_allocation("u-unv", identity_service=unverified)
    assert v5.admitted is False
    assert v5.refusal_code == PHONE_NOT_VERIFIED_CODE


def test_personal_agent_provision_route_blocks_duplicate_phone(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("PERSONAL_AGENT_ENABLED", "1")
    monkeypatch.setenv("ONE_USAGE_PHONE_GATE_ENABLED", "true")
    monkeypatch.delenv("REVIEWER_UID", raising=False)
    monkeypatch.delenv("HUSSH_TEST_BYPASS_PHONE_GATE", raising=False)
    dup_identity = _FakeIdentity(
        {"uid-dup": {"phone_verified": True, "phone_number": "+14255550155"}},
        {"+14255550155": ["uid-first", "uid-dup"]},
    )
    monkeypatch.setattr(pa, "ActorIdentityService", lambda: dup_identity)
    app = FastAPI()
    app.include_router(pa.router)
    app.dependency_overrides[require_vault_owner_token] = lambda: {"user_id": "uid-dup"}
    resp = TestClient(app).post("/api/one/personal-agent/provision", json={})
    assert resp.status_code == 409
    assert resp.json()["detail"]["code"] == PHONE_NOT_UNIQUE_CODE

    # When phone gate is disabled (default safe rollout), unverified callers are still
    # blocked by the pre-existing provision phone check and never receive a synthetic phone.
    monkeypatch.setenv("ONE_USAGE_PHONE_GATE_ENABLED", "false")
    unverified_identity = _FakeIdentity({"uid-unv": {"phone_verified": False}})
    monkeypatch.setattr(pa, "ActorIdentityService", lambda: unverified_identity)
    app.dependency_overrides[require_vault_owner_token] = lambda: {"user_id": "uid-unv"}
    resp_unv = TestClient(app).post("/api/one/personal-agent/provision", json={})
    assert resp_unv.status_code == 409
    assert resp_unv.json()["detail"]["code"] == PHONE_NOT_VERIFIED_CODE


@pytest.mark.asyncio
async def test_turn_timing_reconciles_gsu_vs_payg_and_enforces_high_demand(
    monkeypatch: pytest.MonkeyPatch,
    _isolated_usage_service: OneUsageAllowanceService,
) -> None:
    monkeypatch.setenv("ONE_USAGE_PHONE_GATE_ENABLED", "false")
    timing = TurnTiming(head=HEAD_ONE, run="run12345", started_at=0.0)
    timing.usage_owner_id = "owner-text-1"
    timing.billing_project = "hushh-pda"
    req_gsu = SimpleNamespace(
        model="gemini-helium",
        config=SimpleNamespace(
            tools=[],
            http_options=SimpleNamespace(headers={"X-Vertex-AI-LLM-Request-Type": "dedicated"}),
        ),
    )
    resp_payg = SimpleNamespace(
        partial=False,
        usage_metadata={
            "prompt_token_count": 20_000,
            "cached_content_token_count": 10_000,
            "candidates_token_count": 5_000,
            "thoughts_token_count": 1_000,
            "traffic_type": "ON_DEMAND",
        },
    )
    timing.begin_model_call(req_gsu)
    assert timing.billing_lane == "gsu_dedicated"
    timing.finish_model_call(resp_payg)
    assert timing.billing_lane == "payg_spillover"
    timing.log()

    report = await _isolated_usage_service.get_reconciliation_report()
    assert len(report["buckets"]) == 1
    bucket = report["buckets"][0]
    assert bucket["project"] == "hushh-pda"
    assert bucket["model"] == "gemini-helium"
    assert bucket["billingLane"] == "payg_spillover"
    assert bucket["sku"] == "vertex.gemini-helium.payg_spillover.text"
    assert bucket["incrementalPaygUsd"] > 0

    # When 24h ceiling trips in enforce mode, TimedADKAgent yields ONE_HIGH_DEMAND on payg_spillover.
    monkeypatch.setenv("ONE_USAGE_ENFORCEMENT_MODE", "enforce")
    monkeypatch.setenv("ONE_SPILLOVER_24H_CEILING_USD", "0.01")
    agent = TimedADKAgent.__new__(TimedADKAgent)
    agent.head = HEAD_ONE
    run_input = RunAgentInput(
        thread_id="thread-1",
        run_id="run-hd-1",
        messages=[UserMessage(id="m1", content="hi")],
        state={
            "hussh:user_id": "owner-text-2",
            "temp:hussh:usage_enforced": True,
            "temp:hussh:usage_billing_lane": "payg_spillover",
        },
        tools=[],
        context=[],
        forwarded_props={},
    )
    events = [ev async for ev in agent.run(run_input)]
    assert len(events) == 1
    assert events[0].type == EventType.RUN_ERROR
    assert events[0].code == ONE_HIGH_DEMAND_CODE


@pytest.mark.asyncio
async def test_live_voice_single_socket_guard_rejects_parallel_sessions(
    monkeypatch: pytest.MonkeyPatch,
    active_account_lifecycle,
) -> None:
    from hushh_mcp.services import owner_placement_guard

    monkeypatch.setattr(owner_placement_guard, "pod_mode", lambda: True)
    monkeypatch.setenv("ONE_VOICE_LIVE_ENABLED", "true")
    monkeypatch.setenv("VERTEX_LIVE_MODEL_ID", "gemini-live-2.5-flash-native-audio")
    monkeypatch.setenv("VERTEX_LIVE_LOCATION", "us-central1")
    monkeypatch.setattr(voice_route, "_active_sessions", {"owner-1": object()})

    # HTTP /sessions rejects parallel session with 409 ONE_VOICE_ALREADY_ACTIVE.
    app = FastAPI()
    app.include_router(voice_route.router)
    app.dependency_overrides[require_vault_owner_token] = lambda: {"user_id": "owner-1"}
    resp = TestClient(app).post("/api/one/voice/sessions", json={"conversation_id": CONV_ID})
    assert resp.status_code == 409
    assert resp.json()["detail"]["code"] == ONE_VOICE_ALREADY_ACTIVE_CODE

    # WebSocket /live also rejects parallel socket without evicting the existing session.
    claims = TicketClaims(
        user_id="owner-1",
        session_id="sess-parallel-2",
        conversation_id=CONV_ID,
        expires_at=9999999999,
        nonce="n-parallel",
    )
    monkeypatch.setattr(voice_route, "consume_ticket", AsyncMock(return_value=claims))
    ws = SimpleNamespace(
        headers={},
        accept=AsyncMock(),
        send_json=AsyncMock(),
        close=AsyncMock(),
    )
    existing = voice_route._active_sessions["owner-1"]
    await voice_route.voice_live(ws, ticket="synthetic")
    sent = ws.send_json.call_args.args[0]
    assert sent["code"] == ONE_VOICE_ALREADY_ACTIVE_CODE
    ws.close.assert_awaited_once_with(code=protocol.CLOSE_CONCURRENT_SESSION)
    assert voice_route._active_sessions["owner-1"] is existing


@pytest.mark.asyncio
async def test_live_voice_meters_both_input_and_output_audio_rapid_drain_and_emergency(
    monkeypatch: pytest.MonkeyPatch,
    _isolated_usage_service: OneUsageAllowanceService,
) -> None:
    # Verify output audio costs more than input audio (4x on Vertex Live).
    cost_in_only, in_tok, out_tok = estimate_live_voice_cost_microusd(
        provider="vertex", audio_in_seconds=60.0, audio_out_seconds=0.0
    )
    cost_both, _, out_tok_both = estimate_live_voice_cost_microusd(
        provider="vertex", audio_in_seconds=60.0, audio_out_seconds=60.0
    )
    assert in_tok == 1500
    assert out_tok == 0
    assert out_tok_both == 1500
    assert cost_both > cost_in_only * 4

    # Rapid drain threshold lowered so one voice turn emits usage.notice!
    monkeypatch.setenv("ONE_MONTHLY_ALLOWANCE_USD", "0.20")
    monkeypatch.setenv("ONE_VOICE_RAPID_DRAIN_PCT", "1.0")

    in_audio_b64 = base64.b64encode(b"\x01\x00" * (PCM16_16K_BYTES_PER_SECOND // 2)).decode("ascii")
    out_audio_b64 = base64.b64encode(b"\x02\x00" * (PCM16_24K_BYTES_PER_SECOND)).decode("ascii")
    conv_store = MemoryConversationStore()
    transport = FakeTransport(
        [
            {"type": "auth", "vault_owner_token": "tok_valid_1234", "conversation_id": CONV_ID},
            {"type": "audio", "data": in_audio_b64},
            {"type": "text", "text": "Hello One"},
        ]
    )
    live = FakeLive(
        [
            LiveEvent(kind="setup_complete"),
            LiveEvent(kind="audio", audio_b64=out_audio_b64),
            LiveEvent(kind="output_transcript", text="Hi there, happy to help!", finished=True),
            LiveEvent(
                kind="usage",
                usage={
                    "audio_in_tokens": 500,
                    "audio_out_tokens": 1200,
                    "text_in_tokens": 40,
                    "text_out_tokens": 60,
                },
            ),
            LiveEvent(kind="turn_complete"),
        ]
    )
    config = OneVoiceLiveConfig(
        enabled=True,
        model_id="gemini-live-2.5-flash-native-audio",
        location="us-central1",
        idle_close_seconds=90,
        vertex_project="hushh-pda",
    )
    assert config.idle_close_seconds == 90
    claims = TicketClaims(
        user_id="voice-u1",
        session_id="sess-v1",
        conversation_id=CONV_ID,
        expires_at=9999999999,
        nonce="n-voice-1",
    )

    from contextlib import asynccontextmanager

    @asynccontextmanager
    async def _factory(_model, _cfg):
        yield live

    async def _auth(frame, _claims):
        return AuthResult(
            user_id="voice-u1",
            vault_owner_token=frame.vault_owner_token,
            firebase_id_token=None,
        )

    session = VoiceSession(
        transport=transport,
        config=config,
        claims=claims,
        verify_auth=_auth,
        live_factory=_factory,
        conversations=conv_store,
        pending=MemoryPendingStore(),
    )
    import asyncio

    runner = asyncio.create_task(session.run())
    await transport.wait_for_frame("turn")
    await transport.wait_for_frame("usage.notice")
    transport.push({"type": "end"})
    await asyncio.wait_for(runner, timeout=10)

    # Both input AND output audio seconds were metered and persisted.
    assert PCM16_16K_BYTES_PER_SECOND <= session.audio_in_bytes <= PCM16_16K_BYTES_PER_SECOND + 2
    assert session.audio_out_bytes == PCM16_24K_BYTES_PER_SECOND * 2
    assert conv_store.counters["audio_in_seconds"] == 1
    assert conv_store.counters["audio_out_seconds"] == 2

    # Gentle rapid-voice-drain notice was emitted once.
    notices = transport.frames("usage.notice")
    assert len(notices) == 1
    assert notices[0]["rapid_voice_drain"] is True

    # Verify translate_message extracts Gemini Live usage_metadata cleanly.
    fake_msg = SimpleNamespace(
        usage_metadata=SimpleNamespace(
            prompt_tokens_details=[SimpleNamespace(modality="AUDIO", token_count=320)],
            response_tokens_details=[SimpleNamespace(modality="AUDIO", token_count=640)],
        )
    )
    translated = live_client.translate_message(fake_msg)
    usage_events = [e for e in translated if e.kind == "usage"]
    assert len(usage_events) == 1
    assert usage_events[0].usage == {
        "audio_in_tokens": 320,
        "audio_out_tokens": 640,
        "text_in_tokens": 0,
        "text_out_tokens": 0,
    }


@pytest.mark.asyncio
async def test_live_voice_sos_exemption_is_strictly_server_derived_and_rejects_client_bypass(
    monkeypatch: pytest.MonkeyPatch,
    _isolated_usage_service: OneUsageAllowanceService,
    active_account_lifecycle,
) -> None:
    """Negative + positive proof: client emergency flags NEVER bypass limits; server SOS does."""
    from hushh_mcp.services import owner_placement_guard

    monkeypatch.setattr(owner_placement_guard, "pod_mode", lambda: True)
    monkeypatch.setenv("ONE_VOICE_LIVE_ENABLED", "true")
    monkeypatch.setenv("VERTEX_LIVE_MODEL_ID", "gemini-live-2.5-flash-native-audio")
    monkeypatch.setenv("VERTEX_LIVE_LOCATION", "us-central1")
    monkeypatch.setenv("ONE_USAGE_ENFORCEMENT_MODE", "enforce")
    monkeypatch.setenv("ONE_MONTHLY_ALLOWANCE_USD", "0.01")
    monkeypatch.setenv("ONE_SPILLOVER_24H_CEILING_USD", "0.01")
    monkeypatch.setenv("ONE_USAGE_PHONE_GATE_ENABLED", "false")
    monkeypatch.setattr(voice_route, "_active_sessions", {})

    # Exhaust user's allowance AND trip spillover ceiling completely.
    _isolated_usage_service.settle_turn_sync(
        user_id="sos-user",
        surface="live_voice",
        project="hushh-pda",
        model="gemini-live",
        billing_lane="live_voice_payg",
        actual_microusd=20_000,
    )

    app = FastAPI()
    app.include_router(voice_route.router)
    app.dependency_overrides[require_vault_owner_token] = lambda: {"user_id": "sos-user"}
    client = TestClient(app)

    # Server SOS lookup confirms NO active SOS incident.
    monkeypatch.setattr(voice_route, "lookup_active_sos_incident", AsyncMock(return_value=False))

    # NEGATIVE CONTROL 1: Client sends emergency=True on /sessions without server SOS -> BLOCKED!
    # Spillover ceiling triggers 503 ONE_HIGH_DEMAND first.
    spoofed_spillover = client.post(
        "/api/one/voice/sessions", json={"conversation_id": CONV_ID, "emergency": True}
    )
    assert spoofed_spillover.status_code == 503
    assert spoofed_spillover.json()["detail"]["code"] == ONE_HIGH_DEMAND_CODE

    # Raise spillover ceiling so allowance exhaustion (429) is tested too.
    monkeypatch.setenv("ONE_SPILLOVER_24H_CEILING_USD", "500.0")
    spoofed_allowance = client.post(
        "/api/one/voice/sessions", json={"conversation_id": CONV_ID, "emergency": True}
    )
    assert spoofed_allowance.status_code == 429
    assert spoofed_allowance.json()["detail"]["code"] == ONE_ALLOWANCE_EXHAUSTED_CODE

    # NEGATIVE CONTROL 2: Client connects to /live?ticket=...&emergency=true without server SOS -> BLOCKED!
    claims = TicketClaims(
        user_id="sos-user",
        session_id="sess-spoof-live",
        conversation_id=CONV_ID,
        expires_at=9999999999,
        nonce="n-spoof-live",
    )
    monkeypatch.setattr(voice_route, "consume_ticket", AsyncMock(return_value=claims))
    with client.websocket_connect("/api/one/voice/live?ticket=synthetic&emergency=true") as ws:
        frame = ws.receive_json()
        assert frame["code"] == ONE_ALLOWANCE_EXHAUSTED_CODE
        close_msg = ws.receive()
        assert close_msg["code"] == protocol.CLOSE_ALLOWANCE_EXHAUSTED

    # Spillover ceiling also blocks /live?emergency=true without server SOS.
    monkeypatch.setenv("ONE_SPILLOVER_24H_CEILING_USD", "0.01")
    with client.websocket_connect("/api/one/voice/live?ticket=synthetic&emergency=true") as ws:
        frame = ws.receive_json()
        assert frame["code"] == ONE_HIGH_DEMAND_CODE
        close_msg = ws.receive()
        assert close_msg["code"] == protocol.CLOSE_HIGH_DEMAND

    # NEGATIVE CONTROL 3: Client sending app_context screen_id="location_sos" inside VoiceSession
    # does NOT grant SOS exemption!
    fake_session = VoiceSession(
        transport=FakeTransport([]),
        config=OneVoiceLiveConfig(
            enabled=True,
            model_id="gemini-live-2.5-flash-native-audio",
            location="us-central1",
            vertex_project="hushh-pda",
        ),
        claims=claims,
        verify_auth=AsyncMock(),
        live_factory=lambda _m, _c: None,  # type: ignore[arg-type,return-value]
    )
    from hushh_mcp.one_voice.tools.base import EntityContext, ScreenContext, ToolContext

    fake_session.ctx = ToolContext(
        user_id="sos-user",
        conversation_id=CONV_ID,
        entities=EntityContext(),
        screen=ScreenContext(screen_id="location_sos"),
        vault_owner_token="synthetic-test-token",  # noqa: S106
    )
    assert fake_session.is_sos_exempt is False

    # POSITIVE PROOF: When server-side SOS state confirms an active SOS incident,
    # BOTH /sessions (with no client emergency field!) and /live admit cleanly AND still meter usage.
    monkeypatch.setattr(voice_route, "lookup_active_sos_incident", AsyncMock(return_value=True))
    admitted = client.post("/api/one/voice/sessions", json={"conversation_id": CONV_ID})
    assert admitted.status_code == 200
    assert admitted.json()["ticket"]

    captured_kwargs: dict = {}

    class _RecordingSession:
        def __init__(self, **kwargs):
            captured_kwargs.update(kwargs)
            self.session_id = kwargs["claims"].session_id
            self.is_sos_exempt = bool(kwargs.get("sos_exempt", False))

        async def run(self):
            # Verify SOS session usage telemetry is still recorded in reconciliation buckets.
            await _isolated_usage_service.settle_turn(
                user_id="sos-user",
                surface="live_voice",
                project="hushh-pda",
                model="gemini-live-2.5-flash-native-audio",
                billing_lane="live_voice_payg",
                is_emergency=True,
                audio_in_seconds=5.0,
                audio_out_seconds=5.0,
            )

    monkeypatch.setattr(voice_route, "VoiceSession", _RecordingSession)
    with client.websocket_connect("/api/one/voice/live?ticket=synthetic"):
        pass
    assert captured_kwargs.get("sos_exempt") is True
    report = await _isolated_usage_service.get_reconciliation_report()
    sos_buckets = [
        b
        for b in report["buckets"]
        if b["billingLane"] == "live_voice_payg"
        and b["model"] == "gemini-live-2.5-flash-native-audio"
    ]
    assert len(sos_buckets) == 1
    assert sos_buckets[0]["turnsCount"] == 1
    assert sos_buckets[0]["audioInSeconds"] == 5
    assert sos_buckets[0]["audioOutSeconds"] == 5
    assert sos_buckets[0]["incrementalPaygUsd"] > 0
    assert any(
        row.is_emergency is True and row.model == "gemini-live-2.5-flash-native-audio"
        for row in _isolated_usage_service._memory._ledger.values()
    )

    # Direct server SOS lookup helper: True on active grant, False on empty, fail-closed on DB error.
    class _ActiveSosDb:
        def execute_raw(self, _sql, _params):
            return SimpleNamespace(data=[{"active": 1}])

    class _EmptySosDb:
        def execute_raw(self, _sql, _params):
            return SimpleNamespace(data=[])

    class _BrokenSosDb:
        def execute_raw(self, _sql, _params):
            raise RuntimeError("database unavailable")

    assert await has_active_server_sos_incident("sos-user", db=_ActiveSosDb()) is True
    assert await has_active_server_sos_incident("sos-user", db=_EmptySosDb()) is False
    assert await has_active_server_sos_incident("sos-user", db=_BrokenSosDb()) is False


@pytest.mark.asyncio
async def test_server_verified_sos_preempts_stale_non_sos_voice_session(
    monkeypatch: pytest.MonkeyPatch,
    _isolated_usage_service: OneUsageAllowanceService,
    active_account_lifecycle,
) -> None:
    """Real active SOS preempts a stale non-SOS tab (preempted_by_sos) instead of 409/4031."""
    from hushh_mcp.services import owner_placement_guard

    monkeypatch.setattr(owner_placement_guard, "pod_mode", lambda: True)
    monkeypatch.setenv("ONE_VOICE_LIVE_ENABLED", "true")
    monkeypatch.setenv("VERTEX_LIVE_MODEL_ID", "gemini-live-2.5-flash-native-audio")
    monkeypatch.setenv("VERTEX_LIVE_LOCATION", "us-central1")
    monkeypatch.setenv("ONE_USAGE_ENFORCEMENT_MODE", "enforce")

    class _FakeActiveSession:
        def __init__(self, session_id: str, *, sos_exempt: bool = False) -> None:
            self.session_id = session_id
            self.is_sos_exempt = sos_exempt
            self.preempt_calls: list[tuple[int, str]] = []

        async def preempt(self, *, code: int, reason: str) -> None:
            self.preempt_calls.append((code, reason))

    app = FastAPI()
    app.include_router(voice_route.router)
    app.dependency_overrides[require_vault_owner_token] = lambda: {"user_id": "owner-preempt"}
    client = TestClient(app)

    # 1. Ordinary second tab (even if client lies with emergency=True) still gets 409 & 4031!
    stale_1 = _FakeActiveSession("sess-normal-1", sos_exempt=False)
    monkeypatch.setattr(voice_route, "_active_sessions", {"owner-preempt": stale_1})
    _isolated_usage_service.acquire_voice_socket("owner-preempt", "sess-normal-1")
    monkeypatch.setattr(voice_route, "lookup_active_sos_incident", AsyncMock(return_value=False))

    blocked_http = client.post(
        "/api/one/voice/sessions", json={"conversation_id": CONV_ID, "emergency": True}
    )
    assert blocked_http.status_code == 409
    assert blocked_http.json()["detail"]["code"] == ONE_VOICE_ALREADY_ACTIVE_CODE
    assert stale_1.preempt_calls == []

    claims_normal = TicketClaims(
        user_id="owner-preempt",
        session_id="sess-normal-2",
        conversation_id=CONV_ID,
        expires_at=9999999999,
        nonce="n-normal-2",
    )
    monkeypatch.setattr(voice_route, "consume_ticket", AsyncMock(return_value=claims_normal))
    ws_normal = SimpleNamespace(
        headers={}, accept=AsyncMock(), send_json=AsyncMock(), close=AsyncMock()
    )
    await voice_route.voice_live(ws_normal, ticket="synthetic")
    assert ws_normal.send_json.call_args.args[0]["code"] == ONE_VOICE_ALREADY_ACTIVE_CODE
    ws_normal.close.assert_awaited_once_with(code=protocol.CLOSE_CONCURRENT_SESSION)
    assert stale_1.preempt_calls == []

    # 2. Server-verified active SOS on /sessions preempts stale non-SOS session & mints ticket.
    monkeypatch.setattr(voice_route, "lookup_active_sos_incident", AsyncMock(return_value=True))
    admitted_http = client.post("/api/one/voice/sessions", json={"conversation_id": CONV_ID})
    assert admitted_http.status_code == 200
    assert admitted_http.json()["ticket"]
    assert stale_1.preempt_calls == [(protocol.CLOSE_REPLACED, "preempted_by_sos")]
    assert "owner-preempt" not in voice_route._active_sessions

    # 3. Server-verified active SOS on /live preempts stale non-SOS session & admits the SOS call.
    stale_2 = _FakeActiveSession("sess-stale-live", sos_exempt=False)
    monkeypatch.setattr(voice_route, "_active_sessions", {"owner-preempt": stale_2})
    _isolated_usage_service.acquire_voice_socket("owner-preempt", "sess-stale-live")
    claims_sos = TicketClaims(
        user_id="owner-preempt",
        session_id="sess-sos-live",
        conversation_id=CONV_ID,
        expires_at=9999999999,
        nonce="n-sos-live",
    )
    monkeypatch.setattr(voice_route, "consume_ticket", AsyncMock(return_value=claims_sos))
    ran_sos = []

    class _SosLiveSession:
        def __init__(self, **kwargs):
            self.session_id = kwargs["claims"].session_id
            self.is_sos_exempt = bool(kwargs.get("sos_exempt", False))

        async def run(self):
            ran_sos.append((self.session_id, self.is_sos_exempt))

    monkeypatch.setattr(voice_route, "VoiceSession", _SosLiveSession)
    ws_sos = SimpleNamespace(
        headers={}, accept=AsyncMock(), send_json=AsyncMock(), close=AsyncMock()
    )
    await voice_route.voice_live(ws_sos, ticket="synthetic")
    assert stale_2.preempt_calls == [(protocol.CLOSE_REPLACED, "preempted_by_sos")]
    assert ran_sos == [("sess-sos-live", True)]
    ws_sos.close.assert_not_awaited()


@pytest.mark.asyncio
async def test_missing_parked_991_tables_degrade_gracefully_across_all_usage_surfaces(
    monkeypatch: pytest.MonkeyPatch,
    active_account_lifecycle,
) -> None:
    """When parked migration 991 tables do not exist in Postgres (UAT/Prod), zero 500s or blocks."""
    from hushh_mcp.services import owner_placement_guard

    class _UndefinedTableError(Exception):
        pgcode = "42P01"

    class _MissingTablesDb:
        def execute_raw(self, _sql, _params):
            raise _UndefinedTableError(
                'relation "public.one_usage_allowance_accounts" does not exist'
            )

    svc = OneUsageAllowanceService(db=_MissingTablesDb(), use_memory=False)
    set_usage_allowance_service(svc)
    monkeypatch.setenv("ONE_USAGE_RECONCILIATION_OPERATOR_UIDS", "ops-missing")
    monkeypatch.setenv("ONE_USAGE_ENFORCEMENT_MODE", "observe")
    monkeypatch.setenv("ONE_USAGE_PHONE_GATE_ENABLED", "false")
    monkeypatch.delenv("ONE_SPILLOVER_24H_CEILING_USD", raising=False)

    # 1. GET /api/one/usage/allowance -> 200 (never 500)
    app = FastAPI()
    app.include_router(usage_route.router)
    app.dependency_overrides[require_firebase_auth_read_only] = lambda: "u-missing-1"
    client = TestClient(app)
    allowance_resp = client.get("/api/one/usage/allowance")
    assert allowance_resp.status_code == 200
    assert allowance_resp.json()["remainingPct"] == 100.0
    assert allowance_resp.json()["exhausted"] is False

    # 2. GET /api/one/usage/reconciliation -> 200 (never 500)
    app.dependency_overrides[require_firebase_auth_read_only] = lambda: "ops-missing"
    recon_resp = client.get("/api/one/usage/reconciliation")
    assert recon_resp.status_code == 200
    assert recon_resp.json()["buckets"] == []

    # 3. reserve_turn & settle_turn -> succeed gracefully via memory fallback
    reserved = await svc.reserve_turn(
        user_id="u-missing-1",
        surface="text_chat",
        project="hushh-pda",
        model="gemini-helium",
        billing_lane="gsu_dedicated",
    )
    assert reserved.admitted is True
    assert reserved.reservation_id is not None

    settled = await svc.settle_turn(
        reservation_id=reserved.reservation_id,
        user_id="u-missing-1",
        surface="text_chat",
        project="hushh-pda",
        model="gemini-helium",
        billing_lane="gsu_dedicated",
        prompt_tokens=1000,
        output_tokens=200,
    )
    assert settled is not None
    assert settled.settled_microusd > 0

    # 4. POST /api/one/voice/sessions -> 200 even under enforce mode with missing tables
    monkeypatch.setattr(owner_placement_guard, "pod_mode", lambda: True)
    monkeypatch.setenv("ONE_VOICE_LIVE_ENABLED", "true")
    monkeypatch.setenv("VERTEX_LIVE_MODEL_ID", "gemini-live-2.5-flash-native-audio")
    monkeypatch.setenv("VERTEX_LIVE_LOCATION", "us-central1")
    monkeypatch.setattr(voice_route, "_active_sessions", {})
    voice_app = FastAPI()
    voice_app.include_router(voice_route.router)
    voice_app.dependency_overrides[require_vault_owner_token] = lambda: {"user_id": "u-missing-1"}
    voice_resp = TestClient(voice_app).post(
        "/api/one/voice/sessions", json={"conversation_id": CONV_ID}
    )
    assert voice_resp.status_code == 200
    assert voice_resp.json()["ticket"]

    # 5. ADK TimedADKAgent.run + TurnTiming.log() -> never fails or blocks user turn
    class _FakeBaseADK:
        async def run(self, _input):
            yield RunFinishedEvent(thread_id="t-missing", run_id="r-missing")

    class _TestTimedAgent(TimedADKAgent):
        pass

    monkeypatch.setattr(
        TimedADKAgent.__bases__[0],
        "run",
        lambda self, input_data: _FakeBaseADK().run(input_data),
    )
    agent = _TestTimedAgent.__new__(_TestTimedAgent)
    agent.head = HEAD_ONE
    agent._active_executions = {}
    agent._execution_lock = asyncio.Lock()
    run_input = RunAgentInput(
        thread_id="t-missing",
        run_id="r-missing",
        messages=[UserMessage(id="m-missing", content="hello")],
        state={
            "hussh:user_id": "u-missing-1",
            "temp:hussh:usage_enforced": True,
            "temp:hussh:usage_billing_lane": "gsu_dedicated",
        },
        tools=[],
        context=[],
        forwarded_props={},
    )
    events = [ev async for ev in agent.run(run_input)]
    assert len(events) == 1
    assert events[0].type == EventType.RUN_FINISHED


def test_usage_allowance_and_reconciliation_routes(
    monkeypatch: pytest.MonkeyPatch,
    _isolated_usage_service: OneUsageAllowanceService,
) -> None:
    monkeypatch.setenv("ONE_MONTHLY_ALLOWANCE_USD", "15.0")
    monkeypatch.setenv("ONE_SPILLOVER_24H_CEILING_USD", "250.0")
    monkeypatch.setenv("ONE_USAGE_RECONCILIATION_OPERATOR_UIDS", "ops-1")
    monkeypatch.setenv("ONE_USAGE_PHONE_GATE_ENABLED", "false")

    _isolated_usage_service.settle_turn_sync(
        user_id="viewer-1",
        surface="text_chat",
        project="hushh-pda",
        model="gemini-helium",
        billing_lane="gsu_dedicated",
        actual_microusd=3 * MICROUSD_PER_USD,
    )

    app = FastAPI()
    app.include_router(usage_route.router)
    app.dependency_overrides[require_firebase_auth_read_only] = lambda: "viewer-1"
    client = TestClient(app)

    resp = client.get("/api/one/usage/allowance")
    assert resp.status_code == 200
    body = resp.json()
    assert body["remainingPct"] == 80.0
    assert body["usedPct"] == 20.0
    assert body["exhausted"] is False
    assert body["upgradeHref"] == "/one/profile/preferences/gemini"
    assert body["resetAt"].endswith("T00:00:00Z")

    # Non-operator cannot view global reconciliation report.
    forbidden = client.get("/api/one/usage/reconciliation")
    assert forbidden.status_code == 403

    # Authorized operator receives reconciled buckets with configured ceiling.
    app.dependency_overrides[require_firebase_auth_read_only] = lambda: "ops-1"
    ok = client.get("/api/one/usage/reconciliation")
    assert ok.status_code == 200
    assert ok.json()["buckets"][0]["billingLane"] == "gsu_dedicated"
    assert ok.json()["spilloverGuard"]["ceilingUsd"] == 250.0
