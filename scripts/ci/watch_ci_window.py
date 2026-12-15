#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Local rolling day of GitHub Actions metadata. No logs or remote writes.

Run with --repo owner/name --state /path/to/state.json. Keep a single writer
per checkpoint. A run belongs to the window by original creation time. Active
attempts remain tracked beyond that window until settled. Workflow wait is creation to workflow start.
Job wait is sampled job creation to runner start, including any other gating.
Unallocated queue ages are separate. These are not billed minutes.
"""
from __future__ import annotations

import argparse
import json
import logging
import os
import re
import time
from collections import Counter
from datetime import datetime, timezone
from logging.handlers import RotatingFileHandler
from pathlib import Path
from statistics import median
from subprocess import TimeoutExpired
from tempfile import NamedTemporaryFile
from urllib.parse import urlencode

from release_cadence_github import api

POLL, SUMMARY, DAY = 40, 900, 86400
MAX_ATTEMPTS = 30000
JOB_REFRESH = 3 * POLL
TERMINAL_PER_LANE = 12
LANES = ("pr", "queue", "uat", "release", "other")
FAILURES = {"failure", "timed_out", "startup_failure", "action_required", "stale"}


def utc(seconds):
    return datetime.fromtimestamp(seconds, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def epoch(value):
    return int(datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp())


def inventory(get, start, end):
    """Bisect inclusive UTC seconds, then check page coverage before advancing."""
    seen = set()
    for page in range(1, 11):
        query = urlencode(dict(created=f"{utc(start)}..{utc(end)}", per_page=100, page=page))
        data = get("?" + query)
        total = data["total_count"]
        if total >= 1000:
            if start == end:
                raise ValueError("saturated second")
            mid = (start + end) // 2
            yield from inventory(get, start, mid)
            yield from inventory(get, mid + 1, end)
            return
        for run in data["workflow_runs"]:
            seen.add(run["id"])
            yield run
        if len(seen) == total:
            return
        if len(data["workflow_runs"]) < 100:
            break
    raise ValueError("incomplete pagination")


def compact(run):
    event = run["event"]
    if event == "merge_group":
        lane = "queue"
    elif event == "pull_request" and run["path"].split("@")[0].endswith("/ci.yml"):
        lane = "pr"
    elif run["path"].split("@")[0].endswith(("/deploy-uat.yml", "/deploy-uat-implementation.yml")) or (
        event == "workflow_dispatch" and run.get("head_branch") == "uat"
        and run["path"].split("@")[0].endswith("/ci.yml")
    ):
        lane = "uat"
    elif run["path"].split("@")[0].endswith((
        "/release-ios-appstore.yml", "/ship-ios-testflight.yml", "/ship-android-playstore-v1.yml",
        "/deploy-production.yml", "/deploy-dev.yml", "/deploy-dev-implementation.yml",
        "/release-cadence.yml", "/ci.yml",
    )):
        lane = "release"
    else:
        lane = "other"
    return dict(id=int(run["id"]), attempt=int(run["run_attempt"]), lane=lane,
                sha=run["head_sha"], status=run["status"], conclusion=run.get("conclusion"),
                created=epoch(run["created_at"]), updated=epoch(run["updated_at"]),
                started=epoch(run["run_started_at"]) if run.get("run_started_at") else None)


def metrics(rows, now):
    result = {}
    for lane in LANES:
        group = [r for r in rows if r["lane"] == lane and r["created"] >= now - DAY]
        done = [r for r in group if r["status"] == "completed"]
        # Reruns inherit the original creation timestamp. Their wait is unknown.
        waits = [r["started"] - r["created"] for r in done if r["attempt"] == 1
                 and r["started"] and r["started"] >= r["created"]]
        elapsed = [r["updated"] - r["started"] for r in done if r["started"] and r["updated"] >= r["started"]]
        result[lane] = dict(attempts=len(group), active=len(group)-len(done),
                            outcomes=dict(Counter(r["conclusion"] for r in done)),
                            workflow_wait_n=len(waits), median_workflow_wait_s=median(waits) if waits else None,
                            elapsed_n=len(elapsed), median_elapsed_s=median(elapsed) if elapsed else None)
    return result


def job_snapshot(get, row, now):
    # One page per attempt. Expose the omitted tail rather than scanning every job.
    data = get(f"/{row['id']}/attempts/{row['attempt']}/jobs?per_page=100")
    jobs = data["jobs"]
    if not isinstance(data["total_count"], int) or len(jobs) > data["total_count"] or len(jobs) > 100:
        raise ValueError("invalid job coverage")
    waits, queued, running = [], [], []
    failed = {}
    for job in jobs:
        created = epoch(job["created_at"]) if job.get("created_at") else None
        if job.get("runner_id") and job.get("started_at"):
            started = epoch(job["started_at"])
            if created is not None and started >= created:
                waits.append(started - created)
        elif job["status"] == "queued" and created is not None and created <= now:
            queued.append(now - created)
        if job["status"] == "completed" and job.get("conclusion") in FAILURES:
            failed[str(int(job["id"]))] = job["conclusion"]
        if job["status"] == "in_progress":
            completed = sum(step["status"] == "completed" for step in job.get("steps", []))
            running.append((job["id"], completed))
    return dict(as_of=now, total=data["total_count"], seen=len(jobs), waits=waits,
                queued=queued, running=[list(pair) for pair in sorted(running)]), failed


def job_groups(rows, now):
    groups = {lane: {"active": [], "delayed_terminal": []} for lane in LANES if lane != "other"}
    for key, row in rows.items():
        if row["lane"] == "other":
            continue
        lane = groups[row["lane"]]
        if row["status"] != "completed":
            lane["active"].append(key)
        else:
            start = row["created"] if row["attempt"] == 1 else row["started"]
            if start and row["created"] >= now - DAY and row["updated"] - start >= SUMMARY:
                lane["delayed_terminal"].append(key)
    return groups


def job_samples(get, rows, groups, previous, now, alerts):
    """Cache by run and attempt. Never reuse a live sample as terminal evidence."""
    active = [k for group in groups.values() for k in group["active"]]
    selected = []
    for group in groups.values():
        candidates = sorted(group["delayed_terminal"], key=lambda k: rows[k]["updated"], reverse=True)
        selected.extend(candidates[:TERMINAL_PER_LANE])
    samples = {k: previous[k] for k in active + selected if k in previous
               and previous[k]["terminal"] == (rows[k]["status"] == "completed")}

    def refresh(key):
        row = rows[key]
        prior = samples.get(key, {})
        terminal = row["status"] == "completed"
        try:
            sample, failed = job_snapshot(get, row, now)
        except (OSError, TimeoutExpired, ValueError, KeyError, TypeError):
            # Optional telemetry must not prevent a workflow checkpoint.
            samples[key] = dict(as_of=now, terminal=terminal, unavailable=True)
            return
        # Keep failures on the attempt. A missing page or expired sample must
        # not cause a second alert. Terminal runs already have outcome alerts.
        if failed:
            seen = row.get("failed_jobs", {})
            if not terminal:
                for job_id, conclusion in failed.items():
                    if job_id not in seen:
                        alerts.append(f"job {conclusion} {row['lane']} {key} job={job_id}")
            rows[key] = dict(row, failed_jobs={**seen, **failed})
        sample["terminal"] = terminal
        samples[key] = sample
        if terminal:
            return
        if sample["running"] and sample["running"] != prior.get("running"):
            sample["last_change"] = now
        else:
            sample["last_change"] = prior.get("last_change")
        if max(sample["queued"], default=0) >= SUMMARY and max(prior.get("queued", []), default=0) < SUMMARY:
            alerts.append(f"job queued at least 15m {row['lane']} {key}")

    def due(key):
        return samples.get(key, {}).get("as_of", 0)

    for key in sorted(active, key=due)[:2]:
        if key not in samples or now - due(key) >= JOB_REFRESH:
            refresh(key)
    pending = [k for k in selected if k not in samples or
               (samples[k].get("unavailable") and now - due(k) >= SUMMARY)]
    if pending:
        refresh(max(pending, key=lambda k: rows[k]["updated"]))
    return samples


def job_metrics(groups, samples, now):
    result = {}
    for lane, group in groups.items():
        result[lane] = {}
        for label, eligible in group.items():
            terminal = label == "delayed_terminal"
            observed = [samples[k] for k in eligible if k in samples and not samples[k].get("unavailable")
                        and (terminal or now - samples[k]["as_of"] <= JOB_REFRESH)]
            waits = [w for sample in observed for w in sample["waits"]]
            queue = [q for sample in observed for q in sample["queued"]]
            result[lane][label] = dict(
                eligible_attempts=len(eligible), sampled_attempts=len(observed),
                jobs_seen=sum(s["seen"] for s in observed), jobs_reported=sum(s["total"] for s in observed),
                wait_n=len(waits), median_wait_s=median(waits) if waits else None,
                max_wait_s=max(waits, default=None), queued_n=len(queue), max_queue_age_s=max(queue, default=None),
                running_n=sum(len(s["running"]) for s in observed),
                partial=len(observed) < len(eligible) or any(s["seen"] < s["total"] for s in observed),
            )
    return result


def observe(get, old, now):
    previous = old.get("runs", {})
    full = "jobs" not in old or now - old["summary_at"] >= SUMMARY or now - old["as_of"] > 2 * POLL
    start = now - DAY if full else old["as_of"] - 2 * POLL
    # One range query covers recently opened runs. Look up older active IDs
    # separately instead of recrawling the entire day on each short poll.
    active = {r["id"] for r in previous.values() if r["status"] != "completed"}
    if not full and active:
        earliest = min(r["created"] for r in previous.values() if r["id"] in active)
        start = min(start, max(earliest, now - SUMMARY))
    rows = {k: r for k, r in previous.items() if r["created"] >= now - DAY or r["id"] in active}
    alerts = []

    def record(row):
        key = f"{row['id']}:{row['attempt']}"
        if len(rows) >= MAX_ATTEMPTS and key not in rows:
            raise ValueError("checkpoint capacity")
        prior = previous.get(key, {})
        if "failed_jobs" in prior:
            row["failed_jobs"] = prior["failed_jobs"]
        if row["conclusion"] in FAILURES and row["conclusion"] != prior.get("conclusion"):
            alerts.append(f"{row['conclusion']} {row['lane']} {key}")
        rows[key] = row

    def reconcile(run):
        row = compact(run)
        identity = row["id"]
        active.discard(identity)
        record(row)
        # GitHub lists only the latest attempt. Recover intervening attempts,
        # including a prior active one superseded between observations.
        for attempt in range(row["attempt"] - 1, 0, -1):
            key = f"{identity}:{attempt}"
            if rows.get(key, {}).get("status") == "completed":
                break
            earlier = compact(get(f"/{identity}/attempts/{attempt}"))
            if (earlier["id"], earlier["attempt"], earlier["status"]) != (identity, attempt, "completed"):
                raise ValueError("unsettled prior attempt")
            record(earlier)

    for run in inventory(get, start, now):
        reconcile(run)
    for identity in sorted(active):
        detail = get(f"/{identity}")
        if detail is None or detail["id"] != identity:
            raise ValueError("active run unavailable")
        reconcile(detail)
    groups = job_groups(rows, now)
    samples = job_samples(get, rows, groups, old.get("jobs", {}), now, alerts)
    for key, row in rows.items():
        if row["status"] == "completed" or now - row["updated"] < SUMMARY:
            continue
        sample = samples.get(key, {})
        row["workflow_quiet"] = True
        if not previous.get(key, {}).get("workflow_quiet") and not (sample.get("running") or sample.get("queued")):
            alerts.append(f"no workflow update in 15m {row['lane']} {key}")
    result = dict(as_of=now, summary_at=now if full else old["summary_at"], runs=rows, jobs=samples)
    if full:
        result["summary"] = metrics(rows.values(), now)
        result["summary"]["jobs"] = job_metrics(groups, samples, now)
    else:
        result["summary"] = old["summary"]
    return result, alerts


def checkpoint(path, state):
    with NamedTemporaryFile("w", dir=path.parent, delete=False) as tmp:
        try:
            json.dump(state, tmp, separators=(",", ":"))
            tmp.flush()
            os.fsync(tmp.fileno())
            os.replace(tmp.name, path)
        finally:
            Path(tmp.name).unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", required=True)
    parser.add_argument("--state", required=True, type=Path)
    parser.add_argument("--once", action="store_true")
    args = parser.parse_args()
    if not re.fullmatch(r"[\w.-]+/[\w.-]+", args.repo):
        parser.error("expected owner/repository")
    path = args.state
    path.parent.mkdir(parents=True, exist_ok=True)
    old = json.loads(path.read_text()) if path.exists() else {}
    if old and old.get("repo") != args.repo:
        parser.error("checkpoint repository mismatch")
    logging.basicConfig(level=logging.INFO, format="%(message)s", handlers=[
        logging.StreamHandler(), RotatingFileHandler(str(path) + ".log", maxBytes=1024 * 1024, backupCount=2)])
    while True:
        tick = time.monotonic()
        now = int(time.time())
        try:
            state, alerts = observe(lambda suffix: api(f"repos/{args.repo}/actions/runs{suffix}"), old, now)
            state["repo"] = args.repo
            checkpoint(path, state)
            old = state
            if alerts:
                logging.warning("%s alerts=%d %s (all attempts in checkpoint)", utc(now), len(alerts), alerts[:12])
            if state["summary_at"] == now or args.once:
                logging.info("%s summary_at=%s %s", utc(now), utc(state["summary_at"]), json.dumps(state["summary"]))
        except (OSError, TimeoutExpired, ValueError, TypeError, KeyError) as error:
            logging.error("%s observation incomplete (%s), retaining checkpoint", utc(now), type(error).__name__)
            if args.once:
                return 1
        if args.once:
            return 0
        time.sleep(max(1, POLL - (time.monotonic() - tick)))


if __name__ == "__main__":
    raise SystemExit(main())
