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
from hushh_mcp.services.mail_priority import card_is_open, owner_acts
from hushh_mcp.services.mail_repeats import merge_repeats, merge_update_repeats
from hushh_mcp.services.mail_saved_brief import day_mail, owner_choices, saved_brief
from hushh_mcp.services.mail_source_identity import seal_source_id
from hushh_mcp.services.pod_mail_saved_findings import SavedMailbox
from hushh_mcp.services.pod_mail_sync_state import MailboxLedger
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

    box = SavedMailbox(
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
    legacy_box = SavedMailbox(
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
    day_items, day_needing = day_mail([legacy_box], owner_choices(NONE_CHOICES), NOW, 9)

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

    box = SavedMailbox(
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
    listed = answer.text.split("**Needs your attention**\n")[1].splitlines()
    assert listed[0].startswith("1. ")
    assert listed[1].startswith("   [Send legal addendum](#one-mail-read-1)")
    assert listed[2].startswith("2. ")


def test_p0_4b_validates_source_before_limits_totals_and_rejects_ambiguous_cross_account_ids():
    """Invalid mailbox sources are excluded before totals/limits; cross-account ID collisions rejected before valid_ids."""
    wrong_box_card = _card("m_bad", "Wrong mailbox", account="other-box")
    good_1 = _card("m_good_1", "Valid item 1", account="box-1")
    good_2 = _card("m_good_2", "Valid item 2", account="box-1")

    box1 = SavedMailbox(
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
    box_a = SavedMailbox(
        "cred-1",
        "sub-1",
        "box-1",
        "home@example.com",
        "default",
        picture=_picture([_card("m_dup", "Home ask", account="box-1"), good_1]),
        current=True,
        reconciled=True,
    )
    box_b = SavedMailbox(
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
        # Pre-existing stale sendable proposal on an unsaved card must be stripped on draft_only!
        "hussh:mail_prepared_draft_proposals": {
            "gmod_stale_card_proposal_123456": {
                "proposal_id": "gmod_stale_card_proposal_123456",
                "draft_id": "",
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
    reconciled_box = SavedMailbox(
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
    delayed_box = SavedMailbox(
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
