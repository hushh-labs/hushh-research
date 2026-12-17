"""One reviewed dark transition from the retained 00440/00453 pair.

This proof is additional to the ordinary classifier. It cannot authorize a
fence, a schema change, switching public traffic or a different fallback.
"""

from __future__ import annotations

import asyncio
import json
import os
import runpy
import sys
from pathlib import Path
from types import SimpleNamespace

import reconcile_stranded_recovery as recovery
import review_dark_lifecycle as source
import verify_dark_schema as schema

guard = recovery.guard
ROOT = Path(__file__).resolve().parents[2]
INSTANCE = "hushh-pda:us-central1:hushh-vault-db"
PENDING = """
SELECT EXISTS (
 SELECT FROM public.account_deletion_tombstones
 WHERE erasure_phase='provider_cleanup'
)
"""


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def authority(env, inputs):
    application = inputs["sha"]
    approval = inputs["main_approval_sha"]
    expected = dict(
        recovery.dispatch.VERIFY_DEFAULTS,
        operation="deploy",
        sha=application,
        scope="all",
        traffic_posture="stage_dark",
        main_approval_sha=approval,
        phone_rollback_qualification="main",
        phone_rollback_sha=approval,
    )
    require(inputs == expected, "dark_inputs")
    require(
        env["GITHUB_ACTIONS"] == "true"
        and env["GITHUB_EVENT_NAME"] == "workflow_dispatch"
        and env["GITHUB_REF"] == "refs/heads/main"
        and env["GITHUB_REPOSITORY"] == recovery.REPO
        and env["GITHUB_WORKFLOW_REF"]
        == f"{recovery.REPO}/.github/workflows/deploy-production.yml@refs/heads/main"
        and approval == env["GITHUB_SHA"]
        and env["RELEASE_MODE"] == "ordinary"
        and env["GCP_PROJECT_ID"] == recovery.PROJECT
        and env["GCP_REGION"] == recovery.REGION
        and env["BACKEND_SERVICE"] == guard.SERVICE
        and env["BASE_SHA"] == source.PUBLIC
        and env["PROD_CLOUDSQL_INSTANCE"] == INSTANCE
        and env["PROD_DB_NAME"] == "hushh_vault"
        and env["TRAFFIC_POSTURE"] == "stage_dark"
        and env["PHONE_DEPLOY_PHASE"] == "standard",
        "dark_authority",
    )
    return application, approval


def current_main(approval):
    main = recovery.read("gh", "api", f"repos/{recovery.REPO}/git/ref/heads/main")[
        "object"
    ]
    require(main["type"] == "commit" and main["sha"] == approval, "main_advanced")


def retained():
    flags = [
        f"--project={recovery.PROJECT}",
        f"--region={recovery.REGION}",
        "--format=json",
    ]
    service = recovery.read(
        "gcloud", "run", "services", "describe", guard.SERVICE, *flags
    )
    revisions = recovery.read(
        "gcloud", "run", "revisions", "list", f"--service={guard.SERVICE}", *flags
    )
    return guard.verify_inventory(service=service, revisions=revisions)


async def catalog(pg):
    import asyncpg

    conn = await asyncpg.connect(
        host=pg["PGHOST"],
        port=int(pg["PGPORT"]),
        user=pg["PGUSER"],
        database=pg["PGDATABASE"],
        password=pg["PGPASSWORD"],
        timeout=10,
    )
    try:
        async with conn.transaction(isolation="repeatable_read", readonly=True):
            report = await schema.verify(conn)
            require(
                await conn.fetchval(PENDING, timeout=5) is False, "provider_cleanup"
            )
            return report
    finally:
        await conn.close(timeout=10)


def database():
    activate = runpy.run_path(str(ROOT / "deploy/account-deletion/activate_release.py"))
    args = SimpleNamespace(
        project=recovery.PROJECT,
        cloudsql_instance=INSTANCE,
        db_port=6544,
        db_name="hushh_vault",
    )
    with activate["database"](args) as pg:
        report = asyncio.run(catalog(pg))
        activate["require_installed_contract"](pg)
        activate["verify_boundary"](pg, 0)
    return report


def dispatch_inputs(env):
    inputs = recovery.decode(env["DARK_DISPATCH_INPUTS"])
    require(type(inputs) is dict, "dark_inputs")
    if inputs.get("frontend_auth_domain_refresh") is False:
        inputs["frontend_auth_domain_refresh"] = "false"
    return {**recovery.dispatch.VERIFY_DEFAULTS, **inputs}


def run(env, phase):
    app, approval = authority(env, dispatch_inputs(env))
    proof_dir = Path(env["RUNNER_TEMP"]) / "held-dark-proof"
    proof_dir.mkdir(exist_ok=True)
    baseline = proof_dir / "preflight.json"
    sha = source.git("rev-parse", "HEAD").decode().strip()
    require(sha == app, "checkout_drift")
    manifest = source.verify(app, approval)
    binding = dict(
        source=manifest, run=env["GITHUB_RUN_ID"], attempt=env["GITHUB_RUN_ATTEMPT"]
    )
    if phase != "preflight":
        before = recovery.decode(baseline.read_bytes())
        require(before["binding"] == binding, "source_drift")
    current_main(approval)
    if phase == "postflight":
        from verify_dark_inventory import verify

        inventory = verify(
            app, approval, env["GITHUB_RUN_ID"], env["NEW_STAGE_REVISION"]
        )
    else:
        inventory = retained()
        if phase != "preflight":
            require(inventory == before["inventory"], "inventory_drift")
    delivery = recovery.delivery()
    require(delivery == {"configured": True, "enabled": True}, "protected_delivery")
    evidence = dict(
        binding=binding,
        inventory=inventory,
        catalog=database(),
        delivery=delivery,
        cleanup=recovery.cleanup_health(),
        backup=recovery.backup(),
    )
    if phase != "preflight":
        require(before["catalog"] == evidence["catalog"], "catalog_drift")
    with (proof_dir / (phase + ".json")).open("x") as stream:
        json.dump(evidence, stream, sort_keys=True)
    return 0


if __name__ == "__main__":
    stage = sys.argv[1] if len(sys.argv) == 2 else None
    if stage not in ("preflight", "decision", "build", "postflight"):
        raise SystemExit(1)
    try:
        result = run(os.environ, stage)
    except Exception:
        print("Held dark transition proof refused at " + stage, file=sys.stderr)
        raise SystemExit(1) from None
    raise SystemExit(result)
