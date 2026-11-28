"""Typed immutable cold-lease receipt decoding; no mutation or health authority."""

from __future__ import annotations

from dataclasses import dataclass
import hashlib
import json
import re
import time

import production_phone_receipt as phone
import release_artifact_receipts as receipts

retention = receipts.retention
_LOG_STYLE = re.compile(r"(?:\x1b|\^\[)\[[0-9;]*m")


def _canonical_transcript(raw: bytes) -> str:
    try:
        text = raw.decode("utf-8-sig")
    except UnicodeDecodeError as error:
        raise retention.UnsafeState(
            "Cold health lease reconciliation required: expired cold lease job transcript is invalid"
        ) from error
    return "\n".join(_LOG_STYLE.sub("", line) for line in text.splitlines())


@dataclass(frozen=True)
class ExpiredRetiredLease:
    repository: str
    run_id: int
    run_attempt: int
    head_sha: str
    created_at: str
    job_id: int
    job_name: str
    step_windows: tuple[tuple[str, str, str], ...]
    sibling_artifact_id: int
    sibling_artifact_name: str
    sibling_artifact_digest: str
    intent_artifact_id: int
    intent_artifact_digest: str
    lease_artifact_id: int
    lease_artifact_digest: str
    log_size: int
    log_sha256: str


EXPIRED_RETIRED_LEASES = {
    ("hushh-labs/hushh-research", 40884680280, 1): ExpiredRetiredLease(
        repository="hushh-labs/hushh-research",
        run_id=40884680280,
        run_attempt=1,
        head_sha="efe2989790647d163f5f68267400a00a474f387b",
        created_at="2026-10-29T13:44:16Z",
        job_id=123486786024,
        job_name="Deploy Production Scope",
        step_windows=(
            (
                "Record initial cold health-tag lease",
                "2026-10-29T14:15:11Z",
                "2026-10-29T14:15:17Z",
            ),
            (
                "Publish initial cold health-tag intent",
                "2026-10-29T14:15:17Z",
                "2026-10-29T14:15:18Z",
            ),
            (
                "Deploy backend using Cloud Build",
                "2026-10-29T14:15:18Z",
                "2026-10-29T14:32:58Z",
            ),
            (
                "Retire initial cold health-tag lease",
                "2026-10-29T14:33:25Z",
                "2026-10-29T14:33:34Z",
            ),
            (
                "Publish cold health-tag reconciliation evidence",
                "2026-10-29T14:33:34Z",
                "2026-10-29T14:33:35Z",
            ),
        ),
        sibling_artifact_id=12902794280,
        sibling_artifact_name="prod-db-governance-40884680280",
        sibling_artifact_digest="sha256:57f5774153f2e19bf876838255714571f5e6423c98877eda9a225f69a9ed7734",
        intent_artifact_id=12904885531,
        intent_artifact_digest="f9ca1f4f4741efc273cd88e5f5fcc9ac881413b8f2c494863dcae9af1e665f97",
        lease_artifact_id=12904489582,
        lease_artifact_digest="901287564a9dd196cfb79e3a00ba70c0e691738ee3c0f00c3c243b25a64b728b",
        log_size=968178,
        log_sha256="80b7ee06ffa7f8f7713100d131e834530fcd3a13d5121ec92a57a2c63580e934",
    ),
}


def _require(condition, reason):
    if not condition:
        raise retention.UnsafeState(
            f"Cold health lease reconciliation required: {reason}"
        )


def artifact(repository, attempt, result, api, timestamp, *, job, upload, name):
    lane = {"deploy_job": job, "upload_step": upload}
    started, ended = receipts._upload_window(
        result, attempt, attempt["run_attempt"], lane, timestamp
    )
    inventory = api(repository, f"runs/{attempt['id']}/artifacts?per_page=100")
    rows = inventory.get("artifacts")
    _require(
        isinstance(rows, list)
        and len(rows) <= 100
        and inventory.get("total_count") == len(rows)
        and all(isinstance(row, dict) for row in rows),
        "lease artifact inventory is incomplete",
    )
    matches = [row for row in rows if row.get("name") == name]
    _require(
        len(matches) == 1 and matches[0].get("expired") is False,
        "lease artifact is missing, expired or ambiguous",
    )
    created = receipts._artifact_created(matches[0], attempt, timestamp)
    _require(
        started.timestamp() - 5 <= created.timestamp() <= ended.timestamp() + 30,
        "lease publication is not attempt-bound",
    )
    return matches[0]


def validate(lease, attempt, *, pending=False):
    origin = {"run_id": str(attempt["id"]), "run_attempt": attempt["run_attempt"]}
    _require(
        type(lease.get("schema_version")) is int
        and lease["schema_version"] == 1
        and lease.get("kind") == "phone-cold-health-lease"
        and lease.get("project") == "hushh-pda"
        and lease.get("region") == "us-central1"
        and lease.get("service") == "consent-protocol"
        and lease.get("origin") == origin
        and type(lease["origin"].get("run_attempt")) is int
        and lease.get("workflow_sha") == attempt["head_sha"]
        and lease.get("tag") == f"phone-rollback-{attempt['id']}"
        and re.fullmatch(r"[0-9a-f]{40}", str(lease.get("source", "")))
        and re.fullmatch(
            r"gcr\.io/hushh-pda/consent-protocol@sha256:[0-9a-f]{64}",
            str(lease.get("image", "")),
        )
        and lease.get("status") == ("pending" if pending else "retired")
        and "pending_mutation" in lease
        and lease["pending_mutation"] == ("stage_cold" if pending else None)
        and isinstance(lease.get("service_uid"), str)
        and 0 < len(lease["service_uid"]) <= 256
        and all(
            re.fullmatch(r"[0-9a-f]{64}", str(lease.get(key, "")))
            for key in ("controls", "iam")
        )
        and traffic(lease)
        and (
            (pending and "revision" not in lease)
            or (
                not pending
                and "revision" in lease
                and (
                    lease["revision"] is None
                    or re.fullmatch(
                        r"consent-protocol-[a-z0-9-]+", str(lease["revision"])
                    )
                )
            )
        ),
        "lease retirement is invalid or unresolved",
    )


def traffic(lease):
    serving, traffic = lease.get("serving"), lease.get("traffic")
    if not (
        isinstance(serving, list)
        and len(serving) == 1
        and isinstance(serving[0], list)
        and len(serving[0]) == 2
        and re.fullmatch(r"consent-protocol-[a-z0-9-]+", str(serving[0][0]))
        and type(serving[0][1]) is int
        and serving[0][1] == 100
        and isinstance(traffic, list)
        and len(traffic) == 2
        and isinstance(traffic[0], list)
        and len(traffic[0]) <= 100
        and isinstance(traffic[1], str)
        and len(traffic[1]) <= 65536
    ):
        return False
    try:
        desired = json.loads(traffic[1], object_pairs_hook=phone._unique_object)
    except (TypeError, ValueError):
        return False
    return (
        isinstance(desired, list)
        and len(desired) <= 100
        and all(
            isinstance(row, dict) and row.get("tag") != lease["tag"] for row in desired
        )
        and all(
            isinstance(row, list)
            and len(row) == 3
            and re.fullmatch(r"consent-protocol-[a-z0-9-]+", str(row[0]))
            and type(row[1]) is int
            and 0 <= row[1] <= 100
            and isinstance(row[2], str)
            and len(row[2]) <= 63
            and row[2] != lease["tag"]
            for row in traffic[0]
        )
        and sorted([row[0], row[1]] for row in traffic[0] if row[1]) == serving
    )


def intent(
    repository,
    attempt,
    jobs,
    steps,
    *,
    job,
    begin,
    upload,
    deploy,
    api,
    timestamp,
    run_command,
    timeout,
):
    _require(
        all(
            steps.get(name, {}).get("status") == "completed"
            and steps[name].get("conclusion") == "success"
            for name in (begin, upload)
        ),
        "durable initial intent was not published",
    )
    selected = artifact(
        repository,
        attempt,
        jobs,
        api,
        timestamp,
        job=job,
        upload=upload,
        name=f"prod-phone-health-intent-{attempt['id']}-{attempt['run_attempt']}",
    )
    archive = receipts.immutable_archive(
        repository, selected, run_command=run_command, timeout=timeout
    )
    lease = phone._document(archive, "initial-lease.json")
    validate(lease, attempt, pending=True)
    producer = lease.get("producer")
    _require(
        isinstance(producer, dict)
        and producer.get("cloud_build_tag")
        == f"phone-cold-{attempt['id']}-{attempt['run_attempt']}"
        and producer.get("fallback_source") == lease["source"]
        and re.fullmatch(r"[0-9a-f]{40}", str(producer.get("primary_source", ""))),
        "initial producer identity is invalid",
    )
    uploaded, submitted = (
        timestamp(steps[upload].get("completed_at")),
        timestamp(steps.get(deploy, {}).get("started_at")),
    )
    _require(
        uploaded is not None and submitted is not None and uploaded <= submitted,
        "initial intent did not precede submission",
    )
    return {
        "lease": lease,
        "identity": {
            **lease["origin"],
            "workflow_sha": lease["workflow_sha"],
            "artifact_id": selected["id"],
            "artifact_digest": selected["digest"],
            "published_at": selected["created_at"],
        },
        "attempt": attempt,
        "submission": steps[deploy],
    }


def bind_final(final, original):
    validate(final, original["attempt"])
    baseline = original["lease"]
    _require(
        all(
            final.get(key) == value
            for key, value in baseline.items()
            if key not in {"status", "pending_mutation"}
        ),
        "final lease differs from its immutable intent",
    )


def verify_expired_retired(
    repository,
    attempt,
    result,
    job,
    protocol,
    *,
    api,
    timestamp,
    run_command,
    timeout,
) -> bool:
    """Admit only a recorded 30-day-expired retired cold lease via its immutable log."""
    run_id, run_attempt = attempt.get("id"), attempt.get("run_attempt")
    if type(run_id) is not int or type(run_attempt) is not int:
        return False
    record = EXPIRED_RETIRED_LEASES.get((repository, run_id, run_attempt))
    if record is None:
        return False
    intent_name = f"prod-phone-health-intent-{record.run_id}-{record.run_attempt}"
    lease_name = f"prod-phone-health-lease-{record.run_id}-{record.run_attempt}"
    inventory = api(repository, f"runs/{record.run_id}/artifacts?per_page=100")
    rows = inventory.get("artifacts")
    _require(
        isinstance(rows, list)
        and len(rows) <= 100
        and inventory.get("total_count") == len(rows)
        and all(isinstance(row, dict) for row in rows),
        "lease artifact inventory is incomplete",
    )
    intent_rows = [row for row in rows if row.get("name") == intent_name]
    lease_rows = [row for row in rows if row.get("name") == lease_name]
    if any(row.get("expired") is False for row in (*intent_rows, *lease_rows)):
        return False
    _require(
        len(intent_rows) <= 1
        and len(lease_rows) <= 1
        and all(row.get("expired") is True for row in (*intent_rows, *lease_rows)),
        "lease artifact is missing, expired or ambiguous",
    )
    raw_steps = job.get("steps")
    steps = (
        {step["name"]: step for step in raw_steps}
        if isinstance(raw_steps, list)
        and all(isinstance(step, dict) and isinstance(step.get("name"), str) for step in raw_steps)
        else {}
    )
    _require(
        protocol == "intent"
        and attempt.get("head_sha") == record.head_sha
        and attempt.get("head_branch") == "main"
        and attempt.get("path") == ".github/workflows/deploy-production.yml"
        and attempt.get("event") == "workflow_dispatch"
        and attempt.get("status") == "completed"
        and attempt.get("conclusion") == "success"
        and attempt.get("created_at") == record.created_at
        and (attempt.get("repository") or {}).get("full_name") == record.repository
        and (attempt.get("head_repository") or {}).get("full_name") == record.repository
        and type(job.get("id")) is int
        and job["id"] == record.job_id
        and type(job.get("run_id")) is int
        and job["run_id"] == record.run_id
        and type(job.get("run_attempt")) is int
        and job["run_attempt"] == record.run_attempt
        and job.get("head_sha") == record.head_sha
        and job.get("head_branch") == "main"
        and job.get("name") == record.job_name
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
        ),
        "expired cold lease origin or step chronology changed",
    )
    for step_name in (record.step_windows[1][0], record.step_windows[4][0]):
        receipts._upload_window(
            result,
            attempt,
            record.run_attempt,
            {"deploy_job": record.job_name, "upload_step": step_name},
            timestamp,
        )
    siblings = [row for row in rows if row.get("name") == record.sibling_artifact_name]
    _require(
        len(siblings) == 1
        and type(siblings[0].get("id")) is int
        and siblings[0]["id"] == record.sibling_artifact_id
        and siblings[0].get("expired") is False
        and siblings[0].get("digest") == record.sibling_artifact_digest,
        "expired cold lease sibling artifact changed",
    )
    receipts._artifact_created(siblings[0], attempt, timestamp)
    _require(timeout > 0, "authority lookup deadline exhausted")
    started_at = time.monotonic()
    help_output = run_command(
        ["gh", "api", "--help"],
        timeout=min(timeout, 5),
        text=False,
    ).stdout
    gh_args = ["gh", "api"]
    if isinstance(help_output, bytes) and b"--allow-escape-sequences" in help_output:
        gh_args.append("--allow-escape-sequences")
    gh_args.append(f"repos/{repository}/actions/jobs/{record.job_id}/logs")
    remaining = timeout - (time.monotonic() - started_at)
    _require(remaining > 0, "authority lookup deadline exhausted")
    raw = run_command(
        gh_args,
        timeout=remaining,
        text=False,
    ).stdout
    _require(
        isinstance(raw, bytes) and 0 < len(raw) <= 2 * 1024 * 1024,
        "expired cold lease job transcript changed",
    )
    transcript = _canonical_transcript(raw)
    canonical_bytes = transcript.encode("utf-8")
    _require(
        len(canonical_bytes) == record.log_size
        and hashlib.sha256(canonical_bytes).hexdigest() == record.log_sha256,
        "expired cold lease job transcript changed",
    )
    _require(
        "##[error]" not in transcript
        and "The operation was canceled" not in transcript
        and transcript.count(
            f"SHA256 digest of uploaded artifact zip is {record.intent_artifact_digest}"
        )
        == 1
        and transcript.count(
            f"Artifact {intent_name}.zip successfully finalized. Artifact ID {record.intent_artifact_id}"
        )
        == 1
        and transcript.count(
            f"SHA256 digest of uploaded artifact zip is {record.lease_artifact_digest}"
        )
        == 1
        and transcript.count(
            f"Artifact {lease_name}.zip successfully finalized. Artifact ID {record.lease_artifact_id}"
        )
        == 1,
        "expired cold lease upload finalization markers changed",
    )
    return True
