"""One protected dispatch, pinned to the held release. No deployment fallback."""

from __future__ import annotations

import importlib
import json
import os
import re
import subprocess
import sys
import tempfile
from datetime import datetime, timedelta, timezone
from pathlib import Path

import verify_stranded_recovery as guard

dispatch = importlib.import_module("verify-current-production")
scheduler = importlib.import_module("verify-cloud-scheduler-attempt")
ROOT = Path(__file__).resolve().parents[2]
OPERATION = "reconcile_fence_49081022416"
REPO = guard.provenance.REPOSITORY
PROJECT = guard.lane["project"]
REGION = guard.owner.REGION
INSTANCE = "hushh-vault-db"
API = "https://api.hushh.ai"
ACCOUNT = "account-deletion-cleanup"
JOB = ACCOUNT + "-production"
PUBLIC_SHA = guard.RETAINED[guard.LIVE][1]


def require(condition):
    if not condition:
        raise ValueError("unqualified recovery evidence")


def decode(raw):
    return json.loads(raw, object_pairs_hook=guard.phone._unique_object)


class DispatchRefused(ValueError):
    """A fixed reason for the bounded recovery receipt."""


def context(env):
    sha = env.get("GITHUB_SHA", "")
    run = env.get("GITHUB_RUN_ID", "")
    attempt = env.get("GITHUB_RUN_ATTEMPT", "")
    if not (
        env.get("GITHUB_ACTIONS") == "true"
        and env.get("RECOVERY_OPERATION") == OPERATION
        and env.get("GITHUB_WORKFLOW_REF")
        == f"{REPO}/.github/workflows/deploy-production.yml@refs/heads/main"
        and re.fullmatch("[0-9a-f]{40}", sha)
        and sha == env.get("SECURITY_SHA")
        and re.fullmatch("[1-9][0-9]*", run)
        and run != str(guard.RUN)
        and re.fullmatch("[1-9][0-9]*", attempt)
        and attempt == env.get("SECURITY_ATTEMPT")
    ):
        raise DispatchRefused("dispatch_binding_invalid")
    try:
        raw = decode(Path(env["GITHUB_EVENT_PATH"]).read_bytes())["inputs"]
    except (KeyError, OSError, TypeError, ValueError):
        raise DispatchRefused("dispatch_event_invalid") from None
    if not isinstance(raw, dict) or raw.get("operation") != OPERATION:
        raise DispatchRefused("dispatch_operation_invalid")

    # The event payload can omit workflow defaults. Keep every supplied key
    # and value for strict validation, including explicit nulls and unknowns.
    inputs = {**dispatch.VERIFY_DEFAULTS, "sha": "", **raw}
    if inputs["frontend_auth_domain_refresh"] is False:
        inputs["frontend_auth_domain_refresh"] = "false"
    try:
        dispatch.validate_dispatch(
            inputs,
            event_name=env.get("GITHUB_EVENT_NAME", ""),
            ref=env.get("GITHUB_REF", ""),
            repository=env.get("GITHUB_REPOSITORY", ""),
        )
    except dispatch.VerificationError as error:
        raise DispatchRefused(
            "dispatch_inputs_invalid"
            if str(error) == "verification_inputs_invalid"
            else "dispatch_source_invalid"
        ) from None
    return {"sha": sha, "run_id": run, "attempt": attempt}


def command(*args, timeout=120):
    return subprocess.run(
        args, cwd=ROOT, check=True, capture_output=True, timeout=timeout
    ).stdout


def read(*args):
    return decode(command(*args))


def observe(sha, previous=None):
    actions = f"repos/{REPO}/actions"
    origin = f"{actions}/runs/{guard.RUN}"
    run = read("gh", "api", origin)
    jobs = read("gh", "api", f"{origin}/attempts/{guard.ATTEMPT}/jobs?per_page=100")
    artifacts = read("gh", "api", f"{origin}/artifacts?per_page=100")
    archive = command("gh", "api", f"{actions}/artifacts/{guard.ARTIFACT}/zip")
    require(guard.owner._same_production_run(run, read("gh", "api", origin)))
    main = read("gh", "api", f"repos/{REPO}/git/ref/heads/main")["object"]
    require(
        main["type"] == "commit"
        and main["sha"] == sha
        and command("git", "rev-parse", "HEAD").decode().strip() == sha
    )
    flags = (f"--project={PROJECT}", f"--region={REGION}", "--format=json")
    service = read("gcloud", "run", "services", "describe", guard.SERVICE, *flags)
    revisions = read(
        "gcloud", "run", "revisions", "list", f"--service={guard.SERVICE}", *flags
    )
    return guard.verify(
        run=run,
        jobs=jobs,
        artifacts=artifacts,
        archive=archive,
        service=service,
        revisions=revisions,
        previous=previous,
    )


def backup():
    report = read(
        sys.executable,
        "scripts/ops/cloudsql_backup_freshness_check.py",
        "--project-id",
        PROJECT,
        "--instance",
        INSTANCE,
        "--max-age-hours",
        "30",
    )
    age = report["latest_backup"]["age_hours"]
    require(
        report["status"] == "ok"
        and report["failures"] == []
        and report["project_id"] == PROJECT
        and report["instance"] == INSTANCE
        and report["backups_enabled"] is True
        and report["point_in_time_recovery_enabled"] is True
        and type(age) in (float, int)
        and 0 <= age <= 30
    )
    return {"age_hours": age, "pitr_enabled": True, "backups_enabled": True}


def delivery():
    ancestor = (
        command(
            "git",
            "log",
            "-1",
            "--diff-filter=A",
            "--format=%H",
            "--",
            "consent-protocol/api/routes/document_delivery.py",
        )
        .decode()
        .strip()
    )
    require(re.fullmatch("[0-9a-f]{40}", ancestor))
    mode = None
    for source in (PUBLIC_SHA, guard.SOURCE):
        result = read(
            sys.executable,
            "deploy/drive/resolve_protected_document_release.py",
            "--project",
            PROJECT,
            "--environment",
            "production",
            "--target-sha",
            source,
            "--required-ancestor",
            ancestor,
            "--verify-previous",
        )
        observed = {key: result[key] for key in ("configured", "enabled")}
        require(
            all(type(value) is bool for value in observed.values())
            and (not observed["enabled"] or observed["configured"])
            and (mode is None or observed == mode)
        )
        mode = observed
    return mode


def cleanup_health():
    job = f"projects/{PROJECT}/locations/{REGION}/jobs/{JOB}"
    uri = API + "/api/account/deletion-cleanup/drain?limit=10"
    config = read(
        "gcloud",
        "scheduler",
        "jobs",
        "describe",
        JOB,
        f"--project={PROJECT}",
        f"--location={REGION}",
        "--format=json(name,state,schedule,httpTarget.uri,"
        "httpTarget.httpMethod,httpTarget.oidcToken.serviceAccountEmail,httpTarget.oidcToken.audience)",
    )
    target = config["httpTarget"]
    require(
        config["name"] == job
        and config["state"] == "ENABLED"
        and config["schedule"] == "*/2 * * * *"
        and target["httpMethod"] == "POST"
        and target["uri"] == uri
        and target["oidcToken"]["serviceAccountEmail"]
        == f"{ACCOUNT}@{PROJECT}.iam.gserviceaccount.com"
        and target["oidcToken"]["audience"] == API
    )
    now = datetime.now(timezone.utc)
    since = now - timedelta(minutes=10)
    query = (
        f'resource.type="cloud_scheduler_job" AND resource.labels.project_id="{PROJECT}" '
        f'AND resource.labels.location="{REGION}" AND resource.labels.job_id="{JOB}" '
        f'AND timestamp>="{since.isoformat()}" AND jsonPayload."@type"="{scheduler.ATTEMPT_FINISHED_TYPE}"'
    )
    entries = read(
        "gcloud",
        "logging",
        "read",
        query,
        f"--project={PROJECT}",
        "--freshness=10m",
        "--order=desc",
        "--limit=20",
        "--format=json",
    )
    finished = scheduler.successful_completion(
        entries, triggered_at=since, expected_job=job, expected_uri=uri
    )
    require(
        finished
        and scheduler.parse_instant(finished["completed_at"])
        <= datetime.now(timezone.utc)
    )
    return {
        "http_status": finished["http_status"],
        "completed_at": finished["completed_at"],
    }


def reconcile(directory):
    prefix = directory / "recovery"
    command(
        sys.executable,
        "deploy/account-deletion/activate_release.py",
        "--reconcile-stranded-fence",
        "--project",
        PROJECT,
        "--region",
        REGION,
        "--backend-service",
        guard.SERVICE,
        "--backend-url",
        API,
        "--oidc-audience",
        API,
        "--scheduler-job",
        JOB,
        "--scheduler-service-account",
        ACCOUNT,
        "--expected-sha",
        guard.SOURCE,
        "--expected-run-id",
        str(guard.RUN),
        "--cloudsql-instance",
        f"{PROJECT}:{REGION}:{INSTANCE}",
        "--db-name",
        "hushh_vault",
        "--db-port",
        "6544",
        "--fence-required",
        "true",
        "--evidence-prefix",
        str(prefix),
        timeout=900,
    )
    receipt = decode((directory / "recovery-activation.json").read_bytes())
    count = receipt["observed_fence_count"]
    require(
        receipt["project"] == PROJECT
        and receipt["sha"] == guard.SOURCE
        and receipt["run_id"] == str(guard.RUN)
        and receipt["serving_revision"] == guard.LIVE
        and receipt["serving_sha"] == PUBLIC_SHA
        and receipt["database_preflight"] == "qualified"
        and type(receipt["required_provider_contract"]) is int
        and receipt["required_provider_contract"] == 2
        and type(count) is int
        and (count, receipt["status"], receipt["fence_removal"])
        in {
            (2, "reconciled_unfenced", "confirmed_absent"),
            (0, "already_unfenced", "already_absent"),
        }
    )
    return {
        k: receipt[k]
        for k in (
            "status",
            "observed_fence_count",
            "fence_removal",
            "database_preflight",
            "required_provider_contract",
        )
    }


def execute(env, output):
    proof = {
        "schema_version": 1,
        "operation": OPERATION,
        "status": "blocked",
        "stage": "dispatch",
    }

    def save():
        output.write_text(json.dumps(proof, sort_keys=True) + "\n")

    save()
    try:
        proof["dispatch"] = context(env)
        sha = proof["dispatch"]["sha"]
        proof["stage"] = "origin"
        proof["baseline"] = observe(sha)
        for gate in (backup, delivery, cleanup_health):
            proof["stage"] = gate.__name__
            proof[gate.__name__] = gate()
        with tempfile.TemporaryDirectory(dir=output.parent) as directory:
            proof["stage"] = "preflight"
            observe(sha, proof["baseline"])
            proof.update(
                status="outcome_unconfirmed",
                stage="reconciliation",
                preflight_match=True,
            )
            save()
            try:
                proof["result"] = reconcile(Path(directory))
            finally:
                observe(sha, proof["baseline"])
                proof["postflight_match"] = True
        proof.update(status="verified", stage="complete")
        return 0
    except Exception as error:
        if proof["stage"] == "dispatch" and isinstance(error, DispatchRefused):
            proof["reason"] = str(error)
        print(
            "Recovery blocked or unconfirmed. Inspect the bounded recovery evidence.",
            file=sys.stderr,
        )
        return 1
    finally:
        save()


if __name__ == "__main__":
    raise SystemExit(
        execute(os.environ, Path(os.environ["RUNNER_TEMP"]) / "deletion-recovery.json")
    )
