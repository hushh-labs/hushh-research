# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Sentinel may release an intent only after the audit chain is durable."""

import hashlib
import json
import os
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch

import pytest
from google.api_core.exceptions import PreconditionFailed

from hushh_mcp.operons.agent_sandbox.tamper_evident_audit import (
    AuditEntry,
    TamperEvidentAuditLedger,
)
from hushh_mcp.services.agent_sandbox.sentinel_egress_proxy import (
    AUDIT_UNAVAILABLE,
    SentinelEgressError,
)
from hushh_mcp.services.agent_sandbox.sentinel_proxy_server import (
    DurableAuditSink,
    build_sentinel_readiness_payload,
)
from hushh_mcp.services.sentinel_audit_sink import gcs_archive


def test_audit_rotation_recovery_and_storage_refusal(tmp_path: Path) -> None:
    key = b"A" * 32
    path = tmp_path / "audit.jsonl"
    archived: list[Path] = []
    replay = TamperEvidentAuditLedger(key)

    def archive(segment: Path, metadata: dict[str, str]) -> None:
        data = segment.read_bytes()
        rows = [AuditEntry(**json.loads(line)) for line in data.splitlines()]
        assert metadata["sha256"] == hashlib.sha256(data).hexdigest()
        assert int(metadata["first_seq"]) == rows[0].seq
        assert int(metadata["last_seq"]) == rows[-1].seq
        assert metadata["prev_hash"] == rows[0].prev_hash
        assert metadata["head_hash"] == rows[-1].entry_hash
        replay._entries.extend(rows)
        archived.append(segment)

    def open_sink() -> DurableAuditSink:
        return DurableAuditSink(
            key, audit_log_path=path, segment_bytes=16384, recent_limit=64, archive=archive
        )

    sink = open_sink()

    def write(index: int) -> AuditEntry:
        return sink.append(
            lease_id="lease", owner_id="owner", event_type="intent", payload={"index": index}
        )

    def probe() -> int:
        return int(build_sentinel_readiness_payload(audit_sink=sink, uid=1000)["audit_entries"])

    count = 1200
    start = time.monotonic()
    try:
        with (
            patch.object(sink, "entries_for_lease", side_effect=AssertionError("readiness scan")),
            patch.object(sink, "verify_chain", side_effect=AssertionError("full verification")),
            ThreadPoolExecutor(max_workers=16) as pool,
        ):
            writes = [pool.submit(write, i) for i in range(count)]
            for i, future in enumerate(writes, 1):
                future.result(timeout=10)
                if i % 64 == 0:
                    assert i <= probe() <= count
            assert probe() == count
        assert len(sink.entries()) == 64
        print(f"Sentinel audit: {count / (time.monotonic() - start):.1f} events/s")
    finally:
        sink.close()

    print(f"Sentinel audit segments: {len(archived)}")
    assert len(archived) > 2 and all(not segment.exists() for segment in archived)
    assert len(replay.entries()) == count
    sink = open_sink()
    try:
        assert probe() == count
        assert write(count).seq == count + 1
    finally:
        sink.close()
    replay.verify_chain()
    assert sorted(row.payload["index"] for row in replay.entries()) == list(range(count + 1))

    def check_refusal() -> None:
        for action in (probe, lambda: write(0)):
            with pytest.raises(SentinelEgressError) as failure:
                action()
            assert (failure.value.status, failure.value.code) == (503, AUDIT_UNAVAILABLE)

    offline = tmp_path / "offline.jsonl"
    with patch("google.cloud.storage.Client") as client:
        upload = gcs_archive("test-archive")
        blob = client.return_value.bucket.return_value.blob.return_value

    def uploaded(filename: str, **kwargs: object) -> None:
        assert kwargs["if_generation_match"] == 0
        blob.size = Path(filename).stat().st_size
        blob.generation = 9

    blob.upload_from_filename.side_effect = uploaded
    blob.download_as_bytes.return_value = b"bad readback"
    sink = DurableAuditSink(key, audit_log_path=offline, segment_bytes=1, archive=upload)
    try:
        with pytest.raises(SentinelEgressError) as failure:
            write(0)
        assert (failure.value.status, failure.value.code) == (503, AUDIT_UNAVAILABLE)
        (sealed,) = tmp_path.glob("offline.jsonl.*.sealed")
        assert sealed.stat().st_size > 0
        check_refusal()
    finally:
        sink.close()

    # The write reached storage but the verification failed before checkpointing.
    blob.upload_from_filename.side_effect = PreconditionFailed("exists")
    blob.download_as_bytes.return_value = sealed.read_bytes()
    sink = DurableAuditSink(key, audit_log_path=offline, archive=upload)
    try:
        assert probe() == 1 and not sealed.exists()
        assert blob.download_as_bytes.call_args.kwargs["if_generation_match"] == 9
    finally:
        sink.close()

    sink = DurableAuditSink(key, audit_log_path=tmp_path / "full.jsonl")
    try:
        with patch.object(os, "fsync", side_effect=OSError("disk full")):
            with pytest.raises(SentinelEgressError) as failure:
                write(0)
        assert (failure.value.status, failure.value.code) == (503, AUDIT_UNAVAILABLE)
        check_refusal()
    finally:
        sink.close()
