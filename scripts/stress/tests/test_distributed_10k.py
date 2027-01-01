# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Exercise the distributed barrier, leases and scorecards without cloud access."""

import asyncio
import json
from contextlib import nullcontext
from datetime import timedelta
from types import SimpleNamespace

import pytest

from scripts.stress import run_distributed_10k as load
from scripts.stress.run_stress_suite import TurnOutcome


def test_distributed_qualification(monkeypatch):
    args = SimpleNamespace(
        project="hussh-stress-test",
        region="us-central1",
        budget_cap_usd=500,
        duration=600,
        observe_seconds=0,
    )
    monkeypatch.setenv("CLOUD_RUN_EXECUTION", "run-1")
    monkeypatch.setenv("CLOUD_RUN_TASK_COUNT", "10")
    monkeypatch.setenv("CLOUD_RUN_TASK_ATTEMPT", "0")
    monkeypatch.setenv("PGPASSWORD", "fixture")
    files, leases, turns = {}, set(), set()

    class Blob:
        def __init__(self, key):
            self.key = key

        def upload_from_string(self, data, **kw):
            assert kw["if_generation_match"] == 0 and self.key not in files
            files[self.key] = data

        def exists(self, **kw):
            return self.key in files

        def download_as_bytes(self, **kw):
            return files[self.key].encode()

    class Pool:
        def __init__(self, **kw):
            assert (
                kw["host"] == "/cloudsql/hussh-stress-test:us-central1:hussh-stress-pg"
            )

        def acquire(self):
            return nullcontext(self)

        def transaction(self):
            return nullcontext()

        async def fetchval(self, sql):
            return True

        async def execute(self, sql, *params):
            if "INSERT INTO" in sql:
                batch = params[1]
                assert len(batch) == 1000 and not leases.intersection(batch)
                leases.update(batch)

        async def fetchrow(self, sql, execution):
            return dict(leases=10000, wait=timedelta(0), started=1, duplicates=0)

    async def turn(self, session, owner, *a, **kw):
        assert session.connector.limit == 300 and owner.owner_id not in turns
        turns.add(owner.owner_id)
        await session.trace_configs[0].on_request_end.send(
            session,
            None,
            SimpleNamespace(
                headers=owner.auth_headers(),
                response=SimpleNamespace(
                    status=200,
                    headers={
                        "X-Stress-Owner-Id": owner.owner_id,
                        "X-Stress-External-Side-Effects": "disabled",
                    },
                ),
            ),
        )
        return TurnOutcome(
            owner.owner_id, True, 200, total_ms=owner.shard_index + 1, first_token_ms=12
        )

    monkeypatch.setattr(
        load,
        "verify_resources",
        lambda *_: (
            "https://hussh-stress-stub-test.run.app",
            SimpleNamespace(blob=Blob),
        ),
    )
    monkeypatch.setattr(load.id_token, "fetch_id_token", lambda *_: "fixture")
    monkeypatch.setattr(
        load.asyncpg, "create_pool", lambda **kw: nullcontext(Pool(**kw))
    )
    monkeypatch.setattr(load.StressSuiteRunner, "_execute_chat_turn", turn)
    monkeypatch.setenv("CLOUD_RUN_TASK_INDEX", "10")
    with pytest.raises(load.SafetyFenceViolation):
        asyncio.run(load.run(args))
    for task in [*range(1, 10), 0]:
        monkeypatch.setenv("CLOUD_RUN_TASK_INDEX", str(task))
        ticks = iter([100, 200] * 300)
        monkeypatch.setattr(load.time, "time_ns", lambda: next(ticks))
        asyncio.run(load.run(args))
    assert len(leases) == 10000 and len(turns) == 3000 and turns <= leases
    report = json.loads(files["run-1/scorecard.json"])
    assert report["passed"] and report["concurrency"] == 3000
    assert report["total_ms"]["p95_ms"] == 9150
    assert "3000 / 3000" in files["run-1/scorecard.md"]
    cards = [json.loads(files[f"run-1/task-{i}.json"]) for i in range(10)]
    assert all(card["summary"]["concurrency"] == 300 for card in cards)
    with pytest.raises(ValueError):
        load.combine("run-1", cards[:-1] + [cards[0]])
    cards[0]["duplicates"] = 1
    assert not load.combine("run-1", cards)["passed"]
    cards[0]["duplicates"] = 0
    for sample in cards[0]["samples"]:
        sample.update(start=200, end=300)
    assert not load.combine("run-1", cards)["passed"]
