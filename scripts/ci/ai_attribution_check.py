#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Enforce the Project-Wide Commit Attribution Gate locally and in CI.

Rejects AI co-author trailers and AI "Generated with" bylines while allowing
normal DCO Signed-off-by trailers and human Co-Authored-By trailers.
"""

from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path

SCISSORS_LINE = "# ------------------------ >8 ------------------------"

CO_AUTHOR_AI_RE = re.compile(
    r"^\s*co-authored-by\s*:.*("
    r"\b(?:claude|anthropic|codex|copilot|gemini|cursor|openai)\b"
    r"|noreply@anthropic\.com"
    r")",
    re.IGNORECASE,
)

GENERATED_WITH_AI_RE = re.compile(
    r"^\s*(?:[^\w\s]*\s*)?generated\s+with\b.*("
    r"\b(?:claude|anthropic|codex|copilot|gemini|cursor|openai|ai)\b"
    r"|\[.*?(?:claude|anthropic|codex|copilot|gemini|cursor|openai).*?\]"
    r")",
    re.IGNORECASE,
)

ROBOT_GENERATED_WITH_RE = re.compile(
    r"^\s*🤖\s*generated\s+with\b",
    re.IGNORECASE,
)


def find_violations(message: str) -> list[str]:
    """Return offending commit-message lines violating commit attribution rules."""
    violations: list[str] = []
    for raw_line in message.splitlines():
        if raw_line.strip() == SCISSORS_LINE:
            break
        if raw_line.lstrip().startswith("#"):
            continue
        if (
            CO_AUTHOR_AI_RE.search(raw_line)
            or GENERATED_WITH_AI_RE.search(raw_line)
            or ROBOT_GENERATED_WITH_RE.search(raw_line)
        ):
            violations.append(raw_line.strip())
    return violations


def format_error(violations: list[str], commit: str | None = None) -> str:
    """Format an actionable error message naming offending lines and the fix."""
    target = f"commit {commit}" if commit else "commit message"
    lines = [
        f"AI attribution trailer or byline rejected in {target}:",
        *[f"  - {line}" for line in violations],
        "Remove the line above (git commit --amend) and keep human DCO signoff (git commit -s).",
        "Policy: Commit Attribution Gate (.agents/instructions.md#project-wide-commit-attribution-gate-hard-rule)",
    ]
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Reject AI co-author trailers and Generated-with bylines."
    )
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--file", type=Path, help="Path to commit message file.")
    group.add_argument(
        "--stdin", action="store_true", help="Read commit message from stdin."
    )
    parser.add_argument(
        "--commit",
        default=None,
        help="Optional commit SHA for CI diagnostic output.",
    )
    args = parser.parse_args(argv)

    message = (
        args.file.read_text(encoding="utf-8", errors="replace")
        if args.file is not None
        else sys.stdin.read()
    )
    violations = find_violations(message)
    if violations:
        print(format_error(violations, commit=args.commit), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
