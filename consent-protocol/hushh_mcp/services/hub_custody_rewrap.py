# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Move stored hub-brokered DEK envelopes from ``hub_aead`` to Cloud KMS, one pod at a time.

Why this exists: an envelope sealed under ``hub_aead`` is opened with a key derived from
the hub's seal secret, so anyone holding that secret can open it with no trace. The same
envelope under ``gcp_kms`` can only be opened by an identity Cloud KMS authorizes, and
every open is a Cloud Audit Logs Data Access entry.

Contract (the reason each property is here):

* **Never loses a key.** The DEK itself never changes, only its wrapping. The new
  envelope is proven to unwrap to the same DEK before anything is written, the old
  envelope is first copied create-only to ``<object>.hub_aead.bak``, and the swap is a
  generation compare-and-swap, so a concurrent pod write or erasure wins and this pod
  is simply retried on the next run.
* **Idempotent and resumable.** An envelope already on the target backend is counted
  and left alone, so re-running the job from the start IS the resume. Pages are
  keyset-ordered by ``hushh_id`` (the in-process cursor is never printed).
* **Dry run by default.** A dry run opens every ``hub_aead`` envelope locally (proving
  it is readable) and calls no cloud API and writes nothing.
* **Counts only.** No owner id, pod id, or key material is logged or returned.
"""

from __future__ import annotations

import asyncio
import hmac
import json
import logging
from dataclasses import asdict, dataclass, field
from typing import Any, Final, Optional

from hushh_mcp.services.byoc_key_custody import WRAPPED_LOG_KEY_OBJECT
from hushh_mcp.services.pod_capability_broker import (
    HubKmsBackendKind,
    PodCapabilityBrokerError,
    _unwrap_with_hub_kek,
    _wrap_with_hub_kek,
    resolve_hub_custody_kms_backend,
    validated_pod_prefix,
)
from hushh_mcp.services.pod_object_version import ABSENT

logger = logging.getLogger(__name__)

LEGACY_BACKUP_SUFFIX = ".hub_aead.bak"
REWRAP_TARGET_BACKEND: Final[HubKmsBackendKind] = "gcp_kms"


class HubCustodyRewrapRefused(RuntimeError):
    """The job refused to start (wrong configured backend, missing store)."""


@dataclass
class RewrapReport:
    dry_run: bool
    pages: int = 0
    scanned: int = 0
    no_envelope: int = 0
    already_target: int = 0
    other_backend: int = 0
    skipped_erasure: int = 0
    would_rewrap: int = 0
    rewrapped: int = 0
    lost_race: int = 0
    unreadable: int = 0
    failed: int = 0
    next_cursor: str = ""
    complete: bool = False
    errors: dict[str, int] = field(default_factory=dict)

    def as_dict(self) -> dict[str, Any]:
        """Counts only. The cursor is a pod id, so it stays in process, never in output."""
        counts = asdict(self)
        counts.pop("next_cursor", None)
        return counts

    def _error(self, kind: str) -> None:
        self.failed += 1
        self.errors[kind] = self.errors.get(kind, 0) + 1


def _envelope_backend(raw: bytes) -> str:
    try:
        parsed = json.loads(raw.decode("utf-8"))
    except Exception:  # noqa: BLE001
        return ""
    return str(parsed.get("backend") or "") if isinstance(parsed, dict) else ""


def _envelope_cloud_provider(raw: bytes) -> str:
    parsed = json.loads(raw.decode("utf-8"))
    return str(parsed.get("cloud_provider") or "")


async def _rewrap_one(
    row: dict[str, Any],
    *,
    store: Any,
    report: RewrapReport,
    dry_run: bool,
    http_session: Any,
    gcp_token: Optional[str],
) -> None:
    hushh_id = str(row.get("hushh_id") or "").strip()
    owner_id = str(row.get("user_id") or "").strip()
    metadata = row.get("backend_metadata")
    if isinstance(metadata, dict) and "erasure" in metadata:
        report.skipped_erasure += 1
        return
    if not hushh_id or not owner_id:
        report._error("row_incomplete")
        return

    key = f"{validated_pod_prefix(hushh_id)}/{WRAPPED_LOG_KEY_OBJECT}"
    stored, generation = await store.get_with_generation(key)
    if stored is None:
        report.no_envelope += 1
        return
    backend = _envelope_backend(stored)
    if backend == REWRAP_TARGET_BACKEND:
        report.already_target += 1
        return
    if backend != "hub_aead":
        report.other_backend += 1
        return

    try:
        dek = _unwrap_with_hub_kek(stored, owner_id=owner_id, hushh_id=hushh_id)
    except PodCapabilityBrokerError:
        report.unreadable += 1
        return
    if dry_run:
        report.would_rewrap += 1
        return

    def _wrap_and_prove() -> tuple[bytes, bytes]:
        wrapped = _wrap_with_hub_kek(
            dek,
            owner_id=owner_id,
            hushh_id=hushh_id,
            cloud_provider=_envelope_cloud_provider(stored),
            kms_backend=REWRAP_TARGET_BACKEND,
            http_session=http_session,
            gcp_token=gcp_token,
        )
        reopened = _unwrap_with_hub_kek(
            wrapped,
            owner_id=owner_id,
            hushh_id=hushh_id,
            http_session=http_session,
            gcp_token=gcp_token,
        )
        return wrapped, reopened

    try:
        new_envelope, proved = await asyncio.to_thread(_wrap_and_prove)
    except PodCapabilityBrokerError as exc:
        report._error(type(exc).__name__)
        return
    if not hmac.compare_digest(proved, dek):
        report._error("round_trip_mismatch")
        return

    backup_key = key + LEGACY_BACKUP_SUFFIX
    if await store.put_if_generation(backup_key, stored, ABSENT) is None:
        existing, _ = await store.get_with_generation(backup_key)
        if existing is None or not hmac.compare_digest(existing, stored):
            report._error("backup_conflict")
            return
    if await store.put_if_generation(key, new_envelope, generation) is None:
        report.lost_race += 1
        return
    report.rewrapped += 1


async def rewrap_hub_custody_envelopes(
    *,
    registry: Any,
    store: Any,
    dry_run: bool = True,
    after_hushh_id: str = "",
    page_size: int = 100,
    max_pages: int = 1000,
    http_session: Any = None,
    gcp_token: Optional[str] = None,
) -> RewrapReport:
    """Re-wrap every provisioned pod's ``hub_aead`` envelope under the hub's Cloud KMS key."""
    if store is None:
        raise HubCustodyRewrapRefused("storage gateway bucket is unconfigured")
    if not dry_run and resolve_hub_custody_kms_backend() != REWRAP_TARGET_BACKEND:
        raise HubCustodyRewrapRefused(
            "re-wrap requires HUSSH_HUB_CUSTODY_KMS_BACKEND=gcp_kms so new wraps match"
        )
    report = RewrapReport(dry_run=dry_run)
    cursor = str(after_hushh_id or "")
    while report.pages < max_pages:
        rows = await registry.fetch_custody_rewrap_candidates(
            after_hushh_id=cursor, limit=page_size
        )
        if not rows:
            report.complete = True
            break
        report.pages += 1
        for row in rows:
            report.scanned += 1
            try:
                await _rewrap_one(
                    row,
                    store=store,
                    report=report,
                    dry_run=dry_run,
                    http_session=http_session,
                    gcp_token=gcp_token,
                )
            except Exception as exc:  # noqa: BLE001 - one pod never stops the fleet
                report._error(type(exc).__name__)
            cursor = str(row.get("hushh_id") or cursor)
        report.next_cursor = cursor
    logger.info(
        "hub_custody_rewrap.summary dry_run=%s scanned=%d rewrapped=%d would_rewrap=%d "
        "already_target=%d unreadable=%d lost_race=%d failed=%d complete=%s",
        dry_run,
        report.scanned,
        report.rewrapped,
        report.would_rewrap,
        report.already_target,
        report.unreadable,
        report.lost_race,
        report.failed,
        report.complete,
    )
    return report


__all__ = [
    "LEGACY_BACKUP_SUFFIX",
    "HubCustodyRewrapRefused",
    "RewrapReport",
    "rewrap_hub_custody_envelopes",
]
