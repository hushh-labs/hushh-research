"""One owner, one pod, one configuration record.

The owner-pod behaviours that used to be proposed as environment flags (direct
ingress admission, the in-pod Puppy broker, memory review, the curated memory
digest, provider-memory rebuilds) live in a single sealed record in the pod's
own commit log. A pod that serves exactly one person carries that person's
configuration and defaults to the full experience; deployment topology (target,
credential, ingress) stays on ``PodSpec`` and the registry row, never here.

The record is kind ``pod_config_v1``. Every write appends a complete snapshot,
so reading the current configuration is "the newest record for this owner",
the same shape ``PodPkmStore.rebuild`` and the memory service use for their own
kinds: dispatch on kind, filter on owner, ignore other subsystems' records.
Absent record means defaults. The log's own sealing protects the bytes at rest;
an unrecognised field in a stored record is ignored on read (forward
compatibility) and refused on write (a typo must not silently do nothing).
"""

from __future__ import annotations

import json
import logging
import os
import time
import weakref
from collections.abc import Mapping
from dataclasses import asdict, dataclass, fields
from typing import Any, Optional

logger = logging.getLogger(__name__)

POD_CONFIG_RECORD_KIND = "pod_config_v1"
POD_CONFIG_VERSION = 1


@dataclass(frozen=True)
class PodConfig:
    """Behaviour of one owner's pod. Every default is the full experience."""

    direct_ingress_admission: bool = True
    puppy_broker: bool = True
    memory_review_on_close: bool = True
    memory_review_catch_up: bool = True
    memory_review_max_records: int = 12
    memory_review_budget_seconds: float = 45.0
    memory_digest_max_chars: int = 1200
    memory_bank_rebuild_on_tick: bool = True
    # Stage 2a offline agency & security controls:
    # Out-of-the-box background preparation defaults ON per connector; optional
    # session_only_lockdown blocks offline wakes altogether for high-security owners.
    session_only_lockdown: bool = False
    background_prep_enabled: bool = True
    background_prep_gmail: bool = True
    background_prep_calendar: bool = True
    background_prep_drive: bool = True
    background_prep_contacts: bool = True
    background_prep_mcp: bool = True
    background_daily_wake_cap: int = 24
    # The owner's text model from the served catalog. Empty follows the deployment default.
    text_model: str = ""

    def as_dict(self) -> dict[str, Any]:
        return asdict(self)


_CONNECTOR_BACKGROUND_FIELDS: dict[str, str] = {
    "gmail": "background_prep_gmail",
    "calendar": "background_prep_calendar",
    "drive": "background_prep_drive",
    "contacts": "background_prep_contacts",
    "mcp": "background_prep_mcp",
}


def background_connector_enabled(config: PodConfig, connector: str) -> bool:
    """Whether ``connector`` may run during an offline background wake."""
    if config.session_only_lockdown or not config.background_prep_enabled:
        return False
    key = str(connector or "").strip().lower()
    if key.startswith("custom_"):
        key = "mcp"
    field_name = _CONNECTOR_BACKGROUND_FIELDS.get(key)
    if not field_name:
        return False
    return bool(getattr(config, field_name, False))


_DEFAULT = PodConfig()
_FIELD_TYPES: dict[str, type] = {f.name: f.type for f in fields(PodConfig)}  # type: ignore[misc]
_BOUNDS: dict[str, tuple[float, float]] = {
    "memory_review_max_records": (1, 100),
    "memory_review_budget_seconds": (5.0, 120.0),
    "memory_digest_max_chars": (0, 4000),
    "background_daily_wake_cap": (1, 96),
}


class PodConfigError(ValueError):
    """A configuration write named a field or value the record cannot hold."""


def _coerce(name: str, value: Any) -> Any:
    """Return ``value`` typed and bounded for ``name``; raise on anything else."""
    default = getattr(_DEFAULT, name)
    if isinstance(default, bool):
        if isinstance(value, bool):
            return value
        raise PodConfigError(f"{name} must be true or false")
    if name == "text_model":
        from hushh_mcp.runtime_providers.model_catalog import (  # noqa: PLC0415
            is_selectable_text_model,
        )

        if value == "" or (isinstance(value, str) and is_selectable_text_model(value)):
            return value.strip()
        raise PodConfigError("text_model is not one of the offered models")
    if isinstance(default, int):
        if isinstance(value, bool) or not isinstance(value, int):
            raise PodConfigError(f"{name} must be an integer")
    elif isinstance(default, float):
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            raise PodConfigError(f"{name} must be a number")
        value = float(value)
    low, high = _BOUNDS.get(name, (None, None))
    if low is not None and not (low <= value <= high):
        raise PodConfigError(f"{name} must be between {low} and {high}")
    return value


def apply_changes(base: PodConfig, changes: Mapping[str, Any]) -> PodConfig:
    """A new config with ``changes`` applied. Unknown fields and bad values refuse."""
    current = base.as_dict()
    for name, value in dict(changes).items():
        if name not in _FIELD_TYPES:
            raise PodConfigError(f"unknown pod configuration field: {name}")
        current[name] = _coerce(name, value)
    return PodConfig(**current)


def _from_stored(config: Mapping[str, Any]) -> PodConfig:
    """Rebuild a config from a stored snapshot, tolerating drift field by field."""
    current = _DEFAULT.as_dict()
    for name, value in dict(config).items():
        if name not in _FIELD_TYPES:
            continue  # a newer or older image wrote a field this one does not know
        try:
            current[name] = _coerce(name, value)
        except PodConfigError as exc:
            logger.warning("pod_config.stored_field_ignored field=%s reason=%s", name, exc)
    return PodConfig(**current)


def config_from_records(records: Any, *, hushh_id: str) -> PodConfig:
    """The newest ``pod_config_v1`` record for this owner, else defaults."""
    chosen: Optional[Mapping[str, Any]] = None
    skipped_foreign = 0
    for record in records or []:
        if str((record or {}).get("kind") or "") != POD_CONFIG_RECORD_KIND:
            continue
        payload = (record or {}).get("payload") or {}
        if str(payload.get("hushh_id") or "") != hushh_id:
            skipped_foreign += 1
            continue
        config = payload.get("config")
        if isinstance(config, Mapping):
            chosen = config
    if skipped_foreign:
        logger.warning("pod_config.skipped_foreign_records count=%d", skipped_foreign)
    return _from_stored(chosen) if chosen is not None else _DEFAULT


_LOG_CONFIG_CACHE: weakref.WeakKeyDictionary[Any, dict[str, tuple[Any, PodConfig]]] = (
    weakref.WeakKeyDictionary()
)
# Settings routes open a fresh log object per request, so a cache on the object
# alone is always cold and every save rereads the owner's whole history. This
# one is keyed by where the sealed log lives. It is never trusted by itself:
# ``fold_since`` checks the cursor against the live chain and the erasure fence.
_LOCATION_CONFIG_CACHE: dict[tuple[str, str], tuple[Any, PodConfig]] = {}


def _location_key(log: Any, hushh_id: str) -> Optional[tuple[str, str]]:
    """Name one owner's durable log, or ``None`` when its store has no location."""
    from hushh_mcp.services.pod_memory_replay import _location  # noqa: PLC0415

    if getattr(log, "_store", None) is None:
        return None
    location = _location(log)
    return (hushh_id, json.dumps(location, sort_keys=True)) if location is not None else None


async def _recovered_config(log: Any, *, hushh_id: str) -> tuple[Any, PodConfig]:
    """Start from the verified startup projection instead of the whole history."""
    from hushh_mcp.services.pod_recovery_projection import (  # noqa: PLC0415
        replay_owner_records_with_cursor,
    )

    recovered = await replay_owner_records_with_cursor(log)
    if recovered is None:
        return None, _DEFAULT
    records, cursor = recovered
    if cursor is None:
        return None, _DEFAULT
    return cursor, config_from_records(records, hushh_id=hushh_id)


async def resolve_pod_config(log: Any, *, hushh_id: str) -> PodConfig:
    """Read the effective configuration from the log; ``None`` log means defaults."""
    if log is None:
        return _DEFAULT
    from hushh_mcp.services.pod_session_authority import active_session_authority  # noqa: PLC0415

    authority = active_session_authority()
    projection = getattr(authority, "recovery_projection", None)
    if projection is not None and getattr(getattr(authority, "store", None), "_log", None) is log:
        # The same checks as a projection read, without opening and sealing every
        # owner record again for one setting.
        await authority.require_held()
        await log.require_open()
        config = await _folded_config(log, hushh_id=hushh_id)
        await authority.require_held()
        return config
    return await _folded_config(log, hushh_id=hushh_id)


async def _folded_config(log: Any, *, hushh_id: str) -> PodConfig:
    """The last known settings plus the verified records written since."""
    fold_since = getattr(log, "fold_since", None)
    if callable(fold_since):
        try:
            by_owner = _LOG_CONFIG_CACHE.get(log)
        except TypeError:
            by_owner = None
        cached_cursor, base_config = (
            by_owner.get(hushh_id, (None, _DEFAULT)) if by_owner is not None else (None, _DEFAULT)
        )
        location_key = _location_key(log, hushh_id)
        if cached_cursor is None and location_key is not None:
            cached_cursor, base_config = _LOCATION_CONFIG_CACHE.get(location_key, (None, _DEFAULT))
            if cached_cursor is None:
                cached_cursor, base_config = await _recovered_config(log, hushh_id=hushh_id)
        newest_stored: Optional[Mapping[str, Any]] = None
        skipped_foreign = 0

        def _visit_reverse(record: Mapping[str, Any]) -> None:
            nonlocal newest_stored, skipped_foreign
            if str((record or {}).get("kind") or "") != POD_CONFIG_RECORD_KIND:
                return
            payload = (record or {}).get("payload") or {}
            if str(payload.get("hushh_id") or "") != hushh_id:
                skipped_foreign += 1
                return
            if newest_stored is None:
                candidate = payload.get("config")
                if isinstance(candidate, Mapping):
                    newest_stored = candidate

        next_cursor = await fold_since(cached_cursor, _visit_reverse)
        if skipped_foreign:
            logger.warning("pod_config.skipped_foreign_records count=%d", skipped_foreign)
        resolved = _from_stored(newest_stored) if newest_stored is not None else base_config
        try:
            _LOG_CONFIG_CACHE.setdefault(log, {})[hushh_id] = (next_cursor, resolved)
        except TypeError:
            pass
        if location_key is not None and next_cursor is not None:
            _LOCATION_CONFIG_CACHE[location_key] = (next_cursor, resolved)
        return resolved

    return config_from_records(await log.replay(), hushh_id=hushh_id)


async def record_pod_config(log: Any, *, hushh_id: str, changes: Mapping[str, Any]) -> PodConfig:
    """Append a complete snapshot with ``changes`` applied and make it active."""
    if log is None:
        raise PodConfigError("this pod has no durable store for its configuration")
    if not str(hushh_id or "").strip():
        raise PodConfigError("owner identity is required to record configuration")
    current = await resolve_pod_config(log, hushh_id=hushh_id)
    updated = apply_changes(current, changes)
    await log.append(
        POD_CONFIG_RECORD_KIND,
        {
            "hushh_id": hushh_id,
            "version": POD_CONFIG_VERSION,
            "config": updated.as_dict(),
            "recorded_at_ms": int(time.time() * 1000),
        },
    )
    set_active_pod_config(updated)
    return updated


# -- process-wide active copy ---------------------------------------------------------
#
# The turn path reads configuration on every request and must not replay the log
# each time. Startup loads once; a successful write replaces the copy in place.

_ACTIVE: Optional[PodConfig] = None


def active_pod_config() -> PodConfig:
    return _ACTIVE if _ACTIVE is not None else _DEFAULT


def set_active_pod_config(config: Optional[PodConfig]) -> None:
    global _ACTIVE
    _ACTIVE = config


async def load_active_pod_config(log: Any = None, *, records: Any = None) -> PodConfig:
    """Pod startup: load this owner's configuration from the pod's own log.

    Fail-safe by construction. A pod that cannot read its configuration boots on
    the defaults and says so, rather than refusing to serve its owner.
    """
    hushh_id = (os.environ.get("HUSSH_ID") or "").strip()
    try:
        from hushh_mcp.services.pod_memory_service import _resolve_log  # noqa: PLC0415

        if log is None and hushh_id:
            log = _resolve_log()
        config = _DEFAULT
        if hushh_id:
            config = (
                config_from_records(records, hushh_id=hushh_id)
                if records is not None
                else await resolve_pod_config(log, hushh_id=hushh_id)
            )
    except Exception as exc:  # noqa: BLE001 - configuration must never block startup
        logger.warning("pod_config.load_failed reason=%s", type(exc).__name__)
        config = _DEFAULT
    set_active_pod_config(config)
    logger.info("pod_config.loaded defaults=%s", config == _DEFAULT)
    return config
