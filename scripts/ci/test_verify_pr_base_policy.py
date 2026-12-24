#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""UAT promotion branches may carry only work that Dev already has."""

import importlib.util
import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location("pr_base_policy", ROOT / "scripts/ci/verify-pr-base-policy.py")
policy = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(policy)

PACKAGE = "hushh-webapp/package.json"
GRAPH = "contracts/kai/one-capability-graph.v1.json"
PRODUCT = "hushh-webapp/components/profile/memory-files-home.tsx"


def package(version, extra=""):
    return f'{{\n  "version": "{version}",\n  "dependencies": {{{extra}}}\n}}\n'


class PromotionSource(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.repo = Path(temp.name)
        self.git("init", "-q", "-b", "dev")
        self.release("26.12.7")
        self.commit("base", {"app.txt": "one\n", GRAPH: "{}\n"})
        for branch in ("uat", "main"):
            self.git("branch", branch)
        self.commit("feature", {PRODUCT: "reviewed on dev\n"})
        self.publish()

    def git(self, *args):
        env = {
            "PATH": os.environ["PATH"], "HOME": str(self.repo),
            "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@example.com",
            "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@example.com",
        }
        return subprocess.run(
            ["git", "-C", str(self.repo), *args], check=True, capture_output=True, text=True, env=env
        ).stdout.strip()

    def write(self, files):
        for name, text in files.items():
            path = self.repo / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(text, encoding="utf-8")

    def commit(self, message, files):
        self.write(files)
        self.git("add", "-A")
        self.git("commit", "-q", "--allow-empty", "-m", message)
        return self.git("rev-parse", "HEAD")

    def release(self, version, extra=""):
        self.write({
            policy.RELEASE_VERSION_FILE: json.dumps({"version": version, "android_resubmit_slot": 0}) + "\n",
            PACKAGE: package(version, extra),
        })

    def publish(self):
        for branch in ("dev", "uat", "main"):
            self.git("update-ref", f"refs/remotes/origin/{branch}", branch)

    def verify(self, head_ref, head_sha=None):
        return policy.verify_promotion_source(
            self.repo, head_ref=head_ref, head_sha=head_sha or self.git("rev-parse", "HEAD"), intake_branch="dev"
        )

    def assert_refused(self, head_ref, expected):
        ok, message = self.verify(head_ref)
        self.assertFalse(ok, message)
        self.assertIn(expected, message)

    def assert_passes(self, head_ref):
        ok, message = self.verify(head_ref)
        self.assertTrue(ok, message)

    def test_product_commits_that_never_reached_dev_are_refused(self):
        self.git("checkout", "-q", "-b", "ops/promote-dev-to-uat-foo", "uat")
        self.commit("feat: straight to uat", {PRODUCT: "never on dev\n"})
        self.assert_refused("ops/promote-dev-to-uat-foo", PRODUCT)

    def test_exact_dev_head_passes(self):
        self.assert_passes("ops/promote-dev-to-uat-foo")

    def test_train_from_uat_merging_dev_with_a_version_bump_passes(self):
        self.git("checkout", "-q", "-b", "train/26.12.8", "uat")
        self.git("merge", "-q", "--no-ff", "-m", "merge dev", "dev")
        self.release("26.12.8")
        self.commit("bump", {GRAPH: '{"rebuilt": true}\n'})
        self.assert_passes("train/26.12.8")

    def test_dependency_change_hidden_in_a_version_bump_is_refused(self):
        self.git("checkout", "-q", "-b", "train/26.12.8", "dev")
        self.release("26.12.8", '"left-pad": "1.0.0"')
        self.commit("bump", {})
        self.assert_refused("train/26.12.8", PACKAGE)

    def test_copied_dev_commit_passes_but_an_altered_copy_does_not(self):
        self.git("checkout", "-q", "-b", "ops/promote-dev-to-uat-pick", "uat")
        self.commit("uat only", {"uat.txt": "hotfix\n"})
        self.git("branch", "-f", "uat")
        self.publish()
        self.git("cherry-pick", "dev")
        self.assert_passes("ops/promote-dev-to-uat-pick")
        self.write({PRODUCT: "altered\n"})
        self.git("add", "-A")
        self.git("commit", "-q", "--amend", "--no-edit")
        self.assert_refused("ops/promote-dev-to-uat-pick", PRODUCT)

    def merge_conflict(self, resolution):
        self.git("checkout", "-q", "uat")
        self.commit("hotfix", {"app.txt": "uat\n"})
        self.git("checkout", "-q", "dev")
        self.commit("dev edit", {"app.txt": "dev\n"})
        self.publish()
        self.git("checkout", "-q", "-b", "train/26.12.8", "uat")
        with self.assertRaises(subprocess.CalledProcessError):
            self.git("merge", "-q", "dev")
        self.commit("merge dev", {"app.txt": resolution})

    def test_conflict_resolved_to_one_reviewed_side_passes(self):
        self.merge_conflict("dev\n")
        self.assert_passes("train/26.12.8")

    def test_conflict_resolved_with_new_content_is_refused(self):
        self.merge_conflict("written during the merge\n")
        self.assert_refused("train/26.12.8", "app.txt")

    def test_unreviewed_file_added_inside_a_clean_merge_is_refused(self):
        self.git("checkout", "-q", "-b", "train/26.12.8", "uat")
        self.git("merge", "-q", "--no-ff", "--no-commit", "dev")
        self.commit("merge dev", {"smuggled.py": "print()\n"})
        self.assert_refused("train/26.12.8", "smuggled.py")

    def test_missing_head_or_history_is_refused(self):
        for head in ("", "HEAD", "f" * 40):
            with self.subTest(head=head):
                self.assertFalse(policy.verify_promotion_source(
                    self.repo, head_ref="train/26.12.8", head_sha=head, intake_branch="dev")[0])
        self.git("update-ref", "-d", "refs/remotes/origin/dev")
        self.assert_refused("train/26.12.8", "could not be compared")


class PolicyRouting(unittest.TestCase):
    def run_policy(self, head_ref, *extra):
        return subprocess.run(
            ["python3", "scripts/ci/verify-pr-base-policy.py", "--base-ref", "uat", "--head-ref", head_ref, *extra],
            cwd=ROOT, capture_output=True, text=True,
        )

    def test_every_promotion_name_needs_its_commit(self):
        for prefix in policy.UAT_PROMOTION_PREFIXES:
            with self.subTest(prefix=prefix):
                result = self.run_policy(f"{prefix}x")
                self.assertEqual(result.returncode, 1, result.stdout)
                self.assertIn("needs its exact head commit", result.stdout)

    def test_hotfix_and_main_sync_stay_open(self):
        for head_ref in ("hotfix/uat-crash", "ops/sync-main-to-uat-26-12-8"):
            with self.subTest(head_ref=head_ref):
                self.assertEqual(self.run_policy(head_ref).returncode, 0)

    def test_every_allowed_uat_name_is_classified(self):
        config = json.loads((ROOT / "config/ci-governance.json").read_text(encoding="utf-8"))
        exempt = {
            "ops/sync-main-to-uat", "sync/main-to-uat", "ops/backsync-", *policy.URGENT_UAT_HOTFIX_PREFIXES,
        }
        self.assertEqual(
            set(config["branch_flow"]["uat_allowed_head_prefixes"]), exempt | set(policy.UAT_PROMOTION_PREFIXES)
        )

    def test_ci_passes_the_head_commit_with_full_history(self):
        workflow = (ROOT / ".github/workflows/ci.yml").read_text(encoding="utf-8")
        self.assertIn("PR_HEAD_SHA: ${{ github.event.pull_request.head.sha }}", workflow)
        self.assertIn('--head-sha "$PR_HEAD_SHA"', workflow)
        self.assertIn("github.base_ref == 'uat') && '0' || '1'", workflow)


if __name__ == "__main__":
    unittest.main()
