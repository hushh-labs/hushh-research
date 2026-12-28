"""Bounded-memory reverse fold of full owner-encrypted session revisions."""

import json
from typing import Any


def encoded_bytes(row: dict) -> int:
    """What one row adds to the encoded list of all rows, with its separator."""
    return len(json.dumps(row).encode()) + 2


class SessionFold:
    """``baseline_bytes`` is the ``encoded_bytes`` total of ``baseline``, when known."""

    def __init__(
        self, *, owner: str, hushh_id: str, baseline: dict, baseline_bytes: int | None = None
    ):
        from hushh_mcp.one_adk.pod_adk_session_repository import _count_live_and_tombstone

        self.owner, self.hushh_id = owner, hushh_id
        self.baseline = baseline
        self.latest: dict = {}
        self.expected: dict = {}
        self.live, self.tombstones = _count_live_and_tombstone(baseline)
        self.bytes = (
            sum(map(encoded_bytes, baseline.values())) if baseline_bytes is None else baseline_bytes
        )

    def visit(self, record: dict) -> None:
        from hushh_mcp.one_adk.pod_adk_session_repository import (
            _KIND,
            PodAdkSessionRepository,
            PodAdkSessionUnavailable,
        )

        if record.get("kind") != _KIND:
            return
        p = record.get("payload")
        if (
            not isinstance(p, dict)
            or type(p.get("format")) is not int
            or p["format"] != 1
            or p.get("owner") != self.owner
            or p.get("hushhId") != self.hushh_id
            or type(p.get("previous")) is not int
            or p["previous"] < 0
        ):
            raise PodAdkSessionUnavailable("Pod conversation record invalid.")
        PodAdkSessionRepository._validate_identity(p.get("app"), p.get("session"))
        key = p["app"], p["session"]
        row: Any
        if p.get("operation") == "delete":
            if key in self.expected:
                raise PodAdkSessionUnavailable("Pod conversation is deleted.")
            row = {"revision": p["previous"] + 1, "deleted": True, "session_id": p["session"]}
        elif p.get("operation") == "write":
            row = p.get("record")
            if (
                not isinstance(row, dict)
                or type(row.get("revision")) is not int
                or row["revision"] != p["previous"] + 1
                or row.get("session_id") != p["session"]
            ):
                raise PodAdkSessionUnavailable("Pod conversation record invalid.")
            PodAdkSessionRepository._validate_payload(
                {k: row.get("payload_" + k) for k in ("ciphertext", "iv", "tag", "algorithm")}
            )
            order = row.get("_sequence", record["seq"])
            if type(order) is not int or not 0 < order <= record["seq"]:
                raise PodAdkSessionUnavailable("Pod conversation order invalid.")
            row = {**row, "_sequence": order}
        else:
            raise PodAdkSessionUnavailable("Pod conversation operation invalid.")
        if key in self.expected:
            if p["previous"] + 1 != self.expected[key]:
                raise PodAdkSessionUnavailable("Pod conversation revision invalid.")
        else:
            self.latest[key] = row
            self._count(row, 1)
            if key in self.baseline:
                self._count(self.baseline[key], -1)
            self._check_capacity()
        self.expected[key] = p["previous"]

    def _count(self, row: dict, change: int) -> None:
        self.bytes += change * encoded_bytes(row)
        if row.get("deleted") is True:
            self.tombstones += change
        else:
            self.live += change

    def _check_capacity(self):
        from hushh_mcp.one_adk.pod_adk_session_repository import (
            _MAX_PROJECTION_BYTES,
            _MAX_SESSIONS,
            _MAX_TOMBSTONES,
            PodAdkSessionCapacityReached,
        )

        if (
            self.live > _MAX_SESSIONS
            or self.tombstones > _MAX_TOMBSTONES
            or self.bytes > _MAX_PROJECTION_BYTES
        ):
            raise PodAdkSessionCapacityReached("Pod conversation capacity reached.")

    def finish(self) -> dict:
        from hushh_mcp.one_adk.pod_adk_session_repository import PodAdkSessionUnavailable

        for key, expected in self.expected.items():
            previous = self.baseline.get(key)
            if (previous and previous.get("deleted")) or expected != (
                previous["revision"] if previous else 0
            ):
                raise PodAdkSessionUnavailable("Pod conversation checkpoint ancestry invalid.")
        return {**self.baseline, **self.latest}
