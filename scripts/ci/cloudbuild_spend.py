# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Regional rolling execution estimate for admission, excluding storage and network."""

from __future__ import annotations

import datetime as dt
from decimal import Decimal

from cloudbuild_telemetry import RATES

# Bound coordinator work even for a runaway retry loop. Never admit on a partial sum.
MAX_PAGES = 50
PAGE_SIZE = 200
TERMINAL = {"SUCCESS", "FAILURE", "TIMEOUT", "INTERNAL_ERROR", "CANCELLED", "EXPIRED"}


def _timestamp(value):
    stamp = dt.datetime.fromisoformat(value)
    if not stamp.tzinfo:
        raise ValueError
    return stamp.astimezone(dt.UTC)


def _overlap(build, cutoff, now):
    status = build["status"]
    if status in {"PENDING", "QUEUED"}:
        if "startTime" in build or "finishTime" in build:
            raise ValueError
        return 0
    if status == "WORKING" and "finishTime" not in build:
        end = now
    elif status in TERMINAL:
        end = _timestamp(build["finishTime"])
        if end <= cutoff:
            return 0
        if status in {"CANCELLED", "EXPIRED"} and "startTime" not in build:
            return 0  # Terminated before worker assignment.
    else:
        raise ValueError
    start = _timestamp(build["startTime"])
    if start > end:
        raise ValueError
    return max(0, (min(end, now) - max(start, cutoff)).total_seconds())


def _machine(build, policy):
    tags = build.get("tags", [])
    if not isinstance(tags, list) or not all(isinstance(tag, str) for tag in tags):
        raise ValueError
    machines = [tag.removeprefix("machine-") for tag in tags if tag.startswith("machine-")]
    pool = build.get("options", {}).get("pool", {}).get("name")
    if not pool or pool != policy.worker_pool:
        raise ValueError
    if not machines:
        # Legacy builds have no historical SKU. Never backfill from today's pool.
        return None
    if len(machines) != 1 or machines[0] not in RATES:
        raise ValueError
    return machines[0]


def snapshot(api, policy, *, now=None):
    now = now or dt.datetime.now(dt.UTC)
    cutoff = now - dt.timedelta(days=1)
    result = {
        "as_of": now.isoformat(),
        "estimated_usd": None,
        "builds_examined": 0,
        "legacy_builds": 0,
        "uncertainty": None,
    }
    if policy.region != "us-central1":
        return dict(result, uncertainty="unknown_region_rate")

    # Filtering by creation would omit builds already running at the window edge.
    query = (
        f'finish_time >= "{cutoff.isoformat()}" OR status="WORKING" '
        'OR status="PENDING" OR status="QUEUED"'
    )
    token = ""
    seen_tokens = set()
    seen_ids = set()
    dollar_seconds = Decimal(0)
    for _ in range(MAX_PAGES):
        try:
            page = api._build_page(
                query,
                PAGE_SIZE,
                token,
                fields="nextPageToken,builds(id,status,startTime,finishTime,tags,options(pool))",
            )
        except Exception:  # noqa: BLE001 - token, HTTP or decoding failure denies admission.
            return dict(result, uncertainty="inventory_unavailable")
        if not isinstance(page, dict) or page.keys() - {"builds", "nextPageToken"}:
            return dict(result, uncertainty="invalid_page")
        builds = page.get("builds", [])
        if not isinstance(builds, list) or len(builds) > PAGE_SIZE:
            return dict(result, uncertainty="invalid_page")
        for build in builds:
            try:
                build_id = build["id"]
                if not isinstance(build_id, str) or not build_id or build_id in seen_ids:
                    raise ValueError
                seen_ids.add(build_id)
                seconds = _overlap(build, cutoff, now)
                if seconds:
                    machine = _machine(build, policy)
                    if machine is None:
                        result["legacy_builds"] += 1
                        rate = max(RATES.values())
                    else:
                        rate = RATES[machine]
                    dollar_seconds += Decimal(str(seconds)) * Decimal(str(rate))
                result["builds_examined"] += 1
            except (AttributeError, KeyError, TypeError, ValueError, OverflowError):
                return dict(result, uncertainty="invalid_or_unpriced_build")
        token = page.get("nextPageToken", "")
        if not isinstance(token, str) or token in seen_tokens:
            return dict(result, uncertainty="invalid_pagination")
        if not token:
            result["estimated_usd"] = float(dollar_seconds / 60)
            if result["legacy_builds"]:
                result["uncertainty"] = "legacy_max_rate"
            return result
        seen_tokens.add(token)
    return dict(result, uncertainty="page_limit")
