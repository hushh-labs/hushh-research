"""One count per person for every server, and never a request that was not counted."""

from __future__ import annotations

import os
import subprocess
import sys
import textwrap
import uuid
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException

from api.middlewares import rate_limit
from api.middlewares.rate_limit import RateLimits, admit_chat_turn, limiter
from hushh_mcp.services import request_budget
from hushh_mcp.services.request_budget import BudgetUnavailable, within_budget
from tests.helpers.shared_counts import SharedCounts

ROOT = Path(__file__).resolve().parents[1]


@pytest.fixture
def counts(monkeypatch):
    monkeypatch.setattr(limiter, "enabled", True)
    limiter.reset()
    yield SharedCounts(monkeypatch)
    limiter.reset()


async def test_the_hub_counts_in_the_shared_table_and_never_in_memory(monkeypatch, counts):
    def memory(**_):
        raise AssertionError("The hub counted in one server's memory.")

    monkeypatch.setattr(rate_limit, "consume_shared_rate_limit_budget", memory)
    assert [await within_budget("ana", "t", limit="2/minute") for _ in range(3)] == [
        True,
        True,
        False,
    ]
    # Another person and another kind of work have their own count.
    assert await within_budget("bo", "t", limit="2/minute")
    assert await within_budget("ana", "other", limit="2/minute")
    # No raw name of a person or a chat is a key.
    assert not any("ana" in bucket for bucket in counts.used)


async def test_a_request_that_cannot_be_counted_never_runs(monkeypatch, counts):
    counts.down = True
    with pytest.raises(BudgetUnavailable):
        await within_budget("ana", "t", limit="2/minute")
    counts.down, counts.forgets = False, True
    with pytest.raises(BudgetUnavailable):
        await within_budget("ana", "t", limit="2/minute", chat="c", chat_limit="2/minute")
    # A database that hangs is given up on, and nobody else on this server waits for it.
    counts.slow = 0.5
    monkeypatch.setattr(request_budget, "_SECONDS", 0.05)
    with pytest.raises(BudgetUnavailable):
        await within_budget("ana", "t", limit="2/minute")


async def test_a_private_agent_counts_for_itself_and_asks_no_database(monkeypatch, counts):
    monkeypatch.setattr(request_budget, "pod_mode", lambda: True)
    counts.down = True
    ask = {"limit": "3/minute", "chat_limit": "2/minute"}
    first = [await within_budget("ana", "t", chat="one", **ask) for _ in range(3)]
    assert first == [True, True, False]
    # The refused one counted for the person too, as it does in the shared table.
    assert not await within_budget("ana", "t", chat="two", **ask)


async def test_only_a_minute_can_be_shared(counts):
    with pytest.raises(ValueError):
        await within_budget("ana", "t", limit="60/day")
    assert not counts.used


async def test_chat_turns_stop_a_looping_client_in_one_chat_and_across_chats(counts):
    one_chat = int(RateLimits.CHAT_TURN_ONE_CHAT.split("/")[0])
    person = int(RateLimits.CHAT_TURN.split("/")[0])
    for _ in range(one_chat):
        await admit_chat_turn("ana", "c1")
    with pytest.raises(HTTPException) as refused:
        await admit_chat_turn("ana", "c1")
    assert refused.value.status_code == 429 and refused.value.headers["Retry-After"] == "60"
    for turn in range(person - one_chat - 1):
        await admit_chat_turn("ana", f"other-{turn}")
    with pytest.raises(HTTPException) as refused:
        await admit_chat_turn("ana", "one-more")
    assert refused.value.detail["code"] == "CHAT_RATE_LIMITED"
    await admit_chat_turn("bo", "c1")
    counts.down = True
    with pytest.raises(HTTPException) as refused:
        await admit_chat_turn("bo", "c1")
    assert (refused.value.status_code, refused.value.detail["code"]) == (503, "CHAT_UNAVAILABLE")


async def test_both_chat_routes_count_before_anything_else_runs(monkeypatch, counts):
    from ag_ui.core import RunAgentInput
    from starlette.requests import Request

    from api.routes.one import agent_chat, pod_agent_chat

    counts.down = True
    with pytest.raises(HTTPException) as refused:
        await pod_agent_chat.chat(SimpleNamespace(thread_id="c1"), SimpleNamespace(owner="ana"))
    assert refused.value.detail["code"] == "CHAT_UNAVAILABLE"

    signed_in = AsyncMock(return_value=("", "", None, "ana"))
    monkeypatch.setattr(agent_chat, "_resolve_turn_credentials", signed_in)
    monkeypatch.setattr(agent_chat, "admit_hub_content", AsyncMock())
    turn = RunAgentInput(
        thread_id="c1", run_id="r", state={}, messages=[], tools=[], context=[], forwarded_props={}
    )
    with pytest.raises(HTTPException) as refused:
        await agent_chat._extract_state(Request({"type": "http", "headers": []}), turn)
    assert refused.value.detail["code"] == "CHAT_UNAVAILABLE"


SERVER = """
    import asyncio, os, sys
    from types import SimpleNamespace
    from sqlalchemy import create_engine, text
    import db.db_client as client
    from api.middlewares.rate_limit import limiter
    from hushh_mcp.services.request_budget import within_budget

    engine = create_engine(os.environ["BUDGET_DB"], pool_size=8)

    def execute_raw(sql, params):
        with engine.begin() as conn:
            return SimpleNamespace(data=[dict(r._mapping) for r in conn.execute(text(sql), params)])

    client.get_db = lambda: SimpleNamespace(execute_raw=execute_raw)
    limiter.enabled = True

    async def main():
        await asyncio.to_thread(execute_raw, "SELECT 1", {})
        print("ready", flush=True)
        sys.stdin.readline()
        asked = [
            within_budget("ana", "t", limit="40/minute", chat="c", chat_limit="25/minute")
            for _ in range(30)
        ]
        print(sum(await asyncio.gather(*asked)), flush=True)

    asyncio.run(main())
"""


def test_two_servers_share_one_count():
    """Two separate processes ask at the same moment, 60 times for a chat that may ask 25."""
    source = os.getenv("ONE_COMMAND_TEST_DATABASE_URL")
    if not source:
        pytest.skip("requires disposable PostgreSQL via ONE_COMMAND_TEST_DATABASE_URL")
    from sqlalchemy import create_engine, text

    schema = f"budget_{uuid.uuid4().hex}"
    engine = create_engine(source)
    ddl = (ROOT / "db/migrations/505_connection_request_budgets.sql").read_text(encoding="utf-8")
    table = ddl.split("-- Refuse late counter writes")[0]
    join = "&" if "?" in source else "?"
    env = {
        **os.environ,
        "PYTHONPATH": str(ROOT),
        "BUDGET_DB": f"{source}{join}options=-csearch_path%3D{schema}",
    }
    env.pop("POD_MODE", None)
    servers = []
    try:
        with engine.begin() as conn:
            conn.execute(text(f"CREATE SCHEMA {schema}"))
            conn.execute(text(f"SET search_path TO {schema}"))
            conn.exec_driver_sql(table)
        for _ in range(2):
            servers.append(
                subprocess.Popen(  # noqa: S603 - this interpreter, a fixed script
                    [sys.executable, "-c", textwrap.dedent(SERVER)],
                    cwd=ROOT,
                    env=env,
                    stdin=subprocess.PIPE,
                    stdout=subprocess.PIPE,
                    text=True,
                )
            )
        for server in servers:
            assert server.stdout.readline().strip() == "ready"
        # Both servers must ask within one minute of the database's clock.
        with engine.begin() as conn:
            left = conn.execute(text("SELECT 60 - extract(second FROM clock_timestamp())"))
            seconds_left = float(left.scalar_one())
            if seconds_left < 10:
                conn.execute(text("SELECT pg_sleep(:wait)"), {"wait": seconds_left + 0.2})
        for server in servers:
            server.stdin.write("go\n")
            server.stdin.flush()
        allowed = [int(server.stdout.readline()) for server in servers]
        assert sum(allowed) == 25, allowed
        with engine.begin() as conn:
            used = conn.execute(
                text(f"SELECT used FROM {schema}.connection_request_budgets ORDER BY used")  # noqa: S608
            ).scalars()
            assert list(used) == [60, 60]
    finally:
        for server in servers:
            server.kill()
            server.wait()
        with engine.begin() as conn:
            conn.execute(text(f"DROP SCHEMA IF EXISTS {schema} CASCADE"))
        engine.dispose()
