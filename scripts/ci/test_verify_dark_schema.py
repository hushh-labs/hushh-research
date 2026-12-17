"""Synthetic catalog results only. Never connect to a database."""

import asyncio
import hashlib
import re
import runpy
from pathlib import Path
from types import SimpleNamespace

import pytest

HERE = Path(__file__).resolve().parent
schema = SimpleNamespace(**runpy.run_path(str(HERE / "verify_dark_schema.py")))


class Snapshot:
    def __init__(self):
        self.active = True
        self.answers = dict.fromkeys(schema._PROOFS.values(), True)
        self.rows = [(*key, True, value) for key, value in schema._CHECKS.items()]
        self.queries = []

    def is_in_transaction(self):
        return self.active

    async def fetchval(self, query, *, timeout):
        assert timeout == 5
        self.queries.append(query)
        return self.answers[query]

    async def fetch(self, query, names, *, timeout):
        assert timeout == 5 and query == schema._CONSTRAINTS
        assert names == [key[1] for key in schema._CHECKS]
        self.queries.append(query)
        return self.rows


def verify(snapshot):
    return asyncio.run(schema.verify(snapshot))


def test_bounded_read_only_observation():
    snapshot = Snapshot()
    assert verify(snapshot) == {
        "kind": "dark-schema-observation",
        "schema_version": 1,
        "effects": [486, 487, 488, 492, 494],
        "provider_contract": 2,
        "trip_limit_hours": 24,
        "ledger_empty": True,
    }
    assert snapshot.queries == [*schema._PROOFS.values(), schema._CONSTRAINTS]
    for query in snapshot.queries:
        sql = re.sub(r"'[^']*'", "", query)
        assert not re.search(
            r"\b(CALL|DO|EXECUTE|DELETE|INSERT|UPDATE|TRUNCATE|ALTER|CREATE|DROP|SET|COMMIT|ROLLBACK)\b|;",
            sql,
            re.I,
        )
        assert sql.strip().startswith(("SELECT", "WITH"))
        assert not re.search(r"\bpublic\.\w+\(", sql)
    assert "transaction_read_only" in schema._SCOPE
    assert "hushh_vault" in schema._SCOPE
    assert "repeatable read" in schema._SCOPE
    assert "NOT c.relrowsecurity" in schema._LEDGER


def test_no_implicit_transaction():
    snapshot = Snapshot()
    snapshot.active = False
    with pytest.raises(ValueError, match="transaction_required"):
        verify(snapshot)
    assert not snapshot.queries


@pytest.mark.parametrize("name", schema._PROOFS)
@pytest.mark.parametrize("result", [False, None, 1])
def test_wrong_scope_missing_or_ambiguous_catalog_evidence_stops(name, result):
    snapshot = Snapshot()
    snapshot.answers[schema._PROOFS[name]] = result
    with pytest.raises(ValueError, match=f"dark_schema_{name}$"):
        verify(snapshot)
    assert snapshot.queries[-1] == schema._PROOFS[name]


@pytest.mark.parametrize("index", range(len(schema._CHECKS)))
@pytest.mark.parametrize(
    "fault", ["missing", "duplicate", "owner", "invalid", "definition"]
)
def test_invalid_constraints(index, fault):
    snapshot = Snapshot()
    table, name, _, definition = snapshot.rows.pop(index)
    if fault == "duplicate":
        snapshot.rows.extend([(table, name, True, definition)] * 2)
    elif fault == "owner":
        snapshot.rows.append(("unrelated", name, True, definition))
    elif fault == "invalid":
        snapshot.rows.append((table, name, False, definition))
    elif fault == "definition":
        snapshot.rows.append((table, name, True, f"{definition} OR TRUE"))
    with pytest.raises(ValueError, match="dark_schema_constraint_"):
        verify(snapshot)


@pytest.mark.parametrize("replacement", ["<= (720)", "<= (25)", ">= (24)", "< (24)"])
def test_trip_policy_must_be_the_observed_24_hour_contract(replacement):
    snapshot = Snapshot()
    row = next(row for row in snapshot.rows if row[0] == "one_location_share_grants")
    snapshot.rows.remove(row)
    snapshot.rows.append((*row[:3], row[3].replace("<= (24)", replacement)))
    with pytest.raises(ValueError, match="constraint_drift"):
        verify(snapshot)


@pytest.mark.parametrize(
    "migration,fn",
    [
        (423, "guard_account_shared_provider_authority"),
        (494, "guard_direct_message_preferences"),
    ],
)
def test_procedure_pins_match_reviewed_migrations(migration, fn):
    directory = HERE.parents[1] / "consent-protocol" / "db" / "migrations"
    (path,) = directory.glob(f"{migration}_*.sql")
    sql = path.read_text()
    body = sql.split(f"FUNCTION public.{fn}()", 1)[1].split("$$", 2)[1]
    assert hashlib.sha256(body.encode()).hexdigest() in schema._TRIGGERS


def test_catalog_access_failure_propagates_without_success():
    snapshot = Snapshot()

    async def denied(*args, **kwargs):
        raise PermissionError

    snapshot.fetchval = denied
    with pytest.raises(PermissionError):
        verify(snapshot)
