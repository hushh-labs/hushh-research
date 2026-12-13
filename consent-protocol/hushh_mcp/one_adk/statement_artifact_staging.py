"""Owner-isolated statement artifact staging and holding-diff preview (#10829 PR-3B).

Stores uploaded brokerage statements (PDF, CSV, XLSX, PNG/JPEG) inside
``PodEncryptedArtifactService`` (outside chat session transcripts) and computes
a deterministic ``HoldingDiffPreview`` (added, changed, removed, observation_date,
native currency) so the owner can inspect exact deltas inside
``FinancePortfolioUpload`` and approve commit via native ADK ``ToolConfirmation``.
"""

from __future__ import annotations

import math
import re
from collections.abc import Mapping, Sequence
from typing import Any
from uuid import uuid4

from google.genai import types as genai_types

from hushh_mcp.one_adk.pod_artifact_service import PodEncryptedArtifactService

SUPPORTED_STATEMENT_MIME_TYPES = frozenset(
    {
        "application/pdf",
        "text/csv",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "image/png",
        "image/jpeg",
        "image/webp",
    }
)
_SAFE_FILENAME_RE = re.compile(r"[^A-Za-z0-9._-]+")


def _finite_float(value: Any) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    parsed = float(value)
    return parsed if math.isfinite(parsed) else None


def compute_holding_diff_preview(
    *,
    existing_holdings: Sequence[Mapping[str, Any]],
    incoming_holdings: Sequence[Mapping[str, Any]],
    observation_date: str | None = None,
    currency: str = "USD",
) -> dict[str, Any]:
    """Compute added, changed, and removed positions without fabricating cost basis."""
    clean_currency = str(currency or "USD").strip().upper()[:8] or "USD"

    def _index(rows: Sequence[Mapping[str, Any]]) -> dict[str, dict[str, Any]]:
        indexed: dict[str, dict[str, Any]] = {}
        for row in rows:
            if not isinstance(row, Mapping):
                continue
            sym = str(row.get("symbol") or row.get("ticker") or "").strip().upper()
            if not sym:
                continue
            indexed[sym] = {
                "symbol": sym,
                "name": str(row.get("name") or sym).strip()[:80],
                "quantity": _finite_float(
                    row.get("quantity") if "quantity" in row else row.get("shares")
                ),
                "market_value": _finite_float(row.get("market_value")),
                "cost_basis": _finite_float(row.get("cost_basis")),
                "currency": str(row.get("currency") or clean_currency).strip().upper()[:8],
            }
        return indexed

    old_map = _index(existing_holdings)
    new_map = _index(incoming_holdings)

    added: list[dict[str, Any]] = []
    changed: list[dict[str, Any]] = []
    removed: list[dict[str, Any]] = []

    for sym, new_row in new_map.items():
        if sym not in old_map:
            added.append(new_row)
            continue
        old_row = old_map[sym]
        qty_changed = old_row["quantity"] != new_row["quantity"]
        val_changed = (
            old_row["market_value"] is not None
            and new_row["market_value"] is not None
            and abs(old_row["market_value"] - new_row["market_value"]) > 0.01
        )
        if qty_changed or val_changed:
            changed.append(
                {
                    **new_row,
                    "previous_quantity": old_row["quantity"],
                    "previous_market_value": old_row["market_value"],
                }
            )

    for sym, old_row in old_map.items():
        if sym not in new_map:
            removed.append(old_row)

    return {
        "added": added[:50],
        "changed": changed[:50],
        "removed": removed[:50],
        "added_count": len(added),
        "changed_count": len(changed),
        "removed_count": len(removed),
        "observation_date": str(observation_date or "").strip()[:32] or None,
        "currency": clean_currency,
    }


async def stage_statement_import_artifact(
    artifact_service: PodEncryptedArtifactService,
    *,
    owner_id: str,
    session_id: str,
    file_name: str,
    mime_type: str,
    raw_bytes: bytes,
    incoming_holdings: Sequence[Mapping[str, Any]],
    existing_holdings: Sequence[Mapping[str, Any]] = (),
    observation_date: str | None = None,
    currency: str = "USD",
    app_name: str = "one",
) -> dict[str, Any]:
    """Persist statement bytes in PodEncryptedArtifactService and return a HoldingDiffPreview."""
    clean_mime = str(mime_type or "").strip().lower()
    if clean_mime not in SUPPORTED_STATEMENT_MIME_TYPES:
        raise ValueError(f"Unsupported brokerage statement mime_type: {mime_type!r}")
    if not raw_bytes:
        raise ValueError("Statement payload is empty")

    safe_name = (
        _SAFE_FILENAME_RE.sub("_", str(file_name or "statement").strip())[:80] or "statement"
    )
    artifact_id = f"stmt_{uuid4().hex[:10]}_{safe_name}"
    part = genai_types.Part(inline_data=genai_types.Blob(mime_type=clean_mime, data=raw_bytes))
    version = await artifact_service.save_artifact(
        app_name=app_name,
        user_id=owner_id,
        session_id=session_id,
        filename=artifact_id,
        artifact=part,
        custom_metadata={
            "kind": "brokerage_statement_import",
            "currency": str(currency or "USD").strip().upper()[:8],
            "observation_date": str(observation_date or "").strip()[:32],
        },
    )
    diff = compute_holding_diff_preview(
        existing_holdings=existing_holdings,
        incoming_holdings=incoming_holdings,
        observation_date=observation_date,
        currency=currency,
    )
    return {
        "artifact_id": artifact_id,
        "artifact_version": version,
        "mime_type": clean_mime,
        "byte_size": len(raw_bytes),
        "holding_diff_preview": {**diff, "artifact_id": artifact_id},
    }


__all__ = [
    "SUPPORTED_STATEMENT_MIME_TYPES",
    "compute_holding_diff_preview",
    "stage_statement_import_artifact",
]
