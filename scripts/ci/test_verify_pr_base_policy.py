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

    def test_version_number_inside_dependency_and_script_is_not_a_release_field(self):
        def manifest(version, pinned):
            return json.dumps({
                "version": version, "dependencies": {"lib": pinned}, "scripts": {"build": f"echo {pinned}"},
            })

        self.commit("pin", {PACKAGE: manifest("26.12.7", "26.12.7")})
        self.publish()
        self.git("checkout", "-q", "-b", "train/26.12.8", "dev")
        self.release("26.12.8")
        self.commit("bump", {PACKAGE: manifest("26.12.8", "26.12.7")})
        self.assert_passes("train/26.12.8")
        self.write({PACKAGE: manifest("26.12.8", "26.12.8")})
        self.git("commit", "-qam", "bump and change pins", "--amend")
        self.assert_refused("train/26.12.8", PACKAGE)

    def test_shipping_selectors_preserve_matching_non_release_values(self):
        old, new = "26.12.7", "26.12.8"
        old_code, new_code = "261200070", "261200080"
        cases = {
            "hushh-webapp/package-lock.json": (
                '{"version":"@version@","packages":{"":{"version":"@version@"},"node_modules/lib":{"version":"26.12.7"}}}'
            ),
            "consent-protocol/pyproject.toml": '[project]\nversion = "@version@"\ndependencies = ["lib==26.12.7"]',
            "consent-protocol/uv.lock": (
                '[[package]]\nname = "lib"\nversion = "26.12.7"\n'
                '[[package]]\nname = "hushh-consent-protocol"\nversion = "@version@"'
            ),
            "deploy/pod-release.json": '{"version":"@version@","summary":"26.12.7"}',
            "hushh-webapp/android/app/build.gradle": (
                'versionName "@version@"\nversionCode CODE\nprintln "26.12.7 261200070"'
            ),
            "hushh-webapp/ios/App/App.xcodeproj/project.pbxproj": (
                'buildSettings = { PRODUCT_BUNDLE_IDENTIFIER = com.hushh.app; MARKETING_VERSION = @version@; };'
                'buildSettings = { PRODUCT_BUNDLE_IDENTIFIER = other; MARKETING_VERSION = 26.12.7; };'
            ),
        }
        for path, template in cases.items():
            with self.subTest(path=path):
                before = template.replace("@version@", old).replace("CODE", old_code)
                expected = template.replace("@version@", new).replace("CODE", new_code)
                self.assertEqual(policy._bumped_manifest(path, before, old, new, old_code, new_code), expected)

    def test_git_errors_do_not_print_stderr_or_local_paths(self):
        missing = "f" * 40
        ok, message = self.verify("train/test", missing)
        self.assertFalse(ok)
        self.assertNotIn(str(self.repo), message)
        self.assertNotIn("fatal:", message)
        self.assertNotIn("b'", message)

    def test_release_source_allows_android_codes_but_not_other_configuration(self):
        self.git("checkout", "-q", "-b", "train/26.12.8", "dev")
        self.release("26.12.8")
        config = {"version": "26.12.8", "android_resubmit_slot": 0, "previous_android_version_code": 261200070}
        self.commit("bump", {policy.RELEASE_VERSION_FILE: json.dumps(config)})
        self.assert_passes("train/26.12.8")
        self.commit("unreviewed config", {policy.RELEASE_VERSION_FILE: json.dumps({**config, "flag": True})})
        self.assert_refused("train/26.12.8", policy.RELEASE_VERSION_FILE)

    def test_release_manifest_mode_change_is_refused(self):
        self.git("checkout", "-q", "-b", "train/26.12.8", "dev")
        self.git("update-index", "--chmod=+x", PACKAGE)
        self.git("commit", "-q", "-m", "mode only")
        self.assert_refused("train/26.12.8", PACKAGE)

    def test_local_tag_cannot_supply_the_dev_history(self):
        self.git("checkout", "-q", "-b", "release/test", "uat")
        self.commit("pending", {PRODUCT: "pending\n"})
        self.git("tag", "origin/dev")
        self.assert_refused("release/test", PRODUCT)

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

    def test_whitespace_equivalence_does_not_prove_dev_content(self):
        self.git("checkout", "-q", "-b", "release/candidate", "uat")
        head = self.commit("unreviewed text", {PRODUCT: "reviewedondev\n"})
        self.assertEqual(self.git("cherry", "origin/dev", head), f"- {head}")
        for prefix in policy.UAT_PROMOTION_PREFIXES:
            with self.subTest(prefix=prefix):
                self.assert_refused(f"{prefix}candidate", PRODUCT)

    def test_unmerged_pick_is_rejected_even_among_valid_train_changes(self):
        self.git("checkout", "-q", "-b", "feature", "dev")
        pending = self.commit("not on dev", {"unmerged.py": "pass\n"})
        self.git("checkout", "-q", "-b", "train/26.12.8", "uat")
        self.commit("rebuild", {GRAPH: '{"rebuilt": true}\n'})
        self.git("cherry-pick", "dev")
        self.git("cherry-pick", pending)
        self.release("26.12.8")
        self.commit("bump", {})
        self.assert_refused("train/26.12.8", "unmerged.py")

    def test_unreviewed_side_parent_is_checked_even_in_clean_merge(self):
        self.git("checkout", "-q", "-b", "feature", "uat")
        self.commit("unreviewed", {"side.py": "pass\n"})
        self.git("checkout", "-q", "-b", "release/candidate", "dev")
        self.git("merge", "-q", "--no-ff", "-m", "merge feature", "feature")
        self.assert_refused("release/candidate", "side.py")

    def test_exact_multi_file_copy_survives_later_dev_edits(self):
        changes = {"a file": "one\n", "another\nfile": "two\n"}
        source = self.commit("two files", changes)
        self.commit("dev moves on", {"a file": "three\n"})
        self.publish()
        self.git("checkout", "-q", "-b", "release/candidate", "uat")
        self.git("cherry-pick", source)
        self.assert_passes("release/candidate")
        self.git("update-index", "--chmod=+x", "a file")
        self.git("commit", "-q", "--amend", "--no-edit")
        self.assert_refused("release/candidate", "a file")

    def test_shallow_or_non_commit_history_cannot_prove_origin(self):
        self.assertFalse(self.verify("release/test", self.git("rev-parse", "dev:app.txt"))[0])
        (self.repo / ".git/shallow").write_text(self.git("rev-parse", "dev") + "\n")
        self.assert_refused("release/test", "full Git history")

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

    def test_stale_uat_promotion_branch_is_refused_before_burst(self):
        # UAT moves forward after the promotion branch was cut from dev (like #12232).
        self.git("checkout", "-q", "-b", "ops/promote-dev-to-uat-stale", "dev")
        stale_head = self.git("rev-parse", "HEAD")
        self.git("checkout", "-q", "uat")
        uat_hotfix = self.commit("uat hotfix", {"uat-only.txt": "landed on uat\n"})
        self.publish()
        ok, message = policy.verify_promotion_source(
            self.repo,
            head_ref="ops/promote-dev-to-uat-stale",
            head_sha=stale_head,
            intake_branch="dev",
            base_sha=uat_hotfix,
        )
        self.assertFalse(ok, message)
        self.assertIn("first-parent history", message)
        self.assertIn(uat_hotfix[:12], message)

    def test_reverse_merge_without_uat_first_parent_is_refused(self):
        self.git("checkout", "-q", "uat")
        uat_tip = self.commit("uat advance", {"uat-tip.txt": "tip\n"})
        self.publish()
        # Wrong merge direction: branch from dev and merge uat as parent 2.
        self.git("checkout", "-q", "-b", "ops/promote-dev-to-uat-reverse", "dev")
        self.git("merge", "-q", "--no-ff", "-m", "merge uat into dev", "uat")
        reverse_head = self.git("rev-parse", "HEAD")
        ok, message = policy.verify_promotion_source(
            self.repo,
            head_ref="ops/promote-dev-to-uat-reverse",
            head_sha=reverse_head,
            intake_branch="dev",
            base_sha=uat_tip,
        )
        self.assertFalse(ok, message)
        self.assertIn("first-parent history", message)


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
        workflow = workflow.split("  preflight-checks:", 1)[1].split("  preflight-gate:", 1)[0]
        self.assertIn("PR_BASE_SHA: ${{ github.event.pull_request.base.sha }}", workflow)
        self.assertIn('if [[ "$PR_BASE_REF" == uat ]]; then', workflow)
        self.assertIn("trap cleanup_head EXIT", workflow)
        self.assertLess(workflow.index('git switch --detach "$PR_BASE_SHA"'),
                        workflow.index("python3 scripts/ci/verify-pr-base-policy.py"))
        self.assertIn("PR_HEAD_SHA: ${{ github.event.pull_request.head.sha }}", workflow)
        self.assertNotIn("--base-sha", workflow)
        self.assertIn('--head-sha "$PR_HEAD_SHA"', workflow)
        self.assertIn("github.base_ref == 'uat') && '0' || '1'", workflow)

    def test_pr_base_sha_env_var_fallback_rejects_stale_uat_promotion(self):
        with tempfile.TemporaryDirectory() as raw:
            repo = Path(raw)
            env = {
                "PATH": os.environ["PATH"],
                "HOME": str(repo),
                "GIT_CONFIG_GLOBAL": os.devnull,
                "GIT_CONFIG_NOSYSTEM": "1",
                "GIT_AUTHOR_NAME": "t",
                "GIT_AUTHOR_EMAIL": "t@example.com",
                "GIT_COMMITTER_NAME": "t",
                "GIT_COMMITTER_EMAIL": "t@example.com",
            }
            def git(*args):
                return subprocess.run(
                    ["git", "-C", str(repo), *args],
                    check=True,
                    capture_output=True,
                    text=True,
                    env=env,
                ).stdout.strip()

            git("init", "-q", "-b", "dev")
            (repo / "app.txt").write_text("base\n", encoding="utf-8")
            git("add", "-A")
            git("commit", "-q", "-m", "base")
            git("branch", "uat")
            git("branch", "main")
            (repo / "feature.txt").write_text("dev\n", encoding="utf-8")
            git("add", "-A")
            stale_head = git("commit", "-q", "-m", "dev feature") or git("rev-parse", "HEAD")
            git("checkout", "-q", "uat")
            (repo / "uat-hotfix.txt").write_text("hotfix\n", encoding="utf-8")
            git("add", "-A")
            git("commit", "-q", "-m", "uat hotfix")
            uat_sha = git("rev-parse", "HEAD")
            for branch in ("dev", "uat", "main"):
                git("update-ref", f"refs/remotes/origin/{branch}", branch)

            # Exercise main() via PR_BASE_SHA env var without passing --base-sha on CLI.
            from unittest.mock import patch
            import io
            from contextlib import redirect_stdout
            out = io.StringIO()
            with (
                patch.object(policy, "_repo_root", return_value=repo),
                patch.dict(os.environ, {"PR_BASE_SHA": uat_sha}, clear=False),
                patch(
                    "sys.argv",
                    [
                        "verify-pr-base-policy.py",
                        "--policy-file",
                        str(ROOT / "config/ci-governance.json"),
                        "--base-ref",
                        "uat",
                        "--head-ref",
                        "ops/promote-dev-to-uat-stale",
                        "--head-sha",
                        stale_head,
                    ],
                ),
                redirect_stdout(out),
            ):
                rc = policy.main()
            self.assertEqual(rc, 1, out.getvalue())
            self.assertIn("first-parent history", out.getvalue())
            self.assertIn(uat_sha[:12], out.getvalue())


if __name__ == "__main__":
    unittest.main()
