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

AI_TOOL = r"\b(?:claude|anthropic|codex|copilot|gemini|cursor|openai)\b"
# A co-author is an AI tool when the whole name is, so "Claude Dupont" passes.
AI_NAME_WORD = (
    r"(?:claude|anthropic|codex|copilot|gemini|cursor|openai|github|google"
    r"|opus|sonnet|haiku|fable|code|cli|agent|bot|[\d.]+)(?:\[bot\])?"
)
AI_BYLINE_RE = re.compile(
    rf"^\s*(?:co-authored-by\s*:\s*(?=[^<]*{AI_TOOL})(?:{AI_NAME_WORD}\s+)*{AI_NAME_WORD}\s*(?:<|$)"
    r"|co-authored-by\s*:.*@(?:anthropic\.com|openai\.com|cursor\.(?:com|sh))\s*>"
    rf"|[^\w\s]*\s*generated\s+with\b.*(?:{AI_TOOL}|\bai\b)"
    r"|🤖\s*generated\s+with\b)",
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
        if AI_BYLINE_RE.search(raw_line):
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
