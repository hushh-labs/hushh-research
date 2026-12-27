#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Exercise the production security authority's origin and inventory boundary."""

import importlib.util
import copy
import json
from pathlib import Path
import re
import subprocess
import tempfile
import unittest
from unittest.mock import patch
import urllib.error

PATH = Path(__file__).with_name("github_security_authority.py")
SPEC = importlib.util.spec_from_file_location("security_authority", PATH)
authority = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(authority)
REPOSITORY = "example/repository"
HEAD = "a" * 40


def source_fixture():
    repo = {"id": 10, "full_name": REPOSITORY}
    expected = {"run_id": 20, "attempt": 2, "head_sha": HEAD}
    run = {
        "id": 20,
        "run_attempt": 2,
        "head_sha": HEAD,
        "repository": repo,
        "workflow_id": 30,
        "path": authority.CI_PATH,
        "event": "pull_request",
        "status": "in_progress",
        "head_repository": {"id": 99, "full_name": "fork/repository"},
    }
    responses = {
        f"repos/{REPOSITORY}": repo,
        f"repos/{REPOSITORY}/actions/workflows/ci.yml": {
            "id": 30,
            "path": authority.CI_PATH,
        },
        f"repos/{REPOSITORY}/actions/runs/20": run,
    }
    return expected, run, responses


class SecurityAuthorityTest(unittest.TestCase):
    def test_exact_current_attempt_including_fork_without_executing_fork(self):
        for status in ("pending", "queued", "in_progress", "completed"):
            with self.subTest(status=status):
                expected, run, responses = source_fixture()
                run["status"] = status
                result = authority.verify_source(responses.__getitem__, REPOSITORY, expected)
                self.assertEqual(result["head_sha"], HEAD)
                self.assertEqual(result["attempt"], 2)

    def test_wrong_repository_workflow_attempt_sha_or_event_refuses(self):
        for field, value in (
            ("id", 21),
            ("run_attempt", 1),
            ("run_attempt", True),
            ("head_sha", "b" * 40),
            ("workflow_id", 31),
            ("path", "untrusted.yml"),
            ("event", "push"),
            ("status", "unrecognized"),
            ("repository", {"id": 99, "full_name": REPOSITORY}),
        ):
            with self.subTest(field=field, value=value):
                expected, run, responses = source_fixture()
                run[field] = value
                with self.assertRaises(authority.Refused):
                    authority.verify_source(responses.__getitem__, REPOSITORY, expected)

    def test_bound_complete_pagination_and_malformed_or_truncated_refusal(self):
        calls = []
        next_url = "https://api.github.com/repositories/10/dependabot/alerts?state=open&per_page=100&after=opaque%3Dcursor"

        def read(path):
            calls.append(path)
            self.assertNotIn("&page=", path)
            if "after=" not in path:
                # Even a short page may have a next cursor; row count is not EOF.
                return ([{"state": "open"}] * 2, f'<{next_url}>; rel="next"')
            return ([{"state": "open"}] * 100, "")

        self.assertEqual(
            authority.inventory(read, REPOSITORY, "dependabot", 10)["open"], 102
        )
        self.assertEqual(len(calls), 2)
        self.assertEqual(
            calls[1],
            f"repos/{REPOSITORY}/dependabot/alerts?state=open&per_page=100&after=opaque%3Dcursor",
        )
        for rows in ({"message": "denied"}, [None], [{"state": "closed"}]):
            with self.subTest(rows=rows), self.assertRaises(authority.Refused):
                authority.inventory(lambda _: (rows, ""), REPOSITORY, "secret-scanning")
        with (
            patch.object(authority, "MAX_PAGES", 1),
            self.assertRaises(authority.Refused),
        ):
            authority.inventory(
                lambda _: ([], f'<{next_url}>; rel="next"'),
                REPOSITORY,
                "dependabot",
                10,
            )
        with self.assertRaisesRegex(authority.Refused, "repeated"):
            authority.inventory(
                lambda _: ([], f'<{next_url}>; rel="next"'),
                REPOSITORY,
                "dependabot",
                10,
            )

    def test_alert_next_link_cannot_redirect_credentials_or_change_filters(self):
        root = f"https://api.github.com/repos/{REPOSITORY}/dependabot/alerts"
        query = "?state=open&per_page=100&after=cursor"
        for url in (
            root.replace("api.github.com", "untrusted.example") + query,
            root.replace(REPOSITORY, "another/repository") + query,
            root.replace("dependabot", "secret-scanning") + query,
            root.replace("https:", "http:") + query,
            root + query + "#fragment",
            root + query.replace("state=open", "state=closed"),
            root + query.replace("after=cursor", "page=2"),
            root + query + "&after=duplicate",
            root + query + "&after=",
            root + query + "&state=",
            root + query.replace("after=cursor", "after="),
            root + query.replace("after=cursor", "after=" + "x" * 2049),
            "https://api.github.com/repositories/11/dependabot/alerts" + query,
        ):
            with self.subTest(url=url), self.assertRaises(authority.Refused):
                authority.next_alert_page(
                    f'<{url}>; rel="next"', REPOSITORY, "dependabot", 10
                )
        for page in ("0", "-1", "not-a-page"):
            url = root.replace("dependabot", "secret-scanning") + query.replace(
                "after=cursor", "page=" + page
            )
            with self.subTest(page=page), self.assertRaises(authority.Refused):
                authority.next_alert_page(
                    f'<{url}>; rel="next"', REPOSITORY, "secret-scanning", 10
                )

    def test_manual_recovery_is_governed_and_exact(self):
        policy = {"main": {"protected_pipeline_edit_users": ["maintainer"]}}
        event = {
            "inputs": {"source_run_id": "20", "source_attempt": "2", "source_sha": HEAD}
        }
        env = {
            "GITHUB_EVENT_NAME": "workflow_dispatch",
            "GITHUB_ACTOR": "maintainer",
            "GITHUB_TRIGGERING_ACTOR": "maintainer",
        }
        self.assertEqual(authority.requested_source(event, env, policy)["attempt"], 2)
        for key in ("GITHUB_ACTOR", "GITHUB_TRIGGERING_ACTOR"):
            with self.subTest(key=key), self.assertRaises(authority.Refused):
                authority.requested_source(event, {**env, key: "outsider"}, policy)
        with self.assertRaises(authority.Refused):
            authority.requested_source({"inputs": {}}, env, policy)

    def test_missing_credential_and_denied_api_do_not_leak_response(self):
        with self.assertRaises(authority.Refused):
            authority.GitHub(REPOSITORY, "")
        failure = urllib.error.HTTPError(
            "https://api.github.com/private", 403, "private upstream detail", {}, None
        )
        with patch("urllib.request.build_opener") as opener:
            opener.return_value.open.side_effect = failure
            with self.assertRaisesRegex(authority.Refused, r"HTTP 403") as raised:
                authority.GitHub(REPOSITORY, "synthetic").read(f"repos/{REPOSITORY}")
        self.assertNotIn("private upstream", str(raised.exception))
        self.assertNotIsInstance(raised.exception, authority.UnavailableRead)

    def test_read_retries_server_failure_but_never_denial_or_invalid_evidence(self):
        from unittest.mock import MagicMock

        response = MagicMock()
        response.__enter__.return_value = response
        response.read.return_value = b'{"run_attempt": 2}'
        response.headers = {}
        path = f"repos/{REPOSITORY}"
        for status, expected_calls in ((502, 2), (401, 1), (403, 1), (404, 1), (429, 1)):
            failure = urllib.error.HTTPError("https://api.github.com/private", status,
                                             "private upstream detail", {}, None)
            with self.subTest(status=status), patch("urllib.request.build_opener") as opener, \
                 patch("time.sleep") as sleep:
                opener.return_value.open.side_effect = [failure, response]
                if status == 502:
                    self.assertEqual(authority.GitHub(REPOSITORY, "synthetic").read(path),
                                     {"run_attempt": 2})
                    sleep.assert_called_once_with(1)
                else:
                    with self.assertRaises(authority.Refused):
                        authority.GitHub(REPOSITORY, "synthetic").read(path)
                    sleep.assert_not_called()
                self.assertEqual(opener.return_value.open.call_count, expected_calls)
        response.read.return_value = b'not JSON'
        with patch("urllib.request.build_opener") as opener, patch("time.sleep") as sleep:
            opener.return_value.open.return_value = response
            with self.assertRaisesRegex(authority.Refused, "JSON"):
                authority.GitHub(REPOSITORY, "synthetic").read(path)
            self.assertEqual(opener.return_value.open.call_count, 1)
            sleep.assert_not_called()

    def test_read_server_failure_exhaustion_refuses_without_payload(self):
        failure = urllib.error.HTTPError("https://api.github.com/private", 503,
                                         "private upstream detail", {}, None)
        with patch("urllib.request.build_opener") as opener, patch("time.sleep") as sleep:
            opener.return_value.open.side_effect = failure
            with self.assertRaisesRegex(authority.Refused, "HTTP 503") as raised:
                authority.GitHub(REPOSITORY, "synthetic").read(f"repos/{REPOSITORY}")
            self.assertEqual(opener.return_value.open.call_count, 3)
            self.assertEqual([call.args for call in sleep.call_args_list], [(1,), (2,)])
            self.assertNotIn("private", str(raised.exception))

    def test_producer_requires_main_and_records_only_bounded_metadata(self):
        expected, _, responses = source_fixture()
        with tempfile.TemporaryDirectory() as directory:
            event = Path(directory) / "event.json"
            event.write_text(
                json.dumps(
                    {"workflow_run": {"id": 20, "run_attempt": 2, "head_sha": HEAD}}
                )
            )
            env = {
                "GITHUB_REPOSITORY": REPOSITORY,
                "GITHUB_REF": "refs/heads/main",
                "GITHUB_WORKFLOW_REF": f"{REPOSITORY}/{authority.WORKER_PATH}@refs/heads/main",
                "GITHUB_SHA": "c" * 40,
                "GITHUB_EVENT_NAME": "workflow_run",
                "GITHUB_EVENT_PATH": str(event),
                "GITHUB_RUN_ID": "40",
                "GITHUB_RUN_ATTEMPT": "1",
                "GH_TOKEN": "synthetic-actions",
                "GH_SECURITY_ALERTS_TOKEN": "synthetic-alerts",
            }

            def read_page(client, path):
                if "/alerts?" in path:
                    return (
                        (
                            [{"state": "open", "secret": "unapproved-fixture-value"}]
                            if "/secret-scanning/" in path
                            else []
                        ),
                        "",
                    )
                return responses[path], ""

            with patch.object(authority.GitHub, "read_page", read_page):
                result = authority.produce(env)
                self.assertEqual(result["verdict"], "blocked")
                self.assertNotIn("unapproved-fixture-value", json.dumps(result))
                self.assertEqual(result["source"]["run_id"], expected["run_id"])
                for key, value in (
                    ("GITHUB_REF", "refs/pull/1/merge"),
                    ("GITHUB_WORKFLOW_REF", "untrusted@refs/heads/main"),
                ):
                    with self.subTest(key=key), self.assertRaises(authority.Refused):
                        authority.produce({**env, key: value})


def rerun_fixture(actor="operator", permission="write"):
    path = PATH.parents[2] / ".agents/skills/repo-operations/scripts/ci_rerun.py"
    spec = importlib.util.spec_from_file_location("security_rerun", path)
    retry = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(retry)
    expected, source, _ = source_fixture()
    repo = {"id": 10, "full_name": retry.REPOSITORY}
    source.update(repository=repo, status="completed", conclusion="failure")
    prefix = f"repos/{retry.REPOSITORY}"
    responses = {
        "user": {"login": actor},
        f"{prefix}/collaborators/{actor}/permission": {
            "permission": permission, "user": {"login": actor},
        },
        prefix: repo,
        f"{prefix}/actions/workflows/ci.yml": {"id": 30, "path": authority.CI_PATH},
        f"{prefix}/actions/runs/20": source,
    }
    writes = []

    def write(path, body):
        writes.append((path, body))
        if not path.endswith("/dispatches"):
            source.update(run_attempt=3, status="queued")

    return retry, expected, source, responses.__getitem__, write, writes


class SecurityRerunTest(unittest.TestCase):
    def test_retry_uses_live_repository_write_authority_not_pipeline_ownership(self):
        for permission in ("admin", "write", "read", "triage", "none", None):
            retry, expected, _, read, write, writes = rerun_fixture("ordinary-maintainer", permission)
            with self.subTest(permission=permission):
                if permission in {"admin", "write"}:
                    self.assertEqual(retry.rerun_validation(read, write, expected)["attempt"], 3)
                    self.assertEqual(len(writes), 1)
                else:
                    with self.assertRaises(retry.Refused):
                        retry.rerun_validation(read, write, expected)
                    self.assertEqual(writes, [])
        for response in (None, {}, {"permission": "write", "user": None},
                         {"permission": "admin", "user": {"login": "someone-else"}}):
            retry, expected, _, read, write, writes = rerun_fixture()
            def mismatched(path):
                return response if "/collaborators/" in path else read(path)
            with self.assertRaises(retry.Refused):
                retry.rerun_validation(mismatched, write, expected)
            self.assertEqual(writes, [])

    def test_one_job_retry_is_bound_to_the_exact_completed_attempt(self):
        for mismatch in (None, "attempt", "run_id", "head_sha", "status", "name", "truncated"):
            retry, expected, source, read, write, writes = rerun_fixture()
            source["conclusion"] = "success"
            job = {"id": 50, "run_id": 20, "head_sha": HEAD, "status": "completed", "name": "CI Status Gate"}
            inventory = {"total_count": 1, "jobs": [{"id": 50}]}
            if mismatch == "attempt":
                inventory = {"total_count": 0, "jobs": []}
            elif mismatch == "truncated":
                inventory["total_count"] = 101
            elif mismatch:
                job[mismatch] = "wrong"

            def read_job(path):
                if "/attempts/2/jobs?" in path:
                    return inventory
                return job if path.endswith("/actions/jobs/50") else read(path)

            if mismatch:
                with self.subTest(mismatch=mismatch), self.assertRaises(retry.Refused):
                    retry.rerun_validation(read_job, write, expected, job_id=50)
                self.assertEqual(writes, [])
            else:
                retry.rerun_validation(read_job, write, expected, job_id=50)
                self.assertTrue(writes[0][0].endswith("/actions/jobs/50/rerun"))
                self.assertEqual(len(writes), 1)

    def test_one_rerun_and_exact_observed_attempt_dispatch(self):
        for all_jobs in (False, True):
            retry, expected, _, read, write, writes = rerun_fixture()
            result = retry.rerun_validation(read, write, expected, all_jobs=all_jobs)
            self.assertEqual(result["attempt"], 3)
            self.assertEqual(len(writes), 1)
            self.assertTrue(writes[0][0].endswith("/rerun" if all_jobs else "/rerun-failed-jobs"))
            self.assertFalse(any(path.endswith("/dispatches") for path, _ in writes))

    def test_ungoverned_stale_or_running_source_refuses_before_mutation(self):
        for scenario in ("actor", "attempt", "running", "successful"):
            retry, expected, source, read, write, writes = rerun_fixture(
                permission="read" if scenario == "actor" else "write"
            )
            if scenario == "attempt":
                source["run_attempt"] = 1
            elif scenario == "running":
                source["status"] = "in_progress"
            elif scenario == "successful":
                source["conclusion"] = "success"
            with self.subTest(scenario=scenario), self.assertRaises(retry.Refused):
                retry.rerun_validation(read, write, expected)
            self.assertEqual(writes, [])

    def test_lost_rerun_response_reconciles_without_second_post(self):
        retry, expected, _, read, write, writes = rerun_fixture()

        def uncertain(path, body):
            write(path, body)
            if not path.endswith("/dispatches"):
                raise retry.Refused("lost response")

        self.assertEqual(retry.rerun_validation(read, uncertain, expected)["attempt"], 3)
        self.assertEqual(len(writes), 1)

    def test_attempt_race_never_replays_or_dispatches_another_workflow(self):
        retry, expected, source, read, write, writes = rerun_fixture()
        def race(path, body):
            write(path, body)
            source["run_attempt"] = 4
        with self.assertRaises(retry.Refused):
            retry.rerun_validation(read, race, expected)
        self.assertEqual(len(writes), 1)

    def test_unobserved_rerun_has_a_bound_and_no_second_post(self):
        retry, expected, _, read, _, writes = rerun_fixture()
        ticks = iter((0, 61))
        with self.assertRaisesRegex(retry.Refused, "unconfirmed"):
            retry.rerun_validation(
                read, lambda path, body: writes.append((path, body)), expected,
                clock=lambda: next(ticks), sleep=lambda _: self.fail("deadline exceeded"),
            )
        self.assertEqual(len(writes), 1)


class ExplicitOperationTeamTest(unittest.TestCase):
    def test_current_main_operation_uses_live_team_and_rechecks_rerunner(self):
        import github_team_authority as team
        import deployment_security
        repository, sha = team.REPOSITORY, "a" * 40
        request = {"kind": "operation", "surface": "production", "id": 42, "run_attempt": 2, "head_sha": sha}
        actor = {"login": "synthetic-operator", "type": "User", "id": 100}
        run = {"id": 42, "run_attempt": 2, "head_sha": sha, "head_branch": "main", "status": "in_progress",
               "event": "workflow_dispatch", "path": ".github/workflows/deploy-production.yml", "workflow_id": 5,
               "repository": {"full_name": repository}, "head_repository": {"full_name": repository},
               "actor": actor, "triggering_actor": actor}
        def read(path):
            if path.endswith("/actions/runs/42"): return copy.deepcopy(run)
            if "/actions/workflows/" in path: return {"id": 5, "path": run["path"]}
            return {"status": "identical", "merge_base_commit": {"sha": sha}}
        teams = {slug: ["synthetic-operator"] for slug in team.TEAM_IDS}
        producer = {"repository": repository, "workflow_path": team.WORKFLOW, "workflow_sha": sha, "run_id": 7, "attempt": 1}
        with patch.object(deployment_security, "verify_run", return_value=producer), \
             patch.object(team, "team_reader", return_value=object()), \
             patch.object(team, "read_teams", return_value=teams):
            with self.assertRaisesRegex(team.Refused, "Owner/production team authority exceeds committed ceiling"):
                team.produce_operation_request({}, read, request)
            result = team.produce_operation_request({}, read, request, policy={})
            self.assertEqual(result["request"], request)
            self.assertNotIn("teams", result)
            protected = {**request, "protected": True}
            self.assertEqual(team.produce_operation_request({}, read, protected, policy={})["request"], protected)
            teams["pipeline-editors"] = []
            with self.assertRaises(team.Refused): team.produce_operation_request({}, read, protected, policy={})
            teams["pipeline-editors"] = ["synthetic-operator"]
            teams["deploy-production"] = ["replacement-operator"]
            with self.assertRaises(team.Refused): team.produce_operation_request({}, read, request, policy={})
            teams["deploy-production"] = ["synthetic-operator"]
            run["triggering_actor"] = {"login": "outsider", "type": "User", "id": 101}
            with self.assertRaises(team.Refused): team.produce_operation_request({}, read, request, policy={})
            run["head_branch"] = "dev"
            with self.assertRaises(team.Refused): team.produce_operation_request({}, read, request, policy={})


    def test_explicit_broker_binds_attempt_and_never_replays_uncertain_dispatch(self):
        import subprocess
        import github_team_authority as team
        import github_security_receipt as transport
        repository, sha = team.REPOSITORY, "a" * 40
        request = {"kind": "operation", "surface": "production", "id": 42, "run_attempt": 1, "head_sha": sha}
        run = {"id": 7, "run_attempt": 1, "path": team.WORKFLOW, "head_branch": "main",
               "event": "workflow_dispatch", "repository": {"full_name": repository}, "head_sha": sha,
               "status": "completed", "conclusion": "success", "run_started_at": "2026-11-08T01:00:00Z",
               "updated_at": "2026-11-08T01:01:00Z"}
        artifact = {"id": 8, "name": "deployment-security-7-1", "expired": False,
                    "workflow_run": {"id": 7}, "size_in_bytes": 3, "digest": "sha256:" + "b" * 64}
        receipt = {"schema_version": 1, "request": request, "producer": {"repository": repository,
                   "run_id": 7, "attempt": 1, "workflow_path": team.WORKFLOW, "workflow_sha": sha},
                   "recorded_at": "2026-11-08T01:00:30Z", "decision": {"surface": "production"}}
        def read(path):
            if path.endswith("/artifacts?per_page=100"): return {"total_count": 1, "artifacts": [artifact]}
            if "/compare/" in path: return {"status": "identical", "merge_base_commit": {"sha": sha}}
            return copy.deepcopy(run)
        response = subprocess.CompletedProcess([], 0, json.dumps({"workflow_run_id": 7,
                   "html_url": f"https://github.com/{repository}/actions/runs/7"}), "")
        with tempfile.TemporaryDirectory() as folder, patch.object(team, "operation_source", return_value={}), \
             patch.object(team.subprocess, "run", return_value=response) as dispatch, \
             patch.object(transport, "archive_read", return_value=b"zip"), patch.object(transport, "unpack", return_value=receipt):
            env = {"GITHUB_REPOSITORY": repository, "RUNNER_TEMP": folder}
            self.assertEqual(team._request_authority(env, request, read=read), receipt["decision"])
            self.assertEqual(team._request_authority(env, request, read=read), receipt["decision"])
            self.assertEqual(dispatch.call_count, 1)
            clock, first = [0.0], [True]
            def advance(seconds):
                clock[0] += seconds
            def delayed_read(path):
                if path.endswith("/runs/7") and first[0]:
                    first[0] = False
                    raise team.UnavailableRead(404)
                return read(path)
            self.assertEqual(team._request_authority(
                env, request, read=delayed_read, monotonic=lambda: clock[0], sleep=advance
            ), receipt["decision"])
            self.assertEqual(clock[0], 5)
            self.assertEqual(dispatch.call_count, 1)
            def unavailable_read(path):
                raise team.UnavailableRead(503)
            with self.assertRaisesRegex(team.Refused, "within its deadline"):
                team._request_authority(
                    env, request, read=unavailable_read, monotonic=lambda: clock[0], sleep=advance
                )
            self.assertEqual(team.AUTHORITY_WAIT_SECONDS, 420)
            self.assertEqual(clock[0], 5 + team.AUTHORITY_WAIT_SECONDS)
            self.assertEqual(dispatch.call_count, 1)
            clock, observations = [0.0], [0]
            def expires_before_retry(path):
                observations[0] += 1
                if observations[0] == 1:
                    clock[0] = team.AUTHORITY_WAIT_SECONDS - 1
                    raise team.UnavailableRead(404)
                return read(path)
            with self.assertRaisesRegex(team.Refused, "within its deadline"):
                team._request_authority(
                    env, request, read=expires_before_retry, monotonic=lambda: clock[0], sleep=advance
                )
            self.assertEqual(observations[0], 1)
            self.assertEqual(dispatch.call_count, 1)
            run["run_attempt"] = 2
            run["conclusion"] = "failure"
            with self.assertRaises(team.Refused): team._request_authority(env, request, read=read)
            self.assertEqual(dispatch.call_count, 1)
        with tempfile.TemporaryDirectory() as folder, patch.object(team, "operation_source", return_value={}), \
             patch.object(team.subprocess, "run", return_value=subprocess.CompletedProcess([], 1, "", "lost response")) as dispatch:
            env = {"GITHUB_REPOSITORY": repository, "RUNNER_TEMP": folder}
            for _ in range(2):
                with self.assertRaises(team.Refused): team._request_authority(env, request, read=read)
            self.assertEqual(dispatch.call_count, 1)

    def test_explicit_broker_separates_runner_queue_wait_from_active_execution_deadline(self):
        import subprocess
        import github_team_authority as team
        import github_security_receipt as transport
        repository, sha = team.REPOSITORY, "a" * 40
        request = {"kind": "operation", "surface": "uat", "id": 99, "run_attempt": 1, "head_sha": sha}
        base_run = {"id": 11, "run_attempt": 1, "path": team.WORKFLOW, "head_branch": "main",
                    "event": "workflow_dispatch", "repository": {"full_name": repository}, "head_sha": sha,
                    "run_started_at": "2026-11-08T01:00:00Z", "updated_at": "2026-11-08T01:01:00Z"}
        artifact = {"id": 12, "name": "deployment-security-11-1", "expired": False,
                    "workflow_run": {"id": 11}, "size_in_bytes": 3, "digest": "sha256:" + "b" * 64}
        receipt = {"schema_version": 1, "request": request, "producer": {"repository": repository,
                   "run_id": 11, "attempt": 1, "workflow_path": team.WORKFLOW, "workflow_sha": sha},
                   "recorded_at": "2026-11-08T01:00:30Z", "decision": {"surface": "uat"}}
        response = subprocess.CompletedProcess([], 0, json.dumps({"workflow_run_id": 11,
                   "html_url": f"https://github.com/{repository}/actions/runs/11"}), "")
        self.assertEqual(team.AUTHORITY_QUEUE_WAIT_SECONDS, 1800)

        with tempfile.TemporaryDirectory() as folder, patch.object(team, "operation_source", return_value={}), \
             patch.object(team.subprocess, "run", return_value=response) as dispatch, \
             patch.object(transport, "archive_read", return_value=b"zip"), patch.object(transport, "unpack", return_value=receipt):
            env = {"GITHUB_REPOSITORY": repository, "RUNNER_TEMP": folder}
            clock = [0.0]
            def advance(seconds):
                clock[0] += seconds
            # 1. Queued for 600s (> 420s active SLA) under runner congestion, then completes in 30s -> succeeds.
            def queued_then_complete(path):
                if path.endswith("/artifacts?per_page=100"): return {"total_count": 1, "artifacts": [artifact]}
                if "/compare/" in path: return {"status": "identical", "merge_base_commit": {"sha": sha}}
                current = copy.deepcopy(base_run)
                if clock[0] < 600:
                    current.update(status="queued", conclusion=None)
                elif clock[0] < 630:
                    current.update(status="in_progress", conclusion=None)
                else:
                    current.update(status="completed", conclusion="success")
                return current
            self.assertEqual(
                team._request_authority(env, request, read=queued_then_complete, monotonic=lambda: clock[0], sleep=advance),
                receipt["decision"],
            )
            self.assertEqual(clock[0], 630)
            self.assertEqual(dispatch.call_count, 1)

            # 2. Stays queued past AUTHORITY_QUEUE_WAIT_SECONDS (1800s) -> fails closed.
            clock[0] = 0.0
            def stuck_queued(path):
                current = copy.deepcopy(base_run)
                current.update(status="queued", conclusion=None)
                return current
            with self.assertRaisesRegex(team.Refused, "not successful"):
                team._request_authority(env, request, read=stuck_queued, monotonic=lambda: clock[0], sleep=advance)
            self.assertEqual(clock[0], team.AUTHORITY_QUEUE_WAIT_SECONDS)
            self.assertEqual(dispatch.call_count, 1)

            # 3. Queued 600s then hangs in_progress past AUTHORITY_WAIT_SECONDS (420s) -> fails closed at 1020s.
            clock[0] = 0.0
            def queued_then_hung(path):
                current = copy.deepcopy(base_run)
                current.update(status="queued" if clock[0] < 600 else "in_progress", conclusion=None)
                return current
            with self.assertRaisesRegex(team.Refused, "not successful"):
                team._request_authority(env, request, read=queued_then_hung, monotonic=lambda: clock[0], sleep=advance)
            self.assertEqual(clock[0], 600 + team.AUTHORITY_WAIT_SECONDS)
            self.assertEqual(dispatch.call_count, 1)

    def test_broker_api_reads_classify_transport_without_exposing_response_or_retrying_denial(self):
        import subprocess
        import github_team_authority as team
        path = f"repos/{team.REPOSITORY}/actions/runs/7"
        for status, expected in ((503, team.UnavailableRead), (403, team.Refused)):
            response = subprocess.CompletedProcess([], 1, "private response", f"private body (HTTP {status})")
            with self.subTest(status=status), patch.object(team.subprocess, "run", return_value=response) as read, \
                 patch("time.sleep") as sleep:
                with self.assertRaises(expected) as error:
                    team.cli_read(path)
                self.assertEqual(type(error.exception), expected)
                self.assertIn(f"HTTP {status}", str(error.exception))
                self.assertNotIn("private", str(error.exception))
                self.assertEqual(read.call_count, 3 if status == 503 else 1)
                self.assertEqual(sleep.call_count, 2 if status == 503 else 0)
        with patch.object(team.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, "not JSON", "")):
            with self.assertRaises(team.Refused) as error:
                team.cli_read(path)
            self.assertNotIsInstance(error.exception, team.UnavailableRead)

    def test_team_membership_read_recovers_server_error_without_reusing_old_members(self):
        from unittest.mock import MagicMock
        import github_team_authority as team

        response = MagicMock()
        response.__enter__.return_value = response
        response.read.return_value = b'[]'
        failure = urllib.error.HTTPError("https://api.github.com/private", 502,
                                         "private upstream detail", {}, None)
        with patch("urllib.request.build_opener") as opener, patch("time.sleep") as sleep:
            opener.return_value.open.side_effect = [failure, response]
            with self.assertRaisesRegex(team.Refused, "identity"):
                team.read_teams(team.team_reader("synthetic"))
            self.assertEqual(opener.return_value.open.call_count, 2)
            sleep.assert_called_once_with(1)


class QueueAdmissionHandoffTest(unittest.TestCase):
    def setUp(self):
        import github_team_authority as team
        import github_security_receipt as transport

        self.team = team
        repo = team.REPOSITORY
        self.env = {
            "GITHUB_REPOSITORY": repo, "GITHUB_EVENT_NAME": "merge_group",
            "GITHUB_RUN_ID": "42", "GITHUB_RUN_ATTEMPT": "1", "GITHUB_SHA": HEAD,
            "RUNNER_TEMP": self.enterContext(tempfile.TemporaryDirectory()),
        }
        request = {"kind": "queue", "phase": "admission", "id": 42, "run_attempt": 1, "head_sha": HEAD}
        self.source = self.enterContext(patch.object(
            team, "source_identity", return_value={**request, "event": "merge_group", "status": "in_progress"}
        ))
        response = team.subprocess.CompletedProcess([], 0, json.dumps({
            "workflow_run_id": 7, "html_url": f"https://github.com/{repo}/actions/runs/7",
        }), "")
        self.dispatch = self.enterContext(patch.object(team.subprocess, "run", return_value=response))
        self.receipt = {
            "schema_version": 1, "request": request,
            "producer": {"repository": repo, "run_id": 7, "attempt": 1,
                         "workflow_path": team.WORKFLOW, "workflow_sha": "b" * 40},
            "recorded_at": "2026-11-08T01:00:30Z", "decision": {"head": HEAD},
        }
        self.enterContext(patch.object(transport, "archive_read", return_value=b"zip"))
        self.enterContext(patch.object(transport, "unpack", return_value=self.receipt))
        prefix = f"repos/{repo}"
        self.responses = {
            f"{prefix}/actions/runs/7": {
                "id": 7, "run_attempt": 1, "path": team.WORKFLOW, "head_branch": "main",
                "event": "workflow_dispatch", "repository": {"full_name": repo}, "head_sha": "b" * 40,
                "status": "completed", "conclusion": "success",
                "run_started_at": "2026-11-08T01:00:00Z", "updated_at": "2026-11-08T01:01:00Z",
            },
            f"{prefix}/compare/{'b' * 40}...main?per_page=1&page=2": {
                "status": "identical", "merge_base_commit": {"sha": "b" * 40},
            },
            f"{prefix}/actions/runs/7/artifacts?per_page=100": {
                "total_count": 1, "artifacts": [{
                    "id": 8, "name": "deployment-security-7-1", "expired": False,
                    "workflow_run": {"id": 7}, "size_in_bytes": 3, "digest": "sha256:" + "b" * 64,
                }],
            },
        }

    def test_dispatch_releases_runner_and_fresh_consumer_proves_the_exact_publication(self):
        run_id = self.team.dispatch_queue_admission(self.env, read=self.fail)
        self.assertEqual(run_id, 7)
        self.assertTrue(self.source.called)
        self.assertEqual(self.dispatch.call_count, 1)
        command = self.dispatch.call_args.args[0]
        self.assertIn("ref=main", command)
        payload = next(arg for arg in command if arg.startswith("inputs[source_request]="))
        self.assertEqual(json.loads(payload.split("=", 1)[1]), self.receipt["request"])
        self.source.reset_mock()
        self.dispatch.reset_mock()
        with tempfile.TemporaryDirectory() as folder:
            env = dict(self.env, RUNNER_TEMP=folder, QUEUE_ADMISSION_RUN_ID=str(run_id))
            decision = self.team.request_queue_authority(env, "admission", read=self.responses.__getitem__)
            self.assertEqual(decision, self.receipt["decision"])
            self.assertGreaterEqual(self.source.call_count, 2)
        self.dispatch.assert_not_called()

    def test_bad_handoff_does_not_start_another_permission_run(self):
        for value in ("", "0", "07", "-7", "+7", "7.0", " 7", "7\n", "7/attempts/1", "7" * 21):
            with self.subTest(value=value), self.assertRaises(self.team.Refused):
                env = dict(self.env, QUEUE_ADMISSION_RUN_ID=value)
                self.team.request_queue_authority(env, "admission", read=self.fail)
        self.dispatch.assert_not_called()

    def test_handoff_refuses_mismatched_receipt_or_producer_without_replacement(self):
        env = dict(self.env, QUEUE_ADMISSION_RUN_ID="7")
        for field, change in (("request", {"phase": "finish"}), ("request", {"run_attempt": 2}),
                              ("producer", {"run_id": 8}), ("producer", {"workflow_sha": HEAD})):
            with self.subTest(change=change), patch.dict(self.receipt[field], change):
                with self.assertRaises(self.team.Refused):
                    self.team.request_queue_authority(env, "admission", read=self.responses.__getitem__)
        self.dispatch.assert_not_called()

    def test_legacy_admission_rerun_and_finish_dispatch_their_own_request(self):
        for phase, attempt, extra in (("admission", 1, {}), ("admission", 2, {"QUEUE_ADMISSION_RUN_ID": "9"}),
                                      ("finish", 1, {"QUEUE_ADMISSION_RUN_ID": "9"})):
            with self.subTest(phase=phase, attempt=attempt), tempfile.TemporaryDirectory() as folder:
                env = dict(self.env, RUNNER_TEMP=folder, GITHUB_RUN_ATTEMPT=str(attempt), **extra)
                self.receipt["request"].update(phase=phase, run_attempt=attempt)
                self.source.return_value.update(run_attempt=attempt)
                self.dispatch.reset_mock()
                self.team.request_queue_authority(env, phase, read=self.responses.__getitem__)
                self.dispatch.assert_called_once()

    def test_dispatch_only_for_current_running_canonical_first_attempt(self):
        for change in ({"GITHUB_REPOSITORY": "example/repo"}, {"GITHUB_EVENT_NAME": "pull_request"},
                       {"GITHUB_RUN_ATTEMPT": "2"}):
            with self.subTest(change=change), self.assertRaises(self.team.Refused):
                self.team.dispatch_queue_admission({**self.env, **change}, read=self.fail)
        for change in ({"event": "pull_request"}, {"status": "completed"}):
            with self.subTest(change=change), patch.dict(self.source.return_value, change):
                with self.assertRaises(self.team.Refused):
                    self.team.dispatch_queue_admission(self.env, read=self.fail)
        self.dispatch.assert_not_called()

    def test_dispatch_refuses_unproved_source_and_never_reposts_uncertain_intent(self):
        self.source.side_effect = self.team.Refused("stale source")
        with self.assertRaises(self.team.Refused):
            self.team.dispatch_queue_admission(self.env, read=self.fail)
        self.dispatch.assert_not_called()
        self.source.side_effect = None
        self.dispatch.return_value = self.team.subprocess.CompletedProcess([], 1, "", "lost response")
        for _ in range(2):
            with self.assertRaises(self.team.Refused):
                self.team.dispatch_queue_admission(self.env, read=self.fail)
        self.dispatch.assert_called_once()


class LiveTeamPolicyTest(unittest.TestCase):

    def test_dev_uat_protected_edits_use_pinned_main_policy_without_candidate_grants(self):
        import base64
        import os
        import queue_combined_result as queue
        spec = importlib.util.spec_from_file_location("protected_policy", Path(__file__).with_name("verify-protected-pipeline-edits.py"))
        guard = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(guard)
        repository, main_sha = "hushh-labs/hushh-research", "b" * 40
        stale = {"authorization": {"native_teams": True}, "main": {"protected_pipeline_edit_users": ["revoked"]}}
        approved = {"main": {"protected_pipeline_edit_users": ["current-editor"]}}
        responses = {
            f"repos/{repository}/git/ref/heads/main": {"object": {"type": "commit", "sha": main_sha}},
            f"repos/{repository}/contents/config/ci-governance.json?ref={main_sha}": {
                "path": "config/ci-governance.json", "encoding": "base64",
                "content": base64.b64encode(json.dumps(approved).encode()).decode()},
        }
        with tempfile.TemporaryDirectory() as folder:
            event_path = Path(folder) / "event.json"
            candidate_policy = Path(folder) / "candidate-policy.json"
            candidate_policy.write_text(json.dumps({"main": {"protected_pipeline_edit_users": ["candidate-only"]}}))
            event = {"repository": {"full_name": repository}, "pull_request": {
                "base": {"sha": HEAD, "ref": "uat", "repo": {"full_name": repository}},
                "head": {"repo": {"full_name": repository}}}}
            env = {"GITHUB_EVENT_NAME": "pull_request", "GITHUB_REPOSITORY": repository,
                   "GITHUB_EVENT_PATH": str(event_path)}
            with patch("github_team_authority.local_policy", side_effect=lambda policy, **kw: policy), \
                 patch.dict(os.environ, env), patch.object(guard, "POLICY_PATH", candidate_policy), \
                 patch.object(guard.subprocess, "check_output", return_value=json.dumps(stale)), \
                 patch.object(queue, "api", side_effect=responses.__getitem__) as read_main:
                for branch in ("dev", "uat", "main", "uat-isolated"):
                    event["pull_request"]["base"]["ref"] = branch
                    event_path.write_text(json.dumps(event))
                    read_main.reset_mock()
                    selected = guard._load_policy()
                    self.assertEqual(selected, approved if branch in {"dev", "uat"} else stale)
                    self.assertEqual(read_main.call_count, 2 if branch in {"dev", "uat"} else 0)
                    if branch in {"dev", "uat"}:
                        for actor, expected in (("current-editor", 0), ("revoked", 1), ("candidate-only", 1)):
                            code, _ = guard.evaluate(changed_files=["scripts/ci/test_uat_exact_ci.py"], actor=actor,
                                allowed_users=guard.resolve_allowed_users(selected["main"]), protected_paths=["scripts/ci/"])
                            self.assertEqual(code, expected)
                        path = Path(__file__).resolve().parents[2] / ".agents/skills/repo-operations/scripts/pre_pr_readiness.py"
                        spec = importlib.util.spec_from_file_location("prepared_pr_readiness", path)
                        readiness = importlib.util.module_from_spec(spec)
                        spec.loader.exec_module(readiness)
                        with patch.object(readiness, "_capture", return_value=json.dumps(stale)):
                            context = {"base": HEAD, "base_ref": branch, "files": ["scripts/ci/test_uat_exact_ci.py"],
                                       "number": None, "author": "current-editor"}
                            self.assertTrue(readiness._protected(context)[0])
                            context["author"] = "candidate-only"
                            self.assertFalse(readiness._protected(context)[0])
                event["pull_request"]["base"]["ref"] = "uat"
                event_path.write_text(json.dumps(event))
                with patch.object(queue, "api", side_effect=queue.Refused("unavailable")), \
                     self.assertRaisesRegex(guard.GuardResolutionError, "Main editing policy is unavailable"):
                    guard._load_policy()
                # A fork cannot redirect policy authority, but ordinary fork
                # contributions must retain their existing admission behavior.
                event["pull_request"]["head"]["repo"]["full_name"] = "contributor/fork"
                event_path.write_text(json.dumps(event))
                self.assertEqual(guard._load_policy(), approved)
                for context in (event["repository"], event["pull_request"]["base"]["repo"]):
                    context["full_name"] = "foreign/repository"
                    event_path.write_text(json.dumps(event))
                    with self.assertRaisesRegex(guard.GuardResolutionError, "canonical Dev/UAT"):
                        guard._load_policy()
                    context["full_name"] = repository

    @staticmethod
    def owner():
        import github_team_authority
        return github_team_authority

    def setUp(self):
        self.team = self.owner()
        self.members = {slug: ['principal', 'operator'] for slug in self.team.TEAM_IDS}
        self.members['pipeline-editors'] = ['principal']

    def read(self, path):
        if path == 'user':
            return {'type': 'User', 'login': 'principal'}
        slug = path.split('/')[3]
        if '/members?' not in path:
            return {'slug': slug, 'id': self.team.TEAM_IDS[slug], 'parent': None}
        return [{'type': 'User', 'login': login, 'id': index + 1} for index, login in enumerate(self.members[slug])]

    def test_live_membership_replaces_stale_rosters_without_weakening_reviews(self):
        from copy import deepcopy
        policy = {name: {} for name in ('main', 'pr_train', 'uat_merge', 'dev', 'uat', 'production')}
        policy['main'] = {'merge_users': ['retired'], 'required_approving_reviews': 1, 'require_last_push_approval': True, 'require_code_owner_reviews': True}
        original = deepcopy(policy)
        with patch.dict('os.environ', {'GITHUB_ACTIONS': 'false'}):
            projected = self.team.local_policy(policy, actor='principal', read=self.read)
        self.assertEqual(projected['main']['merge_users'], ['operator', 'principal'])
        self.assertEqual(projected['main']['protected_pipeline_edit_users'], ['principal'])
        for key in ('required_approving_reviews', 'require_last_push_approval', 'require_code_owner_reviews'):
            self.assertEqual(projected['main'][key], original['main'][key])
        self.assertEqual(policy, original)
        self.members['deploy-production'] = ['principal']
        with patch.dict('os.environ', {'GITHUB_ACTIONS': 'false'}):
            projected = self.team.local_policy(policy, actor='principal', read=self.read)
        self.assertNotIn('operator', projected['main']['merge_users'])
        self.assertNotIn('operator', projected['production']['manual_dispatch_users'])

    def test_wrong_identity_inherited_partial_or_outsider_membership_refuses(self):
        from copy import deepcopy
        for defect in ('team', 'parent', 'duplicate', 'partial', 'empty', 'outsider'):

            def broken(path):
                row = deepcopy(self.read(path))
                if isinstance(row, dict):
                    if defect == 'team':
                        row['id'] += 1
                    if defect == 'parent':
                        row['parent'] = {'id': 1}
                elif defect == 'duplicate':
                    row.append(deepcopy(row[0]))
                elif defect == 'partial':
                    row *= 50
                elif defect == 'empty':
                    row.clear()
                elif defect == 'outsider' and '/deploy-production/' in path:
                    row.append({'type': 'User', 'login': 'outsider', 'id': 500})
                return row
            with self.subTest(defect=defect), self.assertRaises(self.team.Refused):
                self.team.read_teams(broken)

    def test_local_identity_and_hosted_credentials_cannot_be_substituted(self):
        with patch.dict('os.environ', {'GITHUB_ACTIONS': 'false'}), self.assertRaisesRegex(self.team.Refused, 'authenticated CLI'):
            self.team.local_policy({}, actor='operator', read=self.read)
        with patch.dict('os.environ', {'GITHUB_ACTIONS': 'true'}):
            with self.assertRaisesRegex(self.team.Refused, 'Main-owned'):
                self.team.local_policy({}, actor='principal', read=self.read)

    def test_committed_policy_enforces_exact_dual_key_owner_ring_ceiling(self):
        committed = json.loads(
            (Path(__file__).resolve().parents[2] / 'config/ci-governance.json').read_text(encoding='utf-8')
        )
        expected_ceiling = {'ankitkumarsingh1702', 'kushaltrivedi5'}
        auth = committed.get('authorization', {})
        self.assertTrue(auth.get('native_teams'))
        self.assertEqual(set(auth.get('owner_ring_ceiling_users', [])), expected_ceiling)
        self.assertEqual(len(auth.get('owner_ring_ceiling_users', [])), 2)
        self.assertEqual(auth.get('owner_ring_teams'), ['pipeline-editors', 'deploy-production'])

        maintainers = sorted([*expected_ceiling, 'RGlodAkshat', 'imsharukhan', 'DamriaNeelesh'])
        owner_ring = sorted(expected_ceiling)
        teams = {
            'allowed-maintainers-to-approve': maintainers,
            'deploy-dev': maintainers,
            'deploy-uat': maintainers,
            'pipeline-editors': owner_ring,
            'deploy-production': owner_ring,
        }
        self.team.require_team_invariants(teams, policy=committed)
        projected = self.team.project_policy(committed, teams)
        self.assertEqual(set(projected['main']['protected_pipeline_edit_users']), expected_ceiling)
        self.assertEqual(set(projected['main']['merge_users']), expected_ceiling)
        self.assertEqual(projected['pr_train']['review_bypass_users'], maintainers)

    def test_unapproved_user_in_owner_or_production_ring_fails_closed_immediately(self):
        committed = json.loads(
            (Path(__file__).resolve().parents[2] / 'config/ci-governance.json').read_text(encoding='utf-8')
        )
        expected_ceiling = ['ankitkumarsingh1702', 'kushaltrivedi5']
        maintainers = sorted([*expected_ceiling, 'msainani', 'RGlodAkshat', 'extra-engineer'])
        for protected_slug in ('pipeline-editors', 'deploy-production'):
            for unapproved in ('msainani', 'RGlodAkshat', 'extra-engineer'):
                with self.subTest(team=protected_slug, unapproved=unapproved):
                    teams = {
                        'allowed-maintainers-to-approve': maintainers,
                        'deploy-dev': maintainers,
                        'deploy-uat': maintainers,
                        'pipeline-editors': list(expected_ceiling),
                        'deploy-production': list(expected_ceiling),
                    }
                    teams[protected_slug] = sorted([*expected_ceiling, unapproved])
                    with self.assertRaisesRegex(
                        self.team.Refused, 'Owner/production team authority exceeds committed ceiling'
                    ):
                        self.team.require_team_invariants(teams, policy=committed)
                    with self.assertRaisesRegex(
                        self.team.Refused, 'Owner/production team authority exceeds committed ceiling'
                    ):
                        self.team.project_policy(committed, teams)

                    def read_drifted(path, roster=teams):
                        if path == 'user':
                            return {'type': 'User', 'login': 'kushaltrivedi5'}
                        slug = path.split('/')[3]
                        if '/members?' not in path:
                            return {'slug': slug, 'id': self.team.TEAM_IDS[slug], 'parent': None}
                        return [
                            {'type': 'User', 'login': login, 'id': idx + 1}
                            for idx, login in enumerate(roster[slug])
                        ]

                    with self.assertRaisesRegex(
                        self.team.Refused, 'Owner/production team authority exceeds committed ceiling'
                    ):
                        self.team.read_teams(read_drifted, policy=committed)
                    with patch.dict('os.environ', {'GITHUB_ACTIONS': 'false'}), self.assertRaisesRegex(
                        self.team.Refused, 'Owner/production team authority exceeds committed ceiling'
                    ):
                        self.team.local_policy(committed, actor='kushaltrivedi5', read=read_drifted)

        valid_teams = {
            'allowed-maintainers-to-approve': maintainers,
            'deploy-dev': maintainers,
            'deploy-uat': maintainers,
            'pipeline-editors': list(expected_ceiling),
            'deploy-production': list(expected_ceiling),
        }
        for bad_auth in (
            {'native_teams': True, 'owner_ring_ceiling_users': []},
            {'native_teams': True, 'owner_ring_ceiling_users': ['kushaltrivedi5', 'KUSHALTRIVEDI5']},
            {'native_teams': True, 'owner_ring_ceiling_users': ['bad login!']},
            {
                'native_teams': True,
                'owner_ring_ceiling_users': expected_ceiling,
                'owner_ring_teams': ['pipeline-editors'],
            },
            {
                'native_teams': True,
                'owner_ring_ceiling_users': expected_ceiling,
                'owner_ring_teams': ['pipeline-editors', 'deploy-production', 'unknown-team'],
            },
        ):
            with self.subTest(bad_auth=bad_auth), self.assertRaises(self.team.Refused):
                self.team.project_policy({**committed, 'authorization': bad_auth}, valid_teams)

    def test_committed_policy_local_policy_passes_against_live_github(self):
        import os
        import shutil
        import subprocess

        if os.environ.get('GITHUB_ACTIONS') == 'true':
            self.skipTest('Hosted GITHUB_ACTIONS runs enforce Main broker authority rather than human CLI local_policy')
        if not shutil.which('gh'):
            self.skipTest('gh CLI unavailable in offline environment')
        auth_check = subprocess.run(['gh', 'auth', 'status'], capture_output=True, text=True, timeout=15)
        if auth_check.returncode != 0:
            self.skipTest('gh CLI is not authenticated for live GitHub verification')

        committed = json.loads(
            (Path(__file__).resolve().parents[2] / 'config/ci-governance.json').read_text(encoding='utf-8')
        )
        expected_ceiling = {'ankitkumarsingh1702', 'kushaltrivedi5'}
        projected = self.team.local_policy(committed)
        self.assertTrue(projected['main']['protected_pipeline_edit_users'])
        self.assertTrue(projected['main']['merge_users'])
        self.assertTrue(set(projected['main']['protected_pipeline_edit_users']) <= expected_ceiling)
        self.assertTrue(set(projected['main']['merge_users']) <= expected_ceiling)
        self.assertTrue(set(projected['production']['manual_dispatch_users']) <= expected_ceiling)

class MainTeamPublisherTest(unittest.TestCase):

    def fixture(self):
        import github_team_authority as team
        run = {'id': 40, 'run_attempt': 2, 'head_sha': HEAD, 'name': 'PR Validation', 'path': '.github/workflows/ci.yml', 'event': 'pull_request', 'workflow_id': 20, 'repository': {'full_name': team.REPOSITORY}, 'status': 'completed', 'conclusion': 'success', 'run_started_at': '2026-11-06T10:00:00Z'}
        env = {'GITHUB_REPOSITORY': team.REPOSITORY, 'GITHUB_REF': 'refs/heads/main', 'GITHUB_EVENT_NAME': 'workflow_run', 'GITHUB_WORKFLOW_REF': f'{team.REPOSITORY}/{team.WORKFLOW}@refs/heads/main', 'GITHUB_RUN_ID': '50', 'GITHUB_RUN_ATTEMPT': '1', 'GITHUB_SHA': 'b' * 40}

        def read(path):
            if path.endswith('/runs/40'):
                return dict(run)
            if path.endswith('/workflows/ci.yml'):
                return {'path': run['path'], 'id': 20}
            if '/runs?head_sha=' in path:
                return {'total_count': 1, 'workflow_runs': [dict(run)]}
            if '/jobs?' in path:
                return {'total_count': 1, 'jobs': [{'name': 'CI Status Gate', 'status': 'completed', 'conclusion': run['conclusion'], 'run_id': 40, 'run_attempt': 2}]}
            self.fail(path)
        return (team, run, env, read)

    def test_start_is_pending_and_late_start_cannot_replace_completed_decision(self):
        team, run, env, read = self.fixture()
        with tempfile.TemporaryDirectory() as folder:
            event = Path(folder, 'event.json')
            env.update(GITHUB_EVENT_PATH=str(event), RUNNER_TEMP=folder)
            event.write_text(json.dumps({'action': 'in_progress', 'workflow_run': run}))
            self.assertEqual(team.publish_main(env, read=read)['state'], 'superseded-start-event')
            run['status'] = 'in_progress'
            event.write_text(json.dumps({'action': 'in_progress', 'workflow_run': run}))
            published = []
            result = team.publish_main(env, read=read, publish=lambda p: published.append(p) or 1)
            self.assertEqual(result['state'], 'in_progress')
            self.assertNotIn('conclusion', published[0])
            self.assertEqual(published[0]['status'], 'in_progress')

    def test_failure_or_newer_attempt_cannot_inherit_success(self):
        team, run, env, read = self.fixture()
        with tempfile.TemporaryDirectory() as folder:
            event = Path(folder, 'event.json')
            env.update(GITHUB_EVENT_PATH=str(event), RUNNER_TEMP=folder)
            event.write_text(json.dumps({'action': 'completed', 'workflow_run': run}))
            run['conclusion'] = 'failure'
            published = []
            result = team.publish_main(env, read=read, publish=lambda p: published.append(p) or 1)
            self.assertEqual(result['state'], 'failure')
            self.assertEqual(published[0]['conclusion'], 'failure')
            run['run_attempt'] = 3
            with self.assertRaisesRegex(team.Refused, 'attempt changed'):
                team.publish_main(env, read=read, publish=lambda p: self.fail('stale publication'))

    def test_success_requires_live_teams_and_complete_gate_and_main_origin(self):
        team, run, env, read = self.fixture()
        fixture = LiveTeamPolicyTest()
        fixture.setUp()
        synthetic_policy = {
            'authorization': {'native_teams': True},
            **{name: {} for name in ('main', 'pr_train', 'uat_merge', 'dev', 'uat', 'production')},
        }
        with tempfile.TemporaryDirectory() as folder:
            event = Path(folder, 'event.json')
            env.update(GITHUB_EVENT_PATH=str(event), RUNNER_TEMP=folder)
            event.write_text(json.dumps({'action': 'completed', 'workflow_run': run}))
            with patch.object(team, 'authorize_pr', return_value={'number': 1}) as authorize:
                unapproved = team.publish_main(env, read=read, memberships=fixture.read, publish=lambda p: 1)
                self.assertEqual(unapproved['state'], 'failure')
                self.assertIn('Owner/production team authority exceeds committed ceiling', unapproved['reason'])
                authorize.assert_not_called()

                result = team.publish_main(
                    env, read=read, memberships=fixture.read, publish=lambda p: 1, policy=synthetic_policy
                )
                self.assertEqual(result['state'], 'success')
                self.assertEqual(authorize.call_args.args[2]['main']['protected_pipeline_edit_users'], ['principal'])
            env['GITHUB_REF'] = 'refs/heads/dev'
            with self.assertRaisesRegex(team.Refused, 'Main-owned'):
                team.publish_main(env, read=read, memberships=fixture.read, policy=synthetic_policy)


    def _fetch(self, *outcomes):
        import github_team_authority as team
        with patch.object(team.subprocess, "run", side_effect=outcomes) as run, patch("sys.stderr"):
            try:
                return team.fetch_objects(HEAD, "b" * 40, HEAD), run
            except team.Refused as error:
                return error, run

    def test_object_download_recovers_once_from_a_timeout_or_transport_failure(self):
        for failure in (subprocess.TimeoutExpired("git", 90), subprocess.CalledProcessError(128, "git")):
            with self.subTest(type(failure).__name__):
                result, run = self._fetch(failure, None)
                self.assertIsNone(result)
                self.assertEqual(run.call_args_list[0], run.call_args_list[1])
                self.assertEqual(run.call_args.args[0], ["git", "fetch", "--no-tags", "origin", HEAD, "b" * 40])

    def test_object_download_succeeds_without_a_second_attempt(self):
        result, run = self._fetch(None)
        self.assertIsNone(result)
        self.assertEqual(run.call_count, 1)

    def test_object_download_refuses_when_both_attempts_fail(self):
        for failure in (subprocess.TimeoutExpired("git", 90), subprocess.CalledProcessError(128, "git")):
            with self.subTest(type(failure).__name__):
                result, run = self._fetch(failure, failure, None)
                self.assertIn("2 times", str(result))
                self.assertEqual(run.call_count, 2)

    def test_object_download_never_starts_for_an_unsafe_name(self):
        import github_team_authority as team
        for names in ((), ("--upload-pack=x",), (HEAD, "main")):
            with self.subTest(names), patch.object(team.subprocess, "run") as run:
                with self.assertRaises(team.Refused):
                    team.fetch_objects(*names)
                run.assert_not_called()

    def test_a_refused_download_authorizes_nothing(self):
        import github_team_authority as team
        import queue_combined_result as queue
        ref = "gh-readonly-queue/dev/pr-42"
        run = {"head_sha": HEAD, "head_branch": ref}
        def read(path):
            return {"object": {"sha": HEAD if path.endswith(ref) else "b" * 40}}
        with patch.object(queue, "queue_entries", return_value=[]), patch.object(queue, "authorize") as authorize, \
             patch.object(team.subprocess, "run", side_effect=subprocess.TimeoutExpired("git", 90)), patch("sys.stderr"):
            with self.assertRaisesRegex(team.Refused, "timed out 2 times"):
                team.authorize_queue(read, run, {})
        authorize.assert_not_called()

    def test_both_download_attempts_leave_time_inside_the_job_limit(self):
        import github_team_authority as team
        workflow = (Path(__file__).resolve().parents[2] / team.WORKFLOW).read_text(encoding="utf-8")
        minutes = int(re.search(r"timeout-minutes: (\d+)", workflow)[1])
        self.assertLessEqual(team.FETCH_ATTEMPTS * team.FETCH_TIMEOUT_SECONDS, minutes * 60 - 90)

    def test_run_pr_association_cannot_be_replaced_by_another_pr_sharing_its_sha(self):
        import github_team_authority as team
        import queue_combined_result as queue
        guard = queue._module("verify-protected-pipeline-edits.py", "team_test_guard")
        run = {"head_sha": HEAD, "head_branch": "feature", "head_repository": {"full_name": team.REPOSITORY},
               "pull_requests": [{"number": 42, "head": {"sha": HEAD}}]}
        pr = {"state": "open", "number": 42, "head": {"sha": HEAD, "ref": "feature", "repo": {"full_name": team.REPOSITORY}},
              "base": {"sha": "b" * 40, "ref": "dev", "repo": {"full_name": team.REPOSITORY}}, "user": {"login": "member"}}
        policy = {"main": {"protected_pipeline_paths": ["scripts/ci/"], "protected_pipeline_edit_users": ["principal"]}}
        def read(path):
            self.assertEqual(path, f"repos/{team.REPOSITORY}/pulls/42")
            return pr
        with patch.object(team, "fetch_objects"), patch.object(queue, "_module", return_value=guard), \
             patch.object(queue, "git", return_value="app.py"), \
             patch.object(guard, "authored_change_base", return_value="b" * 40), \
             patch.object(guard, "semantic_pipeline_changes", return_value=[]):
            self.assertEqual(team.authorize_pr(read, run, policy)["number"], 42)
            pr["head"]["ref"] = "different-source"
            with self.assertRaisesRegex(team.Refused, "repository or destination"):
                team.authorize_pr(read, run, policy)

    def test_authorize_pr_resolves_unique_fork_run_and_rejects_same_repo_empty_pulls(self):
        import github_team_authority as team
        import queue_combined_result as queue
        guard = queue._module("verify-protected-pipeline-edits.py", "team_fork_test_guard")
        fork_repo = "external-dev/hushh-research"
        run = {
            "event": "pull_request",
            "head_sha": HEAD,
            "head_branch": "fix/phone",
            "head_repository": {"full_name": fork_repo, "owner": {"login": "external-dev"}},
            "created_at": "2026-12-03T16:49:35Z",
            "pull_requests": [],
        }
        pr = {
            "state": "open",
            "number": 10412,
            "created_at": "2026-12-03T14:42:49Z",
            "closed_at": None,
            "head": {"sha": HEAD, "ref": "fix/phone", "repo": {"full_name": fork_repo}},
            "base": {"sha": "b" * 40, "ref": "dev", "repo": {"full_name": team.REPOSITORY}},
            "user": {"login": "external-dev"},
        }
        policy = {"main": {"protected_pipeline_paths": ["scripts/ci/"], "protected_pipeline_edit_users": ["principal"]}}

        def read(path):
            if "/pulls?" in path:
                return [pr]
            self.assertEqual(path, f"repos/{team.REPOSITORY}/pulls/10412")
            return pr

        with patch.object(team, "fetch_objects"), patch.object(queue, "_module", return_value=guard), \
             patch.object(queue, "git", return_value="app.py"), \
             patch.object(guard, "authored_change_base", return_value="b" * 40), \
             patch.object(guard, "semantic_pipeline_changes", return_value=[]):
            self.assertEqual(team.authorize_pr(read, run, policy)["number"], 10412)
            same_repo_run = {**run, "head_repository": {"full_name": team.REPOSITORY, "owner": {"login": "hushh-labs"}}}
            with self.assertRaisesRegex(team.Refused, "lacks its PR association"):
                team.authorize_pr(read, same_repo_run, policy)

    def test_queue_broker_unmasks_structured_refusals_without_leaking_unexpected_errors(self):
        import contextlib
        import io
        import os
        import sys
        import deployment_security as gate
        import github_team_authority as team
        import queue_combined_result as queue

        owner = queue._module("verify-queue-entry-reuses-pr-validation.py", "broker_refusal_owner")
        run = {"head_branch": "gh-readonly-queue/dev/pr-10411-" + HEAD, "head_sha": HEAD}
        responses = {
            f"repos/{team.REPOSITORY}/git/ref/heads/{run['head_branch']}": {"object": {"sha": HEAD}},
            f"repos/{team.REPOSITORY}/git/ref/heads/dev": {"object": {"sha": "b" * 40}},
        }
        for failure, expected_reason in (
            (queue.Refused("Queued PR needs current review or its owner's explicit self-approval"),
             "Queued PR needs current review or its owner's explicit self-approval"),
            (owner.QueueEntryRejected("PR Validation run 99 concluded failure"),
             "PR Validation run 99 concluded failure"),
            (ValueError("sensitive-internal-detail"), "configuration unavailable"),
        ):
            with self.subTest(failure=type(failure).__name__):
                with patch.object(queue, "queue_entries", side_effect=failure):
                    if isinstance(failure, ValueError) and not isinstance(failure, queue.Refused):
                        with self.assertRaises(ValueError):
                            team.authorize_queue(responses.__getitem__, run, {})
                    else:
                        with self.assertRaisesRegex(team.Refused, expected_reason):
                            team.authorize_queue(responses.__getitem__, run, {})
                stdout = io.StringIO()
                env = {
                    "GH_TOKEN": "synthetic-token",
                    "DEPLOY_SECURITY_REQUEST": json.dumps({
                        "kind": "queue", "phase": "admission", "id": 1, "run_attempt": 1, "head_sha": HEAD
                    }),
                }
                raised = team.Refused(expected_reason) if expected_reason != "configuration unavailable" else failure
                with patch.dict(os.environ, env, clear=True), \
                     patch.object(sys, "argv", ["deployment_security.py"]), \
                     patch.object(team, "produce_queue_request", side_effect=raised), \
                     contextlib.redirect_stdout(stdout):
                    self.assertEqual(gate.main(), 1)
                self.assertEqual(stdout.getvalue().strip(), f"Deployment security refused: {expected_reason}")
                self.assertNotIn("sensitive-internal-detail", stdout.getvalue())

    def test_produce_queue_request_accepts_active_runner_gap_and_refuses_terminal_or_mutated_runs(self):
        import deployment_security as gate
        import github_team_authority as team

        request = {
            "kind": "queue",
            "phase": "admission",
            "id": 4201,
            "run_attempt": 1,
            "head_sha": HEAD,
        }
        producer = {
            "repository": team.REPOSITORY,
            "run_id": 9901,
            "attempt": 1,
            "workflow_path": team.WORKFLOW,
            "workflow_sha": "b" * 40,
        }
        # Exercise status transitions with a valid roster under the real dual-key ceiling.
        policy = json.loads(team.POLICY_PATH.read_text(encoding="utf-8"))
        owners = policy["authorization"]["owner_ring_ceiling_users"]
        teams = {slug: list(owners) for slug in team.TEAM_IDS}
        decision = {"repository": team.REPOSITORY, "branch": "dev", "head": HEAD, "members": []}
        env = {"CI_TEAM_MEMBERS_TOKEN": "synthetic-members-token"}

        def make_source(**overrides):
            base = {
                "id": 4201,
                "run_attempt": 1,
                "head_sha": HEAD,
                "head_branch": f"gh-readonly-queue/dev/pr-11856-{HEAD}",
                "event": "merge_group",
                "name": "Queue Validation",
                "path": ".github/workflows/queue-validation.yml",
                "workflow_id": 20,
                "repository": {"full_name": team.REPOSITORY},
                "status": "in_progress",
                "conclusion": None,
                "run_started_at": "2026-12-24T13:00:00Z",
                "updated_at": "2026-12-24T13:00:10Z",
            }
            base.update(overrides)
            return base

        # 1. Every active non-terminal merge_group status passes (including the
        # runner-acquisition gap between request-admission and admission).
        for status in ("in_progress", "queued", "waiting", "pending", "requested"):
            with self.subTest(initial_status=status):
                source = make_source(status=status)
                with patch.object(gate, "verify_run", return_value=producer), \
                     patch.object(team, "source_identity", return_value=copy.deepcopy(source)), \
                     patch.object(team, "team_reader", return_value=lambda _: []), \
                     patch.object(team, "read_teams", return_value=copy.deepcopy(teams)) as membership, \
                     patch.object(team, "authorize_queue", return_value=copy.deepcopy(decision)) as authz:
                    receipt = team.produce_queue_request(env, self.fail, request)
                self.assertEqual(receipt["schema_version"], 1)
                self.assertEqual(receipt["request"], request)
                self.assertEqual(receipt["producer"], producer)
                self.assertEqual(receipt["decision"], decision)
                authz.assert_called_once()
                self.assertEqual(
                    [call.kwargs.get("policy") for call in membership.call_args_list],
                    [policy, policy],
                )

        # 2. Benign status & updated_at transitions across runner handoffs during
        # authorize_queue pass while keeping every identity field identical.
        for before_status, after_status in (
            ("queued", "in_progress"),
            ("waiting", "in_progress"),
            ("in_progress", "queued"),
        ):
            with self.subTest(transition=f"{before_status}->{after_status}"):
                before = make_source(status=before_status, updated_at="2026-12-24T13:00:10Z")
                after = make_source(status=after_status, updated_at="2026-12-24T13:01:08Z")
                with patch.object(gate, "verify_run", return_value=producer), \
                     patch.object(team, "source_identity", side_effect=[before, after]), \
                     patch.object(team, "team_reader", return_value=lambda _: []), \
                     patch.object(team, "read_teams", return_value=copy.deepcopy(teams)), \
                     patch.object(team, "authorize_queue", return_value=copy.deepcopy(decision)):
                    receipt = team.produce_queue_request(env, self.fail, request)
                self.assertEqual(receipt["decision"], decision)

        # 3. Fail closed before reading teams or authorizing on terminal,
        # non-active, concluded, or non-merge_group source runs.
        for label, overrides in (
            ("completed_success", {"status": "completed", "conclusion": "success"}),
            ("completed_failure", {"status": "completed", "conclusion": "failure"}),
            ("completed_cancelled", {"status": "completed", "conclusion": "cancelled"}),
            ("completed_none", {"status": "completed", "conclusion": None}),
            ("action_required", {"status": "action_required", "conclusion": None}),
            ("stale", {"status": "stale", "conclusion": None}),
            ("empty_status", {"status": "", "conclusion": None}),
            ("missing_status", {"status": None, "conclusion": None}),
            ("queued_with_conclusion", {"status": "queued", "conclusion": "cancelled"}),
            ("in_progress_with_conclusion", {"status": "in_progress", "conclusion": "failure"}),
            ("wrong_event_in_progress", {"event": "pull_request", "status": "in_progress"}),
            ("wrong_event_queued", {"event": "pull_request", "status": "queued"}),
        ):
            with self.subTest(refused_initial=label):
                source = make_source(**overrides)
                with patch.object(gate, "verify_run", return_value=producer), \
                     patch.object(team, "source_identity", return_value=source), \
                     patch.object(team, "team_reader", side_effect=AssertionError("team_reader reached")), \
                     patch.object(team, "authorize_queue", side_effect=AssertionError("authorize_queue reached")):
                    with self.assertRaisesRegex(
                        team.Refused, "Merge authorization needs the current running queue attempt"
                    ):
                        team.produce_queue_request(env, self.fail, request)

        # 4. Fail closed if the queue run becomes terminal or mutates identity
        # fields while authorize_queue is executing.
        for label, after_overrides in (
            ("cancelled_mid_auth", {"status": "completed", "conclusion": "cancelled"}),
            ("failed_mid_auth", {"status": "completed", "conclusion": "failure"}),
            ("completed_mid_auth", {"status": "completed", "conclusion": "success"}),
            ("concluded_while_queued", {"status": "queued", "conclusion": "cancelled"}),
            ("branch_mutated", {"status": "in_progress", "head_branch": f"gh-readonly-queue/main/pr-11856-{HEAD}"}),
            ("started_at_mutated", {"status": "in_progress", "run_started_at": "2026-12-24T13:05:00Z"}),
        ):
            with self.subTest(refused_after=label):
                before = make_source(status="queued", updated_at="2026-12-24T13:00:10Z")
                after = make_source(updated_at="2026-12-24T13:01:08Z", **after_overrides)
                with patch.object(gate, "verify_run", return_value=producer), \
                     patch.object(team, "source_identity", side_effect=[before, after]), \
                     patch.object(team, "team_reader", return_value=lambda _: []), \
                     patch.object(team, "read_teams", return_value=copy.deepcopy(teams)), \
                     patch.object(team, "authorize_queue", return_value=copy.deepcopy(decision)):
                    with self.assertRaisesRegex(
                        team.Refused, "Queue or membership changed during authorization"
                    ):
                        team.produce_queue_request(env, self.fail, request)

        # 5. Membership drift during authorization still fails closed.
        before = make_source(status="queued")
        after = make_source(status="in_progress", updated_at="2026-12-24T13:01:08Z")
        mutated_teams = copy.deepcopy(teams)
        mutated_teams["deploy-dev"].append("intruder")
        with patch.object(gate, "verify_run", return_value=producer), \
             patch.object(team, "source_identity", side_effect=[before, after]), \
             patch.object(team, "team_reader", return_value=lambda _: []), \
             patch.object(team, "read_teams", side_effect=[copy.deepcopy(teams), mutated_teams]), \
             patch.object(team, "authorize_queue", return_value=copy.deepcopy(decision)):
            with self.assertRaisesRegex(
                team.Refused, "Queue or membership changed during authorization"
            ):
                team.produce_queue_request(env, self.fail, request)


class TeamCheckLifecycleTest(unittest.TestCase):

    def test_start_barrier_uses_pr_run_head_not_synthetic_merge_sha(self):
        import github_team_authority as team

        env = {'GITHUB_ACTIONS':'true','GITHUB_REPOSITORY':team.REPOSITORY,
               'GITHUB_EVENT_NAME':'pull_request','GITHUB_RUN_ID':'40',
               'GITHUB_RUN_ATTEMPT':'2','GITHUB_SHA':'b'*40}
        run = {'event':'pull_request','head_sha':HEAD}
        with patch.object(team,'consume_main',return_value={'state':'in_progress'}) as consume:
            team.await_start(env,read=lambda _:run)
            self.assertEqual(consume.call_args.args[1],{'id':40,'run_attempt':2,'head_sha':HEAD})
        env['GITHUB_EVENT_NAME'] = 'merge_group'
        with self.assertRaisesRegex(team.Refused,'queue source changed'):
            team.await_start(env,read=lambda _:{'event':'merge_group','head_sha':HEAD})

    def test_receipt_consumer_requires_main_provenance_exact_attempt_digest_and_phase(self):
        import copy
        import hashlib
        import io
        import zipfile
        import github_team_authority as team

        stamp = '2026-11-07T01:00:00Z'
        source = {'id':40,'run_attempt':2,'head_sha':HEAD,'name':'PR Validation',
                  'path':team.SOURCE_WORKFLOWS['PR Validation'],'workflow_id':20,'event':'pull_request',
                  'repository':{'full_name':team.REPOSITORY},'run_started_at':stamp,'status':'in_progress'}
        identity = {'run_id':40,'attempt':2,'sha':HEAD,'workflow':source['path']}
        producer = {'run_id':50,'attempt':1,'sha':'b'*40,'workflow':team.WORKFLOW}
        run = {'id':50,'run_attempt':1,'head_sha':'b'*40,'workflow_id':30,'path':team.WORKFLOW,
               'head_branch':'main','event':'workflow_run','status':'completed','conclusion':'success',
               'repository':{'full_name':team.REPOSITORY},'head_repository':{'full_name':team.REPOSITORY},
               'run_started_at':stamp,'updated_at':stamp}
        check = {'id':4,'name':team.CHECK,'app':{'id':15368},'head_sha':HEAD,'status':'in_progress',
                 'external_id':team.encode_binding(identity,producer),
                 'details_url':f'https://github.com/{team.REPOSITORY}/actions/runs/50'}
        receipt = {'schema_version':1,'source':identity,'producer':producer,'check_id':4,
                   'state':'in_progress','recorded_at':stamp}
        buffer = io.BytesIO()
        with zipfile.ZipFile(buffer,'w') as archive:
            archive.writestr('team-authorization.json',json.dumps(receipt))
        raw = buffer.getvalue()
        artifact = {'id':9,'name':'team-authorization-50-1','expired':False,'workflow_run':{'id':50},
                    'size_in_bytes':len(raw),'digest':'sha256:'+hashlib.sha256(raw).hexdigest()}
        def fixture():
            prefix = f'repos/{team.REPOSITORY}'
            return {f'{prefix}/actions/runs/40':copy.deepcopy(source),
                    f'{prefix}/actions/workflows/ci.yml':{'id':20,'path':source['path']},
                    f'{prefix}/actions/workflows/ci.yml/runs?head_sha={HEAD}&per_page=100':{'total_count':1,'workflow_runs':[copy.deepcopy(source)]},
                    f'{prefix}/commits/{HEAD}/check-runs?check_name=Team%20Authorization%20Gate&filter=all&per_page=100':{'total_count':1,'check_runs':[copy.deepcopy(check)]},
                    f'{prefix}/actions/runs/50':copy.deepcopy(run),
                    f'{prefix}/actions/workflows/deployment-security.yml':{'id':30,'path':team.WORKFLOW},
                    f"{prefix}/compare/{'b'*40}...main?per_page=1&page=2":{'status':'ahead','merge_base_commit':{'sha':'b'*40}},
                    f'{prefix}/actions/runs/50/attempts/1/jobs?per_page=100':{'total_count':1,'jobs':[{'name':'Verify live team authority','run_id':50,'run_attempt':1,'status':'completed','conclusion':'success'}]},
                    f'{prefix}/actions/runs/50/artifacts?per_page=100':{'total_count':1,'artifacts':[copy.deepcopy(artifact)]}}
        for fault in (None,'source_attempt','producer_attempt','producer_branch','digest','phase'):
            with self.subTest(fault=fault):
                responses = fixture()
                if fault == 'source_attempt':
                    responses[f'repos/{team.REPOSITORY}/actions/runs/40']['run_attempt'] = 3
                if fault in ('producer_attempt','producer_branch'):
                    responses[f'repos/{team.REPOSITORY}/actions/runs/50'][{'producer_attempt':'run_attempt','producer_branch':'head_branch'}[fault]] = 2 if fault == 'producer_attempt' else 'dev'
                if fault == 'digest':
                    responses[f'repos/{team.REPOSITORY}/actions/runs/50/artifacts?per_page=100']['artifacts'][0]['digest'] = 'sha256:'+'0'*64
                def invoke():
                    return team.consume_main(responses.__getitem__, source,
                                             state='success' if fault == 'phase' else 'in_progress', archive=lambda _: raw)
                if fault is None:
                    self.assertEqual(invoke(),receipt)
                else:
                    with self.assertRaises(team.Refused):
                        invoke()
        # A published failure can prove ownership for repair, never admission.
        responses = fixture()
        responses[f'repos/{team.REPOSITORY}/actions/runs/50']['conclusion'] = 'failure'
        responses[f'repos/{team.REPOSITORY}/actions/runs/50/attempts/1/jobs?per_page=100']['jobs'][0]['conclusion'] = 'failure'
        failed = {**receipt,'state':'failure'}
        buffer = io.BytesIO()
        with zipfile.ZipFile(buffer,'w') as archive:
            archive.writestr('team-authorization.json',json.dumps(failed))
        raw_failed = buffer.getvalue()
        artifact = responses[f'repos/{team.REPOSITORY}/actions/runs/50/artifacts?per_page=100']['artifacts'][0]
        artifact.update(size_in_bytes=len(raw_failed),digest='sha256:'+hashlib.sha256(raw_failed).hexdigest())
        self.assertEqual(team.main_publication(responses.__getitem__,producer,archive=lambda _:raw_failed,
                                              allow_failed_observation=True)[0],failed)
        with self.assertRaisesRegex(team.Refused,'authorization failed'):
            team.consume_main(responses.__getitem__,source,archive=lambda _:raw_failed)

    def test_real_github_external_id_limit_preserves_exact_binding_and_reuses_check(self):
        import io
        from types import SimpleNamespace
        import github_team_authority as team

        source = {'run_id': 42331487365, 'attempt': 2, 'sha': HEAD, 'workflow': team.SOURCE_WORKFLOWS['PR Validation']}
        producer = {'run_id': 42331514168, 'attempt': 1, 'sha': 'b' * 40, 'workflow': team.WORKFLOW}
        encoded = team.encode_binding(source, producer)
        self.assertLessEqual(len(encoded), 255)
        self.assertEqual(team.decode_binding(encoded[:255]), {'source': source, 'producer': producer})
        checks, writes = [], []
        def read(path):
            if '/check-runs?' in path:
                return {'total_count': len(checks), 'check_runs': checks}
            return {'path': team.WORKFLOW, 'head_branch': 'main', 'event': 'workflow_run',
                    'head_sha': producer['sha'], 'repository': {'full_name': team.REPOSITORY}}
        def opened(request, **kwargs):
            body = json.loads(request.data)
            writes.append(request.method)
            if request.method == 'POST':
                checks.append({**body, 'id': 4, 'app': {'id': 15368}, 'external_id': body['external_id'][:255]})
            else:
                checks[0].update(body)
            return io.BytesIO(b'{"id":4}')
        payload = {'name': team.CHECK, 'head_sha': HEAD, 'status': 'in_progress', 'external_id': encoded}
        with patch.object(team.urllib.request, 'build_opener', return_value=SimpleNamespace(open=opened)):
            team.write_check('fixture', payload, read=read)
            team.write_check('fixture', {**payload, 'status': 'completed', 'conclusion': 'success'}, read=read)
        self.assertEqual(writes, ['POST', 'PATCH'])
        self.assertEqual(len(checks), 1)

    def test_truncated_duplicate_requires_immutable_main_publication_before_adoption(self):
        import io
        from types import SimpleNamespace
        import github_team_authority as team

        source = {'run_id': 42331487365, 'attempt': 1, 'sha': HEAD, 'workflow': team.SOURCE_WORKFLOWS['PR Validation']}
        producer = {'run_id': 42331514168, 'attempt': 1, 'sha': 'b' * 40, 'workflow': team.WORKFLOW}
        binding = {'source': source, 'producer': producer}
        legacy = json.dumps(binding, sort_keys=True, separators=(',', ':'))[:255]
        self.assertEqual(len(legacy), 255)
        rows = [{'id': key, 'name': team.CHECK, 'app': {'id':15368}, 'external_id':legacy,
                 'details_url':f"https://github.com/{team.REPOSITORY}/actions/runs/{producer['run_id']}"} for key in (3, 4)]
        def read(path):
            if '/check-runs?' in path:
                return {'total_count':len(rows), 'check_runs':rows}
            return {'id': producer['run_id'], 'run_attempt':1, 'head_sha':producer['sha'],
                    'path':team.WORKFLOW, 'head_branch':'main','event':'workflow_run', 'repository':{'full_name':team.REPOSITORY}}
        # A forged/unreadable legacy observation must refuse before a write.
        with patch.object(team, 'main_publication', side_effect=team.Refused('Main proof unavailable')), \
             patch.object(team.urllib.request, 'build_opener') as opened:
            with self.assertRaisesRegex(team.Refused, 'Main proof unavailable'):
                team.write_check('fixture', {'head_sha':HEAD,'external_id':team.encode_binding(source,producer)}, read=read)
            opened.assert_not_called()
        records = iter(({'source':source,'producer':producer,'check_id':3}, {'source':source,'producer':producer,'check_id':4}))
        writes = []
        def opened(request, **kwargs):
            writes.append((request.method, request.full_url))
            return io.BytesIO(json.dumps({'id':3,'name':'Team authority observation (superseded)'} if request.full_url.endswith('/3') else {'id':4}).encode())
        with patch.object(team, 'main_publication', side_effect=lambda *args, **kwargs: (next(records), {})), \
             patch.object(team.urllib.request, 'build_opener', return_value=SimpleNamespace(open=opened)):
            self.assertEqual(team.write_check('fixture', {'head_sha':HEAD,'external_id':team.encode_binding(source,producer)}, read=read), 4)
        self.assertEqual([url.rsplit('/',1)[-1] for _,url in writes], ['4','3'])
        # Resume a confirmed canonical update after an uncertain retirement.
        rows[1]['external_id'] = team.encode_binding(source,producer)
        with patch.object(team, 'main_publication', return_value=({'source':source,'producer':producer,'check_id':3}, {})), \
             patch.object(team.urllib.request, 'build_opener', return_value=SimpleNamespace(open=opened)):
            self.assertEqual(team.write_check('fixture', {'head_sha':HEAD,'external_id':team.encode_binding(source,producer)}, read=read), 4)
        self.assertEqual([url.rsplit('/',1)[-1] for _,url in writes[-2:]], ['4','3'])

    def test_publication_reconciles_the_existing_main_check_and_never_replays_uncertain_post(self):
        import io
        from types import SimpleNamespace
        import github_team_authority as team
        producer = {'run_id': 50, 'attempt': 1, 'sha': 'b' * 40, 'workflow': team.WORKFLOW}
        payload = {'name': team.CHECK, 'head_sha': HEAD, 'status': 'in_progress', 'external_id': json.dumps({'source': {'sha': HEAD}, 'producer': producer})}
        checks, writes = ([], [])

        def read(path):
            if '/check-runs?' in path:
                return {'total_count': len(checks), 'check_runs': checks}
            return {'path': team.WORKFLOW, 'head_branch': 'main', 'event': 'workflow_run', 'head_sha': 'b' * 40, 'repository': {'full_name': team.REPOSITORY}}

        def opened(request, **kwargs):
            writes.append((request.method, request.full_url, json.loads(request.data)))
            return io.BytesIO(b'{"id": 4}')
        with patch.object(team.urllib.request, 'build_opener', return_value=SimpleNamespace(open=opened)):
            self.assertEqual(team.write_check('fixture', payload, read=read), 4)
            checks.append({'id': 4, 'name': team.CHECK, 'app': {'id': 15368}, 'external_id': payload['external_id']})
            self.assertEqual(team.write_check('fixture', {**payload, 'status': 'completed', 'conclusion': 'success'}, read=read), 4)
        self.assertEqual([method for method, _, _ in writes], ['POST', 'PATCH'])
        self.assertNotIn('head_sha', writes[-1][2])
        with patch.object(team.urllib.request, 'build_opener', return_value=SimpleNamespace(open=lambda *args, **kwargs: (_ for _ in ()).throw(TimeoutError()))):
            with self.assertRaisesRegex(team.Refused, 'uncertain'):
                team.write_check('fixture', payload, read=read)

class HeadShaIndexRetryTest(unittest.TestCase):
    def _fixture(self):
        import github_team_authority as team

        run_payload = {
            "id": 9101,
            "run_attempt": 1,
            "head_sha": HEAD,
            "path": ".github/workflows/queue-validation.yml@refs/heads/dev",
            "event": "merge_group",
            "workflow_id": 202,
            "run_started_at": "2026-12-27T09:51:12Z",
            "repository": {"full_name": team.REPOSITORY},
        }
        other_run = {
            **run_payload,
            "id": 9100,
            "run_started_at": "2026-12-27T09:50:00Z",
        }
        listing_path = (
            f"repos/{team.REPOSITORY}/actions/workflows/queue-validation.yml"
            f"/runs?head_sha={HEAD}&per_page=100"
        )
        base = {
            f"repos/{team.REPOSITORY}/actions/runs/9101": run_payload,
            f"repos/{team.REPOSITORY}/actions/workflows/queue-validation.yml": {
                "id": 202,
                "path": ".github/workflows/queue-validation.yml",
            },
        }
        return team, run_payload, other_run, listing_path, base

    def test_source_identity_retries_transient_empty_or_missing_head_sha_listing(self):
        team, run_payload, other_run, listing_path, base = self._fixture()
        for responses, expected_sleeps in (
            (
                [
                    {"total_count": 0, "workflow_runs": []},
                    {"total_count": 1, "workflow_runs": [run_payload]},
                ],
                [1],
            ),
            (
                [
                    {"total_count": 1, "workflow_runs": [other_run]},
                    {"total_count": 0, "workflow_runs": []},
                    {"total_count": 2, "workflow_runs": [other_run, run_payload]},
                ],
                [1, 2],
            ),
        ):
            with self.subTest(expected_sleeps=expected_sleeps):
                replies = iter(responses)
                sleeps = []

                def read(path, replies=replies):
                    if path == listing_path:
                        return next(replies)
                    return base[path]

                resolved = team.source_identity(
                    read,
                    {"id": 9101, "run_attempt": 1, "head_sha": HEAD},
                    sleep=sleeps.append,
                )
                self.assertEqual(resolved["id"], 9101)
                self.assertEqual(sleeps, expected_sleeps)

    def test_source_identity_fails_closed_after_persistent_empty_head_sha_listing(self):
        team, _, _, listing_path, base = self._fixture()
        calls = 0
        sleeps = []

        def read(path):
            nonlocal calls
            if path == listing_path:
                calls += 1
                return {"total_count": 0, "workflow_runs": []}
            return base[path]

        with self.assertRaisesRegex(team.Refused, "Current validation chronology is unavailable"):
            team.source_identity(
                read,
                {"id": 9101, "run_attempt": 1, "head_sha": HEAD},
                sleep=sleeps.append,
            )
        self.assertEqual(calls, 4)
        self.assertEqual(sleeps, [1, 2, 4])


if __name__ == "__main__":
    unittest.main()
