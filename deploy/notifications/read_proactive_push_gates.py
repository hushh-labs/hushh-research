#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Validate and read commit-pinned omnichannel proactive push gates (#11810).

Cloud Build has no spare custom substitutions beyond the 200-entry combined
backend+frontend ceiling, so per-lane proactive push rollout gates ride in
``deploy/notifications/proactive-push-gates.json`` inside the deployed commit
(matching ``deploy/uat-surface-gates.txt`` for Calendar follow-ups).
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

ORDERED_KEYS: tuple[str, ...] = (
    "ONE_PROACTIVE_PUSH_ENABLED",
    "ONE_PROACTIVE_DAILY_SLOTS",
    "ONE_PROACTIVE_MIN_SPACING_MINUTES",
    "ONE_PROACTIVE_COLLAPSE_TRAY",
    "ONE_PROACTIVE_QUIET_HOURS",
    "ONE_FEED_ATTENTION_PUSH_ENABLED",
    "HUSHH_SCHEDULE_RUN_NOTIFICATIONS_ENABLED",
)
VALID_ENVS = frozenset({"dev", "uat", "production"})
QUIET_HOURS_RE = re.compile(r"^([01][0-9]|2[0-3])-([01][0-9]|2[0-3])$")


def parse_proactive_push_gates(raw_text: str, env_name: str) -> tuple[str, ...]:
    """Validate and return the 7 ordered env values for ``env_name``."""
    if env_name not in VALID_ENVS:
        raise ValueError(f"Unsupported deploy environment: {env_name!r}")
    data = json.loads(raw_text)
    if not isinstance(data, dict) or env_name not in data or not isinstance(data[env_name], dict):
        raise ValueError(f"Missing lane object for {env_name!r}")
    lane = data[env_name]
    if set(lane.keys()) != set(ORDERED_KEYS):
        raise ValueError("Proactive push gate keys do not match exact schema")

    values: list[str] = []
    for key in ORDERED_KEYS:
        raw_val = lane[key]
        if not isinstance(raw_val, str):
            raise ValueError(f"{key} must be a string")
        val = raw_val.strip()
        if key in {
            "ONE_PROACTIVE_PUSH_ENABLED",
            "ONE_PROACTIVE_COLLAPSE_TRAY",
            "ONE_FEED_ATTENTION_PUSH_ENABLED",
            "HUSHH_SCHEDULE_RUN_NOTIFICATIONS_ENABLED",
        }:
            if val not in {"true", "false"}:
                raise ValueError(f"{key} must be 'true' or 'false', got {val!r}")
        elif key == "ONE_PROACTIVE_DAILY_SLOTS":
            if not val.isdigit() or not (0 <= int(val) <= 6):
                raise ValueError(f"{key} must be an integer 0..6, got {val!r}")
        elif key == "ONE_PROACTIVE_MIN_SPACING_MINUTES":
            if not val.isdigit() or not (30 <= int(val) <= 360):
                raise ValueError(f"{key} must be an integer 30..360, got {val!r}")
        elif key == "ONE_PROACTIVE_QUIET_HOURS":
            if not QUIET_HOURS_RE.match(val):
                raise ValueError(f"{key} must match HH-HH (00..23), got {val!r}")
        values.append(val)
    return tuple(values)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Read validated omnichannel proactive push gates.")
    parser.add_argument("file", help="Path to proactive-push-gates.json")
    parser.add_argument("--env", required=True, choices=sorted(VALID_ENVS))
    args = parser.parse_args(argv)
    try:
        values = parse_proactive_push_gates(Path(args.file).read_text(encoding="utf-8"), args.env)
    except (OSError, json.JSONDecodeError, ValueError) as exc:
        print(f"Invalid proactive push gates: {exc}", file=sys.stderr)
        return 1
    print(" ".join(values))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
