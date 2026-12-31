"""Bind the 26.12.19 recovery point to the operation that created it."""

import json
import re
import subprocess
import time
from datetime import datetime

if __package__:
    from . import maintenance_target as cfg
else:
    import maintenance_target as cfg



def _sql(*args):
    return json.loads(
        subprocess.check_output(
            [
                "gcloud",
                "sql",
                *args,
                f"--project={cfg.current.project}",
                "--quiet",
                "--format=json",
            ],
            timeout=90,
        )
    )


def _timestamp(value):
    stamp = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if stamp.tzinfo is None:
        raise SystemExit("Missing Cloud SQL time zone")
    return stamp.timestamp()


def _receipt(plan, kind, name, *, wait):
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]*", name):
        raise SystemExit("Invalid Cloud SQL operation")
    while True:
        op = _sql("operations", "describe", name)
        if (
            op["name"] != name
            or op["targetProject"] != cfg.current.project
            or op["targetId"] != cfg.current.instance
            or op["operationType"] != "BACKUP_VOLUME"
            or op.get("error")
        ):
            raise SystemExit("Unexpected or failed Cloud SQL backup operation")
        if op["status"] == "DONE":
            break
        if not wait or op["status"] not in {"PENDING", "RUNNING"}:
            raise SystemExit("Incomplete Cloud SQL backup operation")
        time.sleep(10)

    backup_id = str(op["backupContext"]["backupId"])
    if not backup_id.isdecimal():
        raise SystemExit("Invalid Cloud SQL backup ID")
    row = _sql("backups", "describe", backup_id, f"--instance={cfg.current.instance}")
    if (
        str(row["id"]) != backup_id
        or row["instance"] != cfg.current.instance
        or row["description"] != f"maintenance-261219-{plan['run']}-{kind}"
        or row["type"] != "ON_DEMAND"
        or row["status"] != "SUCCESSFUL"
        or row.get("error")
    ):
        raise SystemExit("Cloud SQL backup does not match this run")
    start, end = _timestamp(row["startTime"]), _timestamp(row["endTime"])
    if end < start or (kind == "closed" and not start > plan["closed_at"]):
        raise SystemExit("Invalid recovery point for this maintenance window")
    return {
        "kind": kind,
        "run": plan["run"],
        "instance": cfg.current.instance,
        "operation": name,
        "id": backup_id,
        "started_at": row["startTime"],
        "completed_at": row["endTime"],
    }


def backup(plan, kind):
    if kind not in {"warm", "closed"} or not plan["run"].isdecimal():
        raise SystemExit("Unknown maintenance backup request")
    if kind == "closed" and not 0 < plan["closed_at"] <= time.time():
        raise SystemExit("Missing closure evidence")
    op = _sql(
        "backups",
        "create",
        "--async",
        f"--instance={cfg.current.instance}",
        f"--description=maintenance-261219-{plan['run']}-{kind}",
    )
    return _receipt(plan, kind, op["name"], wait=True)


def verify_backup(plan, receipt):
    if receipt != _receipt(plan, "closed", receipt["operation"], wait=False):
        raise SystemExit("Closed backup receipt changed")


def restore_audit(operation=None):
    log = f"projects/{cfg.current.project}/logs/cloudaudit.googleapis.com%2Factivity"
    query = (
        f'logName="{log}" AND protoPayload.methodName="cloudsql.instances.restoreBackup" '
        "AND operation.first=true"
    )
    if operation:
        query += f' AND operation.id="{operation}"'
    rows = json.loads(
        subprocess.check_output(
            [
                "gcloud",
                "logging",
                "read",
                query,
                "--limit=2",
                "--freshness=30d",
                f"--project={cfg.current.project}",
                "--quiet",
                "--format=json",
            ],
            timeout=90,
        )
    )
    if not isinstance(rows, list):
        raise SystemExit("Missing restore audit listing")
    if operation is None:
        return
    if len(rows) != 1:
        raise SystemExit("Missing or ambiguous restore audit entry")
    row = rows[0]
    payload = row["protoPayload"]
    if (
        row["logName"] != log
        or payload["methodName"] != "cloudsql.instances.restoreBackup"
        or row["operation"]["first"] is not True
        or row["operation"]["id"] != operation
    ):
        raise SystemExit("Restore audit identity mismatch")
    return payload["request"]["body"]["restoreBackupContext"]


def _restores(plan, instance):
    rows = _sql("operations", "list", f"--instance={instance}")
    backups = {plan[k]["operation"] for k in ("warm", "closed_backup")}
    if not rows or (instance == cfg.current.instance and not backups.issubset(
        row["name"] for row in rows if row["operationType"] == "BACKUP_VOLUME"
    )):
        raise SystemExit("Incomplete Cloud SQL operation listing")
    return sorted(
        (row for row in rows if row["operationType"] == "RESTORE_VOLUME"),
        key=lambda row: _timestamp(row["insertTime"]),
        reverse=True,
    )


def verify_unrestored(plan):
    receipt = plan["closed_backup"]
    verify_backup(plan, receipt)
    operations = _restores(plan, cfg.current.instance)
    if operations and _timestamp(operations[0]["insertTime"]) >= _timestamp(
        receipt["completed_at"]
    ):
        raise SystemExit(
            "A restore was requested after this backup. Do not open the migration candidate."
        )


def verify_restore(plan, operation):
    receipt = plan["closed_backup"]
    verify_backup(plan, receipt)
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]*", operation):
        raise SystemExit("Invalid restore operation")
    if cfg.restore_instance != cfg.current.instance:
        verify_unrestored(plan)
    operations = _restores(plan, cfg.restore_instance)
    if (
        not operations
        or operations[0]["name"] != operation
        or operations[0]["status"] != "DONE"
        or _timestamp(operations[0]["insertTime"]) <= plan["locked_at"]
        or (
            len(operations) > 1
            and _timestamp(operations[1]["insertTime"])
            == _timestamp(operations[0]["insertTime"])
        )
    ):
        raise SystemExit("Restore is not the latest restore on this instance")
    context = restore_audit(operation)
    op = _sql("operations", "describe", operation)
    if (
        op["name"] != operation
        or op["operationType"] != "RESTORE_VOLUME"
        or op["targetProject"] != cfg.current.project
        or op["targetId"] != cfg.restore_instance
        or op["status"] != "DONE"
        or op.get("error")
        or _timestamp(op["startTime"]) <= _timestamp(receipt["completed_at"])
        or _timestamp(op["endTime"]) < _timestamp(op["startTime"])
        or _timestamp(op["startTime"]) <= plan["locked_at"]
        or str(context.get("backupRunId", "")) != receipt["id"]
        or context.get("instanceId") != cfg.current.instance
        or context.get("project", cfg.current.project) != cfg.current.project
    ):
        raise SystemExit("Missing successful restore of the exact closed backup")
