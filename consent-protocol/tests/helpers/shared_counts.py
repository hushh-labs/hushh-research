"""Stands in for the table that counts requests across servers, one row for each bucket."""

from __future__ import annotations

from collections import Counter
from types import SimpleNamespace


class SharedCounts:
    """The real counting code runs; only PostgreSQL is replaced. Set ``down`` to lose it."""

    def __init__(self, monkeypatch):
        self.used: Counter[str] = Counter()
        self.down = False
        monkeypatch.setattr("db.db_client.get_db", lambda: self)

    def execute_raw(self, sql, params):
        assert "INTO connection_request_budgets" in sql
        if self.down:
            raise ConnectionError("no database")
        rows = []
        for bucket, is_owner in ((params["owner"], True), (params["chat"], False)):
            if bucket:
                self.used[bucket] += 1
                rows.append({"used": self.used[bucket], "is_owner": is_owner})
        return SimpleNamespace(data=rows)
