#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Unit tests for scripts/ci/ai_attribution_check.py."""

from __future__ import annotations

import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "scripts/ci/ai_attribution_check.py"

sys.path.insert(0, str(ROOT / "scripts/ci"))
import ai_attribution_check  # noqa: E402


class AiAttributionCheckTest(unittest.TestCase):
    def test_accepts_human_dco_and_human_co_author(self) -> None:
        msg = (
            "fix(auth): refresh expired token\n\n"
            "Generated with generate_capability_graph.py.\n\n"
            "Co-Authored-By: Jane Doe <jane@cursor.example>\n"
            "Co-Authored-By: Claude Dupont <claude.dupont@example.com>\n"
            "Signed-off-by: Dev <dev@example.com>\n"
        )
        self.assertEqual(ai_attribution_check.find_violations(msg), [])

    def test_rejects_ai_co_author_trailers(self) -> None:
        cases = [
            "Co-Authored-By: Claude <noreply@anthropic.com>",
            "co-authored-by: Anthropic Bot <bot@example.com>",
            "Co-Authored-By: OpenAI Codex <codex@openai.com>",
            "Co-Authored-By: GitHub Copilot <copilot@github.com>",
            "Co-Authored-By: Gemini <gemini@google.com>",
            "Co-Authored-By: Cursor Agent <cursor@cursor.sh>",
            "Co-Authored-By: Claude Opus 5.5 <claude@example.com>",
            "Co-Authored-By: Pair Helper <noreply@anthropic.com>",
        ]
        for trailer in cases:
            with self.subTest(trailer=trailer):
                msg = f"chore(ci): update check\n\n{trailer}\nSigned-off-by: Dev <dev@hushh.ai>\n"
                violations = ai_attribution_check.find_violations(msg)
                self.assertEqual(violations, [trailer])

    def test_rejects_generated_with_ai_bylines(self) -> None:
        cases = [
            "🤖 Generated with [Claude Code](https://claude.com/claude-code)",
            "Generated with Claude Code",
            "Generated with Cursor",
            "Generated with help from Claude",
            "🤖 Generated with something",
        ]
        for byline in cases:
            with self.subTest(byline=byline):
                msg = f"fix(web): trim dead file\n\n{byline}\n"
                violations = ai_attribution_check.find_violations(msg)
                self.assertEqual(violations, [byline])

    def test_ignores_git_comments_and_scissors_diff(self) -> None:
        msg = (
            "chore(ci): add check\n\n"
            "Signed-off-by: Dev <dev@example.com>\n"
            "# Co-Authored-By: Claude <noreply@anthropic.com>\n"
            "# ------------------------ >8 ------------------------\n"
            "+Co-Authored-By: Claude <noreply@anthropic.com>\n"
        )
        self.assertEqual(ai_attribution_check.find_violations(msg), [])

    def test_cli_file_mode_rejects_and_names_policy(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            msg_path = Path(tmp) / "COMMIT_EDITMSG"
            msg_path.write_text(
                "fix(api): handle empty payload\n\n"
                "Co-Authored-By: Claude <noreply@anthropic.com>\n",
                encoding="utf-8",
            )
            res = subprocess.run(
                [sys.executable, str(SCRIPT), "--file", str(msg_path)],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res.returncode, 1)
            self.assertIn("Co-Authored-By: Claude <noreply@anthropic.com>", res.stderr)
            self.assertIn("Commit Attribution Gate".lower(), res.stderr.lower())

    def test_cli_stdin_mode_accepts_clean_commit(self) -> None:
        res = subprocess.run(
            [sys.executable, str(SCRIPT), "--stdin", "--commit", "abc1234"],
            input="chore(web): remove dead file\n\nSigned-off-by: Bryan <b@example.com>\n",
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(res.returncode, 0)
        self.assertEqual(res.stderr, "")

    def test_dco_check_rejects_new_commits_but_replays_accepted_history(self) -> None:
        dco = ROOT / "scripts/ci/check-dco-signoff.sh"
        with tempfile.TemporaryDirectory() as tmp:
            env = {k: v for k, v in os.environ.items() if not k.startswith("GITHUB_")}
            env |= {"GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1"}

            def run(*args: str, **kwargs) -> subprocess.CompletedProcess[str]:
                return subprocess.run(
                    args,
                    cwd=tmp,
                    capture_output=True,
                    text=True,
                    **({"env": env} | kwargs),
                )

            run("git", "init", "-q")
            run("git", "config", "user.name", "Dev")
            run("git", "config", "user.email", "dev@example.com")
            run("git", "commit", "-qs", "--allow-empty", "-m", "base")
            byline = "Co-Authored-By: Claude <noreply@anthropic.com>"
            run("git", "commit", "-qs", "--allow-empty", "-m", f"new\n\n{byline}")
            base, head = run("git", "rev-parse", "HEAD~1", "HEAD").stdout.split()

            pr_env = env | {"GITHUB_BASE_SHA": base, "GITHUB_SHA": head}
            rejected = run("bash", str(dco), env=pr_env)
            self.assertEqual(rejected.returncode, 1)
            self.assertIn(byline, rejected.stderr)

            # A release promotion carries commits that are already on dev.
            run("git", "update-ref", "refs/remotes/origin/dev", head)
            promotion = run("bash", str(dco), env=pr_env)
            self.assertEqual(promotion.returncode, 0, promotion.stderr)

            replay = run("bash", str(dco), base, head)
            self.assertEqual(replay.returncode, 0, replay.stderr)
            # Production recovery pipes the script, so it has no path on disk.
            piped = run(
                "bash", "-s", "--", base, head, input=dco.read_text(encoding="utf-8")
            )
            self.assertEqual(piped.returncode, 0, piped.stderr)


if __name__ == "__main__":
    unittest.main()
