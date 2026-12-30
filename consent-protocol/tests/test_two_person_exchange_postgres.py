"""Information exchange between two connected people, on real PostgreSQL.

There are no roles: the same steps run whatever each person's memory holds.
"""

from __future__ import annotations

from itertools import permutations
from unittest.mock import patch

import pytest
import pytest_asyncio

from tests.pkm_conformance import postgres_harness
from tests.pkm_conformance.postgres_harness import TempPostgres, find_pg_bin
from tests.two_person_exchange_support import FIRST, MEMORIES, SECOND, open_exchange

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
        for item in items:
            assert (await exchange.allow(owner, item["requestId"])).status_code == 200
        shared = await exchange.read(asker, bundle)
        assert sorted(map(str, shared)) == sorted(str(fact["value"]) for fact in facts)
        opened[asker] = (bundle, items)
    bundle, items = opened[FIRST]
    for item in items:
        assert (await exchange.stop(SECOND, item["requestId"])).status_code == 200
    assert await exchange.read(FIRST, bundle) == []
    assert len(await exchange.read(SECOND, opened[SECOND][0])) == len(opened[SECOND][1])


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
        assert (await exchange.send_approval(SECOND, body)).status_code == 404
        assert await exchange.read(FIRST, bundle) == []


async def test_only_the_person_who_asked_can_open_and_nothing_opens_after_the_end(exchange):
    # Guards: a copied link is useless to anyone else, and the end time is enforced by the server.
    bundle, request_id, fact = await _ask_one(exchange, hours=1)
    assert (await exchange.allow(SECOND, request_id)).status_code == 200
    assert await exchange.read(FIRST, bundle) == [fact["value"]]
    for other in (SECOND, "exchange-stranger"):
        assert (await exchange.open(other, bundle)).status_code == 404
    await exchange.pool.execute(
        "UPDATE consent_audit SET expires_at=issued_at WHERE request_id=$1", request_id
    )
    await exchange.pool.execute("UPDATE consent_exports SET expires_at=now()")
    assert await exchange.read(FIRST, bundle) == []


async def test_the_same_request_sent_twice_is_one_request(exchange):
    # Guards: a retry after a lost reply never asks the owner twice.
    key = "exchange-retry-0001"
    first, first_request, _ = await _ask_one(exchange, key=key)
    again, again_request, _ = await _ask_one(exchange, key=key)
    assert (first, first_request) == (again, again_request)
    assert await exchange.actions(first_request) == ["REQUESTED"]
