"""The owner's receipts: a pod event, the heartbeat, the ledger row, the History row.

The pod side is the real one on local storage. The hub side is the real heartbeat route,
ledger and Consent Center on the offline SQLite store. Only the registry, the signature
check and the wire are stand-ins.
"""

from __future__ import annotations

import asyncio
import json
import time
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest

from api.routes.one import pod_agent_chat, pod_heartbeat
from hushh_mcp.services import (
    pod_access_audit,
    pod_authority_store,
    pod_memory_service,
    pod_subject_work,
)
from hushh_mcp.services import pod_owner_receipts as receipts
from hushh_mcp.services import pod_session_authority as psa
from hushh_mcp.services.pod_access_audit import store_owner_receipts
from hushh_mcp.services.pod_commit_log import LocalObjectStore, PodCommitLog
from hushh_mcp.services.pod_memory_document import clear_deletion_fence_cache, write_memory_document
from hushh_mcp.services.pod_request_signing import VerifiedPod

HUSHH_ID, USER, KEY_ID = "ha1_owner", "user-1", "pods_signer"
DEK = b"R" * 32


@pytest.fixture(autouse=True)
def fresh_process(monkeypatch):
    clear_deletion_fence_cache()
    _restart(monkeypatch)
    yield
    clear_deletion_fence_cache()
    psa.set_active_session_authority(None)


def _restart(monkeypatch):
    """What a new container starts with: nothing in memory."""
    monkeypatch.setattr(receipts, "_UNSAVED", {})
    monkeypatch.setattr(receipts, "_restart_checked", False)
    monkeypatch.setattr(receipts, "_lookup", None)
    psa.set_active_session_authority(None)


@pytest.fixture
def log(tmp_path, monkeypatch):
    log = PodCommitLog(LocalObjectStore(str(tmp_path / "pod")), DEK, owner_id=HUSHH_ID)
    monkeypatch.setattr(pod_memory_service, "_resolve_log", lambda: log)
    return log


@pytest.fixture
def ledger(tmp_path, monkeypatch):
    import db.connection as connection
    import db.db_client as db_client
    import db.offline_db as offline_db

    monkeypatch.setenv("DB_OFFLINE", "1")
    monkeypatch.setenv("OFFLINE_DB_PATH", str(tmp_path / "hub.db"))
    monkeypatch.setattr(offline_db, "_offline_pool", None, raising=False)
    monkeypatch.setattr(db_client, "_engine", None)
    monkeypatch.setattr(db_client, "_db_client", None)
    monkeypatch.setattr(connection, "_pool", None)

    def rows(user_id=USER):
        found = db_client.get_db().table("consent_audit").select("*").eq("user_id", user_id)
        return found.execute().data

    return rows


@pytest.fixture
def hub(monkeypatch, ledger):
    """The real heartbeat route behind the pod's own client call."""
    from hushh_mcp.services import owner_direct_widen

    monkeypatch.setenv("HUSSH_POD_MODE", "1")
    monkeypatch.setattr(pod_heartbeat, "personal_agent_enabled", lambda: True)
    monkeypatch.setattr(pod_heartbeat, "_consent_revocations", AsyncMock(return_value=None))
    monkeypatch.setattr(owner_direct_widen, "schedule_widen_if_due", lambda *_a, **_k: None)
    row = {
        "hushh_id": HUSHH_ID,
        "user_id": USER,
        "status": "provisioned",
        "pod_signing_key_id": KEY_ID,
    }
    registry = SimpleNamespace(
        record_heartbeat=AsyncMock(return_value=row), get=AsyncMock(return_value=row)
    )
    state = SimpleNamespace(registry=registry, row=row, trouble="", bodies=[], answers=[])
    state.verify = AsyncMock(return_value=VerifiedPod(HUSHH_ID, key_id=KEY_ID))
    monkeypatch.setattr(pod_heartbeat, "verify_pod_request", state.verify)

    def post(_path, json=None):
        state.bodies.append(json)
        if state.trouble == "down":
            raise ConnectionError("hub down")
        dropped = "ownerReceipts" if state.trouble == "old_hub" else ""
        body = {key: value for key, value in json.items() if key != dropped}
        request = SimpleNamespace(headers={}, json=AsyncMock(return_value=body))
        answer = asyncio.run(
            pod_heartbeat.record_pod_heartbeat(
                request, "Bearer t", registry=registry, admitter=AsyncMock()
            )
        )
        state.answers.append(answer)
        lost = state.trouble == "answer_lost"
        return SimpleNamespace(status_code=200, json=lambda: {} if lost else answer)

    state.client = SimpleNamespace(post=post)
    return state


async def _beat(hub):
    import pod_server

    if psa.active_session_authority() is None:
        await _authority(pod_memory_service._resolve_log())
    return await pod_server._heartbeat_once(hub.client)


FACTS = ("Lives in Pune", "Allergic to nuts")


async def _save_memory(log, *versions, skip=0):
    """Each version an hour after the last. ``skip`` leaves out versions already saved."""
    for hour, facts in enumerate(versions[skip:], start=10 + skip):
        page = None
        if facts is not None:
            page = "<!-- PAGE: memory -->\n# memory.md\n" + "".join(f"- {f}\n" for f in facts)
            page += "\n<!-- PAGE: identity -->\n# identity.md\n\n<!-- PAGE: soul -->\n# soul.md\n"
        assert await write_memory_document(
            log,
            hushh_id=HUSHH_ID,
            owner_user_id=USER,
            markdown=page,
            updated_at=f"2026-12-01T{hour}:00:00Z",
        )


async def _delete_a_memory(log):
    await _save_memory(log, FACTS, FACTS[:1])


def _facts(log):
    return pod_memory_service.build_pod_memory_service(hushh_id=HUSHH_ID, pod_key=DEK, log=log)


async def _delete_a_fact(log, fact):
    from api.routes.one import pod_memory

    async def admitted(*_args, **_kwargs):
        return None

    with pytest.MonkeyPatch.context() as owner:
        owner.setattr(pod_memory, "_admit_owner", admitted)
        return await pod_memory.run_memory_revoke(
            payload=pod_memory.PodMemoryRevokeRequest(memory_ids=[fact]),
            consent_token="t",  # noqa: S106 - synthetic test authority
            memory_service=_facts(log),
        )


async def _stop_a_reply():
    await pod_agent_chat._keep_stop_receipt("cancelled", False)


async def _hang(*_args):
    await asyncio.sleep(5)


async def _finish_saves(*, cancel=False):
    for task in receipts._TASKS if cancel else ():
        task.cancel()
    await asyncio.gather(*receipts._TASKS, return_exceptions=True)


async def _authority(log, state="held"):
    store = pod_authority_store.PodAuthorityStore(log, hushh_id=HUSHH_ID)
    await store.load()
    if store.subject("tdv_mac_1").state == "unknown":
        await store.record_trust(
            {"hushh_id": HUSHH_ID, "subject_id": "tdv_mac_1", "role": "device", "version": 1}
        )
    authority = psa.PodSessionAuthority(
        store=store,
        lease=SimpleNamespace(state=AsyncMock(return_value=state)),
        dek=DEK,
        pod_key_id="podk_c",
        pod_public_key="cHVibGlj",
        environment="dev",
    )
    psa.set_active_session_authority(authority)
    return authority


async def _history(monkeypatch):
    from hushh_mcp.services.consent_center_service import ConsentCenterService

    service = ConsentCenterService()
    # Other History sources, which have no rows here.
    for source in ("_location_buckets_async", "_extra_buckets_async"):
        monkeypatch.setattr(service, source, AsyncMock(return_value={}))
    monkeypatch.setattr(service, "_incoming_connection_request_entries", AsyncMock(return_value=[]))
    return {
        surface: (await service.list_center(USER, actor="investor", surface=surface))["items"]
        for surface in ("pending", "active", "previous")
    }


# -- the whole path ------------------------------------------------------------------------


async def test_three_events_reach_their_own_history_row_once(hub, log, ledger, monkeypatch):
    from hushh_mcp.services.consent_db import ConsentDBService

    assert await _beat(hub)
    # A pod with nothing to report, or an old one, gets the answer it always got.
    assert "ownerReceipts" not in hub.bodies[0]
    assert hub.answers == [{"recorded": True, "status": "provisioned"}]

    await ConsentDBService().insert_event(
        user_id=USER, agent_id="personal_agent", scope="pkm.read", action="POD_ACCESS_DENIED"
    )
    await _delete_a_memory(log)
    for status, uncertain in (
        ("cancelled", True),
        ("cancelled", False),
        ("idle", False),  # nothing ran, so nothing was stopped
        ("settling", False),
    ):
        await pod_agent_chat._keep_stop_receipt(status, uncertain)
    authority = await _authority(log)
    for uncertain in (False, True):  # The second removal finds the device already removed.
        monkeypatch.setattr(pod_subject_work, "end_subject_work", lambda _s, u=uncertain: u)
        await authority.revoke_subject("tdv_mac_1", reason="owner_revoked")
    await _finish_saves()
    _restart(monkeypatch)  # What is saved already is not replaced by what is looked up.
    await _authority(log)
    assert await _beat(hub)
    # Nothing private left the pod: no fact, no device, no chat.
    wire = json.dumps([hub.bodies, ledger()], default=str)
    assert not any(private in wire for private in ("Allergic", "nuts", "tdv_mac_1"))

    history = await _history(monkeypatch)
    assert history["pending"] == history["active"] == []
    rows = {row["status"]: row for row in history["previous"]}
    assert set(rows) == {"pod_access_denied", "device_removed"}
    row = rows["device_removed"]
    assert row["metadata"]["audit_kind"] == "owner_receipt"
    assert sorted((t["status"], t["scope_description"]) for t in row["consent_trails"]) == [
        ("device_removed", "A device's access was removed"),
        ("memory_deleted", "Memory was deleted"),
        ("reply_stopped", "A reply was stopped"),
        ("reply_stopped", "A reply was stopped, but a step may already have finished"),
    ]

    # Stored, so nothing is offered again, not even after a restart reads the durable records.
    for restart in (False, True):
        if restart:
            _restart(monkeypatch)
            await _authority(log)
        assert await _beat(hub)
        assert "ownerReceipts" not in hub.bodies[-1]
    assert len(ledger()) == 5


@pytest.mark.parametrize("trouble", ["down", "old_hub", "answer_lost"])
async def test_a_receipt_outlives_trouble_and_a_restart(hub, log, ledger, monkeypatch, trouble):
    happened = int(time.time() * 1000) - 3 * 86_400_000
    await receipts.keep_receipt(receipts.new_receipt("reply_stopped", at_ms=happened))
    hub.trouble = trouble
    assert await _beat(hub) is (trouble != "down")
    assert len(ledger()) == (1 if trouble == "answer_lost" else 0)
    _restart(monkeypatch)
    hub.trouble = ""
    assert await _beat(hub) and await _beat(hub)
    assert hub.bodies[0]["ownerReceipts"] == hub.bodies[1]["ownerReceipts"]
    assert "ownerReceipts" not in hub.bodies[2]
    assert len(ledger()) == 1
    assert (await _history(monkeypatch))["previous"][0]["issued_at"] == happened


# -- what the hub accepts ------------------------------------------------------------------


@pytest.mark.parametrize(
    "verified, row",
    [
        ({"key_id": ""}, {}),
        ({"key_id": "pods_other"}, {}),
        ({"key_id": KEY_ID, "standby": True}, {}),
        ({"key_id": KEY_ID}, {"status": "disabled"}),
        ({"key_id": KEY_ID}, {"hushh_id": "ha1_new"}),
    ],
    ids=["unsigned", "other_key", "standby", "not_serving", "moved"],
)
async def test_only_the_owners_own_serving_pod_may_report(hub, log, ledger, verified, row):
    hub.verify.return_value = VerifiedPod(HUSHH_ID, **verified)
    hub.registry.get.return_value = {**hub.row, **row}
    await _stop_a_reply()
    assert await _beat(hub)
    assert ledger() == [] and "storedReceipts" not in hub.answers[0]
    assert len(await receipts.waiting_receipts()) == 1  # Kept, not lost.


@pytest.mark.parametrize(
    "bad",
    [
        {"id": "rcp_" + "a" * 31},
        {"id": ["rcp_"]},
        {"event": "CONSENT_GRANTED"},
        {"event": ["reply_stopped"]},
        {"atMs": "9999999999999"},
        {"atMs": 9999999999999.0},
        {"atMs": 1},  # over a year old
    ],
)
async def test_malformed_receipts_write_nothing_and_do_not_block_good_ones(ledger, bad):
    good = receipts.new_receipt("memory_deleted")
    items = ["text", None, {}, {**receipts.new_receipt("reply_stopped"), **bad}, good]
    assert await store_owner_receipts(USER, items) == [good["id"]]
    for payload in (None, "x", good, 7):
        assert await store_owner_receipts(USER, payload) == []
    assert [row["action"] for row in ledger()] == ["MEMORY_DELETED"]


async def test_the_hub_limits_a_pod_and_copies_none_of_its_words(ledger, monkeypatch):
    ahead = int(time.time() * 1000) + 9_000_000
    extra = {"note": "secret", "user_id": "victim", "userId": "victim"}
    many = [{**receipts.new_receipt("reply_stopped", at_ms=ahead), **extra} for _ in range(40)]
    assert len(await store_owner_receipts(USER, many)) == 32
    assert ledger("victim") == [] and "secret" not in json.dumps(ledger(), default=str)
    assert json.loads(ledger()[0]["metadata"])["occurred_at_ms"] < ahead
    # The daily limit: one more fits, the rest wait in the pod, and stored ones still settle.
    monkeypatch.setattr(pod_access_audit, "_MAX_RECEIPTS_PER_DAY", 33)
    again = [many[0], *many[32:]]
    assert await store_owner_receipts(USER, again) == [many[0]["id"], many[32]["id"]]
    assert len(ledger()) == 33


async def test_two_deliveries_at_once_write_one_and_the_other_asks_again(monkeypatch):
    """The answers are PostgreSQL's; the SQL itself does not run here."""
    import db.connection as connection
    from hushh_mcp.services import consent_event_authority
    from hushh_mcp.services.consent_db import ConsentDBService

    pool, insert = MagicMock(), AsyncMock(return_value=9)
    pool.acquire.return_value.__aenter__.return_value = pool
    # Somebody else holds the lock. Then: the lock, today's count, not stored yet, its time.
    pool.fetchval = AsyncMock(side_effect=[False, True, 0, None, 123])
    monkeypatch.setattr(connection, "get_pool", AsyncMock(return_value=pool))
    monkeypatch.setattr(ConsentDBService, "insert_event", insert)
    monkeypatch.setattr(consent_event_authority, "append_event_receipt", AsyncMock())
    item = receipts.new_receipt("reply_stopped")
    assert await store_owner_receipts(USER, [item]) == []
    assert await store_owner_receipts(USER, [item, item]) == [item["id"]]
    assert "pg_try_advisory_xact_lock" in pool.fetchval.await_args_list[0].args[0]
    # Checked and written in the transaction that holds the lock.
    assert pool.transaction.call_count == 2
    assert insert.await_count == 1 and insert.await_args.kwargs["connection"] is pool


async def test_a_ledger_failure_or_a_slow_ledger_never_fails_the_beat(hub, log, monkeypatch):
    await _stop_a_reply()
    monkeypatch.setattr(pod_heartbeat, "_RECEIPTS_SECONDS", 0.02)
    for trouble in (RuntimeError("db"), _hang):
        monkeypatch.setattr(
            pod_access_audit, "store_owner_receipts", AsyncMock(side_effect=trouble)
        )
        assert await _beat(hub)
        assert hub.answers[-1] == {"recorded": True, "status": "provisioned"}
    assert len(await receipts.waiting_receipts()) == 1


async def test_a_receipt_never_rings_a_notification(monkeypatch):
    from api import consent_listener

    sent = AsyncMock()
    for name in (
        "_push_to_developer_consent_queues",
        "_push_to_consent_queue",
        "_send_fcm_for_user",
        "_information_requester_doorbell",
    ):
        monkeypatch.setattr(consent_listener, name, sent)
    for action in pod_access_audit.OWNER_RECEIPT_ACTIONS:
        await consent_listener._handle_notify(
            json.dumps({"user_id": USER, "action": action, "scope": "private_agent.memory"})
        )
    assert sent.await_count == 0


# -- when the pod writes one ---------------------------------------------------------------


@pytest.mark.parametrize(
    "before, after, deleted",
    [
        (FACTS, FACTS[:1], True),
        (FACTS, (), True),
        (("Likes tea", "Mother likes tea"), ("Mother likes tea",), True),
        (("Lives in Denver", "Sister lives in Denver"), ("Sister lives in Denver",), True),
        (("Likes tea", "Likes tea every morning"), ("Likes tea every morning",), True),
        # Corrected, reworded, split, merged or repeated: nothing is surely gone.
        (("Has 2 kids", "Runs 3 miles daily"), ("Has 3 kids", "Runs 3 miles daily"), False),
        (
            ("Lives in Boston", "Sister lives in Denver"),
            ("Lives in Denver", "Sister lives in Denver"),
            False,
        ),
        (("Works at Acme",), ("Joined Globex in May 2026",), False),
        (("Has a dog named Rex", "Rex is a labrador"), ("Has a labrador named Rex",), False),
        (("Never eats meat",), ("Eats meat",), False),
        (("Isst kein Fleisch",), ("Isst Fleisch",), False),
        (("Likes tea and lives in Pune",), ("Likes tea", "Lives in Pune"), False),
        (("Has a dog named Rex",), ("Has a dog, Rex",), False),
        (("Likes tea and coffee", "Likes coffee and tea"), ("Likes tea and coffee",), False),
        (FACTS, (*FACTS, "Has a dog"), False),
        (FACTS, None, False),  # the app could not send its page
        # The accepted cost: a real deletion saved with a new or changed line.
        (FACTS, ("Lives in Pune", "Has a dog"), False),
        (("Likes tea, coffee and milk",), ("Likes tea and coffee",), False),
    ],
)
async def test_only_a_sure_deletion_leaves_a_memory_receipt(log, before, after, deleted):
    await _save_memory(log, before, after)
    found = [receipt["event"] for receipt in await receipts.waiting_receipts()]
    assert found == ["memory_deleted"] * deleted


@pytest.mark.parametrize("lost", ["memory", "memory_saved_again", "device"])
async def test_a_kill_right_after_the_event_does_not_lose_its_receipt(log, monkeypatch, lost):
    with monkeypatch.context() as killed:
        killed.setattr(receipts, "_save", AsyncMock(side_effect=OSError("killed")))
        killed.setattr(pod_subject_work, "end_subject_work", lambda _subject: False)
        if lost == "device":
            await (await _authority(log)).revoke_subject("tdv_mac_1", reason="owner_revoked")
        else:
            await _delete_a_memory(log)
        await _finish_saves()
    (kept,) = receipts._UNSAVED.values()
    _restart(monkeypatch)
    authority = await _authority(log)
    if lost == "device":
        await authority.revoke_subject("tdv_mac_1", reason="owner_revoked")
    if lost == "memory_saved_again":
        # The app's retry alone brings it back, before anything reads the durable record.
        monkeypatch.setattr(receipts, "_restart_checked", True)
        for _ in range(2):
            await _save_memory(log, None, FACTS[:1], skip=1)
            await _finish_saves()
    # What the device was running then is not known any more, so the receipt says so.
    unknown = {"stepMayHaveFinished": True} if lost == "device" else {}
    assert await receipts.waiting_receipts() == [{**kept, **unknown}]


@pytest.mark.parametrize("unseen", [False, True])
async def test_a_deleted_fact_leaves_one_receipt_through_a_kill_and_retries(
    hub, log, ledger, monkeypatch, unseen
):
    fact = await _facts(log).remember("Allergic to nuts")
    with monkeypatch.context() as killed:
        killed.setattr(receipts, "_save", AsyncMock(side_effect=OSError("killed")))
        if unseen:
            # The record lands, but the pod never hears so, and the app asks again.
            append = log.append

            async def lost(kind, payload):
                killed.setattr(log, "append", append)
                await append(kind, payload)
                raise OSError("no answer")

            killed.setattr(log, "append", lost)
            with pytest.raises(OSError):
                await _delete_a_fact(log, fact)
        else:
            assert (await _delete_a_fact(log, fact))["revoked"] == 1
        await _finish_saves()
    _restart(monkeypatch)
    for _ in range(2):  # Nothing is left to delete, so the retries leave no receipt.
        assert (await _delete_a_fact(log, fact))["revoked"] == 0
    assert receipts._UNSAVED == {}
    assert await _beat(hub) and await _beat(hub)
    assert [row["action"] for row in ledger()] == ["MEMORY_DELETED"]
    _restart(monkeypatch)
    assert await _beat(hub)
    assert "ownerReceipts" not in hub.bodies[-1] and len(ledger()) == 1


async def test_the_same_deletion_asked_twice_in_one_process_leaves_one_receipt(log, monkeypatch):
    fact = await _facts(log).remember("Allergic to nuts")
    append = log.append

    async def lost(kind, payload):
        monkeypatch.setattr(log, "append", append)
        await append(kind, payload)
        raise OSError("no answer")

    # Both read the fact as live, as two requests at once do.
    first, second = _facts(log), _facts(log)
    await first.fact_index()
    await second.fact_index()
    monkeypatch.setattr(log, "append", lost)
    with pytest.raises(OSError):
        await first.revoke([fact])
    assert await first.revoke([fact]) == await second.revoke([fact]) == 1
    await _finish_saves()
    assert [r["event"] for r in await receipts.waiting_receipts()] == ["memory_deleted"]


@pytest.mark.parametrize("what", ["fact", "device"])
async def test_every_receipt_lost_to_a_kill_is_found_not_only_one_beats_worth(
    hub, log, ledger, monkeypatch, what
):
    total = receipts.MAX_RECEIPTS_PER_BEAT + 1
    with monkeypatch.context() as killed:
        killed.setattr(receipts, "_save", AsyncMock(side_effect=OSError("killed")))
        if what == "fact":
            service = _facts(log)
            for number in range(total):
                await service.revoke([await service.remember(f"Fact number {number}")])
        else:
            authority = await _authority(log)
            for number in range(total):
                device = {"hushh_id": HUSHH_ID, "subject_id": f"tdv_{number}", "role": "device"}
                await authority.store.record_trust({**device, "version": 1})
                await authority.revoke_subject(f"tdv_{number}", reason="owner_revoked")
        await _finish_saves()
    _restart(monkeypatch)
    sent = []
    for _ in range(3):
        assert await _beat(hub)
        sent.append(len(hub.bodies[-1].get("ownerReceipts", [])))
    assert sent == [total - 1, 1, 0] and len(ledger()) == total
    _restart(monkeypatch)
    assert await _beat(hub)
    assert "ownerReceipts" not in hub.bodies[-1] and len(ledger()) == total


async def test_recovered_receipts_never_push_out_a_newer_one(log):
    await receipts.keep_receipt(receipts.new_receipt("reply_stopped"))
    for number in range(receipts._MAX_KEPT):
        old = receipts.new_receipt("memory_deleted", at_ms=number + 1)
        receipts._UNSAVED[old["id"]] = old
    offered = await receipts.waiting_receipts()
    assert len(offered) == receipts.MAX_RECEIPTS_PER_BEAT
    assert offered[-1]["event"] == "reply_stopped"


async def test_the_agents_own_tidying_leaves_no_receipt(log):
    service = _facts(log)
    fact = await service.remember("Likes tea")
    await service.revoke([fact], reason_code="review_forget", requested_by="memory_review")
    assert await receipts.waiting_receipts() == []


async def test_only_a_device_that_had_access_leaves_a_receipt(log, monkeypatch):
    authority = await _authority(log)
    blocked = await authority.revoke_subject("tdv_never_seen", at_version=3, reason="owner_revoked")
    assert blocked.receipt_id == "" and not authority.is_trusted("tdv_never_seen")
    assert await receipts.waiting_receipts() == []
    await authority.revoke_subject("tdv_mac_1", reason="owner_revoked")
    await _finish_saves()
    _restart(monkeypatch)
    reloaded = await _authority(log)
    assert reloaded.store.subject("tdv_never_seen").state == "tombstoned"
    assert [r["event"] for r in await receipts.waiting_receipts()] == ["device_removed"]


@pytest.mark.parametrize("state", ["fenced", "uncertain", "none", "erased", "storage_down"])
async def test_a_pod_that_may_not_report_sends_no_receipt(hub, log, monkeypatch, state):
    import pod_server

    monkeypatch.setattr(pod_server, "schedule_fenced_pod_retirement", lambda _reason: None)
    monkeypatch.setattr(pod_server, "_APPLIED_TOMBSTONES", ["intent-1"])
    await receipts.keep_receipt(receipts.new_receipt("reply_stopped"))  # queued
    unsaved = receipts.new_receipt("reply_stopped")
    receipts._UNSAVED[unsaved["id"]] = unsaved
    if state == "none":
        await pod_server._heartbeat_once(hub.client)
    else:
        await _authority(log, state if state in ("fenced", "uncertain") else "held")
        if state == "erased":
            await log.fence_for_erasure(owner_id=HUSHH_ID, attempt_id="attempt-1")
        if state == "storage_down":
            down = AsyncMock(side_effect=OSError("down"))
            monkeypatch.setattr(log.object_store, "get_with_generation", down)
        assert await _beat(hub)
    (body,) = hub.bodies
    assert "ownerReceipts" not in body
    assert body["appliedTombstones"] == ["intent-1"]  # Revocations still go through.
    assert (receipts._UNSAVED == {}) is (state == "erased")


@pytest.mark.parametrize("state", ["held", "fenced", "uncertain"])
@pytest.mark.parametrize("when", ["finding", "sending"])
async def test_a_pod_replaced_during_a_beat_neither_sends_nor_settles(
    hub, log, monkeypatch, ledger, when, state
):
    import pod_server

    retired = []
    monkeypatch.setattr(pod_server, "schedule_fenced_pod_retirement", retired.append)
    await receipts.keep_receipt(receipts.new_receipt("reply_stopped"))
    # The real lease, which remembers its last answer for a while.
    storage = AsyncMock(return_value=(b"", 1))
    authority = await _authority(log)
    authority._lease = pod_authority_store.IncarnationLease(
        SimpleNamespace(get_with_generation=storage),
        pod_authority_store.Incarnation(
            epoch=1, generation=1, instance_id="pod-1", claimed_at_ms=1
        ),
    )

    def replace():
        if state == "fenced":
            storage.return_value = (b"", 2)
        if state == "uncertain":
            storage.side_effect = OSError("down")

    find, post, settled = pod_server.waiting_receipts, hub.client.post, []

    async def finding():
        found = await find()
        if when == "finding":
            replace()
        return found

    def sending(path, json=None):
        answer = post(path, json=json)
        if when == "sending":
            replace()
        return answer

    async def settling(ids):
        settled.append(ids)
        await receipts.receipts_stored(ids)

    monkeypatch.setattr(pod_server, "waiting_receipts", finding)
    monkeypatch.setattr(pod_server, "receipts_stored", settling)
    hub.client.post = sending
    assert await _beat(hub)
    (body,) = hub.bodies
    held = state == "held"
    assert ("ownerReceipts" in body) is (held or when == "sending")
    assert len(settled) == held
    assert len(await receipts.waiting_receipts()) == (not held)
    assert retired == (["heartbeat_fenced"] if state == "fenced" else [])


@pytest.mark.parametrize("cancelled", [False, True])
async def test_a_devices_links_close_before_its_receipt_is_saved(log, monkeypatch, cancelled):
    from api.routes.one import pod_session
    from hushh_mcp.services.puppy_broker import BROKER

    authority, close = await _authority(log), AsyncMock()
    monkeypatch.setattr(authority, "require_held", AsyncMock())
    monkeypatch.setattr(pod_session, "verified_session", lambda *_a, **_k: (authority, {}))
    monkeypatch.setattr(receipts, "_save", _hang)

    def end_work(_subject):
        if cancelled:
            # The client goes away here: the next wait in this request is the last.
            asyncio.current_task().cancel()
        return False

    monkeypatch.setattr(BROKER, "close_subject", close)
    monkeypatch.setattr(pod_subject_work, "end_subject_work", end_work)
    body = pod_session.RevokeRequest(subjectId="tdv_mac_1", reason="owner_revoked")
    request = asyncio.create_task(pod_session.pod_session_revoke(body, "Bearer t"))
    await asyncio.wait({request}, timeout=0.5)
    assert request.done() and close.call_args.args == ("tdv_mac_1",)
    assert len(receipts._UNSAVED) == 1
    await _finish_saves(cancel=True)


async def test_slow_storage_and_strange_answers_hold_up_and_settle_nothing(log, monkeypatch):
    monkeypatch.setattr(receipts, "_BEAT_WAIT_SECONDS", 0.05)
    with monkeypatch.context() as slow:
        slow.setattr(receipts, "_save", _hang)
        # Not at all: the route still has to stop summaries of the deleted memory.
        await asyncio.wait_for(_delete_a_memory(log), 0.5)
        slow.setattr(receipts, "_ACTION_WAIT_SECONDS", 0.02)
        await asyncio.wait_for(_stop_a_reply(), 0.5)
        await _finish_saves(cancel=True)
        assert await receipts.waiting_receipts() == []  # This beat could not check them.
    assert len(await receipts.waiting_receipts()) == 2  # The next one offers them.
    for answer in (None, "x", {}, [], ["rcp_other"], [None, 3], [{}]):
        await receipts.receipts_stored(answer)
    assert len(await receipts.waiting_receipts()) == 2


async def test_receipts_the_hub_never_takes_do_not_hold_back_the_others(hub, log, ledger):
    expired = int(time.time() * 1000) - 400 * 86_400_000
    for _ in range(40):
        await receipts.keep_receipt(receipts.new_receipt("reply_stopped", at_ms=expired))
    await _stop_a_reply()
    assert await _beat(hub)
    assert len(ledger()) == 1 and len(hub.bodies[0]["ownerReceipts"]) == 32


async def test_two_writers_keep_both_and_an_erase_keeps_none(log, monkeypatch):
    from hushh_mcp.services.pod_crypto_erase import ERASED_PROJECTION, _close_fences

    store, put = log.object_store, log.object_store.put_if_generation
    other = log._seal({"kind": receipts._KIND, "waiting": [receipts.new_receipt("reply_stopped")]})

    async def other_first(key, data, generation):
        monkeypatch.setattr(store, "put_if_generation", put)
        assert await put(key, other, generation) is not None
        return await put(key, data, generation)

    monkeypatch.setattr(store, "put_if_generation", other_first)
    await _stop_a_reply()
    assert len(await receipts.waiting_receipts()) == 2

    await log.fence_for_erasure(owner_id=HUSHH_ID, attempt_id="attempt-1")
    await _close_fences(store)
    await _stop_a_reply()
    assert await store.get(receipts.OWNER_RECEIPTS_KEY) == ERASED_PROJECTION
