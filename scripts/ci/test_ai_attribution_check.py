#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Unit tests for scripts/ci/ai_attribution_check.py."""

import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from ai_attribution_check import find_violations

CI = Path(__file__).resolve().parent
SCRIPT = CI / "ai_attribution_check.py"
CLAUDE = "Co-Authored-By: Claude <noreply@anthropic.com>"
SIGNOFF = "Signed-off-by: Dev <dev@example.com>"


def run(*args: object, **kwargs) -> subprocess.CompletedProcess[str]:
    return subprocess.run([str(arg) for arg in args], capture_output=True, text=True, **kwargs)


class AiAttributionCheckTest(unittest.TestCase):
    def test_accepts_human_credit_git_comments_and_the_scissors_diff(self) -> None:
        for body in (
            "Generated with generate_capability_graph.py.",
            "Co-Authored-By: Jane Doe <jane@cursor.example>",
            "Co-Authored-By: Claude Dupont <claude.dupont@example.com>",
            f"# {CLAUDE}",
            "# Generated with Claude Code",
            f"# ------------------------ >8 ------------------------\n+{CLAUDE}\n{CLAUDE}",
        ):
            with self.subTest(body=body):
                self.assertEqual(find_violations(f"fix: x\n\n{SIGNOFF}\n{body}\n"), [])

    def test_rejects_ai_credit(self) -> None:
        for line in (
            CLAUDE,
            "co-authored-by: Anthropic Bot <bot@example.com>",
            "Co-Authored-By: OpenAI Codex <codex@openai.com>",
            "Co-Authored-By: GitHub Copilot <copilot@github.com>",
            "Co-Authored-By: Gemini <gemini@google.com>",
            "Co-Authored-By: Cursor Agent <cursor@cursor.sh>",
            "Co-Authored-By: Claude Opus 5.5 <claude@example.com>",
            "Co-Authored-By: Pair Helper <noreply@anthropic.com>",
            "🤖 Generated with [Claude Code](https://claude.com/claude-code)",
            "Generated with Claude Code",
            "Generated with Cursor",
            "Generated with help from Claude",
            "🤖 Generated with something",
        ):
            with self.subTest(line=line):
                self.assertEqual(find_violations(f"fix: x\n\n{line}\n{SIGNOFF}\n"), [line])

    def test_cli_rejects_a_message_file_and_accepts_clean_stdin(self) -> None:
        with tempfile.NamedTemporaryFile("w", encoding="utf-8") as message:
            message.write(f"fix(api): handle empty payload\n\n{CLAUDE}\n")
            message.flush()
            rejected = run(sys.executable, SCRIPT, "--file", message.name)
        self.assertEqual(rejected.returncode, 1)
        self.assertIn(CLAUDE, rejected.stderr)
        self.assertIn("Commit Attribution Gate", rejected.stderr)

        clean = run(sys.executable, SCRIPT, "--stdin", "--commit", "abc1234", input=SIGNOFF)
        self.assertEqual((clean.returncode, clean.stderr), (0, ""))

    def test_dco_check_rejects_new_commits_but_replays_accepted_history(self) -> None:
        dco = CI / "check-dco-signoff.sh"
        env = {k: v for k, v in os.environ.items() if not k.startswith("GITHUB_")}
        env |= {"GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1"}
        with tempfile.TemporaryDirectory() as tmp:
            at = {"cwd": tmp, "env": env}
            run("git", "init", "-q", **at)
            for message in ("base", f"new\n\n{CLAUDE}"):
                identity = ("-c", "user.name=Dev", "-c", "user.email=dev@example.com")
                run("git", *identity, "commit", "-qs", "--allow-empty", "-m", message, **at)
            base, head = run("git", "rev-parse", "HEAD~1", "HEAD", **at).stdout.split()

            in_pr = {"cwd": tmp, "env": env | {"GITHUB_BASE_SHA": base, "GITHUB_SHA": head}}
            rejected = run("bash", dco, **in_pr)
            self.assertEqual(rejected.returncode, 1)
            self.assertIn(CLAUDE, rejected.stderr)

            # A release promotion carries commits that are already on dev.
            run("git", "update-ref", "refs/remotes/origin/dev", head, **at)
            # Production recovery pipes the script, so it has no path on disk.
            piped = run("bash", "-s", "--", base, head, input=dco.read_text("utf-8"), **at)
            for accepted in (run("bash", dco, **in_pr), run("bash", dco, base, head, **at), piped):
                self.assertEqual(accepted.returncode, 0, accepted.stderr)


if __name__ == "__main__":
    unittest.main()
