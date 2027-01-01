# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Fail-closed safety fence for disposable Hussh scale stress testing.

Enforces four hard invariants before any load socket or cloud command executes:
1. GCP project must match ``^hussh-stress-[a-z0-9][a-z0-9-]{2,30}$`` and is
   explicitly refused for Production, UAT, and Dev projects.
2. Target origin must never match any Production, UAT, Dev, or ``hushh-pda*``
   hostname; only loopback or explicitly stress-scoped origins are admitted.
3. Execution time and monthly spend are hard-capped (default 3600s, <= $500).
4. Real Vertex AI canary traffic defaults to 0.0 and requires explicit opt-in
   with a strict upper ceiling (<= 5%).
"""

from __future__ import annotations

import ipaddress
import re
import time
from dataclasses import dataclass
from urllib.parse import urlparse

STRESS_PROJECT_RE = re.compile(r"^hussh-stress-[a-z0-9][a-z0-9-]{2,30}$")

FORBIDDEN_PROJECTS = frozenset(
    {
        "hushh-pda",
        "hushh-pda-uat",
        "hushh-pda-dev",
        "hushh-ai-prod",
        "hushh-ai-uat",
        "hushh-tech-prod",
        "hussh-wiki-prod",
        "hussh-developer-platform",
        "hushh-gemini-bridge",
    }
)

FORBIDDEN_HOST_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    (
        "one.hussh/hushh domain",
        re.compile(r"(^|\.)one\.(hussh|hushh)\.(si|ai)$", re.IGNORECASE),
    ),
    (
        "api.hussh/hushh domain",
        re.compile(r"(^|\.)api\.(hussh|hushh)\.(si|ai)$", re.IGNORECASE),
    ),
    ("uat host label", re.compile(r"(^|\.)uat(\.|-)", re.IGNORECASE)),
    ("dev host label", re.compile(r"(^|\.)dev(\.|-)", re.IGNORECASE)),
    ("stage host label", re.compile(r"(^|\.)stage(\.|-)", re.IGNORECASE)),
    (
        "prod host label",
        re.compile(r"(^|[.-])(prod|production)([.-]|$)", re.IGNORECASE),
    ),
    ("hushh-pda identifier", re.compile(r"hushh-pda", re.IGNORECASE)),
    (
        "canonical hussh/hushh service domain",
        re.compile(
            r"(^|\.)(wiki|mcp|id|metrics|developer|www)\.(hussh|hushh)\.(si|ai)$",
            re.IGNORECASE,
        ),
    ),
    ("apex hussh/hushh domain", re.compile(r"^(hussh|hushh)\.(si|ai)$", re.IGNORECASE)),
    ("known UAT Cloud Run suffix", re.compile(r"f2gsa4kfsq", re.IGNORECASE)),
)

LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})
STRESS_HOST_MARKER_RE = re.compile(
    r"(hussh-stress-|(^|[.-])stress([.-]|$))", re.IGNORECASE
)

DEFAULT_MAX_DURATION_SECONDS = 3600
HARD_MAX_DURATION_SECONDS = 14400
DEFAULT_BUDGET_CAP_USD = 500.0
HARD_BUDGET_CAP_USD = 500.0
MAX_REAL_CANARY_RATIO = 0.05


class SafetyFenceViolation(RuntimeError):
    """Raised whenever a stress target, project, budget, or duration fails safety checks."""


@dataclass(frozen=True)
class SafetyFencePolicy:
    """Validated immutable execution envelope for a stress test run."""

    project: str
    target_url: str
    max_duration_seconds: int = DEFAULT_MAX_DURATION_SECONDS
    budget_cap_usd: float = DEFAULT_BUDGET_CAP_USD
    real_canary_ratio: float = 0.0
    enable_real_canary: bool = False
    allow_stress_ip: str | None = None
    is_loopback: bool = False
    external_side_effects_disabled: bool = True


def validate_project_id(project: str) -> str:
    """Validate that the GCP project is an explicitly allowed disposable stress project."""
    normalized = (project or "").strip()
    if not normalized:
        raise SafetyFenceViolation(
            "Refusing execution: --project is required and must match ^hussh-stress-."
        )
    lowered = normalized.lower()
    if lowered in FORBIDDEN_PROJECTS or "hushh-pda" in lowered:
        raise SafetyFenceViolation(
            f"Refusing execution against protected non-stress GCP project '{normalized}'."
        )
    if not STRESS_PROJECT_RE.fullmatch(normalized):
        raise SafetyFenceViolation(
            f"Refusing execution: project '{normalized}' does not match disposable stress "
            "allowlist pattern '^hussh-stress-[a-z0-9][a-z0-9-]{2,30}$'."
        )
    return normalized


def _normalize_ip(raw: str | None) -> str | None:
    if not raw:
        return None
    try:
        return str(ipaddress.ip_address(raw.strip()))
    except ValueError as exc:
        raise SafetyFenceViolation(
            f"Invalid --allow-stress-ip value '{raw}': {exc}"
        ) from exc


def validate_target_url(
    target_url: str,
    *,
    allow_stress_ip: str | None = None,
) -> tuple[str, bool]:
    """Validate that a target URL is loopback or an explicitly isolated stress origin.

    Returns ``(normalized_url, is_loopback)``.
    """
    raw = (target_url or "").strip()
    if not raw:
        raise SafetyFenceViolation("Refusing execution: --target-url is required.")
    parsed = urlparse(raw)
    scheme = (parsed.scheme or "").lower()
    if scheme not in {"http", "https", "ws", "wss"}:
        raise SafetyFenceViolation(
            f"Refusing target URL with unsupported scheme '{parsed.scheme}'."
        )
    if parsed.username or parsed.password:
        raise SafetyFenceViolation(
            "Refusing target URL containing embedded credentials."
        )
    hostname = (parsed.hostname or "").strip().lower()
    if not hostname:
        raise SafetyFenceViolation(f"Refusing target URL without a hostname: '{raw}'.")

    # Fail closed on every forbidden environment pattern before checking allowlists.
    for reason, pattern in FORBIDDEN_HOST_PATTERNS:
        if pattern.search(hostname):
            raise SafetyFenceViolation(
                f"Refusing execution against forbidden host '{hostname}' ({reason})."
            )

    if hostname in LOOPBACK_HOSTS:
        return raw.rstrip("/"), True

    normalized_allow_ip = _normalize_ip(allow_stress_ip)
    try:
        target_ip = ipaddress.ip_address(hostname)
    except ValueError:
        target_ip = None

    if target_ip is not None:
        if normalized_allow_ip is None or str(target_ip) != normalized_allow_ip:
            raise SafetyFenceViolation(
                f"Refusing execution against unapproved IP target '{hostname}'. "
                "Pass --allow-stress-ip with the disposable stress LB IP if targeting a raw IP."
            )
        if not target_ip.is_private and scheme not in {"https", "wss"}:
            raise SafetyFenceViolation(
                f"Refusing plaintext '{scheme}' against public stress IP '{hostname}'; use https/wss."
            )
        return raw.rstrip("/"), False

    if not STRESS_HOST_MARKER_RE.search(hostname):
        raise SafetyFenceViolation(
            f"Refusing execution against non-stress host '{hostname}'. "
            "Host must be loopback or explicitly stress-scoped (e.g. 'hussh-stress-*' or '*-stress-*')."
        )
    if (
        scheme not in {"https", "wss"}
        and not hostname.endswith(".internal")
        and not hostname.endswith(".local")
    ):
        raise SafetyFenceViolation(
            f"Refusing plaintext '{scheme}' against remote stress host '{hostname}'; use https/wss."
        )
    return raw.rstrip("/"), False


def validate_safety_fence(
    *,
    project: str,
    target_url: str,
    max_duration_seconds: int = DEFAULT_MAX_DURATION_SECONDS,
    budget_cap_usd: float = DEFAULT_BUDGET_CAP_USD,
    real_canary_ratio: float = 0.0,
    enable_real_canary: bool = False,
    allow_stress_ip: str | None = None,
) -> SafetyFencePolicy:
    """Validate all safety fence invariants and return an immutable policy."""
    valid_project = validate_project_id(project)
    valid_url, is_loopback = validate_target_url(
        target_url, allow_stress_ip=allow_stress_ip
    )

    if not isinstance(max_duration_seconds, int) or isinstance(
        max_duration_seconds, bool
    ):
        raise SafetyFenceViolation("--max-duration-seconds must be an integer.")
    if max_duration_seconds < 1 or max_duration_seconds > HARD_MAX_DURATION_SECONDS:
        raise SafetyFenceViolation(
            f"Refusing --max-duration-seconds={max_duration_seconds}; "
            f"allowed range is 1..{HARD_MAX_DURATION_SECONDS} seconds."
        )

    if budget_cap_usd <= 0.0 or budget_cap_usd > HARD_BUDGET_CAP_USD:
        raise SafetyFenceViolation(
            f"Refusing --budget-cap-usd={budget_cap_usd}; "
            f"must be > 0 and <= ${HARD_BUDGET_CAP_USD:.2f}."
        )

    if real_canary_ratio < 0.0 or real_canary_ratio > MAX_REAL_CANARY_RATIO:
        raise SafetyFenceViolation(
            f"Refusing --real-canary-ratio={real_canary_ratio}; "
            f"must stay within [0.0, {MAX_REAL_CANARY_RATIO}]."
        )
    if real_canary_ratio > 0.0 and not enable_real_canary:
        raise SafetyFenceViolation(
            "Refusing non-zero --real-canary-ratio without explicit --enable-real-canary opt-in."
        )

    return SafetyFencePolicy(
        project=valid_project,
        target_url=valid_url,
        max_duration_seconds=max_duration_seconds,
        budget_cap_usd=round(float(budget_cap_usd), 2),
        real_canary_ratio=float(real_canary_ratio),
        enable_real_canary=bool(enable_real_canary),
        allow_stress_ip=_normalize_ip(allow_stress_ip),
        is_loopback=is_loopback,
        external_side_effects_disabled=True,
    )


class DeadlineGuard:
    """Enforces monotonic wall-clock duration and dollar spend caps during a run."""

    def __init__(
        self,
        *,
        max_duration_seconds: int,
        budget_cap_usd: float,
        clock=time.monotonic,
    ) -> None:
        self._clock = clock
        self._started_at = clock()
        self._max_duration_seconds = max_duration_seconds
        self._budget_cap_usd = budget_cap_usd

    @property
    def elapsed_seconds(self) -> float:
        return max(0.0, self._clock() - self._started_at)

    @property
    def remaining_seconds(self) -> float:
        return max(0.0, self._max_duration_seconds - self.elapsed_seconds)

    def is_expired(self) -> bool:
        return self.elapsed_seconds >= self._max_duration_seconds

    def check(self, *, estimated_spent_usd: float = 0.0) -> None:
        if self.is_expired():
            raise SafetyFenceViolation(
                f"Hard max duration exceeded ({self._max_duration_seconds}s); aborting run and triggering teardown."
            )
        if estimated_spent_usd > self._budget_cap_usd:
            raise SafetyFenceViolation(
                f"Estimated spend (${estimated_spent_usd:.2f}) exceeded hard budget cap "
                f"(${self._budget_cap_usd:.2f}); aborting run."
            )
