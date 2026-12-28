"""One owner, one pod, one configuration record.

The founder's rule: no new environment flags for behaviour a single-owner pod
should simply have configured. These tests pin the record's contract: defaults
are the full experience, the newest record for THIS owner wins, another owner's
record is counted and skipped, stored drift is tolerated field by field, and a
write that names an unknown field or an out-of-range value refuses instead of
silently doing nothing.
"""

from __future__ import annotations

import asyncio
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from hushh_mcp.services import pod_config as mod  # noqa: E402
from hushh_mcp.services.pod_commit_log import LocalObjectStore, PodCommitLog  # noqa: E402
from hushh_mcp.services.pod_config import (  # noqa: E402
    POD_CONFIG_RECORD_KIND,
    PodConfig,
    PodConfigError,
    apply_changes,
    background_connector_enabled,
    config_from_records,
    record_pod_config,
    resolve_pod_config,
)

OWNER = "HA1CONFIG000001"
OTHER = "HA1CONFIG000002"
KEY = b"\x41" * 32


def _log(tmp_path: Path) -> PodCommitLog:
    return PodCommitLog(LocalObjectStore(str(tmp_path / "store")), KEY, owner_id=OWNER)


@pytest.fixture(autouse=True)
def _reset_active():
    mod.set_active_pod_config(None)
    yield
    mod.set_active_pod_config(None)


def test_every_default_is_the_full_experience() -> None:
    config = PodConfig()
    assert config.direct_ingress_admission is True
    assert config.puppy_broker is True
    assert config.memory_review_on_close is True
    assert config.memory_review_catch_up is True
    assert config.memory_bank_rebuild_on_tick is True
    assert config.memory_review_max_records == 12
    assert config.memory_review_budget_seconds == 45.0
    assert config.memory_digest_max_chars == 1200
    assert config.session_only_lockdown is False
    assert config.background_prep_enabled is True
    assert config.background_prep_gmail is True
    assert config.background_prep_calendar is True
    assert config.background_prep_drive is True
    assert config.background_prep_contacts is True
    assert config.background_prep_mcp is True
    assert config.background_daily_wake_cap == 24
    for connector in ("gmail", "calendar", "drive", "contacts", "mcp", "custom_abcd1234"):
        assert background_connector_enabled(config, connector) is True


def test_session_only_lockdown_and_per_connector_toggles_gate_background_prep() -> None:
    locked = apply_changes(PodConfig(), {"session_only_lockdown": True})
    assert background_connector_enabled(locked, "gmail") is False
    assert background_connector_enabled(locked, "calendar") is False

    mail_paused = apply_changes(PodConfig(), {"background_prep_gmail": False})
    assert background_connector_enabled(mail_paused, "gmail") is False
    assert background_connector_enabled(mail_paused, "calendar") is True

    with pytest.raises(PodConfigError):
        apply_changes(PodConfig(), {"background_daily_wake_cap": 0})
    with pytest.raises(PodConfigError):
        apply_changes(PodConfig(), {"background_daily_wake_cap": 97})


def test_no_record_means_defaults(tmp_path: Path) -> None:
    async def run() -> None:
        assert await resolve_pod_config(_log(tmp_path), hushh_id=OWNER) == PodConfig()
        assert await resolve_pod_config(None, hushh_id=OWNER) == PodConfig()

    asyncio.run(run())


def test_the_newest_record_for_this_owner_wins(tmp_path: Path) -> None:
    async def run() -> None:
        log = _log(tmp_path)
        await record_pod_config(log, hushh_id=OWNER, changes={"memory_digest_max_chars": 800})
        await record_pod_config(log, hushh_id=OWNER, changes={"puppy_broker": False})
        del log

        config = await resolve_pod_config(_log(tmp_path), hushh_id=OWNER)
        assert config.memory_digest_max_chars == 800, "an earlier change survives"
        assert config.puppy_broker is False, "the newest change wins"
        assert config.direct_ingress_admission is True, "untouched fields keep defaults"

    asyncio.run(run())


def test_another_owners_record_is_skipped_not_applied(tmp_path: Path) -> None:
    async def run() -> None:
        log = _log(tmp_path)
        await log.append(
            POD_CONFIG_RECORD_KIND,
            {"hushh_id": OTHER, "version": 1, "config": {"puppy_broker": False}},
        )
        assert (await resolve_pod_config(log, hushh_id=OWNER)).puppy_broker is True

    asyncio.run(run())


def test_stored_drift_is_tolerated_field_by_field() -> None:
    records = [
        {
            "kind": POD_CONFIG_RECORD_KIND,
            "payload": {
                "hushh_id": OWNER,
                "config": {
                    "memory_review_max_records": 500,  # out of bounds -> default
                    "memory_digest_max_chars": 600,  # valid -> applied
                    "a_field_from_a_newer_image": True,  # unknown -> ignored
                    "puppy_broker": "no",  # wrong type -> default
                },
            },
        }
    ]
    config = config_from_records(records, hushh_id=OWNER)
    assert config.memory_review_max_records == 12
    assert config.memory_digest_max_chars == 600
    assert config.puppy_broker is True


def test_other_kinds_are_ignored_on_read() -> None:
    records = [
        {"kind": "agent_memory", "payload": {"hushh_id": OWNER, "config": {"puppy_broker": False}}},
        {"kind": "storage_pointer", "payload": {"hushh_id": OWNER}},
    ]
    assert config_from_records(records, hushh_id=OWNER) == PodConfig()


@pytest.mark.parametrize(
    "changes",
    [
        {"no_such_field": True},
        {"puppy_broker": "yes"},
        {"memory_review_max_records": 0},
        {"memory_review_max_records": True},
        {"memory_review_budget_seconds": 4},
        {"memory_digest_max_chars": 4001},
    ],
)
def test_a_write_that_cannot_be_held_refuses(changes: dict) -> None:
    with pytest.raises(PodConfigError):
        apply_changes(PodConfig(), changes)


def test_a_write_needs_a_store_and_an_owner(tmp_path: Path) -> None:
    async def run() -> None:
        with pytest.raises(PodConfigError):
            await record_pod_config(None, hushh_id=OWNER, changes={})
        with pytest.raises(PodConfigError):
            await record_pod_config(_log(tmp_path), hushh_id="", changes={})

    asyncio.run(run())


def test_a_successful_write_becomes_the_active_copy(tmp_path: Path) -> None:
    async def run() -> None:
        assert mod.active_pod_config() == PodConfig()
        updated = await record_pod_config(
            _log(tmp_path), hushh_id=OWNER, changes={"memory_review_on_close": False}
        )
        assert mod.active_pod_config() is updated
        assert mod.active_pod_config().memory_review_on_close is False

    asyncio.run(run())


def test_a_refused_write_leaves_the_active_copy_and_the_log_alone(tmp_path: Path) -> None:
    async def run() -> None:
        log = _log(tmp_path)
        await record_pod_config(log, hushh_id=OWNER, changes={"memory_digest_max_chars": 700})
        before = len(await log.replay())
        with pytest.raises(PodConfigError):
            await record_pod_config(log, hushh_id=OWNER, changes={"typo": 1})
        assert len(await log.replay()) == before
        assert mod.active_pod_config().memory_digest_max_chars == 700

    asyncio.run(run())


def test_config_records_do_not_disturb_memory_replay(tmp_path: Path) -> None:
    """The log is shared; the memory service must keep filtering on kind."""
    pytest.importorskip("google.adk.memory.base_memory_service")
    from hushh_mcp.services.pod_memory_service import build_pod_memory_service

    class _Part:
        def __init__(self, text: str) -> None:
            self.text = text

    class _Content:
        def __init__(self, text: str) -> None:
            self.parts = [_Part(text)]

    class _Event:
        def __init__(self, text: str) -> None:
            self.author = "user"
            self.content = _Content(text)

    class _Session:
        user_id = OWNER

        def __init__(self, *texts: str) -> None:
            self.events = [_Event(t) for t in texts]

    async def run() -> None:
        log = _log(tmp_path)
        await record_pod_config(log, hushh_id=OWNER, changes={"puppy_broker": False})
        svc = build_pod_memory_service(hushh_id=OWNER, pod_key=KEY, log=log)
        await svc.add_session_to_memory(_Session("the guest room radiator leaks"))
        await record_pod_config(log, hushh_id=OWNER, changes={"puppy_broker": True})
        del svc

        second = build_pod_memory_service(hushh_id=OWNER, pod_key=KEY, log=_log(tmp_path))
        hits = await second.search_memory(app_name="one", user_id=OWNER, query="radiator")
        assert len(hits.memories) == 1
        assert (await resolve_pod_config(_log(tmp_path), hushh_id=OWNER)).puppy_broker is True

    asyncio.run(run())


def test_startup_loader_falls_back_to_defaults_when_the_store_is_unreadable(monkeypatch) -> None:
    async def run() -> None:
        monkeypatch.setenv("HUSSH_ID", OWNER)

        def _boom():
            raise RuntimeError("storage misconfigured")

        monkeypatch.setattr("hushh_mcp.services.pod_memory_service._resolve_log", _boom)
        config = await mod.load_active_pod_config()
        assert config == PodConfig()
        assert mod.active_pod_config() == PodConfig()

    asyncio.run(run())


def test_resolve_pod_config_folds_incremental_tail_without_rereading_history(
    tmp_path: Path,
) -> None:
    async def run() -> None:
        store = LocalObjectStore(str(tmp_path / "store"))
        log = PodCommitLog(store, KEY, owner_id=OWNER, cache_immutable_records=False)
        await record_pod_config(log, hushh_id=OWNER, changes={"session_only_lockdown": False})
        for idx in range(5):
            await log.append("agent_memory", {"hushh_id": OWNER, "seq_note": idx})

        record_gets: list[str] = []
        original_get = store.get

        async def tracked_get(key: str) -> bytes | None:
            if key.startswith("records/"):
                record_gets.append(key)
            return await original_get(key)

        store.get = tracked_get  # type: ignore[method-assign]
        first = await resolve_pod_config(log, hushh_id=OWNER)
        assert first.session_only_lockdown is False
        assert len(record_gets) == 6

        record_gets.clear()
        second = await resolve_pod_config(log, hushh_id=OWNER)
        assert second.session_only_lockdown is False
        assert record_gets == []

        await log.append(
            POD_CONFIG_RECORD_KIND,
            {"hushh_id": OWNER, "version": 1, "config": {"session_only_lockdown": True}},
        )
        record_gets.clear()
        third = await resolve_pod_config(log, hushh_id=OWNER)
        assert third.session_only_lockdown is True
        assert len(record_gets) == 1

    asyncio.run(run())


def _count_record_reads(store: LocalObjectStore) -> list[str]:
    reads: list[str] = []
    original_get = store.get

    async def tracked_get(key: str) -> bytes | None:
        if key.startswith("records/"):
            reads.append(key)
        return await original_get(key)

    store.get = tracked_get  # type: ignore[method-assign]
    return reads


def test_a_save_on_a_fresh_log_object_does_not_reread_history(tmp_path: Path) -> None:
    """Every settings request opens its own log object over the same history."""

    async def run() -> None:
        root = str(tmp_path / "store")

        def fresh() -> tuple[PodCommitLog, list[str]]:
            store = LocalObjectStore(root)
            return (
                PodCommitLog(store, KEY, owner_id=OWNER, cache_immutable_records=False),
                _count_record_reads(store),
            )

        log, _ = fresh()
        await record_pod_config(log, hushh_id=OWNER, changes={"session_only_lockdown": True})
        for idx in range(30):
            await log.append("agent_memory", {"hushh_id": OWNER, "seq_note": idx})

        first, _ = fresh()
        await record_pod_config(first, hushh_id=OWNER, changes={"text_model": ""})
        second, reads = fresh()
        saved = await record_pod_config(second, hushh_id=OWNER, changes={"text_model": ""})
        assert saved.session_only_lockdown is True
        # Only the one record written since the last verified read (fold, then append).
        assert len(set(reads)) == 1

        # Another writer's newer record still wins over anything remembered here.
        other, _ = fresh()
        await other.append(
            POD_CONFIG_RECORD_KIND,
            {"hushh_id": OWNER, "version": 1, "config": {"session_only_lockdown": False}},
        )
        last, _ = fresh()
        assert (await resolve_pod_config(last, hushh_id=OWNER)).session_only_lockdown is False

    asyncio.run(run())


def test_a_remembered_position_never_crosses_owners_or_stores(tmp_path: Path) -> None:
    async def run() -> None:
        for name, locked in (("a", True), ("b", False)):
            log = PodCommitLog(LocalObjectStore(str(tmp_path / name)), KEY, owner_id=OWNER)
            await record_pod_config(log, hushh_id=OWNER, changes={"session_only_lockdown": locked})
        again = PodCommitLog(LocalObjectStore(str(tmp_path / "a")), KEY, owner_id=OWNER)
        assert (await resolve_pod_config(again, hushh_id=OWNER)).session_only_lockdown is True
        assert (await resolve_pod_config(again, hushh_id="HA1other")) == PodConfig()

    asyncio.run(run())


def test_the_first_save_after_a_restart_starts_from_the_startup_projection(
    tmp_path: Path, monkeypatch
) -> None:
    from types import SimpleNamespace
    from unittest.mock import AsyncMock

    from hushh_mcp.services import pod_session_authority
    from hushh_mcp.services.pod_recovery_projection import OwnerRecoveryProjection

    async def run() -> None:
        root = str(tmp_path / "store")
        boot_log = PodCommitLog(LocalObjectStore(root), KEY, owner_id=OWNER)
        await boot_log.append(
            POD_CONFIG_RECORD_KIND,
            {"hushh_id": OWNER, "version": 1, "config": {"session_only_lockdown": True}},
        )
        for idx in range(30):
            await boot_log.append("agent_memory", {"hushh_id": OWNER, "seq_note": idx})
        projection = OwnerRecoveryProjection(owner=OWNER)
        await projection.recover(boot_log)
        authority = SimpleNamespace(
            recovery_projection=projection,
            store=SimpleNamespace(_log=boot_log),
            require_held=AsyncMock(),
        )
        monkeypatch.setattr(pod_session_authority, "active_session_authority", lambda: authority)

        store = LocalObjectStore(root)
        reads = _count_record_reads(store)
        request_log = PodCommitLog(store, KEY, owner_id=OWNER, cache_immutable_records=False)
        config = await resolve_pod_config(request_log, hushh_id=OWNER)
        assert config.session_only_lockdown is True
        assert reads == []

    asyncio.run(run())


@pytest.mark.asyncio
async def test_chat_grants_require_new_opt_in_and_follow_the_live_head(tmp_path):
    from types import SimpleNamespace
    from unittest.mock import AsyncMock

    from hushh_mcp.services import pod_chat_approvals as approvals
    from hushh_mcp.services.pod_commit_log import PodLogConflict

    def replica():
        return SimpleNamespace(
            log=_log(tmp_path), owner=OWNER, hushh_id=OWNER, require_access=AsyncMock()
        )

    first, second = replica(), replica()
    settings = {"always_allow": ["connect_requests"]}
    state = {"hussh:voice_context": {"voice_settings": settings}}
    await approvals.admit(second, state)
    assert not settings.get("always_allow")
    for index, category in enumerate(sorted(approvals.ALWAYS_ALLOW_CATEGORIES)):
        await approvals.change(first, index, category, True)
    await approvals.admit(second, state)
    assert set(state["temp:one_verified_approvals"]) == approvals.ALWAYS_ALLOW_CATEGORIES
    await approvals.change(first, 4, "connect_requests", False)
    await approvals.admit(second, state)
    assert "connect_requests" not in state["temp:one_verified_approvals"]
    with pytest.raises(PodLogConflict):
        await approvals.change(second, 4, "connect_requests", True)
    with pytest.raises(ValueError):
        await approvals.change(second, 5, "money", True)
    with pytest.raises(ValueError):
        await approvals.change(second, 5, "all", True)
    with pytest.raises(PodLogConflict):
        await approvals.change(second, 4, "all", False)
    cleared = await approvals.change(second, 5, "all", False)
    assert cleared == {"revision": 6, "allowed": []}
    assert await approvals.change(first, 5, "all", False) == cleared
    await approvals.admit(replica(), state)
    assert state["temp:one_verified_approvals"] == []
    assert all(
        b"connect_requests" not in f.read_bytes() for f in tmp_path.rglob("*") if f.is_file()
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "context",
    [{}, {"hussh:voice_context": None}, {"hussh:voice_context": {"voice_settings": []}}],
)
async def test_missing_or_invalid_chat_context_stays_manual(context, monkeypatch):
    from unittest.mock import AsyncMock

    from hushh_mcp.services import pod_chat_approvals as approvals

    current = AsyncMock(return_value=({"allowed": ["connect_requests"]}, 1))
    monkeypatch.setattr(approvals, "current", current)
    state = {**context, "temp:one_verified_approvals": ["direct_messages"]}
    await approvals.admit(object(), state)
    assert state["temp:one_verified_approvals"] == []
    current.assert_not_awaited()


@pytest.mark.asyncio
async def test_a_setting_is_read_without_opening_every_owner_record_again(tmp_path, monkeypatch):
    from types import SimpleNamespace
    from unittest.mock import AsyncMock

    from hushh_mcp.services import pod_session_authority
    from hushh_mcp.services.pod_commit_log import PodLogFenced
    from hushh_mcp.services.pod_recovery_projection import OwnerRecoveryProjection

    log = _log(tmp_path)
    await record_pod_config(log, hushh_id=OWNER, changes={"session_only_lockdown": True})
    # Past its bound the projection gives up, and used to replay everything on every read.
    projection = OwnerRecoveryProjection(owner=OWNER, max_records=1)
    held = AsyncMock()
    authority = SimpleNamespace(
        recovery_projection=projection, store=SimpleNamespace(_log=log), require_held=held
    )
    monkeypatch.setattr(pod_session_authority, "active_session_authority", lambda: authority)
    for idx in range(20):
        await log.append("agent_memory", {"hushh_id": OWNER, "seq_note": idx})
    assert (await resolve_pod_config(log, hushh_id=OWNER)).session_only_lockdown is True

    opened, open_record = [], log._unseal
    monkeypatch.setattr(log, "_unseal", lambda blob: opened.append(1) or open_record(blob))
    monkeypatch.setattr(log, "replay", AsyncMock(side_effect=AssertionError("whole history")))
    held.reset_mock()
    for _ in range(5):
        assert (await resolve_pod_config(log, hushh_id=OWNER)).session_only_lockdown is True
    assert opened == []
    assert held.await_count == 10

    # Another device's change is still seen, and another owner's is still not.
    other = _log(tmp_path)
    await other.append(
        POD_CONFIG_RECORD_KIND,
        {"hushh_id": OWNER, "version": 1, "config": {"session_only_lockdown": False}},
    )
    await other.append(
        POD_CONFIG_RECORD_KIND,
        {"hushh_id": OTHER, "version": 1, "config": {"session_only_lockdown": True}},
    )
    assert (await resolve_pod_config(log, hushh_id=OWNER)).session_only_lockdown is False

    # A lost lease, before or during the read, or an erased log never answers.
    for outcome in ([RuntimeError("lease lost")], [None, RuntimeError("lease lost")]):
        held.side_effect = outcome
        with pytest.raises(RuntimeError, match="lease lost"):
            await resolve_pod_config(log, hushh_id=OWNER)
    held.side_effect = None
    monkeypatch.setattr(log, "require_open", AsyncMock(side_effect=PodLogFenced("erased")))
    with pytest.raises(PodLogFenced):
        await resolve_pod_config(log, hushh_id=OWNER)
