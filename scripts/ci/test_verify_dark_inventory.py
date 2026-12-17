"""Synthetic Cloud Run and local receipts. No provider access."""

import copy
import json
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))
try:
    import production_phone_receipt_fixtures as phone
    import verify_dark_inventory as inventory
finally:
    sys.path.pop(0)

guard = inventory.guard
A, M, RUN, STAGE = "f" * 40, "b" * 40, "300", "consent-protocol-stage"
ARGS = A, M, RUN, STAGE
IMAGE = inventory.REPOSITORY + "@sha256:" + "9" * 64
ERRORS = ValueError, KeyError, inventory.phone.retention.UnsafeState


def retained(name):
    uid, sha, run, digest = guard.RETAINED[name]
    return {
        "kind": "Revision",
        "metadata": {
            "name": name,
            "uid": uid,
            "namespace": guard.NAMESPACE,
            "labels": {
                "serving.knative.dev/service": guard.SERVICE,
                "serving.knative.dev/serviceUid": guard.SERVICE_UID,
                "cloud.googleapis.com/location": "us-central1",
                "deploy-env": "production",
                "deploy-source": "deploy-production",
                "account-deletion-contract": "v201",
                "deploy-sha": sha,
                "github-run-id": run,
            },
        },
        "status": {
            "conditions": [{"type": "Ready", "status": "True"}],
            "imageDigest": inventory.REPOSITORY + "@sha256:" + digest,
        },
    }


def pin(source, image):
    return dict(
        status="pinned",
        sha=source,
        repository=inventory.REPOSITORY,
        digest_algorithm="sha256",
        image_reference=image,
    )


@pytest.fixture
def evidence(tmp_path, monkeypatch):
    docs = phone.phone_documents(
        SimpleNamespace(run={}, jobs={"jobs": [{}]}, upload={})
    )
    plan = docs["phone-rollback/plan.json"]
    reader = docs["phone-rollback/qualified.json"]
    acceptance = dict(
        kind="main-qualified-source",
        status="qualified",
        environment="production",
        sha=A,
        main_approval_sha=M,
        resolved_services=["backend"],
    )
    live, held = retained(guard.LIVE), retained(guard.STAGE)
    plan.update(
        recovery_enabled=True,
        predecessor=copy.deepcopy(acceptance),
        replacement_of=dict(
            revision=guard.LIVE,
            source=guard.RETAINED[guard.LIVE][1],
            image=live["status"]["imageDigest"],
        ),
    )
    docs["phone-rollback/phone-rollback-main-acceptance.json"] = acceptance
    docs["phone-rollback/phone-rollback-built-image.json"] = pin(M, reader["image"])
    docs["prod-backend-image.json"] = pin(A, IMAGE)
    docs["prod-protected-document-release.json"]["enabled"] = True
    docs["prod-document-reader-compatibility.json"].update(
        readerAncestor=inventory.DOCUMENT_READER, enabled=True
    )
    fallback = phone.cold_revision(reader)
    fallback["kind"] = "Revision"
    fallback["metadata"].update(
        uid="reader-uid",
        namespace=guard.NAMESPACE,
        annotations={"autoscaling.knative.dev/maxScale": "2"},
    )
    fallback["metadata"]["labels"].update(
        {
            "serving.knative.dev/serviceUid": guard.SERVICE_UID,
            "cloud.googleapis.com/location": "us-central1",
        }
    )
    fallback["spec"]["containers"][0]["env"].append(
        dict(name="PROTECTED_DOCUMENT_DELIVERY_ENABLED", value="true")
    )
    primary = copy.deepcopy(fallback)
    primary["metadata"].update(uid="stage-uid", name=STAGE)
    primary["metadata"]["labels"].update(
        {"deploy-sha": A, "deploy-source": "deploy-production"}
    )
    primary["status"]["imageDigest"] = IMAGE
    container = primary["spec"]["containers"][0]
    container["image"] = IMAGE
    for item in container["env"]:
        item["value"] = {
            "HUSHH_DEPLOY_SOURCE": "deploy-production",
            "HUSHH_DEPLOY_SHA": A,
            "AUTH_PHONE_RECOVERY_ENABLED": "true",
        }.get(item["name"], item["value"])
    docs["prod-backend-candidate.json"] = copy.deepcopy(primary)
    traffic = [
        dict(revisionName=guard.LIVE, percent=100, tag="account-deletion-48825848110"),
        dict(revisionName=STAGE, tag="account-deletion-300"),
        dict(revisionName=STAGE, tag="stage"),
        dict(revisionName=reader["revision"], tag="phone-rollback-300"),
    ]
    desired = copy.deepcopy(traffic)
    desired.append(dict(revisionName=guard.LIVE, tag=desired[0].pop("tag")))
    service = dict(
        kind="Service",
        metadata=dict(
            name=guard.SERVICE,
            uid=guard.SERVICE_UID,
            namespace=guard.NAMESPACE,
            generation=45,
            labels={"cloud.googleapis.com/location": "us-central1"},
        ),
        spec=dict(traffic=desired),
        status=dict(
            traffic=traffic,
            conditions=[dict(type="Ready", status="True")],
            latestCreatedRevisionName=STAGE,
            latestReadyRevisionName=STAGE,
            observedGeneration=45,
        ),
    )
    docs["prod-backend-final-service.json"] = copy.deepcopy(service)
    revisions = [held, primary, live, fallback]
    calls = []

    def read(*args):
        calls.append(args)
        assert args[:2] == ("gcloud", "run")
        assert args[-3:] == (
            "--project=hushh-pda",
            "--region=us-central1",
            "--format=json",
        )
        if args[2:5] == ("revisions", "list", "--service=consent-protocol"):
            return revisions
        assert args[2:5] == ("services", "describe", "consent-protocol")
        return service

    monkeypatch.setattr(inventory.recovery, "read", read)
    monkeypatch.setattr(inventory, "ARTIFACTS", tmp_path)

    def verify(*args):
        for name, value in docs.items():
            path = tmp_path / name
            path.parent.mkdir(exist_ok=True)
            path.write_text(json.dumps(value))
        return inventory.verify(*(args or ARGS))

    return SimpleNamespace(
        docs=docs, service=service, rows=revisions, calls=calls, verify=verify
    )


def test_exact_dark_inventory(evidence):
    assert evidence.verify() == {
        "kind": "dark-api-inventory",
        "generation": 45,
        "retained": 2,
        "public_percent": 100,
        "stage_percent": 0,
        "rollback_percent": 0,
        "reader_qualified": True,
    }
    assert len(evidence.calls) == 2


@pytest.mark.parametrize(
    "args",
    [
        (M, M, RUN, STAGE),
        (A, "HEAD", RUN, STAGE),
        (A, M, 300, STAGE),
        (A, M, "0", STAGE),
        (A, M, RUN, guard.STAGE),
        (A, M, RUN, "consent-protocol-cold"),
    ],
)
def test_wrong_source_or_role(evidence, args):
    with pytest.raises(ERRORS):
        evidence.verify(*args)
    assert not evidence.calls


@pytest.mark.parametrize("side", ["spec", "status"])
@pytest.mark.parametrize(
    "fault",
    ["tag", "extra", "duplicate", "share", "latest", "boolean", "reader", "held"],
)
def test_traffic(evidence, side, fault):
    routes = evidence.service[side]["traffic"]
    if fault == "tag":
        routes[2]["tag"] = "wrong"
    if fault == "extra":
        routes.append(dict(revisionName=guard.STAGE, tag="unexpected"))
    if fault == "duplicate":
        routes.append(routes[1])
    if fault == "share":
        routes[0]["percent"] = 99
        routes[3]["percent"] = 1
    if fault == "latest":
        routes[1]["latestRevision"] = True
    if fault == "boolean":
        routes[1]["percent"] = False
    if fault == "reader":
        routes[3]["revisionName"] = STAGE
    if fault == "held":
        routes[2]["revisionName"] = guard.STAGE
    with pytest.raises(ERRORS):
        evidence.verify()


@pytest.mark.parametrize("index", range(4))
@pytest.mark.parametrize(
    "fault",
    ["uid", "source", "service", "run", "digest", "ready", "missing", "duplicate"],
)
def test_revision_identity(evidence, index, fault):
    row = evidence.rows[index]
    meta = row["metadata"]
    if fault == "uid":
        meta["uid"] = evidence.rows[(index + 1) % 4]["metadata"]["uid"]
    if fault == "source":
        meta["labels"]["deploy-sha"] = "a" * 40
    if fault == "service":
        meta["labels"]["serving.knative.dev/serviceUid"] = "other"
    if fault == "run":
        meta["labels"]["github-run-id"] = "301"
    if fault == "digest":
        row["status"]["imageDigest"] = "unverified"
    if fault == "ready":
        row["status"]["conditions"][0]["status"] = "False"
    if fault == "missing":
        evidence.rows.pop(index)
    if fault == "duplicate":
        evidence.rows.append(row)
    with pytest.raises(ERRORS):
        evidence.verify()


@pytest.mark.parametrize(
    "name,key,value",
    [
        ("phone-rollback/plan.json", "mode", "operational"),
        ("phone-rollback/plan.json", "replacement_of", {}),
        ("phone-rollback/plan.json", "primary_sha", M),
        ("phone-rollback/plan.json", "consumer_compatibility", {}),
        ("phone-rollback/qualified.json", "health", "unknown"),
        ("phone-rollback/qualified.json", "sso", True),
        ("phone-rollback/qualified.json", "recovery", True),
        ("phone-rollback/qualified.json", "probe", {}),
        ("phone-rollback/phone-rollback-main-acceptance.json", "main_approval_sha", A),
        ("phone-rollback/phone-rollback-built-image.json", "image_reference", IMAGE),
        ("prod-backend-image.json", "sha", M),
        ("prod-backend-candidate.json", "metadata", {"name": STAGE, "uid": "other"}),
        ("prod-protected-document-release.json", "enabled", False),
        ("prod-document-reader-compatibility.json", "previous", {}),
        ("prod-document-reader-compatibility.json", "bootstrapEmpty", True),
        ("prod-document-reader-compatibility.json", "readerAncestor", "e" * 40),
    ],
)
def test_receipt_drift(evidence, name, key, value):
    evidence.docs[name][key] = value
    with pytest.raises(ERRORS):
        evidence.verify()
    assert not evidence.calls or name == "prod-backend-candidate.json"


@pytest.mark.parametrize(
    "fault", ["generation", "stale", "uid", "region", "scale", "recovery", "document"]
)
def test_service_or_runtime_drift(evidence, fault):
    metadata = evidence.service["metadata"]
    if fault == "generation":
        metadata["generation"] = 46
        evidence.service["status"]["observedGeneration"] = 46
    if fault == "stale":
        metadata["generation"] = 46
    if fault == "uid":
        metadata["uid"] = "other"
    if fault == "region":
        metadata["labels"]["cloud.googleapis.com/location"] = "us-east1"
    if fault == "scale":
        evidence.rows[1]["metadata"]["annotations"][
            "autoscaling.knative.dev/maxScale"
        ] = "10"
    if fault in {"recovery", "document"}:
        env = evidence.rows[3]["spec"]["containers"][0]["env"]
        for item in env:
            if item["name"] == "AUTH_PHONE_RECOVERY_ENABLED" and fault == "recovery":
                item["value"] = "true"
            if (
                item["name"] == "PROTECTED_DOCUMENT_DELIVERY_ENABLED"
                and fault == "document"
            ):
                item["value"] = "false"
    with pytest.raises(ERRORS):
        evidence.verify()
