"""Read-only postflight for the exact dark API pair under the production lock.

The caller independently establishes Main approval, eligibility, the database
boundary, frontend and Edge isolation, health and retained capacity.
"""

from __future__ import annotations

import re
from pathlib import Path
from runpy import run_path

import reconcile_stranded_recovery as recovery

guard = recovery.guard
phone = guard.phone
SERVICE = guard.SERVICE
REPOSITORY = f"gcr.io/{recovery.PROJECT}/{SERVICE}"
DOCUMENT_READER = "f35f211b6c5d7858f63cd8772d3ce93471930524"
ROOT = Path(__file__).resolve().parents[2]
ARTIFACTS = Path("/tmp")


def require(condition, category):
    if not condition:
        raise ValueError(f"dark_inventory_{category}")


def receipt(name):
    path = ARTIFACTS / name
    require(not path.is_symlink() and path.is_file(), "receipt")
    with path.open("rb") as stream:
        raw = stream.read(1024 * 1024 + 1)
    require(len(raw) <= 1024 * 1024, "receipt_size")
    document = recovery.decode(raw)
    require(isinstance(document, dict), "receipt_type")
    return document


def image(name, source):
    pin = receipt(name)
    reference = pin["image_reference"]
    require(
        pin["status"] == "pinned"
        and pin["sha"] == source
        and pin["repository"] == REPOSITORY
        and pin["digest_algorithm"] == "sha256"
        and re.fullmatch(re.escape(REPOSITORY) + "@sha256:[0-9a-f]{64}", reference),
        "image",
    )
    return reference


def reader(application, approval, run_id):
    plan = receipt("phone-rollback/plan.json")
    qualified = receipt("phone-rollback/qualified.json")
    anchor = phone.qualified_reader(qualified, plan, application, {"id": run_id})
    predecessor = receipt("phone-rollback/phone-rollback-main-acceptance.json")
    _, live_source, _, live_digest = guard.RETAINED[guard.LIVE]
    require(
        plan["mode"] == "cold"
        and plan["replacement_of"]
        == {
            "revision": guard.LIVE,
            "source": live_source,
            "image": REPOSITORY + "@sha256:" + live_digest,
        }
        and plan["predecessor"] == predecessor
        and predecessor["kind"] == "main-qualified-source"
        and predecessor["status"] == "qualified"
        and predecessor["environment"] == "production"
        and predecessor["sha"] == application
        and predecessor["main_approval_sha"] == approval
        and predecessor["resolved_services"] == ["backend"]
        and anchor["source"] == approval
        and anchor["image"]
        == image("phone-rollback/phone-rollback-built-image.json", approval)
        and qualified["health"] == "passed"
        and qualified["recovery"] is False
        and qualified["sso"] is False,
        "reader",
    )
    mode = receipt("prod-protected-document-release.json")
    report = receipt("prod-document-reader-compatibility.json")
    require(
        mode["configured"] is True
        and mode["enabled"] is True
        and report["bootstrapEmpty"] is False
        and report["readerAncestor"] == DOCUMENT_READER,
        "document_mode",
    )
    phone.qualified_documents(mode, report, anchor, application)
    return anchor, plan["recovery_enabled"]


def routes(service, stage, fallback, run_id):
    meta, status = service["metadata"], service["status"]
    generation = meta["generation"]
    require(
        service["kind"] == "Service"
        and meta["name"] == SERVICE
        and meta["uid"] == guard.SERVICE_UID
        and meta["namespace"] == guard.NAMESPACE
        and meta["labels"]["cloud.googleapis.com/location"] == recovery.REGION
        and type(generation) is int
        and generation > 0
        and type(status["observedGeneration"]) is int
        and status["observedGeneration"] == generation
        and status["latestCreatedRevisionName"]
        == status["latestReadyRevisionName"]
        == stage,
        "service",
    )
    tags = sorted(
        [
            (guard.LIVE, f"account-deletion-{guard.RETAINED[guard.LIVE][2]}"),
            (stage, f"account-deletion-{run_id}"),
            (stage, "stage"),
            (fallback, f"phone-rollback-{run_id}"),
        ]
    )
    for side in (service["spec"], status):
        traffic = phone.retention.traffic_state({"status": side})
        # Cloud Run may split the serving tag and percentage between two rows.
        require(
            all(
                type(row.get("percent", 0)) is int
                and row.get("latestRevision", False) is False
                for row in side["traffic"]
            )
            and [(name, share) for name, share, _ in traffic if share]
            == [(guard.LIVE, 100)]
            and sorted((name, tag) for name, _, tag in traffic if tag) == tags
            and all(share or tag for _, share, tag in traffic),
            "routes",
        )
    return generation


def verify(application: str, approval: str, run_id: str, stage_revision: str) -> dict:
    """Bind the two retained and two new revisions to this run's exact receipts."""
    require(
        all(
            isinstance(s, str) and re.fullmatch("[0-9a-f]{40}", s)
            for s in (application, approval)
        )
        and len({application, approval, *(row[1] for row in guard.RETAINED.values())})
        == 4
        and isinstance(run_id, str)
        and re.fullmatch("[1-9][0-9]*", run_id)
        and run_id not in {row[2] for row in guard.RETAINED.values()}
        and isinstance(stage_revision, str)
        and re.fullmatch(SERVICE + "-[a-z0-9-]+", stage_revision),
        "inputs",
    )
    anchor, enabled = reader(application, approval, run_id)
    fallback = anchor["revision"]
    expected = {guard.LIVE, guard.STAGE, stage_revision, fallback}
    require(len(expected) == 4, "roles")
    candidate = receipt("prod-backend-candidate.json")
    stage_image = image("prod-backend-image.json", application)
    final = receipt("prod-backend-final-service.json")
    generation = routes(final, stage_revision, fallback, run_id)
    flags = (
        f"--project={recovery.PROJECT}",
        f"--region={recovery.REGION}",
        "--format=json",
    )
    revisions = recovery.read(
        "gcloud", "run", "revisions", "list", f"--service={SERVICE}", *flags
    )
    require(type(revisions) is list and len(revisions) == 4, "inventory")
    rows = {row["metadata"]["name"]: row for row in revisions}
    require(rows.keys() == expected, "inventory")
    service = recovery.read("gcloud", "run", "services", "describe", SERVICE, *flags)
    require(
        routes(service, stage_revision, fallback, run_id) == generation, "generation"
    )
    for resource in (service, *revisions):
        ready = [
            c["status"]
            for c in resource["status"]["conditions"]
            if c["type"] == "Ready"
        ]
        require(ready == ["True"], "readiness")
    for name in guard.RETAINED:
        guard._revision(rows[name])
    uids = {row["metadata"]["uid"] for row in revisions}
    require(
        len(uids) == 4 and all(isinstance(uid, str) and uid for uid in uids), "uids"
    )
    require(
        candidate["metadata"]["name"] == stage_revision
        and candidate["metadata"]["uid"] == rows[stage_revision]["metadata"]["uid"]
        and candidate["status"]["imageDigest"] == stage_image,
        "candidate",
    )
    policy = run_path(str(ROOT / "deploy/phone/revision_qualification.py"))
    for name, source, reference, cold in (
        (stage_revision, application, stage_image, False),
        (fallback, approval, anchor["image"], True),
    ):
        revision = rows[name]
        metadata = revision["metadata"]
        labels = metadata["labels"]
        require(
            revision["kind"] == "Revision"
            and metadata["namespace"] == guard.NAMESPACE
            and labels["serving.knative.dev/serviceUid"] == guard.SERVICE_UID
            and labels["cloud.googleapis.com/location"] == recovery.REGION
            and metadata["annotations"]["autoscaling.knative.dev/maxScale"] == "2",
            "revision",
        )
        policy["_qualify_revision"](
            revision,
            sha=source,
            image=reference,
            run_id=run_id,
            cold=cold,
            source="deploy-production-phone-rollback" if cold else "deploy-production",
        )
        env = {
            e["name"]: e.get("value") for e in revision["spec"]["containers"][0]["env"]
        }
        require(
            env["PROTECTED_DOCUMENT_DELIVERY_ENABLED"] == "true"
            and env["AUTH_PHONE_RECOVERY_ENABLED"]
            == ("true" if enabled and not cold else "false"),
            "runtime",
        )
    return {
        "kind": "dark-api-inventory",
        "generation": generation,
        "retained": 2,
        "public_percent": 100,
        "stage_percent": 0,
        "rollback_percent": 0,
        "reader_qualified": True,
    }
