# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Unit tests for scripts/ops/configure_feed_attention_uat.py."""

from __future__ import annotations

import importlib.util
import json
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
SCRIPT_PATH = REPO_ROOT / "scripts" / "ops" / "configure_feed_attention_uat.py"


def _load_module():
    spec = importlib.util.spec_from_file_location("configure_feed_attention_uat_test", SCRIPT_PATH)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class _FakeCursor:
    def __init__(self, state: dict):
        self.state = state
        self._rows: list[tuple] = []
        self._index = 0

    def execute(self, sql: str, params=None) -> None:
        self.state["statements"].append((sql, params))
        normalized = " ".join(sql.split())
        if normalized.startswith("SET TRANSACTION READ ONLY"):
            self.state["read_only"] = True
            self._rows = []
        elif normalized.startswith("SET LOCAL "):
            self._rows = []
        elif "FROM information_schema.tables" in normalized:
            present = self.state["tables"]
            self._rows = [(t,) for t in (params or ()) if t in present]
        elif normalized.startswith(
            "SELECT enabled, revision, updated_at FROM feed_attention_runtime"
        ):
            rt = self.state["runtime"]
            self._rows = [(rt["enabled"], rt["revision"], rt["updated_at"])] if rt else []
        elif normalized.startswith("SELECT count(*) FROM feed_attention_activations"):
            self._rows = [(len(self.state["activations"]),)]
        elif normalized.startswith("SELECT user_id FROM actor_profiles"):
            self._rows = [(u,) for u in (params or ()) if u in self.state["profiles"]]
        elif normalized.startswith("SELECT user_id FROM feed_attention_activations"):
            self._rows = [(u,) for u in (params or ()) if u in self.state["activations"]]
        elif normalized.startswith("INSERT INTO feed_attention_runtime"):
            if self.state.get("read_only"):
                raise RuntimeError("cannot write in read-only transaction")
            rt = self.state["runtime"]
            if rt is None:
                self.state["runtime"] = {
                    "enabled": True,
                    "revision": 1,
                    "updated_at": datetime(2026, 12, 23, 9, 0, tzinfo=timezone.utc),
                }
            else:
                rt["enabled"] = True
                rt["revision"] += 1
                rt["updated_at"] = datetime(2026, 12, 23, 9, 0, tzinfo=timezone.utc)
            self._rows = []
        elif normalized.startswith("INSERT INTO feed_attention_activations"):
            if self.state.get("read_only"):
                raise RuntimeError("cannot write in read-only transaction")
            self.state["activations"].add(params[0])
            self._rows = []
        elif normalized.startswith("UPDATE feed_attention_runtime SET enabled = FALSE"):
            if self.state.get("read_only"):
                raise RuntimeError("cannot write in read-only transaction")
            rt = self.state["runtime"]
            if rt is not None:
                rt["enabled"] = False
                rt["revision"] += 1
                rt["updated_at"] = datetime(2026, 12, 23, 9, 5, tzinfo=timezone.utc)
            self._rows = []
        elif normalized.startswith("DELETE FROM feed_attention_activations"):
            if self.state.get("read_only"):
                raise RuntimeError("cannot write in read-only transaction")
            self.state["activations"].discard(params[0])
            self._rows = []
        else:
            raise AssertionError(f"Unexpected SQL in fake cursor: {normalized}")
        self._index = 0

    def fetchone(self):
        if self._index >= len(self._rows):
            return None
        row = self._rows[self._index]
        self._index += 1
        return row

    def fetchall(self):
        rows = self._rows[self._index :]
        self._index = len(self._rows)
        return rows


class _FakeConnection:
    def __init__(self, state: dict):
        self.state = state

    def cursor(self) -> _FakeCursor:
        return _FakeCursor(self.state)

    def commit(self) -> None:
        self.state["commits"] += 1

    def rollback(self) -> None:
        self.state["rollbacks"] += 1


def _make_state(
    *,
    enabled: bool = False,
    revision: int = 1,
    profiles: set[str] | None = None,
    activations: set[str] | None = None,
    tables: set[str] | None = None,
) -> dict:
    mod = _load_module()
    return {
        "tables": set(mod.REQUIRED_TABLES) if tables is None else set(tables),
        "runtime": {
            "enabled": enabled,
            "revision": revision,
            "updated_at": datetime(2026, 12, 22, 23, 15, tzinfo=timezone.utc),
        },
        "profiles": set(profiles or {"uid_qa_alpha", "uid_qa_beta"}),
        "activations": set(activations or set()),
        "statements": [],
        "commits": 0,
        "rollbacks": 0,
        "read_only": False,
    }


def _factory(state: dict):
    @contextmanager
    def _connect():
        state["read_only"] = False
        conn = _FakeConnection(state)
        try:
            yield conn
        finally:
            conn.rollback()

    return _connect


def test_status_reports_schema_and_check_uid() -> None:
    mod = _load_module()
    state = _make_state(enabled=False, activations={"uid_qa_alpha"})

    result = mod.run_status(check_uid="uid_qa_alpha", db_factory=_factory(state))

    assert result["environment"] == "uat"
    assert result["feature"] == "attention_v1"
    assert result["schema_ready"] is True
    assert result["missing_tables"] == []
    assert result["enabled"] is False
    assert result["revision"] == 1
    assert result["activated_count"] == 1
    assert result["checked_uid_profile_exists"] is True
    assert result["checked_uid_activated"] is True
    assert state["read_only"] is True
    assert state["commits"] == 0


def test_enable_dry_run_is_read_only_and_never_commits() -> None:
    mod = _load_module()
    state = _make_state(enabled=False, activations={"uid_qa_alpha"})

    result = mod.run_enable(
        uids=["uid_qa_alpha", "uid_qa_beta", "uid_missing"],
        apply=False,
        db_factory=_factory(state),
    )

    assert result["action"] == "enable"
    assert result["applied"] is False
    assert result["global_switch_would_enable"] is True
    assert result["requested_uids_count"] == 3
    assert result["uids_to_activate_count"] == 1
    assert result["uids_already_active_count"] == 1
    assert result["missing_profile_uids_count"] == 1
    assert state["runtime"]["enabled"] is False
    assert state["activations"] == {"uid_qa_alpha"}
    assert state["commits"] == 0


def test_enable_apply_flips_switch_and_enrolls_uids() -> None:
    mod = _load_module()
    state = _make_state(enabled=False, revision=1, activations=set())

    result = mod.run_enable(
        uids=["uid_qa_alpha", "uid_qa_beta", "uid_qa_alpha"],
        apply=True,
        db_factory=_factory(state),
    )

    assert result["action"] == "enable"
    assert result["applied"] is True
    assert result["enabled"] is True
    assert result["revision"] == 2
    assert result["activated_count"] == 2
    assert result["added_uids_count"] == 2
    assert result["uids_already_active_count"] == 0
    assert state["activations"] == {"uid_qa_alpha", "uid_qa_beta"}
    assert state["commits"] == 1


def test_enable_apply_fails_closed_when_uid_missing_from_actor_profiles() -> None:
    mod = _load_module()
    state = _make_state(enabled=False, profiles={"uid_qa_alpha"})

    with pytest.raises(mod.FeedAttentionOperatorError, match="do not exist in UAT actor_profiles"):
        mod.run_enable(
            uids=["uid_qa_alpha", "uid_unknown"],
            apply=True,
            db_factory=_factory(state),
        )

    assert state["runtime"]["enabled"] is False
    assert state["activations"] == set()
    assert state["commits"] == 0


def test_enable_fails_closed_when_migration_499_tables_missing() -> None:
    mod = _load_module()
    state = _make_state(
        tables={
            "feed_attention_runtime",
            "feed_attention_activations",
            "feed_attention_case_state",
            "feed_attention_preferences",
        }
    )

    with pytest.raises(mod.FeedAttentionOperatorError, match="feed_attention_settings"):
        mod.run_enable(uids=["uid_qa_alpha"], apply=True, db_factory=_factory(state))

    assert state["commits"] == 0


def test_disable_apply_is_one_switch_rollback_preserving_activations() -> None:
    mod = _load_module()
    state = _make_state(enabled=True, revision=4, activations={"uid_qa_alpha", "uid_qa_beta"})

    dry = mod.run_disable(apply=False, db_factory=_factory(state))
    assert dry["applied"] is False
    assert dry["global_switch_would_disable"] is True
    assert state["runtime"]["enabled"] is True

    applied = mod.run_disable(apply=True, db_factory=_factory(state))
    assert applied["applied"] is True
    assert applied["enabled"] is False
    assert applied["revision"] == 5
    assert applied["activated_count"] == 2
    assert state["activations"] == {"uid_qa_alpha", "uid_qa_beta"}
    assert state["commits"] == 1


def test_deactivate_user_removes_only_requested_uid() -> None:
    mod = _load_module()
    state = _make_state(enabled=True, revision=3, activations={"uid_qa_alpha", "uid_qa_beta"})

    dry = mod.run_deactivate_user(uids=["uid_qa_alpha"], apply=False, db_factory=_factory(state))
    assert dry["applied"] is False
    assert dry["uids_to_deactivate_count"] == 1
    assert state["activations"] == {"uid_qa_alpha", "uid_qa_beta"}

    applied = mod.run_deactivate_user(uids=["uid_qa_alpha"], apply=True, db_factory=_factory(state))
    assert applied["applied"] is True
    assert applied["removed_uids_count"] == 1
    assert applied["activated_count"] == 1
    assert applied["enabled"] is True
    assert state["activations"] == {"uid_qa_beta"}
    assert state["commits"] == 1


def test_rejects_malformed_uids() -> None:
    mod = _load_module()
    for bad in ("", "abc", "uid; DROP TABLE feed_attention_runtime;", "uid with space"):
        with pytest.raises(ValueError):
            mod.validate_uid(bad)


def test_driver_error_is_sanitized_without_credential_leak() -> None:
    mod = _load_module()

    @contextmanager
    def _broken_connect():
        raise ConnectionError("postgresql://secret_user:top_secret_pw@10.0.0.1/postgres")
        yield  # pragma: no cover

    with pytest.raises(RuntimeError) as exc_info:
        mod.run_status(db_factory=_broken_connect)

    message = str(exc_info.value)
    assert "ConnectionError" in message
    assert "top_secret_pw" not in message
    assert "secret_user" not in message


def test_cli_main_argument_validation_and_json_output(monkeypatch, capsys) -> None:
    mod = _load_module()
    monkeypatch.setattr(
        mod,
        "run_status",
        lambda *, check_uid=None: {
            "environment": "uat",
            "feature": "attention_v1",
            "enabled": False,
            "schema_ready": True,
        },
    )

    mod.main(["status"])
    payload = json.loads(capsys.readouterr().out)
    assert payload["environment"] == "uat"
    assert payload["feature"] == "attention_v1"

    with pytest.raises(SystemExit):
        mod.main(["status", "--apply"])
    with pytest.raises(SystemExit):
        mod.main(["disable", "--uid", "uid_qa_alpha"])
    with pytest.raises(SystemExit):
        mod.main(["deactivate-user"])
