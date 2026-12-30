# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""One disposable Cloud Run Job execution, --tasks=10 --parallelism=10 --max-retries=0.

Use Dockerfile.loader from the repository root, mount hussh-stress-pg via Cloud SQL,
and provision an empty stress_loader database owned by stress_loader. Inject PGPASSWORD
at runtime. The job identity needs SQL client/viewer, Run viewer and stub invoker,
plus bucket metadata and object create/read on gs://PROJECT-scores. Start only after
the project budget cutoff and expiry are armed. Task zero writes EXECUTION/scorecard.*
before project teardown. A restart observation needs a separate operator failover.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import math
import os
import re
import time
from dataclasses import asdict
from pathlib import Path

import aiohttp
import asyncpg
import google.auth
import requests
from google.auth.transport.requests import AuthorizedSession, Request
from google.cloud import storage
from google.oauth2 import id_token

from scripts.stress.run_stress_suite import (
    ESTIMATED_REMOTE_STUB_TURN_COST_USD,
    StressSuiteRunner,
    SuiteConfig,
)
from scripts.stress.safety_fence import (
    DEFAULT_MAX_DURATION_SECONDS,
    HARD_BUDGET_CAP_USD,
    SafetyFenceViolation,
    validate_project_id,
    validate_safety_fence,
)
from scripts.stress.scorecard import evaluate_ramp_step
from scripts.stress.synthetic_users import generate_synthetic_owners

TASKS, OWNERS, BURST = 10, 1000, 300
SCHEMA = (
    Path(__file__).resolve().parents[2]
    / "consent-protocol/db/foundations/sandbox_owner_leases.sql"
)
ACTIVE = """
SELECT count(*) AS leases, count(*) - count(DISTINCT lease_id) AS duplicates,
       max(claimed_at) + interval '5 seconds' - clock_timestamp() AS wait,
       pg_postmaster_start_time() AS started
FROM public.sandbox_owner_leases
WHERE gateway_instance_id=$1 AND state='active' AND expires_at>clock_timestamp()
"""


def verify_resources(project, region):
    """Resolve the private stub from the fenced project, never from a caller URL."""

    def metadata(key):
        r = requests.get(
            f"http://metadata.google.internal/computeMetadata/v1/project/{key}",
            headers={"Metadata-Flavor": "Google"},
            timeout=5,
            allow_redirects=False,
        )
        r.raise_for_status()
        return r.text.strip()

    if metadata("project-id") != project:
        raise SafetyFenceViolation("Wrong job project")
    credentials, _ = google.auth.default(
        scopes=["https://www.googleapis.com/auth/cloud-platform"]
    )
    with AuthorizedSession(credentials) as client:

        def describe(url):
            response = client.get(url, timeout=15, allow_redirects=False)
            response.raise_for_status()
            return response.json()

        sql = describe(
            f"https://sqladmin.googleapis.com/sql/v1beta4/projects/{project}/instances/hussh-stress-pg"
        )
        service = describe(
            f"https://run.googleapis.com/v2/projects/{project}/locations/{region}/services/hussh-stress-stub"
        )
    labels = {"env": "stress", "disposable": "true", "auto-teardown": "true"}
    config = {
        e["name"]: e.get("value") for e in service["template"]["containers"][0]["env"]
    }
    if (
        config.get("STRESS_EXTERNAL_SIDE_EFFECTS") != "disabled"
        or config.get("STRESS_REAL_CANARY_RATIO") != "0.0"
        or sql["region"] != region
        or not sql["databaseVersion"].startswith("POSTGRES_")
        or sql["settings"]["availabilityType"] != "REGIONAL"
        or not labels.items() <= sql["settings"]["userLabels"].items()
        or not labels.items() <= service["labels"].items()
    ):
        raise SafetyFenceViolation(
            "Expected disposable Regional HA PostgreSQL and labeled stub"
        )
    bucket = storage.Client(project=project, credentials=credentials).get_bucket(
        f"{project}-scores", timeout=15
    )
    if str(bucket.project_number) != metadata("numeric-project-id"):
        raise SafetyFenceViolation("Wrong scorecard bucket project")
    return service["uri"], bucket


async def register(db, execution, owners, duration):
    async with db.transaction():
        await db.execute("SELECT pg_advisory_xact_lock(4610000)")
        if not await db.fetchval(
            "SELECT to_regclass('public.sandbox_owner_leases') IS NOT NULL"
        ):
            await db.execute(SCHEMA.read_text())
        await db.execute(
            "DELETE FROM public.sandbox_owner_leases "
            "WHERE hushh_id LIKE 'stress-owner-%' AND expires_at <= clock_timestamp()"
        )
        await db.execute(
            """
            INSERT INTO public.sandbox_owner_leases
                (hushh_id, lease_id, claim_name, sandbox_name, pod_ip, state, gateway_instance_id, expires_at)
            SELECT id, $1 || '-' || id, id, id, '192.0.2.1', 'active', $1,
                   clock_timestamp() + $3 * interval '1 second'
            FROM unnest($2::text[]) AS id
            """,
            execution,
            [o.owner_id for o in owners],
            duration,
        )


async def burst(runner, owners, token):
    opened = {}
    trace = aiohttp.TraceConfig()

    async def accepted(session, ctx, params):
        if params.response.status == 200:
            owner_id = params.headers["X-Stress-Owner-Id"]
            if (
                params.response.headers.get("X-Stress-Owner-Id") != owner_id
                or params.response.headers.get("X-Stress-External-Side-Effects")
                != "disabled"
            ):
                raise SafetyFenceViolation(
                    "Stub returned unexpected owner or side-effect policy"
                )
            opened[owner_id] = time.time_ns()

    trace.on_request_end.append(accepted)
    async with aiohttp.ClientSession(
        connector=aiohttp.TCPConnector(limit=BURST),
        trace_configs=[trace],
        headers={"X-Serverless-Authorization": f"Bearer {token}"},
    ) as session:

        async def turn(owner):
            result = await runner._execute_chat_turn(
                session, owner, owner.shard_index, stress_profile={"holdSeconds": 10}
            )
            return dict(
                start=opened.get(owner.owner_id),
                end=time.time_ns(),
                completed=result.completed,
                throttled=result.rate_limited_429,
                cache_hit=result.cache_hit,
                wake=result.wake_ms,
                token=result.first_token_ms,
                total=result.total_ms,
                cost=result.estimated_cost_usd,
            )

        return await asyncio.gather(*(turn(o) for o in owners[:BURST]))


def combine(execution, cards):
    if len(cards) != TASKS or {c["task"] for c in cards} != set(range(TASKS)):
        raise ValueError("Missing or repeated load task")
    if any(c["execution"] != execution or len(c["samples"]) != BURST for c in cards):
        raise ValueError("Mixed executions, incomplete burst")
    return summarize(cards)


def summarize(cards):
    """Pool raw latency samples and sweep client-observed open SSE intervals."""
    samples = [s for c in cards for s in c["samples"]]
    events = []
    for s in samples:
        if s["start"] is not None:
            if s["start"] >= s["end"]:
                raise ValueError("Invalid stream interval")
            events.extend([(s["start"], 1), (s["end"], -1)])
    peak = active = 0
    for _, change in sorted(events):
        active += change
        peak = max(active, peak)
    completed = [s for s in samples if s["completed"]]

    def values(key):
        return [s[key] for s in completed if s[key] is not None]

    seconds = (max(events)[0] - min(events)[0]) / 1e9 if events else 0
    result = asdict(
        evaluate_ramp_step(
            concurrency=peak,
            attempts=len(samples),
            completed=len(completed),
            errors=len(samples) - len(completed),
            rate_limited_429=sum(s["throttled"] for s in samples),
            duplicate_leases=max(c["duplicates"] for c in cards),
            wake_samples_ms=values("wake"),
            first_token_samples_ms=values("token"),
            total_samples_ms=values("total"),
            cache_hits=sum(values("cache_hit")),
            estimated_cost_usd=sum(s["cost"] for s in samples),
            duration_seconds=seconds,
        )
    )
    if any(c["leases"] != TASKS * OWNERS for c in cards):
        result["gate_failures"].append("PostgreSQL lease count changed after the burst")
        result["passed"] = False
    if peak < len(cards) * BURST:
        result["gate_failures"].append(
            "Observed open streams below requested concurrency"
        )
        result["passed"] = False
    result.update(
        execution=cards[0]["execution"],
        tasks=len(cards),
        active_postgres_leases=min(c["leases"] for c in cards),
        target_concurrency=len(cards) * BURST,
        stream_hold_seconds=10,
        postmaster_changed=any(c["restart"] for c in cards),
        db_reconnects=sum(c["reconnects"] for c in cards),
    )
    return result


def markdown(report):
    rows = [
        "# Distributed stress",
        "",
        f"Passed: {report['passed']}",
        f"Open streams (10s hold): {report['concurrency']} / {report['target_concurrency']}",
        f"Active PostgreSQL leases: {report['active_postgres_leases']}",
        f"Duplicate PostgreSQL lease IDs: {report['duplicate_leases']}",
        f"Completed: {report['completed']} / {report['attempts']}",
        f"PostgreSQL start time changed: {report['postmaster_changed']}",
        "",
        "| Latency (ms) | p50 | p95 | p99 |",
        "|---|---:|---:|---:|",
    ]
    for key in ("wake_ms", "first_token_ms", "total_ms"):
        q = report[key]
        rows.append(f"| {key} | {q['p50_ms']} | {q['p95_ms']} | {q['p99_ms']} |")
    return "\n".join(rows + ["", *report["gate_failures"], ""])


async def publish(bucket, card):
    execution = card["execution"]

    def write(name, data, content_type="application/json"):
        bucket.blob(f"{execution}/{name}").upload_from_string(
            data,
            content_type=content_type,
            if_generation_match=0,
            timeout=15,
            retry=None,
        )

    card["summary"] = summarize([card])
    write(f"task-{card['task']}.json", json.dumps(card, allow_nan=False))
    if card["task"] != 0:
        return
    cards = [card]
    for i in range(1, TASKS):
        blob = bucket.blob(f"{execution}/task-{i}.json")
        while not blob.exists(timeout=10, retry=None):
            await asyncio.sleep(1)
        cards.append(json.loads(blob.download_as_bytes(timeout=15, retry=None)))
    report = combine(execution, cards)
    write("scorecard.json", json.dumps(report, indent=2, allow_nan=False))
    write("scorecard.md", markdown(report), "text/markdown")
    if not report["passed"]:
        raise RuntimeError("Distributed qualification failed, see scorecard.json")


async def run(args):
    execution = os.environ["CLOUD_RUN_EXECUTION"]
    task = int(os.environ["CLOUD_RUN_TASK_INDEX"])
    if (
        int(os.environ["CLOUD_RUN_TASK_COUNT"]) != TASKS
        or not 0 <= task < TASKS
        or int(os.environ["CLOUD_RUN_TASK_ATTEMPT"]) != 0
        or not re.fullmatch(r"[a-z0-9-]{1,63}", execution)
        or not re.fullmatch(r"[a-z]+-[a-z]+[0-9]+", args.region)
        or not math.isfinite(args.budget_cap_usd)
        or args.budget_cap_usd > HARD_BUDGET_CAP_USD
        or not 0 < args.duration <= DEFAULT_MAX_DURATION_SECONDS
        or args.budget_cap_usd < TASKS * BURST * ESTIMATED_REMOTE_STUB_TURN_COST_USD
    ):
        raise SafetyFenceViolation("Invalid job, region or budget")
    validate_project_id(args.project)
    uri, bucket = verify_resources(args.project, args.region)
    policy = validate_safety_fence(
        project=args.project,
        target_url=uri,
        max_duration_seconds=args.duration,
        budget_cap_usd=args.budget_cap_usd,
    )
    if not re.fullmatch(r"https://hussh-stress-stub-[a-z0-9.-]+\.run\.app", uri):
        raise SafetyFenceViolation("Invalid stub origin")
    token = id_token.fetch_id_token(Request(), uri)
    owners = generate_synthetic_owners(OWNERS, run_id=execution, offset=task * OWNERS)
    runner = StressSuiteRunner(SuiteConfig(policy, execution, route_style="direct"))
    socket = f"/cloudsql/{args.project}:{args.region}:hussh-stress-pg"
    async with asyncpg.create_pool(
        host=socket,
        user="stress_loader",
        database="stress_loader",
        password=os.environ["PGPASSWORD"],
        ssl=False,
        min_size=1,
        max_size=1,
        timeout=10,
        command_timeout=20,
    ) as db:
        async with db.acquire() as connection:
            await register(connection, execution, owners, args.duration)
        while True:
            row = await db.fetchrow(ACTIVE, execution)
            if row["leases"] == TASKS * OWNERS:
                break
            await asyncio.sleep(0.5)
        await asyncio.sleep(max(0, row["wait"].total_seconds()))
        samples = await burst(runner, owners, token)
        reconnects = 0
        until = time.monotonic() + args.observe_seconds
        while True:
            try:
                after = await db.fetchrow(ACTIVE, execution)
            except (
                asyncpg.PostgresConnectionError,
                asyncpg.CannotConnectNowError,
                asyncpg.AdminShutdownError,
                asyncpg.CrashShutdownError,
                OSError,
            ):
                reconnects += 1
                await asyncio.sleep(1)
                continue
            if (
                after["leases"] != TASKS * OWNERS
                or after["duplicates"]
                or time.monotonic() >= until
            ):
                break
            await asyncio.sleep(1)
        try:
            await publish(
                bucket,
                dict(
                    execution=execution,
                    task=task,
                    leases=after["leases"],
                    duplicates=max(row["duplicates"], after["duplicates"]),
                    reconnects=reconnects,
                    restart=after["started"] != row["started"],
                    samples=samples,
                ),
            )
        finally:
            if task == 0:
                await db.execute(
                    "DELETE FROM public.sandbox_owner_leases WHERE gateway_instance_id=$1",
                    execution,
                )


async def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--project", required=True)
    parser.add_argument("--region", default="us-central1")
    parser.add_argument("--duration", type=int, default=600)
    parser.add_argument("--observe-seconds", type=int, default=30)
    parser.add_argument("--budget-cap-usd", type=float, default=500)
    args = parser.parse_args()
    if not 0 <= args.observe_seconds < args.duration:
        parser.error("Invalid observation window")
    async with asyncio.timeout(args.duration):
        await run(args)


if __name__ == "__main__":
    asyncio.run(main())
