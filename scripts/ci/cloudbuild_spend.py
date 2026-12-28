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
# Default-pool list prices in us-central1 (https://cloud.google.com/build/pricing).
# An unspecified default worker is billed at the largest supported rate.
DEFAULT_POOL_RATES = {
    "E2_MEDIUM": 0.003,
    "E2_HIGHCPU_8": 0.0156,
    "N1_HIGHCPU_8": 0.016,
    "E2_HIGHCPU_32": 0.064,
    "N1_HIGHCPU_32": 0.064,
}
DEFAULT_POOL_UNKNOWN = object()
MAX_DEFAULT_RATE = max(*DEFAULT_POOL_RATES.values(), *RATES.values())
# Private-pool placeholder tags emitted when submission could not resolve the live SKU.
UNRESOLVED_MACHINE_TAGS = frozenset({"unresolved", "unknown"})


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


# Read-only us-central1 worker pool observations, 2026-12-25. The Cloud Build
# submitter may have workerpools.use without workerpools.get. Never extrapolate
# this price across an unobserved resize or onto a pool with a similar name.
VERIFIED_POOL = "projects/hussh-ci-compute/locations/us-central1/workerPools/hussh-ci-mirror"
VERIFIED_FROM = _timestamp("2026-12-23T02:26:11Z")  # rounded up from updateTime
VERIFIED_THROUGH = _timestamp("2026-12-25T18:32:09Z")


def _pool_rate_source(api, policy):
    # A current SKU only describes builds that started after the last configuration
    # change. Do not assume the configured default was always the pool's SKU.
    config = api.pool_config(policy.worker_pool)
    if not config:
        if (
            policy.worker_pool == VERIFIED_POOL
            and policy.raw.get("worker_pool_machine_type") == "e2-standard-4"
        ):
            return "e2-standard-4", VERIFIED_FROM, VERIFIED_THROUGH
        return None
    try:
        machine, updated = config
        if machine in RATES:
            return machine, _timestamp(updated), None
    except (TypeError, ValueError):
        pass
    return None


def _machine(build, policy):
    tags = build.get("tags", [])
    if not isinstance(tags, list) or not all(isinstance(tag, str) for tag in tags):
        raise ValueError
    machines = [tag.removeprefix("machine-") for tag in tags if tag.startswith("machine-")]
    options = build.get("options", {})
    if not isinstance(options, dict):
        raise ValueError
    pool_config = options.get("pool", {})
    if not isinstance(pool_config, dict):
        raise ValueError
    pool = pool_config.get("name")
    if pool is not None and not isinstance(pool, str):
        raise ValueError
    override = options.get("machineType", "UNSPECIFIED")
    if override in ("UNSPECIFIED", "MACHINE_TYPE_UNSPECIFIED"):
        override = None
    elif not isinstance(override, str) or not override:
        raise ValueError
    if not pool:
        # A default-pool build cannot inherit private-pool pricing or tags.
        if machines and machines != ["unresolved"] and (
            override not in DEFAULT_POOL_RATES or machines != [override]
        ):
            raise ValueError
        return override if override in DEFAULT_POOL_RATES else DEFAULT_POOL_UNKNOWN
    if pool != policy.worker_pool:
        raise ValueError
    if not machines or (len(machines) == 1 and machines[0] in UNRESOLVED_MACHINE_TAGS):
        return override
    if len(machines) != 1 or machines[0] not in RATES:
        raise ValueError
    if override and override != machines[0]:
        raise ValueError
    return machines[0]


def _apis_for_snapshot(api, policy, extra_apis):
    apis = [api]
    if extra_apis:
        apis.extend(extra_apis)
    else:
        # Always retain global 24h spend visibility whenever global_pool_region is
        # configured, even if global_pool.enabled is toggled off during drain.
        global_region = getattr(policy, "global_pool_region", "")
        for_region = getattr(api, "for_region", None)
        if global_region and global_region != getattr(api, "region", policy.region) and callable(for_region):
            candidate = for_region(global_region)
            if candidate is not None and candidate is not api:
                apis.append(candidate)
    return apis


def _build_fingerprint(build):
    return (
        build.get("status"),
        build.get("startTime"),
        build.get("finishTime"),
        build.get("options"),
        tuple(build.get("tags", ())) if isinstance(build.get("tags"), list) else build.get("tags"),
    )


def snapshot(api, policy, *, now=None, extra_apis=()):
    now = now or dt.datetime.now(dt.UTC)
    cutoff = now - dt.timedelta(days=1)
    result = {
        "as_of": now.isoformat(),
        "estimated_usd": None,
        "builds_examined": 0,
        "legacy_builds": 0,
        "pool_priced_builds": 0,
        "pinned_pool_builds": 0,
        "outside_pool_builds": 0,
        "max_rate_builds": 0,
        "uncertainty": None,
    }
    if policy.region != "us-central1":
        return dict(result, uncertainty="unknown_region_rate")

    # Filtering by creation would omit builds already running at the window edge.
    query = (
        f'finish_time >= "{cutoff.isoformat()}" OR status="WORKING" '
        'OR status="PENDING" OR status="QUEUED"'
    )
    all_seen_builds = {}
    dollar_seconds = Decimal(0)
    pool_checked = False
    pool_source = None
    for region_api in _apis_for_snapshot(api, policy, extra_apis):
        token = ""
        seen_tokens = set()
        region_seen_ids = set()
        completed_region = False
        for _ in range(MAX_PAGES):
            try:
                page = region_api._build_page(
                    query,
                    PAGE_SIZE,
                    token,
                    fields="nextPageToken,builds(id,status,startTime,finishTime,tags,options(pool,machineType))",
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
                    if not isinstance(build_id, str) or not build_id or build_id in region_seen_ids:
                        raise ValueError
                    region_seen_ids.add(build_id)
                    fingerprint = _build_fingerprint(build)
                    if build_id in all_seen_builds:
                        if all_seen_builds[build_id] != fingerprint:
                            raise ValueError
                        continue
                    all_seen_builds[build_id] = fingerprint
                    seconds = _overlap(build, cutoff, now)
                    if seconds:
                        machine = _machine(build, policy)
                        if machine is None:
                            result["legacy_builds"] += 1
                            if not pool_checked:
                                pool_source = _pool_rate_source(api, policy)
                                pool_checked = True
                            if pool_source and _timestamp(build["startTime"]) >= pool_source[1]:
                                sku, _, through = pool_source
                                if through is None or _timestamp(build["startTime"]) <= through:
                                    machine = sku
                                    result["pool_priced_builds"] += 1
                                    if through is not None:
                                        result["pinned_pool_builds"] += 1
                        if machine is DEFAULT_POOL_UNKNOWN:
                            result["outside_pool_builds"] += 1
                            result["max_rate_builds"] += 1
                            rate = MAX_DEFAULT_RATE
                        elif machine in DEFAULT_POOL_RATES:
                            result["outside_pool_builds"] += 1
                            rate = DEFAULT_POOL_RATES[machine]
                        elif machine in RATES:
                            rate = RATES[machine]
                        else:
                            result["max_rate_builds"] += 1
                            rate = max(RATES.values())
                        dollar_seconds += Decimal(str(seconds)) * Decimal(str(rate))
                    result["builds_examined"] += 1
                except (AttributeError, KeyError, TypeError, ValueError, OverflowError):
                    return dict(result, uncertainty="invalid_or_unpriced_build")
            token = page.get("nextPageToken", "")
            if not isinstance(token, str) or token in seen_tokens:
                return dict(result, uncertainty="invalid_pagination")
            if not token:
                completed_region = True
                break
            seen_tokens.add(token)
        if not completed_region:
            return dict(result, uncertainty="page_limit")
    result["estimated_usd"] = float(dollar_seconds / 60)
    if result["max_rate_builds"]:
        result["uncertainty"] = "legacy_max_rate"
    return result
