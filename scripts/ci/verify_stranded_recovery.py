"""Verify supplied offline evidence for the recorded production deletion fence.

A protected caller must collect fresh, authenticated inputs under the production
lock, repeat this comparison before reconciliation, and independently qualify
the database and release contract. This module grants no mutation authority.
"""

from __future__ import annotations

import argparse
import hashlib
import importlib
import json
from pathlib import Path
from types import SimpleNamespace

import production_phone_receipt as phone
import release_acceptance_provenance as provenance
import release_artifact_receipts as receipts

owner = importlib.import_module("uat-retention-maintenance")
lane = owner.LANES["production"]
RUN = 49081022416
ATTEMPT = 1
SOURCE = "4e137cbf61ffa12f2b181bcbc4f5c357ce84e5d7"
MAIN_APPROVAL = "049a8df8227bf35301c2f7545359c79ed2ab261d"
ARTIFACT = 16663503986
ARCHIVE_DIGEST = (
    "sha256:1fec7baccbacd2e641ab24a6f415e0fce71eaccf1c01c43bb1f452359fe796b9"
)
RELEASE_DIGEST = "f2976fdeaab9b6745a7696115d4085ea341079715f4399ccde9eed52f81b9e50"
INSTALL_DIGEST = "17796b6804382a441c60b3c533d78ac2093486a41f8564c70ac89f4641017567"
BOUNDARY_DIGEST = "c194f1d7adbcfdeca771ba0a9e8e57408529e84b2f26c25fe4bb407750bae592"
SERVICE = "consent-protocol"
SERVICE_UID = "35918680-6774-4fa5-8d01-d1f32895cc26"
NAMESPACE = "1006304528804"
LIVE = "consent-protocol-00440-xuh"
STAGE = "consent-protocol-00453-xos"
# Each tuple binds the immutable revision UID, source, producer and resolved image.
RETAINED = {
    LIVE: (
        "4ae8d4fa-a342-4601-96e0-5e9808574f31",
        "4b0575166b3e00fbfb2ed9a052d59b34afd08fbd",
        "48825848110",
        "d78644b9a7aef0e01298c4a1a356edf748025810f7c508c5cc60bd66c8684552",
    ),
    STAGE: (
        "7957ef0c-a519-49ec-bbd5-1db97b95bc5d",
        SOURCE,
        str(RUN),
        "033e5c9dbb731dff0f7234f18c30103c72c4a4233a96c9040d5aba09941315af",
    ),
}


def require(ok, message):
    if not ok:
        raise ValueError(message)


def _digest(data):
    return hashlib.sha256(data).hexdigest()


def _release(archive):
    raw = receipts._status_bytes(
        archive, "prod-release-status.json", allow_legacy_production=True
    )
    require(_digest(raw) == RELEASE_DIGEST, "Historical release receipt changed")
    release = phone._document(archive, "prod-release-status.json")
    receipts.validate_revision_names(release)
    require(
        release["sha"] == SOURCE
        and release["scope"] == "all"
        and release["status"] == "healthy"
        and release["predeploy"] == release["final"]
        and release["final"]["backend_revision"] == LIVE
        and release["candidate"]["backend_revision"] == STAGE
        and release["verification"]["account_deletion_fence_required"] == "true"
        and release["verification"]["account_deletion_activation"] == "skipped"
        and release["production_restoration"] is None,
        "Not the held production release",
    )
    for suffix, digest in (
        ("fence-install", INSTALL_DIGEST),
        ("fence-premigration", INSTALL_DIGEST),
        ("boundary", BOUNDARY_DIGEST),
    ):
        content = receipts._status_bytes(
            archive, f"tmp/prod-account-deletion-{suffix}.log"
        )
        require(_digest(content) == digest, "Historical fence evidence changed")
    return release


def verify_origin(*, run, jobs, artifacts, archive):
    """Consume the exact release ZIP in memory. No URL or transport is accepted."""
    # Use the production retention origin contract. The historical Main job
    # references security workflows, unlike a standalone deployment caller.
    require(
        type(run["id"]) is int
        and run["id"] == RUN
        and type(run["run_attempt"]) is int
        and run["run_attempt"] == ATTEMPT
        and run["head_sha"] == MAIN_APPROVAL
        and run["conclusion"] == "success"
        and type(run["repository"]["id"]) is int
        and run["repository"]["id"] > 0
        and type(run["head_repository"]["id"]) is int
        and run["repository"]["id"] == run["head_repository"]["id"]
        and owner.trusted_origin(run, provenance.REPOSITORY, lane["workflow"])
        and provenance.historical_human_dispatch(run),
        "Unqualified production origin",
    )
    provenance.bounded_artifact_inventory(artifacts)
    require(type(jobs["total_count"]) is int, "Incomplete job inventory")
    snapshots = {
        f"runs/{RUN}/artifacts?per_page=100": artifacts,
        f"runs/{RUN}/attempts/{ATTEMPT}/jobs?per_page=100": jobs,
    }
    artifact, job = receipts.current_attempt_artifact(
        provenance.REPOSITORY,
        run,
        lane,
        api=lambda _, key: snapshots[key],
        timestamp=owner._github_timestamp,
    )
    require(
        job["name"] == lane["deploy_job"]
        and job["conclusion"] == "success"
        and type(job["run_attempt"]) is int
        and type(job["run_id"]) is int
        and all(
            type(artifact["workflow_run"][field]) is int
            for field in ("id", "repository_id", "head_repository_id")
        )
        and artifact["id"] == ARTIFACT
        and artifact["digest"] == ARCHIVE_DIGEST,
        "Unexpected deployment or artifact",
    )
    steps = {s["name"]: s for s in job["steps"]}
    expected = {
        "Install fail-closed account deletion release fence": "success",
        "Apply production DB migrations behind account deletion fence": "success",
        "Activate tombstone-aware account deletion": "skipped",
        "Reconcile account deletion fence after non-activated v201 settlement": "skipped",
    }
    require(
        len(steps) == len(job["steps"])
        and all(
            steps[name]["status"] == "completed" and steps[name]["conclusion"] == result
            for name, result in expected.items()
        ),
        "Release settlement steps are unproven",
    )
    verified = receipts.immutable_archive(
        provenance.REPOSITORY,
        artifact,
        run_command=lambda *_args, **_kwargs: SimpleNamespace(stdout=archive),
        timeout=1,
    )
    release = _release(verified)
    return dict(
        run_id=RUN,
        attempt=ATTEMPT,
        workflow_sha=run["head_sha"],
        source=release["sha"],
        artifact_id=ARTIFACT,
        artifact_digest=ARCHIVE_DIGEST,
        release_sha256=RELEASE_DIGEST,
    )


def _revision(row):
    metadata = row["metadata"]
    name = metadata["name"]
    require(name in RETAINED, "Unexpected retained revision")
    uid, source, producer, digest = RETAINED[name]
    labels = metadata["labels"]
    image = f"gcr.io/hushh-pda/{SERVICE}@sha256:{digest}"
    require(
        row["kind"] == "Revision"
        and metadata["namespace"] == NAMESPACE
        and metadata["uid"] == uid
        and labels["serving.knative.dev/service"] == SERVICE
        and labels["serving.knative.dev/serviceUid"] == SERVICE_UID
        and labels["cloud.googleapis.com/location"] == "us-central1"
        and labels["deploy-env"] == "production"
        and labels["deploy-source"] == "deploy-production"
        and labels["account-deletion-contract"] == "v201"
        and labels["deploy-sha"] == source
        and labels["github-run-id"] == producer
        and row["status"]["imageDigest"] == image,
        "Retained revision identity changed",
    )
    return dict(name=name, uid=uid, source=source, run_id=producer, image=image)


def verify_inventory(*, service, revisions):
    for resource in (service, *revisions):
        ready = [
            c["status"]
            for c in resource["status"]["conditions"]
            if c["type"] == "Ready"
        ]
        require(ready == ["True"], "Service or retained revision is not ready")
    meta = service["metadata"]
    require(
        service["kind"] == "Service"
        and meta["name"] == SERVICE
        and meta["uid"] == SERVICE_UID
        and meta["namespace"] == NAMESPACE
        and meta["labels"]["cloud.googleapis.com/location"] == "us-central1"
        and type(meta["generation"]) is int
        and meta["generation"] > 0
        and type(service["status"]["observedGeneration"]) is int
        and service["status"]["observedGeneration"] == meta["generation"],
        "Production service is unqualified",
    )
    require(
        type(revisions) is list and len(revisions) == len(RETAINED),
        "Incomplete revision inventory",
    )
    rows = {row["name"]: row for row in map(_revision, revisions)}
    require(rows.keys() == RETAINED.keys(), "Duplicate or missing revision")
    resolved = receipts.retention.traffic_state(service)
    desired = receipts.retention.traffic_state({"status": service["spec"]})
    for side in (service["spec"], service["status"]):
        require(
            all(
                type(t.get("percent", 0)) is int
                and t.get("latestRevision", False) is False
                for t in side["traffic"]
            ),
            "Unpinned traffic",
        )
    # Cloud Run can combine the live tag and its traffic in status while
    # representing them as two entries in spec. Check both bindings exactly.
    expected_tags = sorted(
        [(LIVE, f"account-deletion-{RETAINED[LIVE][2]}"), (STAGE, "stage")]
    )
    for routes in (desired, resolved):
        require(
            [(name, percent) for name, percent, _ in routes if percent] == [(LIVE, 100)]
            and sorted((name, tag) for name, _, tag in routes if tag) == expected_tags
            and all(tag or percent for _, percent, tag in routes),
            "Unexpected public or stage routing",
        )
    require(
        receipts.retention.routed_revisions(service) == set(RETAINED), "Unknown route"
    )
    return dict(
        project="hushh-pda",
        region="us-central1",
        service=SERVICE,
        uid=SERVICE_UID,
        generation=meta["generation"],
        public=rows[LIVE],
        retained=rows[STAGE],
        traffic=[list(t) for t in resolved],
        desired_traffic=[list(t) for t in desired],
    )


def verify(*, run, jobs, artifacts, archive, service, revisions, previous=None):
    result = dict(
        schema_version=1,
        kind="offline-stranded-fence-inputs",
        origin=verify_origin(run=run, jobs=jobs, artifacts=artifacts, archive=archive),
        inventory=verify_inventory(service=service, revisions=revisions),
    )
    if previous is not None:
        require(
            json.dumps(result, sort_keys=True) == json.dumps(previous, sort_keys=True),
            "Recovery snapshot changed",
        )
    return result


def _read(path, binary=False):
    limit = (10 if binary else 20) * 1024 * 1024
    require(path.is_file() and not path.is_symlink(), "Expected regular file")
    with path.open("rb") as handle:
        raw = handle.read(limit + 1)
    require(0 < len(raw) <= limit, "Missing or oversized evidence")
    if binary:
        return raw
    return json.loads(raw, object_pairs_hook=phone._unique_object)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    for key in (
        "run",
        "jobs",
        "artifacts",
        "archive",
        "service",
        "revisions",
        "previous",
    ):
        parser.add_argument("--" + key, type=Path, required=key != "previous")
    args = vars(parser.parse_args(argv))
    try:
        evidence = {
            key: _read(path, key == "archive")
            for key, path in args.items()
            if path is not None
        }
        require(
            "previous" not in evidence or isinstance(evidence["previous"], dict),
            "Invalid previous result",
        )
        print(json.dumps(verify(**evidence), sort_keys=True))
        return 0
    except (
        ValueError,
        TypeError,
        KeyError,
        OSError,
        AttributeError,
        RuntimeError,
        RecursionError,
    ):
        print(json.dumps({"status": "refused", "reason": "unverified_recovery_inputs"}))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
