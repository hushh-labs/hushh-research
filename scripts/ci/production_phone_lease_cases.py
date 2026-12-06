"""Cold-route mutation admission cases composed into the owning receipt suite."""

import copy
from dataclasses import replace
import hashlib
import subprocess
from pathlib import Path
import threading
import tempfile
import time
from unittest import mock

import production_phone_lease as lease
import production_phone_lease_receipts as lease_documents
from production_phone_receipt_fixtures import (
    LeaseFixture,
    historical_restoration_source,
)


class ProductionPhoneLeaseCases:
    def lease_check(self, case):
        case.pack()
        return lease.assert_reconciled(
            self.repo,
            api=case.api,
            governed=self.maintenance.governed_dispatch,
            timestamp=self.maintenance._github_timestamp,
            source_command=case.source,
            run_command=case.fetch,
        )

    def lease_defect(self, case, defect):
        if defect == "older_pending":
            case.documents[1].update(status="pending", pending_mutation="stage_cold")
        elif defect == "older_pending_after_skipped":
            self.lease_defect(case, "older_pending")
            case.jobs[(300, 2)]["jobs"][0]["steps"][0]["conclusion"] = "skipped"
        elif defect in {"begin", "deploy", "cleanup", "upload"}:
            number = {"begin": 0, "deploy": 1, "cleanup": 2, "upload": 3}[defect]
            case.jobs[(300, 2)]["jobs"][0]["steps"][number]["conclusion"] = "failure"
        elif defect == "missing_publication":
            case.artifacts.pop()
        elif defect == "ambiguous_publication":
            case.artifacts.append(copy.deepcopy(case.artifacts[-1]))
        elif defect == "expired":
            case.artifacts[-1]["expired"] = True
        elif defect == "origin":
            case.artifacts[-1]["workflow_run"]["head_sha"] = "f" * 40
        elif defect == "window":
            case.artifacts[-1]["created_at"] = "2026-10-20T01:00:00Z"
        elif defect == "attempt":
            case.documents[2]["origin"]["run_attempt"] = 1
        elif defect == "workflow_sha":
            case.documents[2]["workflow_sha"] = "f" * 40
        elif defect == "pending_mutation":
            case.documents[2]["pending_mutation"] = "remove_tag"
        elif defect == "actor":
            case.runs[0]["actor"] = {"login": "unapproved"}
        elif defect == "job_attempt":
            case.jobs[(300, 2)]["jobs"][0]["run_attempt"] = 1
        elif defect == "missing_job":
            case.jobs[(300, 2)] = {"total_count": 0, "jobs": []}
        elif defect == "partial_jobs":
            case.jobs[(300, 2)]["total_count"] = 2
        elif defect == "missing_step":
            case.jobs[(300, 2)]["jobs"][0]["steps"].pop(0)
        elif defect == "static_identity":
            case.documents[2]["project"] = "hushh-pda-uat"
        elif defect == "serving":
            case.documents[2]["serving"][0][1] = True
        elif defect == "traffic":
            case.documents[2]["traffic"][0][0][2] = "phone-rollback-300"

    def lease_with_parallel_history(self, case):
        base = next(run for run in case.runs if run["id"] == 300)
        base_attempt = case.attempts[(300, 1)]
        base_jobs = case.jobs[(300, 1)]
        for run_id, created_at in (
            (400, "2026-10-21T03:02:00Z"),
            (500, "2026-10-21T03:03:00Z"),
        ):
            run = {**copy.deepcopy(base), "id": run_id, "run_attempt": 1}
            run["created_at"] = created_at
            run["updated_at"] = created_at
            attempt = {
                **copy.deepcopy(base_attempt),
                "id": run_id,
                "run_attempt": 1,
                "created_at": created_at,
                "updated_at": created_at,
            }
            jobs = copy.deepcopy(base_jobs)
            for index, job in enumerate(jobs["jobs"]):
                job.update(
                    id=run_id * 10 + index,
                    run_id=run_id,
                    run_attempt=1,
                    head_sha=run["head_sha"],
                    status="completed",
                    conclusion="skipped",
                    steps=[],
                )
            case.runs.insert(0, run)
            case.attempts[(run_id, 1)] = attempt
            case.jobs[(run_id, 1)] = jobs
            case.total_count += 1
        return case

    def test_cold_lease_requires_every_attempt_publication_before_admission(self):
        self.setUp()
        case = LeaseFixture(self)
        self.assertIsNone(self.lease_check(case))
        self.assertIn("runs/300/attempts/1/jobs?per_page=100", case.calls)
        self.assertTrue(any(args[1] == "log" for args in case.source_calls))
        for defect in (
            "older_pending",
            "older_pending_after_skipped",
            "begin",
            "deploy",
            "cleanup",
            "upload",
            "missing_publication",
            "ambiguous_publication",
            "expired",
            "origin",
            "window",
            "attempt",
            "workflow_sha",
            "pending_mutation",
            "actor",
            "job_attempt",
            "missing_job",
            "partial_jobs",
            "missing_step",
            "static_identity",
            "serving",
            "traffic",
        ):
            with self.subTest(defect=defect):
                case = LeaseFixture(self)
                self.lease_defect(case, defect)
                with self.assertRaises(lease.retention.UnsafeState):
                    self.lease_check(case)

    def test_cold_lease_boundary_refuses_uncertain_source_history_or_pagination(self):
        self.setUp()
        for defect in (
            "source",
            "reverted",
            "partial",
            "chronology",
            "protocol",
            "no_boundary",
        ):
            case = LeaseFixture(self)
            if defect == "source":
                case.source_error = True
            elif defect == "reverted":
                case.reverted = True
            elif defect == "partial":
                case.total_count = 3
            elif defect == "chronology":
                case.runs[1]["created_at"] = "2026-10-22T03:00:00Z"
            elif defect == "protocol":
                case.sources[case.runs[0]["head_sha"]] = lease.MARKER.encode()
            elif defect == "no_boundary":
                case.runs.pop()
                case.total_count = 1
            with (
                self.subTest(defect=defect),
                self.assertRaises(lease.retention.UnsafeState),
            ):
                self.lease_check(case)

    def test_cold_lease_refresh_cannot_hide_an_attempt_change(self):
        self.setUp()
        case = LeaseFixture(self)
        original = case.api

        def changed(repository, endpoint):
            result = original(repository, endpoint)
            if endpoint.endswith("?exclude_pull_requests=true"):
                return {**result, "run_attempt": 3}
            return result

        case.api = changed
        with self.assertRaisesRegex(lease.retention.UnsafeState, "attempt changed"):
            self.lease_check(case)

    def test_cold_lease_reads_history_in_parallel_but_surfaces_errors_in_order(self):
        self.setUp()
        case = self.lease_with_parallel_history(LeaseFixture(self))
        original = lease._attempt
        active = 0
        maximum = 0
        completed = []
        lock = threading.Lock()

        def attempt(repository, run, number, api, workflow):
            nonlocal active, maximum
            run_id = run["id"]
            with lock:
                active += 1
                maximum = max(maximum, active)
            try:
                time.sleep({500: 0.04, 400: 0.03, 300: 0.005}[run_id])
                if run_id in {400, 300}:
                    raise lease.retention.UnsafeState(f"ordered failure {run_id}")
                return original(repository, run, number, api, workflow)
            finally:
                with lock:
                    active -= 1
                    completed.append(run_id)

        with mock.patch.object(lease, "_attempt", side_effect=attempt):
            with self.assertRaisesRegex(lease.retention.UnsafeState, "ordered failure 400"):
                self.lease_check(case)
        self.assertEqual(maximum, 3)
        self.assertEqual(set(completed), {500, 400, 300})

    def test_cold_lease_failure_joins_other_history_reads(self):
        self.setUp()
        case = self.lease_with_parallel_history(LeaseFixture(self))
        original = lease._attempt
        slow_started = threading.Event()
        release_slow = threading.Event()
        failed_400 = threading.Event()
        completed = []
        errors = []

        def attempt(repository, run, number, api, workflow):
            run_id = run["id"]
            try:
                if run_id == 300:
                    slow_started.set()
                    release_slow.wait(timeout=2)
                    raise lease.retention.UnsafeState("slow failure 300")
                if run_id == 400:
                    if not slow_started.wait(timeout=5):
                        raise AssertionError("slow read never started")
                    failed_400.set()
                    raise lease.retention.UnsafeState("ordered failure 400")
                return original(repository, run, number, api, workflow)
            finally:
                completed.append(run_id)

        def reconcile():
            try:
                self.lease_check(case)
            except BaseException as error:  # surfaced in the test thread
                errors.append(error)

        with mock.patch.object(lease, "_attempt", side_effect=attempt):
            worker = threading.Thread(target=reconcile)
            worker.start()
            try:
                self.assertTrue(slow_started.wait(timeout=1))
                self.assertTrue(failed_400.wait(timeout=1))
                self.assertTrue(worker.is_alive())
            finally:
                release_slow.set()
                worker.join(timeout=2)
        self.assertFalse(worker.is_alive())
        self.assertEqual(len(errors), 1)
        self.assertRegex(str(errors[0]), "ordered failure 400")
        self.assertEqual(set(completed), {500, 400, 300})

    def test_fresh_maintenance_directory_still_fences_unresolved_cold_lease(self):
        self.setUp()
        case = LeaseFixture(self)
        self.lease_defect(case, "older_pending_after_skipped")
        case.pack()
        with (
            tempfile.TemporaryDirectory() as temporary,
            mock.patch.object(self.maintenance, "api", side_effect=case.api),
            mock.patch.object(self.maintenance, "restore_state") as restore,
            mock.patch.object(
                self.maintenance,
                "find_release",
                side_effect=AssertionError("lease cannot grant health"),
            ),
            mock.patch.object(
                lease,
                "run_path",
                return_value={"run": lambda args, **kwargs: case.source(args)},
            ),
            mock.patch.object(lease.retention, "run_command", side_effect=case.fetch),
            self.assertRaises(lease.retention.UnsafeState),
        ):
            self.maintenance.assert_no_pending_mutations(
                self.repo, Path(temporary), "production"
            )
        restore.assert_not_called()

    def test_pre_protocol_production_boundary_keeps_existing_admission(self):
        self.setUp()
        case = LeaseFixture(self)
        case.runs = case.runs[1:]
        case.total_count = 1
        self.assertIsNone(self.lease_check(case))
        self.assertFalse(
            any(
                "/attempts/" in endpoint or "/artifacts" in endpoint
                for endpoint in case.calls
            )
        )

    def test_only_exact_active_guard_can_omit_future_steps_and_prior_attempt_still_fences(
        self,
    ):
        self.setUp()
        case = LeaseFixture(self)
        environment = case.active_guard()
        with mock.patch.dict("os.environ", environment):
            self.assertIsNone(self.lease_check(case))
            self.assertIn("runs/300/attempts/1/jobs?per_page=100", case.calls)
            self.lease_defect(case, "older_pending")
            with self.assertRaises(lease.retention.UnsafeState):
                self.lease_check(case)
        for defect in (*environment, "guard"):
            case = LeaseFixture(self)
            changed = case.active_guard()
            if defect == "guard":
                case.jobs[(300, 2)]["jobs"][0]["steps"][0]["status"] = "completed"
            else:
                changed[defect] = "other"
            with (
                self.subTest(defect=defect),
                mock.patch.dict("os.environ", changed),
                self.assertRaises(lease.retention.UnsafeState),
            ):
                self.lease_check(case)


class ProductionPhoneSkippedLeaseCases:
    def restoration_lease(self, conclusion="success", *, active=False):
        case = LeaseFixture(self)
        case.intent_protocol()
        text = case.sources[case.runs[0]["head_sha"]]
        case.sources.update({"origin/main": text, "e" * 40: text})
        job = case.jobs[(300, 2)]["jobs"][0]
        case.artifacts = [item for item in case.artifacts if item["id"] in {901, 1901}]
        admission = {
            "name": lease.RESTORATION_ADMIT,
            "status": "completed",
            "conclusion": "success",
        }
        if active:
            environment = case.active_guard()
            environment.update(
                GITHUB_JOB=lease.RESTORATION_JOB, GITHUB_SHA=case.runs[0]["head_sha"]
            )
            job["steps"].insert(0, admission)
        else:
            environment = {"GITHUB_SHA": "e" * 40}
            case.runs[0]["conclusion"] = conclusion
            case.attempts[(300, 2)]["conclusion"] = conclusion
            job.update(
                conclusion=conclusion,
                steps=[
                    admission,
                    {
                        "name": "Verify unchanged restoration serving pair",
                        "status": "completed",
                        "conclusion": conclusion,
                    },
                ],
            )
        return case, environment

    def phone_activation_lease(self, conclusion="failure", *, active=False):
        case, environment = self.restoration_lease(conclusion, active=active)
        jobs = case.jobs[(300, 2)]["jobs"]
        jobs[1].update({**copy.deepcopy(jobs[0]),
                        "name": lease.nonproducer.PRODUCTION_JOB_NAMES["complete-phone-activation"]})
        jobs[1]["steps"][0]["name"] = lease.nonproducer.PHONE_ADMISSION_STEP
        jobs[0].update(status="completed", conclusion="skipped", steps=[])
        if active:
            environment["GITHUB_JOB"] = "complete-phone-activation"
        return case, environment

    def test_phone_activation_has_no_cold_lease_but_preserves_older_custody(self):
        self.setUp()
        for conclusion in ("success", "failure", "cancelled", None):
            with self.subTest(conclusion=conclusion):
                case, environment = self.phone_activation_lease(conclusion, active=conclusion is None)
                with mock.patch.dict("os.environ", environment):
                    self.assertIsNone(self.lease_check(case))
                    self.lease_defect(case, "older_pending")
                    with self.assertRaises(lease.retention.UnsafeState):
                        self.lease_check(case)

    def test_phone_activation_cannot_hide_a_producer_or_foreign_guard(self):
        self.setUp()
        for defect in ("source", "exclusion", "ordinary", "wrong_admission", "marker", "admission", "sha", "extra_active", "sibling"):
            with self.subTest(defect=defect):
                case, environment = self.phone_activation_lease(active=defect not in {"ordinary", "wrong_admission"})
                jobs = case.jobs[(300, 2)]["jobs"]
                job = jobs[1]
                sha = case.runs[0]["head_sha"]
                if defect == "source":
                    case.sources[sha] = case.sources[sha].replace(b"Require qualified activation continuation", b"Changed activation authority")
                elif defect == "exclusion":
                    case.sources[sha] = case.sources[sha].replace(b" && inputs.phone_phase != 'activate'", b"", 1)
                elif defect == "ordinary":
                    jobs[0].update({**copy.deepcopy(job), "name": "Deploy Production Scope"})
                    job.update(status="completed", conclusion="skipped", steps=[])
                elif defect == "marker":
                    job["steps"].append({"name": lease.BEGIN, "status": "completed", "conclusion": "skipped"})
                elif defect == "wrong_admission":
                    job["steps"][0]["name"] = lease.RESTORATION_ADMIT
                elif defect == "admission":
                    job["steps"][0]["conclusion"] = "skipped"
                elif defect == "sha":
                    environment["GITHUB_SHA"] = "f" * 40
                    case.sources["f" * 40] = case.sources[sha]
                elif defect == "extra_active":
                    job["steps"].append({"name": "Unexpected work", "status": "in_progress", "conclusion": None})
                else:
                    jobs[0].update(status="in_progress", conclusion=None, steps=[{"name": lease.GUARD, "status": "in_progress", "conclusion": None}])
                with mock.patch.dict("os.environ", environment), self.assertRaises(lease.retention.UnsafeState):
                    self.lease_check(case)

    def test_restoration_nonproducer_keeps_current_metadata_and_every_older_lease(self):
        self.setUp()
        for conclusion, admission, historical in (
            ("success", "success", False),
            ("failure", "failure", False),
            ("cancelled", "cancelled", False),
            ("cancelled", "skipped", False),
            (None, "success", False),
            ("success", "success", True),
        ):
            case, environment = self.restoration_lease(
                conclusion, active=conclusion is None
            )
            restoration_job_index = 0
            if historical:
                from production_phone_job_name_cases import legacy_workflow

                legacy = legacy_workflow().encode()
                case.sources["e" * 40] = legacy
                case.sources["origin/main"] = legacy
                case.sources[case.runs[0]["head_sha"]] = historical_restoration_source(
                    legacy
                )
                case.use_legacy_job_names()
                jobs = case.jobs[(300, 2)]["jobs"]
                restoration = jobs[2]
                restoration.update(
                    name="Deploy Production Scope",
                    status=jobs[0]["status"],
                    conclusion=jobs[0]["conclusion"],
                    steps=copy.deepcopy(jobs[0]["steps"]),
                )
                jobs[0].update(
                    name=lease.nonproducer.LEGACY_PRODUCTION_JOB_EXPRESSIONS["deploy"],
                    status="completed",
                    conclusion="skipped",
                    steps=[],
                )
                restoration_job_index = 2
            case.jobs[(300, 2)]["jobs"][restoration_job_index]["steps"][0][
                "conclusion"
            ] = admission
            with (
                self.subTest(conclusion=conclusion, historical=historical),
                mock.patch.dict("os.environ", environment),
            ):
                # Preserved release tools may run over a historical application checkout.
                with (
                    tempfile.TemporaryDirectory() as directory,
                    mock.patch.object(lease.phone, "ROOT", Path(directory)),
                ):
                    self.assertIsNone(self.lease_check(case))
                self.assertIn("runs/300/attempts/1/jobs?per_page=100", case.calls)
                self.lease_defect(case, "older_pending")
                with self.assertRaises(lease.retention.UnsafeState):
                    self.lease_check(case)

    def test_restoration_refuses_source_changes_or_ambiguous_producers(self):
        self.setUp()
        for defect in (
            "source",
            "exclusion",
            "marker",
            "admission",
            "foreign_job",
            "job",
            "ordinary_job",
            "sha",
            "guard",
            "empty_steps",
            "cold_source",
            "historical_source",
            "historical_exclusion",
            "historical_producer",
        ):
            case, environment = self.restoration_lease(
                active=defect in {"job", "ordinary_job", "sha", "guard", "admission"}
            )
            job = case.jobs[(300, 2)]["jobs"][0]
            source = case.sources["e" * 40]
            if defect.startswith("historical_"):
                source = historical_restoration_source(source)
                defect = defect.removeprefix("historical_")
            if defect == "source":
                case.sources[case.runs[0]["head_sha"]] = source.replace(
                    b"--fence-required false", b"--fence-required true"
                )
            elif defect == "exclusion":
                case.sources[case.runs[0]["head_sha"]] = source.replace(
                    b" && inputs.restoration_activation_run_id == ''", b"", 1
                )
            elif defect == "producer":
                case.sources[case.runs[0]["head_sha"]] = source.replace(
                    b"Admit manual restoration verification only",
                    b"Admit manual restoration verification only\n        # gcloud run deploy",
                )
            elif defect == "marker":
                job["steps"].append(
                    {
                        "name": lease.INTENT,
                        "status": "completed",
                        "conclusion": "success",
                    }
                )
            elif defect == "admission":
                job["steps"][0]["conclusion"] = "skipped"
            elif defect == "cold_source":
                text = case.sources["e" * 40].replace(
                    b"Admit manual restoration verification only",
                    b"Admit manual restoration verification only\n        # gcloud builds submit",
                    1,
                )
                case.sources.update({"e" * 40: text, case.runs[0]["head_sha"]: text})
            elif defect == "empty_steps":
                job["steps"] = []
            elif defect == "foreign_job":
                job["run_attempt"] = 1
            elif defect in {"job", "ordinary_job", "sha"}:
                key = "GITHUB_SHA" if defect == "sha" else "GITHUB_JOB"
                environment[key] = {
                    "job": "other",
                    "ordinary_job": "deploy",
                    "sha": "e" * 40,
                }[defect]
            else:
                job["steps"][-1]["status"] = "completed"
            with (
                self.subTest(defect=defect),
                mock.patch.dict("os.environ", environment),
                self.assertRaises(lease.retention.UnsafeState),
            ):
                self.lease_check(case)


class ProductionPhoneIntentGateCases:
    def test_started_producer_requires_immutable_pre_submission_intent_and_matching_final(
        self,
    ):
        self.setUp()
        for defect in (
            None,
            "missing",
            "origin",
            "pending",
            "producer",
            "order",
            "changed_final",
        ):
            case = LeaseFixture(self)
            case.intent_protocol()
            if defect == "missing":
                case.artifacts = [
                    item
                    for item in case.artifacts
                    if item["name"] != "prod-phone-health-intent-300-2"
                ]
            elif defect == "origin":
                case.intent_documents[2]["origin"]["run_attempt"] = 1
            elif defect == "pending":
                case.intent_documents[2]["status"] = "retired"
            elif defect == "producer":
                case.intent_documents[2]["producer"]["cloud_build_tag"] = (
                    "phone-cold-300-1"
                )
            elif defect == "order":
                next(
                    step
                    for step in case.jobs[(300, 2)]["jobs"][0]["steps"]
                    if step["name"] == lease.INTENT
                )["completed_at"] = "2026-10-21T03:18:03Z"
            elif defect == "changed_final":
                case.documents[2]["controls"] = "f" * 64
            with self.subTest(defect=defect):
                if defect is None:
                    self.assertIsNone(self.lease_check(case))
                else:
                    with self.assertRaises(lease.retention.UnsafeState):
                        self.lease_check(case)

    def test_failed_intent_upload_requires_proven_never_started_submission(self):
        self.setUp()
        for defect in (
            None,
            "source_gate",
            "source_missing_intent",
            "started",
            "failed",
            "unknown",
            "unknown_upload",
        ):
            case = LeaseFixture(self)
            case.intent_protocol()
            text = (lease.phone.ROOT / lease.WORKFLOW).read_text()
            if defect == "source_gate":
                text = text.replace(
                    " && steps.cold-lease-intent.outcome == 'success'", ""
                )
            if defect == "source_missing_intent":
                text = text.replace(lease.INTENT, "Other upload")
            case.sources[case.runs[0]["head_sha"]] = text.encode()
            job = case.jobs[(300, 2)]["jobs"][0]
            deploy = next(step for step in job["steps"] if step["name"] == lease.DEPLOY)
            deploy.update(status="completed", conclusion="skipped", started_at=None)
            intent = next(step for step in job["steps"] if step["name"] == lease.INTENT)
            intent["conclusion"] = "failure"
            if defect == "started":
                deploy["started_at"] = "2026-10-21T03:18:00Z"
            elif defect in {"failed", "unknown"}:
                deploy["conclusion"] = "failure" if defect == "failed" else None
            elif defect == "unknown_upload":
                intent["conclusion"] = None
            with self.subTest(defect=defect):
                if defect is None:
                    self.assertIsNone(self.lease_check(case))
                    self.lease_defect(case, "older_pending")
                    with self.assertRaises(lease.retention.UnsafeState):
                        self.lease_check(case)
                else:
                    with self.assertRaises(lease.retention.UnsafeState):
                        self.lease_check(case)

    def test_expired_recorded_cold_lease_requires_exact_attempt_sibling_and_transcript(
        self,
    ):
        self.setUp()
        recorded = lease_documents.EXPIRED_RETIRED_LEASES[
            ("hushh-labs/hushh-research", 40884680280, 1)
        ]
        self.assertEqual(
            recorded.head_sha, "efe2989790647d163f5f68267400a00a474f387b"
        )
        self.assertEqual(recorded.job_id, 123486786024)

        def expired_case(*, retain_expired_rows=False):
            case = LeaseFixture(self)
            case.intent_protocol()
            case.pack()
            run = case.runs[0]
            run.update(
                id=recorded.run_id,
                run_attempt=1,
                head_sha=recorded.head_sha,
                created_at=recorded.created_at,
                updated_at="2026-10-29T14:37:32Z",
            )
            case.sources[recorded.head_sha] = case.sources.pop("a" * 40)
            attempt = case.attempts.pop((300, 1))
            case.attempts.pop((300, 2))
            attempt.update(
                id=recorded.run_id,
                run_attempt=1,
                head_sha=recorded.head_sha,
                created_at=recorded.created_at,
            )
            case.attempts[(recorded.run_id, 1)] = attempt
            jobs = case.jobs.pop((300, 1))
            case.jobs.pop((300, 2))
            for index, row in enumerate(jobs["jobs"]):
                row.update(
                    id=recorded.job_id if index == 0 else recorded.job_id + index,
                    run_id=recorded.run_id,
                    run_attempt=1,
                    head_sha=recorded.head_sha,
                )
            jobs["jobs"][0]["steps"] = [
                {
                    "name": name,
                    "status": "completed",
                    "conclusion": "success",
                    "started_at": started_at,
                    "completed_at": completed_at,
                }
                for name, started_at, completed_at in recorded.step_windows
            ]
            case.jobs[(recorded.run_id, 1)] = jobs
            sibling = {
                **copy.deepcopy(case.artifacts[0]),
                "id": recorded.sibling_artifact_id,
                "name": recorded.sibling_artifact_name,
                "expired": False,
                "digest": recorded.sibling_artifact_digest,
                "created_at": "2026-10-29T14:11:20Z",
                "workflow_run": {
                    "id": recorded.run_id,
                    "repository_id": 7,
                    "head_repository_id": 7,
                    "head_branch": "main",
                    "head_sha": recorded.head_sha,
                },
            }
            expired_rows = []
            if retain_expired_rows:
                for name, identity in (
                    (f"prod-phone-health-intent-{recorded.run_id}-1", recorded.intent_artifact_id),
                    (f"prod-phone-health-lease-{recorded.run_id}-1", recorded.lease_artifact_id),
                ):
                    expired_rows.append(
                        {
                            **copy.deepcopy(sibling),
                            "id": identity,
                            "name": name,
                            "expired": True,
                        }
                    )
            case.artifacts = [sibling, *expired_rows]
            transcript = (
                f"2026-10-29T14:15:17.7094166Z SHA256 digest of uploaded artifact zip is {recorded.intent_artifact_digest}\n"
                f"2026-10-29T14:15:18.2568208Z Artifact prod-phone-health-intent-{recorded.run_id}-1.zip successfully finalized. Artifact ID {recorded.intent_artifact_id}\n"
                f"2026-10-29T14:33:35.1811950Z SHA256 digest of uploaded artifact zip is {recorded.lease_artifact_digest}\n"
                f"2026-10-29T14:33:35.7123510Z Artifact prod-phone-health-lease-{recorded.run_id}-1.zip successfully finalized. Artifact ID {recorded.lease_artifact_id}\n"
                "2026-10-29T14:37:27.6447873Z Cleaning up orphan processes\n"
            ).encode()
            canonical = lease_documents._canonical_transcript(transcript).encode("utf-8")
            patched = replace(
                recorded,
                log_size=len(canonical),
                log_sha256=hashlib.sha256(canonical).hexdigest(),
            )
            return case, transcript, patched

        for retain_expired_rows in (False, True):
            for supports_escape_flag, bom, esc_open, esc_close in (
                (False, b"\xef\xbb\xbf", b"\x1b[36;1m", b"\x1b[0m"),
                (True, b"\xef\xbb\xbf", b"\x1b[36;1m", b"\x1b[0m"),
                (False, b"", b"^[[36;1m", b"^[[0m"),
            ):
                case, transcript, patched = expired_case(
                    retain_expired_rows=retain_expired_rows
                )
                styled = bom + transcript.replace(
                    b"Cleaning up orphan processes",
                    esc_open + b"Cleaning up orphan processes" + esc_close,
                )
                calls = []

                def fetch_ok(
                    args,
                    _payload=styled,
                    _flag=supports_escape_flag,
                    _calls=calls,
                    **_kwargs,
                ):
                    _calls.append(args)
                    if args == ["gh", "api", "--help"]:
                        return subprocess.CompletedProcess(
                            [], 0, b"--allow-escape-sequences" if _flag else b"usage", b""
                        )
                    expected = ["gh", "api"]
                    if _flag:
                        expected.append("--allow-escape-sequences")
                    expected.append(
                        f"repos/{self.repo}/actions/jobs/{recorded.job_id}/logs"
                    )
                    self.assertEqual(args, expected)
                    return subprocess.CompletedProcess([], 0, _payload, b"")

                with (
                    self.subTest(
                        retain_expired_rows=retain_expired_rows,
                        supports_escape_flag=supports_escape_flag,
                        esc_open=esc_open,
                    ),
                    mock.patch.dict(
                        lease_documents.EXPIRED_RETIRED_LEASES,
                        {(self.repo, recorded.run_id, 1): patched},
                        clear=True,
                    ),
                ):
                    self.assertIsNone(
                        lease.assert_reconciled(
                            self.repo,
                            api=case.api,
                            governed=self.maintenance.governed_dispatch,
                            timestamp=self.maintenance._github_timestamp,
                            source_command=case.source,
                            run_command=fetch_ok,
                        )
                    )
                self.assertEqual(calls[0], ["gh", "api", "--help"])

        for defect in (
            "unrecorded",
            "partial_active",
            "duplicate_expired",
            "head_sha",
            "created_at",
            "job_id",
            "step_window",
            "missing_sibling",
            "expired_sibling",
            "sibling_digest",
            "sibling_origin",
            "log_sha256",
            "log_error",
            "missing_intent_marker",
            "missing_lease_marker",
        ):
            case, transcript, patched = expired_case(
                retain_expired_rows=defect in {"partial_active", "duplicate_expired"}
            )
            table = {(self.repo, recorded.run_id, 1): patched}
            if defect == "unrecorded":
                table = {}
            elif defect == "partial_active":
                case.artifacts[1]["expired"] = False
            elif defect == "duplicate_expired":
                case.artifacts.append(copy.deepcopy(case.artifacts[1]))
            elif defect == "head_sha":
                table[(self.repo, recorded.run_id, 1)] = replace(
                    patched, head_sha="f" * 40
                )
            elif defect == "created_at":
                case.runs[0]["created_at"] = "2026-10-29T13:44:17Z"
                case.attempts[(recorded.run_id, 1)]["created_at"] = (
                    "2026-10-29T13:44:17Z"
                )
            elif defect == "job_id":
                case.jobs[(recorded.run_id, 1)]["jobs"][0]["id"] += 1
            elif defect == "step_window":
                case.jobs[(recorded.run_id, 1)]["jobs"][0]["steps"][-1][
                    "completed_at"
                ] = "2026-10-29T14:33:36Z"
            elif defect == "missing_sibling":
                case.artifacts = []
            elif defect == "expired_sibling":
                case.artifacts[0]["expired"] = True
            elif defect == "sibling_digest":
                case.artifacts[0]["digest"] = "sha256:" + "0" * 64
            elif defect == "sibling_origin":
                case.artifacts[0]["workflow_run"]["head_sha"] = "f" * 40
            elif defect == "log_sha256":
                transcript += b" "
            elif defect == "log_error":
                transcript += b"2026-10-29T14:37:28.0000000Z ##[error]failed\n"
                canonical_defect = lease_documents._canonical_transcript(transcript).encode("utf-8")
                table[(self.repo, recorded.run_id, 1)] = replace(
                    patched,
                    log_size=len(canonical_defect),
                    log_sha256=hashlib.sha256(canonical_defect).hexdigest(),
                )
            elif defect == "missing_intent_marker":
                transcript = transcript.replace(
                    recorded.intent_artifact_digest.encode(), b"0" * 64
                )
                canonical_defect = lease_documents._canonical_transcript(transcript).encode("utf-8")
                table[(self.repo, recorded.run_id, 1)] = replace(
                    patched,
                    log_size=len(canonical_defect),
                    log_sha256=hashlib.sha256(canonical_defect).hexdigest(),
                )
            elif defect == "missing_lease_marker":
                transcript = transcript.replace(
                    recorded.lease_artifact_digest.encode(), b"0" * 64
                )
                canonical_defect = lease_documents._canonical_transcript(transcript).encode("utf-8")
                table[(self.repo, recorded.run_id, 1)] = replace(
                    patched,
                    log_size=len(canonical_defect),
                    log_sha256=hashlib.sha256(canonical_defect).hexdigest(),
                )

            def fetch_defect(args, _payload=transcript, **_kwargs):
                if args == ["gh", "api", "--help"]:
                    return subprocess.CompletedProcess([], 0, b"usage", b"")
                return subprocess.CompletedProcess([], 0, _payload, b"")

            with (
                self.subTest(defect=defect),
                mock.patch.dict(
                    lease_documents.EXPIRED_RETIRED_LEASES, table, clear=True
                ),
                self.assertRaises(lease.retention.UnsafeState),
            ):
                lease.assert_reconciled(
                    self.repo,
                    api=case.api,
                    governed=self.maintenance.governed_dispatch,
                    timestamp=self.maintenance._github_timestamp,
                    source_command=case.source,
                    run_command=fetch_defect,
                )
