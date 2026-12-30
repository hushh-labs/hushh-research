# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Deterministic synthetic multi-owner workload generator for stress qualification.

Generates isolated synthetic owner identities and AG-UI / Live Voice / 8 AM
briefing payloads using ephemeral stress-only HMAC tokens. Zero real user IDs,
zero Firebase secrets, and zero external email/Stripe/Plaid/FCM side effects.
"""

from __future__ import annotations

import hashlib
import hmac
import secrets
import time
import uuid
from dataclasses import dataclass
from typing import Any


@dataclass(frozen=True)
class SyntheticOwner:
    """One synthetic owner identity for isolated multi-tenant load generation."""

    owner_id: str
    shard_index: int
    timezone: str
    bearer_token: str

    def auth_headers(self) -> dict[str, str]:
        return {
            "Authorization": f"Bearer {self.bearer_token}",
            "X-Stress-Owner-Id": self.owner_id,
            "X-Stress-No-External-Side-Effects": "true",
        }


@dataclass(frozen=True)
class StressPrompt:
    prompt_id: str
    category: str
    text: str
    expected_tokens: int


STRESS_PROMPTS: tuple[StressPrompt, ...] = (
    StressPrompt(
        prompt_id="quick_status",
        category="general",
        text="Give me a concise three-bullet summary of my priorities today.",
        expected_tokens=24,
    ),
    StressPrompt(
        prompt_id="memory_lookup",
        category="memory",
        text="What travel and dining preferences do you keep in my vault?",
        expected_tokens=32,
    ),
    StressPrompt(
        prompt_id="consent_audit",
        category="consent",
        text="List any active consent grants and tell me when the next one expires.",
        expected_tokens=28,
    ),
    StressPrompt(
        prompt_id="portfolio_brief",
        category="finance",
        text="Summarize my synthetic holdings allocation and risk concentration.",
        expected_tokens=36,
    ),
    StressPrompt(
        prompt_id="morning_briefing",
        category="briefing",
        text="Prepare my 8 AM briefing covering schedule, unread priorities, and reminders.",
        expected_tokens=40,
    ),
)

_TIMEZONES: tuple[str, ...] = (
    "America/Los_Angeles",
    "America/New_York",
    "UTC",
    "Europe/London",
    "Asia/Kolkata",
)


def _derive_synthetic_token(owner_id: str, *, run_id: str, signing_key: bytes) -> str:
    payload = f"stress.v1.{run_id}.{owner_id}".encode("utf-8")
    digest = hmac.new(signing_key, payload, hashlib.sha256).hexdigest()[:32]
    return f"stress_v1_{owner_id}_{digest}"


def generate_synthetic_owners(
    count: int,
    *,
    run_id: str,
    signing_key: str | None = None,
    offset: int = 0,
) -> list[SyntheticOwner]:
    """Generate ``count`` deterministic synthetic owners scoped to ``run_id``."""
    if count < 1:
        raise ValueError("Synthetic owner count must be >= 1.")
    key_bytes = (
        signing_key.encode("utf-8")
        if signing_key is not None
        else secrets.token_bytes(32)
    )
    owners: list[SyntheticOwner] = []
    for idx in range(offset, offset + count):
        owner_id = f"stress-owner-{idx + 1:04d}"
        token = _derive_synthetic_token(owner_id, run_id=run_id, signing_key=key_bytes)
        owners.append(
            SyntheticOwner(
                owner_id=owner_id,
                shard_index=idx,
                timezone=_TIMEZONES[idx % len(_TIMEZONES)],
                bearer_token=token,
            )
        )
    return owners


def select_prompt(index: int, *, category: str | None = None) -> StressPrompt:
    """Select a deterministic synthetic prompt."""
    if category:
        filtered = [p for p in STRESS_PROMPTS if p.category == category]
        if filtered:
            return filtered[index % len(filtered)]
    return STRESS_PROMPTS[index % len(STRESS_PROMPTS)]


def build_agui_payload(
    owner: SyntheticOwner,
    prompt: StressPrompt,
    *,
    thread_id: str | None = None,
    run_id: str | None = None,
    stress_profile: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Build a canonical AG-UI ``RunAgentInput`` payload matching ``/api/one/agent-chat``."""
    forwarded: dict[str, Any] = {
        "timezone": owner.timezone,
        "screenContext": {"screen": "agent", "signed_in": True, "stress": True},
        "externalSideEffectsDisabled": True,
    }
    if stress_profile:
        forwarded["stressProfile"] = dict(stress_profile)
    return {
        "threadId": thread_id
        or f"stress-thread-{owner.owner_id}-{uuid.uuid4().hex[:10]}",
        "runId": run_id or f"stress-run-{uuid.uuid4().hex[:16]}",
        "state": {},
        "messages": [
            {
                "id": f"stress-msg-{uuid.uuid4().hex[:12]}",
                "role": "user",
                "content": prompt.text,
            }
        ],
        "tools": [],
        "context": [],
        "forwardedProps": forwarded,
    }


@dataclass(frozen=True)
class ScheduledBriefingTask:
    """One scheduled 8 AM briefing fan-out item with deterministic stagger offset."""

    task_id: str
    owner: SyntheticOwner
    scheduled_at_ms: int
    stagger_offset_seconds: float
    prompt: StressPrompt


def build_briefing_schedule_wave(
    owners: list[SyntheticOwner],
    *,
    stagger_window_seconds: float,
    base_epoch_ms: int | None = None,
) -> list[ScheduledBriefingTask]:
    """Build an 8 AM scheduled briefing wave across ``owners`` with deterministic stagger."""
    if not owners:
        return []
    epoch_ms = base_epoch_ms if base_epoch_ms is not None else int(time.time() * 1000)
    briefing_prompt = select_prompt(0, category="briefing")
    total = len(owners)
    tasks: list[ScheduledBriefingTask] = []
    for idx, owner in enumerate(owners):
        # Deterministic spread across [0, stagger_window_seconds] using golden-ratio permutation
        # so owners are evenly distributed rather than clustered by shard.
        if total == 1 or stagger_window_seconds <= 0.0:
            offset_s = 0.0
        else:
            frac = ((idx * 2654435761) % total) / float(total)
            offset_s = round(frac * stagger_window_seconds, 4)
        tasks.append(
            ScheduledBriefingTask(
                task_id=f"briefing-0800-{owner.owner_id}",
                owner=owner,
                scheduled_at_ms=epoch_ms,
                stagger_offset_seconds=offset_s,
                prompt=briefing_prompt,
            )
        )
    tasks.sort(key=lambda item: item.stagger_offset_seconds)
    return tasks
