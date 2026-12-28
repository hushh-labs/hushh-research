"""Synthetic, adversarial Overview decisions through the real Mail reader and verifier.

Even an overconfident model cannot auto-track these machine-address, bulk,
reaction or copied-only messages. Every test also has a positive control.
"""

from unittest.mock import AsyncMock

import httpx
import pytest

from hushh_mcp.services.mail_overview import OverviewMailReader
from hushh_mcp.services.mail_overview_brief import build_packet, verify_brief, verify_items
from tests.services.test_gmail_metadata_reader import _Gmail, _response
from tests.services.test_mail_overview_brief import ACCOUNT, NOW, OWNER, _gmail_message

NOISE = [
    ("GCP billing account at risk", "noreply@cloud.example", ""),
    ("GCP quota exhausted", "alerts@cloud.example", ""),
    ("GCP budget threshold", "billing@cloud.example", "Auto-Submitted:auto-generated"),
    ("GitHub Dependabot", "dependabot[bot]@github.example", ""),
    ("GitHub secret scanning", "security@github.example", "X-GitHub-Reason:security_alert"),
    ("GitHub actions failed", "notifications@github.example", ""),
    ("GitHub token expiring", "noreply@github.example", ""),
    ("GitHub dependency advisory", "security@github.example", "List-ID:project"),
    ("GitHub CI red", "ci@github.example", "X-GitHub-Reason:ci_activity"),
    ("AWS cost warning", "alerts+cost@aws.example", ""),
    ("AWS budget forecast", "aws@aws.example", "Precedence:bulk"),
    ("Azure account health", "no-reply@azure.example", ""),
    ("Cloudflare SSL expiration", "notify@cloudflare.example", "Auto-Submitted:auto-generated"),
    ("Stripe invoice paid", "receipts@stripe.example", "X-Auto-Response-Suppress:All"),
    ("Stripe payment failed", "notifications+pay@stripe.example", ""),
    ("Datadog threshold", "alert@datadog.example", ""),
    ("Sentry issue digest", "digest@sentry.example", "List-ID:weekly"),
    ("PagerDuty escalation", "alerts@pagerduty.example", ""),
    ("Google sign-in notice", "no_reply@google.example", ""),
    ("SSO password expiry", "no.reply@sso.example", ""),
    ("Login verification", "do-not-reply@auth.example", ""),
    ("Calendar invite accepted", "calendar-notification@google.example", ""),
    ("Calendar RSVP rejected", "calendar@calendar.example", "Auto-Submitted:auto-replied"),
    ("Jira board digest", "board@jira.example", "List-Unsubscribe:<mailto:list@example.test>"),
    ("Linear notifications", "notifications@linear.example", ""),
    ("Slack mentions", "mentions@slack.example", "Precedence:list"),
    ("Marketing discount", "team@promo.example", "List-Unsubscribe:<mailto:optout@example.test>"),
    ("Newsletter renewal", "editor@press.example", "List-ID:newsletter"),
    ("Shipping confirmation", "automated@shop.example", ""),
    ("Weekly vendor deals", "sales@vendor.example", "Precedence:bulk"),
    ("CC only invoice", "sam@vendor.example", "copy"),
    ("CC only manager FYI", "boss@company.example", "copy"),
    ("Vacation reply", "ria@company.example", "Auto-Submitted:auto-replied"),
    ("Delivery failed", "mailer-daemon@mail.example", ""),
    ("Bounced update", "postmaster@mail.example", ""),
]


async def read(*messages):
    mailbox = {m["id"]: m for m in messages}
    reader = OverviewMailReader(
        gmail=_Gmail(),
        user_id="owner",
        require_access=AsyncMock(),
        transport=httpx.MockTransport(
            lambda req: _response(mailbox[req.url.path.rsplit("/", 1)[1]])
        ),
    )
    return await reader.brief_batch(list(mailbox))


def decision(message, **over):
    return {
        "kind": "reply",
        "thread": message.thread,
        "title": "Submit shipment permit",
        "reason": "The permit is required to release the shipment.",
        "evidence": [{"ref": message.ref, "quote": message.text}],
        "priority": {"level": "urgent", "why": "Shipment release depends on this."},
        "status": "open",
        "commitment": "operational_blocker",
        "commitment_confidence": "high",
        **over,
    }


def verify(packet, *decisions):
    return verify_brief(
        {"attention": list(decisions)},
        packet,
        owner_user_id=OWNER,
        account=ACCOUNT,
        seal=lambda **kw: f"sealed-{kw['message_id']}",
    )["attention"]


@pytest.mark.parametrize(("topic", "sender", "signal"), NOISE, ids=[row[0] for row in NOISE])
async def test_machine_alert_cannot_outrank_or_join_a_permit_due_in_one_hour(topic, sender, signal):
    noise = _gmail_message(
        "noise",
        thread="n",
        sender=sender,
        subject=topic,
        text=f"{topic}. Please review this alert.",
    )
    headers = noise["payload"]["headers"]
    if signal == "copy":
        headers[-1]["value"] = "Other <other@example.com>"
        headers.append({"name": "Cc", "value": "Owner <owner@example.com>"})
    elif signal:
        name, value = signal.split(":", 1)
        headers.append({"name": name, "value": value})
    permit = _gmail_message(
        "permit", thread="p", text="Submit the shipment permit within one hour on 21 Nov."
    )
    packet = build_packet(await read(noise, permit), now=NOW)
    first, second = packet.messages
    cards = verify(
        packet,
        decision(
            first,
            title="Review alert",
            reason="An alert requires review.",
            commitment="direct_request",
        ),
        decision(second, due={"date": "2026-11-21", "date_text": "21 Nov", "role": "due"}),
    )
    assert cards[0]["title"] == "Submit shipment permit"
    assert [
        o["evidence"][0]["source_id"]
        for card in cards
        for o in card["obligations"]
        if o.get("auto_track")
    ] == ["sealed-permit"]


async def test_direct_sent_request_is_waiting_on_the_recipient():
    msg = _gmail_message(
        "sent",
        labels=("SENT",),
        sender="Owner <owner@example.com>",
        to="Sam <sam@example.com>",
        text="Please send me the shipment permit.",
    )
    packet = build_packet(await read(msg), now=NOW)
    ask = decision(
        packet.messages[0],
        kind="follow_up",
        title="Get shipment permit",
        reason="You asked for a shipment permit.",
        commitment="direct_request",
    )
    [card] = verify(packet, ask, ask)
    assert card["person"] == "Sam"
    assert card["summary"] == "You asked for a shipment permit."
    [obligation] = card["obligations"]
    assert obligation["auto_track"] is True
    assert obligation["evidence"][0]["direction"] == "sent"
    assert verify(packet, {**ask, "kind": "reply"}) == []
    assert verify(packet, {**ask, "commitment": "explicit_promise"}) == []


async def test_untrusted_or_cut_open_requests_are_review_only():
    msg = _gmail_message("a", text="Please send me the shipment permit.")
    packet = build_packet(await read(msg), now=NOW)
    request = decision(packet.messages[0])
    for over in (
        {"commitment": "none"},
        {"commitment_confidence": "uncertain"},
        {"priority": {"level": "routine"}},
        {"commitment": "explicit_promise"},
    ):
        [card] = verify(packet, {**request, **over})
        assert "auto_track" not in card["obligations"][0]
    packet.messages[0].cut = True
    [card] = verify(packet, request)
    assert "auto_track" not in card["obligations"][0]


async def test_verified_item_does_not_mask_a_request_to_fetch_missing_messages():
    msg = _gmail_message("a", text="Please send me the shipment permit.")
    packet = build_packet(await read(msg), now=NOW, sizes={"thread-1": 20})
    result = verify_items(
        {
            "attention": [decision(packet.messages[0])],
            "threads": [{"thread": "t1", "verdict": "need_earlier_messages"}],
        },
        packet,
        owner_user_id=OWNER,
        account=ACCOUNT,
        seal=lambda **_: "sealed",
    )
    assert result["earlier"] == {"t1"} and result["reviewed"] == set()
    assert "auto_track" not in result["attention"][0]["obligations"][0]


async def test_shared_allowance_recovers_buried_action_in_overview():
    ask = "Please submit the shipment permit within one hour."
    rows = await read(
        _gmail_message("a", text="context " * 315 + ask), _gmail_message("b", text="Thanks!")
    )
    assert rows[0]["text"].endswith(ask)
    assert not rows[0]["text_cut"]
    assert sum(len(row["text"].encode()) for row in rows) <= 2800


def test_overview_contract_always_requests_the_qualification_decision():
    from hushh_mcp.agents.email.runtime import EMAIL_OVERVIEW_BRIEF_SCHEMA

    schema = EMAIL_OVERVIEW_BRIEF_SCHEMA["properties"]["attention"]["items"]
    assert {"commitment", "commitment_confidence", "request_type"} <= set(schema["required"])


async def test_cached_open_card_gets_one_qualification_pass_without_resetting_history():
    from hushh_mcp.services.pod_mail_sync_state import MailboxLedger

    packet = build_packet(await read(_gmail_message("a", text="Please send the permit.")), now=NOW)
    [card] = verify(packet, decision(packet.messages[0]))
    legacy = MailboxLedger("slot", "subject", "rules")
    legacy.settle_scan(state="ready")
    legacy.settle_history(id="position")
    legacy.put("quiet", "q", 1, [], [])
    legacy.put("open", "s", 1, [], [])
    card["obligations"][0].pop("auto_track")
    legacy.threads["open"][2] = [card]  # persisted before commitment classification existed
    ledger = MailboxLedger.restore(legacy.dump(), "slot", "subject", "rules", 2)
    assert ledger.due_again(2) == ["open"]
    assert not ledger.fresh("open", "s", 2)
    assert ledger.fresh("quiet", "q", 2)
    assert ledger.scan["state"] == "ready" and ledger.history["id"] == "position"
    # A re-read that declines tracking is final too. Never poll a rejected item indefinitely.
    ledger.put("open", "s", 3, [card], [])
    restored = MailboxLedger.restore(ledger.dump(), "slot", "subject", "rules", 4)
    assert restored.due_again(4) == [] and restored.fresh("open", "s", 4)
    assert restored.view(4)[0] == [card]


async def test_recheck_only_open_replies_missing_a_request_type_once():
    from hushh_mcp.services.pod_mail_sync_state import MailboxLedger

    packet = build_packet(await read(_gmail_message("a", text="Please send the permit.")), now=NOW)
    [card] = verify(packet, decision(packet.messages[0]))
    ledger = MailboxLedger("slot", "subject", "rules")
    ledger.settle_history(id="position")
    ledger.put("legacy", "s", 1, [card], [])
    del ledger.threads["legacy"][2][0]["_request_types_checked"]
    assert ledger.due_again(2) == ["legacy"]
    ledger.put("legacy", "s", 3, [card], [])
    assert ledger.due_again(4) == []
    assert ledger.history["id"] == "position"
    assert ledger.view(4)[0] == [card]


async def test_partial_mailbox_exports_tracking_only_for_verified_threads():
    from hushh_mcp.services.pod_mail_sync_state import UNVERIFIED_RECOVERY_ATTEMPTS, MailboxLedger

    ledger = MailboxLedger("slot", "subject", "rules")
    for thread in ("good", "partial"):
        packet = build_packet(
            await read(
                _gmail_message(thread, thread=thread, text=f"Please send the {thread} permit.")
            ),
            now=NOW,
        )
        [card] = verify(packet, decision(packet.messages[0], title=f"Send {thread} permit"))
        for n in range(UNVERIFIED_RECOVERY_ATTEMPTS):
            ledger.put(
                thread, "s", n, [card], [], unverified=("attention",) if thread == "partial" else ()
            )
    cards, _, incomplete = ledger.view(50)
    assert incomplete == {"attention"}
    assert {c["title"]: bool(c["obligations"][0].get("auto_track")) for c in cards} == {
        "Send good permit": True,
        "Send partial permit": False,
    }


async def test_line_wrapping_preserves_the_exact_watch_source_but_never_disambiguates_a_repeat():
    body = "Please send the\n  shipment permit."
    packet = build_packet(await read(_gmail_message("a", text=body)), now=NOW)
    message = packet.messages[0]
    quote = "Please send the shipment permit."
    choice = decision(message, evidence=[{"ref": message.ref, "quote": quote}])
    [card] = verify(packet, choice)
    obligation = card["obligations"][0]
    assert obligation["auto_track"] is True
    assert "\n" in message.text
    assert obligation["evidence"][0]["quote"] == message.text
    message.text += "\n" + quote
    [duplicate] = verify(packet, choice)
    assert "auto_track" not in duplicate["obligations"][0]


@pytest.mark.parametrize("history", ["> Old permit price $9,000.", "--\nPricing tier $9,000."])
async def test_current_summary_cannot_inherit_an_uncited_amount_from_a_signature_or_past_reply(
    history,
):
    quote = "Please submit the revised shipment permit."
    packet = build_packet(await read(_gmail_message("a", text=f"{quote}\n{history}")), now=NOW)
    message = packet.messages[0]
    choice = decision(
        message,
        evidence=[{"ref": message.ref, "quote": quote}],
        summary="You need to submit the $9,000 permit.",
    )
    [card] = verify(packet, choice)
    assert "9,000" not in card["summary"]
    assert "permit" in card["summary"].lower()
    assert card["obligations"][0]["auto_track"] is True


async def test_calendar_proposal_requires_verified_clocks_and_zone_and_only_refreshes_legacy_once():
    from hushh_mcp.services.pod_mail_sync_state import MailboxLedger

    text = "Proposed time: Mon 28 Dec 2026, 22:45 – 23:00 (Asia/Kolkata), 15 minutes."
    packet = build_packet(await read(_gmail_message("a", text=text)), now=NOW)
    proposal = {"date": "2026-12-28", "start": "22:45", "end": "23:00", "time_zone": "Asia/Kolkata"}
    ask = decision(packet.messages[0], request_type="meeting_request", meeting_proposal=proposal)
    [card] = verify(packet, ask)
    assert card["obligations"][0]["meeting_proposal"] == proposal
    for change in ({"start": "10:45"}, {"date": "2026-12-29"}, {"time_zone": "UTC"}):
        [older] = verify(packet, {**ask, "meeting_proposal": {**proposal, **change}})
        assert "meeting_proposal" not in older["obligations"][0]
    for interval, candidate, expected in (
        ("10:45 PM–11:00 PM (Asia/Kolkata)", proposal, proposal),
        ("10:45 PM–11:00 PM (Asia/Kolkata)", {**proposal, "start": "10:45", "end": "11:00"}, None),
        ("22:45-23:00 UTC-5", {**proposal, "time_zone": "UTC"}, None),
        ("22:45-23:00 UTC -05:00", {**proposal, "time_zone": "UTC"}, None),
    ):
        evidence = f"Proposed time: Mon 28 Dec 2026, {interval}."
        sample = build_packet(await read(_gmail_message("a", text=evidence)), now=NOW)
        raw = decision(
            sample.messages[0], request_type="meeting_request", meeting_proposal=candidate
        )
        [review] = verify(sample, raw)
        assert review["obligations"][0].get("meeting_proposal") == expected
    ledger = MailboxLedger("slot", "subject", "rules")
    ledger.put("meeting", "s", 1, [older], [])
    del ledger.threads["meeting"][2][0]["_meeting_proposals_checked"]
    assert ledger.due_again(2) == ["meeting"]
    ledger.queue_legacy_meetings(2)
    assert list(ledger.waiting) == ["meeting"]
    ledger.put("meeting", "s", 3, [card], [])
    assert ledger.due_again(4) == []
    ledger.queue_legacy_meetings(4)
    assert not ledger.waiting
    assert ledger.view(4)[0][0]["obligations"][0]["meeting_proposal"] == proposal
