"""Information exchange between two connected people, on real PostgreSQL.

There are no roles: the same steps run whatever each person's memory holds.
"""

from __future__ import annotations

import asyncio
from itertools import permutations
from types import SimpleNamespace
from unittest.mock import patch

import pytest
import pytest_asyncio

from api.routes import consent
from tests.pkm_conformance import postgres_harness
from tests.pkm_conformance.postgres_harness import TempPostgres, find_pg_bin
from tests.two_person_exchange_support import FIRST, HOUR_MS, MEMORIES, SECOND, open_exchange

pytestmark = pytest.mark.skipif(find_pg_bin() is None, reason="local PostgreSQL unavailable")


@pytest.fixture(scope="module")
def server():
    running = TempPostgres()
    try:
        with patch.object(postgres_harness, "MIGRATIONS", []):
            running.start()
        yield running
    finally:
        running.stop()


@pytest_asyncio.fixture
async def exchange(server, monkeypatch, request):
    memories = getattr(request, "param", ("investor", "lawyer"))
    async for ready in open_exchange(server, monkeypatch, memories):
        yield ready


async def _ask_one(exchange, **options):
    fact = exchange.people[SECOND].memory["facts"][0]
    asked = await exchange.ask(FIRST, SECOND, [fact["ref"]], **options)
    assert asked.status_code == 200, asked.text
    body = asked.json()
    return body["bundleId"], body["items"][0]["requestId"], fact


@pytest.mark.parametrize("exchange", list(permutations(MEMORIES, 2)), indirect=True)
async def test_any_two_memories_exchange_both_ways_and_a_stop_ends_only_one(exchange):
    # Guards: the same consent path works whoever asks, and a stop ends exactly that access.
    opened = {}
    for asker, owner in ((FIRST, SECOND), (SECOND, FIRST)):
        facts = exchange.people[owner].memory["facts"]
        asked = await exchange.ask(asker, owner, [fact["ref"] for fact in facts])
        assert asked.status_code == 200, asked.text
        bundle, items = asked.json()["bundleId"], asked.json()["items"]
        assert await exchange.read(asker, bundle) == []
        for index, item in enumerate(items):
            assert (await exchange.allow(owner, item["requestId"])).status_code == 200
            if index == 0:
                allowed = next(f for f in facts if f["ref"] == item["scopeRef"])
                assert await exchange.read(asker, bundle) == [allowed["value"]]
        shared = await exchange.read(asker, bundle)
        assert sorted(map(str, shared)) == sorted(str(fact["value"]) for fact in facts)
        opened[asker] = (bundle, items)
    bundle, items = opened[FIRST]
    for item in items:
        assert (await exchange.stop(SECOND, item["requestId"])).status_code == 200
    assert await exchange.read(FIRST, bundle) == []
    assert len(await exchange.read(SECOND, opened[SECOND][0])) == len(opened[SECOND][1])


async def test_asking_again_for_something_already_shared_opens_the_new_request(exchange):
    # Guards: an allowed request always opens; "granted" never means an empty result.
    first, first_request, fact = await _ask_one(exchange)
    original = await exchange.allow(SECOND, first_request)
    assert original.status_code == 200
    assert await exchange.read(FIRST, first) == [fact["value"]]
    second, second_request, _ = await _ask_one(exchange, hours=72)
    renewed = await exchange.allow(SECOND, second_request)
    assert renewed.status_code == 200
    assert renewed.json()["expires_at"] >= original.json()["expires_at"] + 48 * HOUR_MS
    assert await exchange.status(FIRST, first) == "revoked"
    replaced = (await exchange.open(FIRST, first)).json()
    assert replaced["exports"] == []
    assert replaced["reason"] == "A newer request replaced this one."
    assert await exchange.pool.fetchval("SELECT count(*) FROM consent_exports") == 1
    assert await exchange.status(FIRST, second) == "granted"
    assert await exchange.read(FIRST, second) == [fact["value"]]


@pytest.mark.parametrize("close", ["withdraw", "decline"])
async def test_an_approval_that_lands_after_closure_gives_no_access(exchange, monkeypatch, close):
    # Guards: a declined or withdrawn request can never turn into live access.
    bundle, request_id, _ = await _ask_one(exchange)
    body = await exchange.approval(SECOND, request_id)
    check = consent.paid_owner_approval
    checked, closed = asyncio.Event(), asyncio.Event()

    async def continue_after_closure(*args, **kwargs):
        checked.set()
        await asyncio.wait_for(closed.wait(), 20)
        return await check(*args, **kwargs)

    monkeypatch.setattr(consent, "paid_owner_approval", continue_after_closure)
    approving = asyncio.create_task(exchange.send_approval(SECOND, body))
    try:
        await asyncio.wait_for(checked.wait(), 20)
        answer = (
            await exchange.withdraw(FIRST, bundle)
            if close == "withdraw"
            else await exchange.decline(SECOND, request_id)
        )
    finally:
        closed.set()
        refused = await approving
    assert answer.status_code == 200
    assert refused.status_code == 409
    assert "CONSENT_GRANTED" not in await exchange.actions(request_id)
    assert await exchange.read(FIRST, bundle) == []
    assert await exchange.pool.fetchval("SELECT count(*) FROM consent_exports") == 0


async def test_two_devices_allowing_at_once_leave_one_approval(exchange, monkeypatch):
    # Guards: one request yields one approval, and one stop ends all of it.
    bundle, request_id, fact = await _ask_one(exchange)
    bodies = [await exchange.approval(SECOND, request_id) for _ in range(2)]
    check, both = consent.paid_owner_approval, asyncio.Barrier(2)

    async def continue_together(*args, **kwargs):
        await asyncio.wait_for(both.wait(), 20)
        return await check(*args, **kwargs)

    monkeypatch.setattr(consent, "paid_owner_approval", continue_together)
    answers = await asyncio.gather(*(exchange.send_approval(SECOND, body) for body in bodies))
    assert sorted(answer.status_code for answer in answers) == [200, 409]
    assert (await exchange.actions(request_id)).count("CONSENT_GRANTED") == 1
    assert await exchange.pool.fetchval("SELECT count(*) FROM consent_exports") == 1
    assert await exchange.read(FIRST, bundle) == [fact["value"]]
    assert (await exchange.stop(SECOND, request_id)).status_code == 200
    assert await exchange.read(FIRST, bundle) == []
    assert await exchange.pool.fetchval("SELECT count(*) FROM consent_exports") == 0


async def test_declined_or_withdrawn_requests_cannot_be_allowed_later(exchange):
    # Guards: an answered request is closed for good, on every device.
    for close in ("decline", "withdraw"):
        bundle, request_id, _ = await _ask_one(exchange)
        body = await exchange.approval(SECOND, request_id)
        closed = (
            await exchange.decline(SECOND, request_id)
            if close == "decline"
            else await exchange.withdraw(FIRST, bundle)
        )
        assert closed.status_code == 200, closed.text
        assert (await exchange.send_approval(SECOND, body)).status_code == 409
        assert await exchange.read(FIRST, bundle) == []


async def test_only_the_person_who_asked_can_open_and_nothing_opens_after_the_end(
    exchange, monkeypatch
):
    # Guards: person shares require the requester and must still be live at delivery.
    from hushh_mcp.services import information_request_service
    from hushh_mcp.services.consent_db import ConsentDBService

    bundle, request_id, fact = await _ask_one(exchange, hours=1)
    approved = await exchange.allow(SECOND, request_id)
    assert approved.status_code == 200
    assert await exchange.read(FIRST, bundle) == [fact["value"]]
    for other in (SECOND, "exchange-stranger"):
        assert (await exchange.open(other, bundle)).status_code == 404
    copied = await exchange.client.get(
        "/api/consent/data",
        headers={"Authorization": "Bearer " + approved.json()["consent_token"]},
    )
    assert copied.status_code == 403
    assert "encrypted_data" not in copied.json()

    fetch = ConsentDBService.get_consent_export
    deadline = (approved.json()["expires_at"] + 1) / 1000
    with monkeypatch.context() as clock:

        async def finish_at_deadline(self, token):
            package = await fetch(self, token)
            assert package
            clock.setattr(
                information_request_service, "time", SimpleNamespace(time=lambda: deadline)
            )
            return package

        clock.setattr(ConsentDBService, "get_consent_export", finish_at_deadline)
        assert await exchange.read(FIRST, bundle) == []

    await exchange.pool.execute(
        "UPDATE consent_audit SET expires_at=issued_at WHERE request_id=$1", request_id
    )
    await exchange.pool.execute("UPDATE consent_exports SET expires_at=now()")
    assert await exchange.read(FIRST, bundle) == []


async def test_the_same_request_sent_twice_is_one_request(exchange):
    # Guards: a retry after a lost reply never asks the owner twice.
    key = "exchange-retry-0001"
    fact, extra = exchange.people[SECOND].memory["facts"]
    unknown = await exchange.ask(FIRST, SECOND, [fact["ref"], "psr_unknown"])
    assert unknown.status_code == 400
    assert await exchange.pool.fetchval("SELECT count(*) FROM consent_audit") == 0
    first, again = await asyncio.gather(_ask_one(exchange, key=key), _ask_one(exchange, key=key))
    assert first == again == await _ask_one(exchange, key=key)
    _, request_id, _ = first
    broader = await exchange.ask(FIRST, SECOND, [fact["ref"], extra["ref"]], key=key)
    assert broader.status_code == 409
    assert await exchange.actions(request_id) == ["REQUESTED"]
    assert await exchange.pool.fetchval("SELECT count(*) FROM one_information_request_items") == 1
