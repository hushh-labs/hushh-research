# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Preserve the last direct observation of the retired restoration backend.

Resolve the original sealed cold proof through existing operational or healthy
release owners. Later receipts carry only that original pointer, never a new
interpretation of a historical row.
"""

from __future__ import annotations

import importlib
import re
import tempfile
from pathlib import Path

from bootstrap_ports import REPOSITORY, _authorities
from restoration_workos_observation import instant, qualify_capture, require

REVISION = "consent-protocol-00309-nir"
CREATED = "2026-10-27T03:57:30.750209Z"
EXPIRED_OPERATIONAL_SOURCE = "d8a5fa4858741e611d39fd4f1f28b1ab930d057c"
EXPIRED_OPERATIONAL_HISTORY_UNTIL = "2026-10-29T14:33:35Z"
EXPIRED_OPERATIONAL_ORIGIN = {
    "artifact_digest": "sha256:59f93d6ca9c7f04c16dcb61d4270d8425055ecec7e17adcc35f2e1bb436cb66e",
    "artifact_id": 12906460842,
    "run_attempt": 1,
    "run_id": "40884680280",
    "workflow_sha": "efe2989790647d163f5f68267400a00a474f387b",
}
EXPIRED_OPERATIONAL_CARRIED = {
    "captured_at": "2026-10-29T14:36:05.585302+00:00",
    "origin": EXPIRED_OPERATIONAL_ORIGIN,
    "reused_revision_count": 1,
    "revision_uid": "2cdde8d7-00e6-477f-860b-9e0eb26e97e5",
    "service_uid": "35918680-6774-4fa5-8d01-d1f32895cc26",
}
EXPIRED_OPERATIONAL_STEPS = (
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
)
EXPIRED_OPERATIONAL_UPLOAD_DIGEST = (
    "59f93d6ca9c7f04c16dcb61d4270d8425055ecec7e17adcc35f2e1bb436cb66e"
)
EXPIRED_OPERATIONAL_ARTIFACT_CREATED = "2026-10-29T14:37:26Z"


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


def _healthy_origin_and_carried(tag, proof, owner):
    continuation = importlib.import_module("production_activation_continuation")
    healthy, _ = proof.reference.split(tag["message"], tag["commit"])
    fields = proof.reference.healthy_fields(healthy, tag["commit"])
    match = re.fullmatch(
        rf"https://github.com/{re.escape(REPOSITORY)}/actions/runs/([1-9][0-9]*)",
        fields["run"],
    )
    require(match is not None)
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
    tag_run = owner.uncached_api(REPOSITORY, f"runs/{match[1]}")
    ports = _ports(owner)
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
    carried = None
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
        carried = observed["operational_observation"]
        selected = carried["origin"]
    require(owner.uncached_api(REPOSITORY, f"runs/{match[1]}") == tag_run)
    if backend_run_id != match[1]:
        require(owner.uncached_api(REPOSITORY, f"runs/{backend_run_id}") == run)
    return selected, carried


def _healthy_origin(tag, proof, owner):
    selected, _ = _healthy_origin_and_carried(tag, proof, owner)
    return selected


def _operational_artifact_expired(owner, origin) -> bool:
    name = f"prod-phone-operational-{origin['run_id']}-{origin['run_attempt']}"
    inventory = owner.uncached_api(
        REPOSITORY, f"runs/{origin['run_id']}/artifacts?per_page=100"
    )
    rows = inventory.get("artifacts") if isinstance(inventory, dict) else None
    require(
        isinstance(rows, list)
        and len(rows) <= 100
        and inventory.get("total_count") == len(rows)
        and all(isinstance(row, dict) for row in rows)
    )
    matches = [row for row in rows if row.get("name") == name]
    if any(row.get("expired") is False for row in matches):
        return False
    require(len(matches) <= 1 and all(row.get("expired") is True for row in matches))
    return True


def _load_expired_operational(owner, proof, tag, source, origin, carried, ports):
    """Admit the 30-day-expired 40884680280 operational bundle via its sealed log and healthy carry."""
    from workos_rollout import HISTORY_START, SOURCE_ANCHOR

    leases = importlib.import_module("production_phone_lease_receipts")
    require(
        source == EXPIRED_OPERATIONAL_SOURCE
        and origin == EXPIRED_OPERATIONAL_ORIGIN
        and carried == EXPIRED_OPERATIONAL_CARRIED
    )
    record = leases.EXPIRED_RETIRED_LEASES[(REPOSITORY, 40884680280, 1)]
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
    steps = selected[0].get("steps") or []
    by_name = (
        {step.get("name"): step for step in steps}
        if isinstance(steps, list)
        and all(
            isinstance(step, dict) and isinstance(step.get("name"), str)
            for step in steps
        )
        else {}
    )
    require(
        len(by_name) == len(steps)
        and all(
            by_name.get(name, {}).get("status") == "completed"
            and by_name[name].get("conclusion") == "success"
            for name in proof.STEPS
        )
        and all(
            by_name.get(name, {}).get("started_at") == started_at
            and by_name[name].get("completed_at") == completed_at
            for name, started_at, completed_at in EXPIRED_OPERATIONAL_STEPS
        )
    )
    try:
        verified = leases.verify_expired_retired(
            REPOSITORY,
            run,
            jobs,
            selected[0],
            "intent",
            api=ports["api"],
            timestamp=ports["timestamp"],
            run_command=ports["run_command"],
            timeout=ports["timeout"],
        )
    except owner.retention.UnsafeState as error:
        raise ValueError("workos_historical_observation_unqualified") from error
    require(verified is True)
    help_output = ports["run_command"](
        ["gh", "api", "--help"],
        timeout=min(ports["timeout"], 5),
        text=False,
    ).stdout
    gh_args = ["gh", "api"]
    if isinstance(help_output, bytes) and b"--allow-escape-sequences" in help_output:
        gh_args.append("--allow-escape-sequences")
    gh_args.append(f"repos/{REPOSITORY}/actions/jobs/{record.job_id}/logs")
    raw = ports["run_command"](gh_args, timeout=ports["timeout"], text=False).stdout
    require(isinstance(raw, bytes) and 0 < len(raw) <= 2 * 1024 * 1024)
    transcript = leases._canonical_transcript(raw)
    name = f"prod-phone-operational-{origin['run_id']}-{origin['run_attempt']}"
    require(
        transcript.count(
            f"SHA256 digest of uploaded artifact zip is {EXPIRED_OPERATIONAL_UPLOAD_DIGEST}"
        )
        == 1
        and transcript.count(
            f"Artifact {name}.zip successfully finalized. Artifact ID {origin['artifact_id']}"
        )
        == 1
    )
    schema_steps = [
        s for s in steps if s.get("name") == "Qualify final cold installed-schema proof"
    ]
    qualify_capture(
        {
            "history_until": EXPIRED_OPERATIONAL_HISTORY_UNTIL,
            "captured_at": EXPIRED_OPERATIONAL_CARRIED["captured_at"],
        },
        schema_steps,
        CREATED,
        EXPIRED_OPERATIONAL_ARTIFACT_CREATED,
    )
    require(
        owner.uncached_api(REPOSITORY, f"runs/{origin['run_id']}") == run
        and proof.read_original() == tag
    )
    return {
        "row": {
            "revision": REVISION,
            "source": source,
            "created_at": CREATED,
            "capable": True,
            "direct_sso_false": True,
        },
        "history_start": HISTORY_START,
        "source_anchor": SOURCE_ANCHOR,
        "history_until": EXPIRED_OPERATIONAL_HISTORY_UNTIL,
        "revision_uid": EXPIRED_OPERATIONAL_CARRIED["revision_uid"],
        "provenance": {
            "origin": dict(EXPIRED_OPERATIONAL_ORIGIN),
            "revision_uid": EXPIRED_OPERATIONAL_CARRIED["revision_uid"],
            "service_uid": EXPIRED_OPERATIONAL_CARRIED["service_uid"],
            "captured_at": EXPIRED_OPERATIONAL_CARRIED["captured_at"],
        },
    }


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


def load(source):
    owner = _authorities()
    proof = importlib.import_module("production_backend_successor_proof")
    control = importlib.import_module("production_backend_successor_control")
    tag = proof.read_original()
    anchor = control.record_anchor(tag)
    ports = _ports(owner)
    if anchor is None:
        origin, carried = _healthy_origin_and_carried(tag, proof, owner)
        if origin == EXPIRED_OPERATIONAL_ORIGIN and _operational_artifact_expired(
            owner, origin
        ):
            return _load_expired_operational(
                owner, proof, tag, source, origin, carried, ports
            )
        anchor = proof.load(origin["run_id"], origin["run_attempt"], **ports)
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
