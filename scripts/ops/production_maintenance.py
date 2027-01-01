"""One 26.12.19 window. Never restore traffic, jobs or data on failure."""

from datetime import datetime, timezone
from decimal import Decimal
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import runpy
from types import SimpleNamespace
import subprocess
import sys
import time

import maintenance_target as cfg
from maintenance_backup import (
    backup,
    restore_audit,
    verify_backup,
    verify_restore,
    verify_unrestored,
)
from maintenance_drain import (
    count_tables,
    drain,
    idle_database,
    preflight_monitoring,
    preflight_database,
    snapshot_instances,
)
from maintenance_tasks import paused_queue, preflight_tasks, verify_overdue
from maintenance_checks import (
    configure_hosts,
    check_watch,
    poll_closed,
    poll_open,
    start_watch,
    poll_vault_open,
)

REGION = "--region=us-central1"
LOCATION = "--location=us-central1"
SESSION = "/api/account/session-status"
API = "consent-protocol"
WEB_SERVICE = "hushh-webapp"


def require(condition, reason):
    if not condition:
        raise SystemExit(f"Maintenance blocked: {reason}")


def cloud(*args):
    output = subprocess.check_output(
        ["gcloud", *args, f"--project={cfg.current.project}", "--quiet", "--format=json"],
        stderr=subprocess.DEVNULL if args[0] == "logging" else None,
        timeout=90,
    )
    return json.loads(output) if output.strip() else None


def audit_time(value):
    # Cloud Logging can distinguish reconnects within the same microsecond.
    if isinstance(value, str):
        match = re.fullmatch(
            r"([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2})(\.[0-9]{1,9})?(?:Z|\+00:00)",
            value,
        )
        if match:
            try:
                second = datetime.fromisoformat(match[1]).replace(tzinfo=timezone.utc)
                return Decimal(int(second.timestamp())) + Decimal(match[2] or "0")
            except (ValueError, OverflowError, OSError):
                pass
    raise SystemExit("Invalid database client timestamp")


def client_email(value):
    require(
        isinstance(value, str) and len(value) <= 254
        and re.fullmatch(
            r"[a-zA-Z0-9_+%-]+(?:\.[a-zA-Z0-9_+%-]+)*@"
            r"(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]{2,63}",
            value,
        ),
        "invalid database client principal",
    )
    return value


def client_clearances(entries):
    target = cfg.current
    reserved = {target.runtime_account, target.maintenance_account, target.deployer_account}
    now = Decimal(str(time.time()))
    cleared = {}
    require(isinstance(entries, list), "invalid client clearances")
    for entry in entries:
        require(
            isinstance(entry, dict) and set(entry) == {"principal", "cleared_at"},
            "invalid client clearance",
        )
        principal = client_email(entry["principal"])
        require(
            principal not in cleared and principal not in reserved,
            "duplicate or reserved client clearance",
        )
        value = entry["cleared_at"]
        when = Decimal(str(value)) if type(value) in (int, float) else audit_time(value)
        require(when.is_finite() and now - 5400 <= when <= now, "invalid client clearance time")
        cleared[principal] = when
    return cleared


def check_clients(plan):
    import maintenance_revisions as revisions

    target = cfg.current
    allowed = {target.runtime_account, target.maintenance_account}
    cleared = client_clearances(plan["cleared_clients"])
    log = f"projects/{target.project}/logs/cloudaudit.googleapis.com%2Factivity"
    database = f"{target.project}:{target.instance}"
    method = "cloudsql.instances.connect"
    query = (
        f'logName="{log}" AND resource.type="cloudsql_database" '
        f'AND resource.labels.database_id="{database}" AND protoPayload.methodName="{method}" '
        'AND (NOT protoPayload.status.code:* OR protoPayload.status.code=0)'
    )
    limit = 1000
    start = Decimal(str(time.time())) - 5400
    try:
        rows = cloud("logging", "read", query, "--freshness=90m", f"--limit={limit}")
    except (OSError, subprocess.SubprocessError, ValueError):
        raise SystemExit("Database client audit unavailable") from None
    require(isinstance(rows, list) and len(rows) < limit, "incomplete database client audit")
    now = Decimal(str(time.time()))
    require(all(when >= now - 5400 for when in cleared.values()), "expired client clearance")
    latest = {}
    for row in rows:
        try:
            resource = row["resource"]
            payload = row["protoPayload"]
            require(
                row["logName"] == log and resource["type"] == "cloudsql_database"
                and resource["labels"]["database_id"] == database and payload["methodName"] == method,
                "unexpected database client audit entry",
            )
            status = payload.get("status")
            require(status is None or isinstance(status, dict), "unexpected database client audit status")
            code = None if status is None else status.get("code")
            require(code is None or (type(code) is int and code >= 0), "unexpected database client audit status")
            if code:
                continue
            principal = client_email(payload["authenticationInfo"]["principalEmail"])
            stamp = row["timestamp"]
        except (KeyError, TypeError):
            raise SystemExit("Incomplete database client audit entry") from None
        when = audit_time(stamp)
        require(start <= when <= now, "database client timestamp outside audit window")
        if principal not in latest or when > latest[principal][0]:
            latest[principal] = when, stamp

    require(target.runtime_account in latest, "missing application database connection evidence")
    if target.deployer_account not in allowed and target.deployer_account in latest:
        for name, key in revisions.SERVICES.items():
            current = revisions.service(name)
            conditions = current["status"].get("conditions", [])
            require(
                any(c.get("type") == "Ready" and c.get("status") == "True" for c in conditions),
                "pending deployment",
            )
            if "warm" in plan:
                expected = f"{name}-baseline-{plan['run']}"
                active, tags = revisions.desired(plan, name, "prepared")
            else:
                expected = plan["templates"][name]
                active, tags = plan[key], plan["tags"][name]
            revisions.check_deployment(current, expected, active, tags, "pending deployment")
        allowed.add(target.deployer_account)
    for principal, (when, stamp) in latest.items():
        if principal not in allowed and (principal not in cleared or when > cleared[principal]):
            raise SystemExit(f"Outside database client: {principal} {stamp}")


def private_probe(revision, tag, sha):
    status = cloud("run", "services", "describe", API, REGION)["status"]
    rows = [r for r in status["traffic"] if r.get("tag") == tag]
    require(
        len(rows) == 1 and rows[0]["revisionName"] == revision, "candidate tag drift"
    )
    url = rows[0]["url"]
    require(url == f"https://{tag}---{cfg.current.hashed}", "candidate address")
    labels = cloud("run", "revisions", "describe", revision, REGION)["metadata"][
        "labels"
    ]
    require(labels.get("deploy-sha") == sha, "candidate source")
    subprocess.run(
        [
            "bash",
            "scripts/ci/cloudrun-http-health.sh",
            url,
            SESSION,
            "3",
            "30",
            "5",
            "401",
        ],
        check=True,
    )


def inventory(plan, action="read"):
    prior = plan.setdefault("prior", {})
    for group, kind, ready in (
        ("scheduler", "jobs", "ENABLED"),
        ("tasks", "queues", "RUNNING"),
    ):
        rows = cloud(group, kind, "list", LOCATION)
        require(
            {r["name"].split("/")[-1] for r in rows} == set(plan[kind]),
            "inventory drift",
        )
        for row in rows:
            name = row["name"].split("/")[-1]
            state = row["state"]
            require(state in ("PAUSED", ready), "producer state")
            key = kind + "/" + name
            if action == "read":
                prior[key] = state
                continue
            before = prior[key]
            if action == "pause":
                require(state == before, "producer drift")
                if state == ready:
                    cloud(group, kind, "pause", name, LOCATION)
            elif action in ("restore", "resume"):
                if before == ready and state == "PAUSED":
                    if action == "resume" and name == cfg.current.cleanup:
                        raise SystemExit("Cleanup activation incomplete")
                    if kind == "queues":
                        paused_queue(plan, name, resuming=True)
                    cloud(group, kind, "resume", name, LOCATION)
                elif before == "PAUSED":
                    require(state == "PAUSED", "unexpected activation")
            elif action == "refence_pause":
                if before == "PAUSED":
                    require(state == "PAUSED", "unexpected activation")
                elif state == ready:
                    cloud(group, kind, "pause", name, LOCATION)
            elif action == "retry" and key == "jobs/" + cfg.current.cleanup:
                require(before == "ENABLED", "cleanup was not enabled before closure")
            elif action == "restored":
                require(state == before, "producer state not restored")
            else:
                require(state == "PAUSED", "unpaused producer")
                if kind == "queues" and action == "paused":
                    paused_queue(plan, name)


def drive_enabled(plan):
    import maintenance_revisions as revisions

    (container,) = revisions.revision(API, plan["candidate_api"])["spec"]["containers"]
    rows = [e for e in container.get("env", []) if e["name"] == "DRIVE_WORK_DRAIN_ENABLED"]
    require(
        len(rows) == 1 and rows[0].get("value") in ("true", "false"),
        "ambiguous Drive state",
    )
    return rows[0]["value"] == "true"


def retarget_drive(plan):
    import maintenance_revisions as revisions

    path = Path("deploy/drive/work_drain_scheduler_snapshot_prod.py")
    spec = importlib.util.spec_from_file_location("drive_jobs", path)
    jobs = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(jobs)
    service = "consent-protocol-drive-worker"
    worker = revisions.service(service)
    origin = worker["status"]["url"]
    active, _ = revisions.routes(worker)
    revision = revisions.revision(service, active)
    require(
        jobs.WORKER_ORIGIN.fullmatch(origin)
        and revision["metadata"]["labels"].get("deploy-sha") == plan["sha"],
        "private Drive worker not qualified for this release",
    )
    review(plan, "drive", active)
    require(revisions.routes(revisions.service(service))[0] == active, "worker drift")
    for name in sorted(cfg.current.drive):
        body = json.dumps({"stage": jobs.JOB_STAGES[name]}, separators=(",", ":"))
        target = origin + jobs.DRAIN_PATH
        schedule = jobs.CANONICAL_JOB_SCHEDULES[name]
        cloud(
            "scheduler",
            "jobs",
            "update",
            "http",
            name,
            LOCATION,
            "--uri=" + target,
            "--http-method=POST",
            "--message-body=" + body,
            "--update-headers=Content-Type=application/json",
            "--oidc-service-account-email=" + jobs.SCHEDULER_ACCOUNT,
            "--oidc-token-audience=" + jobs.PUBLIC_ORIGIN,
            "--schedule=" + schedule,
            "--attempt-deadline=240s",
            "--time-zone=Etc/UTC",
            "--max-retry-attempts=3",
            "--min-backoff=10s",
            "--max-backoff=120s",
            "--max-doublings=3",
        )
        row = cloud("scheduler", "jobs", "describe", name, LOCATION)
        checked = jobs._normalize(row, name=name, worker_origin=origin)
        require(
            checked["state"] == "PAUSED"
            and checked["schedule"] == schedule
            and checked["uri"] == target
            and checked["body"] == body,
            "Drive job drift",
        )


def valid(plan, phase):
    require(os.environ["GITHUB_RUN_ATTEMPT"] == "1", "source or attempt")
    app_sha = os.environ["APPLICATION_SHA"]
    if plan["sha"] != app_sha:
        require(
            cfg.current is cfg.UAT
            and phase in ("abort", "refence", "restored", "open", "resume", "continue")
            and all(
                isinstance(sha, str) and re.fullmatch(r"[0-9a-f]{40}", sha)
                for sha in (plan["sha"], app_sha)
            ),
            "source or attempt",
        )
        try:
            anc = subprocess.run(
                ["git", "merge-base", "--is-ancestor", plan["sha"], app_sha], timeout=30
            )
            diff = subprocess.run(
                ["git", "diff", "--no-renames", "--name-only", plan["sha"], app_sha],
                capture_output=True,
                text=True,
                timeout=30,
            )
        except (OSError, subprocess.TimeoutExpired) as exc:
            raise SystemExit("Maintenance blocked: cannot verify source ancestry") from exc
        changed = [line.strip() for line in diff.stdout.splitlines() if line.strip()]
        require(
            anc.returncode == 0
            and diff.returncode == 0
            and bool(changed)
            and all(
                path.startswith(("scripts/ops/", "scripts/ci/")) for path in changed
            ),
            "source ancestry",
        )
    source, head = plan["main"], os.environ["GITHUB_SHA"]
    if source != head:
        is_continue = os.environ.get("MAINTENANCE_CONTINUE") == "true" or phase in (
            "continue",
            "continue_plan",
        )
        require(
            (
                phase
                in (
                    "abort",
                    "refence",
                    "restored",
                    "open",
                    "resume",
                    "continue",
                    "continue_plan",
                    "reclose",
                )
                or is_continue
            )
            and all(
                isinstance(sha, str) and re.fullmatch(r"[0-9a-f]{40}", sha)
                for sha in (source, head)
            ),
            "source or attempt",
        )
        try:
            result = subprocess.run(
                ["git", "merge-base", "--is-ancestor", source, head], timeout=30
            )
        except (OSError, subprocess.TimeoutExpired) as exc:
            raise SystemExit("Maintenance blocked: cannot verify source ancestry") from exc
        require(result.returncode == 0, "source ancestry")
        if is_continue:
            try:
                diff = subprocess.run(
                    ["git", "diff", "--no-renames", "--name-only", source, head],
                    capture_output=True,
                    text=True,
                    timeout=30,
                )
            except (OSError, subprocess.TimeoutExpired) as exc:
                raise SystemExit(
                    "Maintenance blocked: cannot verify source ancestry"
                ) from exc
            changed = [line.strip() for line in diff.stdout.splitlines() if line.strip()]
            allowed_prefixes = (
                "scripts/ops/",
                "scripts/ci/",
                "deploy/phone/",
            )
            allowed_files = {
                ".github/workflows/deploy-production.yml",
                ".github/workflows/rehearse-uat-maintenance.yml",
                "docs/operations/releases/maintenance-261219.md",
                "consent-protocol/tests/test_account_deletion_release_workflow.py",
                "config/runtime-capacity.json",
            }
            require(
                diff.returncode == 0
                and bool(changed)
                and all(
                    path.startswith(allowed_prefixes) or path in allowed_files
                    for path in changed
                ),
                "source ancestry",
            )
    if phase in ("close", "replay", "preflight"):
        require(time.time() < plan["expires"], "expired window")


def prefix(bucket):
    require(re.fullmatch(r"[a-z0-9][a-z0-9-]{2,62}", bucket), "lock bucket")
    return f"gs://{bucket}/maintenance/26.12.19/"


def unlocked(bucket):
    root = prefix(bucket)
    rows = subprocess.check_output(
        ["gcloud", "storage", "ls", root], text=True, timeout=30
    ).splitlines()
    require(
        root + "initialized" in rows and root + "replaying" not in rows,
        "replay lock or missing inventory",
    )


def read(bucket, key):
    return subprocess.check_output(
        ["gcloud", "storage", "cat", prefix(bucket) + key], timeout=30
    )


def record(plan, phase):
    key = phase if phase == "replaying" else plan["run"] + "/" + phase
    receipt = json.dumps(plan, sort_keys=True).encode()
    subprocess.run(
        [
            "gcloud",
            "storage",
            "cp",
            "-",
            prefix(plan["bucket"]) + key,
            "--if-generation-match=0",
            "--quiet",
        ],
        input=receipt,
        check=True,
        timeout=60,
    )
    require(read(plan["bucket"], key) == receipt, "receipt readback")


def review(plan, phase, *revisions):
    run = os.environ["GITHUB_RUN_ID"]
    key = f"gs://{plan['bucket']}/approvals/26.12.19/{run}/{phase}"
    digest = hashlib.sha256(json.dumps(plan, sort_keys=True).encode()).hexdigest()
    expected = " ".join((phase, run, digest, *revisions))
    print("Waiting for reviewed evidence:", expected, flush=True)
    deadline = time.monotonic() + (3600 if phase == "open" else 600)
    while time.monotonic() < deadline:
        try:
            result = subprocess.run(
                ["gcloud", "storage", "cat", key],
                capture_output=True,
                text=True,
                timeout=15,
            )
        except subprocess.TimeoutExpired:
            time.sleep(10)
            continue
        if result.returncode == 0:
            require(result.stdout.strip() == expected, "approval mismatch")
            return
        time.sleep(10)
    raise SystemExit("Missing operator evidence")


def candidate_images(plan):
    import maintenance_revisions as revisions

    revisions.verify_candidates(plan)
    return {
        name: revisions.pinned_spec(revisions.revision(name, plan["candidate_" + key]))[
            "containers"
        ][0]["image"]
        for name, key in revisions.SERVICES.items()
    }


def verify_notices_ready(plan):
    import maintenance_revisions as revisions

    for name in (API, WEB_SERVICE):
        for attempt in range(4):
            try:
                revisions.revision(name, plan["notices"][name])
                break
            except (
                OSError,
                subprocess.SubprocessError,
                KeyError,
                ValueError,
                SystemExit,
            ):
                if attempt == 3:
                    raise
                time.sleep(2**attempt)


def reclose(plan):
    import maintenance_revisions as revisions

    revisions.switch(plan, "closed")
    revisions.verify(plan, "closed", probe=False)
    poll_closed(plan)


def reopen_old(plan, watch):
    import maintenance_revisions as revisions

    try:
        revisions.switch(plan, "abort")
        revisions.verify(plan, "abort")
        poll_vault_open()
        check_watch(watch, finish=True)
    except (Exception, SystemExit):
        reclose(plan)
        raise
    inventory(plan, "restore")
    inventory(plan, "restored")
    verify_overdue(plan)


def candidate_receipt(lock):
    plan = json.loads(read(lock["bucket"], lock["run"] + "/candidate"))
    for key in (
        "run",
        "bucket",
        "project",
        "main",
        "sha",
        "api",
        "web",
        "closed_backup",
        "notices",
        "image",
        "notice_account",
        "fence",
        "prior",
        "settings",
        "tags",
        "table_counts",
        "queue_counts",
        "locked_at",
        "warm",
        "jobs",
        "queues",
    ):
        require(
            key in lock and plan.get(key) == lock[key],
            "candidate missing evidence or does not match replay",
        )
    require(
        candidate_images(plan) == plan["images"]
        and lock.get("rehearsal_images", plan["images"]) == plan["images"],
        "candidate digest mismatch",
    )
    return plan


def main(phase):
    import maintenance_revisions as revisions

    cfg.check_runner(phase)
    env = os.environ
    bucket = env["MAINTENANCE_BUCKET"]
    watch = Path(env["RUNNER_TEMP"]) / "maintenance-vault"
    run = env["GITHUB_RUN_ID"]
    if (
        phase in ("abort", "resume", "restored", "open", "refence", "continue", "continue_plan")
        or env.get("MAINTENANCE_CONTINUE") == "true"
    ):
        run = env["MAINTENANCE_RUN"]
    require(re.fullmatch("[0-9]+", run), "source run")
    if phase in ("close", "preflight"):
        unlocked(bucket)
        window = json.loads(env["WINDOW"])
        plan = {
            k: window[k]
            for k in (
                "main",
                "sha",
                "expires",
                "drain_seconds",
                "api",
                "web",
                "jobs",
                "queues",
                "image",
                "notice_account",
                "settings",
            )
        }
        plan.update(
            run=run,
            bucket=bucket,
            project=cfg.current.project,
            stage=window.get("stage"),
            cleared_clients=window.get("cleared_clients", []),
            previous_drive_active=env["PREVIOUS_ACTIVE"],
            fence=env["FENCE"],
        )
        if env.get("CONTINUE_SPEC_JSON"):
            raw_spec = json.loads(env["CONTINUE_SPEC_JSON"])
            required_spec_keys = {"api_image", "web_image"}
            allowed_spec_keys = {"api_image", "web_image", "phone_rollback"}
            rb = raw_spec.get("phone_rollback")
            rb_valid = rb is None or (
                isinstance(rb, dict)
                and set(rb) == {"sha", "image"}
                and isinstance(rb["sha"], str)
                and bool(re.fullmatch(r"[0-9a-f]{40}", rb["sha"]))
                and isinstance(rb["image"], str)
                and cfg.current.image(rb["image"])
                and rb["image"] != plan["image"]
            )
            require(
                isinstance(raw_spec, dict)
                and required_spec_keys <= set(raw_spec) <= allowed_spec_keys
                and cfg.current.image(raw_spec.get("api_image", ""))
                and cfg.current.image(raw_spec.get("web_image", ""))
                and raw_spec["api_image"] != plan["image"]
                and raw_spec["web_image"] != plan["image"]
                and rb_valid,
                "invalid continue spec",
            )
            plan["continue_spec"] = raw_spec
        client_clearances(plan["cleared_clients"])
        valid(plan, phase)
        require(
            json.loads(Path("config/release-version.json").read_text())["version"]
            == "26.12.19",
            "release version",
        )
        require(
            type(plan["drain_seconds"]) is int and 60 < plan["drain_seconds"] <= 7200,
            "invalid drain cap",
        )
        require(len(set(plan["queues"])) == len(plan["queues"]), "duplicate queue")
        require(
            all(
                re.fullmatch("[a-zA-Z0-9_-]+", name) and not name.startswith("-")
                for name in plan["jobs"] + plan["queues"]
            ),
            "invalid producer name",
        )
        require(
            all(
                re.fullmatch("[a-z0-9][a-z0-9-]+", plan[k])
                for k in ("api", "web")
            ) and ((not cfg.current.require_stage and plan["stage"] is None)
                   or re.fullmatch("[a-z0-9][a-z0-9-]+", plan["stage"] or "")),
            "invalid revision",
        )
        require(
            plan["previous_drive_active"] in ("true", "false")
            and env["ACTIVE"] == "false"
            and env["STAGED"] == "false"
            and plan["fence"] in ("true", "false"),
            "Drive or fence drift",
        )
        require(
            len(set(plan["jobs"])) == len(plan["jobs"]) == (len(cfg.current.jobs) or 6)
            and cfg.current.drive | {cfg.current.cleanup} | cfg.current.jobs <= set(plan["jobs"])
            and plan["queues"] and (not cfg.current.queues or set(plan["queues"]) == cfg.current.queues)
            and plan["api"] == env["PRIOR_API"]
            and plan["web"] == env["PRIOR_WEB"],
            "baseline",
        )
        if cfg.current is cfg.UAT and env.get("STOP_AFTER") in ("locked", "staged", "opened"):
            images = window["candidate_images"]
            for name in revisions.SERVICES:
                require(
                    images[name].startswith(f"{cfg.current.app_registry}/{name}@")
                    and cfg.current.image(images[name]) and images[name] != plan["image"],
                    "UAT candidate digest",
                )
            plan["rehearsal_images"] = {name: images[name] for name in revisions.SERVICES}
        inventory(plan)
        originals = revisions.prepare(plan)
        configure_hosts(revisions.probe_tags(plan))
        with maintenance_database() as pg:
            preflight_database(pg, revisions.application(API, plan["api"]))
        preflight_monitoring()
        preflight_tasks(plan)
        restore_audit()
        check_clients(plan)
        if phase == "preflight":
            print("Maintenance preflight verified before any pause, backup, or notice change.")
            return
        review(plan, "prepare", plan["api"], plan["web"])
        plan["warm"] = backup(plan, "warm")
        record(plan, "prepared")
        revisions.reset_templates(plan, originals)
        inventory(plan, "pause")
        review(plan, "drained", plan["api"], plan["web"])
        inventory(plan, "states")
        revisions.verify_prepared(plan)
        unlocked(bucket)
        check_clients(plan)
        start_watch(watch)
        snapshot_instances(plan)
        valid(plan, "close")
        revisions.switch(plan, "closed")
        revisions.verify(plan, "closed")
        poll_closed(plan)
        (watch / "closed").touch()
        check_watch(watch)
        revisions.verify(plan, "closed")
        plan["closed_at"] = time.time()
        record(plan, "closed")
        return

    source = {
        "abort": "prepared",
        "replay": "closed",
    }.get(phase)
    plan = json.loads(read(bucket, run + "/" + source if source else "replaying"))
    require(plan["run"] == run and plan["bucket"] == bucket
            and plan["project"] == cfg.current.project, "receipt mismatch")
    configure_hosts(revisions.probe_tags(plan))
    valid(plan, phase)
    if phase == "abort":
        unlocked(bucket)
        review(plan, "abort", plan["api"], plan["web"])
        unlocked(bucket)
        revisions.abortable(plan)
        start_watch(watch)
        reopen_old(plan, watch)
        record(plan, "aborted")
    elif phase == "refence":
        review(plan, "refence", plan["notices"][API], plan["notices"][WEB_SERVICE])
        verify_notices_ready(plan)
        reclose(plan)
        inventory(plan, "refence_pause")
        inventory(plan, "states")
        record(plan, "refenced-" + env["GITHUB_RUN_ID"])
    elif phase == "continue_plan":
        verify_unrestored(plan)
        receipts = subprocess.check_output(
            ["gcloud", "storage", "ls", prefix(bucket) + run + "/"],
            text=True,
            timeout=30,
        ).splitlines()
        require(
            prefix(bucket) + run + "/candidate" not in receipts,
            "candidate already exists; use maintenance_open",
        )
        spec = plan.get("continue_spec") or {}
        require(
            {"api_image", "web_image"} <= set(spec) <= {"api_image", "web_image", "phone_rollback"}
            and cfg.current.image(spec["api_image"])
            and cfg.current.image(spec["web_image"]),
            "missing pinned images in continue spec",
        )
        Path(env["CONTINUE_SPEC_OUT"]).write_text(
            json.dumps(
                {
                    "run": plan["run"],
                    "sha": plan["sha"],
                    "api": plan["api"],
                    "web": plan["web"],
                    "fence": plan["fence"],
                    "notice_api": plan["notices"][API],
                    "notice_image": plan["image"],
                    "api_image": spec["api_image"],
                    "web_image": spec["web_image"],
                    "phone_rollback": spec.get("phone_rollback"),
                },
                sort_keys=True,
            ),
            encoding="utf-8",
        )
    elif phase == "continue":
        verify_unrestored(plan)
        receipts = subprocess.check_output(
            ["gcloud", "storage", "ls", prefix(bucket) + run + "/"],
            text=True,
            timeout=30,
        ).splitlines()
        require(
            prefix(bucket) + run + "/candidate" not in receipts,
            "candidate already exists; use maintenance_open",
        )
        pause_mode = (
            "states"
            if any(item.startswith(prefix(bucket) + run + "/refenced-") for item in receipts)
            else "paused"
        )
        revisions.verify(plan, "closed", probe=False, allow_candidate_tag=True)
        inventory(plan, pause_mode)
        leftovers = revisions.find_leftovers(plan)
        retire_names = [rev for _, rev in leftovers]
        review(
            plan,
            "continue",
            plan["notices"][API],
            plan["notices"][WEB_SERVICE],
            *retire_names,
        )
        revisions.verify(plan, "closed", probe=False, allow_candidate_tag=True)
        inventory(plan, pause_mode)
        verify_unrestored(plan)
        if leftovers:
            revisions.retire_leftovers(plan, leftovers)
        poll_closed(plan)
        with maintenance_database() as pg:
            old_env = dict(os.environ)
            try:
                os.environ.update(pg)
                idle_database(plan["drain_seconds"])
            finally:
                os.environ.clear()
                os.environ.update(old_env)
        start_watch(watch)
        (watch / "closed").touch()
        check_watch(watch)
    elif phase == "restored":
        operation = env["RESTORE_OPERATION"]
        verify_restore(plan, operation)
        revisions.verify(plan, "closed", probe=False, allow_candidate_tag=True)
        start_watch(watch)
        (watch / "closed").touch()
        inventory(plan, "paused")
        drain(plan)
        require(
            count_tables() == plan["table_counts"],
            "restored table inventory or row counts differ",
        )
        review(
            plan,
            "restored",
            operation,
            plan["closed_backup"]["id"],
            plan["api"],
            plan["web"],
        )
        verify_restore(plan, operation)
        revisions.verify(plan, "closed", probe=False, allow_candidate_tag=True)
        inventory(plan, "paused")
        idle_database(plan["drain_seconds"])
        require(count_tables() == plan["table_counts"], "restored database changed")
        check_watch(watch)
        (watch / "switching").unlink()
        (watch / "opening").touch()
        check_watch(watch)
        reopen_old(plan, watch)
        record({**plan, "restore_operation": operation}, "restored")
    elif phase == "replay":
        inventory(plan, "states")
        revisions.verify(plan, "closed")
        review(plan, "fenced", plan["api"], plan["web"])
        revisions.verify(plan, "closed")
        check_watch(watch)
        drain(plan)
        inventory(plan, "paused")
        plan["table_counts"] = count_tables()
        check_watch(watch)
        valid(plan, "replay")
        plan["closed_backup"] = backup(plan, "closed")
        verify_backup(plan, plan["closed_backup"])
        revisions.verify(plan, "closed")
        inventory(plan, "paused")
        check_watch(watch)
        idle_database(plan["drain_seconds"])
        require(
            count_tables() == plan["table_counts"],
            "database changed across closed backup",
        )
        check_watch(watch)
        valid(plan, "replay")
        plan["locked_at"] = time.time()
        record(plan, "replaying")
    elif phase == "stage":
        require(cfg.current is cfg.UAT and plan.get("rehearsal_images"), "UAT rehearsal only")
        check_watch(watch)
        inventory(plan, "paused")
        verify_unrestored(plan)
        started = time.monotonic()
        try:
            revisions.stage_rehearsal(plan)
        finally:
            print(f"UAT candidate creation took {time.monotonic() - started:.1f} seconds")
        check_watch(watch)
    elif phase == "boundary":
        check_watch(watch)
        service = revisions.service(API)
        _, tags = revisions.routes(service)
        candidate = tags["account-deletion-" + run]
        require(
            candidate == service["status"]["latestCreatedRevisionName"]
            and revisions.revision(API, candidate)["metadata"]["labels"]["deploy-sha"]
            == plan["sha"],
            "candidate drift",
        )
        revisions.verify({**plan, "candidate_api": candidate}, "closed")
    elif phase in ("promote", "open"):
        receipts = subprocess.check_output(
            ["gcloud", "storage", "ls", prefix(bucket) + run + "/"],
            text=True,
            timeout=30,
        ).splitlines()
        open_inventory = (
            "states"
            if any(
                item.startswith(prefix(bucket) + run + "/refenced-")
                for item in receipts
            )
            else "paused"
        )
        if phase == "promote":
            plan.update(
                candidate_api=env["CANDIDATE_API"], candidate_web=env["CANDIDATE_WEB"]
            )
            revisions.verify(plan, "closed")
            plan["images"] = candidate_images(plan)
            require(
                plan.get("rehearsal_images", plan["images"]) == plan["images"],
                "unreviewed candidate image",
            )
            record(plan, "candidate")
        else:
            plan = candidate_receipt(plan)
            verify_unrestored(plan)
            start_watch(watch)
            (watch / "closed").touch()
            inventory(plan, open_inventory)
            revisions.ensure_probe(plan)
            poll_closed(plan)
        private_probe(plan["candidate_api"], "account-deletion-" + run, plan["sha"])
        review(plan, "open", plan["candidate_api"], plan["candidate_web"])
        inventory(plan, open_inventory)
        revisions.verify(plan, "closed")
        verify_unrestored(plan)
        require(candidate_images(plan) == plan["images"], "candidate digest changed")
        private_probe(plan["candidate_api"], "account-deletion-" + run, plan["sha"])
        check_watch(watch)
        (watch / "switching").unlink()
        (watch / "opening").touch()
        check_watch(watch)
        try:
            revisions.switch(plan, "open")
            revisions.verify(plan, "open")
            poll_open(plan)
            check_watch(watch, finish=True)
        except (Exception, SystemExit):
            reclose(plan)
            raise
        if phase == "open":
            record(plan, "open-" + env["GITHUB_RUN_ID"])
    elif phase == "reclose":
        reclose(plan)
    elif phase in ("opened", "published"):
        plan = candidate_receipt(plan)
        revisions.verify(plan, "open")
        inventory(plan, "states")
        if phase == "published":
            record(plan, "open")
    elif phase == "resume":
        plan = candidate_receipt(plan)
        verify_unrestored(plan)
        revisions.verify(plan, "open")
        review(plan, "resume", plan["candidate_api"], plan["candidate_web"])
        revisions.verify(plan, "open")
        poll_open(plan)
        receipts = subprocess.check_output(
            ["gcloud", "storage", "ls", prefix(bucket) + run + "/"],
            text=True,
            timeout=30,
        ).splitlines()
        resuming = prefix(bucket) + run + "/resuming" in receipts
        retry = prefix(bucket) + run + "/activating" in receipts
        if resuming or retry:
            key = run + ("/resuming" if resuming else "/activating")
            started = json.loads(read(bucket, key))
            pending = started.pop("_pending_delivery", {})
            require(started == plan, "resume receipt mismatch")
            plan["_pending_delivery"] = pending
        def _activate_cleanup(*, is_retry):
            subprocess.run(
                [
                    env["PROTOCOL_PYTHON"],
                    "deploy/account-deletion/activate_release.py",
                    "--project",
                    cfg.current.project,
                    "--region",
                    "us-central1",
                    "--backend-service",
                    API,
                    "--backend-url",
                    "https://" + cfg.current.api,
                    "--oidc-audience",
                    "https://" + cfg.current.api,
                    "--scheduler-job",
                    cfg.current.cleanup,
                    "--scheduler-service-account",
                    env["ACCOUNT_DELETION_SCHEDULER_SERVICE_ACCOUNT_ID"],
                    "--expected-sha",
                    plan["sha"],
                    "--expected-run-id",
                    run,
                    "--cloudsql-instance",
                    cfg.current.connection,
                    "--db-name",
                    cfg.current.database,
                    "--db-port",
                    cfg.current.port,
                    "--fence-required",
                    plan["fence"],
                    "--resume-paused-scheduler",
                    *(["--activation-retry"] if is_retry else []),
                    "--maintenance-notice",
                    plan["notices"][API],
                    "--maintenance-image",
                    plan["image"],
                    "--maintenance-account",
                    plan["notice_account"],
                    "--maintenance-target",
                    cfg.current.name,
                    "--evidence-prefix",
                    str(watch.parent / "maintenance-account-deletion"),
                ],
                check=True,
            )
            require(
                json.loads(
                    (
                        watch.parent / "maintenance-account-deletion-activation.json"
                    ).read_text()
                )["status"]
                == "activated",
                "cleanup must be activated, pending_activation is not accepted",
            )

        if not resuming:
            inventory(plan, "retry" if retry else "states")
            for name in plan["queues"]:
                if plan["prior"]["queues/" + name] == "RUNNING":
                    paused_queue(plan, name, resuming=True)
            if cfg.current.drive and not retry and drive_enabled(plan):
                retarget_drive(plan)
            if plan["prior"]["jobs/" + cfg.current.cleanup] == "ENABLED":
                if not retry:
                    record(plan, "activating")
                _activate_cleanup(is_retry=retry)
            record(plan, "resuming")
        elif (
            plan["prior"]["jobs/" + cfg.current.cleanup] == "ENABLED"
            and cloud("scheduler", "jobs", "describe", cfg.current.cleanup, LOCATION)[
                "state"
            ]
            == "PAUSED"
        ):
            _activate_cleanup(is_retry=True)
        final = plan
        if cfg.current.drive and not drive_enabled(plan):
            # A release that turned Drive off keeps its jobs paused, as an ordinary release does.
            held = {"jobs/" + name: "PAUSED" for name in cfg.current.drive}
            final = {**plan, "prior": {**plan["prior"], **held}}
        inventory(final, "resume")
        inventory(final, "restored")
        verify_overdue(plan)
        record(plan, "resumed")
    else:
        raise SystemExit("Unknown phase")


def maintenance_database():
    database = runpy.run_path("deploy/account-deletion/activate_release.py")["database"]
    target = SimpleNamespace(
        project=cfg.current.project,
        db_name=cfg.current.database,
        db_port=int(cfg.current.port),
        cloudsql_instance=f"{cfg.current.project}:us-central1:{cfg.restore_instance}",
    )
    return database(target)


if __name__ == "__main__":
    phase = cfg.configure(sys.argv[1:])
    if phase == "restored":
        cfg.check_runner(phase)
        with maintenance_database() as pg:
            os.environ.update(pg)
            main("restored")
    else:
        main(phase)
