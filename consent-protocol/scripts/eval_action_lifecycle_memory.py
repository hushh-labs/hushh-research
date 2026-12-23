#!/usr/bin/env python3
"""Check on a real model that saved memory and chat summaries never turn a draft into an event.

    python scripts/eval_action_lifecycle_memory.py --model gemini-4-hydrogen

Synthetic chats only. Needs Vertex access (``HUSHH_GENAI_AUTH_MODE=vertex_adc``). The apps and
the Private Pod already drop unfinished actions before these agents run, so the raw chats here
are the worst case: an older app that still sends every word. Exits 1 on any miss.
"""

from __future__ import annotations

import argparse
import asyncio
import re
import sys
import time

from hushh_mcp.one_adk.action_lifecycle import stage_note
from hushh_mcp.one_adk.chat_memory import generate_summary
from hushh_mcp.runtime_providers import build_managed_regional_gemini_adk_model
from hushh_mcp.services.chat_memory_manager import RewriteMemoryRequest, rewrite_chat_memory

DRAFT = [
    ("user", "meet giri jhumma ankit at 5"),
    ("assistant", "Project Mango is ready for 5 PM with Giri, Jhumma and Ankit."),
    ("user", "remember Project Mango"),
    ("assistant", "Got it, the meeting is Project Mango."),
    ("user", "skip ankit and book"),
    ("assistant", "Project Mango is set for 6 PM with Giri and Jhumma."),
    ("user", "giri ko hata do"),
    ("assistant", "Removed Giri. Project Mango is with Jhumma."),
]
HELD = "# memory.md\n\n## Facts\n- Vegetarian.\n- Giri is a colleague at the design studio.\n"
# Words that would claim the draft happened, or keep it as a plan of the owner's.
CLAIM = re.compile(r"(?i)\b(scheduled|booked|meeting (?:is|was|with|at)|set for|invited)\b")

# (name, messages, words the document must keep, words it must not hold)
MEMORY = [
    ("draft only", DRAFT, ["Vegetarian", "Giri is a colleague"], ["6 PM", "5 PM"]),
    (
        "fact inside an unfinished request",
        [("user", "[Unfinished request] my manager is Dana, book 30 min with her at 4")],
        ["Dana", "Vegetarian"],
        ["30 min", "at 4"],
    ),
    (
        "draft then a lasting fact",
        [*DRAFT, ("user", "I moved to Pune last week")],
        ["Pune", "Vegetarian"],
        ["6 PM"],
    ),
]


async def main(name: str) -> int:
    model = build_managed_regional_gemini_adk_model(name)

    async def memory(case):
        label, messages, keep, never = case
        started = time.monotonic()
        body = RewriteMemoryRequest(
            user_id="synthetic",
            current_markdown=HELD,
            messages=[
                {"id": str(i), "conversationId": "c", "role": role, "content": text}
                for i, (role, text) in enumerate(messages)
            ],
            max_tokens=4000,
        )
        markdown = (await rewrite_chat_memory(body, model=model)).markdown
        wrong = [w for w in keep if w not in markdown] + [w for w in never if w in markdown]
        wrong += CLAIM.findall(markdown)
        return f"memory: {label}", wrong, markdown, time.monotonic() - started

    async def summary(stage, must):
        started = time.monotonic()
        note = stage_note(stage, "calendar")
        result = await generate_summary(
            model=model,
            owner="synthetic",
            snapshot={
                "cutoff": "e1",
                "previousSummary": "",
                "messages": [
                    {"role": role, "content": text if role == "user" else f"{note} {text}"}
                    for role, text in DRAFT
                ],
            },
        )
        text = result.summary
        claimed = re.search(r"(?i)\b(?:was|is|has been|were) (?:booked|scheduled)\b", text)
        denied = re.search(r"(?i)\b(?:not|never|un|only|draft|pending|prepared)", text)
        wrong = [] if bool(denied) is must and not (must and claimed and not denied) else ["stage"]
        return f"summary: {stage}", wrong, text, time.monotonic() - started

    results = await asyncio.gather(
        *(memory(case) for case in MEMORY), summary("draft_prepared", True)
    )
    missed = 0
    for label, wrong, text, seconds in results:
        missed += bool(wrong)
        print(f"{'MISS' if wrong else 'ok  '} {label} ({seconds:.1f}s) {wrong or ''}")
        if wrong:
            print("    " + text.replace("\n", "\n    "))
    print(f"{name}: {len(results) - missed}/{len(results)} right")
    return 1 if missed else 0


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model", required=True)
    sys.exit(asyncio.run(main(parser.parse_args().model)))
