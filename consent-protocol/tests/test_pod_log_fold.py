"""Status reads fold only new records, and equal a full replay of the history.

Every converted reader is checked against the same reader run over the full
verified replay, on a synthetic log, before and after more records land. The
incremental case also proves the second read touches only the new records, and
the erasure case proves a cached fold never returns data after the fence.
"""

from __future__ import annotations

import time
from typing import Any, Optional

import pytest

from hushh_mcp.services import pod_circle_rules, pod_log_fold
from hushh_mcp.services.pod_ai_selection import (
    POD_AI_SELECTION_RECORD_KIND,
    read_ai_selection,
    read_selection_state,
    selection_fold,
    selection_from_records,
    selection_state_from_records,
)
from hushh_mcp.services.pod_background_prep import (
    WAKE_BUDGET_RECORD_KIND,
    count_wakes_for_day,
)
from hushh_mcp.services.pod_circle_rules import (
    CIRCLE_RECEIPT_RECORD_KIND,
    CIRCLE_RULES_RECORD_KIND,
    count_fulfillments_last_24h,
    list_circle_rules,
    receipts_from_records,
    rules_from_records,
)
from hushh_mcp.services.pod_commit_log import LocalObjectStore, PodCommitLog, PodLogFenced
from hushh_mcp.services.pod_connector_credentials import (
    CLEARED_KIND,
    RECORD_KIND,
    credentials_from_records,
    read_connector_credentials,
)
from hushh_mcp.services.pod_mail_private_state import latest_mail_state

KEY = b"f" * 32
OWNER = "synthetic-owner"
# Today (UTC), the only day the wake budget asks about in production.
DAY = time.strftime("%Y-%m-%d", time.gmtime())


class _CountingStore(LocalObjectStore):
    """Counts sealed record reads, so a test can tell a fold from a full replay."""

    def __init__(self, root: str) -> None:
        super().__init__(root)
        self.record_reads = 0

    async def get(self, key: str) -> Optional[bytes]:
        if key.startswith("records/"):
            self.record_reads += 1
        return await super().get(key)


def _credential(connector: str, generation: int, issued: int) -> dict[str, Any]:
    return {
        "hushh_id": OWNER,
        "version": 1,
        "credentialId": f"cred-{connector}-{generation}",
        "connectorId": connector,
        "provider": "google",
        "accountSubject": "subject",
        "grantedScopes": ["scope.read"],
        "refreshToken": f"synthetic-refresh-{generation}",
        "clientProfile": "",
        "clientId": "",
        "clientSecret": None,
        "mcp": None,
        "accountId": "",
        "accountEmail": "",
        "generation": generation,
        "status": "connected",
        "connectedAtMs": issued,
        "issuedAtMs": issued,
    }


async def _seed(log: PodCommitLog, *, round_: int) -> None:
    base = 1_000 * (round_ + 1)
    await log.append("unrelated_noise_v1", {"blob": "x" * 64, "round": round_})
    await log.append(RECORD_KIND, _credential("calendar", round_ + 1, base))
    await log.append(RECORD_KIND, _credential("drive", round_ + 1, base + 1))
    if round_ == 1:
        await log.append(CLEARED_KIND, {"hushh_id": OWNER, "connectorId": "drive"})
    await log.append(
        POD_AI_SELECTION_RECORD_KIND,
        {"hushh_id": OWNER, "provider": "openai", "apiKey": "synthetic", "issuedAtMs": base},
    )
    if round_ == 1:
        await log.append(
            POD_AI_SELECTION_RECORD_KIND,
            {
                "hushh_id": OWNER,
                "cleared": True,
                "preserveSaved": True,
                "issuedAtMs": base + 5,
                "verifiedDefault": {"model": "synthetic"},
            },
        )
    await log.append(
        CIRCLE_RULES_RECORD_KIND,
        {"hushh_id": OWNER, "version": 1, "rules": [], "recorded_at_ms": base},
    )
    await log.append(
        CIRCLE_RECEIPT_RECORD_KIND,
        {
            "hushh_id": OWNER,
            "receipt": {"decision": "auto_approve", "matched_rule_id": "r1"},
            "recorded_at_ms": base,
        },
    )
    await log.append(WAKE_BUDGET_RECORD_KIND, {"hushh_id": OWNER, "day": DAY})
    await log.append(
        "mail_private_state_v1",
        {"scope": ["u", "a", "c", "tracking"], "revision": round_ + 1, "sealed": {"n": "s"}},
    )


async def _assert_matches_full_replay(log: PodCommitLog) -> None:
    full = await log.replay()
    assert await read_connector_credentials(log, hushh_id=OWNER) == credentials_from_records(
        full, hushh_id=OWNER
    )
    assert await read_ai_selection(log, hushh_id=OWNER) == selection_from_records(
        full, hushh_id=OWNER, strict=True
    )
    assert await read_selection_state(log, hushh_id=OWNER) == selection_state_from_records(
        full, hushh_id=OWNER
    )
    owner_selection = [
        r["payload"]
        for r in full
        if r["kind"] == POD_AI_SELECTION_RECORD_KIND and r["payload"].get("hushh_id") == OWNER
    ]
    fold, _ = await selection_fold(log, hushh_id=OWNER)
    newest = owner_selection[-1]
    assert fold.receipt_seen
    assert fold.default_receipt == (
        newest.get("verifiedDefault") if newest.get("cleared") is True else None
    )
    assert await list_circle_rules(log, hushh_id=OWNER) == (
        rules_from_records(full, hushh_id=OWNER),
        receipts_from_records(full, hushh_id=OWNER),
    )
    expected_wakes = sum(
        1
        for record in full
        if record["kind"] == WAKE_BUDGET_RECORD_KIND and record["payload"]["day"] == DAY
    )
    assert await count_wakes_for_day(log, hushh_id=OWNER, day_key=DAY) == expected_wakes
    scope = ["u", "a", "c", "tracking"]
    newest = next(
        (r["payload"] for r in reversed(full) if r["kind"] == "mail_private_state_v1"), None
    )
    assert await latest_mail_state(log, scope) == (
        {"revision": newest["revision"], "sealed": newest["sealed"]} if newest else None,
        full[-1]["seq"],
    )


@pytest.mark.asyncio
async def test_folded_readers_equal_full_replay_and_read_only_new_records(tmp_path):
    store = _CountingStore(str(tmp_path / "log"))
    log = PodCommitLog(store, KEY, owner_id=OWNER)
    await _seed(log, round_=0)
    await _assert_matches_full_replay(log)

    await _seed(log, round_=1)
    head_before = (await log.replay())[-1]["seq"]
    await _assert_matches_full_replay(log)

    # Once every fold is warm, a new commit costs each reader only that record.
    await log.append("unrelated_noise_v1", {"round": 2})
    store.record_reads = 0
    await read_connector_credentials(log, hushh_id=OWNER)
    await read_ai_selection(log, hushh_id=OWNER)
    await count_wakes_for_day(log, hushh_id=OWNER, day_key=DAY)
    await latest_mail_state(log, ["u", "a", "c", "tracking"])
    await list_circle_rules(log, hushh_id=OWNER)
    assert head_before > 10
    assert store.record_reads == 5  # one new record per reader, never the history


@pytest.mark.asyncio
async def test_cached_fold_never_returns_after_erasure_fence(tmp_path):
    log = PodCommitLog(LocalObjectStore(str(tmp_path / "log")), KEY, owner_id=OWNER)
    await _seed(log, round_=0)
    current, _floors = await read_connector_credentials(log, hushh_id=OWNER)
    assert current  # warm cache holds a credential

    await log.fence_for_erasure(owner_id=OWNER, attempt_id="synthetic-attempt")
    # No decrypted fold (credentials included) outlives the fence in memory.
    assert not pod_log_fold._CACHE.get(log)
    with pytest.raises(PodLogFenced):
        await read_connector_credentials(log, hushh_id=OWNER)
    with pytest.raises(PodLogFenced):
        await latest_mail_state(log, ["u", "a", "c", "tracking"])


@pytest.mark.asyncio
async def test_failed_fold_drops_cache_and_next_read_refolds_from_origin(tmp_path, monkeypatch):
    log = PodCommitLog(LocalObjectStore(str(tmp_path / "log")), KEY, owner_id=OWNER)
    await _seed(log, round_=0)
    await count_wakes_for_day(log, hushh_id=OWNER, day_key=DAY)

    real = log.fold_since
    cursors: list[Any] = []

    async def failing(cursor, visit):
        cursors.append(cursor)
        raise RuntimeError("synthetic storage failure")

    monkeypatch.setattr(log, "fold_since", failing)
    with pytest.raises(RuntimeError):
        await count_wakes_for_day(log, hushh_id=OWNER, day_key=DAY)
    assert cursors[-1] is not None  # the failing read was incremental

    async def recording(cursor, visit):
        cursors.append(cursor)
        return await real(cursor, visit)

    monkeypatch.setattr(log, "fold_since", recording)
    assert await count_wakes_for_day(log, hushh_id=OWNER, day_key=DAY) == 1
    assert cursors[-1] is None  # no trusted value survived the failure


@pytest.mark.asyncio
async def test_reducer_must_not_see_records_from_a_refused_fold(tmp_path, monkeypatch):
    log = PodCommitLog(LocalObjectStore(str(tmp_path / "log")), KEY, owner_id=OWNER)
    await log.append("k", {"n": 1})
    seen: list[int] = []

    def reducer(state: tuple[int, ...], batch: Any) -> tuple[int, ...]:
        seen.extend(record["payload"]["n"] for record in batch)
        return (*state, *(record["payload"]["n"] for record in batch))

    async def fold() -> tuple[tuple[int, ...], int]:
        return await pod_log_fold.fold_kinds(
            log, kinds=frozenset({"k"}), key="t", initial=(), reducer=reducer
        )

    assert await fold() == ((1,), 1)
    await log.append("k", {"n": 2})
    real = log.fold_since

    async def visits_then_refuses(cursor, visit):
        await real(cursor, visit)  # the visitor saw record 2 provisionally
        raise PodLogFenced("synthetic late fence")

    monkeypatch.setattr(log, "fold_since", visits_then_refuses)
    with pytest.raises(PodLogFenced):
        await fold()
    assert seen == [1]  # record 2 never reached the reducer


@pytest.mark.asyncio
async def test_cached_folds_stay_bounded_and_still_equal_full_replay(tmp_path):
    log = PodCommitLog(LocalObjectStore(str(tmp_path / "log")), KEY, owner_id=OWNER)
    now_ms = pod_circle_rules._now_ms()
    old_ms = now_ms - 10 * 24 * 60 * 60 * 1000
    for index in range(130):
        recorded = old_ms + index if index < 120 else now_ms - index
        await log.append(
            CIRCLE_RECEIPT_RECORD_KIND,
            {
                "hushh_id": OWNER,
                "receipt": {"decision": "auto_approve", "matched_rule_id": f"r{index % 3}"},
                "recorded_at_ms": recorded,
            },
        )
    for day in ("2020-01-01", "2020-01-02", DAY):
        await log.append(WAKE_BUDGET_RECORD_KIND, {"hushh_id": OWNER, "day": day})
    full = await log.replay()

    assert await list_circle_rules(log, hushh_id=OWNER) == (
        rules_from_records(full, hushh_id=OWNER),
        receipts_from_records(full, hushh_id=OWNER),
    )
    (kept, _cutoff), _ = await pod_circle_rules._circle_records_state(log)
    assert len(kept) == 100  # newest 100 receipts, not all 130
    # A window older than what the cache kept is answered from the full history.
    for window_now in (now_ms, old_ms + 60_000):
        records = await pod_circle_rules._circle_records(
            log, window_start_ms=window_now - 24 * 60 * 60 * 1000
        )
        assert count_fulfillments_last_24h(
            records, hushh_id=OWNER, now_ms=window_now
        ) == count_fulfillments_last_24h(full, hushh_id=OWNER, now_ms=window_now)

    # Old days are pruned from the cached count, but asking for one stays exact.
    assert await count_wakes_for_day(log, hushh_id=OWNER, day_key="2020-01-01") == 1
    entries = pod_log_fold._CACHE.get(log) or {}
    wake_state = next(
        entry.value for slot, entry in entries.items() if slot[1][0] == "background_wakes"
    )
    assert "2020-01-01" not in wake_state[0][0]
