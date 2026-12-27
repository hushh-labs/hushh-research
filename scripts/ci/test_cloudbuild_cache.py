# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Offline tests for the Cloud Build read path and isolated publisher."""

import os
import stat
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import cloudbuild_cache as cache  # noqa: E402
import cloudbuild_lane_runner as runner  # noqa: E402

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
                path.write_text("changed")
                self.assertNotEqual(key, cache.object_name(kind, self.repo, ["linux", "24"]))
                path.write_text("lock")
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
                with patch.object(cache, "transfer") as transfer:
                    self.assertTrue(action("actions/cache/save", inputs))
                    transfer.assert_not_called()
                self.assertEqual(job.cache.restore.call_count, 5)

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

    @patch.object(cache, "transfer")
    def test_untrusted_events_cannot_seed(self, transfer):
        with (
            patch.object(sys, "argv", ["seed.py", "seed", "--trusted-base", "a" * 40, "next"]),
            patch.object(cache, "bucket_for", return_value="test-deps"),
        ):
            for event in ("pull_request", "merge_group", "pull_request_target"):
                with patch.dict(os.environ, GITHUB_EVENT_NAME=event):
                    self.assertEqual(cache.main(), 1)
        transfer.assert_not_called()


if __name__ == "__main__":
    unittest.main()
