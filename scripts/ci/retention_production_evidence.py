"""Qualify one production checkpoint-guard refusal as pre-mutation, without authority.

Under the reviewed maintenance owner, an --apply pass calls
assert_checkpoint_publication before restore_state or any provider mutation, and
both accepted diagnostics are raised only through that guard. A complete raw job
transcript whose prepare step ends with exactly one of them therefore proves only
that this attempt left revision-cleanup custody unchanged. The earlier operational
reference step keeps its own intent artifact and idempotent tag readback. Nothing
here grants cleanup, tag, traffic or reconciliation authority; older custody is
still walked, and unknown evidence remains a refusal.
"""

from __future__ import annotations

import hashlib
import re
from datetime import timedelta
from typing import Any

import retention_preflight_evidence as base

ENVIRONMENT = "production"
JOB = "Production bounded revision cleanup"
PREPARE = "Prepare or finish eligible production revision cleanup"
SAVE = "Save production cleanup checkpoint"
REPORT = "Report cleanup independently of release health"
PUBLICATION = "scripts/ci/retention_publication.py"
SOURCE_PATHS = (base.OWNER, base.WORKFLOW, PUBLICATION)
STEP_NAMES = (
    "Set up job",
    base._CHECKOUT,
    "Prepare operational database verification runtime",
    "Select maintenance Python runtime",
    "Install operational Cloud SQL Auth Proxy",
    "Start the five-minute cleanup budget",
    "Recheck due source under the deployment lock",
    "Authenticate to production",
    "Set up Cloud SDK",
    "Publish operational backend reference under deployment lock",
    PREPARE,
    SAVE,
    REPORT,
    "Post Authenticate to production",
    "Post Prepare operational database verification runtime",
    "Post Checkout mutation tooling and rollback history",
    "Complete job",
)
PREPARE_COMMAND = (
    "##[group]Run set -euo pipefail",
    "set -euo pipefail",
    "flags=()",
    'if [ "$APPLY" = true ]; then flags=(--apply); fi',
    'if [[ "$CAPACITY_BRIDGE" = true ]]; then flags+=(--production-capacity-bridge); fi',
    'if [[ "$GITHUB_EVENT_NAME" = workflow_dispatch ]]; then flags+=(--force-inspection); fi',
    "python3 scripts/ci/uat-retention-maintenance.py --environment production \\",
    '  --release-run-id "$RELEASE_RUN_ID" \\',
    '  --qualified-cold-checkpoint-run-id "$COLD_CHECKPOINT_RUN_ID" \\',
    '  --operational-backend-proof-run-id "$OPERATIONAL_RUN_ID" \\',
    '  --operational-backend-proof-attempt "$OPERATIONAL_ATTEMPT" \\',
    '  --staged-worker-run-id "$STAGED_WORKER_RUN_ID" \\',
    '  --state-dir "$RUNNER_TEMP/production-retention-state" "${flags[@]}"',
)
DIAGNOSTICS = frozenset(
    {
        "Hosted maintenance stopped: Maintenance publication proof is unavailable or invalid",
        "Hosted maintenance stopped: Maintenance exited without publishing its checkpoint; "
        "operator reconciliation required",
    }
)
# Verified with git rev-parse <commit>:<path> and git cat-file -s. The first profile is
# Main 50e52f99, the checkout of failed attempt 40949492997/1; the second differs only
# by this change's publication body. In both, --apply reaches these diagnostics only
# through assert_checkpoint_publication before restore_state or a provider mutation.
SOURCE_PROFILES = (
    {
        base.OWNER: ("e52212d40ae42212e810b7bc252bdb2c54d4c6f9", 87062),
        base.WORKFLOW: ("3c4df8484f6acaa0347b5f0c00a3fded55014e06", 20480),
        PUBLICATION: ("a972715ad36cb57e87f70c5dfff7bbf7d075e4b1", 16835),
    },
    {
        base.OWNER: ("e52212d40ae42212e810b7bc252bdb2c54d4c6f9", 87062),
        base.WORKFLOW: ("3c4df8484f6acaa0347b5f0c00a3fded55014e06", 20480),
        PUBLICATION: ("700c61e5abf510451f84ead3c74f09a0d087e5eb", 17407),
    },
)

# Reviewed Main212986: the static manual controller refuses publication before
# restoring cleanup state or touching provider resources. Its separate earlier
# operational-reference step retains its own immutable intent and tag readback.
# This is historical absence-of-cleanup evidence, never current release authority.
MANUAL_STATIC_SOURCE_SHA = "212986079daab42038119fba15d6023f4ac7087c"
MANUAL_STATIC_SOURCE_PROFILE = {
    base.OWNER: ("cda6877dbbc5fd5f838e1a73ca771fcf0843b783", 96172),
    base.WORKFLOW: ("943a4ac0772fbc110baa1bbcedf3d0764d217ba3", 21387),
    PUBLICATION: ("13c9c2f6400ede6400eb5cd6637c607f14ab93de", 30462),
    "scripts/ci/retention_pass_diagnostics.py": ("855d2f936eb49d67c4f4e1c58847e0da40f183dc", 6576),
}
MANUAL_STATIC_SOURCE_PROFILES = {
    MANUAL_STATIC_SOURCE_SHA: MANUAL_STATIC_SOURCE_PROFILE,
    # Main c9029800 (failed attempt 43889925748/1): same static manual guard
    # refusing at stage=publication_guard before restore_state or provider access.
    "c902980098072633483305631271bbd084641689": {
        base.OWNER: ("22da863c84a521ff38edef8f83c630f3dd44a2d9", 97467),
        base.WORKFLOW: ("943a4ac0772fbc110baa1bbcedf3d0764d217ba3", 21387),
        PUBLICATION: ("ef6ba0e9048f0be6fcd434f5c8168c68ed50f311", 30879),
        "scripts/ci/retention_pass_diagnostics.py": ("855d2f936eb49d67c4f4e1c58847e0da40f183dc", 6576),
    },
    # Main ab0ef1a7 (failed attempt 43901186548/1): same static manual guard
    # refusing at stage=publication_guard before restore_state or provider access.
    "ab0ef1a7170693366d62dab640d479a66b799b07": {
        base.OWNER: ("22da863c84a521ff38edef8f83c630f3dd44a2d9", 97467),
        base.WORKFLOW: ("943a4ac0772fbc110baa1bbcedf3d0764d217ba3", 21387),
        PUBLICATION: ("aa583855b133bdd83089efdfd3a1f515951c4f20", 30966),
        "scripts/ci/retention_pass_diagnostics.py": ("855d2f936eb49d67c4f4e1c58847e0da40f183dc", 6576),
    },
    # Main c0684364 (failed attempt 47945652223/1): same static manual guard
    # refusing at stage=publication_guard before restore_state or provider access,
    # matching reviewed immutable four-blob tuple 1c5e37c2b0.
    "c0684364f59f1d7424ba0f570dbf46a59795a896": {
        base.OWNER: ("95a69b4401789bcceb216dafc046bde4be4528e5", 100893),
        base.WORKFLOW: ("d3f33618aa93361afea1cf99dadd8717ef263cd3", 22339),
        PUBLICATION: ("e747e1a3a2adcfb651eefe06679481770ffd48d7", 34465),
        "scripts/ci/retention_pass_diagnostics.py": ("86ffd27e4c189c63ec493a662b9e843b815996ed", 6608),
    },
}
RESTORE_TEMPLATE_PREPARE_COMMAND = (
    *PREPARE_COMMAND[:5],
    'if [[ "${RESTORE_SERVING_TEMPLATE:-}" = true ]]; then flags+=(--restore-serving-template); fi',
    *PREPARE_COMMAND[5:],
)
MANUAL_STATIC_PREPARE_COMMANDS = {
    "c0684364f59f1d7424ba0f570dbf46a59795a896": RESTORE_TEMPLATE_PREPARE_COMMAND,
}

# GitHub prints this setup action input's multi-line default without line stamps.
# Only this exact block, directly after its exact header, inherits that header's
# stamp; every other unstamped line still refuses, and all content is still scanned.
_GLOB_HEADER = "  cache-dependency-glob: **/*requirements*.txt"
_GLOB_CONTINUATION = (
    "**/*requirements*.in",
    "**/*constraints*.txt",
    "**/*constraints*.in",
    "**/pyproject.toml",
    "**/uv.lock",
    "**/*.py.lock",
    "",
)


def _normalized(log):
    if not isinstance(log, str) or not log:
        return None
    try:
        if len(log.encode("utf-8")) > base.MAX_LOG_BYTES:
            return None
    except UnicodeError:
        return None
    lines, output, index = log.removeprefix("﻿").splitlines(), [], 0
    while index < len(lines):
        stamp, separator, body = lines[index].partition(" ")
        if not separator or base._stamp(stamp) is None:
            return None
        output.append(lines[index])
        index += 1
        block = tuple(lines[index : index + len(_GLOB_CONTINUATION)])
        if base._STYLE.sub("", body) == _GLOB_HEADER and block == _GLOB_CONTINUATION:
            output.extend(f"{stamp} {value}" for value in block)
            index += len(block)
    return "\n".join(output)


def _raw_rows(log, job):
    normalized = _normalized(log)
    return None if normalized is None else base._raw_rows(normalized, job)


def _steps_match(job: dict[str, Any], *, clock_bound: bool = False) -> bool:
    steps = job.get("steps")
    if clock_bound:
        from retention_production_clock_evidence import CLOCK_BOUND_STEP_NAMES

        names = CLOCK_BOUND_STEP_NAMES
    else:
        names = STEP_NAMES
    if not isinstance(steps, list) or len(steps) != len(names):
        return False
    numbers = []
    for step, name in zip(steps, names, strict=True):
        conclusion = (
            {
                "Prepare operational database verification runtime": "skipped",
                "Select maintenance Python runtime": "skipped",
                "Install operational Cloud SQL Auth Proxy": "skipped",
                "Publish operational backend reference under deployment lock": "skipped",
                PREPARE: "failure",
                SAVE: "skipped",
            }.get(name, "success")
            if clock_bound
            else "failure"
            if name == PREPARE
            else "skipped"
            if name == SAVE
            else "success"
        )
        if (
            not isinstance(step, dict)
            or step.get("name") != name
            or step.get("status") != "completed"
            or step.get("conclusion") != conclusion
            or type(step.get("number")) is not int
            or step["number"] < 1
        ):
            return False
        numbers.append(step["number"])
    return numbers == sorted(set(numbers))


def _step(job: dict[str, Any], name: str) -> dict[str, Any]:
    matches = [step for step in job["steps"] if step.get("name") == name]
    return matches[0] if len(matches) == 1 else {}


def _full_name(run: dict[str, Any], key: str) -> str | None:
    repository = run.get(key) if isinstance(run, dict) else None
    return repository.get("full_name") if isinstance(repository, dict) else None


def actual_checkout(
    log: str, job: dict[str, Any], *, clock_bound: bool = False
) -> str | None:
    """Extract only a complete finalized transcript's exact checkout command result."""
    rows = _raw_rows(log, job)
    if rows is None or not _steps_match(job, clock_bound=clock_bound):
        return None
    checkout = base._step_rows(rows, _step(job, base._CHECKOUT))
    commands = [i for i, body in enumerate(checkout) if body == base._CHECKOUT_COMMAND]
    if len(commands) != 1 or commands[0] + 1 >= len(checkout):
        return None
    sha = checkout[commands[0] + 1]
    return sha if re.fullmatch(r"[0-9a-f]{40}", sha) else None


def _prepare_segment(rows, job):
    prepare, report = _step(job, PREPARE), _step(job, REPORT)
    begin, finish = (base._stamp(prepare.get(key)) for key in ("started_at", "completed_at"))
    start, end = (base._stamp(report.get(key)) for key in ("started_at", "completed_at"))
    markers = [(index, at) for index, (at, body) in enumerate(rows) if body == base.REPORT_GROUP]
    if not (
        begin
        and finish
        and begin <= finish
        and start
        and end
        and start <= end
        and len(markers) == 1
        and start <= markers[0][1] < end + timedelta(seconds=1)
    ):
        return []
    segment = [(at, body) for at, body in rows[: markers[0][0]] if at >= begin]
    if not all(at < finish + timedelta(seconds=1) for at, _ in segment):
        return []
    return [body for _, body in segment]


def _guard_failure(
    rows,
    job,
    *,
    expected_diagnostic_sha256=None,
    clock_bound=False,
    allow_clock_records=False,
    prepare_command=PREPARE_COMMAND,
) -> bool:
    if type(allow_clock_records) is not bool or (allow_clock_records and not clock_bound):
        return False
    if not _steps_match(job, clock_bound=clock_bound):
        return False
    prepare = _prepare_segment(rows, job)
    width = len(prepare_command)
    positions = [
        index
        for index in range(len(prepare))
        if tuple(prepare[index : index + width]) == prepare_command
    ]
    if len(positions) != 1 or prepare.count("  APPLY: true") != 1:
        return False
    grouped = prepare[positions[0] :]
    if grouped.count("##[endgroup]") != 1:
        return False
    tail = grouped[grouped.index("##[endgroup]") + 1 :]
    diagnostics = [
        body for _, body in rows if body.startswith("Hosted maintenance stopped:")
    ]
    errors = [body for _, body in rows if "##[error]" in body]
    if clock_bound:
        from retention_uat_guard_evidence import (
            MAX_PROOF_RECORDS,
            _proof_record,
        )

        if (
            not isinstance(expected_diagnostic_sha256, str)
            or re.fullmatch(r"[0-9a-f]{64}", expected_diagnostic_sha256) is None
            or not 2 <= len(tail) <= MAX_PROOF_RECORDS + 2
            or tail[-1] != base._EXIT
        ):
            return False
        stops = [
            body
            for body in tail[:-1]
            if not allow_clock_records
            or not _proof_record(body, allow_clock_records=True)
        ]
        if len(stops) != 1:
            return False
        diagnostic = stops[0]
        return (
            hashlib.sha256(diagnostic.encode("utf-8")).hexdigest()
            == expected_diagnostic_sha256
            and diagnostics == [diagnostic]
            and errors == [base._EXIT]
        )

    diagnostic_matches = len(tail) == 2 and tail[0] in DIAGNOSTICS
    if expected_diagnostic_sha256 is not None and len(tail) == 2:
        diagnostic_matches = (
            hashlib.sha256(tail[0].encode("utf-8")).hexdigest()
            == expected_diagnostic_sha256
        )
    return (
        len(tail) == 2
        and diagnostic_matches
        and tail[1] == base._EXIT
        and diagnostics == [tail[0]]
        and errors == [base._EXIT]
    )


def _reviewed(source_blobs, workflow_blob) -> bool:
    for profile in SOURCE_PROFILES:
        expected = {
            path: {"sha": sha, "size": size} for path, (sha, size) in profile.items()
        }
        if source_blobs == expected and workflow_blob == expected[base.WORKFLOW]:
            return True
    return False


def qualify_guard_run(
    repository,
    environment,
    run,
    job,
    log,
    source_blobs,
    workflow_blob,
    clock_proof=None,
):
    """Qualify a reviewed manual refusal; clock events use their exact owner."""
    if isinstance(run, dict) and run.get("event") == "repository_dispatch":
        from retention_production_clock_evidence import (
            qualify_guard_run as qualify_clock,
        )

        return qualify_clock(
            repository,
            environment,
            run,
            job,
            log,
            source_blobs,
            workflow_blob,
            clock_proof=clock_proof,
        )
    if not isinstance(run, dict) or not isinstance(job, dict):
        return None
    static = job.get("name") == "Production revision maintenance"
    if static:
        from retention_production_profile_evidence import _static_cleanup_view
        from release_acceptance_provenance import historical_human_dispatch

        if (not historical_human_dispatch(run) or type(job.get("run_id")) is not int):
            return None
        created, started, completed = (
            base._stamp(run.get("created_at")), base._stamp(job.get("started_at")),
            base._stamp(job.get("completed_at")),
        )
        if not (created and started and completed and created <= started <= completed):
            return None
        job = _static_cleanup_view(job, manual=True)
        if job is None:
            return None
    reviewed = _reviewed(source_blobs, workflow_blob)
    if static:
        profile = MANUAL_STATIC_SOURCE_PROFILES.get(str(run.get("head_sha", "")))
        expected = (
            {path: {"sha": sha, "size": size} for path, (sha, size) in profile.items()}
            if profile is not None
            else None
        )
        reviewed = expected is not None and source_blobs == expected and workflow_blob == expected[base.WORKFLOW]
    common = (
        repository == base.REPOSITORY
        and environment == ENVIRONMENT
        and run.get("event") == "workflow_dispatch"
        and run.get("status") == "completed"
        and run.get("conclusion") == "failure"
        and run.get("path") == base.WORKFLOW
        and run.get("head_branch") == "main"
        and re.fullmatch(r"[0-9a-f]{40}", str(run.get("head_sha", "")))
        and all(
            type(value) is int and value > 0
            for value in (run.get("id"), run.get("run_attempt"), job.get("id"))
        )
        and run["run_attempt"] <= 10
        and all(
            _full_name(run, key) == repository
            for key in ("repository", "head_repository")
        )
    )
    clock_bound_manual = static and not _steps_match(job)
    if (
        not common
        or not reviewed
        or not _steps_match(job, clock_bound=clock_bound_manual)
    ):
        return None
    if not (
        job.get("name") == JOB
        and job.get("status") == "completed"
        and job.get("conclusion") == "failure"
        and job.get("head_branch") == "main"
        and job.get("run_id") == run["id"]
        and type(job.get("run_attempt")) is int
        and job.get("run_attempt") == run["run_attempt"]
        and job.get("head_sha") == run["head_sha"]
    ):
        return None
    rows = _raw_rows(log, job)
    checkout = actual_checkout(log, job, clock_bound=clock_bound_manual)
    diagnostic_hash = (
        "92a62086059b8a9de7bcc8ef9a6bace61a84731476492166f64be4189e855313"
        if static else None
    )
    if (rows is None or checkout is None
            or (static and (checkout != run["head_sha"] or checkout not in MANUAL_STATIC_SOURCE_PROFILES))
            or not _guard_failure(
                rows,
                job,
                expected_diagnostic_sha256=diagnostic_hash,
                clock_bound=clock_bound_manual,
                allow_clock_records=clock_bound_manual,
                prepare_command=MANUAL_STATIC_PREPARE_COMMANDS.get(
                    checkout, PREPARE_COMMAND
                ),
            )):
        return None
    return {
        "run_id": run["id"],
        "attempt": run["run_attempt"],
        "job_id": job["id"],
        "checkout_sha": checkout,
        "qualification": "no_provider_mutation",
    }
