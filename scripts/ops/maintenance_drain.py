"""Require sustained evidence that the previous application has stopped."""

import http.client
import json
import re
import subprocess
import time
from datetime import datetime, timezone
from urllib.parse import urlencode

if __package__:
    from . import maintenance_target as cfg
else:
    import maintenance_target as cfg

_CLIENT_ROWS = """
FROM pg_stat_activity
WHERE datname = current_database()
  AND pid <> pg_backend_pid()
  AND (backend_type = 'client backend' OR backend_type IS NULL)
  AND (usename IS NULL OR usename NOT IN ('cloudsqladmin', 'cloudsqlsuperuser'));
"""

CLIENTS = "SELECT count(*)" + _CLIENT_ROWS
CLIENT_STATES = """SELECT count(*),
       count(*) FILTER (WHERE state = 'idle'),
       count(*) FILTER (WHERE state IN ('idle in transaction', 'idle in transaction (aborted)'))
""" + _CLIENT_ROWS

TABLE_COUNTS = r"""
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL search_path = pg_catalog;
SET LOCAL row_security = off;
SELECT format('SELECT json_build_array(%L, count(*)) FROM %I.%I',
              format('%I.%I', n.nspname, c.relname), n.nspname, c.relname)
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind IN ('r', 'p') AND c.relpersistence <> 't'
  AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
ORDER BY n.nspname, c.relname
\gexec
COMMIT;
"""


def _psql(query, timeout, env=None):
    return subprocess.check_output(
        ["psql", "-XqAt", "-v", "ON_ERROR_STOP=1"],
        input=query,
        env=env,
        stderr=subprocess.DEVNULL,
        text=True,
        timeout=timeout,
    )


def count_tables(env=None):
    counts = dict(
        json.loads(line) for line in _psql(TABLE_COUNTS, 600, env).splitlines()
    )
    if not counts or any(
        type(value) is not int or value < 0 for value in counts.values()
    ):
        raise SystemExit("Missing or invalid table evidence")
    return counts


def preflight_database(env, revision):
    annotations = revision["metadata"]["annotations"]
    if annotations.get("run.googleapis.com/cloudsql-instances") != cfg.current.connection:
        raise SystemExit("Live API Cloud SQL binding mismatch")
    names = _psql("SELECT current_database()", 10, env).strip()
    if names != cfg.current.database or "public.account_deletion_tombstones" not in count_tables(env):
        raise SystemExit("Wrong application database or missing deletion table")
    if int(_psql(CLIENTS, 10, env).strip()) < 1:
        raise SystemExit("No application clients visible before closure")


def _remaining(deadline):
    seconds = deadline - time.monotonic()
    if seconds <= 0:
        raise SystemExit("Maintenance drain deadline exceeded")
    return min(seconds, 10)


def _copies(plan):
    old = {plan["api"], plan["web"]}
    for tags in plan["tags"].values():
        old.update(tags.values())
    old.update(f"{name}-baseline-{plan['run']}" for name in plan["notices"])
    old.update(plan[k] for k in ("candidate_api", "candidate_web") if plan.get(k))
    return old


def _samples(old, start, deadline):
    now = time.time()
    params = {
        "filter": (
            'metric.type="run.googleapis.com/container/instance_count" '
            'AND resource.type="cloud_run_revision" '
            f'AND resource.labels.project_id="{cfg.current.project}" '
            'AND resource.labels.location="us-central1" '
            'AND resource.labels.service_name=one_of("consent-protocol","hushh-webapp")'
        ),
        "interval.startTime": datetime.fromtimestamp(start, timezone.utc).isoformat(),
        "interval.endTime": datetime.fromtimestamp(now, timezone.utc).isoformat(),
        "view": "FULL",
    }
    token = subprocess.check_output(
        ["gcloud", "auth", "print-access-token"],
        text=True,
        stderr=subprocess.DEVNULL,
        timeout=_remaining(deadline),
    ).strip()
    connection = http.client.HTTPSConnection(
        "monitoring.googleapis.com", timeout=_remaining(deadline)
    )
    try:
        connection.request(
            "GET",
            f"/v3/projects/{cfg.current.project}/timeSeries?" + urlencode(params),
            headers={"Authorization": "Bearer " + token},
        )
        response = connection.getresponse()
        if response.status != 200:
            body = response.read(300).decode("ascii", errors="replace")
            if token:
                body = body.partition(token[:8])[0]
            snippet = re.split(
                r"authorization|bearer|token|credential|password|secret|api[-_ ]?key|cookie|[\w.+/=-]{32,}",
                body,
                maxsplit=1,
                flags=re.IGNORECASE,
            )[0]
            snippet = re.sub(r"[^ -~]+", " ", snippet).strip()
            raise ValueError(f"Instance metrics HTTP {response.status}: {snippet}")
        result = json.loads(response.read())
    finally:
        connection.close()

    if (
        result.get("nextPageToken")
        or result.get("executionErrors")
        or result.get("unreachable")
    ):
        raise ValueError("Incomplete instance metrics")
    samples = {}
    for series in result.get("timeSeries", []):
        name = series["resource"]["labels"]["revision_name"]
        if name not in old:
            continue
        state = series["metric"]["labels"]["state"]
        if state not in ("active", "idle") or not series["points"]:
            raise ValueError("Unexpected instance series")
        counts = samples.setdefault(name, {})
        for point in series["points"]:
            stamp = point["interval"]["endTime"].replace("Z", "+00:00")
            when = datetime.fromisoformat(stamp).timestamp()
            if not start <= when <= now:
                raise ValueError("Instance timestamp outside requested interval")
            if int(point["value"]["int64Value"]) == 0:
                counts.setdefault(state, []).append(when)
            else:
                counts["running"] = max(counts.get("running", 0), when)
    return samples


def preflight_monitoring():
    _samples(set(), time.time() - 600, time.monotonic() + 30)


def snapshot_instances(plan):
    # Keep the same lower bound through replay so late points and final zeros survive.
    plan["monitor_start"] = time.time() - 600
    plan["reporting"] = sorted(
        _samples(_copies(plan), plan["monitor_start"], time.monotonic() + 30)
    )
    if not {plan["api"], plan["web"]}.issubset(plan["reporting"]):
        raise SystemExit("Missing baseline API or web instance metrics")


def _instances(plan, deadline, since):
    now = time.time()
    if (
        time.monotonic() - since < 60
        or now - plan["monitor_start"] < 660
        or now - plan["closed_at"] < 240
    ):
        return False
    samples = _samples(_copies(plan), plan["monitor_start"], deadline)
    if not set(plan["reporting"]).issubset(samples):
        return False
    for counts in samples.values():
        last_running = counts.get("running", 0)
        for state in ("active", "idle"):
            if not any(
                last_running < zero <= now - 60 for zero in counts.get(state, ())
            ):
                return False
    return True


# The Drive worker keeps one idle connection for about 15 minutes after its last job.
CLIENT_GRACE = 1200


def _wait(seconds, plan=None):
    if type(seconds) is not int or not 60 < seconds <= 7200:
        raise SystemExit("Invalid reviewed drain deadline")
    started = time.monotonic()
    deadline = started + seconds
    idle_since = zero_since = None
    while time.monotonic() < deadline:
        try:
            clients = _psql(CLIENTS, _remaining(deadline)).strip()
            if clients == "0":
                zero_since = None
                if idle_since is None:
                    idle_since = time.monotonic()
                elif time.monotonic() - idle_since >= 60 and (
                    plan is None or _instances(plan, deadline, idle_since)
                ):
                    _remaining(deadline)
                    return
            else:
                idle_since = None
                if not re.fullmatch(r"[1-9][0-9]*", clients) or (
                    plan is not None and not _instances(plan, deadline, started)
                ):
                    zero_since = None
                elif zero_since is None:
                    zero_since = time.monotonic()
                elif time.monotonic() - zero_since >= CLIENT_GRACE:
                    counts = _psql(CLIENT_STATES, _remaining(deadline))
                    total, idle, in_tx = map(int, counts.strip().split("|"))
                    if total:
                        other = total - idle - in_tx
                        raise SystemExit(
                            "database clients remain after the application stopped: "
                            f"{idle} idle, {in_tx} in transaction"
                            + (f", {other} active/other" if other else "")
                        )
                    zero_since = None
        except (
            OSError,
            subprocess.SubprocessError,
            http.client.HTTPException,
            ValueError,
        ):
            idle_since = zero_since = None
        time.sleep(min(5, _remaining(deadline)))
    raise SystemExit("No sustained idle window before drain deadline")


def drain(plan):
    _wait(plan["drain_seconds"], plan)


def idle_database(seconds=600):
    _wait(seconds)
