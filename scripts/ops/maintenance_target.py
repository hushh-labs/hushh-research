"""Reviewed maintenance resources. Only an explicit CLI argument selects UAT."""

import argparse
from dataclasses import dataclass
import os
import re


@dataclass(frozen=True)
class Target:
    name: str
    project: str
    instance: str
    database: str
    api: str
    numbered: str
    hashed: str
    web: tuple[str, ...]
    web_redirects: tuple[str, ...]
    cleanup: str
    drive: frozenset[str]
    jobs: frozenset[str]
    queues: frozenset[str]
    bucket: str | None
    approval: str
    require_stage: bool
    clone_prefix: str | None
    runtime_ref: str
    app_registry: str | None
    port: str
    runtime_account: str
    maintenance_account: str
    deployer_account: str
    passkey_associations: tuple[str, str, str] | None = None

    @property
    def connection(self):
        return f"{self.project}:us-central1:{self.instance}"

    def image(self, value):
        return bool(
            re.fullmatch(
                rf"(?:gcr\.io|us-central1-docker\.pkg\.dev)/{self.project}/[a-z0-9._/-]+@sha256:[0-9a-f]{{64}}",
                value,
            )
        )


PRODUCTION = Target(
    "production",
    "hushh-pda",
    "hushh-vault-db",
    "hushh_vault",
    "api.hushh.ai",
    "consent-protocol-1006304528804.us-central1.run.app",
    "consent-protocol-rpphvsc3tq-uc.a.run.app",
    ("one.hussh.ai", "one.hussh.si"),
    ("one.hushh.ai",),
    "account-deletion-cleanup-production",
    frozenset(
        {
            "drive-work-drain-prod",
            "drive-work-suggestions-prod",
            "drive-work-sharing-prod",
        }
    ),
    frozenset(
        {
            "drive-work-drain-prod",
            "drive-work-suggestions-prod",
            "drive-work-sharing-prod",
            "account-deletion-cleanup-production",
            "protected-configuration-health",
            "gmail-personal-information-request-monitor-production",
        }
    ),
    frozenset({"hussh-sandbox-schedules"}),
    None,
    "production",
    True,
    None,
    "BACKEND_RUNTIME_CONFIG_JSON_DRIVE_{run}_1",
    None,
    "6544",
    runtime_account="consent-protocol-runtime@hushh-pda.iam.gserviceaccount.com",
    maintenance_account="github-actions-prod-deployer@hushh-pda.iam.gserviceaccount.com",
    deployer_account="github-actions-prod-deployer@hushh-pda.iam.gserviceaccount.com",
)
UAT = Target(
    "uat",
    "hushh-pda-uat",
    "hushh-uat-pg",
    "postgres",
    "api.uat.hushh.ai",
    "consent-protocol-745506018753.us-central1.run.app",
    "consent-protocol-f2gsa4kfsq-uc.a.run.app",
    (
        "uat.one.hussh.ai",
        "uat.one.hussh.si",
        "hushh-webapp-745506018753.us-central1.run.app",
        "hushh-webapp-f2gsa4kfsq-uc.a.run.app",
    ),
    ("uat.one.hushh.ai",),
    "account-deletion-cleanup-uat",
    frozenset(),
    frozenset(
        {
            "gmail-personal-information-request-monitor-uat",
            "one-email-kyc-retention-purge-uat",
            "mail-scheduled-send-uat",
            "pwm-notifications-uat",
            "referral-scoring-drain-uat",
            "account-deletion-cleanup-uat",
            "scope-commerce-uat-drain",
            "calendar-email-followups-uat",
            "protected-configuration-health",
            "marketplace-investor-replenisher-every-8h",
            "obs-supabase-data-health-every-30m",
            "one-email-kyc-watch-renew-daily",
        }
    ),
    frozenset({"direct-call-voip", "hussh-sandbox-schedules"}),
    "hushh-pda-uat-maintenance-state",
    "uat",
    False,
    "hushh-uat-pg-rehearsal-",
    "BACKEND_RUNTIME_CONFIG_JSON",
    "gcr.io/hushh-pda-uat",
    "6543",
    runtime_account="consent-protocol-runtime@hushh-pda-uat.iam.gserviceaccount.com",
    maintenance_account="maintenance-rehearsal-uat@hushh-pda-uat.iam.gserviceaccount.com",
    deployer_account="github-actions-uat-deployer@hushh-pda-uat.iam.gserviceaccount.com",
    passkey_associations=(
        "WVDK9JW99C.com.hushh.app",
        "com.hussh.app",
        "08:82:3F:84:23:B4:78:3C:8C:33:21:83:82:A3:9B:33:49:2C:70:86:A2:7F:15:2E:55:F6:95:41:FA:D9:14:48,"
        "CC:32:37:6E:2E:EA:84:E2:B7:93:B0:DC:9A:29:9D:79:D2:9D:36:10:97:15:5D:34:ED:66:89:E4:68:79:36:67,"
        "94:A7:05:06:8B:D9:25:05:02:39:96:4F:4E:C1:FD:19:41:34:DC:A2:53:0E:40:31:55:CF:4A:F4:8A:05:A1:9C,"
        "3A:40:4D:4B:DC:68:92:D7:C4:74:A6:E4:3B:FA:DB:BE:3C:BA:73:28:36:6D:8E:9E:6F:6B:59:C1:93:B6:99:DA",
    ),
)
TARGETS = {t.name: t for t in (PRODUCTION, UAT)}
current = PRODUCTION
restore_instance = PRODUCTION.instance


def configure(argv):
    global current, restore_instance
    parser = argparse.ArgumentParser(allow_abbrev=False)
    parser.add_argument("phase")
    parser.add_argument("--target", choices=TARGETS, default="production")
    parser.add_argument("--sql-instance")
    args = parser.parse_args(argv)
    for flag in ("--target", "--sql-instance"):
        if sum(item.split("=")[0] == flag for item in argv) > 1:
            parser.error(f"duplicate {flag}")
    selected = TARGETS[args.target]
    clone = args.sql_instance
    if clone is not None or (args.phase == "restored" and selected.clone_prefix):
        if not (
            selected.clone_prefix
            and args.phase == "restored"
            and clone
            and len(clone) <= 98
            and re.fullmatch(
                selected.clone_prefix + r"[a-z0-9](?:[a-z0-9-]*[a-z0-9])?", clone
            )
        ):
            parser.error(
                "only UAT restored accepts and requires a disposable rehearsal clone"
            )
    current = selected
    restore_instance = clone or selected.instance
    return args.phase


def check_runner(phase):
    bucket = os.environ["MAINTENANCE_BUCKET"]
    if current.bucket:
        if (
            bucket != current.bucket
            or os.environ.get("MAINTENANCE_ENVIRONMENT") != current.approval
        ):
            raise SystemExit("UAT approval environment or state bucket mismatch")
    elif "uat" in bucket.lower():
        raise SystemExit("UAT bucket refused")
    expected = {
        "GCP_PROJECT_ID": current.project,
        "GCP_REGION": "us-central1",
        "CONSENT_API_PUBLIC_ORIGIN": "https://" + current.api,
        "MAINTENANCE_ENVIRONMENT": current.approval,
        "PROD_CLOUDSQL_INSTANCE": current.connection,
        "UAT_CLOUDSQL_INSTANCE": current.connection,
        "CLOUDSQL_INSTANCE_CONNECTION_NAME": current.connection,
        "DB_NAME": current.database,
        "PROD_CLOUDSQL_INSTANCE_NAME": current.instance,
        "PROD_DB_NAME": current.database,
        "PGDATABASE": current.database,
        "ACCOUNT_DELETION_SCHEDULER_SERVICE_ACCOUNT_ID": "account-deletion-cleanup",
    }
    if any(os.environ.get(k, v) != v for k, v in expected.items()):
        raise SystemExit("Maintenance runner target mismatch")
    if (
        phase == "restored"
        and current.clone_prefix
        and restore_instance == current.instance
    ):
        raise SystemExit("UAT restore requires a disposable clone")
    if phase == "replay" and (
        os.environ.get("PGDATABASE") != current.database
        or os.environ.get("PGHOST") != "127.0.0.1"
        or os.environ.get("PGPORT") != current.port
        or os.environ.get("CLOUDSQL_INSTANCE_CONNECTION_NAME") != current.connection
    ):
        raise SystemExit("Replay database mismatch")
