"""Exercise the real pre-push shell gate in a disposable repository without remotes."""

import os
import re
import select
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[4]
WORKER = ".agents/skills/dependency-security-hygiene/scripts/push_security.py"
ZERO = "0" * 40


class PushHookTests(unittest.TestCase):
    def setUp(self):
        directory = self.enterContext(tempfile.TemporaryDirectory(prefix="hook fixture "))
        self.repo = Path(directory)
        self.env = {
            "PATH": f"{directory}:{Path(sys.executable).parent}:/usr/bin:/bin",
            "HOME": directory,
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_CONFIG_GLOBAL": os.devnull,
        }

        def put(name, text):
            path = self.repo / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(text)
            path.chmod(0o755)

        self.git("init", "-q", "-b", "topic/fixture")
        put(".githooks/pre-push", (ROOT / ".githooks/pre-push").read_text())
        put("gh", "#!/bin/sh\nprintf '%s\\n' \"$@\" > gh.args\n")
        put("consent-protocol/ops/monorepo/pre-push.sh", """
printf '%s\\n' "$@" > delegate.args
cat > delegate.refs
exit "${DELEGATE_STATUS:-0}"
""")
        put("scripts/ci/check-dco-signoff.sh", 'exit "${DCO_STATUS:-0}"\n')
        put(WORKER, """
import os, sys
os.write(int(os.environ["RECORD"]), (" ".join(sys.argv[1:]) + "\\n").encode())
os.read(int(os.environ["RELEASE"]), 1)
sys.exit(7)
""")
        self.git("add", ".")
        # The hook compares the reviewed tree. No commit, signing or remote is needed.
        self.sha = self.git("write-tree")
        self.git("update-ref", "refs/remotes/origin/dev", self.sha)
        self.branch = f"refs/heads/topic/fixture {self.sha} refs/heads/topic/$literal;one {self.sha}\n"

    def git(self, *args):
        return subprocess.check_output(["git", *args], cwd=self.repo, env=self.env, text=True).strip()

    def invoke(self, refs, *, status=0, launches=0, triggers=None, **env):
        for name in ("delegate.args", "delegate.refs", "gh.args"):
            (self.repo / name).unlink(missing_ok=True)
        # A worker waits for the hook to return. The inherited recording pipe
        # reaches EOF only after every worker exits, including on negative cases.
        record, writer = os.pipe()
        stream = self.enterContext(os.fdopen(record, "rb", buffering=0))
        release, signal = os.pipe()
        remote = "local path/$literal;two"
        try:
            result = subprocess.run(
                [".githooks/pre-push", "origin", remote], cwd=self.repo,
                env=dict(self.env, RECORD=str(writer), RELEASE=str(release), **env),
                input=refs, capture_output=True, text=True, timeout=5, pass_fds=(writer, release),
            )
        finally:
            os.close(signal)
            os.close(release)
            os.close(writer)
        events = b""
        while True:
            self.assertTrue(select.select([stream], [], [], 5)[0], "worker did not exit")
            data = stream.read(4096)
            if not data:
                break
            events += data
        self.assertEqual(result.returncode, status, result.stderr)
        ids = re.findall(r"invocation_id=([a-f0-9]{32})\b", result.stderr)
        self.assertEqual(len(ids), launches, result.stderr)
        expected = "".join(
            f"--on-push --trigger-shas {triggers or self.sha} --invocation-id {item}\n"
            for item in ids
        )
        self.assertEqual(events, expected.encode())
        if "DCO_STATUS" not in env:
            self.assertEqual((self.repo / "delegate.args").read_text(), f"origin\n{remote}\n")
            self.assertEqual((self.repo / "delegate.refs").read_text(), refs)

        return result.stderr

    def test_multi_ref_push_launches_once_without_waiting_for_worker_success(self):
        extra = f"refs/heads/second {self.sha} refs/heads/second {ZERO}\n"
        other = "b" * 40
        extra += f"refs/heads/third {other} refs/heads/third {ZERO}\n"
        extra += f"refs/heads/skip {'c' * 40} refs/heads/codex/security-dev-npm-x {ZERO}\n"
        triggers = f"{self.sha},{other}"
        message = self.invoke(self.branch + extra, launches=1, triggers=triggers)
        self.assertIn("security/latest.json", message)
        self.assertIn(triggers, message)
        self.assertIn(f"local origin/dev {self.sha}", message)
        self.assertIn("Pushed heads are not verified", message)
        self.assertNotIn("$literal", message)
        self.assertIn("topic/fixture", (self.repo / "gh.args").read_text().splitlines())

    def test_repeated_push_of_identical_sha_has_distinct_receipt_ids(self):
        first = self.invoke(self.branch, launches=1)
        second = self.invoke(self.branch, launches=1)
        self.assertIn("missing or mismatched ID means no proof", second)
        self.assertNotEqual(first.split("invocation_id=")[1][:32], second.split("invocation_id=")[1][:32])

    def test_many_refs_bound_trigger_metadata_without_changing_delegate_input(self):
        shas = [f"{n:040x}" for n in range(1, 20)]
        refs = "".join(f"refs/heads/x {sha} refs/heads/topic-{i} {ZERO}\n" for i, sha in enumerate(shas))
        expected = ",".join(shas[:16]) + ",..."
        message = self.invoke(refs, launches=1, triggers=expected)
        self.assertIn(expected, message)
        self.assertNotIn(shas[-1], message)

    def test_existing_failures_remain_blocking(self):
        self.invoke(self.branch, status=1, DCO_STATUS="1")
        self.assertFalse((self.repo / "delegate.refs").exists())
        self.invoke(self.branch, status=17, DELEGATE_STATUS="17")
        self.assertFalse((self.repo / "gh.args").exists())

    def test_skip_recursive_deletion_ci_and_changed_worker(self):
        self.invoke(self.branch, HUSSH_SECURITY_COMPANION="1")
        self.invoke(self.branch, CI="true")
        self.invoke(f"(delete) {ZERO} refs/heads/topic {self.sha}\n")
        for name in ("codex/security-dev-npm-abc", "fix/security-advisories-dev"):
            self.invoke(f"refs/heads/topic {self.sha} refs/heads/{name} {ZERO}\n")
        with (self.repo / WORKER).open("a") as file:
            file.write("# unreviewed\n")
        self.assertIn("Fetch origin/dev", self.invoke(self.branch))

    def test_unavailable_python_does_not_hide_skip_or_block_push(self):
        executable = self.repo / "python3"
        executable.write_text("#!/bin/sh\nexit 1\n")
        executable.chmod(0o755)
        self.assertIn("Python 3.11+", self.invoke(self.branch))

    def test_detached_head_launches_only_for_noncompanion_branch(self):
        # Synthetic detached ref in the disposable fixture only.
        (self.repo / ".git/HEAD").write_text("d" * 40 + "\n")
        self.invoke(f"HEAD {self.sha} refs/heads/topic {ZERO}\n", launches=1)
        self.invoke(f"HEAD {self.sha} refs/heads/codex/security-dev-npm-abc {ZERO}\n")

    def test_worker_launches_in_new_detached_session(self):
        sid_file = self.repo / "worker.sid"
        (self.repo / WORKER).write_text(
            "import os, sys\n"
            f"open({str(sid_file)!r}, 'w').write(str(os.getsid(0)))\n"
            "os.write(int(os.environ['RECORD']), (' '.join(sys.argv[1:]) + '\\n').encode())\n"
            "os.read(int(os.environ['RELEASE']), 1)\n"
        )
        self.git("add", WORKER)
        self.sha = self.git("write-tree")
        self.git("update-ref", "refs/remotes/origin/dev", self.sha)
        self.branch = f"refs/heads/topic/fixture {self.sha} refs/heads/topic/$literal;one {self.sha}\n"
        self.invoke(self.branch, launches=1)
        self.assertTrue(sid_file.is_file())
        self.assertNotEqual(int(sid_file.read_text().strip()), os.getsid(0))


if __name__ == "__main__":
    unittest.main()
