#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Async qualification stress runner for Hussh One disposable stress environments.

Executes four core qualification scenarios strictly inside the fail-closed
safety fence (disposable ``hussh-stress-*`` project or local loopback only):
- Scenario A: Steady chat ramp (10 -> 25 -> 50 -> 80 -> 100 -> 300 -> 1,000)
- Scenario B: 8 AM scheduled briefing burst (staggered fan-out & queue age)
- Scenario C: 2-minute & 4-minute long stream survival (SSE + Live Voice WS)
- Scenario D: Chaos replica recycle & clean recovery (<= 5 min, 0 dup pods)
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import signal
import subprocess
import sys
import time
import uuid
from collections import defaultdict
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

import aiohttp

REPO_ROOT = Path(__file__).resolve().parents[2]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from scripts.stress.safety_fence import (  # noqa: E402
    DEFAULT_BUDGET_CAP_USD,
    DEFAULT_MAX_DURATION_SECONDS,
    DeadlineGuard,
    SafetyFencePolicy,
    SafetyFenceViolation,
    validate_safety_fence,
)
from scripts.stress.scorecard import (  # noqa: E402
    LB_DROP_CLIFF_SECONDS,
    MAX_ALLOWED_DUPLICATE_LEASES,
    MAX_ALLOWED_ERROR_RATE_PCT,
    MAX_CHAOS_RECOVERY_SECONDS,
    MIN_COMPLETION_RATE_PCT,
    LatencySummary,
    LongStreamRecord,
    RampStepMetrics,
    ScenarioAResult,
    ScenarioBResult,
    ScenarioCResult,
    ScenarioDResult,
    StressScorecard,
    evaluate_ramp_step,
    evaluate_scenario_c,
    evaluate_scenario_d,
    render_scorecard_json,
    render_scorecard_markdown,
)
from scripts.stress.synthetic_users import (  # noqa: E402
    SyntheticOwner,
    build_agui_payload,
    build_briefing_schedule_wave,
    generate_synthetic_owners,
    select_prompt,
)

DEFAULT_RAMP_STEPS: tuple[int, ...] = (10, 25, 50, 80, 100, 300, 1000)
DEFAULT_LONG_STREAM_DURATIONS: tuple[float, ...] = (125.0, 245.0)
ESTIMATED_REMOTE_STUB_TURN_COST_USD = 0.000015
ESTIMATED_CANARY_TURN_COST_USD = 0.0005
TEARDOWN_SCRIPT_PATH = REPO_ROOT / "scripts" / "stress" / "teardown_stress_env.sh"


def parse_ramp_steps(raw: str) -> list[int]:
    """Parse strictly increasing positive concurrency steps (e.g. '10,25,50,80,100,300,1000')."""
    parts = [p.strip() for p in raw.split(",") if p.strip()]
    if not parts:
        raise ValueError("At least one ramp step is required.")
    steps: list[int] = []
    for part in parts:
        value = int(part)
        if value < 1 or value > 2000:
            raise ValueError(f"Ramp step {value} outside safe bounds [1, 2000].")
        if steps and value <= steps[-1]:
            raise ValueError("Ramp steps must be strictly increasing.")
        steps.append(value)
    return steps


def parse_float_list(raw: str) -> list[float]:
    parts = [p.strip() for p in raw.split(",") if p.strip()]
    if not parts:
        raise ValueError("At least one duration value is required.")
    values = [float(p) for p in parts]
    if any(v <= 0.0 for v in values):
        raise ValueError("Durations must be positive numbers.")
    return values


def _ws_url_from_http(base_url: str, path: str) -> str:
    parsed = urlparse(base_url)
    ws_scheme = "wss" if parsed.scheme == "https" else "ws"
    return f"{ws_scheme}://{parsed.netloc}{path}"


@dataclass
class TurnOutcome:
    owner_id: str
    completed: bool
    http_status: int
    rate_limited_429: bool = False
    wake_ms: float | None = None
    first_token_ms: float | None = None
    total_ms: float | None = None
    lease_id: str | None = None
    pod_id: str | None = None
    cache_hit: bool = False
    estimated_cost_usd: float = 0.0
    error_detail: str = ""


class ActiveLeaseTracker:
    """Tracks concurrent active (lease_id, pod_id) per owner to catch duplicate leases."""

    def __init__(self) -> None:
        self._in_flight: dict[str, dict[str, int]] = defaultdict(
            lambda: defaultdict(int)
        )
        self.duplicate_events: int = 0

    def enter(self, owner_id: str, identity: str | None) -> None:
        if not identity:
            return
        bucket = self._in_flight[owner_id]
        bucket[identity] += 1
        active_distinct = sum(1 for count in bucket.values() if count > 0)
        if active_distinct > 1:
            self.duplicate_events += 1

    def leave(self, owner_id: str, identity: str | None) -> None:
        if not identity:
            return
        bucket = self._in_flight.get(owner_id)
        if not bucket or identity not in bucket:
            return
        bucket[identity] -= 1
        if bucket[identity] <= 0:
            del bucket[identity]
        if not bucket:
            self._in_flight.pop(owner_id, None)


@dataclass
class SuiteConfig:
    policy: SafetyFencePolicy
    run_id: str
    scenarios: tuple[str, ...] = ("A", "B", "C", "D")
    ramp_steps: list[int] = field(default_factory=lambda: list(DEFAULT_RAMP_STEPS))
    turns_per_owner: int = 1
    briefing_burst_size: int = 50
    briefing_stagger_seconds: float = 5.0
    long_stream_durations: list[float] = field(
        default_factory=lambda: list(DEFAULT_LONG_STREAM_DURATIONS)
    )
    long_stream_concurrency: int = 2
    keepalive_seconds: float = 15.0
    chaos_mode: str = "stub"  # "stub" | "cloudrun" | "gke" | "none"
    chaos_service: str = "sandbox-edge-gateway-stress"
    chaos_region: str = "us-central1"
    chaos_drain_seconds: float = 0.35
    chaos_recovery_timeout_seconds: float = MAX_CHAOS_RECOVERY_SECONDS
    route_style: str = "edge"  # "edge" | "direct"
    turn_timeout_seconds: float = 60.0
    retry_429_once: bool = False
    auto_teardown_mode: str = "delete"
    output_dir: Path | None = None


class StressSuiteRunner:
    """Orchestrates Scenarios A, B, C, and D with deadline/budget guards."""

    def __init__(self, config: SuiteConfig) -> None:
        self.config = config
        self.guard = DeadlineGuard(
            max_duration_seconds=config.policy.max_duration_seconds,
            budget_cap_usd=config.policy.budget_cap_usd,
        )
        self.total_estimated_cost_usd: float = 0.0
        self.lease_tracker = ActiveLeaseTracker()
        self._notes: list[str] = []

    def _chat_path(self, owner_id: str) -> str:
        if self.config.route_style == "direct":
            return "/api/one/agent-chat"
        return f"/u/{owner_id}/api/one/pod/agent-chat"

    def _voice_path(self, owner_id: str) -> str:
        if self.config.route_style == "direct":
            return "/api/one/voice/live"
        return f"/u/{owner_id}/api/one/voice/live"

    def _briefing_path(self, owner_id: str) -> str:
        if self.config.route_style == "direct":
            return "/api/one/schedules/dispatch"
        return f"/u/{owner_id}/api/one/pod/tasks/worker"

    def _turn_cost_usd(self, *, real_canary: bool = False) -> float:
        base = (
            0.0
            if self.config.policy.is_loopback
            else ESTIMATED_REMOTE_STUB_TURN_COST_USD
        )
        if real_canary:
            return base + ESTIMATED_CANARY_TURN_COST_USD
        return base

    async def _fetch_server_duplicate_leases(
        self, session: aiohttp.ClientSession
    ) -> int:
        try:
            async with session.get(
                f"{self.config.policy.target_url}/_stress/leases",
                timeout=aiohttp.ClientTimeout(total=5.0),
            ) as resp:
                if resp.status == 200:
                    payload = await resp.json()
                    return int(payload.get("duplicate_leases_detected", 0))
        except Exception:
            return 0
        return 0

    async def _execute_chat_turn(
        self,
        session: aiohttp.ClientSession,
        owner: SyntheticOwner,
        prompt_index: int,
        *,
        stress_profile: dict[str, Any] | None = None,
    ) -> TurnOutcome:
        self.guard.check(estimated_spent_usd=self.total_estimated_cost_usd)
        prompt = select_prompt(prompt_index)
        payload = build_agui_payload(owner, prompt, stress_profile=stress_profile)
        url = f"{self.config.policy.target_url}{self._chat_path(owner.owner_id)}"
        headers = {
            **owner.auth_headers(),
            "Accept": "text/event-stream",
            "Content-Type": "application/json",
        }
        started = time.monotonic()
        lease_identity: str | None = None
        lease_id: str | None = None
        pod_id: str | None = None
        wake_ms: float | None = None
        first_token_ms: float | None = None
        cache_hit = False
        real_canary = False
        saw_finished = False
        rate_limited = False
        attempts = 2 if self.config.retry_429_once else 1

        for attempt in range(attempts):
            try:
                async with session.post(
                    url,
                    allow_redirects=False,
                    json=payload,
                    headers=headers,
                    timeout=aiohttp.ClientTimeout(
                        total=self.config.turn_timeout_seconds
                    ),
                ) as resp:
                    if resp.status == 429:
                        rate_limited = True
                        if attempt + 1 < attempts:
                            retry_after = min(
                                2.0, float(resp.headers.get("Retry-After", "0.2"))
                            )
                            await asyncio.sleep(max(0.05, retry_after))
                            continue
                        return TurnOutcome(
                            owner_id=owner.owner_id,
                            completed=False,
                            http_status=429,
                            rate_limited_429=True,
                            total_ms=round((time.monotonic() - started) * 1000.0, 2),
                            error_detail="HTTP_429",
                        )
                    if resp.status != 200:
                        return TurnOutcome(
                            owner_id=owner.owner_id,
                            completed=False,
                            http_status=resp.status,
                            rate_limited_429=rate_limited,
                            total_ms=round((time.monotonic() - started) * 1000.0, 2),
                            error_detail=f"HTTP_{resp.status}",
                        )

                    hdr_lease = resp.headers.get("X-Stress-Lease-Id")
                    hdr_pod = resp.headers.get("X-Stress-Pod-Id")
                    hdr_wake = resp.headers.get("X-Stress-Wake-Ms")
                    if hdr_wake:
                        try:
                            wake_ms = float(hdr_wake)
                        except ValueError:
                            pass
                    if hdr_lease or hdr_pod:
                        lease_id = hdr_lease
                        pod_id = hdr_pod
                        lease_identity = f"{hdr_lease or ''}:{hdr_pod or ''}"
                        self.lease_tracker.enter(owner.owner_id, lease_identity)

                    async for raw_line in resp.content:
                        line = raw_line.decode("utf-8", errors="ignore").strip()
                        if (
                            not line
                            or line.startswith(":")
                            or not line.startswith("data:")
                        ):
                            continue
                        data_str = line[5:].strip()
                        if not data_str or data_str == "[DONE]":
                            continue
                        try:
                            event = json.loads(data_str)
                        except json.JSONDecodeError:
                            continue
                        if not isinstance(event, dict):
                            continue
                        ev_type = str(event.get("type") or "")
                        if ev_type == "RUN_STARTED":
                            if wake_ms is None and event.get("wakeMs") is not None:
                                wake_ms = float(event["wakeMs"])
                            if lease_identity is None and (
                                event.get("leaseId") or event.get("podId")
                            ):
                                lease_id = str(event.get("leaseId") or "")
                                pod_id = str(event.get("podId") or "")
                                lease_identity = f"{lease_id}:{pod_id}"
                                self.lease_tracker.enter(owner.owner_id, lease_identity)
                            if event.get("contextCacheHit") is True:
                                cache_hit = True
                            if event.get("realCanary") is True:
                                real_canary = True
                        elif ev_type in {"TEXT_MESSAGE_CONTENT", "TOOL_CALL_START"}:
                            if first_token_ms is None:
                                first_token_ms = round(
                                    (time.monotonic() - started) * 1000.0, 2
                                )
                        elif ev_type == "RUN_FINISHED":
                            usage = event.get("usage")
                            if isinstance(usage, dict):
                                if usage.get("contextCacheHit") is True:
                                    cache_hit = True
                                if usage.get("realCanary") is True:
                                    real_canary = True
                            saw_finished = True
                            break
                        elif ev_type == "RUN_ERROR":
                            return TurnOutcome(
                                owner_id=owner.owner_id,
                                completed=False,
                                http_status=200,
                                rate_limited_429=rate_limited,
                                wake_ms=wake_ms,
                                first_token_ms=first_token_ms,
                                total_ms=round(
                                    (time.monotonic() - started) * 1000.0, 2
                                ),
                                lease_id=lease_id,
                                pod_id=pod_id,
                                error_detail=str(event.get("code") or "RUN_ERROR"),
                            )
                    break
            except (aiohttp.ClientError, asyncio.TimeoutError) as exc:
                return TurnOutcome(
                    owner_id=owner.owner_id,
                    completed=False,
                    http_status=0,
                    rate_limited_429=rate_limited,
                    wake_ms=wake_ms,
                    first_token_ms=first_token_ms,
                    total_ms=round((time.monotonic() - started) * 1000.0, 2),
                    lease_id=lease_id,
                    pod_id=pod_id,
                    error_detail=type(exc).__name__,
                )
            finally:
                if lease_identity is not None:
                    self.lease_tracker.leave(owner.owner_id, lease_identity)
                    lease_identity = None

        total_ms = round((time.monotonic() - started) * 1000.0, 2)
        if wake_ms is None:
            wake_ms = first_token_ms if first_token_ms is not None else total_ms
        cost = self._turn_cost_usd(real_canary=real_canary) if saw_finished else 0.0
        self.total_estimated_cost_usd += cost
        return TurnOutcome(
            owner_id=owner.owner_id,
            completed=saw_finished,
            http_status=200,
            rate_limited_429=rate_limited,
            wake_ms=wake_ms,
            first_token_ms=first_token_ms,
            total_ms=total_ms,
            lease_id=lease_id,
            pod_id=pod_id,
            cache_hit=cache_hit,
            estimated_cost_usd=cost,
            error_detail="" if saw_finished else "NO_TERMINAL_EVENT",
        )

    async def run_scenario_a(self, session: aiohttp.ClientSession) -> ScenarioAResult:
        """Scenario A: Steady chat ramp across configured concurrency tiers."""
        max_concurrency = max(self.config.ramp_steps)
        owners = generate_synthetic_owners(max_concurrency, run_id=self.config.run_id)
        steps_metrics: list[RampStepMetrics] = []
        all_wake: list[float] = []
        all_ft: list[float] = []
        all_total: list[float] = []
        total_attempts = 0
        total_completed = 0
        total_errors = 0
        total_429 = 0
        total_cost = 0.0
        dup_before = self.lease_tracker.duplicate_events

        for concurrency in self.config.ramp_steps:
            self.guard.check(estimated_spent_usd=self.total_estimated_cost_usd)
            step_started = time.monotonic()
            step_dup_start = self.lease_tracker.duplicate_events
            step_owners = owners[:concurrency]

            async def _owner_worker(
                idx: int, owner: SyntheticOwner
            ) -> list[TurnOutcome]:
                results: list[TurnOutcome] = []
                for turn in range(self.config.turns_per_owner):
                    results.append(
                        await self._execute_chat_turn(session, owner, idx + turn)
                    )
                return results

            nested = await asyncio.gather(
                *[_owner_worker(i, owner) for i, owner in enumerate(step_owners)]
            )
            outcomes = [item for group in nested for item in group]

            server_dups = await self._fetch_server_duplicate_leases(session)
            step_dups = (
                self.lease_tracker.duplicate_events - step_dup_start
            ) + server_dups

            wake_vals = [
                o.wake_ms for o in outcomes if o.completed and o.wake_ms is not None
            ]
            ft_vals = [
                o.first_token_ms
                for o in outcomes
                if o.completed and o.first_token_ms is not None
            ]
            tot_vals = [
                o.total_ms for o in outcomes if o.completed and o.total_ms is not None
            ]
            completed = sum(1 for o in outcomes if o.completed)
            errors = len(outcomes) - completed
            rl_429 = sum(1 for o in outcomes if o.rate_limited_429)
            cache_hits = sum(1 for o in outcomes if o.completed and o.cache_hit)
            step_cost = sum(o.estimated_cost_usd for o in outcomes)

            step_metric = evaluate_ramp_step(
                concurrency=concurrency,
                attempts=len(outcomes),
                completed=completed,
                errors=errors,
                rate_limited_429=rl_429,
                duplicate_leases=step_dups,
                wake_samples_ms=wake_vals,
                first_token_samples_ms=ft_vals,
                total_samples_ms=tot_vals,
                cache_hits=cache_hits,
                estimated_cost_usd=step_cost,
                duration_seconds=time.monotonic() - step_started,
            )
            steps_metrics.append(step_metric)
            all_wake.extend(wake_vals)
            all_ft.extend(ft_vals)
            all_total.extend(tot_vals)
            total_attempts += len(outcomes)
            total_completed += completed
            total_errors += errors
            total_429 += rl_429
            total_cost += step_cost

        server_dups_final = await self._fetch_server_duplicate_leases(session)
        total_dups = (
            self.lease_tracker.duplicate_events - dup_before
        ) + server_dups_final
        completion_pct = (
            round((total_completed / total_attempts) * 100.0, 2)
            if total_attempts
            else 0.0
        )
        error_pct = (
            round((total_errors / total_attempts) * 100.0, 2)
            if total_attempts
            else 100.0
        )
        cost_per_turn = (
            round(total_cost / total_completed, 6) if total_completed else 0.0
        )

        failures: list[str] = []
        for s in steps_metrics:
            if not s.passed:
                failures.append(
                    f"step c={s.concurrency}: " + ", ".join(s.gate_failures)
                )
        if total_dups > MAX_ALLOWED_DUPLICATE_LEASES:
            failures.append(f"aggregate duplicate_leases={total_dups} > 0")
        if error_pct > MAX_ALLOWED_ERROR_RATE_PCT:
            failures.append(f"aggregate error_rate_pct={error_pct:.2f}% > 1.00%")

        return ScenarioAResult(
            name="Scenario A: Steady Chat Ramp",
            ramp_plan=list(self.config.ramp_steps),
            steps=steps_metrics,
            total_attempts=total_attempts,
            total_completed=total_completed,
            total_errors=total_errors,
            total_rate_limited_429=total_429,
            duplicate_leases=total_dups,
            completion_rate_pct=completion_pct,
            error_rate_pct=error_pct,
            wake_ms=LatencySummary.from_samples(all_wake),
            first_token_ms=LatencySummary.from_samples(all_ft),
            total_ms=LatencySummary.from_samples(all_total),
            estimated_cost_usd=round(total_cost, 6),
            cost_per_completed_turn_usd=cost_per_turn,
            passed=len(failures) == 0,
            gate_failures=failures,
        )

    async def run_scenario_b(self, session: aiohttp.ClientSession) -> ScenarioBResult:
        """Scenario B: 8 AM scheduled briefing burst measuring stagger and queue age."""
        self.guard.check(estimated_spent_usd=self.total_estimated_cost_usd)
        owners = generate_synthetic_owners(
            self.config.briefing_burst_size, run_id=f"{self.config.run_id}-b"
        )
        wave = build_briefing_schedule_wave(
            owners, stagger_window_seconds=self.config.briefing_stagger_seconds
        )
        dup_before = self.lease_tracker.duplicate_events
        wave_start = time.monotonic()

        async def _dispatch_one(task) -> tuple[bool, float | None, float | None]:
            delay = task.stagger_offset_seconds - (time.monotonic() - wave_start)
            if delay > 0.0:
                await asyncio.sleep(delay)
            self.guard.check(estimated_spent_usd=self.total_estimated_cost_usd)
            dispatch_started = time.monotonic()
            url = f"{self.config.policy.target_url}{self._briefing_path(task.owner.owner_id)}"
            identity: str | None = None
            try:
                async with session.post(
                    url,
                    json={
                        "taskId": task.task_id,
                        "ownerId": task.owner.owner_id,
                        "scheduledAtMs": task.scheduled_at_ms,
                        "prompt": task.prompt.text,
                        "externalSideEffectsDisabled": True,
                    },
                    headers={
                        **task.owner.auth_headers(),
                        "Content-Type": "application/json",
                    },
                    timeout=aiohttp.ClientTimeout(
                        total=self.config.turn_timeout_seconds
                    ),
                ) as resp:
                    if resp.status != 200:
                        return False, None, None
                    data = await resp.json()
                    identity = f"{data.get('leaseId', '')}:{data.get('podId', '')}"
                    self.lease_tracker.enter(task.owner.owner_id, identity)
                    queue_age = float(data.get("queueAgeMs", 0.0))
                    dispatch_ms = round(
                        (time.monotonic() - dispatch_started) * 1000.0, 2
                    )
                    cost = self._turn_cost_usd(real_canary=False)
                    self.total_estimated_cost_usd += cost
                    return True, queue_age, dispatch_ms
            except (aiohttp.ClientError, asyncio.TimeoutError):
                return False, None, None
            finally:
                if identity:
                    self.lease_tracker.leave(task.owner.owner_id, identity)

        results = await asyncio.gather(*[_dispatch_one(task) for task in wave])
        completed = sum(1 for ok, _, _ in results if ok)
        errors = len(results) - completed
        queue_ages = [qa for ok, qa, _ in results if ok and qa is not None]
        dispatch_latencies = [dl for ok, _, dl in results if ok and dl is not None]
        server_dups = await self._fetch_server_duplicate_leases(session)
        dups = (self.lease_tracker.duplicate_events - dup_before) + server_dups
        completion_pct = round((completed / len(wave)) * 100.0, 2) if wave else 0.0
        error_pct = round((errors / len(wave)) * 100.0, 2) if wave else 100.0
        est_cost = round(completed * self._turn_cost_usd(real_canary=False), 6)

        failures: list[str] = []
        if dups > MAX_ALLOWED_DUPLICATE_LEASES:
            failures.append(f"duplicate_leases={dups} > 0")
        if error_pct > MAX_ALLOWED_ERROR_RATE_PCT:
            failures.append(f"error_rate_pct={error_pct:.2f}% > 1.00%")
        if completion_pct < MIN_COMPLETION_RATE_PCT:
            failures.append(f"completion_rate_pct={completion_pct:.2f}% < 99.00%")

        return ScenarioBResult(
            name="Scenario B: 8 AM Scheduled Briefing Burst",
            burst_size=len(wave),
            stagger_window_seconds=self.config.briefing_stagger_seconds,
            completed=completed,
            errors=errors,
            duplicate_leases=dups,
            completion_rate_pct=completion_pct,
            error_rate_pct=error_pct,
            queue_age_ms=LatencySummary.from_samples(queue_ages),
            dispatch_latency_ms=LatencySummary.from_samples(dispatch_latencies),
            estimated_cost_usd=est_cost,
            passed=len(failures) == 0,
            gate_failures=failures,
        )

    async def _probe_long_sse(
        self,
        session: aiohttp.ClientSession,
        owner: SyntheticOwner,
        target_duration_s: float,
    ) -> LongStreamRecord:
        url = f"{self.config.policy.target_url}{self._chat_path(owner.owner_id)}"
        keepalive = min(
            self.config.keepalive_seconds, max(0.1, target_duration_s / 4.0)
        )
        payload = build_agui_payload(
            owner,
            select_prompt(0),
            stress_profile={
                "holdSeconds": target_duration_s,
                "keepaliveSeconds": keepalive,
                "tokens": 4,
            },
        )
        headers = {
            **owner.auth_headers(),
            "Accept": "text/event-stream",
            "Content-Type": "application/json",
            "X-Stress-Hold-Seconds": str(target_duration_s),
        }
        started = time.monotonic()
        frames = 0
        keepalives = 0
        saw_finished = False
        detail = ""
        try:
            async with session.post(
                url,
                json=payload,
                headers=headers,
                timeout=aiohttp.ClientTimeout(total=target_duration_s + 45.0),
            ) as resp:
                if resp.status != 200:
                    detail = f"HTTP_{resp.status}"
                else:
                    async for raw in resp.content:
                        line = raw.decode("utf-8", errors="ignore").strip()
                        if line.startswith(":"):
                            keepalives += 1
                            continue
                        if not line.startswith("data:"):
                            continue
                        frames += 1
                        try:
                            ev = json.loads(line[5:].strip())
                        except json.JSONDecodeError:
                            continue
                        if isinstance(ev, dict) and ev.get("type") == "RUN_FINISHED":
                            saw_finished = True
                            break
                        if isinstance(ev, dict) and ev.get("type") == "RUN_ERROR":
                            detail = str(ev.get("code") or "RUN_ERROR")
                            break
        except (aiohttp.ClientError, asyncio.TimeoutError) as exc:
            detail = type(exc).__name__

        survived_s = round(time.monotonic() - started, 3)
        survived_target = saw_finished and survived_s >= (target_duration_s * 0.92)
        premature = not survived_target
        cliff_drop = (
            premature
            and target_duration_s > LB_DROP_CLIFF_SECONDS
            and 25.0 <= survived_s <= 35.0
        )
        return LongStreamRecord(
            protocol="sse",
            owner_id=owner.owner_id,
            target_duration_seconds=target_duration_s,
            survived_seconds=survived_s,
            frames_received=frames,
            keepalives_received=keepalives,
            survived_target=survived_target,
            premature_drop=premature,
            dropped_around_30s_cliff=cliff_drop,
            detail=detail,
        )

    async def _probe_long_ws(
        self,
        session: aiohttp.ClientSession,
        owner: SyntheticOwner,
        target_duration_s: float,
    ) -> LongStreamRecord:
        ws_url = _ws_url_from_http(
            self.config.policy.target_url,
            f"{self._voice_path(owner.owner_id)}?hold_seconds={target_duration_s}",
        )
        started = time.monotonic()
        frames = 0
        keepalives = 0
        clean_close = False
        detail = ""
        try:
            async with session.ws_connect(
                ws_url,
                headers=owner.auth_headers(),
                heartbeat=15.0,
                timeout=aiohttp.ClientWSTimeout(
                    ws_receive=target_duration_s + 45.0, ws_close=10.0
                ),
            ) as ws:
                await ws.send_json(
                    {"type": "session.start", "holdSeconds": target_duration_s}
                )
                async for msg in ws:
                    if msg.type == aiohttp.WSMsgType.TEXT:
                        frames += 1
                        try:
                            data = json.loads(msg.data)
                        except json.JSONDecodeError:
                            continue
                        if isinstance(data, dict):
                            if data.get("type") == "audio.chunk":
                                keepalives += 1
                            elif data.get("type") == "session.closed":
                                clean_close = True
                                break
                    elif msg.type in {
                        aiohttp.WSMsgType.CLOSED,
                        aiohttp.WSMsgType.ERROR,
                    }:
                        detail = f"WS_{msg.type.name}"
                        break
        except (aiohttp.ClientError, asyncio.TimeoutError) as exc:
            detail = type(exc).__name__

        survived_s = round(time.monotonic() - started, 3)
        survived_target = clean_close and survived_s >= (target_duration_s * 0.92)
        premature = not survived_target
        cliff_drop = (
            premature
            and target_duration_s > LB_DROP_CLIFF_SECONDS
            and 25.0 <= survived_s <= 35.0
        )
        return LongStreamRecord(
            protocol="ws_voice",
            owner_id=owner.owner_id,
            target_duration_seconds=target_duration_s,
            survived_seconds=survived_s,
            frames_received=frames,
            keepalives_received=keepalives,
            survived_target=survived_target,
            premature_drop=premature,
            dropped_around_30s_cliff=cliff_drop,
            detail=detail,
        )

    async def run_scenario_c(self, session: aiohttp.ClientSession) -> ScenarioCResult:
        """Scenario C: Long stream survival (>120s and >240s SSE + Live Voice WS)."""
        self.guard.check(estimated_spent_usd=self.total_estimated_cost_usd)
        total_owners_needed = (
            len(self.config.long_stream_durations)
            * self.config.long_stream_concurrency
            * 2
        )
        owners = generate_synthetic_owners(
            max(2, total_owners_needed), run_id=f"{self.config.run_id}-c"
        )
        tasks = []
        cursor = 0
        for duration_s in self.config.long_stream_durations:
            for _ in range(self.config.long_stream_concurrency):
                tasks.append(self._probe_long_sse(session, owners[cursor], duration_s))
                cursor += 1
                tasks.append(self._probe_long_ws(session, owners[cursor], duration_s))
                cursor += 1
        records = list(await asyncio.gather(*tasks))
        result = evaluate_scenario_c(
            target_durations_seconds=self.config.long_stream_durations,
            records=records,
        )
        if result.qualification_mode != "live_lb_full":
            self._notes.append(
                "Scenario C ran with scaled durations for local verification; run with "
                "--long-stream-durations 125,245 against the stress Load Balancer for full >120s/>240s proof."
            )
        return result

    async def _trigger_chaos_recycle(self, session: aiohttp.ClientSession) -> bool:
        mode = self.config.chaos_mode
        if mode == "none":
            return True
        if mode == "stub":
            try:
                async with session.post(
                    f"{self.config.policy.target_url}/_stress/chaos/recycle",
                    json={"drainSeconds": self.config.chaos_drain_seconds},
                    timeout=aiohttp.ClientTimeout(total=10.0),
                ) as resp:
                    return resp.status == 200
            except (aiohttp.ClientError, asyncio.TimeoutError):
                return False
        if mode == "cloudrun":
            # Safety fence already proved self.config.policy.project matches ^hussh-stress-.
            token = subprocess.check_output(
                ["gcloud", "auth", "application-default", "print-access-token"],
                text=True,
            ).strip()
            env = {**os.environ, "CLOUDSDK_AUTH_ACCESS_TOKEN": token}
            recycle_tag = f"chaos-{int(time.time())}"
            proc = subprocess.run(
                [
                    "gcloud",
                    "run",
                    "services",
                    "update",
                    self.config.chaos_service,
                    f"--project={self.config.policy.project}",
                    f"--region={self.config.chaos_region}",
                    f"--update-env-vars=STRESS_CHAOS_RECYCLE_TAG={recycle_tag}",
                    "--quiet",
                ],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            return proc.returncode == 0
        if mode == "gke":
            proc = subprocess.run(
                [
                    "kubectl",
                    "rollout",
                    "restart",
                    f"deployment/{self.config.chaos_service}",
                    "-n",
                    "hussh-sandbox",
                ],
                capture_output=True,
                text=True,
                check=False,
            )
            return proc.returncode == 0
        raise ValueError(f"Unsupported chaos mode: {mode}")

    async def run_scenario_d(self, session: aiohttp.ClientSession) -> ScenarioDResult:
        """Scenario D: Gateway replica recycle and recovery within 5 minutes, 0 duplicate pods."""
        self.guard.check(estimated_spent_usd=self.total_estimated_cost_usd)
        owners = generate_synthetic_owners(6, run_id=f"{self.config.run_id}-d")
        dup_before = self.lease_tracker.duplicate_events

        # Pre-recycle baseline probes.
        pre_outcomes = await asyncio.gather(
            *[self._execute_chat_turn(session, owners[i], i) for i in range(3)]
        )
        probes_before = sum(1 for o in pre_outcomes if o.completed)

        triggered_at_utc = datetime.now(UTC).isoformat().replace("+00:00", "Z")
        recycle_started = time.monotonic()
        recycle_ok = await self._trigger_chaos_recycle(session)

        probes_during_outage = 0
        recovery_seconds: float | None = None
        poll_deadline = recycle_started + min(
            self.config.chaos_recovery_timeout_seconds,
            max(5.0, self.guard.remaining_seconds),
        )
        while time.monotonic() < poll_deadline:
            try:
                async with session.get(
                    f"{self.config.policy.target_url}/health/ready",
                    timeout=aiohttp.ClientTimeout(total=3.0),
                ) as resp:
                    if resp.status == 200:
                        recovery_seconds = time.monotonic() - recycle_started
                        break
                    probes_during_outage += 1
            except (aiohttp.ClientError, asyncio.TimeoutError):
                probes_during_outage += 1
            await asyncio.sleep(0.15 if self.config.policy.is_loopback else 1.5)

        post_outcomes = await asyncio.gather(
            *[
                self._execute_chat_turn(session, owners[i], i + 10)
                for i in range(len(owners))
            ]
        )
        post_completed = sum(1 for o in post_outcomes if o.completed)
        server_dups = await self._fetch_server_duplicate_leases(session)
        dup_pods = (self.lease_tracker.duplicate_events - dup_before) + server_dups

        return evaluate_scenario_d(
            chaos_mode=self.config.chaos_mode,
            triggered_at_utc=triggered_at_utc,
            recycle_command_ok=recycle_ok,
            recovery_seconds=recovery_seconds,
            probes_before=probes_before,
            probes_during_outage=probes_during_outage,
            probes_after_recovery=len(post_outcomes),
            post_recovery_completed=post_completed,
            duplicate_pods_detected=dup_pods,
            max_allowed_recovery_seconds=self.config.chaos_recovery_timeout_seconds,
        )

    async def run(self) -> StressScorecard:
        connector = aiohttp.TCPConnector(limit=0, ttl_dns_cache=300)
        session_headers: dict[str, str] = {}
        serverless_token = os.environ.get("STRESS_SERVERLESS_AUTH_TOKEN", "").strip()
        if serverless_token:
            session_headers["X-Serverless-Authorization"] = f"Bearer {serverless_token}"
        scenario_a: ScenarioAResult | None = None
        scenario_b: ScenarioBResult | None = None
        scenario_c: ScenarioCResult | None = None
        scenario_d: ScenarioDResult | None = None

        async with aiohttp.ClientSession(
            connector=connector, headers=session_headers or None
        ) as session:
            if "A" in self.config.scenarios:
                scenario_a = await self.run_scenario_a(session)
            if "B" in self.config.scenarios:
                scenario_b = await self.run_scenario_b(session)
            if "C" in self.config.scenarios:
                scenario_c = await self.run_scenario_c(session)
            if "D" in self.config.scenarios:
                scenario_d = await self.run_scenario_d(session)

        executed = [
            s for s in (scenario_a, scenario_b, scenario_c, scenario_d) if s is not None
        ]
        budget_ok = self.total_estimated_cost_usd <= self.config.policy.budget_cap_usd
        if not budget_ok:
            self._notes.append(
                f"Estimated spend ${self.total_estimated_cost_usd:.4f} exceeded cap ${self.config.policy.budget_cap_usd:.2f}."
            )
        overall_passed = (
            bool(executed) and budget_ok and all(s.passed for s in executed)
        )

        return StressScorecard(
            schema_version=1,
            run_id=self.config.run_id,
            generated_at_utc=datetime.now(UTC).isoformat().replace("+00:00", "Z"),
            project=self.config.policy.project,
            target_url=self.config.policy.target_url,
            is_loopback=self.config.policy.is_loopback,
            real_canary_ratio=self.config.policy.real_canary_ratio,
            budget_cap_usd=self.config.policy.budget_cap_usd,
            total_estimated_cost_usd=round(self.total_estimated_cost_usd, 6),
            external_side_effects_disabled=True,
            overall_passed=overall_passed,
            scenario_a=scenario_a,
            scenario_b=scenario_b,
            scenario_c=scenario_c,
            scenario_d=scenario_d,
            notes=self._notes,
        )


def invoke_auto_teardown(policy: SafetyFencePolicy, mode: str) -> int:
    """Invoke the fail-closed teardown script when configured for remote stress runs."""
    if mode == "none" or policy.is_loopback:
        return 0
    if not TEARDOWN_SCRIPT_PATH.exists():
        print(
            f"WARNING: teardown script missing at {TEARDOWN_SCRIPT_PATH}",
            file=sys.stderr,
        )
        return 1
    proc = subprocess.run(
        [
            "bash",
            str(TEARDOWN_SCRIPT_PATH),
            "--project",
            policy.project,
            "--mode",
            mode,
            "--execute",
        ],
        check=False,
    )
    return proc.returncode


def write_scorecard_artifacts(
    scorecard: StressScorecard, output_dir: Path
) -> tuple[Path, Path]:
    output_dir.mkdir(parents=True, exist_ok=True)
    json_path = output_dir / "scorecard.json"
    md_path = output_dir / "scorecard.md"
    json_path.write_text(render_scorecard_json(scorecard), encoding="utf-8")
    md_path.write_text(render_scorecard_markdown(scorecard), encoding="utf-8")
    return json_path, md_path


def _build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--project",
        required=True,
        help="Disposable stress GCP project matching ^hussh-stress- (e.g. hussh-stress-261230).",
    )
    parser.add_argument(
        "--target-url",
        required=True,
        help="Loopback or explicitly stress-scoped HTTPS origin.",
    )
    parser.add_argument(
        "--allow-stress-ip",
        default=None,
        help="Optional explicit static IP of the disposable stress Load Balancer.",
    )
    parser.add_argument(
        "--scenarios",
        default="all",
        help="Comma-separated subset of A,B,C,D or 'all' (default: all).",
    )
    parser.add_argument(
        "--ramp-steps",
        default="10,25,50,80,100,300,1000",
        help="Strictly increasing concurrency ramp tiers for Scenario A.",
    )
    parser.add_argument("--turns-per-owner", type=int, default=1)
    parser.add_argument("--briefing-burst-size", type=int, default=50)
    parser.add_argument("--briefing-stagger-seconds", type=float, default=5.0)
    parser.add_argument(
        "--long-stream-durations",
        default="125,245",
        help="Comma-separated hold durations in seconds for Scenario C (default: 125,245).",
    )
    parser.add_argument("--long-stream-concurrency", type=int, default=2)
    parser.add_argument("--keepalive-seconds", type=float, default=15.0)
    parser.add_argument(
        "--chaos-mode",
        choices=("stub", "cloudrun", "gke", "none"),
        default=None,
        help="Replica recycle driver for Scenario D (defaults to stub on loopback, cloudrun remotely).",
    )
    parser.add_argument("--chaos-service", default="sandbox-edge-gateway-stress")
    parser.add_argument("--chaos-region", default="us-central1")
    parser.add_argument("--chaos-drain-seconds", type=float, default=0.35)
    parser.add_argument(
        "--chaos-recovery-timeout",
        type=float,
        default=MAX_CHAOS_RECOVERY_SECONDS,
    )
    parser.add_argument("--route-style", choices=("edge", "direct"), default="edge")
    parser.add_argument("--turn-timeout-seconds", type=float, default=60.0)
    parser.add_argument("--retry-429-once", action="store_true")
    parser.add_argument(
        "--max-duration-seconds",
        type=int,
        default=DEFAULT_MAX_DURATION_SECONDS,
    )
    parser.add_argument("--budget-cap-usd", type=float, default=DEFAULT_BUDGET_CAP_USD)
    parser.add_argument("--real-canary-ratio", type=float, default=0.0)
    parser.add_argument("--enable-real-canary", action="store_true")
    parser.add_argument(
        "--auto-teardown-mode",
        choices=("delete", "scale-zero", "scale-down", "none"),
        default=SuiteConfig.auto_teardown_mode,
        help="Remote cleanup on exit or interrupt (default: delete). scale-down aliases scale-zero.",
    )
    parser.add_argument(
        "--output-dir",
        default=None,
        help="Directory for scorecard.json and scorecard.md (defaults to artifacts/stress/<run-id>).",
    )
    parser.add_argument("--run-id", default=None)
    return parser


def main(argv: list[str] | None = None) -> int:
    args = _build_arg_parser().parse_args(argv)
    try:
        policy = validate_safety_fence(
            project=args.project,
            target_url=args.target_url,
            max_duration_seconds=args.max_duration_seconds,
            budget_cap_usd=args.budget_cap_usd,
            real_canary_ratio=args.real_canary_ratio,
            enable_real_canary=args.enable_real_canary,
            allow_stress_ip=args.allow_stress_ip,
        )
        ramp_steps = parse_ramp_steps(args.ramp_steps)
        long_durations = parse_float_list(args.long_stream_durations)
    except (SafetyFenceViolation, ValueError) as exc:
        print(f"SAFETY FENCE REFUSAL: {exc}", file=sys.stderr)
        return 2

    if args.scenarios.strip().lower() == "all":
        scenarios = ("A", "B", "C", "D")
    else:
        scenarios = tuple(
            s.strip().upper() for s in args.scenarios.split(",") if s.strip()
        )
        invalid = [s for s in scenarios if s not in {"A", "B", "C", "D"}]
        if invalid or not scenarios:
            print(
                f"ERROR: invalid --scenarios selection: {args.scenarios}",
                file=sys.stderr,
            )
            return 2

    run_id = (
        args.run_id
        or f"stress-{datetime.now(UTC).strftime('%Y%m%dT%H%M%SZ')}-{uuid.uuid4().hex[:6]}"
    )
    output_dir = (
        Path(args.output_dir)
        if args.output_dir
        else (REPO_ROOT / "artifacts" / "stress" / run_id)
    )
    chaos_mode = args.chaos_mode or ("stub" if policy.is_loopback else "cloudrun")

    suite_config = SuiteConfig(
        policy=policy,
        run_id=run_id,
        scenarios=scenarios,
        ramp_steps=ramp_steps,
        turns_per_owner=max(1, args.turns_per_owner),
        briefing_burst_size=max(1, args.briefing_burst_size),
        briefing_stagger_seconds=max(0.0, args.briefing_stagger_seconds),
        long_stream_durations=long_durations,
        long_stream_concurrency=max(1, args.long_stream_concurrency),
        keepalive_seconds=max(0.1, args.keepalive_seconds),
        chaos_mode=chaos_mode,
        chaos_service=args.chaos_service,
        chaos_region=args.chaos_region,
        chaos_drain_seconds=max(0.0, args.chaos_drain_seconds),
        chaos_recovery_timeout_seconds=max(1.0, args.chaos_recovery_timeout),
        route_style=args.route_style,
        turn_timeout_seconds=max(1.0, args.turn_timeout_seconds),
        retry_429_once=bool(args.retry_429_once),
        auto_teardown_mode=args.auto_teardown_mode,
        output_dir=output_dir,
    )

    teardown_executed = False

    def _run_teardown_once() -> None:
        nonlocal teardown_executed
        if teardown_executed:
            return
        teardown_executed = True
        if suite_config.auto_teardown_mode != "none" and not policy.is_loopback:
            print(
                f"Executing auto-teardown ({suite_config.auto_teardown_mode}) for {policy.project}...",
                file=sys.stderr,
            )
            invoke_auto_teardown(policy, suite_config.auto_teardown_mode)

    def _signal_handler(signum: int, _frame: Any) -> None:
        print(f"Received signal {signum}; enforcing teardown trap.", file=sys.stderr)
        _run_teardown_once()
        raise SystemExit(128 + signum)

    signal.signal(signal.SIGINT, _signal_handler)
    signal.signal(signal.SIGTERM, _signal_handler)

    runner = StressSuiteRunner(suite_config)
    try:
        scorecard = asyncio.run(runner.run())
    except SafetyFenceViolation as exc:
        print(f"SAFETY FENCE ABORT: {exc}", file=sys.stderr)
        return 2
    finally:
        _run_teardown_once()

    json_path, md_path = write_scorecard_artifacts(scorecard, output_dir)
    print(render_scorecard_markdown(scorecard))
    print(f"Scorecard JSON: {json_path}")
    print(f"Scorecard Markdown: {md_path}")
    return 0 if scorecard.overall_passed else 1


if __name__ == "__main__":
    raise SystemExit(main())
