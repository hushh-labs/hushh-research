"""The pod's own Calendar change feed: the hub's sync service on a pod-local, disposable index.

A private owner's Google login lives only in their pod, so the hub cannot sync their
calendar. The same ``CalendarSyncService`` runs here, against the pod's own Google port
and a small SQLite index inside the pod. The pod's architecture already treats local
SQLite as a derived index (the sealed commit log is the record), and this index is
derived by definition: Google stays authoritative, a restart only costs one full resync,
and the position the web remembers is re-learned on the next answer.

What it keeps is what the hub keeps: provider event ids, etags, times, status and the
recurring-series link. No titles, descriptions, attendees, locations, links or addresses.
One pod serves one owner, so there is one index, and a different Google login never
inherits it (the grant digest resets the cursor, exactly as on the hub).
"""

from __future__ import annotations

import sqlite3
import threading
from datetime import datetime
from types import SimpleNamespace
from typing import Any

from hushh_mcp.services.calendar_sync import CalendarSyncService

# Column for column the hub's migration 474, in SQLite's types. A test keeps them in step.
SCHEMA = """
CREATE TABLE IF NOT EXISTS calendar_sync_cursors (
  user_id TEXT NOT NULL,
  account_id TEXT NOT NULL DEFAULT 'default',
  calendar_id TEXT NOT NULL,
  sync_token TEXT,
  generation INTEGER NOT NULL DEFAULT 1,
  state TEXT NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending', 'syncing', 'ready', 'failed', 'gone')),
  grant_digest TEXT,
  change_seq INTEGER NOT NULL DEFAULT 0,
  lease_until TEXT,
  last_attempt_at TEXT,
  last_success_at TEXT,
  last_full_sync_at TEXT,
  failure_reason TEXT,
  created_at TEXT,
  updated_at TEXT,
  PRIMARY KEY (user_id, account_id, calendar_id)
);
CREATE TABLE IF NOT EXISTS calendar_event_index (
  user_id TEXT NOT NULL,
  account_id TEXT NOT NULL DEFAULT 'default',
  calendar_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  event_id TEXT NOT NULL,
  change_seq INTEGER NOT NULL,
  etag TEXT,
  provider_updated TEXT,
  status TEXT NOT NULL,
  start_at TEXT,
  end_at TEXT,
  all_day INTEGER NOT NULL DEFAULT 0,
  time_zone TEXT,
  recurring_event_id TEXT,
  original_start TEXT,
  is_recurring_master INTEGER NOT NULL DEFAULT 0,
  transparency TEXT,
  ical_uid_digest TEXT,
  PRIMARY KEY (user_id, account_id, calendar_id, generation, event_id)
);
CREATE INDEX IF NOT EXISTS calendar_event_index_changes
  ON calendar_event_index (user_id, account_id, calendar_id, change_seq);
"""


class PodSyncStore:
    """The ``execute_raw`` port the sync service uses, on one pod-local SQLite database."""

    def __init__(self, path: str = ":memory:") -> None:
        self._connection = sqlite3.connect(path, check_same_thread=False, isolation_level=None)
        self._connection.row_factory = sqlite3.Row
        self._lock = threading.Lock()
        self._connection.executescript(SCHEMA)

    def execute_raw(self, sql: str, params: dict[str, Any] | None = None) -> SimpleNamespace:
        # Instants are stored as ISO-8601 text, which orders correctly as text.
        bound = {
            key: value.isoformat() if isinstance(value, datetime) else value
            for key, value in (params or {}).items()
        }
        with self._lock:
            cursor = self._connection.execute(sql, bound)
            rows = [dict(row) for row in cursor.fetchall()] if cursor.description else []
        return SimpleNamespace(data=rows)

    def close(self) -> None:
        with self._lock:
            self._connection.close()


_store: PodSyncStore | None = None
_store_lock = threading.Lock()


def pod_sync_store() -> PodSyncStore:
    """The pod's one index, created on first use and gone when the pod restarts."""
    global _store
    with _store_lock:
        if _store is None:
            _store = PodSyncStore()
        return _store


def reset_pod_sync_store() -> None:
    """Forget the index (tests, and a pod that is told its owner changed)."""
    global _store
    with _store_lock:
        if _store is not None:
            _store.close()
        _store = None


def pod_sync_service(calendar: Any) -> CalendarSyncService:
    return CalendarSyncService(calendar=calendar, db=pod_sync_store())
