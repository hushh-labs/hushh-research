"""Stars, the Important mark and reactions change nothing about what is true or how much it matters.

A mark says what matters to the owner; it never says what is true. So a star never raises a routine
request to urgent, a star on an important request keeps its plain reason, a reaction alone never makes a
card, and a star breaks a tie only after level and date have had their say. These cases stand beside the
role and reason checks, which touch none of them.
"""

from __future__ import annotations

import pytest

from hushh_mcp.services.mail_overview_brief import build_packet, verify_items
from tests.services.test_mail_overview_brief import ACCOUNT, NOW, OWNER, _raw, _row

pytestmark = pytest.mark.asyncio

ASK = "Please send the report by 20 Dec 2026"


def _request(message, *, title="Send the report", priority=None, quote=ASK, **over):
    return {
        "kind": "reply",
        "thread": message.thread,
        "title": title,
        "reason": "It was asked for.",
        "context": None,
        "evidence": [{"ref": message.ref, "quote": quote}],
        "due": {"date": "2026-12-20", "date_text": "20 Dec 2026", "role": "needed_by"},
        "term": None,
        "draft": None,
        "status": "open",
        "resolution": None,
        **({"priority": priority} if priority is not None else {}),
        **over,
    }


def _check(rows, build):
    packet = build_packet(rows, now=NOW)
    return verify_items(_raw(attention=build(packet)), packet, owner_user_id=OWNER, account=ACCOUNT)


def _starred(identity="g-a", **over):
    return {**_row(identity, text=ASK + ".", **over), "starred": True}


async def test_a_starred_routine_request_stays_routine_and_is_never_urgent():
    checked = _check(
        [_starred()],
        lambda p: [_request(p.messages[0], priority={"level": "routine", "why": None})],
    )
    [card] = checked["attention"]
    assert card["priority"] == {"level": "routine"} and card["signals"] == {"starred": True}


async def test_a_claim_of_urgent_on_a_starred_request_with_no_reason_is_not_kept():
    checked = _check(
        [_starred()],
        lambda p: [_request(p.messages[0], priority={"level": "urgent", "why": None})],
    )
    [card] = checked["attention"]
    assert card["priority"] == {"level": "routine"}


async def test_a_starred_important_request_stays_important_with_its_plain_reason():
    why = {"level": "important", "why": "The report is due on 20 Dec 2026."}
    checked = _check([_starred()], lambda p: [_request(p.messages[0], priority=why)])
    [card] = checked["attention"]
    assert card["priority"] == why and card["signals"] == {"starred": True}


async def test_an_important_claim_whose_reason_names_a_number_the_mail_lacks_is_not_kept_for_the_star():
    why = {"level": "important", "why": "The report is worth 90,000."}
    checked = _check([_starred()], lambda p: [_request(p.messages[0], priority=why)])
    assert checked["attention"][0]["priority"] == {"level": "routine"}


async def test_a_reaction_alone_makes_no_card_even_when_the_model_tries_to_quote_it():
    reaction = {**_row("g-r", text=""), "reaction": {"emoji": "👍"}, "starred": True}
    checked = _check([reaction], lambda p: [_request(p.messages[0], quote="👍")])
    assert checked["attention"] == [] and checked["rejected"]


async def test_a_star_breaks_a_tie_only_after_level_and_date():
    plain = _row("g-p", thread="th-p", subject="P", text=ASK + ".", day=19)
    star = {**_row("g-s", thread="th-s", subject="S", text=ASK + ".", day=18), "starred": True}
    urgent = {"level": "urgent", "why": "Payroll closes on 20 Dec 2026."}

    def build(packet):
        by = {m.subject: m for m in packet.messages}
        return [
            _request(by["S"], title="Starred routine", priority={"level": "routine", "why": None}),
            _request(by["P"], title="Unstarred urgent", priority=urgent),
        ]

    titles = [c["title"] for c in _check([plain, star], build)["attention"]]
    # Level first: an unstarred urgent request leads a starred routine one due the same day.
    assert titles == ["Unstarred urgent", "Starred routine"]

    def same_level(packet):
        by = {m.subject: m for m in packet.messages}
        return [
            _request(by["P"], title="Unstarred", priority={"level": "routine", "why": None}),
            _request(by["S"], title="Starred", priority={"level": "routine", "why": None}),
        ]

    # Same level and same date: only now does the star decide.
    assert [c["title"] for c in _check([plain, star], same_level)["attention"]] == [
        "Starred",
        "Unstarred",
    ]
