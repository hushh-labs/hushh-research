"""Prepared changes wait in the owner's own sealed log and run at most once.

``pod_action_proposals`` replaces the hub's proposal tables inside an owner-cloud
agent. A claim is a compare-and-set on the log head, so a second confirmation of the
same id gets nothing; expired, foreign, wrong-kind and settled proposals are all
simply unavailable, and an agent with no log refuses rather than keeping it in memory.
"""

from __future__ import annotations

import asyncio

import pytest

from hushh_mcp.services.pod_action_proposals import (
    RECORD_KIND,
    SETTLED_KIND,
    PodActionProposalStore,
    ProposalStoreUnavailable,
    kind_of,
)
from hushh_mcp.services.pod_commit_log import LocalObjectStore, PodCommitLog

OWNER = "ha1_proposals"


@pytest.fixture
def log(monkeypatch, tmp_path):
    monkeypatch.setenv("HUSSH_ID", OWNER)
    return PodCommitLog(LocalObjectStore(str(tmp_path / "s")), b"\x21" * 32, owner_id=OWNER)


async def test_a_proposal_is_claimed_once_then_settled(log):
    book = PodActionProposalStore(log_resolver=lambda: log)
    issued = await book.issue(kind="calendar", owner_id="uid", payload={"plan": {"a": 1}})

    assert kind_of(issued["proposal_id"]) == "calendar"
    first, second = await asyncio.gather(
        book.claim(proposal_id=issued["proposal_id"], owner_id="uid", kind="calendar"),
        book.claim(proposal_id=issued["proposal_id"], owner_id="uid", kind="calendar"),
    )
    assert [first, second].count(None) == 1, "exactly one confirmation runs"
    assert {"plan": {"a": 1}} in (first, second)
    await book.settle(proposal_id=issued["proposal_id"], status="executed")
    kinds = [r["kind"] for r in await log.replay()]
    assert kinds == [RECORD_KIND, SETTLED_KIND, SETTLED_KIND]


async def test_expired_foreign_and_wrong_kind_proposals_are_unavailable(log):
    now = [1_000.0]
    book = PodActionProposalStore(log_resolver=lambda: log, clock=lambda: now[0])
    issued = await book.issue(kind="drive", owner_id="uid", payload={}, ttl_s=60)
    pid = issued["proposal_id"]

    assert await book.claim(proposal_id=pid, owner_id="other", kind="drive") is None
    assert await book.claim(proposal_id=pid, owner_id="uid", kind="calendar") is None
    assert await book.claim(proposal_id="gdrv_unknown", owner_id="uid", kind="drive") is None
    now[0] += 61
    assert await book.claim(proposal_id=pid, owner_id="uid", kind="drive") is None


async def test_another_agents_records_are_never_read(log, monkeypatch):
    book = PodActionProposalStore(log_resolver=lambda: log)
    issued = await book.issue(kind="calendar", owner_id="uid", payload={})
    monkeypatch.setenv("HUSSH_ID", "ha1_someone_else")
    assert (
        await book.claim(proposal_id=issued["proposal_id"], owner_id="uid", kind="calendar") is None
    )


async def test_no_durable_log_refuses_instead_of_keeping_it_in_memory():
    book = PodActionProposalStore(log_resolver=lambda: None)
    with pytest.raises(ProposalStoreUnavailable):
        await book.issue(kind="calendar", owner_id="uid", payload={})


async def test_unknown_kinds_and_statuses_are_refused(log):
    book = PodActionProposalStore(log_resolver=lambda: log)
    with pytest.raises(ValueError):
        await book.issue(kind="payments", owner_id="uid", payload={})
    with pytest.raises(ValueError):
        await book.settle(proposal_id="gcal_x", status="pending")


async def test_email_receipts_are_owner_scoped_read_only_and_recoverable(log, monkeypatch):
    now = [1000.0]
    book = PodActionProposalStore(log_resolver=lambda: log, clock=lambda: now[0])
    issued = await book.issue(
        kind="gmail_mailbox", owner_id="uid", payload={"action": "send_email"}
    )
    pid = issued["proposal_id"]

    async def read(owner="uid"):
        return await PodActionProposalStore(
            log_resolver=lambda: log, clock=lambda: now[0]
        ).email_send_status(proposal_id=pid, owner_id=owner)

    assert await read("foreign") is None
    assert (await read())["state"] == "prepared"
    await book.claim(proposal_id=pid, owner_id="uid", kind="gmail_mailbox")
    assert (await read())["state"] == "outcome_unknown"
    await book.settle(proposal_id=pid, status="failed")
    assert (await read())["state"] == "outcome_unknown"
    await book.settle(proposal_id=pid, status="executed")
    receipt = await read()
    assert receipt == {"proposalId": pid, "kind": "gmail_mailbox", "state": "sent"}
    sequence = len(await log.replay())
    assert await read() == receipt
    assert len(await log.replay()) == sequence
    draft = await book.issue(kind="gmail_mailbox", owner_id="uid", payload={"action": "save_draft"})
    assert await book.email_send_status(proposal_id=draft["proposal_id"], owner_id="uid") is None
    expired = await book.issue(
        kind="gmail_mailbox", owner_id="uid", payload={"action": "send_email"}, ttl_s=1
    )
    now[0] += 2
    assert (await book.email_send_status(proposal_id=expired["proposal_id"], owner_id="uid"))[
        "state"
    ] == "expired"
    monkeypatch.setenv("HUSSH_ID", "foreign_pod")
    assert await read() is None


class _CountingStore(LocalObjectStore):
    """Counts sealed record reads, so a test can tell a fold from a full replay."""

    def __init__(self, root: str) -> None:
        super().__init__(root)
        self.record_reads = 0

    async def get(self, key: str):
        if key.startswith("records/"):
            self.record_reads += 1
        return await super().get(key)


async def test_status_polls_read_only_new_records_not_the_whole_history(monkeypatch, tmp_path):
    """The email status card polls every 30 s; each poll must not decrypt the history."""
    monkeypatch.setenv("HUSSH_ID", OWNER)
    store = _CountingStore(str(tmp_path / "s"))
    log = PodCommitLog(store, b"\x21" * 32, owner_id=OWNER)
    book = PodActionProposalStore(log_resolver=lambda: log)
    for index in range(40):
        await log.append("unrelated_noise_v1", {"index": index})
    issued = await book.issue(
        kind="gmail_mailbox", owner_id="uid", payload={"action": "send_email", "to": ["a"]}
    )
    proposal_id = issued["proposal_id"]
    first = await book.email_send_status(proposal_id=proposal_id, owner_id="uid")
    assert first is not None and first["state"] == "prepared"

    # A warm poll with nothing new reads no sealed record at all.
    store.record_reads = 0
    for _ in range(10):
        assert await book.email_send_status(proposal_id=proposal_id, owner_id="uid") == first
    assert store.record_reads == 0

    # A new commit costs the next poll that one record, never the 41 before it.
    await log.append("unrelated_noise_v1", {"index": 99})
    store.record_reads = 0
    await book.email_send_status(proposal_id=proposal_id, owner_id="uid")
    assert store.record_reads == 1

    # The folded state still follows settlement exactly like a full replay.
    claimed = await book.claim(proposal_id=proposal_id, owner_id="uid", kind="gmail_mailbox")
    assert claimed == {"action": "send_email", "to": ["a"]}
    assert await book.claim(proposal_id=proposal_id, owner_id="uid", kind="gmail_mailbox") is None
    await book.settle(proposal_id=proposal_id, status="executed")
    sent = await book.email_send_status(proposal_id=proposal_id, owner_id="uid")
    assert sent is not None and sent["state"] == "sent"


async def test_handed_out_payloads_never_change_the_shared_fold(log):
    book = PodActionProposalStore(log_resolver=lambda: log)
    issued = await book.issue(
        kind="calendar", owner_id="uid", payload={"plan": {"attendees": ["a@example.com"]}}
    )
    peeked = await book.peek(proposal_id=issued["proposal_id"], owner_id="uid", kind="calendar")
    assert peeked is not None
    peeked["plan"]["attendees"].append("intruder@example.com")

    claimed = await book.claim(proposal_id=issued["proposal_id"], owner_id="uid", kind="calendar")
    assert claimed == {"plan": {"attendees": ["a@example.com"]}}


async def test_a_cached_fold_never_answers_after_the_erasure_fence(log):
    from hushh_mcp.services import pod_log_fold  # noqa: PLC0415
    from hushh_mcp.services.pod_commit_log import PodLogFenced  # noqa: PLC0415

    book = PodActionProposalStore(log_resolver=lambda: log)
    issued = await book.issue(kind="calendar", owner_id="uid", payload={"plan": {"a": 1}})
    assert await book.peek(proposal_id=issued["proposal_id"], owner_id="uid", kind="calendar")

    await log.fence_for_erasure(owner_id=OWNER, attempt_id="synthetic-attempt")
    assert not pod_log_fold._CACHE.get(log)
    with pytest.raises(PodLogFenced):
        await book.peek(proposal_id=issued["proposal_id"], owner_id="uid", kind="calendar")
