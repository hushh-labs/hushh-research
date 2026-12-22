#!/usr/bin/env python3
"""Check the Calendar participant reading on a real model, with synthetic owners only.

    python scripts/eval_calendar_participants.py --model gemini-4-hydrogen --runs 3

Needs Vertex access (``HUSHH_GENAI_AUTH_MODE=vertex_adc``). Exits 1 on any miss. The
deterministic tests replace this model, so run it after changing the intake's instruction.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import sys
import time
from types import SimpleNamespace

from hushh_mcp.agents.calendar import participant_intake
from hushh_mcp.runtime_providers import build_managed_regional_gemini_adk_model

# (messages, already on the list, change, exact people expected in any case)
CASES: list[tuple[list[str], list[str], str, list[str]]] = [
    (
        ["schedule a meet with ankit, giri, jhumma at 5 earliest"],
        [],
        "create",
        ["ankit", "giri", "jhumma"],
    ),
    (["schedule a meet with giri, jhumma at 5"], [], "create", ["giri", "jhumma"]),
    (["call roop about Hussh Launch tomorrow"], [], "create", ["roop"]),
    (
        ["schedule a meet with ankit giri jhumma tmrw 6pm"],
        [],
        "create",
        ["ankit", "giri", "jhumma"],
    ),
    (["Meet Ari Ros Kit at 5"], [], "create", ["ari", "ros", "kit"]),
    (["catch up with Jhumma, Design Sync at 5"], [], "create", ["jhumma"]),
    (["schedule a call with Microsoft Teams for me only"], [], "create", []),
    (["meet Jhumma about R&D at 5"], [], "create", ["jhumma"]),
    (["R&D with Ari tomorrow 5pm"], [], "create", ["ari"]),
    (["meet Ari, Review Budget, 5pm"], [], "create", ["ari"]),
    (["Meet Ari and Discuss at 5"], [], "create", ["ari"]),
    (["Design Review with Ari and Bo at 4"], [], "create", ["ari", "bo"]),
    (["meet ari urgent at 5"], [], "create", ["ari"]),
    (["meet ari, urgent, talk hiring"], [], "create", ["ari"]),
    (["call with ari and share notes after"], [], "create", ["ari"]),
    (["sync with bo and review Q4"], [], "create", ["bo"]),
    (["Product Review with Kit at 3"], [], "create", ["kit"]),
    (["Product Review tomorrow at 3"], [], "create", []),
    (["block focus time at 6, just me"], [], "create", []),
    (["Remind me to call the bank at 5"], [], "create", []),
    (["lunch with mom and dad on sunday"], [], "create", ["mom", "dad"]),
    (["Ari ke saath meeting rakho aur Ros ko bhi bulao kal 5 baje"], [], "create", ["ari", "ros"]),
    (["कल 5 बजे राहुल और प्रिया के साथ मीटिंग रखो"], [], "create", ["राहुल", "प्रिया"]),
    (["Meet Ari and Ros but not Drew at 5"], [], "create", ["ari", "ros"]),
    (
        ["what's bo's email?", "email kit the deck", "schedule 30 min with ari at 5"],
        [],
        "create",
        ["ari"],
    ),
    (["meet Ari and Bo", "5 PM"], [], "create", ["ari", "bo"]),
    (["make it 6 PM"], ["Ari", "Bo"], "create", []),
    (["the second one"], ["Ari", "Bo"], "create", []),
    (["bo@studio.example"], ["Ari", "Bo"], "create", []),
    (["add Bo"], ["Ari"], "create", ["bo"]),
    (["I meant Kit, not Cy"], ["Ari", "Cy"], "create", ["kit"]),
    (["no keep everyone"], ["Ari", "Drew"], "create", []),
    (["skip ankit and book"], ["ankit", "giri"], "create", []),
    (["move my sync with Ari to 6"], [], "edit", []),
    (["add Bo and Cy to my sync with Ari"], [], "edit", ["bo", "cy"]),
    (["change the guests of the 5pm to just Cy"], [], "edit", ["cy"]),
    (["Book Ari at 5 and Bo at 6"], [], "create", ["ari", "bo"]),
    (
        ["set up a call with Mark and invite joanna@example.org"],
        [],
        "create",
        ["mark", "joanna@example.org"],
    ),
    (["meet jhumma n giri asap 2moro mrng, topic Series A"], [], "create", ["jhumma", "giri"]),
    (["invite Summer and May to lunch on Friday"], [], "create", ["summer", "may"]),
    (["Zoom with Will re Project Atlas at noon"], [], "create", ["will"]),
    (["meet with the design team and Ari"], [], "create", ["ari"]),
    (["schedule meet with ankit at 5 about giri's onboarding"], [], "create", ["ankit"]),
    (["send the invite to them both"], ["Ari", "Bo"], "create", []),
    (["1:1 with Nali thurs 10"], [], "create", ["nali"]),
    (["my manager is Dana"], ["my manager"], "create", ["dana"]),
    (["set up a call with someone from finance at 4"], [], "create", []),
    (["take Bo off the 5pm"], [], "edit", []),
]


async def main(name: str, runs: int) -> int:
    model = build_managed_regional_gemini_adk_model(name)

    async def canonical(_context):
        return model

    agent = SimpleNamespace(canonical_model_async=canonical)
    context = SimpleNamespace(
        _invocation_context=SimpleNamespace(agent=agent), state={"hussh:user_id": "synthetic"}
    )
    participant_intake.resolve_request_secret = lambda _ref: "synthetic"
    slots, seconds = asyncio.Semaphore(6), []

    async def read(case):
        messages, on_list, change, expected = case
        async with slots:
            started = time.monotonic()
            intake = await participant_intake.read_participants(
                context, change=change, messages=messages, on_list=on_list
            )
            seconds.append(time.monotonic() - started)
        got = sorted(one.phrase.casefold() for one in intake.participants) if intake else None
        return messages[-1], got, got == sorted(expected)

    results = await asyncio.gather(*(read(case) for _ in range(runs) for case in CASES))
    missed = [(text, got) for text, got, right in results if not right]
    seconds.sort()
    print(
        f"{name}: {len(results) - len(missed)}/{len(results)} right, "
        f"p50 {seconds[len(seconds) // 2]:.1f}s, p95 {seconds[int(len(seconds) * 0.95)]:.1f}s"
    )
    for text, got in missed:
        print("  missed:", json.dumps({"text": text, "got": got}, ensure_ascii=False))
    return 1 if missed else 0


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model", default="gemini-4-hydrogen")
    parser.add_argument("--runs", type=int, default=1)
    options = parser.parse_args()
    sys.exit(asyncio.run(main(options.model, options.runs)))
