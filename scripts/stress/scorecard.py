# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Metrics aggregation, SLA gate evaluation, and JSON/Markdown scorecard output.

Produces pure GitHub Flavored Markdown (zero em/en dashes) and machine-readable
JSON receipts without ever serializing bearer tokens or secret material.
"""

from __future__ import annotations

import json
import math
from dataclasses import asdict, dataclass, field

# Hard qualification gate thresholds (Wave 35 + Wave 36 design)
MAX_ALLOWED_DUPLICATE_LEASES = 0
MAX_ALLOWED_ERROR_RATE_PCT = 1.0
MIN_COMPLETION_RATE_PCT = 99.0
MAX_CHAOS_RECOVERY_SECONDS = 300.0
LB_DROP_CLIFF_SECONDS = 30.0
FULL_LONG_STREAM_SHORT_THRESHOLD_SECONDS = 120.0
FULL_LONG_STREAM_LONG_THRESHOLD_SECONDS = 240.0


def percentile(values: list[float], quantile: float) -> float | None:
    """Return ceiling-indexed quantile matching Hussh capacity probes."""
    if not values:
        return None
    if not 0.0 <= quantile <= 1.0:
        raise ValueError(f"quantile must be in [0, 1], got {quantile}")
    ordered = sorted(values)
    index = max(0, math.ceil(quantile * len(ordered)) - 1)
    return round(ordered[min(index, len(ordered) - 1)], 2)


@dataclass(frozen=True)
class LatencySummary:
    count: int
    min_ms: float | None = None
    p50_ms: float | None = None
    p95_ms: float | None = None
    p99_ms: float | None = None
    max_ms: float | None = None
    mean_ms: float | None = None

    @classmethod
    def from_samples(cls, values: list[float]) -> LatencySummary:
        if not values:
            return cls(count=0)
        return cls(
            count=len(values),
            min_ms=round(min(values), 2),
            p50_ms=percentile(values, 0.50),
            p95_ms=percentile(values, 0.95),
            p99_ms=percentile(values, 0.99),
            max_ms=round(max(values), 2),
            mean_ms=round(sum(values) / len(values), 2),
        )


@dataclass
class RampStepMetrics:
    concurrency: int
    attempts: int
    completed: int
    errors: int
    rate_limited_429: int
    duplicate_leases: int
    completion_rate_pct: float
    error_rate_pct: float
    wake_ms: LatencySummary
    first_token_ms: LatencySummary
    total_ms: LatencySummary
    cache_hit_rate_pct: float
    estimated_cost_usd: float
    cost_per_completed_turn_usd: float
    duration_seconds: float
    passed: bool
    gate_failures: list[str] = field(default_factory=list)


@dataclass
class ScenarioAResult:
    name: str
    ramp_plan: list[int]
    steps: list[RampStepMetrics]
    total_attempts: int
    total_completed: int
    total_errors: int
    total_rate_limited_429: int
    duplicate_leases: int
    completion_rate_pct: float
    error_rate_pct: float
    wake_ms: LatencySummary
    first_token_ms: LatencySummary
    total_ms: LatencySummary
    estimated_cost_usd: float
    cost_per_completed_turn_usd: float
    passed: bool
    gate_failures: list[str] = field(default_factory=list)


@dataclass
class ScenarioBResult:
    name: str
    burst_size: int
    stagger_window_seconds: float
    completed: int
    errors: int
    duplicate_leases: int
    completion_rate_pct: float
    error_rate_pct: float
    queue_age_ms: LatencySummary
    dispatch_latency_ms: LatencySummary
    estimated_cost_usd: float
    passed: bool
    gate_failures: list[str] = field(default_factory=list)


@dataclass
class LongStreamRecord:
    protocol: str  # "sse" or "ws_voice"
    owner_id: str
    target_duration_seconds: float
    survived_seconds: float
    frames_received: int
    keepalives_received: int
    survived_target: bool
    premature_drop: bool
    dropped_around_30s_cliff: bool
    detail: str = ""


@dataclass
class ScenarioCResult:
    name: str
    qualification_mode: str  # "live_lb_full" or "loopback_scaled_smoke"
    target_durations_seconds: list[float]
    records: list[LongStreamRecord]
    sse_passed_count: int
    sse_total_count: int
    ws_passed_count: int
    ws_total_count: int
    premature_drops_total: int
    premature_drops_under_30s_cliff: int
    passed: bool
    gate_failures: list[str] = field(default_factory=list)


@dataclass
class ScenarioDResult:
    name: str
    chaos_mode: str
    triggered_at_utc: str
    recycle_command_ok: bool
    recovery_seconds: float | None
    max_allowed_recovery_seconds: float
    probes_before: int
    probes_during_outage: int
    probes_after_recovery: int
    post_recovery_completion_rate_pct: float
    duplicate_pods_detected: int
    passed: bool
    gate_failures: list[str] = field(default_factory=list)


@dataclass
class StressScorecard:
    schema_version: int
    run_id: str
    generated_at_utc: str
    project: str
    target_url: str
    is_loopback: bool
    real_canary_ratio: float
    budget_cap_usd: float
    total_estimated_cost_usd: float
    external_side_effects_disabled: bool
    overall_passed: bool
    scenario_a: ScenarioAResult | None = None
    scenario_b: ScenarioBResult | None = None
    scenario_c: ScenarioCResult | None = None
    scenario_d: ScenarioDResult | None = None
    notes: list[str] = field(default_factory=list)


def evaluate_ramp_step(
    *,
    concurrency: int,
    attempts: int,
    completed: int,
    errors: int,
    rate_limited_429: int,
    duplicate_leases: int,
    wake_samples_ms: list[float],
    first_token_samples_ms: list[float],
    total_samples_ms: list[float],
    cache_hits: int,
    estimated_cost_usd: float,
    duration_seconds: float,
) -> RampStepMetrics:
    """Compute step aggregates and enforce Wave 35/36 Scenario A gates."""
    completion_pct = round((completed / attempts) * 100.0, 2) if attempts else 0.0
    error_pct = round((errors / attempts) * 100.0, 2) if attempts else 100.0
    cache_hit_pct = round((cache_hits / completed) * 100.0, 2) if completed else 0.0
    cost_per_turn = round(estimated_cost_usd / completed, 6) if completed else 0.0

    failures: list[str] = []
    if duplicate_leases > MAX_ALLOWED_DUPLICATE_LEASES:
        failures.append(
            f"duplicate_leases={duplicate_leases} exceeds hard ceiling {MAX_ALLOWED_DUPLICATE_LEASES}"
        )
    if error_pct > MAX_ALLOWED_ERROR_RATE_PCT:
        failures.append(
            f"error_rate_pct={error_pct:.2f}% exceeds ceiling {MAX_ALLOWED_ERROR_RATE_PCT:.2f}%"
        )
    if completion_pct < MIN_COMPLETION_RATE_PCT:
        failures.append(
            f"completion_rate_pct={completion_pct:.2f}% below floor {MIN_COMPLETION_RATE_PCT:.2f}%"
        )

    return RampStepMetrics(
        concurrency=concurrency,
        attempts=attempts,
        completed=completed,
        errors=errors,
        rate_limited_429=rate_limited_429,
        duplicate_leases=duplicate_leases,
        completion_rate_pct=completion_pct,
        error_rate_pct=error_pct,
        wake_ms=LatencySummary.from_samples(wake_samples_ms),
        first_token_ms=LatencySummary.from_samples(first_token_samples_ms),
        total_ms=LatencySummary.from_samples(total_samples_ms),
        cache_hit_rate_pct=cache_hit_pct,
        estimated_cost_usd=round(estimated_cost_usd, 6),
        cost_per_completed_turn_usd=cost_per_turn,
        duration_seconds=round(duration_seconds, 2),
        passed=len(failures) == 0,
        gate_failures=failures,
    )


def evaluate_scenario_c(
    *,
    target_durations_seconds: list[float],
    records: list[LongStreamRecord],
) -> ScenarioCResult:
    """Evaluate 2-minute and 4-minute long stream survival without premature LB drops."""
    full_lb = (
        bool(target_durations_seconds)
        and min(target_durations_seconds) >= FULL_LONG_STREAM_SHORT_THRESHOLD_SECONDS
        and max(target_durations_seconds) >= FULL_LONG_STREAM_LONG_THRESHOLD_SECONDS
    )
    mode = "live_lb_full" if full_lb else "loopback_scaled_smoke"
    sse_records = [r for r in records if r.protocol == "sse"]
    ws_records = [r for r in records if r.protocol == "ws_voice"]
    sse_passed = sum(
        1 for r in sse_records if r.survived_target and not r.premature_drop
    )
    ws_passed = sum(1 for r in ws_records if r.survived_target and not r.premature_drop)
    premature_total = sum(1 for r in records if r.premature_drop)
    cliff_drops = sum(1 for r in records if r.dropped_around_30s_cliff)

    failures: list[str] = []
    if not records:
        failures.append("no long-stream survival probes were executed")
    if premature_total > 0:
        failures.append(
            f"{premature_total} stream(s) dropped prematurely before target duration"
        )
    if cliff_drops > 0:
        failures.append(
            f"{cliff_drops} stream(s) dropped near the 30s load balancer timeout cliff"
        )
    if sse_records and sse_passed < len(sse_records):
        failures.append(f"SSE survival {sse_passed}/{len(sse_records)} failed")
    if ws_records and ws_passed < len(ws_records):
        failures.append(
            f"Live Voice WebSocket survival {ws_passed}/{len(ws_records)} failed"
        )

    return ScenarioCResult(
        name="Scenario C: Long Stream Survival (SSE + Live Voice WS)",
        qualification_mode=mode,
        target_durations_seconds=list(target_durations_seconds),
        records=records,
        sse_passed_count=sse_passed,
        sse_total_count=len(sse_records),
        ws_passed_count=ws_passed,
        ws_total_count=len(ws_records),
        premature_drops_total=premature_total,
        premature_drops_under_30s_cliff=cliff_drops,
        passed=len(failures) == 0,
        gate_failures=failures,
    )


def evaluate_scenario_d(
    *,
    chaos_mode: str,
    triggered_at_utc: str,
    recycle_command_ok: bool,
    recovery_seconds: float | None,
    probes_before: int,
    probes_during_outage: int,
    probes_after_recovery: int,
    post_recovery_completed: int,
    duplicate_pods_detected: int,
    max_allowed_recovery_seconds: float = MAX_CHAOS_RECOVERY_SECONDS,
) -> ScenarioDResult:
    """Evaluate gateway replica recycle recovery time and zero-duplicate-pod invariant."""
    post_pct = (
        round((post_recovery_completed / probes_after_recovery) * 100.0, 2)
        if probes_after_recovery
        else 0.0
    )
    failures: list[str] = []
    if not recycle_command_ok:
        failures.append("replica recycle trigger failed")
    if recovery_seconds is None:
        failures.append("service did not recover before probe window ended")
    elif recovery_seconds > max_allowed_recovery_seconds:
        failures.append(
            f"recovery_seconds={recovery_seconds:.2f}s exceeded ceiling {max_allowed_recovery_seconds:.0f}s"
        )
    if duplicate_pods_detected > 0:
        failures.append(
            f"duplicate_pods_detected={duplicate_pods_detected} (hard ceiling is 0)"
        )
    if probes_after_recovery == 0 or post_pct < MIN_COMPLETION_RATE_PCT:
        failures.append(
            f"post_recovery_completion_rate_pct={post_pct:.2f}% below floor {MIN_COMPLETION_RATE_PCT:.2f}%"
        )

    return ScenarioDResult(
        name="Scenario D: Chaos / Gateway Replica Recycle Recovery",
        chaos_mode=chaos_mode,
        triggered_at_utc=triggered_at_utc,
        recycle_command_ok=recycle_command_ok,
        recovery_seconds=round(recovery_seconds, 2)
        if recovery_seconds is not None
        else None,
        max_allowed_recovery_seconds=max_allowed_recovery_seconds,
        probes_before=probes_before,
        probes_during_outage=probes_during_outage,
        probes_after_recovery=probes_after_recovery,
        post_recovery_completion_rate_pct=post_pct,
        duplicate_pods_detected=duplicate_pods_detected,
        passed=len(failures) == 0,
        gate_failures=failures,
    )


def render_scorecard_json(scorecard: StressScorecard) -> str:
    """Serialize scorecard to deterministic pretty JSON."""
    return json.dumps(asdict(scorecard), indent=2, sort_keys=False) + "\n"


def _fmt_ms(value: float | None) -> str:
    return "n/a" if value is None else f"{value:.1f} ms"


def _status_badge(passed: bool) -> str:
    return "PASS" if passed else "FAIL"


def render_scorecard_markdown(scorecard: StressScorecard) -> str:
    """Render a clean GitHub Flavored Markdown scorecard with zero em/en dashes."""
    lines: list[str] = [
        f"# Hussh Scale Stress Scorecard ({scorecard.run_id})",
        "",
        f"- **Verdict:** {_status_badge(scorecard.overall_passed)}",
        f"- **Generated (UTC):** {scorecard.generated_at_utc}",
        f"- **Disposable Project:** `{scorecard.project}`",
        f"- **Target Origin:** `{scorecard.target_url}` ({'loopback' if scorecard.is_loopback else 'remote stress'})",
        f"- **Real Canary Ratio:** `{scorecard.real_canary_ratio:.4f}` (external side effects disabled: `{scorecard.external_side_effects_disabled}`)",
        f"- **Estimated Cost / Cap:** `${scorecard.total_estimated_cost_usd:.4f}` / `${scorecard.budget_cap_usd:.2f}`",
        "",
    ]

    if scorecard.scenario_a is not None:
        a = scorecard.scenario_a
        lines.extend(
            [
                f"## {a.name}: {_status_badge(a.passed)}",
                "",
                "| Concurrency | Attempts | Completion % | Error % | 429s | Dup Leases | Wake p50 / p95 / p99 | First Token p50 / p95 / p99 | Cost / Turn | Gate |",
                "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
            ]
        )
        for step in a.steps:
            wake_str = f"{_fmt_ms(step.wake_ms.p50_ms)} / {_fmt_ms(step.wake_ms.p95_ms)} / {_fmt_ms(step.wake_ms.p99_ms)}"
            ft_str = (
                f"{_fmt_ms(step.first_token_ms.p50_ms)} / "
                f"{_fmt_ms(step.first_token_ms.p95_ms)} / "
                f"{_fmt_ms(step.first_token_ms.p99_ms)}"
            )
            lines.append(
                f"| {step.concurrency} | {step.attempts} | {step.completion_rate_pct:.2f}% | "
                f"{step.error_rate_pct:.2f}% | {step.rate_limited_429} | {step.duplicate_leases} | "
                f"{wake_str} | {ft_str} | ${step.cost_per_completed_turn_usd:.6f} | {_status_badge(step.passed)} |"
            )
        lines.append("")
        if a.gate_failures:
            lines.append("Gate failures: " + "; ".join(a.gate_failures))
            lines.append("")

    if scorecard.scenario_b is not None:
        b = scorecard.scenario_b
        lines.extend(
            [
                f"## {b.name}: {_status_badge(b.passed)}",
                "",
                "| Burst Size | Stagger Window | Completion % | Error % | Dup Leases | Queue Age p50 / p95 / p99 | Dispatch p95 |",
                "| --- | --- | --- | --- | --- | --- | --- |",
                f"| {b.burst_size} | {b.stagger_window_seconds:.1f}s | {b.completion_rate_pct:.2f}% | "
                f"{b.error_rate_pct:.2f}% | {b.duplicate_leases} | "
                f"{_fmt_ms(b.queue_age_ms.p50_ms)} / {_fmt_ms(b.queue_age_ms.p95_ms)} / {_fmt_ms(b.queue_age_ms.p99_ms)} | "
                f"{_fmt_ms(b.dispatch_latency_ms.p95_ms)} |",
                "",
            ]
        )
        if b.gate_failures:
            lines.append("Gate failures: " + "; ".join(b.gate_failures))
            lines.append("")

    if scorecard.scenario_c is not None:
        c = scorecard.scenario_c
        lines.extend(
            [
                f"## {c.name}: {_status_badge(c.passed)}",
                "",
                f"- **Qualification Mode:** `{c.qualification_mode}`",
                f"- **Target Thresholds (s):** `{c.target_durations_seconds}`",
                f"- **SSE Survived:** `{c.sse_passed_count}/{c.sse_total_count}`",
                f"- **Live Voice WS Survived:** `{c.ws_passed_count}/{c.ws_total_count}`",
                f"- **Premature Drops (30s Cliff / Total):** `{c.premature_drops_under_30s_cliff}` / `{c.premature_drops_total}`",
                "",
            ]
        )
        if c.gate_failures:
            lines.append("Gate failures: " + "; ".join(c.gate_failures))
            lines.append("")

    if scorecard.scenario_d is not None:
        d = scorecard.scenario_d
        rec_str = (
            "unrecovered"
            if d.recovery_seconds is None
            else f"{d.recovery_seconds:.2f}s"
        )
        lines.extend(
            [
                f"## {d.name}: {_status_badge(d.passed)}",
                "",
                f"- **Chaos Mode:** `{d.chaos_mode}` (triggered `{d.triggered_at_utc}`)",
                f"- **Recovery Time / Ceiling:** `{rec_str}` / `{d.max_allowed_recovery_seconds:.0f}s`",
                f"- **Post-Recovery Completion:** `{d.post_recovery_completion_rate_pct:.2f}%` ({d.probes_after_recovery} probes)",
                f"- **Duplicate Pods Detected:** `{d.duplicate_pods_detected}`",
                "",
            ]
        )
        if d.gate_failures:
            lines.append("Gate failures: " + "; ".join(d.gate_failures))
            lines.append("")

    if scorecard.notes:
        lines.append("## Notes")
        lines.append("")
        for note in scorecard.notes:
            lines.append(f"- {note}")
        lines.append("")

    return "\n".join(lines)
