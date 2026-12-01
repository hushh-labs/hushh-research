"""Metadata-only browser recovery projection; no session values."""

from __future__ import annotations

import re
from dataclasses import asdict, dataclass, field
from typing import Any

from hushh_mcp.services.pod_bounded_object import ObjectReadTooLarge
from hushh_mcp.services.pod_commit_log import PodCommitLog, PodLogCursor, PodLogTampered
from hushh_mcp.services.pod_object_version import ABSENT

from .contracts import BrowserRefused
from .session_state import MAX_SESSION_BYTES

KIND = "browser_session_v1"
SESSION_PROJECTION_KEY = "projections/browser-session-v1.bin"
SESSION_PROJECTION_SCHEMA = 1
SESSION_PROJECTION_MAX_BYTES = 2 * 1024 * 1024
_OBJECT = re.compile(r"^browser/sessions/[a-f0-9]{32}\.bin$")
_SITE = re.compile(r"^[a-f0-9]{64}$")


@dataclass(frozen=True)
class SiteRevision:
    generation: int = 0
    object_key: str | None = None
    digest: str | None = None
    size: int = 0


@dataclass(frozen=True)
class ForgetReceipt:
    fenced: bool
    persisted: bool
    deletion_requested: bool
    physical_deletion: str = "subject_to_cloud_retention"
    remote_logout: bool = False


@dataclass
class SessionProjection:
    sites: dict[str, SiteRevision] = field(default_factory=dict)
    objects: dict[str, set[str]] = field(default_factory=dict)

    def apply(self, record: dict) -> None:
        if record["kind"] != KIND:
            return
        entry = record["payload"]
        if not isinstance(entry, dict):
            raise BrowserRefused("BROWSER_SESSION_LOG_INVALID")
        site, generation = entry.get("site"), entry.get("generation")
        if (
            not isinstance(site, str)
            or not _SITE.fullmatch(site)
            or type(generation) is not int
            or generation < 0
        ):
            raise BrowserRefused("BROWSER_SESSION_LOG_INVALID")
        prior = self.sites.get(site, SiteRevision())
        operation = entry.get("operation")
        if operation in {"intent", "publish"}:
            key = entry.get("object")
            if (
                not isinstance(key, str)
                or not _OBJECT.fullmatch(key)
                or generation != prior.generation
            ):
                raise BrowserRefused("BROWSER_SESSION_LOG_INVALID")
            if operation == "intent":
                self.objects.setdefault(site, set()).add(key)
            else:
                digest, size = entry.get("digest"), entry.get("size")
                if (
                    key not in self.objects.get(site, set())
                    or not isinstance(digest, str)
                    or not _SITE.fullmatch(digest)
                    or type(size) is not int
                    or not 28 <= size <= MAX_SESSION_BYTES + 28
                ):
                    raise BrowserRefused("BROWSER_SESSION_LOG_INVALID")
                self.sites[site] = SiteRevision(generation, key, digest, size)
        elif operation == "forget" and generation == prior.generation + 1:
            self.sites[site] = SiteRevision(generation)
        else:
            raise BrowserRefused("BROWSER_SESSION_LOG_INVALID")


def _decode_session_checkpoint(
    log: PodCommitLog, blob: bytes, binding: dict[str, Any]
) -> tuple[PodLogCursor, dict[str, SiteRevision], dict[str, set[str]]]:
    if len(blob) > SESSION_PROJECTION_MAX_BYTES:
        raise PodLogTampered("Browser session projection exceeds its bound.")
    value = log._unseal(blob)
    expected_keys = {*binding, "schema", "cursor", "sites", "objects"}
    if (
        not isinstance(value, dict)
        or set(value) != expected_keys
        or any(value.get(k) != v for k, v in binding.items())
        or value.get("schema") != SESSION_PROJECTION_SCHEMA
        or not isinstance(value["cursor"], dict)
        or set(value["cursor"]) != {"seq", "key", "sha"}
        or type(value["cursor"].get("seq")) is not int
        or not isinstance(value["sites"], dict)
        or not isinstance(value["objects"], dict)
    ):
        raise PodLogTampered("Browser session projection binding invalid.")
    cursor = PodLogCursor(**value["cursor"])
    objects: dict[str, set[str]] = {}
    for site, raw_keys in value["objects"].items():
        if not isinstance(site, str) or not _SITE.fullmatch(site) or not isinstance(raw_keys, list):
            raise PodLogTampered("Browser session projection objects invalid.")
        parsed_keys: set[str] = set()
        for obj_key in raw_keys:
            if not isinstance(obj_key, str) or not _OBJECT.fullmatch(obj_key):
                raise PodLogTampered("Browser session projection object key invalid.")
            parsed_keys.add(obj_key)
        objects[site] = parsed_keys
    sites: dict[str, SiteRevision] = {}
    for site, rev in value["sites"].items():
        if (
            not isinstance(site, str)
            or not _SITE.fullmatch(site)
            or not isinstance(rev, dict)
            or set(rev) != {"generation", "object_key", "digest", "size"}
            or type(rev["generation"]) is not int
            or rev["generation"] < 0
            or type(rev["size"]) is not int
        ):
            raise PodLogTampered("Browser session projection site invalid.")
        obj_key = rev["object_key"]
        digest = rev["digest"]
        size = rev["size"]
        if obj_key is None:
            if digest is not None or size != 0:
                raise PodLogTampered("Browser session projection forgotten site invalid.")
        else:
            if (
                not isinstance(obj_key, str)
                or not _OBJECT.fullmatch(obj_key)
                or obj_key not in objects.get(site, set())
                or not isinstance(digest, str)
                or not _SITE.fullmatch(digest)
                or not 28 <= size <= MAX_SESSION_BYTES + 28
            ):
                raise PodLogTampered("Browser session projection active site invalid.")
        sites[site] = SiteRevision(rev["generation"], obj_key, digest, size)
    return cursor, sites, objects


async def refresh_projection(
    log: PodCommitLog, cursor: PodLogCursor | None, current: SessionProjection
) -> tuple[SessionProjection, PodLogCursor | None]:
    from hushh_mcp.services.pod_memory_replay import _location
    from hushh_mcp.services.pod_recovery_projection import (
        SCHEMA_VERSION,
        replay_owner_records_with_cursor,
    )

    seeded_records: list[dict[str, Any]] = []
    base_sites = dict(current.sites)
    base_objects = {site: set(keys) for site, keys in current.objects.items()}
    session_binding: dict[str, Any] | None = None
    session_generation = ABSENT
    session_blob: bytes | None = None
    saved_seq = 0

    if cursor is None and not base_sites and not base_objects:
        recovered = await replay_owner_records_with_cursor(log, min_schema=SCHEMA_VERSION)
        if recovered is not None:
            raw_records, cursor = recovered
            seeded_records = [row for row in raw_records if row.get("kind") == KIND]
            if len(seeded_records) > 30000:
                raise BrowserRefused("BROWSER_SESSION_HISTORY_LIMIT")
        else:
            owner_id = getattr(log, "_owner_id", None)
            location = _location(log) if hasattr(log, "_store") else None
            get_bounded = getattr(getattr(log, "_store", None), "get_bounded_with_generation", None)
            if (
                isinstance(owner_id, str)
                and owner_id
                and location is not None
                and callable(get_bounded)
            ):
                await log.require_open()
                session_binding = {
                    "kind": SESSION_PROJECTION_KEY,
                    "owner": owner_id,
                    "location": location,
                }
                try:
                    session_blob, session_generation = await get_bounded(
                        max_bytes=SESSION_PROJECTION_MAX_BYTES, key=SESSION_PROJECTION_KEY
                    )
                except ObjectReadTooLarge:
                    raise PodLogTampered("Browser session projection exceeds its bound.") from None
                if session_blob is not None:
                    cursor, base_sites, base_objects = _decode_session_checkpoint(
                        log, session_blob, session_binding
                    )
                    saved_seq = cursor.seq

    records: list[dict[str, Any]] = []

    def collect(record: dict[str, Any]) -> None:
        if record["kind"] == KIND:
            records.append(record)
            if len(seeded_records) + len(records) > 30000:
                raise BrowserRefused("BROWSER_SESSION_HISTORY_LIMIT")

    cursor = await log.fold_since(cursor, collect)
    # Do not publish a partial projection if a known record is malformed.
    projection = SessionProjection(
        dict(base_sites),
        {site: set(keys) for site, keys in base_objects.items()},
    )
    for record in seeded_records:
        projection.apply(record)
    for record in reversed(records):
        projection.apply(record)

    put_if_gen = getattr(getattr(log, "_store", None), "put_if_generation", None)
    if (
        session_binding is not None
        and cursor is not None
        and callable(put_if_gen)
        and (session_blob is None or cursor.seq > saved_seq)
    ):
        sealed = log._seal(
            {
                **session_binding,
                "schema": SESSION_PROJECTION_SCHEMA,
                "cursor": asdict(cursor),
                "sites": {site: asdict(rev) for site, rev in projection.sites.items()},
                "objects": {site: sorted(keys) for site, keys in projection.objects.items()},
            }
        )
        if len(sealed) <= SESSION_PROJECTION_MAX_BYTES:
            await log.require_open()
            try:
                await put_if_gen(SESSION_PROJECTION_KEY, sealed, session_generation)
            except Exception:
                pass
            await log.require_open()

    return projection, cursor
