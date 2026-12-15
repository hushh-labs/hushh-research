"""Restart acceleration must preserve the log's authority and erasure boundary."""

import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from hushh_mcp.services.pod_commit_log import (
    LocalObjectStore,
    PodCommitLog,
    PodLogFenced,
    PodLogTampered,
)
from hushh_mcp.services.pod_recovery_projection import KEY, OwnerRecoveryProjection

OWNER, DEK = "ha1_recovery_fixture", b"R" * 32


def log_at(path, key=DEK, owner=OWNER):
    return PodCommitLog(LocalObjectStore(str(path)), key, owner_id=owner)


async def test_restart_reads_only_tail_and_preserves_revocations(tmp_path, monkeypatch):
    log = log_at(tmp_path)
    await log.append("pod_config_v1", {"hushh_id": OWNER, "config": {"puppy_broker": True}})
    await log.append("authority_trust_v1", {"subject_id": "synthetic", "version": 1})
    await log.append("unrelated", {"synthetic": True})
    first = OwnerRecoveryProjection(owner=OWNER)
    expected = await first.replay(log)
    await log.append("authority_tombstone_v1", {"subject_id": "synthetic", "at_version": 1})
    await log.append("pod_upgrade_fence", {"incarnation": "previous", "operationId": "test"})
    await log.append("unrelated", {})
    original_get, reads = log._store.get, []

    async def get(key):
        reads.append(key)
        return await original_get(key)

    monkeypatch.setattr(log._store, "get", get)
    recovered = await OwnerRecoveryProjection(owner=OWNER).replay(log)
    assert recovered[:2] == expected
    assert [row["kind"] for row in recovered[2:]] == ["authority_tombstone_v1", "pod_upgrade_fence"]
    assert len(reads) == 3  # only the tail, including unrelated records for ancestry
    await log.fence_for_erasure(owner_id=OWNER, attempt_id="erase")
    with pytest.raises(PodLogFenced):
        await first.replay(log)


async def test_scheduled_model_reads_verified_selection_tail(tmp_path, monkeypatch):
    from hushh_mcp.services import pod_ai_selection, pod_session_authority

    log = log_at(tmp_path)
    projection = OwnerRecoveryProjection(owner=OWNER)
    authority = SimpleNamespace(
        store=SimpleNamespace(_log=log), recovery_projection=projection, require_held=AsyncMock()
    )
    monkeypatch.setattr(pod_session_authority, "_ACTIVE", authority)
    kind = pod_ai_selection.POD_AI_SELECTION_RECORD_KIND
    await log.append(kind, {"hushh_id": OWNER, "issuedAtMs": 10, "cleared": True})
    await projection.replay(log)
    monkeypatch.setattr(log, "replay", AsyncMock(side_effect=AssertionError("full owner replay")))

    # Scheduling resolves another role-aware handle to the same owner journal.
    current = log_at(tmp_path)
    monkeypatch.setattr(
        current, "replay", AsyncMock(side_effect=AssertionError("full owner replay"))
    )
    assert await pod_ai_selection.read_ai_selection(current, hushh_id=OWNER) == (None, 10)
    elsewhere = log_at(tmp_path / "elsewhere")
    assert await pod_ai_selection.read_ai_selection(elsewhere, hushh_id=OWNER) == (None, 0)
    await log.append(kind, {"hushh_id": OWNER, "issuedAtMs": 20, "provider": "broken"})
    with pytest.raises(pod_ai_selection.AiSelectionUnavailable):
        await pod_ai_selection.read_ai_selection(current, hushh_id=OWNER)


@pytest.mark.parametrize("changed", ["key", "owner", "location", "cursor", "oversize"])
async def test_checkpoint_rejects_wrong_binding_or_unverified_ancestry(tmp_path, changed):
    log = log_at(tmp_path)
    await log.append("pod_config_v1", {"hushh_id": OWNER})
    await OwnerRecoveryProjection(owner=OWNER).replay(log)
    blob = await log._store.get(KEY)
    limits = {}
    if changed == "key":
        log = log_at(tmp_path, key=b"W" * 32)
    elif changed == "owner":
        log = log_at(tmp_path, owner="ha1_foreign")
    elif changed == "location":
        log = log_at(tmp_path / "elsewhere")
        await log._store.put(KEY, blob)
    elif changed == "cursor":
        payload = log._unseal(blob)
        payload["cursor"]["sha"] = "0" * 64
        _, generation = await log._store.get_with_generation(KEY)
        await log._store.put_if_generation(KEY, log._seal(payload), generation)
    else:
        limits["max_bytes"] = len(blob) - 1
    projection = OwnerRecoveryProjection(owner=OWNER, **limits)
    with pytest.raises(PodLogTampered):
        await projection.replay(log)
    assert not projection._loaded


async def test_budget_falls_back_and_failed_tail_never_publishes(tmp_path, monkeypatch):
    log = log_at(tmp_path)
    await log.append("authority_trust_v1", {"subject_id": "synthetic"})
    await log.append("authority_tombstone_v1", {"subject_id": "synthetic"})
    bounded = OwnerRecoveryProjection(owner=OWNER, max_records=1)
    assert await bounded.replay(log) == await log.replay()
    assert bounded._uncached and await log._store.get(KEY) is None
    original = log.fold_since

    async def fenced(cursor, visit):
        await original(cursor, visit)
        await log.fence_for_erasure(owner_id=OWNER, attempt_id="race")
        await log.require_open()

    monkeypatch.setattr(log, "fold_since", fenced)
    projection = OwnerRecoveryProjection(owner=OWNER)
    with pytest.raises(PodLogFenced):
        await projection.replay(log)
    assert projection._sealed is None and await log._store.get(KEY) is None


async def test_lost_checkpoint_cas_reloads_winner_and_unconfirmed_save_retains_log(
    tmp_path, monkeypatch
):
    log = log_at(tmp_path)
    await log.append("pod_config_v1", {"hushh_id": OWNER})
    first, second = (OwnerRecoveryProjection(owner=OWNER) for _ in range(2))
    await first.replay(log)
    await second.replay(log)
    await log.append("authority_tombstone_v1", {"subject_id": "synthetic"})
    expected = await second.recover(log, force_save=True)
    assert await first.recover(log, force_save=True) == expected
    assert not first._loaded
    assert await first.replay(log) == expected and first._loaded
    original = log._store.put_if_generation

    async def uncertain(key, value, generation):
        result = await original(key, value, generation)
        if key == KEY:
            raise RuntimeError("synthetic response lost after commit")
        return result

    monkeypatch.setattr(log._store, "put_if_generation", uncertain)
    assert await first.recover(log, force_save=True) == expected
    assert not first._loaded
    assert await OwnerRecoveryProjection(owner=OWNER).replay(log) == expected
    assert [r["kind"] for r in await log.replay()] == [r["kind"] for r in expected]


async def test_actual_sealed_bound_and_original_records_are_enforced(tmp_path):
    log = log_at(tmp_path)
    await log.append("pod_config_v1", {"hushh_id": OWNER})
    records = await log.replay()
    projection = OwnerRecoveryProjection(
        owner=OWNER, max_bytes=len(json.dumps(records).encode()) + 2
    )
    assert await projection.replay(log) == records
    assert projection._uncached and await log._store.get(KEY) is None


async def test_prefix_token_store_projection_caches_tail_and_rejects_foreign_prefix(tmp_path):
    from hushh_mcp.services.pod_s3_object_store import PrefixTokenObjectStore

    backing_a = LocalObjectStore(str(tmp_path / "pod_a"))
    backing_b = LocalObjectStore(str(tmp_path / "pod_b"))

    class _FakePrefixSession:
        def __init__(self, backing: LocalObjectStore) -> None:
            self._backing = backing

    store_a = PrefixTokenObjectStore(
        "https://hub.example/api/one/pod/storage-gateway/pods/ha1_recovery_fixture",
        token_provider=lambda: ("synthetic-grant", 900),
        session=_FakePrefixSession(backing_a),
    )
    store_b = PrefixTokenObjectStore(
        "https://hub.example/api/one/pod/storage-gateway/pods/ha1_other_prefix",
        token_provider=lambda: ("synthetic-grant", 900),
        session=_FakePrefixSession(backing_b),
    )
    # Delegate async ObjectStore methods onto LocalObjectStore to verify projection location binding
    for attr in (
        "get",
        "get_with_generation",
        "get_bounded_with_generation",
        "get_bounded",
        "put",
        "put_if_generation",
        "delete",
        "list_page",
        "list_prefix",
    ):
        if hasattr(backing_a, attr):
            setattr(store_a, attr, getattr(backing_a, attr))
            setattr(store_b, attr, getattr(backing_b, attr))

    log_a = PodCommitLog(store_a, DEK, owner_id=OWNER)
    await log_a.append("pod_config_v1", {"hushh_id": OWNER, "config": {"sandbox": True}})
    recovered = await OwnerRecoveryProjection(owner=OWNER).recover(log_a)
    assert recovered is not None and len(recovered) == 1
    checkpoint_blob = await backing_a.get(KEY)
    assert checkpoint_blob is not None

    # Negative control: copying a sealed checkpoint into a different prefix URL must fail closed
    await backing_b.put(KEY, checkpoint_blob)
    log_b = PodCommitLog(store_b, DEK, owner_id=OWNER)
    with pytest.raises(PodLogTampered):
        await OwnerRecoveryProjection(owner=OWNER).replay(log_b)


async def test_prefix_token_store_cloud_run_tag_alias_rebuilds_and_rejects_foreign_hosts(
    tmp_path,
):
    from hushh_mcp.services.pod_s3_object_store import PrefixTokenObjectStore

    backing = LocalObjectStore(str(tmp_path / "pod_shared"))

    class _FakePrefixSession:
        def __init__(self, store_backing: LocalObjectStore) -> None:
            self._backing = store_backing

    def make_store(base_url: str) -> PrefixTokenObjectStore:
        store = PrefixTokenObjectStore(
            base_url,
            token_provider=lambda: ("synthetic-grant", 900),
            session=_FakePrefixSession(backing),
        )
        for attr in (
            "get",
            "get_with_generation",
            "get_bounded_with_generation",
            "get_bounded",
            "put",
            "put_if_generation",
            "delete",
            "list_page",
            "list_prefix",
        ):
            if hasattr(backing, attr):
                setattr(store, attr, getattr(backing, attr))
        return store

    prefix = f"/api/one/pod/storage-gateway/pods/{OWNER}"
    stage_log = PodCommitLog(
        make_store(f"https://stage---consent-protocol-rpphvsc3tq-uc.a.run.app{prefix}"),
        DEK,
        owner_id=OWNER,
    )
    await stage_log.append("pod_config_v1", {"hushh_id": OWNER, "config": {"sandbox": True}})
    earlier_head = await backing.get(stage_log.HEAD)
    await stage_log.append("pod_config_v1", {"hushh_id": OWNER, "config": {"sandbox": False}})
    latest_head = await backing.get(stage_log.HEAD)
    assert await OwnerRecoveryProjection(owner=OWNER).recover(stage_log) is not None

    live_log = PodCommitLog(
        make_store(f"https://consent-protocol-rpphvsc3tq-uc.a.run.app{prefix}"),
        DEK,
        owner_id=OWNER,
    )
    # Rollback negative control: a rolled-back head behind the authenticated stage--- cursor MUST raise PodLogTampered and never overwrite the checkpoint.
    (tmp_path / "pod_shared" / stage_log.HEAD).write_bytes(earlier_head)
    with pytest.raises(PodLogTampered):
        await OwnerRecoveryProjection(owner=OWNER).replay(live_log)
    preserved = live_log._unseal(await backing.get(KEY))
    assert preserved["cursor"]["seq"] == 2
    assert (
        preserved["location"]["origin"]
        == "https://stage---consent-protocol-rpphvsc3tq-uc.a.run.app"
    )

    # Positive control: when the chain reaches the authenticated cursor, shifting from Cloud Run traffic-tag origin to canonical host reseals safely.
    (tmp_path / "pod_shared" / stage_log.HEAD).write_bytes(latest_head)
    rebuilt = await OwnerRecoveryProjection(owner=OWNER).replay(live_log)
    assert [row["kind"] for row in rebuilt] == ["pod_config_v1", "pod_config_v1"]
    resealed = live_log._unseal(await backing.get(KEY))
    assert resealed["location"]["origin"] == "https://consent-protocol-rpphvsc3tq-uc.a.run.app"
    assert resealed["cursor"]["seq"] == 2

    # Negative controls: foreign Cloud Run host, double tag, non-Cloud-Run host, or different prefix must still fail closed.
    from hushh_mcp.services.pod_recovery_projection import _is_cloud_run_origin_alias_location

    assert not _is_cloud_run_origin_alias_location(
        {
            "provider": "prefix_token",
            "origin": "http://stage---consent-protocol-rpphvsc3tq-uc.a.run.app",
            "prefix": prefix,
        },
        {
            "provider": "prefix_token",
            "origin": "https://consent-protocol-rpphvsc3tq-uc.a.run.app",
            "prefix": prefix,
        },
    )
    for foreign_url in (
        f"https://other-service-rpphvsc3tq-uc.a.run.app{prefix}",
        f"https://a---b---consent-protocol-rpphvsc3tq-uc.a.run.app{prefix}",
        f"https://stage---hub.example{prefix}",
        f"https://stage---consent-protocol-rpphvsc3tq-uc.a.run.app{prefix}/other",
    ):
        foreign_log = PodCommitLog(
            make_store(foreign_url),
            DEK,
            owner_id=OWNER,
        )
        with pytest.raises(PodLogTampered):
            await OwnerRecoveryProjection(owner=OWNER).replay(foreign_log)


async def test_legacy_v1_checkpoint_upgrades_in_place_and_retains_browser_tasks(
    tmp_path, monkeypatch
):
    from dataclasses import asdict

    from hushh_mcp.services.pod_commit_log import PodLogCursor
    from hushh_mcp.services.pod_memory_replay import _location

    log = log_at(tmp_path)
    first = await log.append("pod_config_v1", {"hushh_id": OWNER})
    await log.append("browser_task_v1", {"request_id": "req_browser_1", "snapshot": {"seq": 1}})
    head = json.loads(await log._store.get(log.HEAD))
    # Write a legacy schema-less v1 checkpoint missing browser_task_v1.
    legacy_payload = {
        "kind": KEY,
        "owner": OWNER,
        "location": _location(log),
        "cursor": asdict(PodLogCursor(head["seq"], head["key"], head["sha"])),
        "records": [first],
    }
    await log._store.put(KEY, log._seal(legacy_payload))

    upgraded = await OwnerRecoveryProjection(owner=OWNER).replay(log)
    assert [row["kind"] for row in upgraded] == ["pod_config_v1", "browser_task_v1"]

    # Subsequent restart reads only the tail (0 historical record fetches when unchanged).
    reads: list[str] = []
    original_get = log._store.get

    async def spy_get(key: str):
        reads.append(key)
        return await original_get(key)

    monkeypatch.setattr(log._store, "get", spy_get)
    warm = await OwnerRecoveryProjection(owner=OWNER).replay(log)
    assert [row["kind"] for row in warm] == ["pod_config_v1", "browser_task_v1"]
    assert reads == []


async def test_dispatch_journal_seeds_from_recovery_projection_without_cold_record_reads(
    tmp_path, monkeypatch
):
    from hushh_mcp.services import pod_session_authority
    from hushh_mcp.services.pod_browser.contracts import BrowserBinding, BrowserRefused
    from hushh_mcp.services.pod_browser.dispatch_journal import BrowserDispatchJournal

    log = log_at(tmp_path)
    for idx in range(5):
        await log.append("conversation_event_v1", {"seq": idx})
    bound = BrowserBinding(
        owner_id=OWNER,
        pod_id="pod",
        incarnation="inc_1",
        task_id="browser_" + "1" * 32,
        environment="development",
        expires_at=9_999_999_999,
    )
    seed_journal = BrowserDispatchJournal(log, key=b"J" * 32, owner_id=OWNER, pod_id="pod")
    commit = seed_journal.commitment(bound, "action", {"seq": 1})
    await seed_journal.begin(bound, "action", commit)
    await seed_journal.settle(bound, "action", commit, uncertain=False)

    projection = OwnerRecoveryProjection(owner=OWNER)
    await projection.replay(log)

    class _ActiveAuthority:
        recovery_projection = projection

        async def require_held(self) -> None:
            return None

    monkeypatch.setattr(
        pod_session_authority, "active_session_authority", lambda: _ActiveAuthority()
    )

    record_reads: list[str] = []
    head_reads = 0
    original_get = log._store.get
    original_get_gen = log._store.get_with_generation

    async def spy_get(key: str):
        if key.startswith("records/"):
            record_reads.append(key)
        return await original_get(key)

    async def spy_get_gen(key: str):
        nonlocal head_reads
        if key == log.HEAD:
            head_reads += 1
        return await original_get_gen(key)

    monkeypatch.setattr(log._store, "get", spy_get)
    monkeypatch.setattr(log._store, "get_with_generation", spy_get_gen)

    warm_journal = BrowserDispatchJournal(log, key=b"J" * 32, owner_id=OWNER, pod_id="pod")
    for _ in range(10):
        await warm_journal.require_settled(bound, lane="network")
    assert record_reads == []
    assert head_reads <= 2
    with pytest.raises(BrowserRefused, match="ACTION_REPLAY"):
        await warm_journal.begin(bound, "action", commit)


async def test_schema_v3_checkpoint_preserves_zero_cold_startup_and_seals_session_projection(
    tmp_path, monkeypatch
):
    from dataclasses import asdict

    from hushh_mcp.services import pod_session_authority
    from hushh_mcp.services.pod_browser.session_projection import (
        SESSION_PROJECTION_KEY,
        SessionProjection,
        refresh_projection,
    )
    from hushh_mcp.services.pod_commit_log import PodLogCursor
    from hushh_mcp.services.pod_memory_replay import _location

    log = log_at(tmp_path)
    first = await log.append("pod_config_v1", {"hushh_id": OWNER})
    site = "a" * 64
    obj_key = "browser/sessions/" + "b" * 32 + ".bin"
    digest = "c" * 64
    await log.append(
        "browser_session_v1",
        {"site": site, "generation": 0, "operation": "intent", "object": obj_key},
    )
    await log.append(
        "browser_session_v1",
        {
            "site": site,
            "generation": 0,
            "operation": "publish",
            "object": obj_key,
            "digest": digest,
            "size": 64,
        },
    )
    head = json.loads(await log._store.get(log.HEAD))
    # Existing schema=3 checkpoint MUST boot immediately with ZERO cold record reads.
    v3_payload = {
        "kind": KEY,
        "owner": OWNER,
        "location": _location(log),
        "schema": 3,
        "cursor": asdict(PodLogCursor(head["seq"], head["key"], head["sha"])),
        "records": [first],
    }
    await log._store.put(KEY, log._seal(v3_payload))

    record_reads: list[str] = []
    original_get = log._store.get

    async def spy_get(key: str):
        if key.startswith("records/"):
            record_reads.append(key)
        return await original_get(key)

    monkeypatch.setattr(log._store, "get", spy_get)

    projection = OwnerRecoveryProjection(owner=OWNER)
    startup_rows = await projection.replay(log)
    assert [row["kind"] for row in startup_rows] == ["pod_config_v1"]
    assert projection.schema_version == 3
    assert record_reads == []  # Startup stayed inside the fast checkpoint path!

    class _ActiveAuthority:
        recovery_projection = projection

        async def require_held(self) -> None:
            return None

    monkeypatch.setattr(
        pod_session_authority, "active_session_authority", lambda: _ActiveAuthority()
    )

    # First session refresh on a schema-3 owner builds projections/browser-session-v1.bin once.
    initial, cursor = await refresh_projection(log, None, SessionProjection())
    assert len(record_reads) == 3
    assert cursor is not None and cursor.seq == head["seq"]
    assert initial.sites[site].object_key == obj_key
    session_blob = await log._store.get(SESSION_PROJECTION_KEY)
    assert session_blob is not None

    # Subsequent session refreshes across restarts read 0 historical records.
    record_reads.clear()
    warm, warm_cursor = await refresh_projection(log, None, SessionProjection())
    assert record_reads == []
    assert warm_cursor == cursor
    assert warm.sites[site].object_key == obj_key
    assert warm.sites[site].digest == digest

    # Negative control: copying browser-session-v1.bin to another location raises PodLogTampered.
    foreign_log = log_at(tmp_path / "foreign")
    await foreign_log._store.put(SESSION_PROJECTION_KEY, session_blob)
    monkeypatch.setattr(pod_session_authority, "active_session_authority", lambda: None)
    with pytest.raises(PodLogTampered):
        await refresh_projection(foreign_log, None, SessionProjection())

    # Fresh schema=4 owner seeds SessionProjection directly in memory without reading records/.
    fresh_log = log_at(tmp_path / "fresh_v4")
    await fresh_log.append(
        "browser_session_v1",
        {"site": site, "generation": 0, "operation": "intent", "object": obj_key},
    )
    v4_projection = OwnerRecoveryProjection(owner=OWNER)
    await v4_projection.replay(fresh_log)
    assert v4_projection.schema_version == 4

    class _V4Authority:
        recovery_projection = v4_projection

        async def require_held(self) -> None:
            return None

    monkeypatch.setattr(pod_session_authority, "active_session_authority", lambda: _V4Authority())
    v4_reads: list[str] = []
    orig_fresh_get = fresh_log._store.get

    async def spy_fresh(key: str):
        if key.startswith("records/"):
            v4_reads.append(key)
        return await orig_fresh_get(key)

    monkeypatch.setattr(fresh_log._store, "get", spy_fresh)
    v4_seeded, _ = await refresh_projection(fresh_log, None, SessionProjection())
    assert v4_reads == []
    assert v4_seeded.objects[site] == {obj_key}


async def test_restart_rebuilds_mailboxes_past_legacy_checkpoint(tmp_path, monkeypatch):
    from hushh_mcp.services import pod_recovery_projection as projection
    from hushh_mcp.services.pod_connector_credentials import (
        ACCOUNT_CLEARED_KIND,
        ACCOUNT_RECORD_KIND,
        RECORD_KIND,
    )

    log = log_at(tmp_path)
    for kind, slot in (
        (RECORD_KIND, "default"),
        (ACCOUNT_RECORD_KIND, "retained"),
        (ACCOUNT_RECORD_KIND, "removed"),
        (ACCOUNT_CLEARED_KIND, "removed"),
    ):
        await log.append(kind, {"slot": slot})

    with monkeypatch.context() as legacy:
        legacy.setattr(projection, "KEY", projection.LEGACY_KEY)
        legacy.setattr(projection, "record_kinds", lambda: {RECORD_KIND})
        assert len(await OwnerRecoveryProjection(owner=OWNER).replay(log)) == 1

    expected = await log.replay()
    for _ in range(2):
        assert await OwnerRecoveryProjection(owner=OWNER).replay(log) == expected


async def test_cold_projection_parallel_prefetch_preserves_orphan_tamper_and_byte_bounds(
    tmp_path,
):
    import asyncio
    import secrets
    import time

    from hushh_mcp.services.pod_commit_log import PodLogConflict
    from hushh_mcp.services.pod_s3_object_store import PrefixTokenObjectStore

    backing = LocalObjectStore(str(tmp_path / "remote_backing"))
    writer = PodCommitLog(backing, DEK, owner_id=OWNER)
    for idx in range(120):
        kind = "browser_task_v1" if idx % 10 == 0 else "conversation_event_v1"
        await writer.append(kind, {"idx": idx, "request_id": f"req_{idx}"})

    # Plant a lost-CAS orphan sharing seq=60 and an unreferenced future orphan at seq=999.
    records_dir = tmp_path / "remote_backing" / "records"
    orphan_same_seq = "records/000000000060-deadbeef.bin"
    orphan_future_seq = "records/000000000999-deadbeef.bin"
    (tmp_path / "remote_backing" / orphan_same_seq).write_bytes(secrets.token_bytes(96))
    (tmp_path / "remote_backing" / orphan_future_seq).write_bytes(secrets.token_bytes(96))
    assert records_dir.is_dir()

    def _make_remote_prefix_store(*, delay_s: float = 0.012):
        state = {"in_flight": 0, "max_in_flight": 0, "reads": [], "list_calls": []}
        store = PrefixTokenObjectStore(
            "https://hub.example/api/one/pod/storage-gateway/pods/ha1_recovery_fixture",
            token_provider=lambda: ("synthetic-grant", 900),
            session=object(),
        )

        async def _get(key: str):
            state["reads"].append(key)
            state["in_flight"] += 1
            state["max_in_flight"] = max(state["max_in_flight"], state["in_flight"])
            try:
                await asyncio.sleep(delay_s)
                return await backing.get(key)
            finally:
                state["in_flight"] -= 1

        async def _list_page(prefix: str, cursor: str = "", limit: int = 100):
            state["list_calls"].append((prefix, cursor, limit))
            root = tmp_path / "remote_backing" / prefix
            names = sorted(
                f"{prefix}/{p.name}"
                for p in root.glob("*.bin")
                if p.is_file() and not p.name.endswith(".gen")
            )
            filtered = [n for n in names if not cursor or n > cursor]
            sliced = filtered[:limit]
            next_cur = sliced[-1] if len(filtered) > limit and sliced else ""
            return sliced, next_cur

        store.get = _get  # type: ignore[method-assign]
        store.get_with_generation = backing.get_with_generation  # type: ignore[method-assign]
        store.get_bounded_with_generation = backing.get_bounded_with_generation  # type: ignore[method-assign]
        store.put = backing.put  # type: ignore[method-assign]
        store.put_if_generation = backing.put_if_generation  # type: ignore[method-assign]
        store.delete = backing.delete  # type: ignore[method-assign]
        store.list_page = _list_page  # type: ignore[method-assign]
        return store, state

    remote, remote_state = _make_remote_prefix_store(delay_s=0.012)
    reader_log = PodCommitLog(remote, DEK, owner_id=OWNER)
    started = time.monotonic()
    recovered = await OwnerRecoveryProjection(owner=OWNER).replay(reader_log)
    elapsed = time.monotonic() - started

    # Sequential 120 * 12ms = 1.44s; parallel 24-way prefetch finishes well under 0.5s.
    assert elapsed < 0.65, f"expected parallel prefetch speedup, took {elapsed:.3f}s"
    assert remote_state["max_in_flight"] >= 12
    assert len(recovered) == 12
    assert await backing.get(KEY) is not None
    assert orphan_same_seq not in remote_state["reads"]
    assert orphan_future_seq not in remote_state["reads"]
    head_obj = json.loads((await backing.get(writer.HEAD)).decode("utf-8"))
    assert reader_log._get_cached_blob(head_obj["key"]) is not None

    # Byte-limit cap must raise PodLogConflict, never PodLogTampered("missing record").
    capped_store, _ = _make_remote_prefix_store(delay_s=0.002)
    capped_log = PodCommitLog(
        capped_store,
        DEK,
        owner_id=OWNER,
        cache_immutable_records=False,
    )
    with pytest.raises(PodLogConflict, match="byte limit"):
        await capped_log.replay_since(None, max_bytes=1024)

    # Fallback store without list_page still replays accurately.
    class _NoListStore:
        def __getattr__(self, name: str):
            if name == "list_page":
                raise AttributeError(name)
            return getattr(backing, name)

    fallback_log = PodCommitLog(_NoListStore(), DEK, owner_id=OWNER)
    assert len(await fallback_log.replay()) == 120

    # Negative control: flipping a byte in seq=45 under parallel prefetch fails closed.
    victim = sorted(
        p for p in records_dir.glob("000000000045-*.bin") if not p.name.endswith(".gen")
    )[0]
    corrupted = bytearray(victim.read_bytes())
    corrupted[-4] ^= 0xFF
    victim.write_bytes(bytes(corrupted))

    tampered_store, _ = _make_remote_prefix_store(delay_s=0.002)
    tampered_log = PodCommitLog(tampered_store, DEK, owner_id=OWNER)
    with pytest.raises(PodLogTampered):
        await tampered_log.replay()
    assert len(tampered_log._blob_cache) == 0
