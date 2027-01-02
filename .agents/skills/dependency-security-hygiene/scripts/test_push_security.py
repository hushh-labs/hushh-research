"""Exercise companion dispatch and publication without a checkout or GitHub."""

import io
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, call, patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import push_security as worker  # noqa: E402

INVOCATION = "1" * 32
BASE = "a" * 40
HEAD = "b" * 40
LOCK = "hushh-webapp/package-lock.json"
NPM = {
    "ecosystem": "npm",
    "package": "minimatch",
    "first_patched_version": "11.0.10",
    "manifest_path": LOCK,
    "alert_numbers": [7, 9],
}
PIP = {
    "ecosystem": "pip",
    "package": "filelock",
    "first_patched_version": "4.3.0",
    "manifest_path": "consent-protocol/uv.lock",
    "alert_numbers": [12],
}


def snapshot(**changes):
    return {
        "base_sha": BASE,
        "base_ref": "dev",
        "status": "action_recommended",
        "non_breaking_companion_pr": [NPM, PIP, {"ecosystem": "go", "package": "crypto"}],
        "breaking_project_79_issue": [{"package": "tar"}],
        "already_patched_on_target": [{"package": "fixed"}],
        "claimed_by_open_pr": [],
        **changes,
    }


class DispatchTests(unittest.TestCase):
    def test_only_eligible_groups_dispatch_and_failures_are_isolated(self):
        error = subprocess.CalledProcessError(1, "private command", stderr="private diagnostics")
        dispatch = Mock(side_effect=[error, {"status": "auto_merge_requested"}])
        receipt = worker.reconcile(BASE, snapshot(), dispatch)
        self.assertEqual(dispatch.call_args_list, [call(BASE, "npm", [NPM]), call(BASE, "pip", [PIP])])
        self.assertEqual(receipt["target"], BASE)
        self.assertEqual(receipt["manual_review"], ["crypto", "tar"])
        failure, other = receipt["results"]
        self.assertEqual(failure["status"], "review_required")
        self.assertEqual(failure["packages"], ["minimatch"])
        self.assertNotIn("private", json.dumps(receipt))
        self.assertEqual(other["status"], "auto_merge_requested")

    def test_rejects_stale_unavailable_or_non_dev_snapshot_before_dispatch(self):
        dispatch = Mock()
        for change in ({"base_sha": HEAD}, {"base_ref": "uat"}, {"status": "unavailable"}):
            with self.subTest(change=change), self.assertRaises(ValueError):
                worker.reconcile(BASE, snapshot(**change), dispatch)
        dispatch.assert_not_called()

    def test_group_claims_without_republishing_or_accepting_untrusted_urls(self):
        dispatch = Mock()
        report = snapshot(
            non_breaking_companion_pr=[],
            claimed_by_open_pr=[dict(PIP, claimed_by_pr=19), dict(PIP, claimed_by_pr=19)],
        )
        (claim,) = worker.reconcile(BASE, report, dispatch)["results"]
        self.assertEqual(claim["url"], f"https://github.com/{worker.DEFAULT_REPO}/pull/19")
        self.assertEqual(claim["packages"], ["filelock"])
        report["claimed_by_open_pr"][0]["claimed_by_pr"] = "https://example.org/pull/19"
        with self.assertRaises(ValueError):
            worker.reconcile(BASE, report, dispatch)
        dispatch.assert_not_called()

    def test_clean_snapshot_never_dispatches(self):
        dispatch = Mock()
        report = snapshot(status="clean", non_breaking_companion_pr=[], breaking_project_79_issue=[])
        self.assertEqual(worker.reconcile(BASE, report, dispatch)["results"], [])
        dispatch.assert_not_called()


class LocalWorkerTests(unittest.TestCase):
    def test_detached_push_uses_dev_and_companion_branch_with_strict_hooks(self):
        branch = worker.PREFIX + "npm-123"
        inherited = {
            "MAIN_SYNC_REMOTE": "other",
            "MAIN_SYNC_BRANCH": "main",
            "MAIN_SYNC_MODE": "block",
            "GITHUB_BASE_REF": "uat",
            "GITHUB_HEAD_REF": "caller",
            "GH_TOKEN": "synthetic",
        }
        with patch.object(worker.os, "environ", inherited), patch.object(subprocess, "run") as run:
            worker.command("git", "push", "origin", "HEAD:refs/heads/" + branch)
        env = run.call_args.kwargs["env"]
        self.assertEqual((env["MAIN_SYNC_REMOTE"], env["MAIN_SYNC_BRANCH"]), ("origin", "dev"))
        self.assertEqual((env["GITHUB_BASE_REF"], env["GITHUB_HEAD_REF"]), ("dev", branch))
        self.assertEqual(env["MAIN_SYNC_MODE"], "block")
        self.assertEqual(env["HUSSH_SECURITY_COMPANION"], "1")
        self.assertNotIn("GH_TOKEN", env)

    def test_read_only_report_preserves_receipt_and_ignores_busy_worker(self):
        home = Path(self.enterContext(tempfile.TemporaryDirectory()))
        directory = home / "security"
        directory.mkdir()
        receipt = directory / "latest.json"
        previous = json.dumps({
            "target": BASE, "scanned_dev_sha": BASE, "trigger_shas": [HEAD], "invocation_id": "2" * 32,
        }).encode()
        receipt.write_bytes(previous)
        git = self.enterContext(patch.object(worker, "command", return_value=str(home)))
        target = self.enterContext(patch.object(worker, "live_dev", side_effect=ValueError("private")))
        check = self.enterContext(patch.object(worker, "run_check", return_value={"status": "clean"}))

        def run(*flags):
            with (
                patch.object(sys, "argv", ["worker", *flags]),
                patch.object(sys, "stdout", io.StringIO()) as out,
            ):
                status = worker.main()
            self.assertEqual(receipt.read_bytes(), previous)
            return status, json.loads(out.getvalue())

        self.assertEqual(run(), (1, {"status": "unavailable", "base_ref": "dev"}))
        git.assert_not_called()
        check.assert_not_called()
        with (directory / "worker.lock").open("a") as lock:
            worker.fcntl.flock(lock, worker.fcntl.LOCK_EX | worker.fcntl.LOCK_NB)
            busy = run("--on-push", "--trigger-shas", HEAD, "--invocation-id", INVOCATION)
            self.assertEqual(busy, (0, {"status": "already_running"}))
            old = json.loads(receipt.read_bytes())
            self.assertEqual(old["trigger_shas"], [HEAD])
            self.assertNotEqual(old["invocation_id"], INVOCATION)
            self.assertEqual({p.name for p in directory.iterdir()}, {"latest.json", "worker.lock"})
            target.assert_called_once_with()
            target.side_effect = None
            target.return_value = BASE
            self.assertEqual(run(), (0, {"status": "clean"}))
        check.assert_called_once_with(repo=worker.DEFAULT_REPO, base_ref="dev", base_sha=BASE)

    def test_push_metadata_never_selects_the_scan_target(self):
        home = Path(self.enterContext(tempfile.TemporaryDirectory()))
        triggers = [HEAD, "c" * 40]
        self.enterContext(patch.object(worker, "command", side_effect=[str(home), ""]))
        self.enterContext(patch.object(worker, "live_dev", return_value=BASE))
        clean = snapshot(status="clean", non_breaking_companion_pr=[], breaking_project_79_issue=[])
        check = self.enterContext(patch.object(worker, "run_check", return_value=clean))
        dispatch = self.enterContext(patch.object(worker, "isolated"))
        self.enterContext(patch.object(sys, "argv", [
            "worker", "--on-push", "--invocation-id", INVOCATION, "--trigger-shas", ",".join(triggers),
        ]))
        out = self.enterContext(patch.object(sys, "stdout", io.StringIO()))
        self.assertEqual(worker.main(), 0)
        receipt = json.loads((home / "security/latest.json").read_text())
        self.assertEqual(receipt, json.loads(out.getvalue()))
        self.assertEqual(receipt["invocation_id"], INVOCATION)
        self.assertEqual(receipt["trigger_shas"], triggers)
        self.assertFalse(receipt["triggers_truncated"])
        self.assertEqual(receipt["target"], BASE)
        self.assertEqual(receipt["scanned_dev_sha"], BASE)
        check.assert_called_once_with(repo=worker.DEFAULT_REPO, base_ref="dev", base_sha=BASE)
        dispatch.assert_not_called()

    def test_invalid_trigger_metadata_rejected_before_any_worker_command(self):
        with patch.object(worker, "command") as command, patch.object(sys, "stderr", io.StringIO()):
            for invalid in ("not-a-sha", HEAD + ",branch", ",".join([HEAD] * 17)):
                with patch.object(sys, "argv", ["worker", "--on-push", "--invocation-id", INVOCATION, "--trigger-shas", invalid]):
                    with self.assertRaises(SystemExit):
                        worker.main()
            command.assert_not_called()

    def test_malformed_or_missing_id_cannot_overwrite_a_receipt(self):
        with patch.object(worker, "command") as command, patch.object(sys, "stderr", io.StringIO()):
            for extra in ([], ["--invocation-id", "x" * 32], ["--invocation-id", "a" * 33]):
                with patch.object(sys, "argv", ["worker", "--on-push", "--trigger-shas", HEAD, *extra]):
                    with self.assertRaises(SystemExit):
                        worker.main()
            command.assert_not_called()

    def test_stale_dev_persists_fetch_guidance_without_dispatch(self):
        home = Path(self.enterContext(tempfile.TemporaryDirectory()))
        origin = f"https://github.com/{worker.DEFAULT_REPO}.git"
        self.enterContext(
            patch.object(worker, "command", side_effect=[str(home), origin, origin, HEAD, BASE])
        )
        check = self.enterContext(patch.object(worker, "run_check"))
        triggers = [f"{i:040x}" for i in range(1, 17)]
        self.enterContext(patch.object(sys, "argv", [
            "worker", "--on-push", "--invocation-id", INVOCATION, "--trigger-shas", ",".join(triggers) + ",...",
        ]))
        out = self.enterContext(patch.object(sys, "stdout", io.StringIO()))
        self.assertEqual(worker.main(), 1)
        receipt = json.loads((home / "security/latest.json").read_text())
        self.assertEqual(receipt, json.loads(out.getvalue()))
        self.assertEqual(receipt["status"], "unavailable")
        self.assertIn("git fetch origin dev", receipt["reason"])
        self.assertIsNone(receipt["scanned_dev_sha"])
        self.assertEqual(receipt["invocation_id"], INVOCATION)
        self.assertEqual(receipt["trigger_shas"], triggers)
        self.assertTrue(receipt["triggers_truncated"])
        check.assert_not_called()

    def test_failed_worktree_removal_requires_review_after_publication(self):
        home = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.object(Path, "home", return_value=home))
        publish = self.enterContext(
            patch.object(worker, "publish", return_value={"status": "auto_merge_requested"})
        )

        def git(*args, **kwargs):
            if args[:5] == ("git", "worktree", "add", "--no-checkout", "--detach"):
                self.assertEqual(args[-1], BASE)
                self.assertIn(str(home / worker.EPHEMERAL_POOL_REL), args[-2])
                return ""
            if args[:3] in (
                ("git", "sparse-checkout", "init"),
                ("git", "sparse-checkout", "set"),
                ("git", "checkout", "--detach"),
            ):
                return ""
            if args[:3] == ("git", "worktree", "unlock"):
                return ""
            if args[:3] == ("git", "worktree", "prune"):
                return ""
            if args == ("git", "rev-parse", "--show-toplevel"):
                return str(kwargs["root"].resolve())
            self.assertEqual(args, ("git", "worktree", "remove", "--force", str(publish.call_args.args[0])))
            raise subprocess.CalledProcessError(1, "remove", stderr="private diagnostics")

        with patch.object(worker, "command", side_effect=git):
            receipt = worker.reconcile(BASE, snapshot(non_breaking_companion_pr=[NPM]), worker.isolated)
        publish.assert_called_once()
        self.assertEqual(receipt["results"][0]["status"], "review_required")
        self.assertNotIn("private", json.dumps(receipt))

    def test_isolated_cleans_up_if_worktree_add_fails_mid_checkout(self):
        home = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.object(Path, "home", return_value=home))
        seen = []

        def git(*args, **kwargs):
            seen.append(args)
            if args[:5] == ("git", "worktree", "add", "--no-checkout", "--detach"):
                tree = Path(args[5])
                tree.mkdir(parents=True, exist_ok=True)
                (tree / ".git").write_text("gitdir: /synthetic\n")
                raise subprocess.TimeoutExpired(args, 60)
            return ""

        with patch.object(worker, "command", side_effect=git):
            receipt = worker.reconcile(BASE, snapshot(non_breaking_companion_pr=[NPM]), worker.isolated)
        self.assertEqual(receipt["results"][0]["status"], "review_required")
        self.assertTrue(any(c[:3] == ("git", "worktree", "unlock") for c in seen))
        self.assertTrue(any(c[:3] == ("git", "worktree", "prune") for c in seen))
        pool = home / worker.EPHEMERAL_POOL_REL
        self.assertEqual(list(pool.iterdir()), [])

    def test_isolated_uses_sparse_checkout_and_unlinks_symlinks_without_recursing(self):
        home = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.object(Path, "home", return_value=home))
        shared_nm = home / "shared_node_modules"
        shared_nm.mkdir()
        sentinel = shared_nm / "keep.txt"
        sentinel.write_text("do-not-delete")
        sparse_cmds = []

        def fake_publish(tree, sha, ecosystem, rows):
            (tree / "hushh-webapp").mkdir(parents=True, exist_ok=True)
            (tree / "hushh-webapp/node_modules").symlink_to(shared_nm, target_is_directory=True)
            return {"status": "auto_merge_requested"}

        def git(*args, **kwargs):
            if args[:2] == ("git", "sparse-checkout"):
                sparse_cmds.append(args)
            if args[:5] == ("git", "worktree", "add", "--no-checkout", "--detach"):
                Path(args[5]).mkdir(parents=True, exist_ok=True)
                (Path(args[5]) / ".git").write_text("gitdir: /synthetic\n")
            if args == ("git", "rev-parse", "--show-toplevel"):
                return str(kwargs["root"].resolve())
            return ""

        with patch.object(worker, "command", side_effect=git), patch.object(worker, "publish", side_effect=fake_publish):
            receipt = worker.reconcile(BASE, snapshot(non_breaking_companion_pr=[NPM]), worker.isolated)
        self.assertEqual(receipt["results"][0]["status"], "auto_merge_requested")
        self.assertTrue(sentinel.is_file())
        self.assertTrue(any("--no-cone" in c and "hushh-webapp/package-lock.json" in c for c in sparse_cmds))
        self.assertEqual(list((home / worker.EPHEMERAL_POOL_REL).iterdir()), [])

    def test_reconcile_memoizes_repeated_failure_on_unchanged_dev_sha_and_retries_on_new_sha(self):
        dispatch = Mock(side_effect=ValueError("unresolvable pip constraint"))
        first = worker.reconcile(BASE, snapshot(non_breaking_companion_pr=[PIP]), dispatch)
        self.assertEqual(dispatch.call_count, 1)
        self.assertEqual(first["results"][0]["status"], "review_required")

        second = worker.reconcile(BASE, snapshot(non_breaking_companion_pr=[PIP]), dispatch, previous_receipt=first)
        self.assertEqual(dispatch.call_count, 1)
        self.assertTrue(second["results"][0]["memoized"])
        self.assertEqual(second["results"][0]["packages"], ["filelock"])

        third = worker.reconcile(HEAD, snapshot(base_sha=HEAD, non_breaking_companion_pr=[PIP]), dispatch, previous_receipt=second)
        self.assertEqual(dispatch.call_count, 2)
        self.assertNotIn("memoized", third["results"][0])

    def test_sweep_stale_ephemerals_removes_only_aged_security_dev_dirs(self):
        import os

        pool = Path(self.enterContext(tempfile.TemporaryDirectory()))
        stale = pool / "security-dev-old123"
        fresh = pool / "security-dev-new456"
        other = pool / "unrelated-dir"
        for d in (stale, fresh, other):
            d.mkdir()
        old_ts = worker.time.time() - (worker.STALE_EPHEMERAL_SECONDS + 60)
        os.utime(stale, (old_ts, old_ts))
        with patch.object(worker, "command", return_value=""):
            cleaned = worker.sweep_stale_ephemerals(pool)
        self.assertEqual(cleaned, 1)
        self.assertFalse(stale.exists())
        self.assertTrue(fresh.exists())
        self.assertTrue(other.exists())


class PublishTests(unittest.TestCase):
    def setUp(self):
        self.root = Path("/synthetic/isolated")
        self.enterContext(patch.object(Path, "is_dir", return_value=False))
        self.updater = self.enterContext(patch.object(worker, "apply_patch", return_value=[LOCK]))
        self.command = self.enterContext(patch.object(worker, "command", side_effect=self.respond))
        self.remote = ""
        self.head = HEAD
        self.origin = f"https://github.com/{worker.DEFAULT_REPO}.git"
        self.dev = self.local = self.parent = BASE
        self.diff = self.committed = LOCK
        self.pr = {
            "number": 17,
            "headRefOid": HEAD,
            "state": "OPEN",
            "baseRefName": "dev",
            "baseRefOid": BASE,
        }
        self.url = f"https://github.com/{worker.DEFAULT_REPO}/pull/17"

    def respond(self, *args, **kwargs):
        if args[:3] == ("git", "remote", "get-url"):
            return self.origin
        if args[:2] == ("gh", "api"):
            return self.dev
        if args[:2] == ("git", "rev-parse"):
            return {"HEAD": self.head, "HEAD^": self.parent, "origin/dev": self.local}[args[-1]]
        if args[:3] == ("git", "diff", "--name-only"):
            return self.committed if HEAD in args else self.diff
        if args[:2] == ("git", "ls-remote"):
            return self.remote
        if args[:3] == ("gh", "pr", "create"):
            return self.url
        if args[:3] == ("gh", "pr", "view"):
            return json.dumps(self.pr)
        if args[:2] in (("git", "add"), ("git", "commit"), ("git", "push")):
            self.assertEqual(kwargs.get("root"), self.root)
            return ""
        if args[:3] in (("gh", "pr", "merge"), ("git", "diff", "--cached")):
            return ""
        self.fail(f"unexpected command {args}")

    def calls(self, *prefix):
        return [c.args for c in self.command.call_args_list if c.args[: len(prefix)] == prefix]

    def publish(self):
        return worker.publish(self.root, BASE, "npm", [NPM])

    def test_verified_target_creates_dev_pr_and_pins_merge_to_reviewed_head(self):
        receipt = self.publish()
        self.updater.assert_called_once_with(self.root, [NPM])
        self.assertEqual(receipt["status"], "auto_merge_requested")
        self.assertEqual(receipt["head"], HEAD)
        (push,) = self.calls("git", "push")
        self.assertNotIn("--force", push)
        (create,) = self.calls("gh", "pr", "create")
        self.assertEqual(create[create.index("--base") + 1], "dev")
        ref = "refs/heads/" + create[create.index("--head") + 1]
        self.assertIn("HEAD:" + ref, push)
        self.assertIn("--force-with-lease=" + ref + ":", push)
        body = create[create.index("--body") + 1]
        for n in NPM["alert_numbers"]:
            self.assertIn(f"/security/dependabot/{n}", body)
        (merge,) = self.calls("gh", "pr", "merge")
        self.assertEqual(merge[3], "17")
        self.assertIn("--auto", merge)
        self.assertNotIn("--admin", merge)
        self.assertEqual(merge[merge.index("--match-head-commit") + 1], HEAD)

    def test_existing_claim_never_commits_pushes_or_merges(self):
        self.remote = HEAD + "\trefs/heads/existing"
        self.assertEqual(self.publish()["status"], "review_required")
        self.assertFalse(self.calls("git", "commit"))
        self.assertFalse(self.calls("git", "push"))
        self.assertFalse(self.calls("gh", "pr"))

    def test_unexpected_diff_or_target_drift_never_pushes(self):
        for changes in (
            {"diff": LOCK + "\nREADME.md"},
            {"committed": "README.md"},
            {"parent": HEAD},
            {"head": "bad"},
            {"dev": HEAD},
            {"dev": HEAD, "local": HEAD},
            {"dev": "bad", "local": "bad"},
            {"origin": "unapproved"},
        ):
            self.command.reset_mock()
            with self.subTest(changes=changes), patch.multiple(self, **changes):
                with self.assertRaises(ValueError):
                    self.publish()
                self.assertFalse(self.calls("git", "push"))
                self.assertFalse(self.calls("gh", "pr"))

    def test_failed_auto_merge_and_repeat_push_keep_pr_visible_without_retrying(self):
        def fail_merge(*args, **kwargs):
            if args[:3] == ("gh", "pr", "merge"):
                raise subprocess.CalledProcessError(1, "private command", stderr="private detail")
            return self.respond(*args, **kwargs)

        self.command.side_effect = fail_merge
        dispatch = Mock(side_effect=lambda *args: worker.publish(self.root, *args))
        first = snapshot(non_breaking_companion_pr=[NPM])
        repeat = snapshot(
            status="clean",
            non_breaking_companion_pr=[],
            breaking_project_79_issue=[],
            claimed_by_open_pr=[dict(NPM, claimed_by_pr=self.url)],
        )
        for report in (first, repeat, repeat):
            receipt = worker.reconcile(BASE, report, dispatch)
            (claim,) = receipt["results"]
            self.assertEqual(claim["status"], "review_required")
            self.assertEqual(claim["url"], self.url)
            self.assertEqual(claim["packages"], ["minimatch"])
            self.assertIn("queue", claim["reason"])
            self.assertNotIn("private", json.dumps(receipt))
        dispatch.assert_called_once()
        self.assertEqual(len(self.calls("gh", "pr", "merge")), 1)

    def test_failed_pr_creation_cannot_fall_through_to_merge(self):
        def fail_create(*args, **kwargs):
            if args[:3] == ("gh", "pr", "create"):
                raise subprocess.CalledProcessError(1, "create")
            return self.respond(*args, **kwargs)

        self.command.side_effect = fail_create
        report = snapshot(non_breaking_companion_pr=[NPM])
        result = worker.reconcile(BASE, report, lambda *args: worker.publish(self.root, *args))
        self.assertEqual(result["results"][0]["status"], "review_required")
        self.assertTrue(self.calls("gh", "pr", "create"))
        self.assertFalse(self.calls("gh", "pr", "merge"))

    def test_missing_review_fields_never_merge(self):
        for response in (None, {}, []):
            self.command.reset_mock()
            with self.subTest(response=response), patch.object(self, "pr", response):
                with self.assertRaises(ValueError):
                    self.publish()
                self.assertFalse(self.calls("gh", "pr", "merge"))

    def test_wrong_or_malformed_review_identity_never_merges(self):
        for changes in (
            {"headRefOid": BASE},
            {"baseRefOid": HEAD},
            {"baseRefName": "main"},
            {"state": "CLOSED"},
            {"number": 18},
            {"number": None},
            {"number": True},
            {"number": -1},
        ):
            self.command.reset_mock()
            with self.subTest(changes=changes), patch.dict(self.pr, changes):
                with self.assertRaises(ValueError):
                    self.publish()
                self.assertFalse(self.calls("gh", "pr", "merge"))


if __name__ == "__main__":
    unittest.main()
