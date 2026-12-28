"""The backend runner retains every test without a native oversized argv."""

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

from web_ci_lane_fixture import ROOT, _bash


def _protocol_python() -> str:
    """Resolve the consent-protocol virtualenv Python when invoked under bare python3."""
    for candidate in (
        ROOT / "consent-protocol/.venv/bin/python",
        ROOT / "consent-protocol/.venv/Scripts/python.exe",
    ):
        if candidate.is_file():
            return str(candidate)
    return sys.executable


class ProtocolManifestTransportTest(unittest.TestCase):
    def setUp(self):
        # These scripts read the hosted level; each test states its own.
        environment = mock.patch.dict(os.environ)
        environment.start()
        self.addCleanup(environment.stop)
        os.environ.pop("CI_VALIDATION_LEVEL", None)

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
        for count in (2, 4, 8):
            for index in range(1, count + 1):
                result, calls = self._run_manifest(files, "database", shard={
                    "PROTOCOL_DATABASE_SHARD_COUNT": str(count), "PROTOCOL_DATABASE_SHARD_INDEX": str(index),
                })
                selected = expected[0][index::count]
                if selected:
                    self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                    self.assertEqual(calls, [["-q", *selected]])
                else:
                    self.assertEqual(result.returncode, 2)
                    self.assertIn("Database shard contains no tests", result.stderr)
                    self.assertEqual(calls, [])

        parallel_files = ["tests/p1.py", "tests/p2.py", "tests/p3.py", "tests/p4.py", "tests/a_postgres.py"]
        observed_parallel = []
        collection_calls = 0
        for index in ("1", "2", "3"):
            result, calls = self._run_manifest(parallel_files, "parallel", shard={
                "PROTOCOL_PARALLEL_SHARD_COUNT": "3", "PROTOCOL_PARALLEL_SHARD_INDEX": index,
            })
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            observed_parallel.extend(calls[0][5:])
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
            {"tests/test_account_erasure_lock_timeout_postgres.py"},
            {"tests/services/test_drive_autoshare_pay_then_stream_postgres.py"},
            {"tests/test_hosted_pod_preparation_postgres.py"},
            {"tests/services/test_drive_pay_stream_acceptance_postgres.py"},
            {"tests/test_hosted_pilot_admission_postgres.py"},
            {"tests/services/test_drive_request_bulk_postgres.py",
             "tests/services/test_drive_reusable_packets_postgres.py"},
            {"tests/test_legacy_cloud_removal_postgres.py"},
        ]
        every_slow = set().union(*slow)
        # A renamed slow file would quietly rejoin the rotation.
        self.assertLessEqual(every_slow, set(expected))
        for count in (2, 4, 8):
            shards = []
            for index in range(1, count + 1):
                result, calls = self._run_manifest(manifest, "database", shard={
                    "PROTOCOL_DATABASE_SHARD_COUNT": str(count), "PROTOCOL_DATABASE_SHARD_INDEX": str(index),
                })
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(len(calls), 1)
                self.assertEqual(calls[0][0], "-q")
                selected = set(calls[0][1:])
                self.assertEqual(calls[0][1:], [name for name in expected if name in selected])
                shards.append(calls[0][1:])
            self.assertCountEqual([name for shard in shards for name in shard], expected)
            slots = range(8) if count == 8 else (0, 1, 2, 3, 1, 3, 2, 3)
            pinned = [set() for _ in range(count)]
            for slot, group in zip(slots, slow):
                pinned[slot % count].update(group)
            self.assertEqual([set(shard) & every_slow for shard in shards], pinned)
            ordinary = [len(set(shard) - every_slow) for shard in shards]
            self.assertLessEqual(max(ordinary) - min(ordinary), 1)

    def test_legacy_postgres_suites_run_as_whole_files_only_in_database(self):
        database = [
            "tests/services/test_gmail_cache_retention.py",
            "tests/test_migrations_are_replay_safe.py",
            "tests/test_personal_agent_renewal_authority.py",
            "tests/test_hosted_cloud_choice.py",
            "tests/test_pod_migration_job.py",
            "tests/test_azure_vm_lifecycle.py",
            "tests/test_pod_binding_transactions.py",
            "tests/test_firebase_auth_migration_operator.py",
            "tests/test_azure_registry_migration.py",
            "tests/test_owner_access_erasure_migration.py",
            "tests/test_dark_stage_schema.py",
            "tests/test_production_restoration_compatibility.py",
            "tests/test_azure_vm_power.py",
            "tests/test_endpoint_version_across_homes.py",
            "tests/test_personal_agent_notification_checkpoint.py",
            "tests/test_personal_agent_notification_account_limit.py",
            "tests/test_magic_intelligence_completion.py",
            "tests/test_world_model_invitations.py",
        ]
        parallel = ["tests/a.py", "tests/b.py", "tests/c.py"]
        manifest = [parallel[0], *database, *parallel[1:]]
        for partition, count, expected in (("parallel", 3, parallel), ("database", 8, database)):
            prefix = f"PROTOCOL_{partition.upper()}_SHARD"
            args = ["-q", "-n", "auto", "--dist", "loadfile"] if partition == "parallel" else ["-q"]
            observed = []
            for index in range(1, count + 1):
                result, calls = self._run_manifest(manifest, partition, shard={
                    f"{prefix}_COUNT": str(count), f"{prefix}_INDEX": str(index),
                    "PROTOCOL_SKIP_IMPORT_COLLECTION": "1",
                })
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(len(calls), 1)
                self.assertEqual(calls[0][:len(args)], args)
                observed.extend(calls[0][len(args):])
            self.assertCountEqual(observed, expected)

            result, calls = self._run_manifest(manifest, partition, shard={
                f"{prefix}_COUNT": str(count), f"{prefix}_INDEX": "1",
                "PROTOCOL_TEST_SCOPE": "affected", "PROTOCOL_SELECTED_TESTS": " ".join(database),
                "PROTOCOL_SKIP_IMPORT_COLLECTION": "1",
            })
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(calls, [] if partition == "parallel" else [[*args, *database]])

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

    def test_backend_runs_static_checks_in_parallel_with_mandatory_bandit_and_strict_generator_completeness(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            for name in ("consent-protocol/scripts/ci/backend-check.sh", "scripts/ci/validation-results.sh"):
                target = root / name
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text((ROOT / name).read_text())
            (root / "consent-protocol/tests").mkdir(parents=True)
            (root / "consent-protocol/hushh_mcp/services").mkdir(parents=True)
            (root / "consent-protocol/hushh_mcp/services/alpha.py").write_text("x = 1\n")
            (root / "consent-protocol/api").mkdir(parents=True)
            (root / "consent-protocol/api/main.py").write_text("y = 2\n")
            (root / "consent-protocol/server.py").write_text("z = 3\n")
            (root / "consent-protocol/scripts/sync_runtime_requirements.sh").write_text("exit 0\n")
            (root / "consent-protocol/scripts/run-test-ci.sh").write_text(
                '#!/usr/bin/env bash\n'
                'echo "run-test-ci skip_collect=${PROTOCOL_SKIP_IMPORT_COLLECTION:-0}" >> "$CHECK_LOG"\n'
                'touch "$SYNC_DIR/pytest.started"\n'
                'for ((i=0; i<100; i++)); do [ -f "$SYNC_DIR/mypy.started" ] && break; sleep 0.02; done\n'
                '[ -f "$SYNC_DIR/mypy.started" ] || exit 124\n'
            )
            binaries = root / "bin"
            binaries.mkdir()
            (binaries / "node").write_text("#!/bin/bash\nexit 0\n")
            (binaries / "uv").write_text(
                '#!/usr/bin/env bash\n'
                'echo "uv $*" >> "$CHECK_LOG"\n'
                'case "$*" in\n'
                '  *"mypy "*)\n'
                '    touch "$SYNC_DIR/mypy.started"\n'
                '    for ((i=0; i<100; i++)); do [ -f "$SYNC_DIR/pytest.started" ] && break; sleep 0.02; done\n'
                '    [ -f "$SYNC_DIR/pytest.started" ] || exit 124\n'
                '    ;;\n'
                '  *"generate_capability_graph.py"*)\n'
                '    if [ -n "${GEN_ABORT_EXIT:-}" ]; then exit "$GEN_ABORT_EXIT"; fi\n'
                '    ;;\n'
                'esac\n'
                'exit 0\n'
            )
            for b in ("node", "uv"):
                (binaries / b).chmod(0o755)

            # Both all AND affected scopes MUST run mandatory parallel Bandit alongside pytest
            for scope in ("all", "affected"):
                sync_dir = root / f"sync_{scope}"
                sync_dir.mkdir()
                log = root / f"checks_{scope}.log"
                env = {
                    **os.environ,
                    "PATH": f"{binaries}{os.pathsep}{os.environ['PATH']}",
                    "CHECK_LOG": str(log),
                    "SYNC_DIR": str(sync_dir),
                    "PROTOCOL_TEST_SCOPE": scope,
                }
                res = subprocess.run(
                    [_bash(), "scripts/ci/backend-check.sh"],
                    cwd=root / "consent-protocol",
                    env=env,
                    capture_output=True,
                    text=True,
                    timeout=15,
                )
                self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
                logged = log.read_text()
                self.assertIn("run-test-ci skip_collect=1", logged)
                self.assertIn("pytest --collect-only -q tests/", logged)
                self.assertIn("bandit -r -c pyproject.toml -ll -q", logged, (scope, logged))
                self.assertIn("hushh_mcp/services/alpha.py", logged, (scope, logged))
                self.assertIn("api/main.py", logged, (scope, logged))
                self.assertIn("server.py", logged, (scope, logged))

            # Interrupted generator wrapper (exits 124 after 2 of 9 generators) MUST fail hard
            # and never pass silently on partial status.
            sync_abort = root / "sync_abort"
            sync_abort.mkdir()
            log_abort = root / "checks_abort.log"
            abort_res = subprocess.run(
                [_bash(), "scripts/ci/backend-check.sh"],
                cwd=root / "consent-protocol",
                env={
                    **os.environ,
                    "PATH": f"{binaries}{os.pathsep}{os.environ['PATH']}",
                    "CHECK_LOG": str(log_abort),
                    "SYNC_DIR": str(sync_abort),
                    "GEN_ABORT_EXIT": "124",
                },
                capture_output=True,
                text=True,
                timeout=15,
            )
            self.assertEqual(abort_res.returncode, 124, abort_res.stdout + abort_res.stderr)
            self.assertIn("Capability graph (exit 124)", abort_res.stderr)

            # Truncated/incomplete generators.status (missing remaining 7 labels when wrapper exits 1)
            # MUST also fail hard and report missing labels.
            original_backend_script = (root / "consent-protocol/scripts/ci/backend-check.sh").read_text()
            (root / "consent-protocol/scripts/sync_runtime_requirements.sh").write_text("exit 0\n")
            patched_script = original_backend_script.replace(
                'run_one_gen "PLG observations"',
                'exit 1; run_one_gen "PLG observations"',
            )
            (root / "consent-protocol/scripts/ci/backend-check.sh").write_text(patched_script)
            sync_partial = root / "sync_partial"
            sync_partial.mkdir()
            partial_res = subprocess.run(
                [_bash(), "scripts/ci/backend-check.sh"],
                cwd=root / "consent-protocol",
                env={
                    **os.environ,
                    "PATH": f"{binaries}{os.pathsep}{os.environ['PATH']}",
                    "CHECK_LOG": str(root / "checks_partial.log"),
                    "SYNC_DIR": str(sync_partial),
                },
                capture_output=True,
                text=True,
                timeout=15,
            )
            self.assertEqual(partial_res.returncode, 1, partial_res.stdout + partial_res.stderr)
            self.assertIn("Static generators wrapper (exit 1)", partial_res.stderr)
            self.assertIn("PLG observations (missing status) (exit 1)", partial_res.stderr)

            # A 10-row generators.status with a duplicate or extra row MUST fail hard even when all exit 0.
            dup_script = original_backend_script.replace(
                'run_one_gen "Location action catalog" node ../hushh-webapp/scripts/voice/generate-one-location-workflow-card-catalog.mjs --check',
                'run_one_gen "Location action catalog" node ../hushh-webapp/scripts/voice/generate-one-location-workflow-card-catalog.mjs --check\n'
                '      printf "%s\\t0\\n" "Location action catalog" >> "$status_file"',
            )
            (root / "consent-protocol/scripts/ci/backend-check.sh").write_text(dup_script)
            sync_dup = root / "sync_dup"
            sync_dup.mkdir()
            dup_res = subprocess.run(
                [_bash(), "scripts/ci/backend-check.sh"],
                cwd=root / "consent-protocol",
                env={
                    **os.environ,
                    "PATH": f"{binaries}{os.pathsep}{os.environ['PATH']}",
                    "CHECK_LOG": str(root / "checks_dup.log"),
                    "SYNC_DIR": str(sync_dup),
                },
                capture_output=True,
                text=True,
                timeout=15,
            )
            self.assertEqual(dup_res.returncode, 1, dup_res.stdout + dup_res.stderr)
            self.assertIn("Location action catalog (duplicate status) (exit 1)", dup_res.stderr)
            self.assertIn("Static generators row count (10 != 9) (exit 1)", dup_res.stderr)

    def test_backend_summarizes_passing_import_collection_and_surfaces_collection_failures(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            for name in ("consent-protocol/scripts/ci/backend-check.sh", "scripts/ci/validation-results.sh"):
                target = root / name
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text((ROOT / name).read_text())
            (root / "consent-protocol/tests").mkdir(parents=True)
            (root / "consent-protocol/scripts/sync_runtime_requirements.sh").write_text("exit 0\n")
            (root / "consent-protocol/scripts/run-test-ci.sh").write_text("#!/usr/bin/env bash\nexit 0\n")
            binaries = root / "bin"
            binaries.mkdir()
            (binaries / "node").write_text("#!/bin/bash\nexit 0\n")
            (binaries / "uv").write_text(
                '#!/usr/bin/env bash\n'
                'case "$*" in\n'
                '  *"--collect-only -q tests/"*)\n'
                '    case "${COLLECT_MODE:-pass_large}" in\n'
                '      pass_large)\n'
                '        for ((i=1; i<=5000; i++)); do\n'
                '          printf "tests/test_item_%04d.py::test_fn\\n" "$i"\n'
                '        done\n'
                '        printf "\\n5000 tests collected in 1.23s\\n"\n'
                '        exit 0\n'
                '        ;;\n'
                '      fail_short)\n'
                '        printf "ERROR collecting tests/test_broken.py\\nImportError: broken_module\\n"\n'
                '        exit 2\n'
                '        ;;\n'
                '      fail_large)\n'
                '        for ((i=1; i<=5000; i++)); do\n'
                '          printf "tests/test_item_%04d.py::test_fn\\n" "$i"\n'
                '        done\n'
                '        printf "==================================== ERRORS ====================================\\n"\n'
                '        printf "ERROR collecting tests/test_late_boom.py\\nImportError: late_module_boom\\n"\n'
                '        printf "5000 tests collected, 1 error in 2.34s\\n"\n'
                '        exit 2\n'
                '        ;;\n'
                '    esac\n'
                '    ;;\n'
                'esac\n'
                'exit 0\n'
            )
            for b in ("node", "uv"):
                (binaries / b).chmod(0o755)

            base_env = {**os.environ, "PATH": f"{binaries}{os.pathsep}{os.environ['PATH']}"}

            # 1. Passing large collection: summarizes tail without dumping 5,000 nodeids.
            pass_res = subprocess.run(
                [_bash(), "scripts/ci/backend-check.sh"],
                cwd=root / "consent-protocol",
                env={**base_env, "COLLECT_MODE": "pass_large"},
                capture_output=True,
                text=True,
                timeout=20,
            )
            self.assertEqual(pass_res.returncode, 0, pass_res.stdout + pass_res.stderr)
            self.assertIn("== Backend import collection ==", pass_res.stdout)
            self.assertIn("5000 tests collected in 1.23s", pass_res.stdout)
            self.assertNotIn("tests/test_item_0001.py::test_fn", pass_res.stdout)
            self.assertLess(len(pass_res.stdout.splitlines()), 100)

            # A pull request leaves the full listing to the release run.
            for level, listed in (("focused", False), ("release", True)):
                leveled = subprocess.run(
                    [_bash(), "scripts/ci/backend-check.sh"],
                    cwd=root / "consent-protocol",
                    env={**base_env, "COLLECT_MODE": "pass", "CI_VALIDATION_LEVEL": level},
                    capture_output=True,
                    text=True,
                    timeout=20,
                )
                self.assertEqual(leveled.returncode, 0, leveled.stdout + leveled.stderr)
                self.assertEqual("== Backend import collection ==" in leveled.stdout, listed, level)

            # 2. Short failing collection: surfaces full error output and fails the run.
            fail_short = subprocess.run(
                [_bash(), "scripts/ci/backend-check.sh"],
                cwd=root / "consent-protocol",
                env={**base_env, "COLLECT_MODE": "fail_short"},
                capture_output=True,
                text=True,
                timeout=20,
            )
            self.assertEqual(fail_short.returncode, 1, fail_short.stdout + fail_short.stderr)
            self.assertIn("ImportError: broken_module", fail_short.stdout)
            self.assertIn("Backend import collection (exit 2)", fail_short.stderr)

            # 3. Large failing collection: omits passing nodeid spam while surfacing ERRORS traceback.
            fail_large = subprocess.run(
                [_bash(), "scripts/ci/backend-check.sh"],
                cwd=root / "consent-protocol",
                env={**base_env, "COLLECT_MODE": "fail_large"},
                capture_output=True,
                text=True,
                timeout=20,
            )
            self.assertEqual(fail_large.returncode, 1, fail_large.stdout + fail_large.stderr)
            self.assertIn("ERRORS", fail_large.stdout)
            self.assertIn("ImportError: late_module_boom", fail_large.stdout)
            self.assertIn("Backend import collection (exit 2)", fail_large.stderr)
            self.assertNotIn("tests/test_item_0001.py::test_fn", fail_large.stdout)
            self.assertLess(len(fail_large.stdout.splitlines()), 500)

    def test_run_test_ci_skip_import_collection_flag(self):
        result, calls = self._run_manifest(
            ["tests/a.py"], "parallel", shard={"PROTOCOL_SKIP_IMPORT_COLLECTION": "1"}
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(calls, [["-q", "-n", "auto", "--dist", "loadfile", "tests/a.py"]])

    def test_database_worker_isolation_nonce_ram_cap_unwind_and_loud_cleanup(self):
        manifest = ["tests/a_postgres.py", "tests/b_postgres.py", "tests/c_postgres.py", "tests/d_postgres.py"]
        with tempfile.TemporaryDirectory(prefix="pg-worker-iso-") as temporary:
            root = Path(temporary)
            for test_path in manifest:
                target = root / test_path
                target.parent.mkdir(parents=True, exist_ok=True)
                target.touch()
            (root / "manifest.txt").write_text("\n".join(manifest) + "\n")
            (root / "tests/helpers").mkdir(parents=True, exist_ok=True)
            (root / "tests/__init__.py").touch()
            (root / "tests/helpers/__init__.py").touch()
            (root / "tests/helpers/isolated_postgres.py").write_text("if __name__ == '__main__': pass\n")
            sql_log = root / "sql.log"
            call_log = root / "calls.jsonl"
            (root / "psycopg2.py").write_text(
                "import os, sys\n"
                "class _Id:\n"
                "    def __init__(self, n): self.n = n\n"
                "class _Sql:\n"
                "    def __init__(self, t): self.t = t\n"
                "    def format(self, arg): return self.t.replace('{}', arg.n)\n"
                "class sql:\n"
                "    SQL = _Sql\n"
                "    Identifier = _Id\n"
                "class _Cur:\n"
                "    def __enter__(self): return self\n"
                "    def __exit__(self, *a): return False\n"
                "    def execute(self, q, p=None):\n"
                "        with open(os.environ['SQL_LOG'], 'a') as f: f.write(f'{q}\\n')\n"
                "        fail_create = os.environ.get('FAIL_CREATE_SUFFIX', '')\n"
                "        if fail_create and q.startswith('CREATE DATABASE ') and fail_create in q:\n"
                "            raise RuntimeError('create failed mid-setup')\n"
                "        fail_drop = os.environ.get('FAIL_DROP_SUFFIX', '')\n"
                "        if fail_drop and q.startswith('DROP DATABASE ') and fail_drop in q:\n"
                "            raise RuntimeError('drop failed on one db')\n"
                "class _Conn:\n"
                "    autocommit = False\n"
                "    def cursor(self): return _Cur()\n"
                "    def close(self): pass\n"
                "def connect(**kw):\n"
                "    if os.environ.get('FAIL_PG_CONNECT') == '1':\n"
                "        raise RuntimeError('sidecar unavailable')\n"
                "    return _Conn()\n"
            )
            (root / "pytest.py").write_text(
                "import json, os, sys\n"
                "from pathlib import Path\n"
                "args = []\n"
                "for arg in sys.argv[1:]:\n"
                "    args.extend(Path(arg[1:]).read_text().splitlines() if arg.startswith('@') else [arg])\n"
                "with open(os.environ['PYTEST_LOG'], 'a') as f:\n"
                "    f.write(json.dumps({'args': args, 'prefix': os.environ.get('HUSSH_POSTGRES_WORKER_DB_PREFIX', '')}) + '\\n')\n"
            )
            scratch = root / "tmp"
            scratch.mkdir()
            base_env = {
                **os.environ,
                "PYTHON_BIN": _protocol_python(),
                "ONE_COMMAND_TEST_DATABASE_URL": "postgresql+psycopg2://command_test:command_test@127.0.0.1:5432/command_test",
                "PROTOCOL_TEST_PARTITION": "database",
                "HUSHH_HOST_CPUS": "8",
                "HUSHH_HOST_MEM_GIB": "32",
                "TMPDIR": str(scratch),
                "SQL_LOG": str(sql_log),
                "PYTEST_LOG": str(call_log),
            }
            base_env.pop("PROTOCOL_DB_PARALLEL_WORKERS", None)

            # High RAM (>=20 GiB) & 8 CPUs -> 4 nonce-scoped DBs, CREATE ONLY before pytest, DROP ONCE on cleanup
            res = subprocess.run(
                [_bash(), str(ROOT / "consent-protocol/scripts/run-test-ci.sh"), "manifest.txt"],
                cwd=root, env=base_env, capture_output=True, text=True, timeout=30,
            )
            self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
            calls = [json.loads(line) for line in call_log.read_text().splitlines()]
            self.assertEqual(calls[0]["args"], ["-q", "-n", "4", "--dist", "loadfile", *manifest])
            prefix = calls[0]["prefix"]
            self.assertRegex(prefix, r"^command_test_w_[0-9a-f]{8}_$")
            sql_lines = sql_log.read_text().splitlines()
            for idx in range(4):
                self.assertIn(f"CREATE DATABASE {prefix}gw{idx} ENCODING 'UTF8'", sql_lines)
                # Never pre-drop before create; drop exactly once during cleanup.
                self.assertEqual(sql_lines.count(f"DROP DATABASE IF EXISTS {prefix}gw{idx}"), 1, sql_lines)
                self.assertLess(
                    sql_lines.index(f"CREATE DATABASE {prefix}gw{idx} ENCODING 'UTF8'"),
                    sql_lines.index(f"DROP DATABASE IF EXISTS {prefix}gw{idx}"),
                )
            self.assertEqual(list(scratch.iterdir()), [], "Clean run must remove worker DB manifest")

            # Low RAM (<=10 GiB) even with 8 CPUs, 4 files, AND explicit PROTOCOL_DB_PARALLEL_WORKERS=4 -> clamped to 2!
            call_log.unlink()
            sql_log.unlink()
            low_ram = subprocess.run(
                [_bash(), str(ROOT / "consent-protocol/scripts/run-test-ci.sh"), "manifest.txt"],
                cwd=root, env={**base_env, "HUSHH_HOST_MEM_GIB": "8"}, capture_output=True, text=True, timeout=30,
            )
            self.assertEqual(low_ram.returncode, 0, low_ram.stdout + low_ram.stderr)
            low_calls = [json.loads(line) for line in call_log.read_text().splitlines()]
            self.assertEqual(low_calls[0]["args"], ["-q", "-n", "2", "--dist", "loadfile", *manifest])

            call_log.unlink()
            sql_log.unlink()
            low_ram_override = subprocess.run(
                [_bash(), str(ROOT / "consent-protocol/scripts/run-test-ci.sh"), "manifest.txt"],
                cwd=root,
                env={**base_env, "HUSHH_HOST_MEM_GIB": "8", "PROTOCOL_DB_PARALLEL_WORKERS": "4"},
                capture_output=True, text=True, timeout=30,
            )
            self.assertEqual(low_ram_override.returncode, 0, low_ram_override.stdout + low_ram_override.stderr)
            low_override_calls = [json.loads(line) for line in call_log.read_text().splitlines()]
            self.assertEqual(low_override_calls[0]["args"], ["-q", "-n", "2", "--dist", "loadfile", *manifest])

            # Partial setup failure on gw2 -> unwinds ONLY gw0 and gw1, then falls back cleanly to serial
            call_log.unlink()
            sql_log.unlink()
            partial = subprocess.run(
                [_bash(), str(ROOT / "consent-protocol/scripts/run-test-ci.sh"), "manifest.txt"],
                cwd=root, env={**base_env, "FAIL_CREATE_SUFFIX": "gw2"}, capture_output=True, text=True, timeout=30,
            )
            self.assertEqual(partial.returncode, 0, partial.stdout + partial.stderr)
            self.assertIn("unwinding partial setup", partial.stderr)
            partial_sql = sql_log.read_text()
            self.assertRegex(partial_sql, r"DROP DATABASE IF EXISTS command_test_w_[0-9a-f]{8}_gw0")
            self.assertRegex(partial_sql, r"DROP DATABASE IF EXISTS command_test_w_[0-9a-f]{8}_gw1")
            self.assertNotIn("_gw2\n", partial_sql.split("CREATE DATABASE")[-1].replace("CREATE DATABASE", ""))
            self.assertNotRegex(partial_sql, r"DROP DATABASE IF EXISTS command_test_w_[0-9a-f]{8}_gw2")
            self.assertEqual([json.loads(line) for line in call_log.read_text().splitlines()],
                             [{"args": ["-q", *manifest], "prefix": ""}])

            # Partial setup unwind failure (gw2 create fails AND gw0 drop fails) -> MUST fail hard,
            # retain unresolved gw0 in manifest, and NEVER allow a green serial fallback exit!
            call_log.unlink()
            sql_log.unlink()
            bad_unwind = subprocess.run(
                [_bash(), str(ROOT / "consent-protocol/scripts/run-test-ci.sh"), "manifest.txt"],
                cwd=root,
                env={**base_env, "FAIL_CREATE_SUFFIX": "gw2", "FAIL_DROP_SUFFIX": "gw0"},
                capture_output=True, text=True, timeout=30,
            )
            self.assertEqual(bad_unwind.returncode, 1, bad_unwind.stdout + bad_unwind.stderr)
            self.assertIn("Worker PostgreSQL unwind cleanup (exit 1)", bad_unwind.stderr)
            retained_unwind = list(scratch.glob("hushh-worker-pg-dbs.*"))
            self.assertEqual(len(retained_unwind), 1)
            self.assertRegex(retained_unwind[0].read_text().strip(), r"^command_test_w_[0-9a-f]{8}_gw0$")
            retained_unwind[0].unlink()

            # Cleanup drop failure on gw1 -> STILL drops gw0, gw2, gw3, retains manifest, and fails loudly!
            call_log.unlink()
            sql_log.unlink()
            bad_clean = subprocess.run(
                [_bash(), str(ROOT / "consent-protocol/scripts/run-test-ci.sh"), "manifest.txt"],
                cwd=root, env={**base_env, "FAIL_DROP_SUFFIX": "gw1"}, capture_output=True, text=True, timeout=30,
            )
            self.assertEqual(bad_clean.returncode, 1, bad_clean.stdout + bad_clean.stderr)
            self.assertIn("failed to drop 1 worker PostgreSQL database(s)", bad_clean.stderr)
            self.assertIn("Worker PostgreSQL cleanup (exit 1)", bad_clean.stderr)
            clean_sql = sql_log.read_text()
            for idx in (0, 1, 2, 3):
                self.assertRegex(clean_sql, rf"DROP DATABASE IF EXISTS command_test_w_[0-9a-f]{{8}}_gw{idx}")
            retained = list(scratch.glob("hushh-worker-pg-dbs.*"))
            self.assertEqual(len(retained), 1, "Failed cleanup must retain manifest with undropped DB")
            self.assertRegex(retained[0].read_text().strip(), r"^command_test_w_[0-9a-f]{8}_gw1$")
            retained[0].unlink()

            # Explicit PROTOCOL_DB_PARALLEL_WORKERS=1 forces serial; invalid exits 2
            call_log.unlink()
            ser = subprocess.run(
                [_bash(), str(ROOT / "consent-protocol/scripts/run-test-ci.sh"), "manifest.txt"],
                cwd=root, env={**base_env, "PROTOCOL_DB_PARALLEL_WORKERS": "1"}, capture_output=True, text=True, timeout=30,
            )
            self.assertEqual(ser.returncode, 0, ser.stdout + ser.stderr)
            self.assertEqual([json.loads(line) for line in call_log.read_text().splitlines()],
                             [{"args": ["-q", *manifest], "prefix": ""}])
            bad = subprocess.run(
                [_bash(), str(ROOT / "consent-protocol/scripts/run-test-ci.sh"), "manifest.txt"],
                cwd=root, env={**base_env, "PROTOCOL_DB_PARALLEL_WORKERS": "0"}, capture_output=True, text=True, timeout=30,
            )
            self.assertEqual(bad.returncode, 2)

    def test_conftest_worker_postgres_router_normalizes_dsn_kwargs_and_asyncpg(self):
        code = """
import sys
from unittest.mock import MagicMock
from psycopg2.extensions import parse_dsn
sys.path.insert(0, 'consent-protocol')
import tests.conftest as cf

base_args = dict(base_port=5432, base_db='command_test', worker_db='command_test_w_deadbeef_gw2')

# 1. psycopg2: URI DSN, DSN + kwarg override TO command_test, DSN + kwarg override AWAY, quoted libpq, unrelated host/port
a, k = cf._rewrite_psycopg2_connect_args(
    ('postgresql://command_test:pw@127.0.0.1:5432/command_test',), {}, **base_args
)
assert parse_dsn(a[0])['dbname'] == 'command_test_w_deadbeef_gw2', a

a_to, k_to = cf._rewrite_psycopg2_connect_args(
    ('postgresql://command_test:pw@127.0.0.1:5432/other_db',), {'dbname': 'command_test', 'cursor_factory': object}, **base_args
)
assert parse_dsn(a_to[0])['dbname'] == 'command_test_w_deadbeef_gw2', a_to
assert k_to == {'cursor_factory': object}, k_to

a_away, k_away = cf._rewrite_psycopg2_connect_args(
    ('postgresql://command_test:pw@127.0.0.1:5432/command_test',), {'dbname': 'connector_test_abc'}, **base_args
)
assert a_away == ('postgresql://command_test:pw@127.0.0.1:5432/command_test',) and k_away == {'dbname': 'connector_test_abc'}

a_quoted, _ = cf._rewrite_psycopg2_connect_args(
    ("host='127.0.0.1' port='5432' dbname='command_test' user='command_test'",), {}, **base_args
)
assert parse_dsn(a_quoted[0])['dbname'] == 'command_test_w_deadbeef_gw2', a_quoted

a_remote, _ = cf._rewrite_psycopg2_connect_args(
    ('postgresql://command_test:pw@prod.example:5432/command_test',), {}, **base_args
)
assert a_remote[0].endswith('/command_test'), a_remote

a_port, k_port = cf._rewrite_psycopg2_connect_args(
    (), {'host': '127.0.0.1', 'port': 25432, 'dbname': 'command_test'}, **base_args
)
assert a_port == () and k_port['dbname'] == 'command_test'

# Explicit positional None and dsn=None MUST still normalize effective kwargs!
a_pos_none, _ = cf._rewrite_psycopg2_connect_args(
    (None,), {'host': '127.0.0.1', 'port': 5432, 'dbname': 'command_test'}, **base_args
)
assert parse_dsn(a_pos_none[0])['dbname'] == 'command_test_w_deadbeef_gw2', a_pos_none
a_kw_none, _ = cf._rewrite_psycopg2_connect_args(
    (), {'dsn': None, 'host': 'localhost', 'port': 5432, 'database': 'command_test'}, **base_args
)
assert parse_dsn(a_kw_none[0])['dbname'] == 'command_test_w_deadbeef_gw2', a_kw_none

# 2. asyncpg: URI DSN, positional None / dsn=None, query-only ?dbname, multi-host URI, overrides, remote passthrough
aa1, ak1 = cf._rewrite_asyncpg_connect_args(
    ('postgresql://command_test:pw@127.0.0.1:5432/command_test',), {'min_size': 1}, **base_args
)
assert aa1[0].endswith('/command_test_w_deadbeef_gw2') and ak1 == {'min_size': 1}, (aa1, ak1)

aa_pos_none, ak_pos_none = cf._rewrite_asyncpg_connect_args(
    (None,), {'host': '127.0.0.1', 'port': 5432, 'database': 'command_test'}, **base_args
)
assert aa_pos_none == (None,) and ak_pos_none['database'] == 'command_test_w_deadbeef_gw2', (aa_pos_none, ak_pos_none)

aa_kw_none, ak_kw_none = cf._rewrite_asyncpg_connect_args(
    (), {'dsn': None, 'host': 'localhost', 'port': 5432, 'database': 'command_test'}, **base_args
)
assert ak_kw_none['database'] == 'command_test_w_deadbeef_gw2', (aa_kw_none, ak_kw_none)

aa_q1, ak_q1 = cf._rewrite_asyncpg_connect_args(
    ('postgresql://127.0.0.1:5432?dbname=command_test',), {}, **base_args
)
assert ak_q1['database'] == 'command_test_w_deadbeef_gw2', (aa_q1, ak_q1)

aa_q2, ak_q2 = cf._rewrite_asyncpg_connect_args(
    ('postgresql://?host=127.0.0.1&port=5432&dbname=command_test',), {}, **base_args
)
assert ak_q2['database'] == 'command_test_w_deadbeef_gw2', (aa_q2, ak_q2)

aa_mh, ak_mh = cf._rewrite_asyncpg_connect_args(
    ('postgresql://127.0.0.1:5432,localhost:5432/command_test',), {}, **base_args
)
assert ak_mh['database'] == 'command_test_w_deadbeef_gw2', (aa_mh, ak_mh)

# Multi-host containing a remote host or non-matching port MUST NOT rewrite
aa_mh_remote, ak_mh_remote = cf._rewrite_asyncpg_connect_args(
    ('postgresql://127.0.0.1:5432,prod.example:5432/command_test',), {}, **base_args
)
assert 'database' not in ak_mh_remote and aa_mh_remote[0].endswith('/command_test'), (aa_mh_remote, ak_mh_remote)

aa_mh_port, ak_mh_port = cf._rewrite_asyncpg_connect_args(
    ('postgresql://127.0.0.1:5432,localhost:25432/command_test',), {}, **base_args
)
assert 'database' not in ak_mh_port and aa_mh_port[0].endswith('/command_test'), (aa_mh_port, ak_mh_port)

aa2, ak2 = cf._rewrite_asyncpg_connect_args(
    ('postgresql://command_test:pw@127.0.0.1:5432/other_db',), {'database': 'command_test', 'max_size': 3}, **base_args
)
assert ak2['database'] == 'command_test_w_deadbeef_gw2' and ak2['max_size'] == 3, (aa2, ak2)

aa3, ak3 = cf._rewrite_asyncpg_connect_args(
    ('postgresql://command_test:pw@127.0.0.1:5432/command_test',), {'database': 'connector_test_9'}, **base_args
)
assert aa3[0].endswith('/command_test') and ak3 == {'database': 'connector_test_9'}, (aa3, ak3)

aa4, ak4 = cf._rewrite_asyncpg_connect_args(
    ('postgresql://command_test:pw@127.0.0.1:5432/command_test',), {'host': 'remote.example'}, **base_args
)
assert aa4[0].endswith('/command_test') and ak4 == {'host': 'remote.example'}, (aa4, ak4)

# 3. Live router wraps psycopg2.connect and preserves passthrough for isolated_postgres
import psycopg2
seen = []
def fake_connect(*args, **kwargs):
    seen.append((args, kwargs))
    return MagicMock()
psycopg2.connect = fake_connect
ok = cf._install_worker_postgres_db_router(
    'postgresql+psycopg2://command_test:command_test@127.0.0.1:5432/command_test',
    'command_test_w_deadbeef_gw2',
)
assert ok
psycopg2.connect(host='127.0.0.1', port=5432, dbname='command_test')
assert parse_dsn(seen[-1][0][0])['dbname'] == 'command_test_w_deadbeef_gw2', seen[-1]
psycopg2.connect('postgresql://command_test:pw@127.0.0.1:5432/command_test', dbname='connector_test_123')
assert seen[-1][1]['dbname'] == 'connector_test_123', seen[-1]

ns = {'__name__': 'tests.helpers.isolated_postgres', 'psycopg2': psycopg2}
exec("psycopg2.connect(host='127.0.0.1', port=5432, dbname='command_test')", ns)
assert seen[-1][1]['dbname'] == 'command_test', seen[-1]
print('CONFTEST_ROUTER_OK')
"""
        res = subprocess.run([_protocol_python(), "-c", code], cwd=ROOT, capture_output=True, text=True, timeout=30)
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertIn("CONFTEST_ROUTER_OK", res.stdout)


if __name__ == "__main__":
    unittest.main()
