"""The backend runner retains every test without a native oversized argv."""

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from web_ci_lane_fixture import ROOT, _bash


class ProtocolManifestTransportTest(unittest.TestCase):
    def _run_manifest(self, manifest, partition=None, missing=(), shard=None, failure=0):
        with tempfile.TemporaryDirectory(prefix="protocol-manifest-") as temporary:
            root = Path(temporary)
            for test_path in set(manifest) - set(missing):
                target = root / test_path
                target.parent.mkdir(parents=True, exist_ok=True)
                target.touch()
            (root / "manifest.txt").write_text("\n".join(manifest) + "\n")
            scratch = root / "scratch"
            scratch.mkdir()
            log = root / "calls.jsonl"
            (root / "pytest.py").write_text(
                "import json,os,sys\n"
                "from pathlib import Path\n"
                "assert len(' '.join(sys.argv)) < 4096, 'native argv is oversized'\n"
                "args=[]\n"
                "for arg in sys.argv[1:]:\n"
                "    args.extend(Path(arg[1:]).read_text().splitlines() if arg.startswith('@') else [arg])\n"
                "with open(os.environ['PYTEST_TRANSPORT_LOG'],'a') as log:\n"
                "    log.write(json.dumps(args)+'\\n')\n"
                f"sys.exit({failure} if '-n' in args else 0)\n"
            )
            env = {
                **os.environ, "PYTHON_BIN": sys.executable,
                "PYTEST_TRANSPORT_LOG": str(log),
                "TMPDIR": str(scratch),
            }
            env.pop("PROTOCOL_TEST_PARTITION", None)
            env.pop("PROTOCOL_DATABASE_SHARD_COUNT", None)
            env.pop("PROTOCOL_DATABASE_SHARD_INDEX", None)
            env.pop("ONE_COMMAND_TEST_DATABASE_URL", None)
            env.pop("ONE_COMMAND_TEST_PG_MANIFEST", None)
            env.pop("OFFLINE_DB_PATH", None)
            if partition is not None:
                env["PROTOCOL_TEST_PARTITION"] = partition
            if shard is not None:
                env.update(shard)
            result = subprocess.run(
                [_bash(), str(ROOT / "consent-protocol/scripts/run-test-ci.sh"), "manifest.txt"],
                cwd=root, env=env, capture_output=True, text=True, timeout=30,
            )
            calls = [json.loads(line) for line in log.read_text().splitlines()] if log.exists() else []
            self.assertEqual(list(scratch.iterdir()), [], "Runner leaked temporary arguments or offline state")
            return result, calls

    def test_backend_collects_independent_checks_after_successful_setup(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            for name in ("consent-protocol/scripts/ci/backend-check.sh", "scripts/ci/validation-results.sh"):
                target = root / name
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text((ROOT / name).read_text())
            for name in ("sync_runtime_requirements.sh", "run-test-ci.sh"):
                (root / "consent-protocol/scripts" / name).write_text('echo "$0" >> "$CHECK_LOG"\n')
            binaries = root / "bin"
            binaries.mkdir()
            for name in ("uv", "node"):
                stub = binaries / name
                stub.write_text("""#!/bin/bash
echo "$*" >> "$CHECK_LOG"
case "$*" in
  'sync '*) exit "${SETUP_STATUS:-0}" ;;
  *generate_capability_graph*|*'ruff check'*) exit 1 ;;
esac
""")
                stub.chmod(0o755)
            log = root / "checks"
            env = {**os.environ, "PATH": f"{binaries}{os.pathsep}{os.environ['PATH']}", "CHECK_LOG": str(log)}
            command = [_bash(), "scripts/ci/backend-check.sh"]
            result = subprocess.run(command, cwd=root / "consent-protocol", env=env, capture_output=True, text=True)
            self.assertEqual(result.returncode, 1)
            self.assertIn("run-test-ci.sh", log.read_text())
            self.assertIn("Capability graph (exit 1)", result.stderr)
            self.assertIn("Python lint (exit 1)", result.stderr)
            log.unlink()
            result = subprocess.run(command, cwd=root / "consent-protocol", env={**env, "SETUP_STATUS": "1"}, capture_output=True, text=True)
            self.assertEqual(result.returncode, 1)
            self.assertEqual(log.read_text().splitlines(), ["sync --frozen --group dev"])

    # Every independent check, by a fragment only its own command contains.
    STATIC_CHECKS = (
        "sync_runtime_requirements.sh", "generate_capability_graph.py", "generate_plg_observation_contract.py",
        "generate_capability_run_schema_contracts.py", "generate_location_onboarding_runtime_schema_contracts.py",
        "generate_scope_commerce_schema_contracts.py", "generate_emoji_reactions.py", "one_voice_instruction_budget.py",
        "generate-one-location-workflow-card-catalog.mjs", "ruff check", "mypy",
        *(SECURITY := ("bandit -r hushh_mcp/services/", "-x hushh_mcp/services/")),
    )

    def _backend_check(self, stub="", **env_vars):
        """Run the real backend-check.sh with stub tools. `stub` runs inside each check."""
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            for name in ("consent-protocol/scripts/ci/backend-check.sh", "scripts/ci/validation-results.sh"):
                target = root / name
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text((ROOT / name).read_text())
            scripts = root / "consent-protocol/scripts"
            log_and_stub = 'echo "$line" >> "$CHECK_LOG"\n' + stub + "\n"
            (scripts / "sync_runtime_requirements.sh").write_text('line="$0"\n' + log_and_stub)
            (scripts / "run-test-ci.sh").write_text('echo "tests ${PROTOCOL_PARALLEL_SHARD_INDEX:-all}" >> "$CHECK_LOG"\n')
            scratch = root / "scratch"
            scratch.mkdir()
            binaries = root / "bin"
            binaries.mkdir()
            for name in ("uv", "node"):
                tool = binaries / name
                tool.write_text('#!/bin/bash\nline="$*"\n' + log_and_stub)
                tool.chmod(0o755)
            log = root / "checks"
            env = {key: value for key, value in os.environ.items()
                   if not key.startswith("PROTOCOL_") and key != "GITHUB_WORKFLOW_REF"}
            env.update(PATH=f"{binaries}{os.pathsep}{os.environ['PATH']}", CHECK_LOG=str(log), TMPDIR=str(scratch), **env_vars)
            result = subprocess.run([_bash(), "scripts/ci/backend-check.sh"], cwd=root / "consent-protocol",
                                    env=env, capture_output=True, text=True, timeout=60)
            self.assertEqual(list(scratch.iterdir()), [], "The check logs were left behind")
            return result, log.read_text().splitlines()

    def _static_checks(self, **shard):
        """Return the checks a passing run started and the shard its tests saw."""
        result, lines = self._backend_check(**shard)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(lines[0], "sync --frozen --group dev")
        checks = [[name for name in self.STATIC_CHECKS if name in line] for line in lines[1:-1]]
        self.assertTrue(all(len(names) == 1 for names in checks), lines)
        return [names[0] for names in checks], lines[-1]

    def test_any_failed_static_check_fails_the_job_after_every_check_has_run(self):
        for check in self.STATIC_CHECKS:
            for lanes in ({}, {"GITHUB_ACTIONS": "true"}):
                with self.subTest(check=check, lanes=lanes):
                    result, lines = self._backend_check(
                        'case "$line" in *"$FAILING_CHECK"*) echo "reason for $FAILING_CHECK"; exit 1 ;; esac',
                        FAILING_CHECK=check, **lanes)
                    self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
                    self.assertIn("Failed independent checks (1):", result.stderr)
                    self.assertIn(f"reason for {check}", result.stdout)
                    # Nothing else was skipped, the tests included.
                    self.assertEqual(len(lines), len(self.STATIC_CHECKS) + 2, lines)
                    self.assertEqual(lines[-1], "tests all")

    def test_two_failed_static_checks_are_both_named(self):
        result, _ = self._backend_check('case "$line" in *mypy*|*"ruff check"*) exit 1 ;; esac')
        self.assertEqual(result.returncode, 1)
        self.assertIn("Failed independent checks (2):\n  - Python types (exit 1)\n  - Python lint (exit 1)", result.stderr)

    def test_a_killed_static_check_stops_the_job_before_its_tests(self):
        result, lines = self._backend_check('case "$line" in *mypy*) kill -9 $$ ;; esac')
        self.assertEqual(result.returncode, 137, result.stdout + result.stderr)
        self.assertNotIn("tests all", lines)

    def test_static_checks_overlap_and_still_report_in_one_order(self):
        # Each half of the security scan waits for the other, so running them one
        # after the other cannot pass. The first to start is the last to finish.
        meet = """case "$line" in
  *'-x hushh_mcp/services/'*) touch "$CHECK_LOG.rest"; other=services ;;
  *'bandit -r hushh_mcp/services/'*) touch "$CHECK_LOG.services"; other=rest ;;
esac
if [ -n "${other:-}" ]; then
  for _ in $(seq 100); do if [ -e "$CHECK_LOG.$other" ]; then break; fi; sleep 0.1; done
  if [ ! -e "$CHECK_LOG.$other" ]; then exit 1; fi
  if [ "$other" = rest ]; then sleep 0.5; fi
fi"""
        orders = set()
        for lanes in ({}, {"GITHUB_ACTIONS": "true"}):
            result, _ = self._backend_check(meet, **lanes)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            orders.add(tuple(line for line in result.stdout.splitlines() if line.startswith("== ")))
        self.assertEqual(len(orders), 1)
        order = orders.pop()
        self.assertEqual(order[:2], ("== Python security (services) ==", "== Python security (everything else) =="))
        self.assertEqual(len(order), len(self.STATIC_CHECKS) + 1)

    def test_three_full_shards_run_every_static_check_exactly_once(self):
        ran = {}
        for index in ("1", "2", "3"):
            ran[index], tests = self._static_checks(
                PROTOCOL_PARALLEL_SHARD_COUNT="3", PROTOCOL_PARALLEL_SHARD_INDEX=index, PROTOCOL_TEST_SCOPE="all")
            self.assertEqual(tests, f"tests {index}")
        self.assertCountEqual(sum(ran.values(), []), self.STATIC_CHECKS)
        # ci.yml restores the mypy cache only for shard 1.
        self.assertIn("mypy", ran["1"])
        self.assertEqual((sorted(ran["2"], reverse=True), ran["3"]), (list(self.SECURITY), []))

    def test_a_run_with_one_job_runs_every_static_check_in_it(self):
        first = {"PROTOCOL_PARALLEL_SHARD_COUNT": "3", "PROTOCOL_PARALLEL_SHARD_INDEX": "1"}
        recovery = "hushh-labs/hushh-research/.github/workflows/validate-production-recovery-source.yml@refs/heads/main"
        for shard, expected in (
            ({}, "tests all"),
            ({**first, "PROTOCOL_TEST_SCOPE": "affected"}, "tests 1"),
            ({**first, "PROTOCOL_TEST_SCOPE": "all", "GITHUB_WORKFLOW_REF": recovery}, "tests all"),
        ):
            with self.subTest(shard=shard):
                checks, tests = self._static_checks(**shard)
                self.assertCountEqual(checks, self.STATIC_CHECKS)
                self.assertEqual(tests, expected)
        # The recovery name above must stay the workflow that skips shards 2 and 3.
        self.assertTrue((ROOT / recovery.split("@")[0].removeprefix("hushh-labs/hushh-research/")).is_file())

    def test_large_manifest_keeps_every_argument_and_final_collection(self):
        test_path = "tests/" + "selected_test_" * 7 + ".py"
        expected = [test_path] * 1000
        result, calls = self._run_manifest(expected)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(calls[0], ["-q", "-n", "auto", "--dist", "loadfile", *expected])
        self.assertEqual(calls[1], ["--collect-only", "-q", "tests/"])

    def test_isolated_partitions_preserve_all_tests_serial_database_and_one_collection(self):
        manifest = [
            "tests/ordinary.py", "tests/owner_postgres.py",
            "tests/services/test_drive_sharing_store.py",
            "tests/services/test_document_delivery_custody.py",
            "tests/services/test_document_delivery_commerce.py",
            "tests/services/test_document_delivery_recovery.py",
            "tests/services/test_document_delivery_lifecycle.py",
        ]
        results = {}
        for partition in (None, "parallel", "database"):
            result, calls = self._run_manifest(manifest, partition)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            results[partition] = calls
        parallel, database = results["parallel"], results["database"]
        self.assertEqual(parallel[0], ["-q", "-n", "auto", "--dist", "loadfile", manifest[0]])
        self.assertEqual(database, [["-q", *manifest[1:]]])
        self.assertEqual(parallel[1:], [["--collect-only", "-q", "tests/"]])
        self.assertEqual(results[None], [parallel[0], *database, *parallel[1:]])

    def test_failed_parallel_tests_do_not_hide_serial_tests_or_collection(self):
        result, calls = self._run_manifest(["tests/ordinary.py", "tests/owner_postgres.py"], failure=1)
        self.assertEqual(result.returncode, 1)
        self.assertEqual(len(calls), 3)
        self.assertEqual(calls[1], ["-q", "tests/owner_postgres.py"])
        self.assertEqual(calls[2], ["--collect-only", "-q", "tests/"])

    def test_interrupted_parallel_tests_stop_remaining_partitions(self):
        result, calls = self._run_manifest(["tests/ordinary.py", "tests/owner_postgres.py"], failure=2)
        self.assertEqual(result.returncode, 130)
        self.assertEqual(len(calls), 1)

    def test_affected_scope_runs_exactly_the_named_files_in_one_job(self):
        files = ["tests/a.py", "tests/a_postgres.py", "tests/b.py", "tests/b_postgres.py", "tests/c.py"]
        env = {"PROTOCOL_TEST_SCOPE": "affected", "PROTOCOL_SELECTED_TESTS": "tests/c.py tests/a.py tests/b_postgres.py"}
        result, calls = self._run_manifest(files, "parallel", shard={
            **env, "PROTOCOL_PARALLEL_SHARD_COUNT": "3", "PROTOCOL_PARALLEL_SHARD_INDEX": "1"})
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(calls, [["-q", "-n", "auto", "--dist", "loadfile", "tests/a.py", "tests/c.py"],
                                 ["--collect-only", "-q", "tests/"]])
        result, calls = self._run_manifest(files, "database", shard={
            **env, "PROTOCOL_DATABASE_SHARD_COUNT": "4", "PROTOCOL_DATABASE_SHARD_INDEX": "1"})
        self.assertEqual((result.returncode, calls), (0, [["-q", "tests/b_postgres.py"]]), result.stderr)
        # Nothing affected still proves that every test file imports.
        result, calls = self._run_manifest(files, "parallel", shard={**env, "PROTOCOL_SELECTED_TESTS": ""})
        self.assertEqual((result.returncode, calls), (0, [["--collect-only", "-q", "tests/"]]), result.stderr)
        # A name the manifest lacks, a later shard or an unknown scope refuses before pytest.
        for refused in ({"PROTOCOL_SELECTED_TESTS": "tests/a.py tests/gone.py"},
                        {"PROTOCOL_PARALLEL_SHARD_COUNT": "3", "PROTOCOL_PARALLEL_SHARD_INDEX": "2"},
                        {"PROTOCOL_TEST_SCOPE": "some"}):
            result, calls = self._run_manifest(files, "parallel", shard={**env, **refused})
            self.assertEqual((result.returncode, calls), (2, []), refused)
        # The queue's `all` ignores a stray list.
        result, calls = self._run_manifest(files, "parallel", shard={**env, "PROTOCOL_TEST_SCOPE": "all"})
        self.assertEqual(calls[0][5:], ["tests/a.py", "tests/b.py", "tests/c.py"])

    def test_unknown_partition_refuses_before_pytest(self):
        result, calls = self._run_manifest(["tests/ordinary.py"], "unknown")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(calls, [])
        self.assertIn("Unknown backend test partition", result.stderr)

    def test_database_shards_preserve_the_exact_ordered_manifest_without_overlap(self):
        files = ["tests/a_postgres.py", "tests/ordinary.py", "tests/services/test_drive_sharing_store.py",
                 "tests/b_postgres.py", "tests/services/test_document_delivery_custody.py", "tests/c_postgres.py"]
        unsharded, expected = self._run_manifest(files, "database")
        self.assertEqual(unsharded.returncode, 0, unsharded.stderr)
        observed = []
        for index in ("1", "2"):
            result, calls = self._run_manifest(files, "database", shard={
                "PROTOCOL_DATABASE_SHARD_COUNT": "2", "PROTOCOL_DATABASE_SHARD_INDEX": index,
            })
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            self.assertEqual(calls, [["-q", *expected[0][int(index)::2]]])
            observed.extend(calls[0][1:])
        self.assertCountEqual(observed, expected[0][1:])
        self.assertEqual(len(set(observed)), len(observed))

        observed_four = []
        for index in ("1", "2", "3", "4"):
            result, calls = self._run_manifest(files, "database", shard={
                "PROTOCOL_DATABASE_SHARD_COUNT": "4", "PROTOCOL_DATABASE_SHARD_INDEX": index,
            })
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            observed_four.extend(calls[0][1:])
        self.assertCountEqual(observed_four, expected[0][1:])
        self.assertEqual(len(set(observed_four)), len(observed_four))

        parallel_files = ["tests/p1.py", "tests/p2.py", "tests/p3.py", "tests/p4.py", "tests/a_postgres.py"]
        observed_parallel = []
        collection_calls = 0
        for index in ("1", "2", "3"):
            result, calls = self._run_manifest(parallel_files, "parallel", shard={
                "PROTOCOL_PARALLEL_SHARD_COUNT": "3", "PROTOCOL_PARALLEL_SHARD_INDEX": index,
            })
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            self.assertEqual(calls[0][:6], ["-q", "-n", "auto", "--dist", "loadfile", "--no-loadscope-reorder"])
            observed_parallel.extend(calls[0][6:])
            # Only the last shard pays for the whole-tree import check.
            self.assertEqual(calls[1:], [["--collect-only", "-q", "tests/"]] if index == "3" else [])
            collection_calls += len(calls[1:])
        self.assertCountEqual(observed_parallel, parallel_files[:4])
        self.assertEqual(len(set(observed_parallel)), 4)
        self.assertEqual(collection_calls, 1)

    def test_real_database_manifest_runs_every_file_once_and_keeps_slow_files_apart(self):
        manifest = [
            line.strip() for line in
            (ROOT / "consent-protocol/scripts/test-ci.manifest.txt").read_text(encoding="utf-8").splitlines()
            if line.strip() and not line.lstrip().startswith("#")
        ]
        result, calls = self._run_manifest(manifest, "database")
        self.assertEqual(result.returncode, 0, result.stderr)
        expected = calls[0][1:]
        slow = [
            {"tests/test_private_agent_adoption_postgres.py"},
            {"tests/test_account_erasure_lock_timeout_postgres.py",
             "tests/services/test_drive_pay_stream_acceptance_postgres.py"},
            {"tests/services/test_drive_autoshare_pay_then_stream_postgres.py",
             "tests/services/test_drive_request_bulk_postgres.py",
             "tests/services/test_drive_reusable_packets_postgres.py"},
            {"tests/test_hosted_pod_preparation_postgres.py",
             "tests/test_hosted_pilot_admission_postgres.py",
             "tests/test_legacy_cloud_removal_postgres.py"},
        ]
        every_slow = set().union(*slow)
        # A renamed slow file would quietly rejoin the rotation.
        self.assertLessEqual(every_slow, set(expected))
        for count in (2, 4):
            shards = []
            for index in range(1, count + 1):
                result, calls = self._run_manifest(manifest, "database", shard={
                    "PROTOCOL_DATABASE_SHARD_COUNT": str(count), "PROTOCOL_DATABASE_SHARD_INDEX": str(index),
                })
                self.assertEqual(result.returncode, 0, result.stderr)
                shards.append(calls[0][1:])
            self.assertCountEqual([name for shard in shards for name in shard], expected)
            ordinary = [len(set(shard) - every_slow) for shard in shards]
            self.assertLessEqual(max(ordinary) - min(ordinary), 1)
        self.assertEqual([set(shard) & every_slow for shard in shards], slow)

    def test_slow_postgres_replays_split_only_on_full_parallel_shards(self):
        replay = "tests/test_migrations_are_replay_safe.py"
        moved = replay + "::test_private_agent_graduation_preserves_owners_and_refuses_drift[accepted-dev-972]"
        endpoint = "tests/test_endpoint_version_across_homes.py"
        files = ["tests/a.py", endpoint, replay, "tests/b.py"]
        args = ["-q", "-n", "auto", "--dist", "loadfile"]
        shards = [
            ["--no-loadscope-reorder", f"--deselect={moved}", replay, files[0], files[3]],
            ["--no-loadscope-reorder", moved],
            ["--no-loadscope-reorder", endpoint],
        ]
        for index, expected in enumerate(shards, 1):
            result, calls = self._run_manifest(files, "parallel", shard={
                "PROTOCOL_PARALLEL_SHARD_COUNT": "3", "PROTOCOL_PARALLEL_SHARD_INDEX": str(index),
            })
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(calls[0], [*args, *expected])

        result, calls = self._run_manifest(files, "parallel", shard={
            "PROTOCOL_PARALLEL_SHARD_COUNT": "3", "PROTOCOL_PARALLEL_SHARD_INDEX": "1",
            "PROTOCOL_TEST_SCOPE": "affected", "PROTOCOL_SELECTED_TESTS": replay,
        })
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(calls[0], [*args, replay])

    def test_real_parallel_manifest_runs_every_file_once_and_starts_slow_files_first(self):
        manifest = [
            line.strip() for line in
            (ROOT / "consent-protocol/scripts/test-ci.manifest.txt").read_text(encoding="utf-8").splitlines()
            if line.strip() and not line.lstrip().startswith("#")
        ]
        result, calls = self._run_manifest(manifest, "parallel")
        self.assertEqual(result.returncode, 0, result.stderr)
        expected = calls[0][5:]
        replay = "tests/test_migrations_are_replay_safe.py"
        moved = replay + "::test_private_agent_graduation_preserves_owners_and_refuses_drift[accepted-dev-972]"
        slow = [
            {replay, "tests/services/test_drive_request_payment.py",
             "tests/test_pod_history_checkpoint.py"},
            {moved, "tests/test_azure_vm_lifecycle.py", "tests/test_personal_agent_renewal_authority.py",
             "tests/services/test_drive_search_performance_proof.py",
             "tests/test_personal_agent_deploy_lane.py"},
            {"tests/test_data_model_audit_script.py", "tests/services/test_gmail_cache_retention.py", "tests/test_owner_access_erasure_migration.py",
             "tests/test_deploy_sha_gate_payload_size.py", "tests/test_uat_deploy_no_traffic_contract.py",
             "tests/test_personal_agent_notification_checkpoint.py", "tests/test_endpoint_version_across_homes.py"},
        ]
        # A renamed slow file would quietly start late again.
        self.assertLessEqual(set().union(*slow) - {moved}, set(expected))
        observed = []
        for index, first in enumerate(slow, 1):
            result, calls = self._run_manifest(manifest, "parallel", shard={
                "PROTOCOL_PARALLEL_SHARD_COUNT": "3", "PROTOCOL_PARALLEL_SHARD_INDEX": str(index),
            })
            self.assertEqual(result.returncode, 0, result.stderr)
            files = [argument for argument in calls[0] if argument.startswith("tests/")]
            self.assertEqual(set(files[:len(first)]), first)
            observed.extend(files)
        self.assertCountEqual(observed, [*expected, moved])
        self.assertEqual(len(set(observed)), len(observed))
        self.assertIn(f"--deselect={moved}", self._run_manifest(manifest, "parallel", shard={
            "PROTOCOL_PARALLEL_SHARD_COUNT": "3", "PROTOCOL_PARALLEL_SHARD_INDEX": "1"})[1][0])

    def test_a_new_test_file_does_not_move_the_slow_files(self):
        slow = ["tests/test_pod_history_checkpoint.py", "tests/test_personal_agent_renewal_authority.py",
                "tests/test_data_model_audit_script.py"]
        for extra in range(4):
            manifest = [f"tests/new_{number}.py" for number in range(extra + 6)]
            manifest[extra:extra] = slow
            for index, file in enumerate(slow, 1):
                result, calls = self._run_manifest(manifest, "parallel", shard={
                    "PROTOCOL_PARALLEL_SHARD_COUNT": "3", "PROTOCOL_PARALLEL_SHARD_INDEX": str(index),
                })
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(calls[0][6], file)

    def test_invalid_or_empty_database_shards_fail_before_pytest(self):
        files = ["tests/a_postgres.py"]
        cases = [("database", {"PROTOCOL_DATABASE_SHARD_COUNT": "2"}),
                 ("database", {"PROTOCOL_DATABASE_SHARD_INDEX": "1"}),
                 ("database", {"PROTOCOL_DATABASE_SHARD_COUNT": "3", "PROTOCOL_DATABASE_SHARD_INDEX": "1"}),
                 ("database", {"PROTOCOL_DATABASE_SHARD_COUNT": "2", "PROTOCOL_DATABASE_SHARD_INDEX": "0"}),
                 ("database", {"PROTOCOL_DATABASE_SHARD_COUNT": "2", "PROTOCOL_DATABASE_SHARD_INDEX": "2"}),
                 ("parallel", {"PROTOCOL_DATABASE_SHARD_COUNT": "2", "PROTOCOL_DATABASE_SHARD_INDEX": "1"})]
        for partition, shard in cases:
            with self.subTest(partition=partition, shard=shard):
                result, calls = self._run_manifest(files, partition, shard=shard)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(calls, [])

    def test_shard_refuses_missing_file_assigned_to_the_other_shard(self):
        missing = "tests/b_postgres.py"
        result, calls = self._run_manifest(["tests/a_postgres.py", missing], "database", [missing],
                                           {"PROTOCOL_DATABASE_SHARD_COUNT": "2", "PROTOCOL_DATABASE_SHARD_INDEX": "1"})
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(calls, [])
        self.assertIn("Missing backend CI test file", result.stderr)

    def test_partition_still_refuses_a_missing_file_outside_its_selection(self):
        missing = "tests/owner_postgres.py"
        result, calls = self._run_manifest(["tests/ordinary.py", missing], "parallel", [missing])
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(calls, [])
        self.assertIn("Missing backend CI test file", result.stderr)


if __name__ == "__main__":
    unittest.main()
