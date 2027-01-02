# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Preserve the last direct observation of the retired restoration backend.

Resolve the original sealed cold proof through existing operational or healthy
release owners. Later receipts carry only that original pointer, never a new
interpretation of a historical row.
"""

from __future__ import annotations

from dataclasses import dataclass
import hashlib
import importlib
import re
import tempfile
import time
from pathlib import Path

from bootstrap_ports import REPOSITORY, _authorities
from restoration_workos_observation import instant, qualify_capture, require

REVISION = "consent-protocol-00309-nir"
CREATED = "2026-10-27T03:57:30.750209Z"


@dataclass(frozen=True)
class ExpiredOperationalObservation:
    repository: str
    run_id: str
    run_attempt: int
    workflow_sha: str
    created_at: str
    job_id: int
    job_name: str
    source: str
    revision_uid: str
    service_uid: str
    history_until: str
    captured_at: str
    artifact_id: int
    artifact_digest: str
    artifact_name: str
    sibling_artifact_id: int
    sibling_artifact_name: str
    sibling_artifact_digest: str
    step_windows: tuple[tuple[str, str, str], ...]
    log_size: int
    log_sha256: str


EXPIRED_OPERATIONAL_OBSERVATIONS = {
    (REPOSITORY, "40884680280", 1): ExpiredOperationalObservation(
        repository=REPOSITORY,
        run_id="40884680280",
        run_attempt=1,
        workflow_sha="efe2989790647d163f5f68267400a00a474f387b",
        created_at="2026-10-29T13:44:16Z",
        job_id=123486786024,
        job_name="Deploy Production Scope",
        source="d8a5fa4858741e611d39fd4f1f28b1ab930d057c",
        revision_uid="2cdde8d7-00e6-477f-860b-9e0eb26e97e5",
        service_uid="35918680-6774-4fa5-8d01-d1f32895cc26",
        history_until="2026-10-29T14:33:35Z",
        captured_at="2026-10-29T14:36:05.585302+00:00",
        artifact_id=12906460842,
        artifact_digest="sha256:59f93d6ca9c7f04c16dcb61d4270d8425055ecec7e17adcc35f2e1bb436cb66e",
        artifact_name="prod-phone-operational-40884680280-1",
        sibling_artifact_id=12902794280,
        sibling_artifact_name="prod-db-governance-40884680280",
        sibling_artifact_digest="sha256:57f5774153f2e19bf876838255714571f5e6423c98877eda9a225f69a9ed7734",
        step_windows=(
            (
                "Validate deployment SHA against main",
                "2026-10-29T13:51:31Z",
                "2026-10-29T13:51:34Z",
            ),
            (
                "Deploy backend using Cloud Build",
                "2026-10-29T14:15:18Z",
                "2026-10-29T14:32:58Z",
            ),
            (
                "Revalidate actual phone rollback after backend deployment attempt",
                "2026-10-29T14:32:58Z",
                "2026-10-29T14:33:18Z",
            ),
            (
                "Retire initial cold health-tag lease",
                "2026-10-29T14:33:25Z",
                "2026-10-29T14:33:34Z",
            ),
            (
                "Qualify final cold installed-schema proof",
                "2026-10-29T14:33:35Z",
                "2026-10-29T14:37:21Z",
            ),
            (
                "Seal operational backend proof",
                "2026-10-29T14:37:24Z",
                "2026-10-29T14:37:25Z",
            ),
            (
                "Publish operational backend proof",
                "2026-10-29T14:37:25Z",
                "2026-10-29T14:37:26Z",
            ),
        ),
        log_size=968178,
        log_sha256="80b7ee06ffa7f8f7713100d131e834530fcd3a13d5121ec92a57a2c63580e934",
    ),
}


def _ports(owner):
    return {
        "api": owner.uncached_api,
        "governed": owner.governed_dispatch,
        "timestamp": owner._github_timestamp,
        "run_command": owner.retention.run_command,
        "timeout": 60,
    }


def _archive_document(continuation, owner, run, name, ports):
    artifact, _job = continuation.receipts.current_attempt_artifact(
        REPOSITORY,
        run,
        owner.LANES["production"],
        api=ports["api"],
        timestamp=ports["timestamp"],
    )
    content = continuation.receipts.immutable_archive(
        REPOSITORY, artifact, run_command=ports["run_command"], timeout=ports["timeout"]
    )
    return artifact, content, continuation.phone._document(content, name)


def _backend_owner(
    found, release, fields, anchors, match_id, tag_run, owner, continuation, ports
):
    if "phone_rollback" in release:
        require("backend_origin" not in release)
        return match_id, tag_run, release
    inherited = found[1].get("_maintenance_backend_inheritance")
    pointer = release.get("backend_origin")
    require(
        release.get("scope") == "frontend"
        and isinstance(pointer, dict)
        and isinstance(inherited, dict)
    )
    identity = inherited.get("backend") or {}
    backend_release = inherited.get("backend_release") or {}
    require(
        str(identity.get("run_id", "")) == pointer.get("run_id")
        and bool(re.fullmatch(r"[1-9][0-9]*", str(pointer.get("run_id", ""))))
        and identity.get("source")
        == pointer.get("source")
        == backend_release.get("sha")
        and identity.get("revision")
        == pointer.get("revision")
        == fields["backend_revision"]
        and backend_release.get("status") == "healthy"
        and backend_release.get("final", {}).get("backend_revision")
        == fields["backend_revision"]
        and "phone_rollback" in backend_release
        and "backend_origin" not in backend_release
        and anchors == [inherited.get("phone_anchor")]
    )
    _tag_artifact, _tag_content, tag_status = _archive_document(
        continuation, owner, tag_run, "prod-release-status.json", ports
    )
    require(tag_status == release)
    backend_run_id = pointer["run_id"]
    return (
        backend_run_id,
        owner.uncached_api(REPOSITORY, f"runs/{backend_run_id}"),
        backend_release,
    )


def _maintenance_opened_origin(tag, fields, tag_run, owner, continuation, ports):
    """Follow a later website-only release to the recorded maintenance launch.

    That launch opened through a separate reviewed run, so its own receipt stays
    pending_activation and ordinary backend inheritance refuses it. Only a pinned
    launch that still serves its exact image qualifies. Its sealed pre-deploy
    receipt supplies the original pointer, which load() authenticates again.
    """
    _artifact, _content, release = _archive_document(
        continuation, owner, tag_run, "prod-release-status.json", ports
    )
    pointer = release.get("backend_origin")
    if release.get("scope") != "frontend" or not isinstance(pointer, dict):
        return None
    import production_receipt

    identity = tuple(pointer.get(key) for key in ("run_id", "source", "revision"))
    if identity not in {
        (run_id, source, revision)
        for run_id, _attempt, source, revision in production_receipt._MAINTENANCE_OPENED_RELEASES
    }:
        return None
    run_id, source, revision = identity
    require(
        tag_run.get("status") == "completed"
        and tag_run.get("conclusion") == "success"
        and ports["governed"](tag_run, REPOSITORY, "production")
        and release.get("status") == "healthy"
        and release.get("sha") == tag["commit"]
        and "phone_rollback" not in release
        and release.get("predeploy", {}).get("backend_revision") == revision
        and release.get("final", {})
        == {key: fields[key] for key in ("backend_revision", "frontend_revision")}
        and fields["backend_revision"] == revision
    )
    qualified = production_receipt.qualify_release(
        run_id=run_id, sha=source, revision=revision
    )
    live = (
        production_receipt.cloud_document("revisions", revision).get("metadata") or {}
    )
    run = owner.uncached_api(REPOSITORY, f"runs/{run_id}")
    artifact, _content, observed = _archive_document(
        continuation, owner, run, "phone-rollback/workos-before.json", ports
    )
    require(
        "maintenance_opened_release" in qualified
        and bool(pointer.get("uid"))
        and live.get("uid") == pointer["uid"]
        and run.get("run_attempt") == qualified["run_attempt"]
        and artifact.get("id") == qualified["artifact_id"]
        and observed.get("qualification") == "passed"
        and owner.uncached_api(REPOSITORY, f"runs/{tag_run['id']}") == tag_run
        and owner.uncached_api(REPOSITORY, f"runs/{run_id}") == run
    )
    return observed["operational_observation"]["origin"]


def _healthy_origin(tag, proof, owner):
    continuation = importlib.import_module("production_activation_continuation")
    healthy, _ = proof.reference.split(tag["message"], tag["commit"])
    fields = proof.reference.healthy_fields(healthy, tag["commit"])
    match = re.fullmatch(
        rf"https://github.com/{re.escape(REPOSITORY)}/actions/runs/([1-9][0-9]*)",
        fields["run"],
    )
    require(match is not None)
    ports = _ports(owner)
    tag_run = owner.uncached_api(REPOSITORY, f"runs/{match[1]}")
    opened = _maintenance_opened_origin(
        tag, fields, tag_run, owner, continuation, ports
    )
    if opened is not None:
        return opened
    anchors = []
    with tempfile.TemporaryDirectory(prefix="workos-healthy-observation-") as directory:
        found = owner.find_release(
            REPOSITORY,
            match[1],
            Path(directory),
            require_live=False,
            environment="production",
            on_phone_rollback=anchors.append,
        )
    require(found is not None and found[0] == int(match[1]))
    release = {k: v for k, v in found[1].items() if not k.startswith("_maintenance_")}
    require(
        release.get("status") == "healthy"
        and release.get("sha") == tag["commit"]
        and release.get("final", {}).get("backend_revision")
        == fields["backend_revision"]
        and release.get("final", {}).get("frontend_revision")
        == fields["frontend_revision"]
    )
    backend_run_id, run, backend_release = _backend_owner(
        found, release, fields, anchors, match[1], tag_run, owner, continuation, ports
    )
    artifact, content, status = _archive_document(
        continuation, owner, run, "prod-release-status.json", ports
    )
    require(
        len(anchors) == 1
        and anchors[0].get("release_run_id") == run.get("id")
        and anchors[0].get("run_attempt") == run.get("run_attempt")
        and anchors[0].get("artifact_id") == artifact.get("id")
        and anchors[0].get("artifact_digest") == artifact.get("digest")
    )
    require(status == backend_release)
    context = continuation.archive_context(
        REPOSITORY, run, backend_release, owner.LANES["production"], **ports
    )
    if context is not None:
        origin = continuation.phone._document(content, continuation.ORIGIN)
        selected = origin["cold_rollback"]["origin"]
    else:
        # find_release already authenticated the ordinary healthy phone archive.
        # Follow the pointer to its original full cold proof; never trust it alone.
        observed = continuation.phone._document(
            content, "phone-rollback/workos-after.json"
        )
        require(observed.get("qualification") == "passed")
        selected = observed["operational_observation"]["origin"]
    require(owner.uncached_api(REPOSITORY, f"runs/{match[1]}") == tag_run)
    if backend_run_id != match[1]:
        require(owner.uncached_api(REPOSITORY, f"runs/{backend_run_id}") == run)
    return selected


def from_anchor(anchor, source, job, artifact):
    """Validate only the direct live row in the final sealed schema receipt."""
    from workos_rollout import HISTORY_START, SOURCE_ANCHOR

    schema = anchor["sealed_boundary"]["installed_schema"]
    report = schema["workos"]
    receipt = report["receipt"]
    proof = importlib.import_module("production_backend_successor_proof")
    row = {
        "revision": REVISION,
        "source": source,
        "created_at": CREATED,
        "capable": True,
        "direct_sso_false": True,
    }
    matches = [r for r in receipt.get("revisions", []) if r.get("revision") == REVISION]
    require(
        report.get("qualification") == "passed"
        and report.get("digest") == proof.digest(receipt)
    )
    require(
        type(receipt.get("schema_version")) is int
        and receipt["schema_version"] == 1
        and receipt.get("qualification") == "passed"
        and receipt.get("project") == "hushh-pda"
        and receipt.get("region") == "us-central1"
        and receipt.get("service") == "consent-protocol"
        and receipt.get("scope") == "workos427_closed_initial_rollout"
        and receipt.get("restoration_source") == source
        and receipt.get("history_start") == HISTORY_START
        and receipt.get("source_anchor") == SOURCE_ANCHOR
        and receipt.get("audit_truncated") is False
        and receipt.get("sso_activation_qualified") is False
        and type(receipt.get("audit_event_count")) is int
        and 0 < receipt["audit_event_count"] < 500
        and matches == [row]
        and matches[0].get("capable") is True
        and matches[0].get("direct_sso_false") is True
        and all(
            receipt.get("database", {}).get(k) is True
            for k in ("memberships_empty", "sso_receipts_empty", "owned_proxy_exited")
        )
    )
    revision = schema["snapshot"]["revisions"][REVISION]
    service = schema["snapshot"]["services"]["consent-protocol"]
    require(
        revision.get("revision") == REVISION
        and revision.get("source") == source
        and isinstance(revision.get("uid"), str)
        and 0 < len(revision["uid"]) <= 256
        and isinstance(service.get("uid"), str)
        and 0 < len(service["uid"]) <= 256
    )
    steps = [
        s
        for s in job.get("steps", [])
        if s.get("name") == "Qualify final cold installed-schema proof"
    ]
    qualify_capture(receipt, steps, CREATED, artifact["created_at"])
    return {
        "row": row,
        "history_start": receipt["history_start"],
        "source_anchor": receipt["source_anchor"],
        "history_until": receipt["history_until"],
        "revision_uid": revision["uid"],
        "provenance": {
            "origin": anchor["origin"],
            "revision_uid": revision["uid"],
            "service_uid": service["uid"],
            "captured_at": receipt["captured_at"],
        },
    }


def _load_expired_recorded(origin, source, tag, proof, owner, ports):
    """Admit only the recorded 30-day-expired operational proof via its immutable transcript."""
    if not isinstance(origin, dict):
        return None
    record = EXPIRED_OPERATIONAL_OBSERVATIONS.get(
        (REPOSITORY, origin.get("run_id"), origin.get("run_attempt"))
    )
    if record is None:
        return None
    expected_origin = {
        "run_id": record.run_id,
        "run_attempt": record.run_attempt,
        "workflow_sha": record.workflow_sha,
        "artifact_id": record.artifact_id,
        "artifact_digest": record.artifact_digest,
    }
    require(origin == expected_origin and source == record.source)
    run = owner.uncached_api(REPOSITORY, f"runs/{record.run_id}")
    require(
        isinstance(run, dict)
        and str(run.get("id")) == record.run_id
        and run.get("run_attempt") == record.run_attempt
        and run.get("head_sha") == record.workflow_sha
        and run.get("head_branch") == "main"
        and run.get("path") == ".github/workflows/deploy-production.yml"
        and run.get("event") == "workflow_dispatch"
        and run.get("status") == "completed"
        and run.get("conclusion") == "success"
        and run.get("created_at") == record.created_at
        and (run.get("repository") or {}).get("full_name") == record.repository
        and (run.get("head_repository") or {}).get("full_name") == record.repository
        and ports["governed"](run, REPOSITORY, "production")
    )
    importlib.import_module("production_restoration_continuation").manual(run)
    jobs_payload = owner.uncached_api(
        REPOSITORY,
        f"runs/{record.run_id}/attempts/{record.run_attempt}/jobs?per_page=100",
    )
    jobs = jobs_payload.get("jobs") if isinstance(jobs_payload, dict) else None
    require(
        isinstance(jobs, list)
        and len(jobs) <= 100
        and jobs_payload.get("total_count") == len(jobs)
        and all(isinstance(row, dict) for row in jobs)
    )
    selected = [row for row in jobs if row.get("name") == record.job_name]
    require(len(selected) == 1)
    job = selected[0]
    raw_steps = job.get("steps")
    steps = (
        {step["name"]: step for step in raw_steps}
        if isinstance(raw_steps, list)
        and all(
            isinstance(step, dict) and isinstance(step.get("name"), str)
            for step in raw_steps
        )
        else {}
    )
    require(
        type(job.get("id")) is int
        and job["id"] == record.job_id
        and str(job.get("run_id")) == record.run_id
        and job.get("run_attempt") == record.run_attempt
        and job.get("head_sha") == record.workflow_sha
        and job.get("head_branch") == "main"
        and job.get("status") == "completed"
        and job.get("conclusion") == "success"
        and isinstance(raw_steps, list)
        and len(steps) == len(raw_steps)
        and all(
            steps.get(name, {}).get("status") == "completed"
            and steps[name].get("conclusion") == "success"
            and steps[name].get("started_at") == started_at
            and steps[name].get("completed_at") == completed_at
            for name, started_at, completed_at in record.step_windows
        )
    )
    inventory = owner.uncached_api(
        REPOSITORY, f"runs/{record.run_id}/artifacts?per_page=100"
    )
    rows = inventory.get("artifacts") if isinstance(inventory, dict) else None
    require(
        isinstance(rows, list)
        and len(rows) <= 100
        and inventory.get("total_count") == len(rows)
        and all(isinstance(row, dict) for row in rows)
    )
    operational_rows = [row for row in rows if row.get("name") == record.artifact_name]
    require(
        len(operational_rows) <= 1
        and all(row.get("expired") is True for row in operational_rows)
    )
    siblings = [row for row in rows if row.get("name") == record.sibling_artifact_name]
    require(
        len(siblings) == 1
        and type(siblings[0].get("id")) is int
        and siblings[0]["id"] == record.sibling_artifact_id
        and siblings[0].get("expired") is False
        and siblings[0].get("digest") == record.sibling_artifact_digest
    )
    receipts = importlib.import_module("release_artifact_receipts")
    receipts._artifact_created(siblings[0], run, ports["timestamp"])
    timeout = ports["timeout"]
    require(timeout > 0)
    started_at = time.monotonic()
    help_output = ports["run_command"](
        ["gh", "api", "--help"],
        timeout=min(timeout, 5),
        text=False,
    ).stdout
    gh_args = ["gh", "api"]
    if isinstance(help_output, bytes) and b"--allow-escape-sequences" in help_output:
        gh_args.append("--allow-escape-sequences")
    gh_args.append(f"repos/{REPOSITORY}/actions/jobs/{record.job_id}/logs")
    remaining = timeout - (time.monotonic() - started_at)
    require(remaining > 0)
    raw = ports["run_command"](
        gh_args,
        timeout=remaining,
        text=False,
    ).stdout
    require(isinstance(raw, bytes) and 0 < len(raw) <= 2 * 1024 * 1024)
    lease_documents = importlib.import_module("production_phone_lease_receipts")
    transcript = lease_documents._canonical_transcript(raw)
    canonical_bytes = transcript.encode("utf-8")
    digest_hex = record.artifact_digest.removeprefix("sha256:")
    require(
        len(canonical_bytes) == record.log_size
        and hashlib.sha256(canonical_bytes).hexdigest() == record.log_sha256
        and "##[error]" not in transcript
        and "The operation was canceled" not in transcript
        and transcript.count(f"SHA256 digest of uploaded artifact zip is {digest_hex}")
        == 1
        and transcript.count(
            f"Artifact {record.artifact_name}.zip successfully finalized. Artifact ID {record.artifact_id}"
        )
        == 1
    )
    from workos_rollout import HISTORY_START, SOURCE_ANCHOR

    capture_steps = [
        step
        for step in raw_steps
        if step.get("name") == "Qualify final cold installed-schema proof"
    ]
    publish_step = steps["Publish operational backend proof"]
    qualify_capture(
        {"history_until": record.history_until, "captured_at": record.captured_at},
        capture_steps,
        CREATED,
        publish_step["completed_at"],
    )
    require(
        owner.uncached_api(REPOSITORY, f"runs/{record.run_id}") == run
        and proof.read_original() == tag
    )
    return {
        "row": {
            "revision": REVISION,
            "source": record.source,
            "created_at": CREATED,
            "capable": True,
            "direct_sso_false": True,
        },
        "history_start": HISTORY_START,
        "source_anchor": SOURCE_ANCHOR,
        "history_until": record.history_until,
        "revision_uid": record.revision_uid,
        "provenance": {
            "origin": expected_origin,
            "revision_uid": record.revision_uid,
            "service_uid": record.service_uid,
            "captured_at": record.captured_at,
        },
    }


def load(source):
    owner = _authorities()
    proof = importlib.import_module("production_backend_successor_proof")
    control = importlib.import_module("production_backend_successor_control")
    tag = proof.read_original()
    anchor = control.record_anchor(tag)
    ports = _ports(owner)
    if anchor is None:
        origin = _healthy_origin(tag, proof, owner)
        unsafe = getattr(owner.retention, "UnsafeState", ())
        try:
            anchor = proof.load(origin["run_id"], origin["run_attempt"], **ports)
        except unsafe:
            expired = _load_expired_recorded(origin, source, tag, proof, owner, ports)
            if expired is not None:
                return expired
            raise
        require(anchor["origin"] == origin)
    origin = anchor["origin"]
    run = owner.uncached_api(REPOSITORY, f"runs/{origin['run_id']}")
    require(
        str(run.get("id")) == origin["run_id"]
        and run.get("run_attempt") == origin["run_attempt"]
        and run.get("head_sha") == origin["workflow_sha"]
    )
    importlib.import_module("production_restoration_continuation").manual(run)
    jobs = owner.uncached_api(
        REPOSITORY,
        f"runs/{origin['run_id']}/attempts/{origin['run_attempt']}/jobs?per_page=100",
    )
    selected = [
        j for j in jobs.get("jobs", []) if j.get("name") == "Deploy Production Scope"
    ]
    require(len(selected) == 1 and jobs.get("total_count") == len(jobs.get("jobs", [])))
    artifact = owner.uncached_api(REPOSITORY, f"artifacts/{origin['artifact_id']}")
    require(
        artifact.get("id") == origin["artifact_id"]
        and artifact.get("digest") == origin["artifact_digest"]
        and artifact.get("expired") is False
    )
    result = from_anchor(anchor, source, selected[0], artifact)
    require(
        owner.uncached_api(REPOSITORY, f"runs/{origin['run_id']}") == run
        and proof.read_original() == tag
    )
    return result


def validate_scope(observation, inventory, source, start, until, source_anchor):
    require(
        source is not None
        and observation["row"]
        == {
            "revision": REVISION,
            "source": source,
            "created_at": CREATED,
            "capable": True,
            "direct_sso_false": True,
        }
        and observation["row"]["capable"] is True
        and observation["row"]["direct_sso_false"] is True
        and observation["history_start"] == start
        and observation["source_anchor"] == source_anchor
        and instant(start)
        <= instant(CREATED)
        <= instant(observation["history_until"])
        <= instant(until)
        and REVISION not in inventory
    )
