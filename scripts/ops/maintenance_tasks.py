"""Preserve deferred Cloud Tasks and check overdue delivery without task bodies."""

from datetime import datetime, timezone
import hashlib
import time

LOCATION = "--location=us-central1"
LIMIT = 10000


def _key(task):
    return hashlib.sha256(task.rsplit("/", 1)[-1].encode()).hexdigest()


def _tasks(name):
    from production_maintenance import cloud, require

    # Cloud Tasks list defaults to BASIC. Never request FULL task payloads.
    tasks = cloud("tasks", "list", "--queue=" + name, LOCATION, f"--limit={LIMIT + 1}")
    require(len(tasks) <= LIMIT, "task inventory truncated")
    return tasks


def _logs(name, since, limit):
    from production_maintenance import cloud, require

    query = (
        f'resource.type="cloud_tasks_queue" AND resource.labels.queue_id="{name}" '
        f'AND timestamp >= "{since}" AND jsonPayload.attemptResponseLog:*'
    )
    rows = cloud("logging", "read", query, f"--limit={limit}")
    require(isinstance(rows, list), "task logs unavailable")
    return rows


def _require_logging(queue):
    from production_maintenance import require

    ratio = (queue.get("stackdriverLoggingConfig") or {}).get("samplingRatio")
    require(
        type(ratio) in (int, float) and ratio == 1,
        "complete Cloud Tasks logging required",
    )


def preflight_tasks(plan):
    from production_maintenance import cloud

    for name in plan["queues"]:
        _require_logging(cloud("tasks", "queues", "describe", name, LOCATION))
        _logs(name, datetime.now(timezone.utc).isoformat(), 1)


def _finished(task, now):
    sent = int(task.get("dispatchCount", 0))
    responses = int(task.get("responseCount", 0))
    last = task.get("lastAttempt") or {}
    if sent == responses and (not last.get("dispatchTime") or last.get("responseTime")):
        return True
    stamp = last.get("dispatchTime")
    duration = task.get("dispatchDeadline", "")
    if not stamp or not duration.endswith("s") or sent < responses:
        return False
    started = datetime.fromisoformat(stamp.replace("Z", "+00:00"))
    return 0 < float(duration[:-1]) < (now - started).total_seconds()


def paused_queue(plan, name, *, resuming=False):
    from production_maintenance import cloud, require

    tasks = _tasks(name)
    now = datetime.now(timezone.utc)
    snapshot = {}
    for task in tasks:
        require(_finished(task, now), "queue still has running attempts")
        due = datetime.fromisoformat(task["scheduleTime"].replace("Z", "+00:00"))
        require(due.tzinfo is not None, "unknown schedule timezone")
        snapshot[_key(task["name"])] = [
            due.timestamp(),
            int(task.get("dispatchCount", 0)),
        ]
    require(len(snapshot) == len(tasks), "inconsistent task listing")
    digest = hashlib.sha256(repr(sorted(snapshot.items())).encode()).hexdigest()
    baseline = plan.setdefault("queue_counts", {}).setdefault(
        name,
        {
            "queued": len(tasks),
            "running": 0,
            "fingerprint": digest,
            "since": now.isoformat(),
            "schedules": {key: row[0] for key, row in snapshot.items()},
        },
    )
    if not resuming:
        require(baseline["fingerprint"] == digest, "paused task inventory changed")
        return
    require(plan["prior"]["queues/" + name] == "RUNNING", "queue was already paused")
    queue = cloud("tasks", "queues", "describe", name, LOCATION)
    require(queue["state"] == "PAUSED", "queue already resumed")
    # Recheck successes since the closed snapshot even on partial resume.
    pending = plan.setdefault("_pending_delivery", {})
    due = set(pending.get(name, (None, []))[1])
    for key, stamp in baseline["schedules"].items():
        if stamp > now.timestamp():
            require(key in snapshot, "future task disappeared")
        else:
            due.add(key)
    due.update(key for key, (stamp, _) in snapshot.items() if stamp <= now.timestamp())
    if due:
        _require_logging(queue)
        pending[name] = (baseline["since"], sorted(due))


def _delivered(name, since, due):
    from production_maintenance import require

    rows = _logs(name, since, LIMIT + 1)
    require(len(rows) <= LIMIT, "task delivery evidence truncated")
    due = set(due)
    seen = set()
    for row in rows:
        payload = row["jsonPayload"]
        key = _key(payload["task"])
        response = payload["attemptResponseLog"]
        if key not in due or response["status"] != "OK":
            continue
        require(key not in seen, "repeated successful overdue task delivery")
        seen.add(key)
    return seen == due and all(_key(task["name"]) not in due for task in _tasks(name))


def verify_overdue(plan):
    from production_maintenance import cloud

    pending = plan.get("_pending_delivery", {})
    for name, (since, due) in pending.items():
        deadline = time.monotonic() + 600
        try:
            while not _delivered(name, since, due):
                if time.monotonic() >= deadline:
                    raise SystemExit("Overdue task delivery not proven")
                time.sleep(10)
        except (Exception, SystemExit):
            cloud("tasks", "queues", "pause", name, LOCATION)
            raise
        plan.setdefault("overdue_delivered", {})[name] = len(due)
    plan.pop("_pending_delivery", None)
