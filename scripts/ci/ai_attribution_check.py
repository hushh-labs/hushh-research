#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Reject AI co-author trailers and "Generated with" bylines in a commit message.

Human Co-Authored-By and DCO Signed-off-by trailers pass.
"""

import argparse
import re
import sys
from pathlib import Path

SCISSORS_LINE = "# ------------------------ >8 ------------------------"
AI_NAMES = "claude|anthropic|codex|copilot|gemini|cursor|openai"
# A co-author is an AI tool when the whole name is, so "Claude Dupont" passes.
AI_NAME_WORD = (
    rf"(?:{AI_NAMES}|github|google"
    r"|opus|sonnet|haiku|fable|code|cli|agent|bot|[\d.]+)(?:\[bot\])?"
)
AI_BYLINE_RE = re.compile(
    rf"co-authored-by\s*:\s*(?=[^<]*\b(?:{AI_NAMES})\b)(?:{AI_NAME_WORD}\s+)*{AI_NAME_WORD}\s*(?:<|$)"
    r"|co-authored-by\s*:.*@(?:anthropic\.com|openai\.com|cursor\.(?:com|sh))\s*>"
    rf"|[^\w\s]*\s*generated\s+with\b.*\b(?:{AI_NAMES}|ai)\b"
    r"|🤖\s*generated\s+with\b",
    re.IGNORECASE,
)


def find_violations(message: str) -> list[str]:
    """Return the lines that credit an AI tool, ignoring git comments and the diff."""
    lines = [line.strip() for line in message.splitlines()]
    if SCISSORS_LINE in lines:
        lines = lines[: lines.index(SCISSORS_LINE)]
    return [line for line in lines if not line.startswith("#") and AI_BYLINE_RE.match(line)]


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--file", type=Path)
    source.add_argument("--stdin", action="store_true")
    parser.add_argument("--commit", default="message", help="SHA to name in the error")
    args = parser.parse_args()

    message = args.file.read_text("utf-8", "replace") if args.file else sys.stdin.read()
    violations = find_violations(message)
    if not violations:
        return 0
    print(
        f"AI attribution trailer or byline rejected in commit {args.commit}:",
        *(f"  - {line}" for line in violations),
        "Remove the line above (git commit --amend) and keep human DCO signoff (git commit -s).",
        "Policy: Commit Attribution Gate (.agents/instructions.md#project-wide-commit-attribution-gate-hard-rule)",
        sep="\n",
        file=sys.stderr,
    )
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
