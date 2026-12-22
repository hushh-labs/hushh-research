"""Bounded, sealed acceleration of existing owner-log recovery reducers.

The log remains authoritative. Every use verifies the tail against the saved
cursor and the live erasure fence. No conversation, Files or PKM ledger moves.
"""

from __future__ import annotations

import asyncio
import json
import logging
import re
from dataclasses import asdict
from typing import Any

from hushh_mcp.services.pod_bounded_object import ObjectReadTooLarge
from hushh_mcp.services.pod_commit_log import PodLogCursor, PodLogTampered
from hushh_mcp.services.pod_memory_replay import _location
from hushh_mcp.services.pod_object_version import ABSENT

# A v1 cursor can be past mailbox records that v1 never retained.
LEGACY_KEY = "projections/owner-recovery-v1.bin"
KEY = "projections/owner-recovery-v2.bin"
SCHEMA_VERSION = 4
MIN_STARTUP_SCHEMA_VERSION = 3
MAX_RECORDS = 10_000
MAX_BYTES = 8 * 1024 * 1024
INTERVAL = 64
logger = logging.getLogger(__name__)
_CLOUD_RUN_ORIGIN_RE = re.compile(
    r"^https://(?:(?P<tag>[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)---)?"
    r"(?P<host>[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.a\.run\.app)$"
)


def _is_cloud_run_origin_alias_location(saved_location: object, current_location: object) -> bool:
    """Allow safe log replay rebuild when only a Cloud Run traffic-tag prefix shifted."""
    if not isinstance(saved_location, dict) or not isinstance(current_location, dict):
        return False
    if (
        saved_location.get("provider") != "prefix_token"
        or current_location.get("provider") != "prefix_token"
        or set(saved_location) != {"provider", "origin", "prefix"}
        or set(current_location) != {"provider", "origin", "prefix"}
        or saved_location.get("prefix") != current_location.get("prefix")
    ):
        return False
    saved_origin, current_origin = saved_location.get("origin"), current_location.get("origin")
    if (
        not isinstance(saved_origin, str)
        or not isinstance(current_origin, str)
        or saved_origin == current_origin
        or saved_origin.count("---") > 1
        or current_origin.count("---") > 1
    ):
        return False
    saved_match = _CLOUD_RUN_ORIGIN_RE.fullmatch(saved_origin)
    current_match = _CLOUD_RUN_ORIGIN_RE.fullmatch(current_origin)
    if saved_match is None or current_match is None:
        return False
    saved_tag, current_tag = saved_match.group("tag"), current_match.group("tag")
    saved_host, current_host = saved_match.group("host"), current_match.group("host")
    if (
        (saved_tag and "---" in saved_tag)
        or (current_tag and "---" in current_tag)
        or "---" in saved_host
        or "---" in current_host
    ):
        return False
    return saved_host == current_host


def record_kinds() -> set[str]:
    from hushh_mcp.services.pod_ai_selection import POD_AI_SELECTION_RECORD_KIND
    from hushh_mcp.services.pod_authority_store import (
        AUTHORITY_TOMBSTONE_KIND,
        AUTHORITY_TRUST_KIND,
    )
    from hushh_mcp.services.pod_config import POD_CONFIG_RECORD_KIND
    from hushh_mcp.services.pod_connector_credentials import (
        CREDENTIAL_CLEARED_KINDS,
        CREDENTIAL_RECORD_KINDS,
    )
    from hushh_mcp.services.pod_memory_service import MEMORY_RECORD_KINDS

    return {
        POD_CONFIG_RECORD_KIND,
        POD_AI_SELECTION_RECORD_KIND,
        *CREDENTIAL_RECORD_KINDS,
        *CREDENTIAL_CLEARED_KINDS,
        AUTHORITY_TRUST_KIND,
        AUTHORITY_TOMBSTONE_KIND,
        *MEMORY_RECORD_KINDS,
        "browser_task_v1",
        "browser_task_closed_v1",
        "browser_dispatch_v1",
        "browser_session_v1",
        "pod_upgrade_fence",
        "pod_upgrade_idle",
        "pod_upgrade_release",
    }


class _BudgetExceeded(Exception):
    pass


class OwnerRecoveryProjection:
    """A derived snapshot, shared by the current incarnation's existing readers."""

    def __init__(self, *, owner: str, max_records: int = MAX_RECORDS, max_bytes: int = MAX_BYTES):
        self.owner, self.max_records, self.max_bytes = owner, max_records, max_bytes
        self._sealed: bytes | None = None
        self._cursor: PodLogCursor | None = None
        self._generation = ABSENT
        self._loaded = False
        self._uncached = False
        self._saved_seq = 0
        self._schema = 0
        self._lock = asyncio.Lock()

    @property
    def schema_version(self) -> int:
        return self._schema

    def _decode(self, log, blob: bytes | None, binding: dict) -> tuple[Any, list, int, bool, Any]:
        if blob is None:
            return None, [], SCHEMA_VERSION, False, None
        if len(blob) > self.max_bytes:
            raise PodLogTampered("Owner recovery projection exceeds its bound.")
        value = log._unseal(blob)
        valid_keys = (
            {*binding, "cursor", "records"},
            {*binding, "schema", "cursor", "records"},
        )
        if (
            not isinstance(value, dict)
            or set(value) not in valid_keys
            or value.get("kind") != binding["kind"]
            or value.get("owner") != binding["owner"]
            or (
                "schema" in value
                and (type(value["schema"]) is not int or not 1 <= value["schema"] <= SCHEMA_VERSION)
            )
            or not isinstance(value["cursor"], dict)
            or set(value["cursor"]) != {"seq", "key", "sha"}
            or not isinstance(value["records"], list)
            or len(value["records"]) > self.max_records
        ):
            raise PodLogTampered("Owner recovery projection binding invalid.")
        origin_alias = False
        if value.get("location") != binding["location"]:
            if not _is_cloud_run_origin_alias_location(value.get("location"), binding["location"]):
                raise PodLogTampered("Owner recovery projection binding invalid.")
            origin_alias = True
            logger.warning(
                "pod.owner_recovery_projection_origin_alias_rebuild",
                extra={"owner": self.owner},
            )
        cursor = PodLogCursor(**value["cursor"])
        previous = 0
        kinds = record_kinds()
        for row in value["records"]:
            if (
                not isinstance(row, dict)
                or type(row.get("seq")) is not int
                or type(cursor.seq) is not int
                or not previous < row["seq"] <= cursor.seq
                or str(row.get("kind") or "").strip() not in kinds
            ):
                raise PodLogTampered("Owner recovery projection records invalid.")
            previous = row["seq"]
        raw_schema = value.get("schema")
        # Schema 3 already covers every startup, authority, config, memory, and
        # Browser task/dispatch record kind. Never discard a valid schema-3
        # anchor during pod startup, which must stay inside the 25s lease budget.
        if type(raw_schema) is not int or raw_schema < MIN_STARTUP_SCHEMA_VERSION:
            return None, [], SCHEMA_VERSION, origin_alias, (cursor if origin_alias else None)
        return cursor, value["records"], raw_schema, origin_alias, None

    async def recover(self, log: Any, *, force_save: bool = False) -> list[dict] | None:
        if log._owner_id != self.owner:
            raise PodLogTampered("Owner recovery projection owner mismatch.")
        location = _location(log)
        if self._uncached or location is None:
            return None
        binding = {"kind": KEY, "owner": self.owner, "location": location}
        async with self._lock:
            await log.require_open()
            blob, generation = self._sealed, self._generation
            if not self._loaded:
                try:
                    blob, generation = await log._store.get_bounded_with_generation(
                        max_bytes=self.max_bytes, key=KEY
                    )
                except ObjectReadTooLarge:
                    raise PodLogTampered("Owner recovery projection exceeds its bound.") from None
            anchor, records, effective_schema, needs_reseal, verify_anchor = self._decode(
                log, blob, binding
            )
            if verify_anchor is not None:
                await log.fold_since(verify_anchor, lambda _: None)
            saved_seq = self._saved_seq if self._loaded else anchor.seq if anchor else 0
            tail: list[dict] = []
            size = len(json.dumps(records, ensure_ascii=False).encode())
            kinds = record_kinds()

            def visit(row):
                nonlocal size
                if str(row.get("kind") or "").strip() not in kinds:
                    return
                size += len(json.dumps(row, ensure_ascii=False).encode()) + 2
                if len(records) + len(tail) >= self.max_records or size > self.max_bytes:
                    raise _BudgetExceeded
                tail.append(row)

            try:
                cursor = await log.fold_since(anchor, visit)
            except _BudgetExceeded:
                self._uncached, self._sealed = True, None
                return None
            records.extend(reversed(tail))
            if cursor is None:
                self._cursor, self._schema = None, SCHEMA_VERSION
                return records
            sealed = log._seal(
                {
                    **binding,
                    "schema": effective_schema,
                    "cursor": asdict(cursor),
                    "records": records,
                }
            )
            if len(sealed) > self.max_bytes:
                self._uncached, self._sealed, self._cursor = True, None, None
                return None
            # Publish no partial replay. A fresh caller must also hold its lease.
            self._sealed, self._cursor, self._generation, self._loaded, self._schema = (
                sealed,
                cursor,
                generation,
                True,
                effective_schema,
            )
            if (
                force_save
                or needs_reseal
                or blob is None
                or anchor is None
                or cursor.seq - saved_seq >= INTERVAL
            ):
                await log.require_open()
                try:
                    written = await log._store.put_if_generation(KEY, sealed, generation)
                except Exception:
                    # An uncertain optimization write cannot replace a log receipt.
                    self._loaded = False
                    logger.warning("pod.recovery_checkpoint_write_unconfirmed")
                else:
                    if written is None:
                        self._loaded = False  # reload the CAS winner before another save
                    else:
                        self._generation, saved_seq = written, cursor.seq
                await log.require_open()
            self._saved_seq = saved_seq
            return records

    async def replay(self, log: Any) -> list[dict]:
        records = await self.recover(log)
        return await log.replay() if records is None else records

    async def replay_with_cursor(self, log: Any) -> tuple[list[dict], PodLogCursor | None] | None:
        records = await self.recover(log)
        if records is None:
            return None
        return records, self._cursor


async def replay_owner_records(log: Any) -> list[dict]:
    """Existing lifecycle readers may share only their current owner's projection."""
    from hushh_mcp.services.pod_session_authority import active_session_authority

    authority = active_session_authority()
    projection = getattr(authority, "recovery_projection", None)
    if projection is None:
        return await log.replay()
    await authority.require_held()
    records = await projection.replay(log)
    await authority.require_held()
    return records


async def replay_owner_records_with_cursor(
    log: Any,
    *,
    min_schema: int = MIN_STARTUP_SCHEMA_VERSION,
) -> tuple[list[dict], PodLogCursor | None] | None:
    """Return projection-verified owner records and cursor when active."""
    from hushh_mcp.services.pod_session_authority import active_session_authority

    authority = active_session_authority()
    projection = getattr(authority, "recovery_projection", None)
    if projection is None or getattr(log, "_owner_id", None) != getattr(projection, "owner", None):
        return None
    await authority.require_held()
    recovered = await projection.replay_with_cursor(log)
    await authority.require_held()
    if recovered is None or getattr(projection, "schema_version", 0) < min_schema:
        return None
    return recovered
