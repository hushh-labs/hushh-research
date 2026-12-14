#!/usr/bin/env python3
"""Production guard-only proof: exact pre-mutation refusal qualifies; nothing else does."""

import copy
import hashlib
import importlib
import json
import sys
import unittest
from dataclasses import replace
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))

import retention_preflight_evidence as base  # noqa: E402
import retention_production_clock_evidence as clock_evidence  # noqa: E402
import retention_production_evidence as evidence  # noqa: E402
import retention_uat_guard_evidence as uat_guard  # noqa: E402

SHA = "c" * 40
STYLE_ON, STYLE_OFF = "\x1b[36;1m", "\x1b[0m"
# Real job layout: numbered steps 1-13, then post steps 24-27.
NUMBERS = (*range(1, 14), 24, 25, 26, 27)
WINDOWS = (
    ("20:30:26", "20:30:27"),
    ("20:30:27", "20:30:52"),
    ("20:30:52", "20:31:04"),
    ("20:31:04", "20:31:04"),
    ("20:31:04", "20:31:04"),
    ("20:31:04", "20:31:05"),
    ("20:31:05", "20:31:13"),
    ("20:31:13", "20:31:13"),
    ("20:31:13", "20:31:29"),
    ("20:31:29", "20:34:54"),
    ("20:34:54", "20:35:42"),
    ("20:35:42", "20:35:42"),
    ("20:35:42", "20:35:42"),
    ("20:35:42", "20:35:42"),
    ("20:35:42", "20:35:42"),
    ("20:35:42", "20:35:42"),
    ("20:35:42", "20:35:42"),
)
GUARD = "Hosted maintenance stopped: Maintenance publication proof is unavailable or invalid"


def at(clock):
    return f"2026-10-29T{clock}Z"


def fixture(*, diagnostic=GUARD, after_guard=(), glob=evidence._GLOB_CONTINUATION):
    steps = []
    for (
        number,
        name,
        (start, end),
    ) in zip(NUMBERS, evidence.STEP_NAMES, WINDOWS, strict=True):
        conclusion = (
            "failure"
            if name == evidence.PREPARE
            else "skipped"
            if name == evidence.SAVE
            else "success"
        )
        steps.append(
            {
                "name": name,
                "number": number,
                "status": "completed",
                "conclusion": conclusion,
                "started_at": at(start),
                "completed_at": at(end),
            }
        )
    run = {
        "id": 100,
        "run_attempt": 1,
        "path": base.WORKFLOW,
        "head_sha": SHA,
        "head_branch": "main",
        "event": "workflow_dispatch",
        "status": "completed",
        "conclusion": "failure",
        "repository": {"full_name": base.REPOSITORY},
        "head_repository": {"full_name": base.REPOSITORY},
    }
    job = {
        "id": 200,
        "run_id": 100,
        "run_attempt": 1,
        "head_sha": SHA,
        "head_branch": "main",
        "name": evidence.JOB,
        "status": "completed",
        "conclusion": "failure",
        "started_at": at("20:30:26"),
        "completed_at": at("20:35:46"),
        "steps": steps,
    }
    lines = [
        f"﻿{at('20:30:26.1')} Current runner version: '2.338.0'",
        f"{at('20:30:51.0')} {base._CHECKOUT_COMMAND}",
        f"{at('20:30:51.1')} {SHA}",
        f"{at('20:30:53.0')} {evidence._GLOB_HEADER}",
        *glob,
        f"{at('20:30:53.1')}   restore-cache: true",
        f"{at('20:31:29.5')} ##[group]Run set -euo pipefail",
        f"{at('20:31:29.6')} ##[endgroup]",
        f"{at('20:34:54.1')} {evidence.PREPARE_COMMAND[0]}",
        *(
            f"{at('20:34:54.1')} {STYLE_ON}{line}{STYLE_OFF}"
            for line in evidence.PREPARE_COMMAND[1:]
        ),
        f"{at('20:34:54.2')} shell: /usr/bin/bash -e {{0}}",
        f"{at('20:34:54.2')} env:",
        f"{at('20:34:54.2')}   PRIVATE_CANARY: PRIVATE_SYNTHETIC_SENTINEL",
        f"{at('20:34:54.2')}   APPLY: true",
        f"{at('20:34:54.2')}   CAPACITY_BRIDGE: false",
        f"{at('20:34:54.2')} ##[endgroup]",
        f"{at('20:35:42.4')} {diagnostic}",
        *(f"{at('20:35:42.41')} {line}" for line in after_guard),
        f"{at('20:35:42.48')} {base._EXIT}",
        f"{at('20:35:42.49')} {base.REPORT_GROUP}",
        f"{at('20:35:42.91')} Cleaning up orphan processes",
        f"{at('20:35:42.94')} {base.RUNNER_WARNING}",
    ]
    profile = evidence.SOURCE_PROFILES[1]
    blobs = {path: {"sha": sha, "size": size} for path, (sha, size) in profile.items()}
    return run, job, "\n".join(lines), blobs


def static_manual_fixture():
    run, job, log, _ = fixture(
        diagnostic="Hosted maintenance stopped: stage=publication_guard kind=safety_refusal"
    )
    sha = "212986079daab42038119fba15d6023f4ac7087c"
    run["head_sha"] = job["head_sha"] = sha
    log = log.replace(SHA, sha)
    job["name"] = "Production revision maintenance"
    for step in job["steps"][1:]:
        step["number"] += 2
    job["steps"][1:1] = [
        {"name": "Maintenance mode: " + mode, "number": number,
         "status": "completed", "conclusion": conclusion}
        for mode, number, conclusion in (
            ("inspection", 2, "skipped"), ("cleanup", 3, "success")
        )
    ]
    profile = {
        base.OWNER: ("cda6877dbbc5fd5f838e1a73ca771fcf0843b783", 96172),
        base.WORKFLOW: ("943a4ac0772fbc110baa1bbcedf3d0764d217ba3", 21387),
        evidence.PUBLICATION: ("13c9c2f6400ede6400eb5cd6637c607f14ab93de", 30462),
        "scripts/ci/retention_pass_diagnostics.py": ("855d2f936eb49d67c4f4e1c58847e0da40f183dc", 6576),
    }
    blobs = {path: {"sha": blob, "size": size} for path, (blob, size) in profile.items()}
    run.update(created_at=at("20:30:20"), actor={"id": 1, "type": "User", "login": "reviewer"},
               triggering_actor={"id": 1, "type": "User", "login": "reviewer"})
    return run, job, log, blobs


def qualify(run, job, log, blobs, environment="production", workflow=None):
    return evidence.qualify_guard_run(
        base.REPOSITORY,
        environment,
        run,
        job,
        log,
        blobs,
        workflow or blobs[base.WORKFLOW],
    )


def clock_record(run_id):
    original = clock_evidence.CLOCK_BOUND_RECORDS[run_id]
    diagnostic = sorted(evidence.DIAGNOSTICS)[0]
    clock = replace(
        original.clock,
        created_at=at("20:29:00"),
        check_completed_at=at("20:30:00"),
        wake_completed_at=at("20:30:02"),
        tick_completed_at=at("20:30:02"),
    )
    return replace(
        original,
        worker_created_at=at("20:30:03"),
        worker_job_started_at=at("20:30:26"),
        worker_job_completed_at=at("20:35:46"),
        diagnostic_sha256=hashlib.sha256(diagnostic.encode()).hexdigest(),
        clock=clock,
    )


def clock_job(record, job_id, name, step_names, started_at, completed_at):
    return {
        "id": job_id,
        "run_id": record.clock.run_id,
        "run_attempt": 1,
        "head_sha": record.clock.head_sha,
        "head_branch": "main",
        "name": name,
        "status": "completed",
        "conclusion": "success",
        "started_at": started_at,
        "completed_at": completed_at,
        "steps": [
            {
                "name": step,
                "status": "completed",
                "conclusion": "success",
                **(
                    {"completed_at": completed_at}
                    if step == "Send one capacity-maintenance-tick"
                    else {}
                ),
            }
            for step in step_names
        ],
    }


def _clock_worker_fixture(record, run_id):
    diagnostic = sorted(evidence.DIAGNOSTICS)[0]
    run, job, log, _ = fixture(diagnostic=diagnostic)
    checkout = record.worker_checkout_sha or record.worker_head_sha
    log = log.replace(f" {SHA}\n", f" {checkout}\n")
    run.update(
        id=run_id,
        run_attempt=1,
        event="repository_dispatch",
        display_title=record.worker_display_title,
        created_at=record.worker_created_at,
        actor={"login": "github-actions[bot]", "type": "Bot", "id": 41898282},
        triggering_actor={"login": "github-actions[bot]", "type": "Bot", "id": 41898282},
        head_sha=record.worker_head_sha,
    )
    job.update(
        id=record.worker_job_id,
        run_id=run_id,
        run_attempt=1,
        head_sha=record.worker_head_sha,
        started_at=record.worker_job_started_at,
        completed_at=record.worker_job_completed_at,
    )
    job["steps"] = [
        step
        for step in job["steps"]
        if step["name"] != "Post Prepare operational database verification runtime"
    ]
    skipped = {
        "Prepare operational database verification runtime",
        "Select maintenance Python runtime",
        "Install operational Cloud SQL Auth Proxy",
        "Publish operational backend reference under deployment lock",
        evidence.SAVE,
    }
    for step in job["steps"]:
        if step["name"] in skipped:
            step["conclusion"] = "skipped"
    profile = clock_evidence.CLOCK_BOUND_SOURCE_PROFILES[record.source_profile]
    blobs = {path: {"sha": sha, "size": size} for path, (sha, size) in profile.items()}
    return run, job, log, blobs


def _clock_run_fixture(record):
    clock = record.clock
    clock_run = {
        "id": clock.run_id,
        "run_attempt": 1,
        "event": clock.event,
        "display_title": clock.title,
        "path": clock_evidence.CLOCK_WORKFLOW,
        "head_branch": "main",
        "head_sha": clock.head_sha,
        "created_at": clock.created_at,
        "status": "completed",
        "conclusion": "success",
        "actor": {"login": clock.actor},
        "triggering_actor": {"login": clock.actor},
        "repository": {"full_name": base.REPOSITORY},
        "head_repository": {"full_name": base.REPOSITORY},
    }
    check = clock_job(
        record,
        clock.check_job_id,
        "Check for due maintenance without cloud credentials",
        ("Check uat", "Check production"),
        at("20:29:30"),
        clock.check_completed_at,
    )
    wake = clock_job(
        record,
        clock.wake_job_id,
        "Wake Capacity Maintenance for due work",
        ("Send one capacity-maintenance-tick",),
        at("20:30:01"),
        clock.wake_completed_at,
    )
    proof = {
        "run": clock_run,
        "check_job": check,
        "wake_job": wake,
        "workflow_blob": {
            "sha": clock_evidence.HISTORICAL_NUMBERED_CLOCK_WORKFLOW_BLOB[0],
            "size": clock_evidence.HISTORICAL_NUMBERED_CLOCK_WORKFLOW_BLOB[1],
        },
    }
    return proof


def clock_bound_fixture(run_id):
    record = clock_record(run_id)
    run, job, log, blobs = _clock_worker_fixture(record, run_id)
    return record, run, job, log, blobs, _clock_run_fixture(record)


class ProductionGuardEvidenceTest(unittest.TestCase):
    def test_exact_guard_refusal_returns_identifiers_without_private_content(self):
        for diagnostic in sorted(evidence.DIAGNOSTICS):
            with self.subTest(diagnostic=diagnostic):
                run, job, log, blobs = fixture(diagnostic=diagnostic)
                proof = qualify(run, job, log, blobs)
                self.assertEqual(
                    proof,
                    {
                        "run_id": 100,
                        "attempt": 1,
                        "job_id": 200,
                        "checkout_sha": SHA,
                        "qualification": "no_provider_mutation",
                    },
                )
                self.assertNotIn("PRIVATE", json.dumps(proof))
        run, job, log, blobs = fixture()
        earlier = {
            path: {"sha": sha, "size": size}
            for path, (sha, size) in evidence.SOURCE_PROFILES[0].items()
        }
        self.assertIsNotNone(qualify(run, job, log, earlier))

    def test_static_manual_guard_refusal_preserves_custody_and_rejects_drift(self):
        run, job, log, blobs = static_manual_fixture()
        sha = run["head_sha"]
        for profile_sha, profile in evidence.MANUAL_STATIC_SOURCE_PROFILES.items():
            profile_blobs = {
                path: {"sha": blob, "size": size}
                for path, (blob, size) in profile.items()
            }
            profile_log = log.replace(sha, profile_sha)
            command = evidence.MANUAL_STATIC_PREPARE_COMMANDS.get(profile_sha)
            if command is not None:
                following = evidence.PREPARE_COMMAND[5]
                lines = profile_log.splitlines()
                position = next(i for i, line in enumerate(lines) if following in line)
                lines.insert(position, lines[position].replace(following, command[5]))
                profile_log = "\n".join(lines)
                self.assertIsNone(
                    qualify(
                        {**run, "head_sha": profile_sha},
                        {**job, "head_sha": profile_sha},
                        log.replace(sha, profile_sha),
                        profile_blobs,
                    )
                )
            proof = qualify(
                {**run, "head_sha": profile_sha},
                {**job, "head_sha": profile_sha},
                profile_log,
                profile_blobs,
            )
            self.assertEqual(
                proof,
                {
                    "run_id": 100,
                    "attempt": 1,
                    "job_id": 200,
                    "checkout_sha": profile_sha,
                    "qualification": "no_provider_mutation",
                },
            )
        for field, value in (("actor", {"id": 1, "type": "Bot", "login": "robot"}),
                             ("created_at", at("20:40:20")), ("head_sha", "d" * 40)):
            with self.subTest(run=field):
                self.assertIsNone(qualify({**run, field: value}, job, log, blobs))
        for key in blobs:
            with self.subTest(source=key):
                changed = copy.deepcopy(blobs)
                changed[key]["sha"] = "f" * 40
                self.assertIsNone(qualify(run, job, log, changed))
        for index, field, value in ((1, "conclusion", "success"),
                                    (2, "conclusion", "skipped"),
                                    (13, "conclusion", "success"),
                                    (12, "conclusion", "cancelled"),
                                    (3, "number", True)):
            with self.subTest(step=index, field=field, value=value):
                changed = copy.deepcopy(job)
                changed["steps"][index][field] = value
                self.assertIsNone(qualify(run, changed, log, blobs))
        self.assertIsNone(qualify(run, job, log.replace("stage=publication_guard", "stage=mutation"), blobs))
        self.assertIsNone(qualify(run, job, log.replace(sha, SHA), blobs))
        self.assertIsNone(qualify(run, job, log + "\nunstamped tail", blobs))
        self.assertIsNone(qualify(run, {**job, "run_attempt": 2}, log, blobs))
        clock_bound_job = copy.deepcopy(job)
        clock_bound_job["steps"] = [
            step
            for step in clock_bound_job["steps"]
            if step["name"] != "Post Prepare operational database verification runtime"
        ]
        for step in clock_bound_job["steps"]:
            if step["name"] in {
                "Prepare operational database verification runtime",
                "Select maintenance Python runtime",
                "Install operational Cloud SQL Auth Proxy",
                "Publish operational backend reference under deployment lock",
                evidence.SAVE,
            }:
                step["conclusion"] = "skipped"
        clock_proof_line = uat_guard.PROOF_PREFIX + json.dumps(
            {
                "run_id": 99,
                "attempt": 1,
                "job_id": 98,
                "checkout_sha": sha,
                "qualification": "no_provider_mutation",
            },
            sort_keys=True,
        )
        with_clock_proof = log.replace(
            "Hosted maintenance stopped: stage=publication_guard kind=safety_refusal",
            "Hosted maintenance stopped: stage=publication_guard kind=safety_refusal\n"
            f"{at('20:35:42.41')} {clock_proof_line}",
            1,
        )
        self.assertIsNotNone(qualify(run, clock_bound_job, with_clock_proof, blobs))

    def test_manual_production_refusal_keeps_the_two_line_log_contract(self):
        fields = {
            "run_id": 99,
            "attempt": 1,
            "job_id": 98,
            "checkout_sha": SHA,
            "qualification": "no_provider_mutation",
            "clock_run_id": 97,
        }
        progress = uat_guard.PROOF_PREFIX + json.dumps(fields, sort_keys=True)
        run, job, log, blobs = fixture()
        diagnostic = GUARD
        buffered = log.replace(
            diagnostic,
            diagnostic + f"\n2026-10-29T20:35:42.41Z {progress}",
            1,
        )
        self.assertIsNone(qualify(run, job, buffered, blobs))

    def test_other_diagnostics_or_output_after_the_guard_refuse(self):
        refusals = (
            {
                "diagnostic": "Hosted maintenance stopped: live release changed during maintenance"
            },
            {
                "diagnostic": "Hosted maintenance stopped: GitHub authority lookup exceeded its bounded budget"
            },
            {"after_guard": ("Deleting revision consent-protocol-00302-fix",)},
            {"after_guard": ("checkpoint_ready=true",)},
            {"after_guard": ("##[error]Revision deletion failed",)},
        )
        for change in refusals:
            with self.subTest(change=change):
                self.assertIsNone(qualify(*fixture(**change)))

    def test_only_the_exact_setup_block_may_omit_line_stamps(self):
        run, job, log, blobs = fixture()
        self.assertIsNotNone(qualify(run, job, log, blobs))
        for glob in (
            evidence._GLOB_CONTINUATION[:-1],
            (*evidence._GLOB_CONTINUATION, "**/extra"),
        ):
            with self.subTest(glob=glob):
                self.assertIsNone(qualify(*fixture(glob=glob)))
        moved = log.replace(evidence._GLOB_HEADER, "  enable-cache: auto")
        self.assertIsNone(qualify(run, job, moved, blobs))

    def test_source_environment_attempt_and_steps_are_fail_closed(self):
        run, job, log, blobs = fixture()
        changed_owner = {**blobs, base.OWNER: {"sha": "f" * 40, "size": 1}}
        self.assertIsNone(qualify(run, job, log, changed_owner))
        self.assertIsNone(
            qualify(run, job, log, blobs, workflow={"sha": "f" * 40, "size": 1})
        )
        self.assertIsNone(qualify(run, job, log, blobs, environment="uat"))
        for key, value in (
            ("event", "repository_dispatch"),
            ("conclusion", "success"),
            ("head_branch", "dev"),
        ):
            with self.subTest(run=key):
                self.assertIsNone(qualify({**run, key: value}, job, log, blobs))
        for key, value in (
            ("head_sha", "d" * 40),
            ("run_attempt", 2),
            ("name", "UAT bounded revision cleanup"),
        ):
            with self.subTest(job=key):
                self.assertIsNone(qualify(run, {**job, key: value}, log, blobs))
        for name, conclusion in (
            (evidence.SAVE, "success"),
            (evidence.PREPARE, "success"),
            ("Publish operational backend reference under deployment lock", "skipped"),
        ):
            with self.subTest(step=name):
                altered = copy.deepcopy(job)
                altered["steps"][evidence.STEP_NAMES.index(name)]["conclusion"] = (
                    conclusion
                )
                self.assertIsNone(qualify(run, altered, log, blobs))
        self.assertIsNone(
            qualify(run, job, log.replace(f" {SHA}\n", " not-a-commit\n"), blobs)
        )


class PublicationRoutingTest(unittest.TestCase):
    def test_production_workflow_copies_clock_and_source_owners(self):
        workflow = (
            Path(__file__).resolve().parents[2]
            / ".github/workflows/deploy-production.yml"
        ).read_text()
        for module in (
            "retention_publication_source.py",
            "retention_production_clock_evidence.py",
            "retention_production_clock_records.py",
            "retention_pass_diagnostics.py",
        ):
            with self.subTest(module=module):
                self.assertEqual(workflow.count(module), 2)

    def test_production_failure_is_qualified_by_its_own_owner_at_the_actual_checkout(
        self,
    ):
        # deploy-production copies a pinned tool list onto older checkouts; the UAT
        # proof module is not in it, so production must import and qualify without it.
        with mock.patch.dict(sys.modules, {"retention_uat_guard_evidence": None}):
            sys.modules.pop("retention_publication", None)
            self._qualify_production(importlib.import_module("retention_publication"))

    def _qualify_production(self, publication, build=fixture):
        run, job, log, blobs = build()
        run.update(
            actor={"login": "ankitkumarsingh1702", "type": "User", "id": 1},
            triggering_actor={"login": "ankitkumarsingh1702", "type": "User", "id": 1},
        )
        reads = []

        def command(*args):
            path, ref = args[2].split("/contents/", 1)[1].split("?ref=", 1)
            reads.append((path, ref))
            return json.dumps(blobs[path])

        owner = mock.Mock()
        owner.api.return_value = run
        owner.command.side_effect = command
        owner.Path = Path
        owner.__file__ = str(
            Path(__file__).resolve().parent / "uat-retention-maintenance.py"
        )
        with mock.patch.object(publication, "_log", return_value=log):
            proof = publication.qualify(owner, base.REPOSITORY, "production", run, job)
        self.assertEqual(proof["qualification"], "no_provider_mutation")
        self.assertCountEqual(
            reads,
            [*((path, run["head_sha"]) for path in blobs), (base.WORKFLOW, run["head_sha"])],
        )
        self.assertIsNone(publication.qualify(owner, base.REPOSITORY, "dev", run, job))

    def test_static_manual_failure_uses_existing_attempt_and_human_origin_admission(self):
        publication = importlib.import_module("retention_publication")
        self._qualify_production(publication, static_manual_fixture)

    def test_unlisted_legacy_dispatch_without_clock_stops_before_log_reads(
        self,
    ):
        run, job, _, _ = fixture()
        profile = importlib.import_module("retention_production_profile_evidence")
        run.update(
            id=999,
            run_attempt=1,
            event="repository_dispatch",
            display_title="Capacity Maintenance",
            head_sha=profile.APPROVED_SOURCE_SHA,
            created_at=at("20:30:03"),
            actor={"login": "github-actions[bot]", "type": "Bot", "id": 41898282},
            triggering_actor={"login": "github-actions[bot]", "type": "Bot", "id": 41898282},
        )
        job.update(
            id=9990,
            run_id=run["id"],
            run_attempt=1,
            head_sha=run["head_sha"],
            name=evidence.JOB,
            started_at=at("20:30:26"),
            completed_at=at("20:35:46"),
        )
        owner = mock.Mock()
        owner.Path = Path
        owner.__file__ = str(
            Path(__file__).resolve().parent / "uat-retention-maintenance.py"
        )
        maintenance = importlib.import_module("uat-retention-maintenance")
        publication = importlib.import_module("retention_publication")
        owner.retention = maintenance.retention
        owner.SCOPED_TICK_TITLES = maintenance.SCOPED_TICK_TITLES
        owner.UNSCOPED_TICK_TITLE = publication.UNSCOPED_TICK_TITLE
        calls = []

        def api(_repository, endpoint):
            calls.append(endpoint)
            if endpoint == "runs/999/attempts/1":
                return run
            if endpoint.startswith("workflows/capacity-maintenance-clock.yml/runs?"):
                return {"workflow_runs": [], "total_count": 0}
            self.fail(f"unexpected repository dispatch authority read: {endpoint}")

        owner.api.side_effect = api
        with (
            mock.patch.object(publication, "_log") as log,
            mock.patch.object(publication, "_source") as source,
            self.assertRaises(maintenance.retention.UnsafeState),
        ):
            source.return_value = {}
            publication.qualify(owner, base.REPOSITORY, "production", run, job)

        self.assertTrue(
            any(
                endpoint.startswith("workflows/capacity-maintenance-clock.yml/runs?")
                for endpoint in calls
            )
        )
        log.assert_not_called()
        source.assert_called_once()
        owner.command.assert_not_called()


if __name__ == "__main__":
    unittest.main()
