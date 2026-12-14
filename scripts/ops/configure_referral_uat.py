"""Activate the existing UAT referral runtime config or install its bounded scheduler.

Seed config before the governed deployment; install/run the scheduler only after
the exact deployed revision and migration have been verified. No production target
or arbitrary token audience is accepted. Secret payloads remain process-only.

For scoring-period operations, the caller must first verify the canonical ADC
principal and provide its access token through process-only
CLOUDSDK_AUTH_ACCESS_TOKEN. The connector uses the same token as gcloud evidence
reads. This script never selects, renews or switches an identity. Legacy callers
without that variable retain the existing gcloud token fallback.

The scoring-period phase requires the existing enabled UAT drain and matching
runtime bindings. Apply changes only that job's schedule to one minute before
activation; it never creates a job or changes IAM. Failed activation can leave
the faster UAT schedule in place. Matrix Refresh reads the published snapshot.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
from contextlib import contextmanager
from pathlib import Path

from sync_backend_runtime_secrets import _retained_referral_config

PROJECT = "hushh-pda-uat"
REGION = "us-central1"
ORIGIN = "https://api.uat.hushh.ai"
ACCOUNT_ID = "referral-scoring-sched"
ACCOUNT = f"{ACCOUNT_ID}@{PROJECT}.iam.gserviceaccount.com"
JOB = "referral-scoring-drain-uat"
SECRET = "BACKEND_RUNTIME_CONFIG_JSON"
SCORING_PERIOD_SCHEDULE = "* * * * *"


def _cloud(*args: str, check: bool = True, payload: str | None = None):
    executable = shutil.which("gcloud") or shutil.which("gcloud.cmd")
    if not executable:
        raise RuntimeError("gcloud is required")
    result = subprocess.run(
        [executable, *args, f"--project={PROJECT}"],
        input=payload,
        text=True,
        capture_output=True,
        check=False,
    )
    if check and result.returncode:
        raise RuntimeError(
            f"UAT operation {args[0]} {args[1]} failed; exit={result.returncode}"
        )
    return result


def configure_runtime() -> None:
    raw = _cloud("secrets", "versions", "access", "latest", f"--secret={SECRET}").stdout
    config = json.loads(raw)
    if not isinstance(config, dict) or config.get("environment") != "uat":
        raise RuntimeError("Existing runtime config is not UAT")
    if (
        config.get("cloudsql_instance_connection_name")
        != "hushh-pda-uat:us-central1:hushh-uat-pg"
    ):
        raise RuntimeError("UAT database instance pin does not match")
    config.update(
        {
            "referral_scoring_drain_enabled": True,
            "referral_scoring_drain_scheduler_audience": ORIGIN,
            "referral_scoring_drain_scheduler_project_id": PROJECT,
            "referral_scoring_drain_scheduler_service_account_email": ACCOUNT,
        }
    )
    _retained_referral_config(config, project=PROJECT, environment="uat")
    next_payload = json.dumps(config, separators=(",", ":"), sort_keys=True)
    if json.loads(raw) != config:
        # Existing secret/write primitive; no file or command-line payload.
        import sys

        result = subprocess.run(
            [
                sys.executable,
                str(Path(__file__).with_name("upsert_gcp_secret.py")),
                "--project",
                PROJECT,
                "--secret",
                SECRET,
                "--stdin",
            ],
            input=next_payload,
            text=True,
            capture_output=True,
            check=False,
        )
        if result.returncode:
            raise RuntimeError("UAT runtime config write failed")
    print("UAT referral runtime configuration verified; payload withheld")


def configure_scheduler(*, run: bool) -> None:
    # The public UAT gateway verifies this OIDC identity in application code.
    # Cloud Scheduler's managed service agent already owns token minting;
    # this operator does not broaden project or service-account IAM grants.
    if _cloud("iam", "service-accounts", "describe", ACCOUNT, check=False).returncode:
        _cloud(
            "iam",
            "service-accounts",
            "create",
            ACCOUNT_ID,
            "--display-name=UAT referral scoring scheduler",
        )
    exists = (
        _cloud(
            "scheduler", "jobs", "describe", JOB, f"--location={REGION}", check=False
        ).returncode
        == 0
    )
    _cloud(
        "scheduler",
        "jobs",
        "update" if exists else "create",
        "http",
        JOB,
        f"--location={REGION}",
        "--schedule=*/15 * * * *",
        "--time-zone=Etc/UTC",
        f"--uri={ORIGIN}/api/internal/referral-scoring/drain",
        "--http-method=POST",
        "--message-body={}",
        f"--oidc-service-account-email={ACCOUNT}",
        f"--oidc-token-audience={ORIGIN}",
        "--attempt-deadline=120s",
        "--max-retry-attempts=3",
        "--min-backoff=10s",
        "--max-backoff=120s",
        "--max-doublings=3",
        "--update-headers=Content-Type=application/json"
        if exists
        else "--headers=Content-Type=application/json",
    )
    evidence = json.loads(
        _cloud(
            "scheduler",
            "jobs",
            "describe",
            JOB,
            f"--location={REGION}",
            "--format=json",
        ).stdout
    )
    target = evidence.get("httpTarget", {})
    if (
        evidence.get("state"),
        evidence.get("schedule"),
        target.get("uri"),
        target.get("httpMethod"),
        target.get("oidcToken"),
    ) != (
        "ENABLED",
        "*/15 * * * *",
        f"{ORIGIN}/api/internal/referral-scoring/drain",
        "POST",
        {"serviceAccountEmail": ACCOUNT, "audience": ORIGIN},
    ):
        raise RuntimeError("UAT scheduler does not match its fixed contract")
    if run:
        _cloud("scheduler", "jobs", "run", JOB, f"--location={REGION}")
    print(f"UAT scheduler {JOB} verified; run_requested={run}")


def serving_revision(service_name="consent-protocol"):
    service = json.loads(
        _cloud(
            "run",
            "services",
            "describe",
            service_name,
            f"--region={REGION}",
            "--format=json",
        ).stdout
    )
    serving = [r for r in service["status"]["traffic"] if r.get("percent", 0)]
    if len(serving) != 1 or serving[0]["percent"] != 100:
        raise RuntimeError("UAT service must have one fully serving revision")
    return json.loads(
        _cloud(
            "run",
            "revisions",
            "describe",
            serving[0]["revisionName"],
            f"--region={REGION}",
            "--format=json",
        ).stdout
    )


def _require_scoring_runtime(config, value):
    expected = {
        "referral_scoring_drain_enabled": True,
        "referral_scoring_drain_scheduler_audience": ORIGIN,
        "referral_scoring_drain_scheduler_project_id": PROJECT,
        "referral_scoring_drain_scheduler_service_account_email": ACCOUNT,
    }
    for key, required in expected.items():
        if (required is True and config.get(key) is not True) or (
            required is not True and config.get(key) != required
        ):
            raise RuntimeError(
                "Serving UAT referral drain configuration is unavailable"
            )
        explicit = value(key.upper())
        expected_env = "true" if required is True else required
        if explicit is not None and str(explicit).strip() != expected_env:
            raise RuntimeError(
                "Serving UAT referral drain binding does not match its job"
            )


def _scoring_scheduler_job():
    job = json.loads(
        _cloud(
            "scheduler",
            "jobs",
            "describe",
            JOB,
            f"--location={REGION}",
            "--format=json",
        ).stdout
    )
    target = job.get("httpTarget", {})
    if (
        job.get("name") != f"projects/{PROJECT}/locations/{REGION}/jobs/{JOB}"
        or job.get("state") != "ENABLED"
        or job.get("timeZone") != "Etc/UTC"
        or target.get("uri") != f"{ORIGIN}/api/internal/referral-scoring/drain"
        or target.get("httpMethod") != "POST"
        or target.get("oidcToken")
        != {"serviceAccountEmail": ACCOUNT, "audience": ORIGIN}
        or "oauthToken" in target
        or len(str(job.get("schedule") or "").split()) != 5
    ):
        raise RuntimeError(
            "Existing UAT scoring scheduler does not match its fixed contract"
        )
    return job


def _one_minute_schedule(schedule):
    return schedule in {SCORING_PERIOD_SCHEDULE, "*/1 * * * *"}


def _scheduler_contract(job):
    return {
        key: job.get(key)
        for key in (
            "name",
            "state",
            "timeZone",
            "httpTarget",
            "retryConfig",
            "attemptDeadline",
            "description",
        )
    }


@contextmanager
def uat_database(revision=None, *, scoring_period=False):
    """Use the verified serving revision's database and process-only credentials."""
    from google.cloud.sql.connector import Connector
    from google.oauth2.credentials import Credentials

    revision = revision or serving_revision()
    envs = {
        item["name"]: item for item in revision["spec"]["containers"][0].get("env", [])
    }

    def value(name):
        entry = envs.get(name, {})
        if "value" in entry:
            return entry["value"]
        ref = entry.get("valueFrom", {}).get("secretKeyRef", {})
        return (
            _cloud(
                "secrets", "versions", "access", ref["key"], f"--secret={ref['name']}"
            ).stdout.strip()
            if ref
            else None
        )

    config = json.loads(value(SECRET) or "{}")
    instance = config.get("cloudsql_instance_connection_name")
    if (
        config.get("environment") != "uat"
        or instance != f"{PROJECT}:{REGION}:hushh-uat-pg"
    ):
        raise RuntimeError("UAT database pin does not match")
    if scoring_period:
        _require_scoring_runtime(config, value)
    token = os.environ.get("CLOUDSDK_AUTH_ACCESS_TOKEN")
    if token is None:
        token = _cloud("auth", "print-access-token").stdout.strip()
    else:
        token = token.strip()
    if not token:
        raise RuntimeError("UAT connector requires a nonempty caller access token")
    with Connector(
        credentials=Credentials(token=token), refresh_strategy="LAZY"
    ) as connector:
        connection = connector.connect(
            instance,
            "pg8000",
            user=value("DB_USER"),
            password=value("DB_PASSWORD"),
            db=config.get("db_name") or "postgres",
            timeout=15,
        )
        try:
            yield connection
        finally:
            connection.rollback()
            connection.close()


def configure_prizes(*, apply: bool, sha: str | None) -> None:
    sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "consent-protocol"))
    from db.referral_prize_activation import activate_weekly_prizes_sql

    revision = serving_revision()
    if apply:
        if not sha:
            raise RuntimeError(
                "Prize activation requires the verified deployed main SHA"
            )
        labels = revision["metadata"].get("labels", {})
        local_sha = subprocess.run(
            ["git", "rev-parse", "HEAD"], capture_output=True, text=True, check=True
        ).stdout.strip()
        if labels.get("deploy-sha") != sha or local_sha != sha:
            raise RuntimeError(
                "Activation code and serving UAT revision must match the verified SHA"
            )
        root = Path(__file__).resolve().parents[2]
        for relative in (
            "consent-protocol/db/referral_prize_activation.py",
            "consent-protocol/db/migration_authority.py",
            "scripts/ops/configure_referral_uat.py",
        ):
            committed = subprocess.run(
                ["git", "show", f"{sha}:{relative}"],
                capture_output=True,
                text=True,
                check=False,
            )
            if (
                committed.returncode
                or committed.stdout != (root / relative).read_text()
            ):
                raise RuntimeError(
                    "Activation source must be committed in the deployed SHA"
                )
    try:
        with uat_database(revision) as connection:
            cursor = connection.cursor()
            if apply:
                cursor.execute("SET LOCAL lock_timeout='5s'")
                cursor.execute("SET LOCAL statement_timeout='30s'")
                cursor.execute(activate_weekly_prizes_sql())
                connection.commit()
            else:
                cursor.execute("SET TRANSACTION READ ONLY")
            cursor.execute(
                "SELECT version,feature_active FROM one_referral_program_settings WHERE activated_at IS NOT NULL AND retired_at IS NULL"
            )
            version, active = cursor.fetchone()
            print(
                json.dumps(
                    {
                        "environment": "uat",
                        "settings_version": version,
                        "weekly_prizes_enabled": active,
                        "applied": apply,
                    }
                )
            )
    except Exception as exc:  # noqa: BLE001 -- driver errors may contain credentials
        raise RuntimeError(
            f"UAT prize operation failed: {type(exc).__name__}"
        ) from None


def _scoring_revisions(source_sha: str):
    if not re.fullmatch(r"[0-9a-f]{40}", source_sha or ""):
        raise ValueError("scoring-period requires a full --source-sha")
    revisions = [serving_revision(), serving_revision("hushh-webapp")]
    for revision in revisions:
        ready = any(
            item.get("type") == "Ready" and item.get("status") == "True"
            for item in revision.get("status", {}).get("conditions", [])
        )
        if (
            not ready
            or revision.get("metadata", {}).get("labels", {}).get("deploy-sha")
            != source_sha
        ):
            raise RuntimeError(
                "Both serving UAT revisions must be Ready at --source-sha"
            )
    return revisions


def configure_scoring_period(*, apply: bool, source_sha: str, period_id: str) -> None:
    """Activate only the verified-source UAT period through the existing DB route."""
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,79}", period_id or ""):
        raise ValueError("scoring-period requires a bounded --period-id")
    root = Path(__file__).resolve().parents[2]
    sys.path.insert(0, str(root / "consent-protocol"))
    from sqlalchemy import create_engine, text
    from sqlalchemy.pool import NullPool

    from hushh_mcp.services import one_referral_period_service as periods

    revisions = _scoring_revisions(source_sha)
    # Bind the local implementation to exactly the deployed, reviewed source.
    for relative in (
        "scripts/ops/configure_referral_uat.py",
        "consent-protocol/hushh_mcp/services/one_referral_period_service.py",
        "consent-protocol/hushh_mcp/services/one_referral_completion_coverage.py",
    ):
        committed = subprocess.run(
            ["git", "show", f"{source_sha}:{relative}"],
            cwd=root,
            capture_output=True,
            check=False,
        )
        if (
            committed.returncode
            or committed.stdout.decode("utf-8").replace("\r\n", "\n")
            != (root / relative).read_text()
        ):
            raise RuntimeError("Scoring activation source must match the serving SHA")

    class BorrowedConnection:
        # SQLAlchemy owns the explicit transaction, not credentials or lifetime.
        # uat_database retains sole ownership of rollback/close and the connector.
        def __init__(self, connection):
            self.connection = connection

        def __getattr__(self, name):
            return getattr(self.connection, name)

        def close(self):
            pass

    cadence_update_attempted = False
    activation_attempted = False
    activation_committed = False
    try:
        job = _scoring_scheduler_job()
        prior_schedule = job["schedule"]
        with uat_database(revisions[0], scoring_period=True) as raw:
            engine = create_engine(
                "postgresql+pg8000://",
                creator=lambda: BorrowedConnection(raw),
                poolclass=NullPool,
            )
            try:
                with engine.begin() as connection:
                    if raw.autocommit:
                        raise RuntimeError(
                            "Scoring activation requires transactional credentials"
                        )
                    if not apply:
                        connection.execute(text("SET TRANSACTION READ ONLY"))
                    connection.execute(text("SET LOCAL statement_timeout='30s'"))
                    if not periods.matrix_projection_is_period_aware(connection):
                        raise RuntimeError(
                            "Install the reviewed Matrix reader before activation"
                        )
                    projection = connection.execute(
                        text(
                            "SELECT metrics_dashboard.referral_rankings_for_viewer(0,NULL::uuid,NULL::text)"
                        )
                    ).scalar()
                    if not isinstance(projection, dict) or projection.get(
                        "state"
                    ) not in {"available", "waiting"}:
                        raise RuntimeError(
                            "Installed UAT Matrix projection is not callable"
                        )
                    if apply:
                        live = _scoring_revisions(source_sha)
                        if [r["metadata"]["name"] for r in live] != [
                            r["metadata"]["name"] for r in revisions
                        ]:
                            raise RuntimeError(
                                "Serving revisions changed; repeat the verification"
                            )
                        if not _one_minute_schedule(prior_schedule):
                            cadence_update_attempted = True
                            _cloud(
                                "scheduler",
                                "jobs",
                                "update",
                                "http",
                                JOB,
                                f"--location={REGION}",
                                f"--schedule={SCORING_PERIOD_SCHEDULE}",
                                "--quiet",
                            )
                        confirmed = _scoring_scheduler_job()
                        if not _one_minute_schedule(
                            confirmed["schedule"]
                        ) or _scheduler_contract(confirmed) != _scheduler_contract(job):
                            raise RuntimeError(
                                "UAT scheduler cadence or fixed contract changed"
                            )
                        live = _scoring_revisions(source_sha)
                        if [r["metadata"]["name"] for r in live] != [
                            r["metadata"]["name"] for r in revisions
                        ]:
                            raise RuntimeError(
                                "Serving revisions changed after scheduler verification"
                            )
                        activation_attempted = True
                        period = periods.activate_period(
                            connection,
                            period_id=period_id,
                            environment="uat",
                            deployment_sha=source_sha,
                            coverage_scope="verified_sources",
                        )
                    else:
                        period = periods.active_period(connection)
                    evidence = {
                        "environment": "uat",
                        "coverage_scope": "verified_sources",
                        "source_sha": source_sha,
                        "requested_period_id": period_id,
                        "active_period_id": period.period_id if period else None,
                        "applied": apply,
                        "previous_schedule": prior_schedule,
                        "desired_schedule": SCORING_PERIOD_SCHEDULE,
                        "scheduler_cadence_updated": cadence_update_attempted,
                    }
                activation_committed = apply
            finally:
                engine.dispose()
        print(json.dumps(evidence, sort_keys=True))
    except Exception as exc:  # noqa: BLE001 -- driver errors may contain credentials
        if cadence_update_attempted:
            print(
                json.dumps(
                    {
                        "environment": "uat",
                        "period_activation_confirmed": activation_committed,
                        "period_activation_attempted": activation_attempted,
                        "scheduler_update_attempted": True,
                        "faster_uat_cadence_may_remain": True,
                    },
                    sort_keys=True,
                ),
                file=sys.stderr,
            )
        raise RuntimeError(
            f"UAT scoring-period operation failed: {type(exc).__name__}"
        ) from None


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "phase", choices=("config", "scheduler", "prizes", "scoring-period")
    )
    parser.add_argument("--run", action="store_true")
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--sha")
    parser.add_argument("--source-sha")
    parser.add_argument("--period-id")
    args = parser.parse_args()
    if args.phase == "scoring-period":
        if args.run or args.sha or not args.source_sha or not args.period_id:
            parser.error(
                "scoring-period requires --source-sha and --period-id; --run/--sha are not allowed"
            )
        configure_scoring_period(
            apply=args.apply, source_sha=args.source_sha, period_id=args.period_id
        )
    elif args.source_sha or args.period_id:
        parser.error("--source-sha and --period-id are exclusive to scoring-period")
    elif args.phase == "config":
        configure_runtime()
    elif args.phase == "scheduler":
        configure_scheduler(run=args.run)
    else:
        configure_prizes(apply=args.apply, sha=args.sha)


if __name__ == "__main__":
    main()
