# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Core tests for the ramp controller, all 4 scenarios, SLA gates, and scorecard rendering."""

from __future__ import annotations

import asyncio
import json
from contextlib import asynccontextmanager
from pathlib import Path

import pytest
from aiohttp import web

from scripts.stress.run_stress_suite import (
    ActiveLeaseTracker,
    StressSuiteRunner,
    SuiteConfig,
    parse_ramp_steps,
    write_scorecard_artifacts,
)
from scripts.stress.safety_fence import validate_safety_fence
from scripts.stress.scorecard import (
    LongStreamRecord,
    evaluate_ramp_step,
    evaluate_scenario_c,
    evaluate_scenario_d,
    render_scorecard_json,
    render_scorecard_markdown,
)
from scripts.stress.stub_model_server import StubServerConfig, create_stub_app


@asynccontextmanager
async def _ephemeral_server(config: StubServerConfig):
    app = create_stub_app(config)
    runner = web.AppRunner(app)
    await runner.setup()
    site = web.TCPSite(runner, "127.0.0.1", 0)
    await site.start()
    port = site._server.sockets[0].getsockname()[1]  # type: ignore[union-attr]
    try:
        yield f"http://127.0.0.1:{port}"
    finally:
        await runner.cleanup()


def test_ramp_controller_parses_wave_35_36_ladder_and_rejects_invalid_steps() -> None:
    """Guards exact ramp step parsing (10 -> 25 -> 50 -> 80 -> 100 -> 300 -> 1000)."""
    assert parse_ramp_steps("10,25,50,80,100,300,1000") == [
        10,
        25,
        50,
        80,
        100,
        300,
        1000,
    ]
    with pytest.raises(ValueError):
        parse_ramp_steps("50,25")
    with pytest.raises(ValueError):
        parse_ramp_steps("0,10")
    with pytest.raises(ValueError):
        parse_ramp_steps("10,5000")


def test_negative_controls_fail_duplicate_leases_errors_30s_cliff_and_slow_chaos() -> (
    None
):
    """Guards that SLA gate evaluators fail closed on duplicate leases, >1% error, 30s drops, and >5m recovery."""
    # ActiveLeaseTracker catches overlapping distinct leases for one owner.
    tracker = ActiveLeaseTracker()
    tracker.enter("stress-owner-0001", "lease-1:pod-1")
    tracker.enter("stress-owner-0001", "lease-2:pod-2")
    assert tracker.duplicate_events == 1
    tracker.leave("stress-owner-0001", "lease-1:pod-1")
    tracker.leave("stress-owner-0001", "lease-2:pod-2")

    # Duplicate lease > 0 fails Scenario A step.
    step_dup_fail = evaluate_ramp_step(
        concurrency=50,
        attempts=50,
        completed=50,
        errors=0,
        rate_limited_429=0,
        duplicate_leases=1,
        wake_samples_ms=[10.0] * 50,
        first_token_samples_ms=[50.0] * 50,
        total_samples_ms=[120.0] * 50,
        cache_hits=45,
        estimated_cost_usd=0.001,
        duration_seconds=1.2,
    )
    assert step_dup_fail.passed is False
    assert any("duplicate_leases" in f for f in step_dup_fail.gate_failures)

    # Error rate > 1% fails Scenario A step.
    step_err_fail = evaluate_ramp_step(
        concurrency=50,
        attempts=50,
        completed=49,
        errors=1,
        rate_limited_429=1,
        duplicate_leases=0,
        wake_samples_ms=[10.0] * 49,
        first_token_samples_ms=[50.0] * 49,
        total_samples_ms=[120.0] * 49,
        cache_hits=40,
        estimated_cost_usd=0.001,
        duration_seconds=1.2,
    )
    assert step_err_fail.passed is False
    assert any("error_rate_pct" in f for f in step_err_fail.gate_failures)

    # 30s LB cliff drop fails Scenario C.
    scen_c_fail = evaluate_scenario_c(
        target_durations_seconds=[125.0, 245.0],
        records=[
            LongStreamRecord(
                protocol="sse",
                owner_id="stress-owner-0001",
                target_duration_seconds=125.0,
                survived_seconds=30.1,
                frames_received=4,
                keepalives_received=1,
                survived_target=False,
                premature_drop=True,
                dropped_around_30s_cliff=True,
                detail="ClientPayloadError",
            )
        ],
    )
    assert scen_c_fail.qualification_mode == "live_lb_full"
    assert scen_c_fail.passed is False
    assert scen_c_fail.premature_drops_under_30s_cliff == 1

    # Recovery > 300s or duplicate pods > 0 fails Scenario D.
    scen_d_fail = evaluate_scenario_d(
        chaos_mode="cloudrun",
        triggered_at_utc="2026-12-30T16:00:00Z",
        recycle_command_ok=True,
        recovery_seconds=312.5,
        probes_before=3,
        probes_during_outage=10,
        probes_after_recovery=6,
        post_recovery_completed=6,
        duplicate_pods_detected=1,
    )
    assert scen_d_fail.passed is False
    assert any("recovery_seconds" in f for f in scen_d_fail.gate_failures)
    assert any("duplicate_pods_detected" in f for f in scen_d_fail.gate_failures)


def test_end_to_end_loopback_suite_and_scorecard_artifacts(tmp_path: Path) -> None:
    """Guards full end-to-end execution of Scenarios A, B, C, and D plus JSON/MD scorecard output."""

    async def _run() -> None:
        stub_cfg = StubServerConfig(
            latency_scale=0.01,
            tokens_per_turn=4,
            keepalive_interval_seconds=0.1,
            voice_frame_interval_ms=80.0,
        )
        async with _ephemeral_server(stub_cfg) as base_url:
            policy = validate_safety_fence(
                project="hussh-stress-261230",
                target_url=base_url,
                max_duration_seconds=300,
                budget_cap_usd=500.0,
            )
            suite_cfg = SuiteConfig(
                policy=policy,
                run_id="unit-loopback-proof",
                scenarios=("A", "B", "C", "D"),
                ramp_steps=[10, 25, 50],
                turns_per_owner=1,
                briefing_burst_size=25,
                briefing_stagger_seconds=0.25,
                long_stream_durations=[0.3, 0.5],
                long_stream_concurrency=2,
                keepalive_seconds=0.1,
                chaos_mode="stub",
                chaos_drain_seconds=0.15,
                chaos_recovery_timeout_seconds=10.0,
                output_dir=tmp_path,
            )
            runner = StressSuiteRunner(suite_cfg)
            scorecard = await runner.run()

            assert scorecard.overall_passed is True
            assert (
                scorecard.scenario_a is not None and scorecard.scenario_a.passed is True
            )
            assert [s.concurrency for s in scorecard.scenario_a.steps] == [10, 25, 50]
            assert scorecard.scenario_a.duplicate_leases == 0
            assert scorecard.scenario_a.error_rate_pct == 0.0
            assert (
                scorecard.scenario_b is not None and scorecard.scenario_b.passed is True
            )
            assert scorecard.scenario_b.completed == 25
            assert (
                scorecard.scenario_c is not None and scorecard.scenario_c.passed is True
            )
            assert scorecard.scenario_c.qualification_mode == "loopback_scaled_smoke"
            assert scorecard.scenario_c.sse_passed_count == 4
            assert scorecard.scenario_c.ws_passed_count == 4
            assert (
                scorecard.scenario_d is not None and scorecard.scenario_d.passed is True
            )
            assert scorecard.scenario_d.duplicate_pods_detected == 0
            assert scorecard.scenario_d.recovery_seconds is not None
            assert scorecard.scenario_d.recovery_seconds < 5.0

            json_path, md_path = write_scorecard_artifacts(scorecard, tmp_path)
            raw_json = json_path.read_text(encoding="utf-8")
            parsed = json.loads(raw_json)
            assert parsed["overall_passed"] is True
            assert parsed["project"] == "hussh-stress-261230"

            raw_md = md_path.read_text(encoding="utf-8")
            assert "PASS" in raw_md
            assert "\u2014" not in raw_md  # zero em dashes
            assert "\u2013" not in raw_md  # zero en dashes
            assert "stress_v1_" not in raw_md  # zero leaked synthetic bearer tokens
            assert "stress_v1_" not in raw_json

            # Direct renderer check
            assert (
                json.loads(render_scorecard_json(scorecard))["run_id"]
                == "unit-loopback-proof"
            )
            assert "## Scenario A: Steady Chat Ramp: PASS" in render_scorecard_markdown(
                scorecard
            )

    asyncio.run(_run())
