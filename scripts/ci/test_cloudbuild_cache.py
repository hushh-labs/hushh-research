# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Offline tests for the Cloud Build read path and isolated publisher."""

import io
import json
import os
import stat
import sys
import tempfile
import unittest
import zipfile
from contextlib import redirect_stderr
from pathlib import Path
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import cloudbuild_cache as cache  # noqa: E402
import cloudbuild_lane_runner as runner  # noqa: E402
import gha_workflow as gha  # noqa: E402

POLICY = {
    "project": "hussh-ci-compute",
    "region": "us-central1",
    "dependency_cache_bucket": "test-deps",
    "logs_bucket": "test-logs",
}


class DependencyCacheTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.repo = Path(temp.name).resolve()
        self.home = self.repo / "home"
        self.archive = self.repo / "cache.zip"
        for inputs in cache.INPUTS.values():
            for name in inputs:
                path = self.repo / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text("lock")
        self.write_projects("1.0")

    def write_projects(self, version):
        lock, manifest = (self.repo / name for name in cache.INPUTS["web"])
        root = {"name": "web", "version": version}
        dep = {"version": "1.0", "integrity": "sha512-original"}
        manifest.write_text(json.dumps(dict(root, scripts={"install": "setup"})))
        lock.write_text(json.dumps(dict(root, packages={"": root, "node_modules/lib": dep})))
        lock, manifest = (self.repo / name for name in cache.INPUTS["uv"])
        manifest.write_text(
            f'[project]\nname = "api"\nversion = "{version}"\ndependencies = ["lib"]'
        )
        lock.write_text(
            f'[[package]]\nname = "api"\nversion = "{version}"\nsource = {{ virtual = "." }}\n'
            '[[package]]\nname = "api"\nversion = "1.0"\n'
            'source = { registry = "https://example.org" }'
        )

    def test_only_dependency_downloads_ignore_project_release(self):
        # Reason: guards web and uv cache key stability across release version bumps while invalidating build caches and mismatched lockfiles.
        def key(kind):
            return cache.object_name(kind, self.repo, ["linux"])

        before = {kind: key(kind) for kind in cache.INPUTS}
        self.write_projects("2.0")
        for kind in ("web", "uv"):
            with self.subTest(kind=kind):
                self.assertEqual(before[kind], key(kind))
        for kind in ("next", "gradle", "mypy"):
            self.assertNotEqual(before[kind], key(kind))

        web_lock, web_manifest = cache.INPUTS["web"]
        uv_lock, uv_manifest = cache.INPUTS["uv"]
        for kind, name in (("web", web_lock), ("uv", uv_lock)):
            with self.subTest(stale_lock=name):
                path = self.repo / name
                original = path.read_text()
                path.write_text(original.replace("2.0", "1.0", 1))
                with self.assertRaises(ValueError):
                    key(kind)
                path.write_text(original)
        for kind, name, value in (
            ("web", web_manifest, "setup"),
            ("web", web_lock, "sha512-original"),
            ("web", web_lock, "1.0"),
            ("uv", uv_manifest, "lib"),
            ("uv", uv_lock, "1.0"),
        ):
            with self.subTest(name=name, value=value):
                path = self.repo / name
                original = path.read_text()
                path.write_text(original.replace(value, "changed"))
                self.assertNotEqual(before[kind], key(kind))
                path.write_text(original)

    def test_key_binds_each_input_runtime_and_app(self):
        keys = set()
        for kind, names in cache.INPUTS.items():
            key = cache.object_name(kind, self.repo, ["linux", "24"])
            self.assertEqual(key, cache.object_name(kind, self.repo, ["linux", "24"]))
            self.assertNotEqual(key, cache.object_name(kind, self.repo, ["linux", "22"]))
            self.assertNotEqual(key, cache.object_name(kind, self.repo, ["mac", "24"]))
            keys.add(key)
            for name in names:
                path = self.repo / name
                original = path.read_text()
                if kind in {"web", "uv"}:
                    path.write_text("invalid")
                    with self.assertRaises(ValueError):
                        cache.object_name(kind, self.repo, ["linux", "24"])
                if kind == "web":
                    changed = json.dumps(dict(json.loads(original), extra=True))
                else:
                    changed = original + "\nextra = true"
                path.write_text(changed)
                self.assertNotEqual(key, cache.object_name(kind, self.repo, ["linux", "24"]))
                path.write_text(original)
        self.assertEqual(len(keys), len(cache.INPUTS))

    @patch.object(cache, "transfer")
    @patch.object(cache, "runtime", return_value=["node"])
    def test_disabled_miss_error_and_hit(self, runtime, transfer):
        for policy in (
            {},
            dict(POLICY, region="elsewhere"),
            dict(POLICY, dependency_cache_bucket="test-logs"),
        ):
            self.assertFalse(cache.Cache(policy, self.repo, self.home).restore("web", {}))
        runtime.assert_not_called()
        transfer.assert_not_called()
        source = self.repo / "seed"
        source.mkdir()
        (source / "content-v2").mkdir()
        (source / "content-v2/blob").write_bytes(b"package")
        (source / ".npmrc").write_text("excluded")

        def read(bucket, key, path):
            cache.pack("web", source, path)
            return True

        transfer.side_effect = [False, TimeoutError(), True]
        for _ in range(3):
            reader = cache.Cache(POLICY, self.repo, self.home)
            self.assertFalse(reader.restore("web", {}))
            self.assertEqual(reader.stats["misses"], 1)
        transfer.side_effect = read
        reader = cache.Cache(POLICY, self.repo, self.home)
        self.assertTrue(reader.restore("web", {}))
        self.assertEqual(reader.stats["hits"], 1)
        destination = cache.location("web", self.repo, self.home)
        self.assertEqual((destination / "content-v2/blob").read_bytes(), b"package")
        self.assertFalse((destination / ".npmrc").exists())
        self.assertTrue(all(not call.kwargs for call in transfer.call_args_list))

    def test_reject_unsafe_and_partial_archive(self):
        dest = self.repo / "out"
        for name, mode in (
            ("webpack/../../escape", stat.S_IFREG),
            ("/webpack/file", stat.S_IFREG),
            ("webpack/link", stat.S_IFLNK),
            ("fetch-cache/private", stat.S_IFREG),
        ):
            with zipfile.ZipFile(self.archive, "w") as z:
                for entry, kind in (("webpack/good", stat.S_IFREG), (name, mode)):
                    info = zipfile.ZipInfo(entry)
                    info.external_attr = kind << 16
                    z.writestr(info, "data")
            with self.assertRaises(ValueError):
                cache.unpack("next", self.archive, dest)
            self.assertFalse(dest.exists())
            self.assertFalse((self.repo / "escape").exists())

    def test_only_referenced_pypi_wheels_relocated(self):
        seed = self.repo / "seed"
        link = Path("wheels-v6/pypi/pkg/version")
        (seed / link).parent.mkdir(parents=True)
        for name in ("wheel", "unused"):
            folder = seed / "archive-v0" / name
            folder.mkdir(parents=True)
            (folder / "module").write_text("module")
        (seed / link).symlink_to(seed / "archive-v0/wheel")
        cache.pack("uv", seed, self.archive)
        dest = self.repo / "out"
        cache.unpack("uv", self.archive, dest)
        self.assertEqual((dest / link).resolve(), dest / "archive-v0/wheel")
        self.assertFalse((dest / "archive-v0/unused").exists())

    def test_setup_restore_hooks_and_no_untrusted_save(self):
        for event in ("pull_request", "merge_group"):
            facts = {
                "event": event,
                "pr": "1",
                "repository": "hushh-labs/hushh-research",
                "job": "web-core-check",
                "sha": "a" * 40,
                "base_sha": "b" * 40,
                "pr_head_sha": "c" * 40,
                "base_ref": "dev",
                "needs": {},
            }
            with (
                patch.object(runner, "HOME", self.home),
                patch.object(runner, "install_node", return_value=Path("/node/bin")),
                patch.object(runner, "install_uv", return_value=Path("/uv/bin")),
                patch.object(runner, "install_temurin", return_value=Path("/java")),
            ):
                job = runner.JobRunner(facts, {}, {}, POLICY)
                job.cache.restore = Mock(return_value=True)

                def action(name, inputs, job=job):
                    return job._use(name, inputs, {"id": "check"}, {}, 0)

                for lock, kind in cache.LOCKS.items():
                    self.assertTrue(
                        action(
                            "actions/setup-node",
                            {
                                "node-version": "24",
                                "cache": "npm",
                                "cache-dependency-path": lock,
                            },
                        )
                    )
                    self.assertEqual(job.cache.restore.call_args.args[0], kind)
                self.assertTrue(action("astral-sh/setup-uv", {"version": "0.10.10"}))
                self.assertEqual(job.cache.restore.call_args.args[0], "uv")
                self.assertEqual(job.exported["UV_CACHE_DIR"], str(self.home / ".cache/lane-uv"))
                self.assertTrue(
                    action("actions/setup-java", {"distribution": "temurin", "java-version": "21"})
                )
                self.assertEqual(job.cache.restore.call_args.args[0], "gradle")
                inputs = {"path": "hushh-webapp/.next/cache"}
                self.assertTrue(action("actions/cache/restore", inputs))
                self.assertEqual(job.cache.restore.call_args.args[0], "next")
                self.assertEqual(job.steps_ctx["check"]["outputs"]["cache-hit"], "true")
                mypy_inputs = {"path": "consent-protocol/.mypy_cache"}
                self.assertTrue(action("actions/cache/restore", mypy_inputs))
                self.assertEqual(job.cache.restore.call_args.args[0], "mypy")
                self.assertEqual(job.steps_ctx["check"]["outputs"]["cache-hit"], "true")
                with patch.object(cache, "transfer") as transfer:
                    self.assertTrue(action("actions/cache/save", inputs))
                    self.assertTrue(action("actions/cache/save", mypy_inputs))
                    transfer.assert_not_called()
                self.assertEqual(job.cache.restore.call_count, 6)

    @patch.object(cache.http.client, "HTTPConnection")
    @patch.object(cache.http.client, "HTTPSConnection")
    def test_get_only_and_size_limits(self, https, metadata):
        metadata.return_value.getresponse.return_value.read.return_value = (
            b'{"access_token":"test"}'
        )
        response = https.return_value.getresponse.return_value
        response.status = 200
        response.length = cache.MAX_BYTES + 1
        self.assertFalse(cache.transfer("bucket", "key", self.archive))
        response.read.assert_not_called()
        response.length = 4
        response.read.side_effect = [b"abc", b""]
        self.assertFalse(cache.transfer("bucket", "key", self.archive))
        for call in https.return_value.request.call_args_list:
            self.assertEqual(call.args[0], "GET")

    @patch.object(cache.http.client, "HTTPConnection")
    @patch.object(cache.http.client, "HTTPSConnection")
    def test_seed_create_only_and_collision(self, https, metadata):
        metadata.return_value.getresponse.return_value.read.return_value = (
            b'{"access_token":"test"}'
        )
        https.return_value.getresponse.return_value.status = 412
        self.archive.write_bytes(b"seed")
        self.assertTrue(cache.transfer("bucket", "cache", self.archive, create=True))
        method, url = https.return_value.request.call_args.args
        self.assertEqual(method, "POST")
        self.assertIn("ifGenerationMatch=0", url)
        self.assertNotIn("test", url)

    def test_execute_restores_next_cache_without_evaluating_hashfiles(self):
        facts = {
            "event": "pull_request",
            "pr": "1",
            "repository": "hushh-labs/hushh-research",
            "job": "web-core-check",
            "sha": "a" * 40,
            "base_sha": "b" * 40,
            "pr_head_sha": "c" * 40,
            "base_ref": "dev",
            "needs": {},
        }
        with patch.object(runner, "HOME", self.home):
            job = runner.JobRunner(facts, {}, {}, POLICY)
            job.cache.restore = Mock(return_value=True)
            restore_step = {
                "id": "next-restore",
                "uses": "actions/cache/restore@v5",
                "with": {
                    "path": "hushh-webapp/.next/cache",
                    "key": "${{ runner.os }}-nextjs-${{ hashFiles('hushh-webapp/package-lock.json') }}",
                    "restore-keys": "${{ runner.os }}-nextjs-${{ hashFiles('hushh-webapp/next.config.ts') }}-",
                },
            }
            self.assertTrue(job._execute(restore_step, {}, {}, 0))
            job.cache.restore.assert_called_once()
            self.assertEqual(job.cache.restore.call_args.args[0], "next")
            self.assertEqual(job.steps_ctx["next-restore"]["outputs"]["cache-hit"], "true")

            mypy_step = {
                "id": "mypy-restore",
                "uses": "actions/cache/restore@v5",
                "with": {
                    "path": "consent-protocol/.mypy_cache",
                    "key": "${{ hashFiles('consent-protocol/uv.lock') }}",
                },
            }
            job.cache.restore.reset_mock()
            self.assertTrue(job._execute(mypy_step, {}, {}, 0))
            job.cache.restore.assert_called_once()
            self.assertEqual(job.cache.restore.call_args.args[0], "mypy")
            self.assertEqual(job.steps_ctx["mypy-restore"]["outputs"]["cache-hit"], "true")

            # Negative controls: save and unrelated paths never restore.
            job.cache.restore.reset_mock()
            save_step = dict(restore_step, id="next-save", uses="actions/cache/save@v5")
            other_step = {
                "id": "pytest-restore",
                "uses": "actions/cache/restore@v5",
                "with": {
                    "path": "consent-protocol/.pytest_cache",
                    "key": "${{ hashFiles('consent-protocol/uv.lock') }}",
                },
            }
            with patch.object(cache, "transfer") as transfer:
                self.assertTrue(job._execute(save_step, {}, {}, 0))
                self.assertTrue(job._execute(other_step, {}, {}, 0))
                transfer.assert_not_called()
            job.cache.restore.assert_not_called()
            self.assertEqual(job.steps_ctx["pytest-restore"]["outputs"]["cache-hit"], "false")

    def test_shipped_policy_enables_cache_and_fails_open_on_miss(self):
        repo_root = Path(__file__).resolve().parents[2]
        shipped = json.loads((repo_root / "config/ci-governance.json").read_text())[
            "ci_compute_backend"
        ]
        self.assertEqual(cache.bucket_for(shipped), "hussh-ci-dependency-cache")
        self.assertNotEqual(shipped["dependency_cache_bucket"], shipped["logs_bucket"])
        with (
            patch.object(cache, "runtime", return_value=["node"]),
            patch.object(cache, "transfer", return_value=False) as transfer,
        ):
            reader = cache.Cache(shipped, self.repo, self.home)
            self.assertTrue(reader.stats["enabled"])
            self.assertFalse(reader.restore("web", {}))
            self.assertEqual(reader.stats["hits"], 0)
            self.assertEqual(reader.stats["misses"], 1)
            transfer.assert_called_once()
            self.assertEqual(transfer.call_args.args[0], "hussh-ci-dependency-cache")

    @patch.object(cache, "transfer")
    def test_untrusted_events_cannot_seed(self, transfer):
        with (
            patch.object(sys, "argv", ["seed.py", "seed", "--trusted-base", "a" * 40, "next"]),
            patch.object(cache, "bucket_for", return_value="test-deps"),
        ):
            for event in ("pull_request", "merge_group", "pull_request_target"):
                stderr = io.StringIO()
                with patch.dict(os.environ, GITHUB_EVENT_NAME=event), redirect_stderr(stderr):
                    self.assertEqual(cache.main(), 1)
                self.assertIn("untrusted GitHub event", stderr.getvalue())
        transfer.assert_not_called()

    @patch.object(cache, "transfer", return_value=True)
    @patch.object(cache, "pack")
    @patch.object(cache, "object_name", return_value="v1/web/abc.zip")
    @patch.object(cache, "runtime", return_value=["node"])
    def test_seed_empty_bucket_message_and_validated_bucket_override(
        self, _runtime, _obj, _pack, transfer
    ):
        empty_stderr = io.StringIO()
        with (
            patch.object(sys, "argv", ["seed.py", "seed", "--trusted-base", "a" * 40, "web"]),
            patch.object(cache, "bucket_for", return_value=""),
            patch.dict(os.environ, {"GITHUB_EVENT_NAME": "push"}, clear=False),
            redirect_stderr(empty_stderr),
        ):
            self.assertEqual(cache.main(), 1)
        self.assertIn("dependency_cache_bucket", empty_stderr.getvalue())
        transfer.assert_not_called()

        logs_stderr = io.StringIO()
        with (
            patch.object(
                sys,
                "argv",
                [
                    "seed.py",
                    "seed",
                    "--trusted-base",
                    "a" * 40,
                    "--bucket",
                    "hussh-ci-cloudbuild-logs-ci",
                    "web",
                ],
            ),
            patch.dict(os.environ, {"GITHUB_EVENT_NAME": "push"}, clear=False),
            redirect_stderr(logs_stderr),
        ):
            self.assertEqual(cache.main(), 1)
        self.assertIn("dependency_cache_bucket", logs_stderr.getvalue())
        transfer.assert_not_called()

        with (
            patch.object(
                sys,
                "argv",
                [
                    "seed.py",
                    "seed",
                    "--trusted-base",
                    "a" * 40,
                    "--bucket",
                    "hussh-ci-dependency-cache",
                    "web",
                ],
            ),
            patch.dict(os.environ, {"GITHUB_EVENT_NAME": "push"}, clear=False),
            patch.object(cache.subprocess, "check_output", return_value="a" * 40 + "\n"),
            patch.object(cache.subprocess, "run", return_value=Mock(returncode=0)),
        ):
            self.assertEqual(cache.main(), 0)
        transfer.assert_called_once()
        self.assertEqual(transfer.call_args.args[0], "hussh-ci-dependency-cache")
        self.assertEqual(transfer.call_args.kwargs, {"create": True})

    def test_cache_seed_cloudbuild_config_uses_mirror_worker_pool_and_machine_tag(self):
        repo_root = Path(__file__).resolve().parents[2]
        shipped = json.loads((repo_root / "config/ci-governance.json").read_text())[
            "ci_compute_backend"
        ]
        seed_cfg = gha.load_yaml(repo_root / "deploy/ci-dependency-cache-seed.cloudbuild.yaml")
        self.assertEqual(seed_cfg["options"]["pool"]["name"], shipped["worker_pool"])
        self.assertIn(f"machine-{shipped['worker_pool_machine_type']}", seed_cfg["tags"])
        self.assertIn("machine-e2-standard-8", seed_cfg["tags"])
        self.assertIn("_CACHE_BUCKET", seed_cfg["substitutions"])
        self.assertEqual(
            seed_cfg["substitutions"]["_KINDS"], "web mcp uv next gradle"
        )

    def test_next_cache_packs_and_restores_tsbuildinfo(self):
        seed = self.repo / "next-seed"
        (seed / "webpack").mkdir(parents=True)
        (seed / "webpack/chunk.pack").write_bytes(b"pack")
        (seed / ".tsbuildinfo").write_text('{"version":"5.9.3"}')
        (seed / "fetch-cache").mkdir()
        (seed / "fetch-cache/skip").write_text("excluded")
        cache.pack("next", seed, self.archive)
        dest = self.repo / "next-out"
        cache.unpack("next", self.archive, dest)
        self.assertEqual((dest / "webpack/chunk.pack").read_bytes(), b"pack")
        self.assertEqual((dest / ".tsbuildinfo").read_text(), '{"version":"5.9.3"}')
        self.assertFalse((dest / "fetch-cache").exists())

    def test_mypy_cache_packs_and_restores_version_tree(self):
        seed = self.repo / "mypy-seed"
        (seed / "3.13/hushh_mcp").mkdir(parents=True)
        (seed / "3.13/hushh_mcp/mod.meta.json").write_text('{"id":"hushh_mcp.mod"}')
        (seed / "3.13/hushh_mcp/mod.data.json").write_text('{"names":{}}')
        (seed / "3.13/file.lock").write_text("excluded")
        (seed / "CACHEDIR.TAG").write_text("Signature: 8a477f597d28d172789f06886806bc55\n")
        (seed / "secret.txt").write_text("excluded")
        cache.pack("mypy", seed, self.archive)
        dest = self.repo / "mypy-out"
        cache.unpack("mypy", self.archive, dest)
        self.assertEqual(
            (dest / "3.13/hushh_mcp/mod.meta.json").read_text(), '{"id":"hushh_mcp.mod"}'
        )
        self.assertTrue((dest / "CACHEDIR.TAG").is_file())
        self.assertFalse((dest / "3.13/file.lock").exists())
        self.assertFalse((dest / "secret.txt").exists())


if __name__ == "__main__":
    unittest.main()
