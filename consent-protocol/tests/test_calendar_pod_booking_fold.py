"""Guest booking reads fold only new records in the private agent's log.

Guests reach PodBookingGrants.snapshot from outside, twice per reservation. A
snapshot must equal a full replay, must not decrypt the whole history on every
call, must keep the global head for compare-and-set, and must still refuse a
grant written for another owner.
"""

from __future__ import annotations

from typing import Optional

import pytest

from hushh_mcp.services.calendar_pod_booking import CLAIM_KIND, GRANT_KIND, PodBookingGrants
from hushh_mcp.services.google_connection_contract import GoogleConnectionError
from hushh_mcp.services.pod_commit_log import LocalObjectStore, PodCommitLog

OWNER = "owner-fold"


class _CountingStore(LocalObjectStore):
    def __init__(self, root: str) -> None:
        super().__init__(root)
        self.record_reads = 0

    async def get(self, key: str) -> Optional[bytes]:
        if key.startswith("records/"):
            self.record_reads += 1
        return await super().get(key)


async def test_snapshot_matches_replay_keeps_the_head_and_reads_only_new_records(tmp_path):
    store = _CountingStore(str(tmp_path))
    log = PodCommitLog(store, seal_key=b"k" * 32)
    grants = PodBookingGrants(OWNER, log, provider=object())
    for index in range(25):
        await log.append("unrelated_noise_v1", {"index": index})
    await log.append(GRANT_KIND, {"owner": OWNER, "link_id": "l1", "revision": 1})
    await log.append(CLAIM_KIND, {"owner": OWNER, "reservation_id": "r1", "link_id": "l1"})
    await log.append(GRANT_KIND, {"owner": OWNER, "link_id": "l1", "revision": 2})

    granted, claimed, head = await grants.snapshot()
    assert granted == {"l1": {"owner": OWNER, "link_id": "l1", "revision": 2}}
    assert set(claimed) == {"r1"}
    assert head == (await log.replay())[-1]["seq"]

    store.record_reads = 0
    assert await grants.snapshot() == (granted, claimed, head)
    assert store.record_reads == 0

    await log.append("unrelated_noise_v1", {"index": 99})
    store.record_reads = 0
    _, _, newer = await grants.snapshot()
    assert store.record_reads == 1 and newer == head + 1

    # Callers get their own mappings; the shared fold is not exposed.
    granted.clear()
    assert (await grants.snapshot())[0]


async def test_a_grant_for_another_owner_is_still_refused(tmp_path):
    log = PodCommitLog(LocalObjectStore(str(tmp_path)), seal_key=b"k" * 32)
    grants = PodBookingGrants(OWNER, log, provider=object())
    await log.append(GRANT_KIND, {"owner": OWNER, "link_id": "l1", "revision": 1})
    assert (await grants.snapshot())[0]
    await log.append(GRANT_KIND, {"owner": "someone-else", "link_id": "l2", "revision": 1})
    with pytest.raises(GoogleConnectionError):
        await grants.snapshot()
