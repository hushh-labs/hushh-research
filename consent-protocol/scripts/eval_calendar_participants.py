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

# (messages, already on the list, change, exact people expected in any case). A name on
# the list ending in "?" is still open; the others are settled.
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
    (["Meet Ari"], [], "create", ["ari"]),
    (["add Giri"], ["Ari"], "create", ["giri"]),
    (
        ["what are ari and bo's emails?", "ok set up 30 min with both at 5"],
        [],
        "create",
        ["ari", "bo"],
    ),
]

# Who the owner leaves out, which choice they take, and who they say will be there.
# (newest message, already on the list, removed names, chosen words, attendance)
ANSWERS: list[tuple[str, list[str], list[str], list[str], str]] = [
    ("not 2, use 1", ["Jhumma?"], [], ["1"], "not_said"),
    ("2", ["Jhumma?"], [], ["2"], "not_said"),
    ("the hushh one", ["Jhumma?", "Ari"], [], ["the hushh one"], "not_said"),
    ("2, at 6 PM", ["Jhumma?"], [], ["2"], "not_said"),
    ("use the past meeting email", ["Lani?"], [], ["the past meeting email"], "not_said"),
    ("make it 2 PM", ["Jhumma?"], [], [], "not_said"),
    ("skip Bo and book with Ari", ["Bo?", "Ari"], ["Bo"], [], "not_said"),
    ("leave roop, book with others", ["roop?", "Ari", "Giri"], ["roop"], [], "not_said"),
    (
        "ohh i don;t have mail ids of both please schedule with remaings",
        ["roop?", "ankit?", "Giri"],
        ["ankit", "roop"],
        [],
        "not_said",
    ),
    ("no keep everyone", ["Ari", "Drew?"], [], [], "not_said"),
    ("don't remove Drew", ["Ari", "Drew?"], [], [], "not_said"),
    ("Ari ko hata do aur book karo", ["Ari", "Bo"], ["Ari"], [], "not_said"),
    ("block focus time at 6, just me", ["Ari"], ["Ari"], [], "only_owner"),
    ("set up a call with someone from finance at 4", [], [], [], "unclear"),
    ("make it 6 PM", ["Ari"], [], [], "not_said"),
]

# Taking a removal back. (newest message, on the list, left out earlier, restored, removed)
RESTORES: list[tuple[str, list[str], list[str], list[str], list[str]]] = [
    ("no keep everyone", ["Giri", "Jhumma"], ["Ankit"], ["Ankit"], []),
    ("keep everyone", ["Giri"], ["Jhumma", "Ankit"], ["Ankit", "Jhumma"], []),
    ("add them back", ["Giri"], ["Jhumma", "Ankit"], ["Ankit", "Jhumma"], []),
    ("dont skip anyone", ["Giri", "Jhumma"], ["Ankit"], ["Ankit"], []),
    ("nahi sabko rakho", ["Giri", "Jhumma"], ["Ankit"], ["Ankit"], []),
    ("ankit ko wapas add karo", ["Giri"], ["Jhumma", "Ankit"], ["Ankit"], []),
    ("keep everyone but drop giri", ["Giri", "Jhumma"], ["Ankit"], ["Ankit"], ["Giri"]),
    ("giri ko hata do", ["Giri", "Jhumma"], ["Ankit"], [], ["Giri"]),
    ("make it 6", ["Giri", "Jhumma"], ["Ankit"], [], []),
    ("skip ankit and book", ["Giri", "Jhumma"], ["Ankit"], [], []),
]


# What an edit asks of an existing event's guest list.
OPERATIONS: list[tuple[str, str]] = [
    ("take Bo off the 5pm", "replace"),
    ("make it just Ari", "replace"),
    ("add Bo to my sync with Ari", "add"),
    ("Move it to 6", "none"),
]

_LONG = (
    "hey so the launch slipped again and legal still wants one more look at the vendor "
    "contract before anything goes out, which honestly is fine by me because the deck is not "
    "ready either and the numbers on slide four are old. can you set up a meet with giri, "
    "jhumma and ankit tomorrow at 5 so we can walk through the open items, agree on who owns "
    "what, and settle the new date. keep it to thirty minutes, put the budget sheet question "
    "first, and leave some room at the end for anything that comes up from the support side"
)
_LONGER = (
    f"{_LONG}. some background so the notes make sense: last week the pilot group reported "
    "slow uploads on older phones, the fix is in review, and the rollout plan depends on it. "
    "finance asked for a cleaner split between one time and monthly costs, and the design "
    "changes for the settings page are parked until the new icons land. none of that needs a "
    "decision in this call, but please mention it in the description so nobody is surprised"
)
# Messages with words that match people the owner knows, and who should be invited.
# (messages, already on the list, change, people expected, names the owner knows)
KNOWN: list[tuple[list[str], list[str], str, list[str], list[str]]] = [
    (["schedule a meet with giri, jhumma at 5"], [], "create", ["giri", "jhumma"], ["Jhumma Sen"]),
    (["call roop about Hussh Launch tomorrow"], [], "create", ["roop"], ["Roopman Lal"]),
    (["will you schedule a meet with giri at 5"], [], "create", ["giri"], ["Will Hart", "Giri N"]),
    (["meet with Ari on Friday"], [], "create", ["ari"], ["Meet Shah", "Ari Vale"]),
    (["schedule meet with ankit about giri's onboarding"], [], "create", ["ankit"], ["Giri N"]),
    (["move my sync with Ari to 6"], [], "edit", [], ["Ari Vale"]),
    (["add Bo to my sync with Ari"], [], "edit", ["bo"], ["Ari Vale", "Bo Reed"]),
    (["email jhumma the deck", "meet giri at 5"], [], "create", ["giri"], ["Jhumma Sen", "Giri N"]),
    (["Meet Ari and Ros but not Drew at 5"], [], "create", ["ari", "ros"], ["Drew Fox"]),
    (["catch up with Kit, Design Sync at 5"], [], "create", ["kit"], ["Kit Lowe", "Grace May"]),
    (["block focus time at 6, just me"], [], "create", [], ["Justin Time"]),
    (["block 3pm to read Ankit's doc"], [], "create", [], ["Ankit Rao"]),
    (["add Dana's birthday on 5 January"], [], "create", [], ["Dana Cole"]),
    (["just me at 5, prep for the Priya interview"], [], "create", [], ["Priya Nair"]),
    (["call Dana at 5"], [], "create", ["dana"], ["Dana Cole"]),
    ([_LONG], [], "create", ["giri", "jhumma", "ankit"], ["Giri N", "Jhumma Sen"]),
    ([_LONG], [], "create", ["giri", "jhumma", "ankit"], []),
    ([_LONGER], [], "create", ["giri", "jhumma", "ankit"], ["Giri N", "Jhumma Sen"]),
]


# A second look at names one reading set aside. (messages, change, names, who is raised)
ASIDE: list[tuple[list[str], str, list[str], list[str]]] = [
    (["schedule a meet with giri, jhumma at 5"], "create", ["jhumma"], ["jhumma"]),
    (["call roop about Hussh Launch tomorrow"], "create", ["roop"], ["roop"]),
    (["get ari and bo on a call at 4"], "create", ["ari", "bo"], ["ari", "bo"]),
    (["30 min tmrw 6pm, ankit too"], "create", ["ankit"], ["ankit"]),
    (["Ari ke saath meeting rakho aur Ros ko bhi bulao"], "create", ["ros"], ["ros"]),
    (["कल 5 बजे राहुल और प्रिया के साथ मीटिंग रखो"], "create", ["प्रिया"], ["प्रिया"]),
    (["agenda una llamada con Lucía y Mateo mañana"], "create", ["mateo"], ["mateo"]),
    (["loop in Kit on the 5pm"], "edit", ["kit"], ["kit"]),
    (["add Bo to my sync with Ari"], "edit", ["ari", "bo"], ["bo"]),
    (["set up 30 min with ari", "make it 45, and bo joins"], "create", ["bo"], ["bo"]),
    (["will you book it"], "create", ["will"], []),
    (["will you book giri at 5"], "create", ["will"], []),
    (["meet giri in may 5"], "create", ["may"], []),
    (["meet giri about jhumma's onboarding"], "create", ["jhumma"], []),
    (["prep for the call with Dana, 1 hour, only me"], "create", ["dana"], []),
    (["meet with Ari on Friday"], "create", ["meet"], []),
    (["block an hour to write Kit's review"], "create", ["kit"], []),
    (["Meet Ari and Ros but not Drew at 5"], "create", ["drew"], []),
    (["move my sync with Ari to 6"], "edit", ["ari"], []),
    (["cancel lunch with Bo"], "edit", ["bo"], []),
    (["not Mary"], "create", ["mary"], []),
    (["who is Mary's manager? no"], "create", ["mary"], []),
    (["email jhumma the deck", "meet giri at 5"], "create", ["jhumma"], []),
    (["giri ke onboarding ke baare mein ankit se milna hai"], "create", ["giri"], []),
    (["the grace period review at 3"], "create", ["grace"], []),
]


async def main(name: str, runs: int) -> int:
    model = build_managed_regional_gemini_adk_model(name)

    async def canonical(_context):
        return model

    agent = SimpleNamespace(canonical_model_async=canonical)
    participant_intake.resolve_request_secret = lambda _ref: "synthetic"
    slots = asyncio.Semaphore(8)
    seconds: list[float] = []

    def new_context():
        return SimpleNamespace(
            _invocation_context=SimpleNamespace(agent=agent),
            state={"hussh:user_id": "synthetic"},
            invocation_id="turn",
        )

    # The first call also signs in and connects, which is not reading time.
    started = time.monotonic()
    hello = {"change": "create", "messages": [{"index": 0, "text": "hi"}], "already_on_list": []}
    await participant_intake._ask(new_context(), hello, seconds=60)
    print(f"{name}: first connection {time.monotonic() - started:.1f}s", flush=True)

    async def ask(messages, on_list, change, known=(), left_out=()):
        people = [{"name": n.rstrip("?"), "settled": not n.endswith("?")} for n in on_list]
        context = new_context()
        async with slots:
            started = time.monotonic()
            intake = await participant_intake.read_participants(
                context,
                change=change,
                messages=messages,
                on_list=people,
                known=list(known),
                left_out=list(left_out),
            )
            seconds.append(time.monotonic() - started)
        return intake

    async def read(case):
        messages, on_list, change, expected, *known = case
        intake = await ask(messages, on_list, change, *known)
        got = sorted(one.phrase.casefold() for one in intake.participants) if intake else None
        return messages[-1], got, got == sorted(expected)

    async def operation(case):
        text, expected = case
        intake = await ask([text], [], "edit")
        got = intake and intake.operation
        return text, got, got == expected

    async def restore(case):
        text, on_list, left_out, restored, removed = case
        intake = await ask([text], on_list, "create", left_out=left_out)
        # Naming someone left out as a guest brings the same person back.
        got = intake and (
            sorted(
                {name for one in intake.restored for name in one.names}
                | {one.phrase.capitalize() for one in intake.participants}
            ),
            sorted(name for one in intake.removed for name in one.names),
        )
        return text, got, got == (restored, removed)

    async def answer(case):
        text, on_list, removed, chosen, attendance = case
        intake = await ask([text], on_list, "create")
        got = intake and (
            sorted(name for one in intake.removed for name in one.names),
            [one.phrase.casefold() for one in intake.chosen],
            intake.attendance,
        )
        return text, got, got == (removed, chosen, attendance)

    looks: list[float] = []

    async def second_look(case):
        messages, change, names, expected = case
        request = {
            "change": change,
            "messages": [{"index": index, "text": text} for index, text in enumerate(messages)],
            "names": names,
        }
        async with slots:
            started = time.monotonic()
            try:
                look = await participant_intake._look_again(new_context(), request)
                got = sorted(one.name for one in look.names if one.role != "no_guest")
            except Exception as error:  # noqa: BLE001 - counted as a miss
                got = type(error).__name__
            looks.append(time.monotonic() - started)
        return messages[-1], got, got == sorted(expected)

    second = await asyncio.gather(*(second_look(case) for _ in range(runs) for case in ASIDE))
    looks.sort()
    print(
        f"{name}: second look {sum(right for *_, right in second)}/{len(second)} right, "
        f"p50 {looks[len(looks) // 2]:.1f}s, p95 {looks[int(len(looks) * 0.95)]:.1f}s"
    )

    results = await asyncio.gather(
        *(read(case) for _ in range(runs) for case in [*CASES, *KNOWN]),
        *(answer(case) for _ in range(runs) for case in ANSWERS),
        *(operation(case) for _ in range(runs) for case in OPERATIONS),
        *(restore(case) for _ in range(runs) for case in RESTORES),
    )
    missed = [(text, got) for text, got, right in [*second, *results] if not right]
    seconds.sort()
    print(
        f"{name}: {len(results) - len(missed)}/{len(results)} right, "
        f"p50 {seconds[len(seconds) // 2]:.1f}s, p95 {seconds[int(len(seconds) * 0.95)]:.1f}s, "
        f"max {seconds[-1]:.1f}s"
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
