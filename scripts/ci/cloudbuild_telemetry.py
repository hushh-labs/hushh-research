# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Advisory metrics only. Never use a worker's self-report for lane decisions."""

from __future__ import annotations

import datetime as dt
import json
import math
import re
from concurrent.futures import ThreadPoolExecutor
from typing import Any

# Private pool list prices in Iowa. Compare identical elapsed times, not workloads.
RATES = {
    "e2-standard-4": 0.012,
    "n2d-standard-8": 0.030248,
    "n2d-standard-4": 0.015124,
    "e2-standard-8": 0.024,
    "e2-standard-16": 0.048,
    "e2-highcpu-16": 0.032,
    "e2-highcpu-32": 0.064,
}
# Default-pool list prices in us-central1 / global (https://cloud.google.com/build/pricing).
DEFAULT_POOL_RATES = {
    "E2_MEDIUM": 0.003,
    "E2_HIGHCPU_8": 0.0156,
    "N1_HIGHCPU_8": 0.016,
    "E2_HIGHCPU_32": 0.064,
    "N1_HIGHCPU_32": 0.064,
}
VCPUS = {
    "e2-standard-4": 4,
    "n2d-standard-8": 8,
    "n2d-standard-4": 4,
    "e2-standard-8": 8,
    "e2-standard-16": 16,
    "e2-highcpu-16": 16,
    "e2-highcpu-32": 32,
    "E2_MEDIUM": 1,
    "E2_HIGHCPU_8": 8,
    "N1_HIGHCPU_8": 8,
    "E2_HIGHCPU_32": 32,
    "N1_HIGHCPU_32": 32,
}


def duration(span, start="startTime", end="endTime"):
    try:
        a, b = (dt.datetime.fromisoformat(span[k].replace("Z", "+00:00")) for k in (start, end))
        if a.tzinfo and b.tzinfo and b >= a:
            return (b - a).total_seconds()
    except (AttributeError, KeyError, TypeError, ValueError, OverflowError):
        pass
    return None


def seconds(value):
    return (
        value
        if type(value) in (int, float) and math.isfinite(value) and 0 <= value <= 86400
        else None
    )


def megabytes(value):
    return (
        round(float(value), 1)
        if type(value) in (int, float) and math.isfinite(value) and 0 <= value <= 1024 * 1024
        else None
    )


def worker_metrics(raw: bytes | None, lane: str, sha: str) -> dict[str, Any]:
    """Allowlist a bounded result. Ignore missing, mismatched or malformed fields."""
    result = json.loads(raw or b"{}")
    if not isinstance(result, dict) or result.get("lane") != lane or result.get("sha") != sha:
        return {}
    data: dict[str, Any] = {}
    cache = result.get("cache")
    if isinstance(cache, dict) and type(cache.get("enabled")) is bool:
        data["cache_enabled"] = cache["enabled"]
        if cache["enabled"]:
            for key in ("hits", "misses"):
                count = cache.get(key)
                if type(count) is int and 0 <= count <= 10000:
                    data[f"cache_{key}"] = count
            data["cache_restore_seconds"] = seconds(cache.get("seconds"))
    for mem_key in ("peak_memory_mib", "rss_memory_mib"):
        mem_value = megabytes(result.get(mem_key))
        if mem_value is not None:
            data[mem_key] = mem_value
    cgroup_version = result.get("cgroup_version")
    if cgroup_version in ("v1", "v2"):
        data["cgroup_version"] = cgroup_version
    steps = result.get("steps")
    if isinstance(steps, list) and len(steps) <= 256:
        data["runner_steps"] = [
            {"name": step["name"][:120], "seconds": seconds(step.get("seconds"))}
            for step in steps
            if isinstance(step, dict) and isinstance(step.get("name"), str)
        ]
    return data


def attempt(build, lane, action, machine, region):
    elapsed = duration(build, end="finishTime")
    minutes = elapsed / 60 if elapsed is not None else None
    if not isinstance(machine, str) or not re.fullmatch(r"[a-zA-Z0-9_-]{1,64}", machine):
        machine = None
    priced_region = region in ("us-central1", "global")
    costs = {
        model: round(minutes * rate, 9) if minutes is not None and priced_region else None
        for model, rate in RATES.items()
    }
    estimated_usd = costs.get(machine)
    if estimated_usd is None and minutes is not None and priced_region and machine in DEFAULT_POOL_RATES:
        estimated_usd = round(minutes * DEFAULT_POOL_RATES[machine], 9)
    return {
        "build_id": build["id"],
        "lane": lane,
        "action": action,
        "status": build.get("status"),
        "region": region,
        "machine_type": machine,
        "queue_provision_seconds": duration(build, "createTime", "startTime"),
        "execution_seconds": elapsed,
        "vcpu_minutes": round(minutes * VCPUS[machine], 9)
        if machine in VCPUS and minutes is not None
        else None,
        "estimated_usd": estimated_usd,
        "same_duration_usd": costs,
        "cache_enabled": None,
        "cache_hits": None,
        "cache_misses": None,
        "cache_restore_seconds": None,
        "peak_memory_mib": None,
        "rss_memory_mib": None,
        "cgroup_version": None,
        "runner_steps": None,
        "build_steps": {
            step["id"]: {
                "seconds": duration(step.get("timing")),
                "pull_seconds": duration(step.get("pullTiming")),
            }
            for step in build.get("steps") or []
            if step.get("id") in ("checkout", "lane", "verdict")
        },
    }


def total(values):
    values = list(values)
    return None if None in values else round(sum(values), 9)


def report(runs, policy, machine, read_object):
    pending = []
    for run in runs:
        run_region = getattr(run, "region", "") or policy.region
        run_machine = getattr(run, "machine", None)
        targets = getattr(run, "attempt_targets", None) or ()
        for index, (action, build) in enumerate(run.attempts):
            if index < len(targets):
                attempt_region, attempt_machine = targets[index]
                attempt_region = attempt_region or run_region
            else:
                attempt_region = run_region
                attempt_machine = run_machine
            # Today's pool configuration cannot describe a previously submitted build.
            model = (
                (attempt_machine if attempt_machine is not None else machine)
                if action == "submit"
                else None
            )
            row = attempt(build, run.lane.id, action, model, attempt_region)
            pending.append((row, run.payload["sha"]))

    def enrich(pair):
        row, sha = pair
        try:
            raw = read_object(policy.logs_bucket, f"results/{row['build_id']}.json")
            row.update(worker_metrics(raw, row["lane"], sha))
        except Exception:  # Network, auth and untrusted JSON failures are advisory.
            pass
        return row

    with ThreadPoolExecutor(max_workers=4) as pool:
        rows = list(pool.map(enrich, pending))

    submitted = [row for row in rows if row["action"] == "submit"]
    keys = (
        "queue_provision_seconds",
        "execution_seconds",
        "vcpu_minutes",
        "cache_hits",
        "cache_misses",
        "estimated_usd",
    )
    peaks = [row["peak_memory_mib"] for row in submitted if row["peak_memory_mib"] is not None]
    rss_values = [row["rss_memory_mib"] for row in submitted if row["rss_memory_mib"] is not None]
    return {
        "region": policy.region,
        "worker_pool": policy.worker_pool,
        "configured_machine_at_submission": machine,
        "shard_count": len(runs),
        "submitted_build_count": len(submitted),
        "usd_per_minute_us_central1": RATES,
        "pricing_source": "https://cloud.google.com/build/pricing",
        "submitted_totals": {
            **{key: total(row[key] for row in submitted) for key in keys},
            "peak_memory_mib": max(peaks) if peaks else None,
            "rss_memory_mib": max(rss_values) if rss_values else None,
            "same_duration_usd": {
                model: total(row["same_duration_usd"][model] for row in submitted)
                for model in RATES
            },
        },
        "attempts": rows,
    }


def summary(data):
    def fmt(value, places=2):
        return "?" if value is None else f"{value:.{places}f}"

    def metrics(row):
        costs = row["same_duration_usd"]
        e2, n2d = costs["e2-standard-4"], costs["n2d-standard-8"]
        return (
            f"{fmt(row['queue_provision_seconds'])} | {fmt(row['execution_seconds'])} | "
            f"{fmt(row['vcpu_minutes'])} | {fmt(row['cache_hits'], 0)}/{fmt(row['cache_misses'], 0)} | "
            f"{fmt(row['estimated_usd'], 5)} | {fmt(e2, 5)} / {fmt(n2d, 5)} | "
            f"{fmt(row.get('peak_memory_mib'), 1)} | {fmt(row.get('rss_memory_mib'), 1)} |"
        )

    lines = [
        f"### Cloud Build resources · {data['shard_count']} shards · "
        f"{data['submitted_build_count']} submitted builds",
        "",
        "| Lane / build | Action | Machine | Queue + provision s | Execution s | vCPU-min | "
        "Cache hit/miss | Est. USD | E2-4 / N2D-8 USD | Peak MiB | RSS at end MiB |",
        "|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|",
    ]
    for row in data["attempts"]:
        lines.append(
            f"| {row['lane']} / {row['build_id'][:8]} | {row['action']} | "
            f"{row['machine_type'] or '?'} | {metrics(row)}"
        )
    lines.extend(
        [
            f"| **Submitted totals** | | | {metrics(data['submitted_totals'])}",
            "",
            "Machine reflects configuration at submission. Totals sum new attempts including retries "
            "(Peak MiB and RSS at end MiB report the max observed across submitted attempts). "
            "? means unknown or disabled. Cache counts and memory are worker-reported. "
            "Peak MiB includes file cache. RSS at end MiB is sampled after lane commands exit and is not a peak. "
            "Sibling service containers (such as command-postgres) run in separate cgroups outside these numbers "
            "(in-container TempPostgres child processes are included). "
            "Estimates use execution time only at [Iowa list prices](https://cloud.google.com/build/pricing) "
            "for e2-standard-4 and n2d-standard-8 at equal duration, excluding storage and network.",
            "",
        ]
    )
    return "\n".join(lines)
