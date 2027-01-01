"""Qualify an exact, immutable production source-profile history row."""

from __future__ import annotations

import contextvars
import json
import re
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from datetime import timedelta
from functools import lru_cache
from urllib.parse import urlencode

import retention_preflight_evidence as base
import retention_production_clock_records as records
import retention_production_evidence as production
import retention_publication_source as publication_source

APPROVED_SOURCE_SHA = "8053f691444593c83aa7e01cab2d88727820287b"
# This reviewed contract reaches publication admission before provider mutation.
# Compare its actual blobs, not a mutable Main ref or an invented historical profile.
STATIC_GUARD_SOURCE = "b31636cee1f7281688d58b54e0445ddf717e825e"
# The reviewed activation/worker readers changed the owner tuple, while
# publication admission still precedes every provider mutation.
STATIC_GUARD_SOURCES = (
    STATIC_GUARD_SOURCE,
    "619e37615f35d11b79909420f23cf0d5a75b679b",
    "ab0ef1a7170693366d62dab640d479a66b799b07",
    # The history-partition and serving-template readers still admit publication
    # before provider work; qualify only this immutable four-blob source tuple.
    "b1d5470f175876aaf349fb43aaecad99dc923150",
    # The retired standalone Drive worker NOT_FOUND reader (9236487d3f) still
    # admits publication before restore_state or any provider mutation; qualify
    # only this immutable four-blob source tuple.
    "1c5e37c2b0f649e9858b4b59479b274090bcfd33",
    # Preserving the active dark-stage tag during retention passes (9194104246)
    # still admits publication before restore_state or any provider mutation;
    # qualify only this immutable four-blob source tuple.
    "9194104246e90869623d85041a932c64aa55b575",
    # Excluding the held-fence reconciliation job during read-only verification
    # (4e204c312d) still admits publication before restore_state or any provider
    # mutation; qualify only this immutable four-blob source tuple.
    "4e204c312db4615e2dfce2e4c1c6e7417f4acf5b",
    # The current pass diagnostics reader still admits publication before
    # restore_state or any provider mutation; qualify only this immutable
    # four-blob source tuple.
    "311040c110ff0c07261f0d9e1e1efb08199015a0",
)
STATIC_GUARD_PATHS = (*production.SOURCE_PATHS, records.PASS_DIAGNOSTICS)
_RESTORE_TEMPLATE_PREPARE_COMMAND = production.RESTORE_TEMPLATE_PREPARE_COMMAND
STATIC_GUARD_PREPARE_COMMANDS = {
    "b1d5470f175876aaf349fb43aaecad99dc923150": _RESTORE_TEMPLATE_PREPARE_COMMAND,
    "1c5e37c2b0f649e9858b4b59479b274090bcfd33": _RESTORE_TEMPLATE_PREPARE_COMMAND,
    "9194104246e90869623d85041a932c64aa55b575": _RESTORE_TEMPLATE_PREPARE_COMMAND,
    "4e204c312db4615e2dfce2e4c1c6e7417f4acf5b": _RESTORE_TEMPLATE_PREPARE_COMMAND,
    "311040c110ff0c07261f0d9e1e1efb08199015a0": _RESTORE_TEMPLATE_PREPARE_COMMAND,
}
# Reviewed queued repository_dispatch ticks that waited behind a production
# deployment lock and checked out a forward Main descendant once the lock
# cleared. Both commits' ancestry and immutable four-blob guard tuples are
# independently verified before qualifying as no_provider_mutation.
STATIC_GUARD_QUEUED_CHECKOUTS = {
    47707070054: (
        "4d053629a092de32c83bc9f7b83bd9143c1e473b",
        "3a8475e7e1c07b067ea64f295f389b8f8ae614e4",
    ),
    48837698042: (
        "59bb34e617e1d96d32519dea806883b388c5654d",
        "af687a1f2fcec5ae8c4af8f9a74b28cffc88c19d",
    ),
}
PROFILE_TEMPLATE_SOURCE = "publication-84b"
PROFILE_NAME = "publication-aec6-blobless-v2"
PROFILE_TEMPLATE_RUN_ID = 41489711406
MAX_CLOCK_RUNS = 100
_CLOCK_READERS = 3
COMPARE_PAGE_SIZE = 1
# GitHub's REST /compare endpoint caps total_commits at 10,000 while ahead_by
# keeps the true commit distance and merge_base_commit remains exact.
GITHUB_COMPARE_TOTAL_COMMITS_CAP = 10_000
MAX_LOOKBACK = timedelta(hours=3)
CHECK_NAME = "Check for due maintenance without cloud credentials"
WAKE_NAME = "Wake Capacity Maintenance for due work"
REARM_NAME = "Re-arm the clock after its wait"
EXPECTED_CLOCK_JOBS = frozenset({CHECK_NAME, WAKE_NAME, REARM_NAME})
WORKER_TITLES = frozenset(
    {"Capacity Maintenance", "Capacity Maintenance tick (production)"}
)
_RUN_FIELDS = (
    "id",
    "run_attempt",
    "event",
    "path",
    "head_branch",
    "head_sha",
    "created_at",
    "status",
    "conclusion",
    "display_title",
    "actor",
    "triggering_actor",
    "repository",
    "head_repository",
)


def _require(owner, condition, message):
    if not condition:
        raise owner.retention.UnsafeState(message)


def _positive_int(value):
    return type(value) is int and value > 0


def _login(run, key):
    actor = run.get(key) if isinstance(run, dict) else None
    return actor.get("login") if isinstance(actor, dict) else None


def _trusted_repo_pair(run, repository):
    return all(
        isinstance(run.get(key), dict)
        and run[key].get("full_name") == repository
        for key in ("repository", "head_repository")
    )


def _valid_sha(value):
    return isinstance(value, str) and re.fullmatch(r"[0-9a-f]{40}", value) is not None


@lru_cache(maxsize=256)
def _is_ancestor(owner, repository, ancestor, descendant):
    """Prove ancestry from exact merge-base metadata, not a truncated commit list."""
    _require(
        owner,
        repository == base.REPOSITORY
        and _valid_sha(ancestor)
        and _valid_sha(descendant),
        "production source ancestry identity is invalid",
    )
    if ancestor == descendant:
        return True
    response = owner.command(
        "gh",
        "api",
        f"repos/{repository}/compare/{ancestor}...{descendant}?per_page={COMPARE_PAGE_SIZE}",
        "--jq",
        "{status,ahead_by,behind_by,total_commits,base_sha:.base_commit.sha,merge_base_sha:.merge_base_commit.sha}",
    )
    try:
        result = json.loads(response)
    except (TypeError, ValueError):
        raise owner.retention.UnsafeState(
            "production source ancestry evidence is invalid"
        ) from None
    status = result.get("status") if isinstance(result, dict) else None
    ahead = result.get("ahead_by") if isinstance(result, dict) else None
    behind = result.get("behind_by") if isinstance(result, dict) else None
    total = result.get("total_commits") if isinstance(result, dict) else None
    _require(
        owner,
        status == "ahead"
        and type(ahead) is int
        and 0 < ahead < 2**63
        and type(behind) is int
        and behind == 0
        and type(total) is int
        and (
            total == ahead
            or (
                ahead > GITHUB_COMPARE_TOTAL_COMMITS_CAP
                and total == GITHUB_COMPARE_TOTAL_COMMITS_CAP
            )
        )
        and result.get("base_sha") == ancestor
        and result.get("merge_base_sha") == ancestor,
        "production source ancestry is not bounded and exact",
    )
    return True


def _run_matches(summary, attempt):
    # GitHub's run list and attempt endpoint can differ by one second for the
    # same first attempt (observed on 41537628196). Keep identity/source exact;
    # admit only that bounded timestamp representation difference.
    created = base._stamp(summary.get("created_at"))
    attempted = base._stamp(attempt.get("created_at")) if isinstance(attempt, dict) else None
    return bool(
        isinstance(attempt, dict)
        and all(summary.get(key) == attempt.get(key) for key in _RUN_FIELDS if key != "created_at")
        and created is not None and attempted is not None
        and timedelta(0) <= attempted - created <= timedelta(seconds=2)
        and _positive_int(summary.get("id"))
        and _positive_int(attempt.get("id"))
        and type(summary.get("run_attempt")) is int
        and type(attempt.get("run_attempt")) is int
    )


def _worker_is_exact(owner, repository, run, job):
    from retention_production_clock_evidence import settled_production_failure

    exact = bool(
        repository == base.REPOSITORY
        and isinstance(run, dict)
        and isinstance(job, dict)
        and _positive_int(run.get("id"))
        and type(run.get("run_attempt")) is int
        and run.get("run_attempt") == 1
        and run.get("event") == "repository_dispatch"
        and run.get("path") == base.WORKFLOW
        and run.get("head_branch") == "main"
        and _valid_sha(run.get("head_sha"))
        and settled_production_failure(run, job)
        and run.get("display_title") in WORKER_TITLES
        and _login(run, "actor") == "github-actions[bot]"
        and _login(run, "triggering_actor") == "github-actions[bot]"
        and _trusted_repo_pair(run, repository)
        and _positive_int(job.get("id"))
        and type(job.get("run_id")) is int
        and job.get("run_id") == run.get("id")
        and type(job.get("run_attempt")) is int
        and job.get("run_attempt") == 1
        and job.get("head_sha") == run.get("head_sha")
        and job.get("head_branch") == "main"
        and job.get("name") == production.JOB
        and job.get("status") == "completed"
        and job.get("conclusion") == "failure"
        and base._stamp(run.get("created_at")) is not None
        and base._stamp(job.get("started_at")) is not None
        and base._stamp(job.get("completed_at")) is not None
    )
    return exact and _is_ancestor(owner, repository, APPROVED_SOURCE_SHA, run["head_sha"])


def _inventory(owner, repository, worker_run):
    created = base._stamp(worker_run.get("created_at"))
    _require(owner, created is not None, "maintenance worker timestamp is invalid")
    cutoff = (created - MAX_LOOKBACK).isoformat(timespec="seconds").replace(
        "+00:00", "Z"
    )
    query = urlencode(
        {
            "branch": "main",
            "event": "repository_dispatch",
            "created": f">={cutoff}",
            "per_page": MAX_CLOCK_RUNS,
        }
    )
    result = owner.api(
        repository, f"workflows/capacity-maintenance-clock.yml/runs?{query}"
    )
    rows = result.get("workflow_runs") if isinstance(result, dict) else None
    total = result.get("total_count") if isinstance(result, dict) else None
    _require(
        owner,
        isinstance(rows, list)
        and type(total) is int
        and total == len(rows)
        and len(rows) <= MAX_CLOCK_RUNS
        and all(isinstance(row, dict) for row in rows),
        "capacity clock run inventory is incomplete",
    )
    return rows, created


def _clock_rows(owner, repository, summary):
    run_id = summary.get("id")
    _require(owner, _positive_int(run_id), "capacity clock run identity is invalid")
    attempt = owner.api(repository, f"runs/{run_id}/attempts/1")
    _require(
        owner,
        _run_matches(summary, attempt),
        "capacity clock run changed during evidence lookup",
    )
    result = owner.api(repository, f"runs/{run_id}/jobs?filter=latest&per_page=100")
    rows = result.get("jobs") if isinstance(result, dict) else None
    total = result.get("total_count") if isinstance(result, dict) else None
    _require(
        owner,
        isinstance(rows, list)
        and type(total) is int
        and total == len(rows)
        and len(rows) <= 100
        and all(isinstance(row, dict) for row in rows),
        "capacity clock job inventory is incomplete",
    )
    return attempt, rows


def _clock_rows_parallel(owner, repository, summaries):
    if not summaries:
        return []
    with ThreadPoolExecutor(max_workers=min(_CLOCK_READERS, len(summaries))) as executor:
        reads = [
            executor.submit(
                contextvars.copy_context().run,
                _clock_rows,
                owner,
                repository,
                summary,
            )
            for summary in summaries
        ]
        return [read.result() for read in reads]


def _profile_template(owner):
    template = records.CLOCK_BOUND_RECORDS.get(PROFILE_TEMPLATE_RUN_ID)
    _require(
        owner,
        template is not None
        and template.worker_head_sha == APPROVED_SOURCE_SHA
        and template.source_profile == PROFILE_TEMPLATE_SOURCE
        and template.wake_overlap_seconds == 0,
        "approved production source profile is unavailable",
    )
    return template


def _dynamic_record(owner, template, worker, job, clock_run, check, wake):
    from retention_production_clock_records import ClockEvidence

    tick = _named_step(wake, "Send one capacity-maintenance-tick")
    _require(
        owner,
        _positive_int(clock_run.get("id"))
        and all(
            isinstance(clock_run.get(key), str)
            for key in ("event", "display_title", "head_sha", "created_at")
        )
        and _positive_int(check.get("id"))
        and _positive_int(wake.get("id"))
        and all(
            isinstance(job.get(key), str)
            for job in (check, wake)
            for key in ("completed_at",)
        )
        and isinstance(tick.get("completed_at"), str),
        "capacity clock timestamps or IDs are incomplete",
    )
    clock = ClockEvidence(
        run_id=clock_run["id"],
        event=clock_run["event"],
        title=clock_run["display_title"],
        actor=_login(clock_run, "actor"),
        head_sha=clock_run["head_sha"],
        created_at=clock_run["created_at"],
        check_job_id=check["id"],
        check_completed_at=check["completed_at"],
        wake_job_id=wake["id"],
        wake_completed_at=wake["completed_at"],
        tick_completed_at=tick["completed_at"],
    )
    return replace(
        template,
        worker_head_sha=worker["head_sha"],
        worker_created_at=worker["created_at"],
        worker_job_id=job["id"],
        worker_job_started_at=job["started_at"],
        worker_job_completed_at=job["completed_at"],
        worker_checkout_sha=worker["head_sha"],
        worker_display_title=worker["display_title"],
        wake_overlap_seconds=0,
        clock=clock,
    )


def _named_step(job, name):
    rows = job.get("steps") if isinstance(job, dict) else None
    if not isinstance(rows, list):
        return {}
    matches = [row for row in rows if isinstance(row, dict) and row.get("name") == name]
    return matches[0] if len(matches) == 1 else {}


def _source_profile_paths(owner):
    profiles = records.CLOCK_BOUND_SOURCE_PROFILES
    families = records.CLOCK_BOUND_SOURCE_PROFILE_CLOCK_FAMILIES
    _require(
        owner,
        bool(profiles) and set(profiles) == set(families),
        "registered production source profiles have incomplete clock-family bindings",
    )
    core = frozenset(production.SOURCE_PATHS)
    permitted = core | {records.PASS_DIAGNOSTICS}
    _require(
        owner,
        all(core <= set(profile) <= permitted for profile in profiles.values()),
        "registered production source profiles have inconsistent source paths",
    )
    return tuple(sorted(core))


def _clock_source_profile(owner, title, source_metadata):
    """Select one exact source tuple bound to the authored clock workflow family."""
    import retention_production_clock_evidence as clock_evidence

    expected_clock_blob = clock_evidence._clock_workflow_blob_for_title(title)
    _require(
        owner,
        expected_clock_blob is not None
        and isinstance(source_metadata, dict)
        and source_metadata.get(clock_evidence.CLOCK_WORKFLOW)
        in [
            {"sha": sha, "size": size}
            for sha, size in clock_evidence._clock_workflow_blobs_for_title(title)
        ],
        "capacity clock title or workflow source is unapproved",
    )
    if expected_clock_blob == clock_evidence.CURRENT_CLOCK_WORKFLOW_BLOB:
        expected_family = records.CLOCK_FAMILY_CURRENT_STATIC
    elif expected_clock_blob == clock_evidence.HISTORICAL_NUMBERED_CLOCK_WORKFLOW_BLOB:
        expected_family = records.CLOCK_FAMILY_HISTORICAL_NUMBERED
    else:
        _require(owner, False, "capacity clock workflow family is unapproved")
        raise AssertionError("unreachable")

    profiles = records.CLOCK_BOUND_SOURCE_PROFILES
    families = records.CLOCK_BOUND_SOURCE_PROFILE_CLOCK_FAMILIES
    _source_profile_paths(owner)
    matches = []
    for name, profile in profiles.items():
        if families[name] != expected_family:
            continue
        actual_sources = {path: source_metadata.get(path) for path in profile}
        expected_sources = {
            path: {"sha": sha, "size": size} for path, (sha, size) in profile.items()
        }
        if actual_sources == expected_sources:
            matches.append(name)
    _require(
        owner,
        len(matches) == 1,
        "capacity clock source tuple has no unique approved profile for its workflow family",
    )
    return matches[0]


def _job_names(owner, jobs):
    names = [job.get("name") for job in jobs]
    _require(
        owner,
        all(isinstance(name, str) for name in names) and len(set(names)) == len(names),
        "capacity clock jobs are ambiguous",
    )
    return set(names)


def _clock_candidates(owner, repository, worker_run, worker_job):
    import retention_production_clock_evidence as clock_evidence

    rows, worker_created = _inventory(owner, repository, worker_run)
    eligible = []
    for summary in rows:
        _require(
            owner,
            summary.get("path") == clock_evidence.CLOCK_WORKFLOW
            and summary.get("event") == "repository_dispatch"
            and summary.get("head_branch") == "main"
            and _trusted_repo_pair(summary, repository)
            and base._stamp(summary.get("created_at")) is not None,
            "capacity clock inventory contains an unknown run",
        )
        created = base._stamp(summary["created_at"])
        if created <= worker_created:
            eligible.append(summary)

    clock_rows = _clock_rows_parallel(owner, repository, eligible)
    candidates = []
    for summary, (attempt, jobs) in zip(eligible, clock_rows, strict=True):
        names = _job_names(owner, jobs)
        if not {CHECK_NAME, WAKE_NAME} <= names:
            continue
        check_rows = [job for job in jobs if job.get("name") == CHECK_NAME]
        wake_rows = [job for job in jobs if job.get("name") == WAKE_NAME]
        _require(
            owner,
            len(check_rows) == len(wake_rows) == 1,
            "capacity clock check or wake job is ambiguous",
        )
        check, wake = check_rows[0], wake_rows[0]
        record = _dynamic_record(
            owner, _profile_template(owner), worker_run, worker_job, attempt, check, wake
        )
        adjacent = clock_evidence._dispatch_timing_matches(record, worker_run, check, wake)
        if adjacent:
            candidates.append((summary, attempt, jobs, check, wake, record))
    _require(owner, len(candidates) == 1, "capacity clock cause is missing or ambiguous")
    return candidates[0]


def _clock_proof(owner, repository, worker_run, candidate):
    import retention_production_clock_evidence as clock_evidence

    summary, attempt, jobs, check, wake, record = candidate
    _require(
        owner,
        _job_names(owner, jobs) == EXPECTED_CLOCK_JOBS,
        "capacity clock job inventory changed",
    )
    clock_title = attempt.get("display_title")
    expected_clock_blob = clock_evidence._clock_workflow_blob_for_title(clock_title)
    _require(
        owner,
        attempt.get("run_attempt") == 1
        and _valid_sha(attempt.get("head_sha"))
        and _login(attempt, "actor") == "github-actions[bot]"
        and _login(attempt, "triggering_actor") == "github-actions[bot]"
        and expected_clock_blob is not None,
        "capacity clock source or identity is unapproved",
    )
    clock_head = attempt["head_sha"]
    _is_ancestor(owner, repository, clock_head, worker_run["head_sha"])
    _profile_template(owner)
    source_paths = (*_source_profile_paths(owner), clock_evidence.CLOCK_WORKFLOW)
    source_metadata = publication_source.read_source(
        owner, repository, clock_head, source_paths
    )
    core_paths = _source_profile_paths(owner)
    dependencies = set()
    for profile in records.CLOCK_BOUND_SOURCE_PROFILES.values():
        if all(
            source_metadata.get(path)
            == {"sha": profile[path][0], "size": profile[path][1]}
            for path in core_paths
        ):
            dependencies.update(set(profile) - set(core_paths))
    if dependencies:
        source_metadata.update(
            publication_source.read_source(
                owner, repository, clock_head, tuple(sorted(dependencies))
            )
        )
    source_profile = _clock_source_profile(owner, clock_title, source_metadata)
    record = replace(record, source_profile=source_profile)
    expected_sources = records.CLOCK_BOUND_SOURCE_PROFILES[source_profile]
    actual_sources = {path: source_metadata[path] for path in expected_sources}
    workflow_blob = source_metadata[clock_evidence.CLOCK_WORKFLOW]
    proof = {
        "run": attempt,
        "check_job": check,
        "wake_job": wake,
        "workflow_blob": workflow_blob,
    }
    _require(
        owner,
        actual_sources
        == {
            path: {"sha": sha, "size": size}
            for path, (sha, size) in expected_sources.items()
        }
        and workflow_blob
        in [
            {"sha": sha, "size": size}
            for sha, size in clock_evidence._clock_workflow_blobs_for_title(clock_title)
        ]
        and clock_evidence._clock_proof_matches(record, worker_run, proof),
        "capacity clock proof is incomplete or unapproved",
    )
    return record, proof


def _static_cleanup_view(job, *, manual=False):
    """Adapt only the exact authored labels for existing pure transcript checks."""
    from retention_production_clock_evidence import CLOCK_BOUND_STEP_NAMES

    steps = job.get("steps")
    modes = ("Maintenance mode: inspection", "Maintenance mode: cleanup")
    candidates = (
        ((production.STEP_NAMES, False), (CLOCK_BOUND_STEP_NAMES, True))
        if manual
        else ((CLOCK_BOUND_STEP_NAMES, True),)
    )
    if not isinstance(steps, list) or any(not isinstance(step, dict) for step in steps):
        return None
    for expected, clock_bound in candidates:
        names = (expected[0], *modes, *expected[1:])
        if len(steps) != len(names):
            continue
        numbers = [step.get("number") for step in steps]
        if (
            tuple(step.get("name") for step in steps) != names
            or any(type(number) is not int or number < 1 for number in numbers)
            or numbers != sorted(set(numbers))
            or any(steps[i].get("status") != "completed" for i in (1, 2))
            or [steps[i].get("conclusion") for i in (1, 2)] != ["skipped", "success"]
        ):
            continue
        view = {**job, "name": production.JOB, "steps": [steps[0], *steps[3:]]}
        if production._steps_match(view, clock_bound=clock_bound):
            return view
    return None


def qualify_source_refusal(
    owner, repository, run, job, *, log_reader, source_reader, workflow_path
):
    """Prove only absence of mutation; clock timing is not execution authority.

    A reviewed worker that stopped in publication admission, skipped every
    mutation preparation step and never saved a checkpoint cannot have mutated
    providers. Do not infer a successful dispatch, usable checkpoint or cleanup.
    """
    original_job = job
    static = isinstance(job, dict) and job.get("name") == "Production revision maintenance"
    if static:
        job = _static_cleanup_view(job)
        if job is None:
            return None
    if not _worker_is_exact(owner, repository, run, job):
        return None
    current_profiles = {
        name: records.CLOCK_BOUND_SOURCE_PROFILES[name]
        for name in (
            "publication-pass-diagnostics-v3",
            "publication-pass-diagnostics-v4",
        )
    }
    if static:
        current_profiles = {}
        for reference in STATIC_GUARD_SOURCES:
            approved = source_reader(owner, repository, reference, STATIC_GUARD_PATHS)
            _require(owner, isinstance(approved, dict) and set(approved) == set(STATIC_GUARD_PATHS),
                     "reviewed static guard source is incomplete")
            current_profiles[reference] = {
                path: (blob["sha"], blob["size"]) for path, blob in approved.items()
            }
    head_sha = run["head_sha"]
    core = source_reader(owner, repository, head_sha, production.SOURCE_PATHS)
    _require(
        owner, isinstance(core, dict), "production refusal source evidence is invalid"
    )
    candidates = {
        name: profile
        for name, profile in current_profiles.items()
        if all(
            core.get(path) == {"sha": profile[path][0], "size": profile[path][1]}
            for path in production.SOURCE_PATHS
        )
    }
    if not candidates:
        return None
    paths = tuple(next(iter(candidates.values())))
    blobs = source_reader(owner, repository, head_sha, paths)
    matches = [
        name
        for name, profile in candidates.items()
        if blobs
        == {path: {"sha": sha, "size": size} for path, (sha, size) in profile.items()}
    ]
    _require(owner, len(matches) == 1, "production refusal source tuple is unapproved")
    workflow_blob = json.loads(
        owner.command(
            "gh",
            "api",
            f"repos/{repository}/contents/{workflow_path}?ref={head_sha}",
            "--jq",
            "{sha,size}",
        )
    )
    log = log_reader(owner, original_job)
    actual = production.actual_checkout(log, job, clock_bound=True)
    if not _valid_sha(actual):
        return None
    if actual != head_sha:
        if (
            not static
            or STATIC_GUARD_QUEUED_CHECKOUTS.get(run["id"]) != (head_sha, actual)
            or not _is_ancestor(owner, repository, head_sha, actual)
        ):
            return None
        actual_blobs = source_reader(owner, repository, actual, paths)
        if actual_blobs != blobs:
            return None
    rows = production._raw_rows(log, job)
    if (
        workflow_blob != blobs[base.WORKFLOW]
        or rows is None
        or not production._guard_failure(
            rows,
            job,
            clock_bound=True,
            allow_clock_records=True,
            expected_diagnostic_sha256="92a62086059b8a9de7bcc8ef9a6bace61a84731476492166f64be4189e855313",
            prepare_command=STATIC_GUARD_PREPARE_COMMANDS.get(
                matches[0], production.PREPARE_COMMAND
            ),
        )
    ):
        return None
    created, started, completed = (
        base._stamp(run["created_at"]),
        base._stamp(job["started_at"]),
        base._stamp(job["completed_at"]),
    )
    if not created <= started <= completed:
        return None
    return {
        "run_id": run["id"],
        "attempt": run["run_attempt"],
        "job_id": job["id"],
        "checkout_sha": actual,
        "qualification": "no_provider_mutation",
    }


def discover_record(owner, repository, worker_run, worker_job):
    """Build evidence for an approved source profile at a bounded Main descendant."""
    _require(
        owner,
        _worker_is_exact(owner, repository, worker_run, worker_job),
        "production source profile is not approved",
    )
    candidate = _clock_candidates(owner, repository, worker_run, worker_job)
    return _clock_proof(owner, repository, worker_run, candidate)
