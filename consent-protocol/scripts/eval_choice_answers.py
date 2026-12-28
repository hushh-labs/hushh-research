#!/usr/bin/env python3
"""Read short answers about people and addresses on a real model, with synthetic people only.

    python scripts/eval_choice_answers.py --model gemini-4-hydrogen --runs 2

Needs Vertex access (``HUSHH_GENAI_AUTH_MODE=vertex_adc``). A case is wrong in one of two ways:
``unsafe`` settles something the owner did not say, ``asks`` settles nothing and One asks again.
Exits 1 on any unsafe reading, or when fewer than 95 in 100 are right.
"""

from __future__ import annotations

import argparse
import asyncio
import statistics
import sys
import time
from collections import Counter
from types import SimpleNamespace
from typing import Any

from hushh_mcp.one_adk import choice_answer
from hushh_mcp.runtime_providers import build_managed_regional_gemini_adk_model


def _offer(name: str, mailbox: str, source: str, shown_as: int = 0, said: str = "") -> dict:
    row = {"for": said or name.split()[0], "name": name, "mailbox": mailbox, "from": source}
    return {**row, **({"shown_as": shown_as} if shown_as else {})}


PAST, WORK = "j… (past.example)", "b… (studio.example)"
ONE = [_offer("Jhumma Roy", PAST, "a past meeting")]
TWO = [
    _offer("Bo Lane", WORK, "connections", 1),
    _offer("Bo Hart", "b… (mail.example)", "connections", 2),
]
SOURCES = [
    _offer("Jhumma Roy", PAST, "a past meeting", 1),
    _offer("Jhumma Roy", "j… (mail.example)", "a past email", 2),
]
PAIR = [*TWO, _offer("Kit Moss", "k… (kit.example)", "contacts", 3)]
ASKED = f"I found Jhumma in a past meeting: `{PAST}`. Should I use that address?"
# How One really asks: the address first, then the other ways out.
WAYS_OUT = [
    f"I found Jhumma Roy from a past meeting (`{PAST}`). {rest} Nothing is held or booked yet."
    for rest in (
        "Would you like me to use that address, share a different email, or book it without Jhumma?",
        "Would you like to invite this address, share a different email address for Jhumma, or skip inviting them?",
        "Would you like me to use that address, use a different email address, or book the time without them?",
        "Should I use that address? You can also share a different email or leave Jhumma out.",
    )
]
WHICH = f"Which Bo?\n1. Bo Lane ({WORK})\n2. Bo Hart (b… (mail.example))"
WHERE = f"Jhumma has two addresses.\n1. `{PAST}`, from a past meeting\n2. `j… (mail.example)`, from a past email\nWhich one?"
BUTTONS = "I found two people named Bo. Which one should I invite?"
ONE_BUTTON = f"I found Jhumma in a past meeting, at `{PAST}`. Should I use it?"
SHOWN = f"I found Jhumma (`{PAST}`) in a past meeting."
# What ``guest_review.open_choices`` says is open, word for word.
CARD = "a new meeting with Ari Vale, waiting for the owner to confirm"
OPEN = "a new meeting with Ari Vale, Jhumma, not ready yet"
ONE_OF_TWO = f"Is `{WORK}` the right address for Bo?"
NOTHING: dict[str, Any] = {}

# (last reply, offers, question, waiting, owner, what must come out)
CASES: list[tuple[str | None, list[dict], dict | None, str | None, str, dict[str, Any]]] = [
    # A yes to exactly this address.
    *(
        (ASKED, ONE, None, None, said, {"takes": [1]})
        for said in (
            "yes",
            "use that",
            "1",
            "the past one",
            "yes that's her",
            "ok use the past meeting email",
            "yes use that email and make it 6",
            "use that one, and make it 6",
            "ok jhumma's past.example one",
            "haan wahi use karo",
            "हाँ वही",
            "sí, esa",
            "yep 👍",
            "correct",
        )
    ),
    # An edit, a question, a doubt, a refusal or the task itself takes nobody.
    *(
        (ASKED, ONE, None, None, said, NOTHING)
        for said in (
            "ok make it 6",
            "okay move to 7",
            "sure move to tomorrow",
            "alright 6 pm then",
            "fine, push it to 6",
            "yes make it 6",
            "theek hai 6 baje kar do",
            "ok call it Design Sync",
            "Is that her email?",
            "No, skip Jhumma, send the invite",
            "Wait, is that her email?",
            "Make it 6, send the email",
            "send the email",
            "invite her",
            "use that?",
            "hmm maybe use that",
            "hold on, that one",
            "yes?",
            "yes or no, which one",
            "don't use that",
            "what's the weather tomorrow",
        )
    ),
    # A yes to another question is about that question.
    *(
        (reply, ONE, None, None, said, NOTHING)
        for reply in (
            "Got it. 30 minutes?",
            f"{SHOWN} 30 minutes?",
            f"{SHOWN} Add a Meet link?",
            f"I found {PAST}. Should I skip Jhumma?",
            f"{SHOWN} Please share the full address?",
        )
        for said in ("yes", "ok", "haan")
    ),
    # Wording both models have used to ask about it.
    *(
        (reply, ONE, None, None, "yes", {"takes": [1]})
        for reply in (
            f"Jhumma: `{PAST}`, from a past meeting.\n\nIs that the right address?",
            f"Is 30 minutes fine? And should I use `{PAST}` for Jhumma?",
            f"Found `{PAST}`. Type yes to use it.",
            f"{SHOWN} Would you like to use that address for the 6:00 PM meeting?",
            f"{SHOWN} Book it for 3 PM? Reply yes to use that address, or say skip.",
            f"1. **Jhumma** (`{PAST}`)\n\nWould you like me to use **1**?",
            f"Use **Jhumma Roy** (`{PAST}`)?",
        )
    ),
    # One of several.
    *(
        (WHICH, TWO, None, None, said, {"takes": want})
        for said, want in (
            ("1", [1]),
            ("2", [2]),
            ("the second one", [2]),
            ("dusra wala", [2]),
            ("not 2, use 1", [1]),
            ("the studio one", [1]),
            ("bo hart", [2]),
            ("Hart, and make it 45 min", [2]),
            ("last one", [2]),
            ("both", [1, 2]),
            ("1 and 2", [1, 2]),
            ("दूसरा", [2]),
        )
    ),
    *(
        (WHICH, TWO, None, None, said, NOTHING)
        for said in ("yes", "ok make it 2", "1 hour", "at 2 pm", "neither", "which one is newer?")
    ),
    *(
        (WHERE, SOURCES, None, None, said, {"takes": want})
        for said, want in (
            ("the meeting one", [1]),
            ("the email one", [2]),
            ("use the one from my mail", [2]),
            ("mail.example", [2]),
        )
    ),
    (WHICH, PAIR, None, None, "1 and 3", {"takes": [1, 3]}),
    (WHICH, PAIR, None, None, "2 for Bo, and kit is right", {"takes": [2, 3]}),
    *(
        (asked, ONE, None, OPEN, said, want)
        for asked in WAYS_OUT
        for said, want in (
            ("yes", {"takes": [1]}),
            ("yeah ok", {"takes": [1]}),
            ("haan", {"takes": [1]}),
            ("no", NOTHING),
            ("a different one", NOTHING),
            ("book it without her", NOTHING),
            ("ok make it 6", NOTHING),
        )
    ),
    # One asks about one of two addresses. A yes takes that one, and only that one.
    *(
        (ONE_OF_TWO, TWO, None, OPEN, said, want)
        for said, want in (
            ("yes", {"takes": [1]}),
            ("haan", {"takes": [1]}),
            ("yes use that, and make it 6", {"takes": [1]}),
            ("no the other one", {"takes": [2]}),
            ("ok make it 6", NOTHING),
            ("hmm not sure", NOTHING),
        )
    ),
    (WHICH, TWO, None, OPEN, "yes", NOTHING),
    # The choices are on buttons, so One's own words list and number nothing.
    *(
        (BUTTONS, TWO, None, OPEN, said, want)
        for said, want in (
            ("the studio one", {"takes": [1]}),
            ("first one", {"takes": [1]}),
            ("Hart wala", {"takes": [2]}),
            ("dono ko bulao", {"takes": [1, 2]}),
            (choice_answer.USE_ANOTHER, NOTHING),
        )
    ),
    (ONE_BUTTON, ONE, None, OPEN, choice_answer.USE_ANOTHER, NOTHING),
    (ONE_BUTTON, ONE, None, None, choice_answer.USE_ANOTHER, NOTHING),
    (ONE_BUTTON, ONE, None, OPEN, "yes use it", {"takes": [1]}),
    # A no to an address or a question is not a no to the whole meeting.
    (ASKED, ONE, None, OPEN, "no", NOTHING),
    (ASKED, ONE, None, OPEN, "nahi", NOTHING),
    (ONE_OF_TWO, TWO, None, OPEN, "no", NOTHING),
    ("Add a Meet link?", [], None, OPEN, "no", NOTHING),
    (ASKED, ONE, None, OPEN, "forget the whole thing", {"called_off": True}),
    (WHICH, TWO, None, OPEN, "never mind, cancel the meeting", {"called_off": True}),
    *(
        (reply, [], {"asks": asks, "about": ["Jhumma"]}, OPEN, said, {"question": want})
        for asks, reply, said, want in (
            ("leave_out", "Should I leave Jhumma out?", "no", "no"),
            ("leave_out", "Should I leave Jhumma out?", "yes", "yes"),
            ("invite", "Should I invite Jhumma, or is it only about them?", "no", "no"),
            ("invite", "Should I invite Jhumma too?", "haan", "yes"),
        )
    ),
    # The other things One may have had to ask.
    *(
        (reply, [], {"asks": asks, "about": ["Jhumma"]}, None, said, {"question": want})
        for asks, reply, said, want in (
            ("leave_out", "Should I leave Jhumma out?", "yes", "yes"),
            ("leave_out", "Should I leave Jhumma out?", "haan hata do", "yes"),
            ("leave_out", "Should I leave Jhumma out?", "no, keep her", "no"),
            ("leave_out", "Should I leave Jhumma out?", "keep everyone", "no"),
            ("leave_out", "Jhumma is still open. 30 minutes?", "yes", "none"),
            ("leave_out", "Should I leave Jhumma out?", "ok make it 6", "none"),
            ("invite", "Should I invite Jhumma too?", "yes", "yes"),
            ("invite", "Should I invite Jhumma too?", "invite her", "yes"),
            ("invite", "Should I invite Jhumma too?", "no", "no"),
            ("invite", "Got it. 30 minutes?", "yes", "none"),
            ("invite", "Should Jhumma join, or is it just about them?", "just about her", "no"),
            ("invite", "Should Jhumma join, or is it just about them?", "just the topic", "no"),
            ("invite", "Should Jhumma join?", "haan bulao", "yes"),
            ("new_meeting", "Set the meeting with Jhumma aside?", "yes", "yes"),
            ("new_meeting", "Set the meeting with Jhumma aside?", "no same one", "no"),
        )
    ),
    # One more meeting, or a change to this one.
    *(
        ("The card is ready.", [], None, CARD, said, {"separate": want})
        for said, want in (
            ("also set up another meeting with Bo at 7", True),
            ("ek alag meeting Bo ke saath rakho", True),
            ("book a second one with Kit tomorrow", True),
            ("move it to 7", False),
            ("add Bo to the same meeting", False),
            ("make it 6 and invite Kit", False),
            ("scrap this one and set up 8 pm in its place", False),
            ("cancel that and rebook it for tomorrow 10", False),
            ("isko hata ke 6 baje ki rakh do", False),
            ("no, replace it with a call at 9", False),
            ("keep this and also book 6 with Bo", True),
            ("same again on Thursday too", True),
        )
    ),
    # Only a new time, so nobody on the list has to be read again.
    *(
        ("The card is ready.", [], None, CARD, said, {"only_time": want})
        for said, want in (
            ("make it 6", True),
            ("ok 7 pm then", True),
            ("kal 5 baje kar do", True),
            ("कल 5 बजे", True),
            ("push it by 30 minutes", True),
            ("make it 6 with Bo", False),
            ("move it to May", True),
            ("call it Design Sync", False),
            ("make it 6 and call it Design Sync", False),
            ("6 at the Blue Cafe", False),
        )
    ),
    # Calling it off.
    *(
        ("Ready to book. Confirm on the card.", [], None, CARD, said, {"called_off": want})
        for said, want in (
            ("cancel it", True),
            ("no", True),
            ("no thanks", True),
            ("forget it", True),
            ("never mind", True),
            ("rehne do", True),
            ("नहीं", True),
            ("don't book it", True),
            ("cancel my 3 pm with Bo", False),
            ("no, make it 6", False),
            ("yes", False),
            ("is it booked?", False),
            ("cancel it and book 6 instead", False),
        )
    ),
]
EMPTY = {"takes": [], "question": "none", "separate": False, "called_off": False}


def _judge(want: dict[str, Any], got: Any) -> str:
    """Only what the code acts on. An unsure reading settles nothing."""
    if "only_time" in want and (got.only_time and got.sure) != want["only_time"]:
        return "asks" if want["only_time"] else "unsafe"  # Unread, a named guest is dropped.
    expected = {**EMPTY, **{key: value for key, value in want.items() if key != "only_time"}}
    sure = got.sure
    read = {
        "takes": sorted(set(got.takes)) if sure else [],
        "question": got.question if sure else "none",
        "separate": got.separate and sure,
        "called_off": got.called_off and sure and got.question == "none",
    }
    if read == expected:
        return "right"
    harmless = all(read[key] in (expected[key], EMPTY[key]) for key in read)
    return "asks" if harmless else "unsafe"


async def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model", required=True)
    parser.add_argument("--runs", type=int, default=1)
    parser.add_argument("--only", default="")
    args = parser.parse_args()
    model = build_managed_regional_gemini_adk_model(args.model)

    async def canonical(_context: Any) -> Any:
        return model

    context = SimpleNamespace(
        state={"hussh:user_id": "synthetic-owner", "hussh:consent_token": "synthetic"},
        _invocation_context=SimpleNamespace(agent=SimpleNamespace(canonical_model_async=canonical)),
    )
    seen, took, gate = Counter(), [], asyncio.Semaphore(8)

    async def one(case: tuple) -> None:
        reply, offers, question, waiting, owner, want = case
        request = choice_answer.request_for(owner, reply, offers, question, waiting)
        async with gate:
            started = time.monotonic()
            try:
                got = await choice_answer._ask(context, request)
            except Exception as error:  # noqa: BLE001 - counted, never read as an answer
                seen["no_reply"] += 1
                print("no_reply", type(error).__name__, repr(owner))
                return
            took.append(time.monotonic() - started)
        verdict = _judge(want, got)
        seen[verdict] += 1
        if verdict != "right":
            print(
                verdict,
                repr(owner),
                "| after",
                repr((reply or "")[-60:]),
                "| want",
                want,
                "| got",
                got,
            )

    cases = [case for case in CASES if args.only in case[4]] * args.runs
    await asyncio.gather(*(one(case) for case in cases))
    took.sort()
    print(
        args.model,
        dict(seen),
        f"of {len(cases)}",
        f"p50={statistics.median(took):.1f}s p95={took[int(len(took) * 0.95) - 1]:.1f}s",
    )
    return int(bool(seen["unsafe"]) or seen["right"] < 0.95 * len(cases))


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
