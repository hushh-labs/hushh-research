# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2027 Hussh
"""Jhumma P0 Lane 2 (Mail — P0 #4 & #7) deterministic replay and invariant suite.

Covers exact Jhumma report controls and Codex blueprint requirements:
- P0 #4 Part A: Live mailbox reconciliation before answering briefs ("brief me on my mail",
  "Which are done or stale", "What can wait", "hey what nedds my attention for the day"),
  replied-to / deleted / withdrawn / reassigned exclusion, snapshot freezing against late
  background mutation, generation/account binding check, partial coverage honesty, and
  bounded live fallback on failed refresh.
- P0 #4 Part B: One shared semantic deduplication rule (`mail_repeats.py`) between Mail page
  (`MailboxLedger.view`) and Chat/Day briefs (`mail_saved_brief.py`), preserving distinct
  amounts and asks, validating source + mailbox before limits/totals/numbering/offers,
  1:1 numbered-email counting, and cross-account ambiguous ID rejection before
  `MailReadOffer.valid_ids`.
- P0 #7: Typed `draft_only` enforcement via `#12577` `resolve_card_affordances` across
  `open_gmail_reply_draft`, `open_gmail_forward_draft`, `draft_opened_result`, and
  `gmail_manage_drafts` (`create` / `update` / `send_prepared`), including offer/mailbox/
  thread/message/draft-revision binding, stale/reordered clarification, and backend refusal
  of stale send dispatch.
"""

from __future__ import annotations

import asyncio
import json
import time
from datetime import datetime, timezone
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock

import httpx
import pytest
from pydantic import ValidationError

from hushh_mcp.agents.email import chat_tools, workspace_tools
from hushh_mcp.one_adk import day_brief, email_draft_tool
from hushh_mcp.one_adk.request_secrets import store_request_secret
from hushh_mcp.services import (
    gmail_reply_source_service as reply_source,
)
from hushh_mcp.services import (
    pod_gmail_local,
    pod_owner_cloud,
)
from hushh_mcp.services import (
    pod_mail_saved_findings as findings,
)
from hushh_mcp.services.email_delegated_read import (
    MailReadOffer,
    make_mail_read_offer,
    run_delegated_mail_read,
)
from hushh_mcp.services.gmail_metadata_reader import GmailMetadataReader
from hushh_mcp.services.gmail_receipts_service import GmailReceiptsService
from hushh_mcp.services.mail_brief_reconcile import Target, source_of
from hushh_mcp.services.mail_priority import card_is_open, owner_acts
from hushh_mcp.services.mail_repeats import merge_repeats, merge_update_repeats
from hushh_mcp.services.mail_saved_brief import day_mail, owner_choices, saved_brief
from hushh_mcp.services.mail_source_identity import open_source_id, seal_source_id
from hushh_mcp.services.pod_mail_saved_findings import SavedMailbox
from hushh_mcp.services.pod_mail_sync_state import MailboxLedger, thread_marks, thread_signature
from hushh_mcp.services.pod_session_authority import LOCAL_TOKEN_PREFIX

OWNER = "jhumma-owner-1"
OWNER_EMAIL = "owner@example.com"
KEY = b"j" * 32
NOW = datetime(2027, 1, 1, 15, 0, tzinfo=timezone.utc)
NONE_CHOICES = json.dumps({"hidden": [], "followed": [], "tracked": [], "followups": []})


def _sid(message: str, account: str = "box-1") -> str:
    return seal_source_id(key=KEY, owner_user_id=OWNER, account=account, message_id=message)


def _card(
    message: str,
    title: str,
    *,
    card_id: str | None = None,
    person: str = "Priya Nair",
    kind: str = "reply",
    quote: str = "Please send the signed invoice by Friday.",
    account: str = "box-1",
    due: str | None = None,
    status: str = "open",
    direction: str = "received",
    actor: str | None = None,
    waiting_on: str | None = None,
    origin: dict[str, Any] | None = None,
    extra: dict[str, Any] | None = None,
) -> dict[str, Any]:
    source = _sid(message, account)
    ask: dict[str, Any] = {
        "id": f"o-{card_id or message}",
        "status": status,
        "kind": kind,
        "evidence": [{"source_id": source, "quote": quote, "direction": direction}],
    }
    if actor is not None:
        ask["actor"] = actor
    if waiting_on is not None:
        ask["waiting_on"] = waiting_on
    item: dict[str, Any] = {
        "id": card_id or f"card-{message}",
        "title": title,
        "person": person,
        "reason": "Requested a response.",
        "kind": kind,
        "status": status,
        "due": {"date": due} if due else None,
        "evidence": [
            {
                "source_id": source,
                "from": person,
                "on": "2027-01-01",
                "direction": direction,
                "quote": quote,
            }
        ],
        "action": {"kind": "draft_reply", "source_id": source, "draft": None},
        "obligations": [ask],
    }
    if actor is not None:
        item["actor"] = actor
    if waiting_on is not None:
        item["waiting_on"] = waiting_on
    if origin is not None:
        item["origin"] = origin
    if extra:
        item.update(extra)
    return item


def _picture(
    attention: list[dict[str, Any]] | None = None,
    updates: list[dict[str, Any]] | None = None,
    *,
    complete: bool = True,
    saved: bool = False,
    pending_count: int = 0,
    unverified: bool = False,
) -> dict[str, Any]:
    return {
        "attention": list(attention or []),
        "updates": list(updates or []),
        "last_synced_at": int(NOW.timestamp()) - 300,
        "scan": {"complete": complete, "saved": saved},
        "pending": {"count": pending_count, "conversations": []},
        "coverage": {
            "initial_bootstrap_completed": True,
            "unverified": unverified,
            "may_be_partial": not complete or unverified or bool(pending_count),
            "covered_since": int(NOW.timestamp()) - 7 * 86400,
            "window_days": 7,
        },
    }


def _verified_box(*args: Any, **kwargs: Any) -> SavedMailbox:
    """Model a frozen live metadata result for projection-only replay cases."""
    box = SavedMailbox(*args, **kwargs)
    for card in box.picture["attention"]:
        source = source_of(card)
        ref = open_source_id(source, key=KEY, owner_user_id=OWNER)
        box.targets[source] = Target("thread-" + ref.message_id, ref.message_id, True)
    return box


def _snapshot(monkeypatch: pytest.MonkeyPatch, cards: list[dict[str, Any]]) -> None:
    """Keep history replay offline while exercising the real thread signature and owner checks."""
    ledger = MailboxLedger("box-1", "sub-owner-1", "fp")
    live = {}
    for card in cards:
        ref = open_source_id(source_of(card), key=KEY, owner_user_id=OWNER)
        thread = "thread-" + ref.message_id
        live[thread] = [
            {
                "id": ref.message_id,
                "sent": False,
                "envelope": {"from": "Priya <priya@example.com>", "to": OWNER_EMAIL},
            }
        ]
        signature = thread_signature(thread, [ref.message_id], thread_marks(live[thread]))
        ledger.put(thread, signature, time.time(), [card], [])
    store = SimpleNamespace(load=AsyncMock(return_value=ledger))
    monkeypatch.setattr(findings.state, "resolve_store", lambda *_, **__: store)
    monkeypatch.setattr("hushh_mcp.services.byoc_key_custody.resolve_pod_log_key", lambda: KEY)
    monkeypatch.setattr(pod_gmail_local, "PodGmailConnection", lambda *_, **__: object())
    monkeypatch.setattr(
        "hushh_mcp.services.mail_overview.OverviewMailReader.thread_states",
        AsyncMock(return_value=live),
    )
    monkeypatch.setattr(
        "hushh_mcp.services.mail_overview.OverviewMailReader.require_current", AsyncMock()
    )


def _cred(
    *,
    credential_id: str = "cred-1",
    account_id: str = "default",
    account_email: str = OWNER_EMAIL,
    account_subject: str = "sub-owner-1",
    gmail_mailbox_id: str = "box-1",
    generation: int = 1,
    status: str = "connected",
) -> SimpleNamespace:
    return SimpleNamespace(
        credential_id=credential_id,
        account_id=account_id,
        account_email=account_email,
        account_subject=account_subject,
        gmail_mailbox_id=gmail_mailbox_id,
        generation=generation,
        status=status,
        granted_scopes=("https://www.googleapis.com/auth/gmail.readonly",),
    )


# ---------------------------------------------------------------------------
# P0 #4 Part A — Live reconciliation before answering briefs & snapshot safety
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_p0_4a_reconciles_replied_thread_before_brief_and_passes_read_now(monkeypatch):
    """Control: 'brief me on my mail' after replying to Email #1 in Gmail excludes Email #1."""
    held = _cred(generation=7)
    stale_cards = [_card("m1", "Reply to Priya"), _card("m2", "Sign vendor contract")]
    reconciled_cards = [_card("m2", "Sign vendor contract")]

    _snapshot(monkeypatch, reconciled_cards)
    seen_selections: list[Any] = []

    async def fake_run_mail(op, selection, **kwargs):
        assert op == "brief"
        seen_selections.append(selection)

        async def stream():
            # Frame 0: pre-history saved snapshot still containing replied-to m1.
            yield _picture(stale_cards, complete=False, saved=True)
            # Frame 1: reconciled post-history snapshot after owner's reply removed m1.
            yield _picture(reconciled_cards, complete=True, saved=False)

        return stream()

    monkeypatch.setattr("hushh_mcp.services.pod_mail_followups.run_mail", fake_run_mail)
    monkeypatch.setattr(
        findings, "_readable", lambda cred: cred is not None and cred.status == "connected"
    )
    monkeypatch.setattr(findings.store, "read_login", AsyncMock(return_value=held))

    box = SavedMailbox(
        held.credential_id,
        held.account_subject,
        held.gmail_mailbox_id,
        held.account_email,
        "default",
        picture=_picture(stale_cards, complete=False, saved=True),
        reconciled=False,
        generation=held.generation,
    )
    await findings._refresh(
        box,
        OWNER,
        held,
        AsyncMock(),
        "local-token",
        object,
        wait=2.0,
    )

    assert len(seen_selections) == 1
    assert seen_selections[0].read_now is True
    assert box.reconciled is True
    assert box.current is True
    assert box.refresh_failed is False
    assert box.generation == 7

    answer = saved_brief(
        [box],
        scope="brief",
        choices=owner_choices(NONE_CHOICES),
        since=None,
        owner_user_id=OWNER,
        key=KEY,
        now=NOW,
    )
    assert answer.complete is True
    assert answer.message_ids == ["m2"]
    assert answer.text.startswith("1 thing needs you.")
    assert "Sign vendor contract" in answer.text
    assert "Reply to Priya" not in answer.text


@pytest.mark.asyncio
async def test_p0_4a_delayed_refresh_freezes_snapshot_and_withholds_unverified_actions(monkeypatch):
    """Late background refresh may populate durable state for the NEXT read only, never mutate this box."""
    held = _cred(generation=3)
    stale_cards = [_card("m1", "Old ask that may already be replied")]
    _snapshot(monkeypatch, stale_cards)
    late_gate = asyncio.Event()
    late_finished = asyncio.Event()

    async def slow_run_mail(op, selection, **kwargs):
        async def stream():
            yield _picture(stale_cards, complete=False, saved=True)
            await late_gate.wait()
            # Arrives AFTER `_refresh` timed out and froze `box`.
            yield _picture([], complete=True, saved=False)
            late_finished.set()

        return stream()

    monkeypatch.setattr("hushh_mcp.services.pod_mail_followups.run_mail", slow_run_mail)
    monkeypatch.setattr(
        findings, "_readable", lambda cred: cred is not None and cred.status == "connected"
    )
    monkeypatch.setattr(findings.store, "read_login", AsyncMock(return_value=held))
    monkeypatch.setattr(findings, "_list_new", AsyncMock(return_value=None))

    box = SavedMailbox(
        held.credential_id,
        held.account_subject,
        held.gmail_mailbox_id,
        held.account_email,
        "default",
        picture=_picture(stale_cards, complete=False, saved=True),
        reconciled=False,
        generation=held.generation,
    )
    await findings._refresh(
        box,
        OWNER,
        held,
        AsyncMock(),
        "local-token",
        object,
        wait=0.05,
    )

    # Snapshot frozen before late frame arrives: not yet reconciled, not current.
    assert box.reconciled is False
    assert box.current is False
    assert box.refresh_failed is False
    snapshot_before_late = json.dumps(box.picture, sort_keys=True)

    # Let the background task finish after `_refresh` returned.
    late_gate.set()
    await asyncio.wait_for(late_finished.wait(), timeout=2.0)

    # Frozen box MUST remain byte-identical; late refresh cannot mutate it in place.
    assert json.dumps(box.picture, sort_keys=True) == snapshot_before_late
    assert box.current is False
    assert box.reconciled is False

    # Brief built from unreconciled box marks partial coverage and withholds unverified reply actions.
    answer = saved_brief(
        [box],
        scope="brief",
        choices=owner_choices(NONE_CHOICES),
        since=None,
        owner_user_id=OWNER,
        key=KEY,
        now=NOW,
    )
    assert answer.complete is False
    assert "[Draft reply]" not in answer.text
    assert "Nothing in your mail needs you right now." not in answer.text


@pytest.mark.asyncio
async def test_p0_4a_generation_drift_during_refresh_discards_stale_snapshot(monkeypatch):
    """If credential generation rotates mid-refresh, stale cards are discarded."""
    before = _cred(generation=1)
    rotated = _cred(generation=2)

    async def fake_run_mail(op, selection, **kwargs):
        async def stream():
            yield _picture([_card("m1", "Sensitive ask")], complete=True, saved=False)

        return stream()

    monkeypatch.setattr("hushh_mcp.services.pod_mail_followups.run_mail", fake_run_mail)
    monkeypatch.setattr(findings, "_readable", lambda cred: cred is not None)
    monkeypatch.setattr(findings.store, "read_login", AsyncMock(return_value=rotated))

    box = SavedMailbox(
        before.credential_id,
        before.account_subject,
        before.gmail_mailbox_id,
        before.account_email,
        "default",
        picture=_picture([_card("m1", "Sensitive ask")], complete=False, saved=True),
        reconciled=False,
        generation=before.generation,
    )
    await findings._refresh(box, OWNER, before, AsyncMock(), "local-token", object, wait=2.0)

    assert box.picture == {}
    assert box.needs_reconnect is True
    assert box.refresh_failed is True
    assert box.current is False


@pytest.mark.asyncio
async def test_p0_4a_failed_refresh_never_reports_zero_and_falls_back_to_live_read(monkeypatch):
    """Control: failed reconciliation never says 'Nothing in your mail needs you right now.'"""
    failed_box = SavedMailbox(
        "cred-1",
        "sub-owner-1",
        "box-1",
        OWNER_EMAIL,
        "default",
        picture=_picture([], complete=False, saved=True),
        current=False,
        reconciled=False,
        refresh_failed=True,
    )
    direct = saved_brief(
        [failed_box],
        scope="brief",
        choices=owner_choices(NONE_CHOICES),
        since=None,
        owner_user_id=OWNER,
        key=KEY,
        now=NOW,
    )
    assert direct.complete is False
    assert "Nothing in your mail needs you right now." not in direct.text
    assert "couldn't finish checking your mail" in direct.text
    assert direct.message_ids == []

    # In `day_brief._saved_mail` ("hey what nedds my attention for the day"), all-failed boxes
    # return None so `_mail` falls back to bounded `_live_mail`.
    monkeypatch.setattr(
        pod_gmail_local.PodLocalEmailReadPort,
        "saved_mailboxes",
        AsyncMock(return_value=([failed_box], KEY)),
    )
    monkeypatch.setattr(pod_owner_cloud, "personal_sandbox_workspace_runtime", lambda: True)
    monkeypatch.setattr(
        "hushh_mcp.one_adk.workspace_mcp_tools._owner", AsyncMock(return_value=OWNER)
    )
    ctx = SimpleNamespace(
        state={
            "hussh:timezone": "UTC",
            "hussh:consent_token": store_request_secret(LOCAL_TOKEN_PREFIX + "tok"),
        }
    )
    assert await day_brief._saved_mail(ctx, OWNER, NOW) is None

    # Unreconciled empty snapshot in day_brief never reports `needing_the_owner: 0` or `status="checked"`.
    unreconciled_empty = SavedMailbox(
        "cred-1",
        "sub-owner-1",
        "box-1",
        OWNER_EMAIL,
        "default",
        picture=_picture([], complete=False, saved=True),
        current=False,
        reconciled=False,
        refresh_failed=False,
    )
    monkeypatch.setattr(
        pod_gmail_local.PodLocalEmailReadPort,
        "saved_mailboxes",
        AsyncMock(return_value=([unreconciled_empty], KEY)),
    )
    day_partial = await day_brief._saved_mail(ctx, OWNER, NOW)
    assert day_partial is not None
    assert day_partial["status"] == "partly_checked"
    assert day_partial["coverage_incomplete"] is True
    assert "needing_the_owner" not in day_partial


def test_p0_4a_owner_acts_and_card_is_open_exclude_resolved_reassigned_and_replied_cards():
    """Controls: 'Which are done or stale' / 'What can wait' — resolved/reassigned/replied excluded."""
    resolved = _card("m1", "Old invoice", status="resolved")
    reassigned = _card("m2", "Handoff", actor="participant", waiting_on="participant")
    owner_replied = _card("m3", "Answered thread", direction="sent")
    waiting_on_other = _card("m4", "Vendor owes quote", kind="follow_up")
    active_mine = _card("m5", "Approve Q1 plan", kind="reply")

    assert owner_acts(resolved) is False and card_is_open(resolved) is False
    assert owner_acts(reassigned) is False and card_is_open(reassigned) is False
    assert owner_acts(owner_replied) is False and card_is_open(owner_replied) is False
    assert owner_acts(waiting_on_other) is False and card_is_open(waiting_on_other) is True
    assert owner_acts(active_mine) is True and card_is_open(active_mine) is True

    box = _verified_box(
        "cred-1",
        "sub-owner-1",
        "box-1",
        OWNER_EMAIL,
        "default",
        picture=_picture([resolved, reassigned, owner_replied, waiting_on_other, active_mine]),
        current=True,
        reconciled=True,
    )
    answer = saved_brief(
        [box],
        scope="brief",
        choices=owner_choices(NONE_CHOICES),
        since=None,
        owner_user_id=OWNER,
        key=KEY,
        now=NOW,
    )
    assert answer.text.startswith("1 thing needs you.")
    assert "Approve Q1 plan" in answer.text
    assert "Vendor owes quote" in answer.text
    for excluded in ("Old invoice", "Handoff", "Answered thread"):
        assert excluded not in answer.text


def test_p0_4a_ledger_answered_drops_card_whose_only_obligations_were_replies():
    ledger = MailboxLedger("cred-1", "sub-1", "fp")
    card_with_reply_obligation = {
        "id": "card-1",
        "kind": "mixed",
        "title": "Confirm schedule",
        "obligations": [{"id": "o1", "kind": "reply", "status": "open"}],
    }
    ledger.put("t1", "sig-1", 1000.0, [card_with_reply_obligation], [])
    ledger.answered("t1", "sig-2", 2000.0)
    attention, _updates, _unverified = ledger.view(2000.0)
    assert attention == []


# ---------------------------------------------------------------------------
# P0 #4 Part B — One shared deduplication rule & exact 1:1 count agreement
# ---------------------------------------------------------------------------


def test_p0_4b_single_dedup_rule_preserves_distinct_amounts_and_matches_mail_page_and_chat_1_to_1():
    """Mail page (`MailboxLedger.view`), Chat brief (`saved_brief`), and Day brief (`day_mail`) agree 1:1."""
    # Two distinct invoices from the same sender with similar subject & different amounts MUST stay 2.
    inv_120 = _card(
        "m1",
        "Pay Plaid invoice",
        card_id="inv-120",
        person="Plaid",
        quote="Please settle invoice balance of $120.00 by Friday.",
        due="2027-01-05",
        origin={"account": "box-1", "connection": "cred-1"},
    )
    inv_240 = _card(
        "m2",
        "Pay Plaid invoice",
        card_id="inv-240",
        person="Plaid",
        quote="Please settle invoice balance of $240.00 by Friday.",
        due="2027-01-05",
        origin={"account": "box-1", "connection": "cred-1"},
    )
    # True repeat (exact same verified quote, actor, kind, due, mailbox) folds into 1 keeping oldest id.
    dup_old = _card(
        "m3",
        "Sign NDA",
        card_id="nda-old",
        person="Dana Reyes",
        quote="Could you sign and return the mutual NDA document today?",
        due="2027-01-04",
        origin={"account": "box-1", "connection": "cred-1"},
        extra={"priority": {"level": "important", "why": "Needed today."}},
    )
    dup_old["evidence"][0]["on"] = "2026-12-30"
    dup_new = _card(
        "m4",
        "Sign NDA",
        card_id="nda-new",
        person="Dana Reyes",
        quote="Could you sign and return the mutual NDA document today?",
        due="2027-01-04",
        origin={"account": "box-1", "connection": "cred-1"},
    )
    dup_new["evidence"][0]["on"] = "2027-01-01"

    # Mail page projection via MailboxLedger.view
    ledger = MailboxLedger("cred-1", "sub-owner-1", "fp")
    now_ts = NOW.timestamp()
    ledger.put("t1", "s1", now_ts, [inv_120], [])
    ledger.put("t2", "s2", now_ts, [inv_240], [])
    ledger.put("t3", "s3", now_ts, [dup_old], [])
    ledger.put("t4", "s4", now_ts, [dup_new], [])
    mail_page_attention, _, _ = ledger.view(now_ts)

    assert len(mail_page_attention) == 3
    ids = {item["id"] for item in mail_page_attention}
    assert ids == {"inv-120", "inv-240", "nda-old"}
    nda = next(item for item in mail_page_attention if item["id"] == "nda-old")
    assert nda["repeat_count"] == 2
    assert nda["action"]["source_id"] == _sid("m4")  # newest reply target
    assert nda["priority"]["level"] == "important"  # strongest priority

    # Chat brief & Day brief from unmerged legacy picture apply the EXACT same merge_repeats rule!
    legacy_box = _verified_box(
        "cred-1",
        "sub-owner-1",
        "box-1",
        OWNER_EMAIL,
        "default",
        picture=_picture([inv_120, inv_240, dup_old, dup_new]),
        current=True,
        reconciled=True,
    )
    chat_answer = saved_brief(
        [legacy_box],
        scope="brief",
        choices=owner_choices(NONE_CHOICES),
        since=None,
        owner_user_id=OWNER,
        key=KEY,
        now=NOW,
    )
    day_items, day_needing = day_mail(
        [legacy_box], owner_choices(NONE_CHOICES), NOW, 9, owner_user_id=OWNER, key=KEY
    )

    assert chat_answer.text.startswith("3 things need you.")
    assert len(chat_answer.message_ids) == 3
    assert day_needing == len(mail_page_attention) == 3
    assert len(day_items) == 3


def test_p0_4b_distinct_asks_in_same_email_keep_one_number_and_count_unique_emails():
    """Never show '3 things need you' when only numbers 1 and 2 exist; retain both distinct asks under #1."""
    ask_a = _card(
        "m1", "Confirm launch date", card_id="a1", quote="Can you confirm the launch date by noon?"
    )
    ask_b = _card(
        "m1",
        "Send legal addendum",
        card_id="a2",
        quote="Also attach the signed legal addendum today.",
    )
    ask_c = _card(
        "m2", "Review budget", card_id="a3", quote="Please review the Q1 marketing budget sheet."
    )

    # Same message with distinct quotes must NOT be collapsed by merge_repeats!
    assert len(merge_repeats([ask_a, ask_b])) == 2

    box = _verified_box(
        "cred-1",
        "sub-owner-1",
        "box-1",
        OWNER_EMAIL,
        "default",
        picture=_picture([ask_a, ask_b, ask_c]),
        current=True,
        reconciled=True,
    )
    answer = saved_brief(
        [box],
        scope="brief",
        choices=owner_choices(NONE_CHOICES),
        since=None,
        owner_user_id=OWNER,
        key=KEY,
        now=NOW,
    )
    # 2 unique emails -> count == 2, numbered 1. and 2., BOTH distinct asks retained under 1.!
    assert answer.text.startswith("2 things need you.")
    assert answer.message_ids == ["m1", "m2"]
    assert "Confirm launch date" in answer.text
    assert "Send legal addendum" in answer.text
    assert "Review budget" in answer.text
    listed = answer.text.split("**Needs your attention**\n\n")[1].splitlines()
    assert listed[0].startswith("1. ")
    assert listed[1].startswith("   [Send legal addendum](#one-mail-read-1)")
    assert listed[2].startswith("2. ")


def test_p0_4b_validates_source_before_limits_totals_and_rejects_ambiguous_cross_account_ids():
    """Invalid mailbox sources are excluded before totals/limits; cross-account ID collisions rejected before valid_ids."""
    wrong_box_card = _card("m_bad", "Wrong mailbox", account="other-box")
    good_1 = _card("m_good_1", "Valid item 1", account="box-1")
    good_2 = _card("m_good_2", "Valid item 2", account="box-1")

    box1 = _verified_box(
        "cred-1",
        "sub-1",
        "box-1",
        "home@example.com",
        "default",
        picture=_picture([wrong_box_card, good_1, good_2]),
        current=True,
        reconciled=True,
    )
    limited = saved_brief(
        [box1],
        scope="brief",
        choices=owner_choices(NONE_CHOICES),
        since=None,
        limit=2,
        owner_user_id=OWNER,
        key=KEY,
        now=NOW,
    )
    # Wrong-mailbox item excluded BEFORE total and BEFORE limit=2 -> both valid items shown!
    assert limited.text.startswith("2 things need you.")
    assert limited.message_ids == ["m_good_1", "m_good_2"]
    assert "more in [Mail]" not in limited.text

    # Cross-account ambiguous raw message_id ("m_dup" in BOTH box-1 and box-2) rejected before offer!
    box_a = _verified_box(
        "cred-1",
        "sub-1",
        "box-1",
        "home@example.com",
        "default",
        picture=_picture([_card("m_dup", "Home ask", account="box-1"), good_1]),
        current=True,
        reconciled=True,
    )
    box_b = _verified_box(
        "cred-2",
        "sub-2",
        "box-2",
        "work@example.com",
        "work",
        picture=_picture([_card("m_dup", "Work ask", account="box-2")]),
        current=True,
        reconciled=True,
    )
    cross = saved_brief(
        [box_a, box_b],
        scope="brief",
        choices=owner_choices(NONE_CHOICES),
        since=None,
        owner_user_id=OWNER,
        key=KEY,
        now=NOW,
    )
    assert "m_dup" not in cross.message_ids
    assert cross.message_ids == ["m_good_1"]
    assert cross.complete is False
    assert "m_dup" not in cross.text
    assert "Home ask" not in cross.text and "Work ask" not in cross.text
    assert cross.text.startswith("1 thing needs you.")
    assert cross.text.count("#one-mail-read-") == 1
    day_rows, count = day_mail(
        [box_a, box_b], owner_choices(NONE_CHOICES), NOW, 9, owner_user_id=OWNER, key=KEY
    )
    assert count == len(day_rows) == 1
    assert day_rows[0]["subject"] == "Valid item 1"

    # Direct MailReadOffer validation ALSO rejects ambiguous cross-account IDs before valid_ids.
    with pytest.raises(ValidationError, match="ambiguous_cross_account_mail_offer"):
        MailReadOffer.model_validate(
            {
                "owner_id": OWNER,
                "conversation_id": "conv-1",
                "account": "sub-1",
                "mailbox": "inbox",
                "message_ids": ["m_dup", "m_dup"],
                "ordinal_accounts": ["default", "work"],
                "created_at_ms": int(time.time() * 1000),
            }
        )
    assert (
        make_mail_read_offer(
            {
                "account": "sub-1",
                "mailbox": "inbox",
                "message_ids": ["m_dup", "m_dup"],
                "ordinal_accounts": ["default", "work"],
            },
            owner_id=OWNER,
            conversation_id="conv-1",
        )
        is None
    )


def test_p0_4b_merge_update_repeats_respects_mailbox_and_kind_boundaries():
    u1 = {
        "id": "u1",
        "kind": "confirmation",
        "person": "Google",
        "title": "Security alert",
        "line": "Access granted to Hussh.",
        "on": "2027-01-01",
        "origin": {"account": "box-1", "connection": "cred-1"},
    }
    u2_other_box = {**u1, "id": "u2", "origin": {"account": "box-2", "connection": "cred-2"}}
    u3_other_kind = {**u1, "id": "u3", "kind": "change"}
    assert len(merge_update_repeats([u1, u2_other_box, u3_other_kind])) == 3


# ---------------------------------------------------------------------------
# P0 #7 — Draft-only affordances, revision binding, and backend dispatch block
# ---------------------------------------------------------------------------


class _FakeGmail(GmailReceiptsService):
    def __init__(self) -> None:
        super().__init__()
        self._row = {
            "status": "connected",
            "revoked": False,
            "google_sub": "sub-owner-1",
            "google_email": OWNER_EMAIL,
            "scope_csv": (
                "openid email profile "
                "https://www.googleapis.com/auth/gmail.readonly "
                "https://www.googleapis.com/auth/gmail.compose "
                "https://www.googleapis.com/auth/gmail.send"
            ),
            "credential_id": "cred-1",
            "generation": 1,
        }

    def is_configured(self) -> bool:
        return True

    def _fetch_connection_row(self, *, user_id: str) -> dict[str, Any] | None:
        return dict(self._row)

    @staticmethod
    def _refresh_observation(row: dict[str, Any]) -> dict[str, Any]:
        return {"observed_credential_id": row["credential_id"], "observed_generation": "g1"}

    async def _ensure_access_token(
        self, *, user_id: str, force_refresh: bool = False
    ) -> tuple[str, dict[str, Any]]:
        return "synthetic-access-token", dict(self._row)


@pytest.mark.asyncio
async def test_p0_7_draft_only_reply_uses_capability_contract_binds_revisions_and_clarifies_reorder(
    monkeypatch,
):
    """Control: 'Draft a reply to the second email, but don't send it.'"""
    gmail = _FakeGmail()
    thread_map = {"msg_1": "thr_1", "msg_2": "thr_2"}

    def respond(request: httpx.Request) -> httpx.Response:
        mid = request.url.path.rsplit("/", 1)[-1]
        tid = thread_map[mid]
        sender = "Alice <alice@example.com>" if mid == "msg_1" else "Priya <priya@example.com>"
        subj = "First email" if mid == "msg_1" else "Second email — contract review"
        body_bytes = json.dumps(
            {
                "id": mid,
                "threadId": tid,
                "internalDate": "1798815600000",
                "labelIds": ["INBOX"],
                "payload": {
                    "headers": [
                        {"name": "From", "value": sender},
                        {"name": "To", "value": OWNER_EMAIL},
                        {"name": "Subject", "value": subj},
                        {"name": "Message-ID", "value": f"<{mid}@example.com>"},
                    ]
                },
            }
        ).encode("utf-8")
        return httpx.Response(
            200,
            headers={"content-type": "application/json"},
            stream=httpx.ByteStream(body_bytes),
        )

    transport = httpx.MockTransport(respond)
    orig_read_reply = reply_source.read_reply_source

    async def patched_read_reply(**kwargs: Any):
        kwargs.setdefault(
            "reader_factory", lambda **rk: GmailMetadataReader(transport=transport, **rk)
        )
        return await orig_read_reply(**kwargs)

    monkeypatch.setattr(chat_tools, "get_gmail_receipts_service", lambda: gmail)
    monkeypatch.setattr(reply_source, "read_reply_source", patched_read_reply)
    monkeypatch.setattr(
        "hushh_mcp.one_adk.workspace_mcp_tools._owner", AsyncMock(return_value=OWNER)
    )

    offer_dict = make_mail_read_offer(
        {
            "account": "sub-owner-1",
            "mailbox": "inbox",
            "message_ids": ["msg_1", "msg_2"],
            "thread_ids": ["thr_1", "thr_2"],
        },
        owner_id=OWNER,
        conversation_id="conv-p0-7",
    )
    assert offer_dict is not None
    state: dict[str, Any] = {
        "hussh:user_id": OWNER,
        "hussh:conversation_id": "conv-p0-7",
        "hussh:timezone": "UTC",
        "temp:one_execution_surface": "typed_chat",
        "hussh:mail_read_offer": offer_dict,
        # Pre-existing stale sendable proposal on the same thread must be stripped on draft_only!
        "hussh:mail_prepared_draft_proposals": {
            "gmod_stale_card_proposal_123456": {
                "proposal_id": "gmod_stale_card_proposal_123456",
                "draft_id": "",
                "thread_id": "thr_2",
                "envelope_sha256": "a" * 64,
                "prepared_in": "inv-earlier",
            }
        },
    }
    ctx = SimpleNamespace(invocation_id="inv-p0-7", state=state)

    opened = await chat_tools.open_gmail_reply_draft(
        ordinal=2,
        body="Hi Priya, I will review the contract tomorrow.",
        tool_context=ctx,
        draft_only=True,
    )
    assert opened["status"] == "draft_opened"
    assert opened["to"] == "priya@example.com"
    assert opened["draft_only"] is True
    assert opened["allow_send"] is False
    assert opened["primary_action"] == "save_draft"
    assert opened["affordances"]["allow_send"] is False
    assert opened["affordances"]["allow_save_draft"] is True
    assert opened["affordances"]["rendered_actions"] == ["save_draft"]
    assert opened["offer_revision"].startswith("off_")
    assert opened["draft_revision"].startswith("drf_")
    assert state["hussh:mail_reply_draft_binding"]["thread_id"] == "thr_2"
    assert state["hussh:mail_reply_draft_binding"]["message_id"] == "msg_2"
    assert state["hussh:mail_reply_draft_binding"]["draft_only"] is True

    # Stale send proposal from before draft_only MUST be refused by backend code!
    refused_stale = await workspace_tools.gmail_manage_drafts(
        ctx,
        action="send_prepared",
        proposal_id="gmod_stale_card_proposal_123456",
    )
    assert refused_stale["status"] == "blocked"
    assert refused_stale["code"] == "EMAIL_DRAFT_ONLY_RESTRICTION"
    assert refused_stale["allow_send"] is False

    # Conflicting draft_only=True + scheduled_send_at asks for clarification cleanly.
    conflict = await chat_tools.open_gmail_reply_draft(
        ordinal=2,
        body="Hi Priya,",
        tool_context=ctx,
        draft_only=True,
        scheduled_send_at="2027-01-02T09:00:00",
    )
    assert conflict["status"] == "clarification_required"
    assert conflict["code"] == "draft_only_schedule_conflict"

    # After list reorder, passing the prior offer_revision clarifies instead of replying to wrong thread!
    reordered_offer = make_mail_read_offer(
        {
            "account": "sub-owner-1",
            "mailbox": "inbox",
            "message_ids": ["msg_2", "msg_1"],
            "thread_ids": ["thr_2", "thr_1"],
        },
        owner_id=OWNER,
        conversation_id="conv-p0-7",
    )
    state["hussh:mail_read_offer"] = reordered_offer
    stale_rev = await chat_tools.open_gmail_reply_draft(
        ordinal=2,
        body="Hi Priya,",
        tool_context=ctx,
        draft_only=True,
        offer_revision=opened["offer_revision"],
    )
    assert stale_rev["status"] == "clarification_required"
    assert stale_rev["code"] == "stale_offer_revision"

    # If Gmail thread moved away from offer's expected thread_id, clarify instead of silent retargeting.
    thread_map["msg_1"] = "thr_mutated_999"
    mismatched = await chat_tools.open_gmail_reply_draft(
        ordinal=2,
        body="Hi Alice,",
        tool_context=ctx,
        draft_only=True,
    )
    assert mismatched["status"] == "clarification_required"
    assert mismatched["code"] == "thread_binding_mismatch"

    # After reload (cleared/expired offer), clarify cleanly.
    state["hussh:mail_read_offer"] = None
    reloaded = await chat_tools.open_gmail_reply_draft(
        ordinal=2,
        body="Hi Priya,",
        tool_context=ctx,
        draft_only=True,
    )
    assert reloaded["status"] == "source_changed"
    assert reloaded["clarification_required"] is True


@pytest.mark.asyncio
async def test_p0_7_draft_opened_result_and_gmail_manage_drafts_block_dispatch_on_draft_only(
    monkeypatch,
):
    """draft_opened_result and gmail_manage_drafts enforce resolve_card_affordances allow_send=False."""
    draft_only_res = await email_draft_tool.draft_opened_result(
        OWNER,
        {
            "to": "priya@example.com",
            "cc": "",
            "bcc": "",
            "recipients": [{"email": "priya@example.com"}],
        },
        prefilled=True,
        draft_only=True,
    )
    assert draft_only_res["status"] == "draft_opened"
    assert draft_only_res["draft_only"] is True
    assert draft_only_res["allow_send"] is False
    assert draft_only_res["primary_action"] == "save_draft"
    assert draft_only_res["gmail_send"] is None
    assert draft_only_res["affordances"]["allow_send"] is False
    assert draft_only_res["affordances"]["rendered_actions"] == ["save_draft"]

    # gmail_manage_drafts(action="create", draft_only=True) mints NO sendable proposal and blocks send_prepared.
    send_attempts: list[str] = []

    class _StubDraftService:
        async def create_draft(self, **kwargs: Any) -> dict[str, Any]:
            return {
                "status": "draft_saved",
                "draft_id": "draft-only-42",
                "thread_id": kwargs.get("thread_id") or "thr-42",
                "to": kwargs.get("to") or "",
                "subject": kwargs.get("subject") or "",
            }

    class _StubPodActions:
        async def propose_prepared_draft(self, **kwargs: Any) -> dict[str, Any]:
            return {
                "proposal_id": "gmod_should_not_be_minted_12345",
                "envelope_sha256": "b" * 64,
            }

        async def confirm_prepared_draft_send(self, **kwargs: Any) -> dict[str, Any]:
            send_attempts.append(str(kwargs.get("proposal_id")))
            return {"status": "sent", "to": "priya@example.com", "subject": "Check"}

    monkeypatch.setattr(
        "hushh_mcp.one_adk.workspace_mcp_tools._owner", AsyncMock(return_value=OWNER)
    )
    monkeypatch.setattr(
        workspace_tools, "get_gmail_labels_drafts_settings_service", lambda: _StubDraftService()
    )
    monkeypatch.setattr(
        "hushh_mcp.services.pod_gmail_mailbox.pod_mailbox_actions", lambda: _StubPodActions()
    )

    ctx = SimpleNamespace(
        invocation_id="inv-create",
        state={"hussh:user_id": OWNER, "temp:one_execution_surface": "typed_chat"},
    )
    created = await workspace_tools.gmail_manage_drafts(
        ctx,
        action="create",
        to="priya@example.com",
        subject="Draft only note",
        body="Please do not send this yet.",
        draft_only=True,
    )
    assert created["draft_only"] is True
    assert created["allow_send"] is False
    assert "proposal_id" not in created
    assert created["affordances"]["allow_send"] is False

    # Turn 2: attempting send_prepared without fresh explicit send authorization MUST be blocked!
    ctx.invocation_id = "inv-attempt-send"
    blocked_omitted = await workspace_tools.gmail_manage_drafts(ctx, action="send_prepared")
    assert blocked_omitted["status"] == "blocked"
    assert blocked_omitted["code"] == "EMAIL_DRAFT_ONLY_RESTRICTION"
    assert blocked_omitted["allow_send"] is False

    # Even if a proposal entry exists in state tagged draft_only=True, send_prepared refuses!
    ctx.state["hussh:mail_prepared_draft_proposals"] = {
        "gmod_tagged_draft_only_12345678": {
            "proposal_id": "gmod_tagged_draft_only_12345678",
            "draft_id": "draft-only-42",
            "envelope_sha256": "c" * 64,
            "prepared_in": "inv-earlier",
            "draft_only": True,
            "allow_send": False,
        }
    }
    blocked_tagged = await workspace_tools.gmail_manage_drafts(
        ctx,
        action="send_prepared",
        proposal_id="gmod_tagged_draft_only_12345678",
    )
    assert blocked_tagged["status"] == "blocked"
    assert blocked_tagged["code"] == "EMAIL_DRAFT_ONLY_RESTRICTION"
    assert send_attempts == []

    # Positive control: fresh explicit send authorization (new non-draft-only create in new turn) allows send.
    ctx.invocation_id = "inv-fresh-send-prep"
    fresh = await workspace_tools.gmail_manage_drafts(
        ctx,
        action="create",
        to="priya@example.com",
        subject="Ready to send now",
        body="Explicitly authorized.",
        draft_only=False,
    )
    assert fresh["allow_send"] is True
    assert fresh["proposal_id"].startswith("gmod_")
    ctx.invocation_id = "inv-fresh-send-confirm"
    sent = await workspace_tools.gmail_manage_drafts(
        ctx,
        action="send_prepared",
        proposal_id=fresh["proposal_id"],
    )
    assert sent["status"] == "sent"
    assert send_attempts == [fresh["proposal_id"]]


@pytest.mark.asyncio
async def test_p0_4a_delegated_mail_read_saved_answer_reconciled_and_partial_fallback(monkeypatch):
    """Controls: 'brief me on my mail' -> reconciled saved brief vs failed refresh live fallback."""
    reconciled_box = _verified_box(
        "cred-1",
        "sub-owner-1",
        "box-1",
        OWNER_EMAIL,
        "default",
        picture=_picture([_card("m2", "Sign vendor contract")]),
        current=True,
        reconciled=True,
        refresh_failed=False,
    )
    gmail = SimpleNamespace(
        assert_read_ready=AsyncMock(),
        saved_mailboxes=AsyncMock(return_value=([reconciled_box], KEY)),
        mail_places=AsyncMock(return_value=[{"id": "place-m2"}]),
    )

    async def planner(**kwargs: Any) -> dict[str, Any]:
        return {"operation": "mail_brief", "query": "", "limit": None}

    res = await run_delegated_mail_read(
        gmail=gmail,
        user_id=OWNER,
        consent_token="synthetic",  # noqa: S106 - synthetic test authority
        conversation_id="conv-brief",
        message="brief me on my mail",
        require_access=AsyncMock(),
        timezone="UTC",
        receipt_reads=True,
        mail_choices=NONE_CHOICES,
        gene_runner=planner,
        clock=lambda: NOW,
    )
    assert res["structured"]["status"] == "ok"
    assert res["response"].startswith("1 thing needs you.")
    assert res["coverage"]["reconciled"] is True
    assert res["coverage"]["may_be_partial"] is False
    assert res["offer"]["message_ids"] == ["m2"]

    # Delayed / unreconciled snapshot: partial coverage marked honestly, unverified reply withheld.
    delayed_box = _verified_box(
        "cred-1",
        "sub-owner-1",
        "box-1",
        OWNER_EMAIL,
        "default",
        picture=_picture([_card("m2", "Sign vendor contract")], complete=False, saved=True),
        current=False,
        reconciled=False,
        refresh_failed=False,
    )
    gmail_delayed = SimpleNamespace(
        assert_read_ready=AsyncMock(),
        saved_mailboxes=AsyncMock(return_value=([delayed_box], KEY)),
        mail_places=AsyncMock(return_value=[{"id": "place-m2"}]),
    )
    delayed_res = await run_delegated_mail_read(
        gmail=gmail_delayed,
        user_id=OWNER,
        consent_token="synthetic",  # noqa: S106 - synthetic test authority
        conversation_id="conv-brief",
        message="brief me on my mail",
        require_access=AsyncMock(),
        timezone="UTC",
        receipt_reads=True,
        mail_choices=NONE_CHOICES,
        gene_runner=planner,
        clock=lambda: NOW,
    )
    assert delayed_res["coverage"]["reconciled"] is False
    assert delayed_res["coverage"]["may_be_partial"] is True
    assert delayed_res["structured"]["truncated"] is True
    assert "[Draft reply]" not in delayed_res["response"]


def _make_reply_and_compose_harness(
    monkeypatch: pytest.MonkeyPatch, threads: tuple[str, str] = ("thr_1", "thr_2")
):
    """Shared deterministic harness for reply-draft + open_gmail_email_draft + send_prepared."""
    from hushh_mcp.one_adk import agent_tree
    from hushh_mcp.one_adk.pending_email_draft import (
        STATE_PENDING_EMAIL_DRAFT,
        admit_pending_email_draft,
    )
    from hushh_mcp.services.pod_gmail_mailbox import envelope_sha256

    gmail = _FakeGmail()
    thread_map = dict(zip(("msg_1", "msg_2"), threads, strict=True))

    def respond(request: httpx.Request) -> httpx.Response:
        mid = request.url.path.rsplit("/", 1)[-1]
        tid = thread_map[mid]
        sender = "Alice <alice@example.com>" if mid == "msg_1" else "Priya <priya@example.com>"
        subj = "Thread one" if mid == "msg_1" else "Thread two"
        body_bytes = json.dumps(
            {
                "id": mid,
                "threadId": tid,
                "internalDate": "1798815600000",
                "labelIds": ["INBOX"],
                "payload": {
                    "headers": [
                        {"name": "From", "value": sender},
                        {"name": "To", "value": OWNER_EMAIL},
                        {"name": "Subject", "value": subj},
                        {"name": "Message-ID", "value": f"<{mid}@example.com>"},
                    ]
                },
            }
        ).encode("utf-8")
        return httpx.Response(
            200,
            headers={"content-type": "application/json"},
            stream=httpx.ByteStream(body_bytes),
        )

    transport = httpx.MockTransport(respond)
    orig_read_reply = reply_source.read_reply_source

    async def patched_read_reply(**kwargs: Any):
        kwargs.setdefault(
            "reader_factory", lambda **rk: GmailMetadataReader(transport=transport, **rk)
        )
        return await orig_read_reply(**kwargs)

    sent_records: list[dict[str, Any]] = []
    proposals: dict[str, dict[str, Any]] = {}
    counter = {"n": 0}

    class _StubPodActions:
        async def propose_prepared_draft(
            self,
            *,
            user_id: str,
            draft_payload: dict[str, Any],
            draft_id: str = "",
            thread_id: str = "",
            **_kwargs: Any,
        ) -> dict[str, Any]:
            counter["n"] += 1
            pid = f"gmod_proposal_{counter['n']:020d}"
            digest = envelope_sha256(
                to=draft_payload.get("to") or "",
                cc=draft_payload.get("cc") or "",
                bcc=draft_payload.get("bcc") or "",
                subject=str(draft_payload.get("subject") or ""),
                body=str(draft_payload.get("body") or ""),
                thread_id=thread_id,
            )
            proposals[pid] = {
                "proposal_id": pid,
                "to": str(draft_payload.get("to") or ""),
                "subject": str(draft_payload.get("subject") or ""),
                "draft_id": draft_id,
                "thread_id": thread_id,
                "envelope_sha256": digest,
            }
            return {"proposal_id": pid, "envelope_sha256": digest}

        async def confirm_prepared_draft_send(
            self,
            *,
            user_id: str,
            proposal_id: str,
            expected_envelope_sha256: str | None = None,
        ) -> dict[str, Any]:
            rec = proposals[proposal_id]
            assert expected_envelope_sha256 == rec["envelope_sha256"]
            sent_records.append(dict(rec))
            return {
                "status": "sent",
                "to": rec["to"],
                "subject": rec["subject"],
            }

    monkeypatch.setattr(chat_tools, "get_gmail_receipts_service", lambda: gmail)
    monkeypatch.setattr(reply_source, "read_reply_source", patched_read_reply)
    monkeypatch.setattr(
        "hushh_mcp.one_adk.workspace_mcp_tools._owner", AsyncMock(return_value=OWNER)
    )
    monkeypatch.setattr(email_draft_tool, "gmail_send_readiness", AsyncMock(return_value="ready"))
    monkeypatch.setattr(
        email_draft_tool,
        "active_connections",
        AsyncMock(
            return_value=[
                {"email": "bob@example.com", "display_name": "Bob"},
                {"email": "alex@example.com", "display_name": "Alex"},
                {"email": "priya@example.com", "display_name": "Priya"},
                {"email": "sam@example.com", "display_name": "Sam"},
                {"email": "alice@example.com", "display_name": "Alice"},
            ]
        ),
    )
    monkeypatch.setattr(
        "hushh_mcp.services.pod_gmail_mailbox.pod_mailbox_actions", lambda: _StubPodActions()
    )

    offer_dict = make_mail_read_offer(
        {
            "account": "sub-owner-1",
            "mailbox": "inbox",
            "message_ids": ["msg_1", "msg_2"],
            "thread_ids": list(threads),
        },
        owner_id=OWNER,
        conversation_id="conv-p0-7-scope",
    )
    assert offer_dict is not None
    state: dict[str, Any] = {
        "hussh:user_id": OWNER,
        "hussh:conversation_id": "conv-p0-7-scope",
        "hussh:timezone": "UTC",
        "temp:one_execution_surface": "typed_chat",
        "temp:hussh:email_draft_envelope": True,
        "hussh:mail_read_offer": offer_dict,
    }
    ctx = SimpleNamespace(invocation_id="inv-1", state=state)

    def show_card(card: dict[str, Any] | None) -> None:
        if card is None:
            state.pop(STATE_PENDING_EMAIL_DRAFT, None)
        else:
            state[STATE_PENDING_EMAIL_DRAFT] = admit_pending_email_draft(
                {"pendingEmailDraft": card}
            )

    return SimpleNamespace(
        agent_tree=agent_tree,
        ctx=ctx,
        state=state,
        sent=sent_records,
        show_card=show_card,
    )


@pytest.mark.asyncio
async def test_a_yes_to_one_reply_leaves_another_in_its_conversation_unsent(monkeypatch):
    """Review of PR 12587: it was lost when the kept reply was changed with its card not shown."""
    h = _make_reply_and_compose_harness(monkeypatch, threads=("thr_1", "thr_1"))

    async def reply(ordinal: int, **asked: Any) -> bool:
        opened = await chat_tools.open_gmail_reply_draft(
            ordinal=ordinal, body="On it.", tool_context=h.ctx, **asked
        )
        assert opened["status"] == "draft_opened"
        return opened["allow_send"]

    assert await reply(1, primary_action="save_draft") is False
    assert await reply(2, primary_action="send") is True
    assert await reply(1) is False
    # The one they asked to send can be changed and still be sent.
    assert await reply(2) is True
    assert await reply(1, primary_action="send") is True
    assert await reply(1) is True


@pytest.mark.asyncio
async def test_p0_7_draft_only_reply_on_t1_does_not_block_new_sendable_email_while_t1_stays_blocked(
    monkeypatch,
):
    """Regression A: draft-only reply on t1 never taints a later sendable email while t1 stays blocked."""
    h = _make_reply_and_compose_harness(monkeypatch)

    # Turn 1: draft-only reply on thread thr_1.
    reply_t1 = await chat_tools.open_gmail_reply_draft(
        ordinal=1,
        body="Hi Alice, drafting this for review only.",
        tool_context=h.ctx,
        draft_only=True,
    )
    assert reply_t1["status"] == "draft_opened"
    assert reply_t1["draft_only"] is True
    assert reply_t1["allow_send"] is False
    assert reply_t1["affordances"]["rendered_actions"] == ["save_draft"]
    assert h.state["hussh:mail_reply_draft_binding"]["thread_id"] == "thr_1"
    assert h.state["hussh:mail_reply_draft_binding"]["draft_only"] is True

    # Turn 2: open a brand-new sendable email to someone else (Bob, unsaved card, draft_id="").
    h.ctx.invocation_id = "inv-2"
    bob_draft = await h.agent_tree.open_gmail_email_draft(
        request="Email Bob about lunch",
        tool_context=h.ctx,
        to="bob@example.com",
        subject="Lunch tomorrow",
        body="Hi Bob, want to grab lunch at noon?",
    )
    assert bob_draft["status"] == "draft_opened"
    assert bob_draft["allow_send"] is True
    assert bob_draft["affordances"]["allow_send"] is True
    bob_pid = bob_draft["proposal_id"]
    assert bob_pid.startswith("gmod_")

    # Verify Bob's unsaved proposal is NOT restricted by t1's mail_reply_draft_binding.
    bob_entry = h.state["hussh:mail_prepared_draft_proposals"][bob_pid]
    assert (
        workspace_tools._is_draft_only_restricted(
            h.ctx,
            proposal_id=bob_pid,
            entry=bob_entry,
            explicit_draft_only=False,
        )
        is False
    )

    # Turn 3: user has Bob's card on screen and types "send it" (omitted proposal_id) -> sends!
    h.ctx.invocation_id = "inv-3"
    h.show_card(
        {
            "to": "bob@example.com",
            "cc": "",
            "bcc": "",
            "subject": "Lunch tomorrow",
            "body": "Hi Bob, want to grab lunch at noon?",
            "proposalId": bob_pid,
            "sourceBound": False,
        }
    )
    sent_bob = await workspace_tools.gmail_manage_drafts(h.ctx, action="send_prepared")
    assert sent_bob["status"] == "sent"
    assert sent_bob["to"] == "bob@example.com"
    assert [row["to"] for row in h.sent] == ["bob@example.com"]

    # Thread thr_1 ITSELF remains blocked (both via reply card on screen and via a thr_1 proposal).
    h.ctx.invocation_id = "inv-4"
    h.show_card(
        {
            "to": "alice@example.com",
            "cc": "",
            "bcc": "",
            "subject": "Re: Thread one",
            "body": "Hi Alice, drafting this for review only.",
            "sourceBound": True,
            "sourceMailRef": reply_t1["source_mail_ref"],
        }
    )
    blocked_t1_screen = await workspace_tools.gmail_manage_drafts(h.ctx, action="send_prepared")
    assert blocked_t1_screen["status"] == "blocked"
    assert blocked_t1_screen["code"] == "EMAIL_DRAFT_ONLY_RESTRICTION"
    assert blocked_t1_screen["allow_send"] is False

    h.state["hussh:mail_prepared_draft_proposals"] = {
        "gmod_t1_stale_proposal_12345678": {
            "proposal_id": "gmod_t1_stale_proposal_12345678",
            "draft_id": "",
            "thread_id": "thr_1",
            "envelope_sha256": "d" * 64,
            "prepared_in": "inv-earlier",
        }
    }
    blocked_t1_prop = await workspace_tools.gmail_manage_drafts(
        h.ctx,
        action="send_prepared",
        proposal_id="gmod_t1_stale_proposal_12345678",
    )
    assert blocked_t1_prop["status"] == "blocked"
    assert blocked_t1_prop["code"] == "EMAIL_DRAFT_ONLY_RESTRICTION"
    assert blocked_t1_prop["allow_send"] is False
    assert [row["to"] for row in h.sent] == ["bob@example.com"]


@pytest.mark.asyncio
async def test_p0_7_draft_only_reply_without_draft_id_preserves_earlier_sendable_email_proposal(
    monkeypatch,
):
    """Regression B: opening draft-only reply B without draft_id preserves earlier sendable email A."""
    h = _make_reply_and_compose_harness(monkeypatch)

    # Turn 1: open sendable email A first (unsaved card, draft_id="").
    email_a = await h.agent_tree.open_gmail_email_draft(
        request="Email Alex about dinner",
        tool_context=h.ctx,
        to="alex@example.com",
        subject="Dinner Friday",
        body="Hi Alex, does 7pm work on Friday?",
    )
    assert email_a["status"] == "draft_opened"
    assert email_a["allow_send"] is True
    pid_a = email_a["proposal_id"]
    assert pid_a.startswith("gmod_")
    assert pid_a in h.state["hussh:mail_prepared_draft_proposals"]

    # Turn 2: open draft-only reply B on thread thr_2 (no draft_id) AND direct record call without draft_id.
    h.ctx.invocation_id = "inv-2"
    reply_b = await chat_tools.open_gmail_reply_draft(
        ordinal=2,
        body="Hi Priya, holding this reply as draft only.",
        tool_context=h.ctx,
        draft_only=True,
    )
    assert reply_b["status"] == "draft_opened"
    assert reply_b["draft_only"] is True
    assert reply_b["allow_send"] is False
    assert reply_b["affordances"]["rendered_actions"] == ["save_draft"]

    # Direct restriction without draft_id on another thread also leaves email A intact.
    workspace_tools.record_draft_only_restriction(h.ctx, thread_id="thr_3")
    assert pid_a in h.state["hussh:mail_prepared_draft_proposals"]

    # Turn 3a: with draft-only reply B on screen, typing "send it" (no proposal_id) blocks reply B
    # and NEVER accidentally dispatches email A.
    h.ctx.invocation_id = "inv-3"
    h.show_card(
        {
            "to": "priya@example.com",
            "cc": "",
            "bcc": "",
            "subject": "Re: Thread two",
            "body": "Hi Priya, holding this reply as draft only.",
            "sourceBound": True,
            "sourceMailRef": reply_b["source_mail_ref"],
        }
    )
    blocked_b = await workspace_tools.gmail_manage_drafts(h.ctx, action="send_prepared")
    assert blocked_b["status"] == "blocked"
    assert blocked_b["code"] == "EMAIL_DRAFT_ONLY_RESTRICTION"
    assert blocked_b["allow_send"] is False
    assert h.sent == []

    # Turn 3b: with email A on screen, typing "send it" sends email A cleanly!
    h.show_card(
        {
            "to": "alex@example.com",
            "cc": "",
            "bcc": "",
            "subject": "Dinner Friday",
            "body": "Hi Alex, does 7pm work on Friday?",
            "proposalId": pid_a,
            "sourceBound": False,
        }
    )
    sent_a = await workspace_tools.gmail_manage_drafts(h.ctx, action="send_prepared")
    assert sent_a["status"] == "sent"
    assert sent_a["proposal_id"] == pid_a
    assert sent_a["to"] == "alex@example.com"
    assert [row["to"] for row in h.sent] == ["alex@example.com"]

    # Turn 3c: draft-only reply B remains blocked after email A is sent.
    h.show_card(None)
    still_blocked_b = await workspace_tools.gmail_manage_drafts(h.ctx, action="send_prepared")
    assert still_blocked_b["status"] == "blocked"
    assert still_blocked_b["code"] == "EMAIL_DRAFT_ONLY_RESTRICTION"
    assert still_blocked_b["allow_send"] is False


@pytest.mark.asyncio
async def test_p0_7_open_gmail_email_draft_missing_fields_draft_only_and_schedule_conflict(
    monkeypatch,
):
    """Combined-tree invariants: missing fields stay sendable, draft_only aligns affordances, schedule conflicts clarify."""
    h = _make_reply_and_compose_harness(monkeypatch)

    # 1. Missing recipient/body with draft_only=False MUST keep allow_send=True in both top-level and affordances.
    missing_direct = await email_draft_tool.draft_opened_result(
        OWNER,
        {"to": "", "cc": "", "bcc": "", "recipients": []},
        prefilled=False,
        draft_only=False,
    )
    assert missing_direct["status"] == "draft_opened"
    assert missing_direct["draft_only"] is False
    assert missing_direct["allow_send"] is True
    assert missing_direct["affordances"]["allow_send"] is True
    assert "send" in missing_direct["affordances"]["rendered_actions"]

    missing_opened = await h.agent_tree.open_gmail_email_draft(
        request="Draft an email to my manager",
        tool_context=h.ctx,
        to="",
        subject="Weekly status",
        body="",
    )
    assert missing_opened["status"] == "draft_opened"
    assert missing_opened["draft_only"] is False
    assert missing_opened["allow_send"] is True
    assert missing_opened["affordances"]["allow_send"] is True
    assert "send" in missing_opened["affordances"]["rendered_actions"]

    # 2. open_gmail_email_draft(..., draft_only=True) passes draft_only into draft_opened_result
    # so top-level and affordances agree 100% and no sendable proposal is minted.
    draft_only_opened = await h.agent_tree.open_gmail_email_draft(
        request="Draft a note to Priya without sending",
        tool_context=h.ctx,
        to="priya@example.com",
        subject="Draft note",
        body="Hi Priya, holding this as a draft.",
        draft_only=True,
    )
    assert draft_only_opened["status"] == "draft_opened"
    assert draft_only_opened["draft_only"] is True
    assert draft_only_opened["allow_send"] is False
    assert draft_only_opened["primary_action"] == "save_draft"
    assert draft_only_opened["gmail_send"] is None
    assert draft_only_opened["affordances"]["allow_send"] is False
    assert draft_only_opened["affordances"]["rendered_actions"] == ["save_draft"]
    assert "proposal_id" not in draft_only_opened
    assert "proposalId" not in draft_only_opened["draft"]

    # Attempting typed send_prepared on that draft-only compose card is blocked.
    h.ctx.invocation_id = "inv-try-send-draft-only"
    h.show_card(
        {
            "to": "priya@example.com",
            "cc": "",
            "bcc": "",
            "subject": "Draft note",
            "body": "Hi Priya, holding this as a draft.",
            "sourceBound": False,
        }
    )
    blocked = await workspace_tools.gmail_manage_drafts(h.ctx, action="send_prepared")
    assert blocked["status"] == "blocked"
    assert blocked["code"] == "EMAIL_DRAFT_ONLY_RESTRICTION"
    assert blocked["allow_send"] is False

    # 3. Contradictory draft_only=True + scheduled_send_at asks for clarification (matching reply tool).
    h.state.pop("hussh:pending_directive:gmail_email_draft", None)
    conflict = await h.agent_tree.open_gmail_email_draft(
        request="Draft only and schedule for tomorrow morning",
        tool_context=h.ctx,
        to="priya@example.com",
        subject="Schedule conflict",
        body="Hi Priya,",
        draft_only=True,
        scheduled_send_at="2027-01-02T09:00:00",
    )
    assert conflict["status"] == "clarification_required"
    assert conflict["code"] == "draft_only_schedule_conflict"
    assert "hussh:pending_directive:gmail_email_draft" not in h.state


@pytest.mark.asyncio
async def test_p0_7_editing_restricted_draft_preserves_draft_only_without_lifting(monkeypatch):
    """Body/subject edits that omit draft_only MUST preserve draft_only=True while leaving unrelated drafts sendable."""
    h = _make_reply_and_compose_harness(monkeypatch)

    class _StubMutableDraftService:
        async def create_draft(self, **kwargs: Any) -> dict[str, Any]:
            return {
                "status": "draft_saved",
                "draft_only": True,
                "sent": False,
                "draft_id": "draft-edit-42",
                "thread_id": kwargs.get("thread_id") or "thr-edit-42",
                "to": kwargs.get("to") or "",
                "subject": kwargs.get("subject") or "",
            }

        async def list_drafts(self, **kwargs: Any) -> dict[str, Any]:
            return {
                "status": "ok",
                "draft_ids": ["draft-edit-42"],
                "draft_versions": {"draft-edit-42": "v1"},
            }

        async def update_draft(self, **kwargs: Any) -> dict[str, Any]:
            return {
                "status": "draft_saved",
                "draft_only": True,
                "sent": False,
                "draft_id": kwargs["draft_id"],
                "thread_id": "thr-edit-42",
                "to": kwargs.get("to") or "priya@example.com",
                "subject": kwargs.get("subject") or "Draft note",
                "_prepared": {
                    "body": kwargs.get("body") or "Edited body text.",
                    "cc": "",
                    "bcc": "",
                },
            }

    monkeypatch.setattr(
        workspace_tools,
        "get_gmail_labels_drafts_settings_service",
        lambda: _StubMutableDraftService(),
    )

    # Open unrelated sendable email A first.
    email_a = await h.agent_tree.open_gmail_email_draft(
        request="Email Alex",
        tool_context=h.ctx,
        to="alex@example.com",
        subject="Dinner",
        body="See you at 7pm.",
    )
    assert email_a["draft_only"] is False
    assert email_a["allow_send"] is True
    assert email_a["sent"] is False
    pid_a = email_a["proposal_id"]

    # Save draft-only draft B in Gmail Drafts.
    h.ctx.invocation_id = "inv-create-restricted"
    created = await workspace_tools.gmail_manage_drafts(
        h.ctx,
        action="create",
        to="priya@example.com",
        subject="Draft note",
        body="First version.",
        draft_only=True,
    )
    assert created["draft_only"] is True
    assert created["allow_send"] is False
    assert "proposal_id" not in created
    assert pid_a in h.state["hussh:mail_prepared_draft_proposals"]

    # Body-only edit via gmail_manage_drafts(action="update") WITHOUT passing draft_only MUST keep restriction!
    await workspace_tools.gmail_manage_drafts(h.ctx, action="list")
    h.ctx.invocation_id = "inv-body-edit"
    edited = await workspace_tools.gmail_manage_drafts(
        h.ctx,
        action="update",
        ordinal=1,
        body="Shortened body only.",
    )
    assert edited["draft_only"] is True
    assert edited["allow_send"] is False
    assert edited["affordances"]["allow_send"] is False
    assert "proposal_id" not in edited
    assert pid_a in h.state["hussh:mail_prepared_draft_proposals"]

    # Body-only revision on a draft-only reply thread (omitting draft_only) also preserves draft_only=True!
    reply_v1 = await chat_tools.open_gmail_reply_draft(
        ordinal=2,
        body="First draft reply.",
        tool_context=h.ctx,
        draft_only=True,
    )
    assert reply_v1["draft_only"] is True
    assert reply_v1["allow_send"] is False
    reply_v2 = await chat_tools.open_gmail_reply_draft(
        ordinal=2,
        body="Shorter draft reply.",
        tool_context=h.ctx,
    )
    assert reply_v2["draft_only"] is True
    assert reply_v2["allow_send"] is False
    assert reply_v2["affordances"]["rendered_actions"] == ["save_draft"]

    # Body-only revision on an open draft-only compose card (omitting draft_only) preserves draft_only=True!
    compose_v1 = await h.agent_tree.open_gmail_email_draft(
        request="Draft note to Sam without sending",
        tool_context=h.ctx,
        to="sam@example.com",
        subject="Contract notes",
        body="First version for Sam.",
        draft_only=True,
    )
    assert compose_v1["draft_only"] is True
    assert compose_v1["allow_send"] is False
    h.show_card(
        {
            "to": "sam@example.com",
            "cc": "",
            "bcc": "",
            "subject": "Contract notes",
            "body": "First version for Sam.",
            "sourceBound": False,
        }
    )
    compose_v2 = await h.agent_tree.open_gmail_email_draft(
        request="Make the body shorter",
        tool_context=h.ctx,
        to="sam@example.com",
        subject="Contract notes",
        body="Shorter version for Sam.",
    )
    assert compose_v2["draft_only"] is True
    assert compose_v2["allow_send"] is False
    assert "proposal_id" not in compose_v2

    # Unrelated sendable email A is STILL intact and sendable by typing!
    h.ctx.invocation_id = "inv-send-a"
    h.show_card(
        {
            "to": "alex@example.com",
            "cc": "",
            "bcc": "",
            "subject": "Dinner",
            "body": "See you at 7pm.",
            "proposalId": pid_a,
            "sourceBound": False,
        }
    )
    sent_a = await workspace_tools.gmail_manage_drafts(h.ctx, action="send_prepared")
    assert sent_a["status"] == "sent"
    assert sent_a["to"] == "alex@example.com"

    # Explicit draft_only=False on draft-edit-42 lifts ONLY draft-edit-42 and mints a sendable proposal.
    h.ctx.invocation_id = "inv-explicit-send-enable"
    await workspace_tools.gmail_manage_drafts(h.ctx, action="list")
    unlocked = await workspace_tools.gmail_manage_drafts(
        h.ctx,
        action="update",
        ordinal=1,
        body="Approved to send now.",
        draft_only=False,
    )
    assert unlocked["draft_only"] is False
    assert unlocked["allow_send"] is True
    assert unlocked["sent"] is False
    assert unlocked["proposal_id"].startswith("gmod_")


@pytest.mark.asyncio
async def test_p0_7_native_chat_output_projects_sendable_and_restricted_drafts_and_opaque_revisions(
    monkeypatch,
):
    """Verify full event projection through encode_native_chat_output for normal, incomplete, and draft-only cards."""
    from google.adk.events import Event
    from google.genai import types

    from hushh_mcp.one_adk.native_chat_output import encode_native_chat_output

    h = _make_reply_and_compose_harness(monkeypatch)

    def _project(tool_name: str, tool_result: dict[str, Any]) -> dict[str, Any]:
        ev = Event(
            id=f"ev-{tool_name}",
            invocation_id="inv-proj",
            author="one",
            content=types.Content(
                role="user",
                parts=[
                    types.Part(
                        function_response=types.FunctionResponse(
                            id="call-proj",
                            name=tool_name,
                            response=tool_result,
                        )
                    )
                ],
            ),
        )
        raw_frame = encode_native_chat_output(ev).decode("utf-8")
        data_line = next(line for line in raw_frame.splitlines() if line.startswith("data: "))
        frame = json.loads(data_line.removeprefix("data: "))
        return frame["content"]["parts"][0]["functionResponse"]["response"]

    # (a) Normal complete email: draft_only=False, allow_send=True, proposalId preserved, NEVER marked draft_only.
    complete_email = await h.agent_tree.open_gmail_email_draft(
        request="Email Bob about Friday",
        tool_context=h.ctx,
        to="bob@example.com",
        subject="Friday sync",
        body="See you at 2pm.",
    )
    assert complete_email["draft_only"] is False
    assert complete_email["allow_send"] is True
    assert complete_email["sent"] is False
    proj_complete = _project("open_gmail_email_draft", complete_email)
    assert proj_complete.get("draft_only") is not True
    assert proj_complete.get("allow_send") is not False
    assert proj_complete["gmail_send"] == "ready"
    assert proj_complete["draft"]["proposalId"] == complete_email["proposal_id"]

    # (b) Missing recipient & (c) missing body: neither marks draft_only or allow_send=False.
    no_to = await h.agent_tree.open_gmail_email_draft(
        request="Draft to my manager",
        tool_context=h.ctx,
        to="",
        subject="Update",
        body="Ready once addressed.",
    )
    assert no_to["draft_only"] is False and no_to["allow_send"] is True
    proj_no_to = _project("open_gmail_email_draft", no_to)
    assert proj_no_to.get("draft_only") is not True
    assert proj_no_to.get("allow_send") is not False

    no_body = await h.agent_tree.open_gmail_email_draft(
        request="Draft to Bob",
        tool_context=h.ctx,
        to="bob@example.com",
        subject="Quick note",
        body="",
    )
    assert no_body["draft_only"] is False and no_body["allow_send"] is True
    proj_no_body = _project("open_gmail_email_draft", no_body)
    assert proj_no_body.get("draft_only") is not True
    assert proj_no_body.get("allow_send") is not False

    # (d) Explicit draft_only=True compose card: projected with draft_only=True, allow_send=False, no gmail_send/proposalId.
    restricted_email = await h.agent_tree.open_gmail_email_draft(
        request="Draft to Priya, do not send",
        tool_context=h.ctx,
        to="priya@example.com",
        subject="Draft only",
        body="Hold in drafts.",
        draft_only=True,
    )
    proj_restricted = _project("open_gmail_email_draft", restricted_email)
    assert proj_restricted["draft_only"] is True
    assert proj_restricted["allow_send"] is False
    assert proj_restricted["primary_action"] == "save_draft"
    assert "gmail_send" not in proj_restricted
    assert "proposalId" not in proj_restricted["draft"]

    # (e) Reply drafts preserve opaque string offer_revision (off_...) and draft_revision (drf_...).
    normal_reply = await chat_tools.open_gmail_reply_draft(
        ordinal=1,
        body="Sounds good, Alice!",
        tool_context=h.ctx,
    )
    proj_normal_reply = _project("open_gmail_reply_draft", normal_reply)
    assert proj_normal_reply["offer_revision"].startswith("off_")
    assert proj_normal_reply["draft_revision"].startswith("drf_")
    assert proj_normal_reply.get("draft_only") is not True
    assert proj_normal_reply.get("allow_send") is not False

    restricted_reply = await chat_tools.open_gmail_reply_draft(
        ordinal=2,
        body="Draft reply for Priya only.",
        tool_context=h.ctx,
        draft_only=True,
    )
    proj_restricted_reply = _project("open_gmail_reply_draft", restricted_reply)
    assert proj_restricted_reply["offer_revision"].startswith("off_")
    assert proj_restricted_reply["draft_revision"].startswith("drf_")
    assert proj_restricted_reply["draft_only"] is True
    assert proj_restricted_reply["allow_send"] is False
    assert proj_restricted_reply["primary_action"] == "save_draft"
