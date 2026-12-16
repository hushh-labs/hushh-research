"""Exercise the real pre-push shell gate in a disposable repository without remotes."""

import os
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
        self.git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
                 "commit", "-qm", "local fixture")
        self.sha = self.git("rev-parse", "HEAD")
        self.git("update-ref", "refs/remotes/origin/dev", self.sha)
        self.branch = f"refs/heads/topic/fixture {self.sha} refs/heads/topic/$literal;one {self.sha}\n"

    def git(self, *args):
        return subprocess.check_output(["git", *args], cwd=self.repo, env=self.env, text=True).strip()

    def invoke(self, refs, *, status=0, launches=0, **env):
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
        self.assertEqual(events, b"--on-push\n" * launches)
        if "DCO_STATUS" not in env:
            self.assertEqual((self.repo / "delegate.args").read_text(), f"origin\n{remote}\n")
            self.assertEqual((self.repo / "delegate.refs").read_text(), refs)

        return result.stderr

    def test_multi_ref_push_launches_once_without_waiting_for_worker_success(self):
        extra = f"refs/heads/second {self.sha} refs/heads/second {ZERO}\n"
        self.assertIn("security/latest.json", self.invoke(self.branch + extra, launches=1))
        self.assertIn("topic/fixture", (self.repo / "gh.args").read_text().splitlines())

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
        self.git("checkout", "--quiet", "--detach")
        self.invoke(f"HEAD {self.sha} refs/heads/topic {ZERO}\n", launches=1)
        self.invoke(f"HEAD {self.sha} refs/heads/codex/security-dev-npm-abc {ZERO}\n")


if __name__ == "__main__":
    unittest.main()
