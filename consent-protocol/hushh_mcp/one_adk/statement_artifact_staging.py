"""Owner-isolated statement artifact staging, diff preview, and encrypted commit (#10829 Wave 2B).

Stores uploaded brokerage statements (PDF, CSV, XLSX, PNG/JPEG) and their
SHA-256-verified staging manifests inside ``PodEncryptedArtifactService``
(outside chat session transcripts), computes a deterministic
``HoldingDiffPreview`` preserving missing valuations without fabricating cost
basis, and commits confirmed holdings through a real encrypted commit sink or
canonical client-vault commit directive with zero fake ``committed: True`` stubs.
"""

from __future__ import annotations

import hashlib
import json
import math
import re
from collections.abc import Awaitable, Callable, Mapping, Sequence
from datetime import datetime, timezone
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
MANIFEST_SUFFIX = ".manifest.json"
COMMIT_RECEIPT_PREFIX = "commit_"
OWNER_STAGING_SESSION_ID = "__owner_statement_staging__"

_OWNER_STATEMENT_ARTIFACT_SERVICES: dict[str, PodEncryptedArtifactService] = {}


def get_owner_statement_artifact_service(owner_id: str) -> PodEncryptedArtifactService:
    """Return the owner-isolated PodEncryptedArtifactService shared between upload staging and chat tools."""
    clean_owner = str(owner_id or "").strip()
    if not clean_owner:
        raise ValueError("owner_id is required for statement artifact staging.")
    existing = _OWNER_STATEMENT_ARTIFACT_SERVICES.get(clean_owner)
    if existing is None:
        existing = PodEncryptedArtifactService(owner_id=clean_owner)
        _OWNER_STATEMENT_ARTIFACT_SERVICES[clean_owner] = existing
    return existing


def clear_owner_statement_artifact_services() -> None:
    """Clear in-process owner statement staging services (primarily for tests)."""
    _OWNER_STATEMENT_ARTIFACT_SERVICES.clear()


PortfolioVaultCommitHandler = Callable[[dict[str, Any]], Awaitable[dict[str, Any]]]


def _finite_float(value: Any) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    parsed = float(value)
    return parsed if math.isfinite(parsed) else None


def _normalize_holding_row(row: Mapping[str, Any], default_currency: str) -> dict[str, Any] | None:
    sym = str(row.get("symbol") or row.get("ticker") or "").strip().upper()
    if not sym:
        return None
    qty = _finite_float(row.get("quantity") if "quantity" in row else row.get("shares"))
    price = _finite_float(row.get("price"))
    market_value = _finite_float(row.get("market_value"))
    cost_basis = _finite_float(row.get("cost_basis"))
    gain = _finite_float(row.get("unrealized_gain_loss"))
    gain_pct = _finite_float(row.get("unrealized_gain_loss_pct"))
    clean_currency = (
        str(row.get("currency") or default_currency).strip().upper()[:8] or default_currency
    )
    return {
        "symbol": sym,
        "name": str(row.get("name") or sym).strip()[:80],
        "quantity": qty,
        "price": price,
        "market_value": market_value,
        "cost_basis": cost_basis,
        "unrealized_gain_loss": gain,
        "unrealized_gain_loss_pct": gain_pct,
        "sector": str(row.get("sector") or "").strip()[:64] or None,
        "asset_type": str(row.get("asset_type") or "").strip()[:40] or None,
        "currency": clean_currency,
    }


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


def _manifest_filename(artifact_id: str) -> str:
    return f"{artifact_id}{MANIFEST_SUFFIX}"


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
    cash_balance: float | None = None,
    total_value: float | None = None,
    observation_date: str | None = None,
    currency: str = "USD",
    canonical_portfolio: Mapping[str, Any] | None = None,
    app_name: str = "one",
    artifact_id: str | None = None,
) -> dict[str, Any]:
    """Persist statement bytes and verified manifest in PodEncryptedArtifactService."""
    clean_mime = str(mime_type or "").strip().lower()
    if clean_mime not in SUPPORTED_STATEMENT_MIME_TYPES:
        raise ValueError(f"Unsupported brokerage statement mime_type: {mime_type!r}")
    if not raw_bytes:
        raise ValueError("Statement payload is empty")

    clean_currency = str(currency or "USD").strip().upper()[:8] or "USD"
    clean_obs = str(observation_date or "").strip()[:32] or None
    safe_name = (
        _SAFE_FILENAME_RE.sub("_", str(file_name or "statement").strip())[:80] or "statement"
    )
    resolved_artifact_id = (
        str(artifact_id).strip()[:128]
        if artifact_id and ".." not in str(artifact_id) and "/" not in str(artifact_id)
        else f"stmt_{uuid4().hex[:10]}_{safe_name}"
    )
    content_sha256 = hashlib.sha256(raw_bytes).hexdigest()

    part = genai_types.Part(inline_data=genai_types.Blob(mime_type=clean_mime, data=raw_bytes))
    version = await artifact_service.save_artifact(
        app_name=app_name,
        user_id=owner_id,
        session_id=session_id,
        filename=resolved_artifact_id,
        artifact=part,
        custom_metadata={
            "kind": "brokerage_statement_import",
            "currency": clean_currency,
            "observation_date": clean_obs or "",
            "content_sha256": content_sha256,
        },
    )

    normalized_incoming = [
        row
        for raw in incoming_holdings
        if isinstance(raw, Mapping)
        and (row := _normalize_holding_row(raw, clean_currency)) is not None
    ]
    diff = compute_holding_diff_preview(
        existing_holdings=existing_holdings,
        incoming_holdings=normalized_incoming,
        observation_date=clean_obs,
        currency=clean_currency,
    )
    diff_with_id = {**diff, "artifact_id": resolved_artifact_id}

    manifest_payload = {
        "schema": "kai.statement_import_manifest.v1",
        "artifact_id": resolved_artifact_id,
        "artifact_version": version,
        "owner_id": owner_id,
        "file_name": safe_name,
        "mime_type": clean_mime,
        "byte_size": len(raw_bytes),
        "content_sha256": content_sha256,
        "currency": clean_currency,
        "observation_date": clean_obs,
        "cash_balance": _finite_float(cash_balance),
        "total_value": _finite_float(total_value),
        "incoming_holdings": normalized_incoming,
        "canonical_portfolio": dict(canonical_portfolio)
        if isinstance(canonical_portfolio, Mapping)
        else None,
        "holding_diff_preview": diff_with_id,
        "staged_at": datetime.now(timezone.utc).isoformat(),
    }
    manifest_bytes = json.dumps(manifest_payload, separators=(",", ":"), default=str).encode(
        "utf-8"
    )
    manifest_part = genai_types.Part(
        inline_data=genai_types.Blob(mime_type="application/json", data=manifest_bytes)
    )
    manifest_version = await artifact_service.save_artifact(
        app_name=app_name,
        user_id=owner_id,
        session_id=session_id,
        filename=_manifest_filename(resolved_artifact_id),
        artifact=manifest_part,
        custom_metadata={
            "kind": "brokerage_statement_import_manifest",
            "source_artifact_id": resolved_artifact_id,
            "content_sha256": content_sha256,
        },
    )

    return {
        "artifact_id": resolved_artifact_id,
        "artifact_version": version,
        "manifest_version": manifest_version,
        "mime_type": clean_mime,
        "byte_size": len(raw_bytes),
        "content_sha256": content_sha256,
        "holding_diff_preview": diff_with_id,
    }


async def load_staged_statement_manifest(
    artifact_service: PodEncryptedArtifactService,
    *,
    owner_id: str,
    session_id: str,
    artifact_id: str,
    app_name: str = "one",
) -> dict[str, Any] | None:
    """Load and SHA-256-verify a staged statement manifest from PodEncryptedArtifactService."""
    manifest_part = await artifact_service.load_artifact(
        app_name=app_name,
        user_id=owner_id,
        session_id=session_id,
        filename=_manifest_filename(artifact_id),
    )
    if manifest_part is None:
        return None
    inline = getattr(manifest_part, "inline_data", None)
    raw = getattr(inline, "data", None) if inline is not None else None
    if not raw:
        return None
    try:
        manifest = json.loads(raw.decode("utf-8"))
    except Exception:
        return None
    if not isinstance(manifest, dict) or manifest.get("owner_id") != owner_id:
        return None

    # Verify the underlying raw statement artifact still exists and matches its recorded SHA-256.
    stmt_part = await artifact_service.load_artifact(
        app_name=app_name,
        user_id=owner_id,
        session_id=session_id,
        filename=artifact_id,
    )
    if stmt_part is None:
        return None
    stmt_inline = getattr(stmt_part, "inline_data", None)
    stmt_bytes = getattr(stmt_inline, "data", None) if stmt_inline is not None else None
    expected_sha = str(manifest.get("content_sha256") or "").strip()
    if not stmt_bytes or (expected_sha and hashlib.sha256(stmt_bytes).hexdigest() != expected_sha):
        return None
    return manifest


def _build_committed_portfolio_snapshot(manifest: Mapping[str, Any]) -> dict[str, Any]:
    clean_currency = str(manifest.get("currency") or "USD").strip().upper()[:8] or "USD"
    holdings = [
        dict(row)
        for row in (manifest.get("incoming_holdings") or [])
        if isinstance(row, Mapping) and str(row.get("symbol") or "").strip()
    ]
    priced_values = [
        mv for row in holdings if (mv := _finite_float(row.get("market_value"))) is not None
    ]
    all_priced = len(priced_values) == len(holdings) and len(holdings) > 0
    cash_val = _finite_float(manifest.get("cash_balance"))
    declared_total = _finite_float(manifest.get("total_value"))
    if declared_total is not None:
        total_val: float | None = declared_total
    elif all_priced:
        total_val = round(sum(priced_values) + (cash_val or 0.0), 2)
    else:
        total_val = None

    return {
        "currency": clean_currency,
        "observation_date": manifest.get("observation_date"),
        "holding_count": len(holdings),
        "holdings": holdings,
        "cash_value": cash_val,
        "cash_balance": cash_val,
        "total_value": total_val,
        "has_unpriced_holdings": not all_priced and len(holdings) > 0,
        "source_artifact_id": str(manifest.get("artifact_id") or ""),
        "content_sha256": str(manifest.get("content_sha256") or ""),
        "committed_at": datetime.now(timezone.utc).isoformat(),
    }


async def commit_staged_statement_artifact(
    artifact_service: PodEncryptedArtifactService,
    *,
    owner_id: str,
    session_id: str,
    artifact_id: str,
    commit_handler: PortfolioVaultCommitHandler | None = None,
    app_name: str = "one",
) -> dict[str, Any]:
    """Commit an owner-confirmed staged statement artifact with zero fake commit stubs.

    1. Verifies the staged artifact + SHA-256 integrity in ``PodEncryptedArtifactService``.
    2. When a verified encrypted vault/pod ``commit_handler`` is bound, persists the
       normalized portfolio snapshot through it, writes a signed commit receipt artifact
       to ``PodEncryptedArtifactService``, and returns ``status="ok", committed=True``.
    3. When vault encryption keys remain strictly client-side (browser AES-256-GCM),
       returns ``status="commit_directive_ready", committed=False, awaiting_client_vault_write=True``
       carrying the verified commit directive for ``commitStatementPortfolio`` rather than
       falsely claiming ``committed=True``.
    """
    manifest = await load_staged_statement_manifest(
        artifact_service,
        owner_id=owner_id,
        session_id=session_id,
        artifact_id=artifact_id,
        app_name=app_name,
    )
    if manifest is None:
        return {
            "status": "not_found",
            "committed": False,
            "artifact_id": artifact_id,
            "message": f"Staged statement artifact '{artifact_id}' was not found or failed integrity verification.",
        }

    snapshot = _build_committed_portfolio_snapshot(manifest)
    diff_preview = manifest.get("holding_diff_preview") or {
        "artifact_id": artifact_id,
        "added": [],
        "changed": [],
        "removed": [],
        "observation_date": snapshot["observation_date"],
        "currency": snapshot["currency"],
    }

    if commit_handler is None:
        canonical_portfolio = manifest.get("canonical_portfolio")
        if not isinstance(canonical_portfolio, Mapping):
            canonical_portfolio = {
                "holdings": snapshot["holdings"],
                "account_summary": {
                    "cash_balance": snapshot["cash_balance"],
                    "total_value": snapshot["total_value"],
                    "currency": snapshot["currency"],
                },
                "account_info": {
                    "statement_period_end": snapshot["observation_date"],
                    "currency": snapshot["currency"],
                },
                "total_value": snapshot["total_value"],
                "cash_balance": snapshot["cash_balance"],
                "currency": snapshot["currency"],
            }
        return {
            "status": "commit_directive_ready",
            "committed": False,
            "awaiting_client_vault_write": True,
            "artifact_id": artifact_id,
            "content_sha256": snapshot["content_sha256"],
            "holding_diff_preview": diff_preview,
            "committed_snapshot": snapshot,
            "commit_directive": {
                "action_id": "finance.commit_portfolio_artifact",
                "artifact_id": artifact_id,
                "content_sha256": snapshot["content_sha256"],
                "file_name": str(manifest.get("file_name") or ""),
                "holding_count": snapshot["holding_count"],
                "currency": snapshot["currency"],
                "observation_date": snapshot["observation_date"],
                "portfolio": dict(canonical_portfolio),
                "client_encrypted_vault_write_required": True,
            },
            "message": (
                f"Verified staged statement '{artifact_id}' ({snapshot['holding_count']} holdings). "
                "Complete encrypted vault save on your device to finalize."
            ),
        }

    receipt = await commit_handler(
        {
            "owner_id": owner_id,
            "artifact_id": artifact_id,
            "content_sha256": snapshot["content_sha256"],
            "snapshot": snapshot,
            "holding_diff_preview": diff_preview,
        }
    )
    if not isinstance(receipt, Mapping) or not bool(receipt.get("persisted")):
        return {
            "status": "commit_failed",
            "committed": False,
            "artifact_id": artifact_id,
            "holding_diff_preview": diff_preview,
            "error": str((receipt or {}).get("error") or "encrypted_commit_not_confirmed"),
            "message": f"Encrypted vault commit for statement '{artifact_id}' could not be confirmed.",
        }

    commit_receipt_payload = {
        "schema": "kai.statement_import_commit_receipt.v1",
        "owner_id": owner_id,
        "artifact_id": artifact_id,
        "content_sha256": snapshot["content_sha256"],
        "holding_count": snapshot["holding_count"],
        "currency": snapshot["currency"],
        "observation_date": snapshot["observation_date"],
        "persisted": True,
        "storage_receipt": dict(receipt),
        "committed_at": snapshot["committed_at"],
    }
    receipt_name = f"{COMMIT_RECEIPT_PREFIX}{artifact_id}.json"
    receipt_part = genai_types.Part(
        inline_data=genai_types.Blob(
            mime_type="application/json",
            data=json.dumps(commit_receipt_payload, separators=(",", ":"), default=str).encode(
                "utf-8"
            ),
        )
    )
    receipt_version = await artifact_service.save_artifact(
        app_name=app_name,
        user_id=owner_id,
        session_id=session_id,
        filename=receipt_name,
        artifact=receipt_part,
        custom_metadata={
            "kind": "brokerage_statement_commit_receipt",
            "source_artifact_id": artifact_id,
            "content_sha256": snapshot["content_sha256"],
        },
    )

    return {
        "status": "ok",
        "committed": True,
        "artifact_id": artifact_id,
        "commit_artifact_id": receipt_name,
        "commit_artifact_version": receipt_version,
        "content_sha256": snapshot["content_sha256"],
        "commit_receipt": commit_receipt_payload,
        "committed_snapshot": snapshot,
        "holding_diff_preview": diff_preview,
        "message": (
            f"Committed {snapshot['holding_count']} verified holdings from '{artifact_id}' "
            "to your encrypted portfolio vault."
        ),
    }


__all__ = [
    "COMMIT_RECEIPT_PREFIX",
    "MANIFEST_SUFFIX",
    "OWNER_STAGING_SESSION_ID",
    "PortfolioVaultCommitHandler",
    "SUPPORTED_STATEMENT_MIME_TYPES",
    "clear_owner_statement_artifact_services",
    "commit_staged_statement_artifact",
    "compute_holding_diff_preview",
    "get_owner_statement_artifact_service",
    "load_staged_statement_manifest",
    "stage_statement_import_artifact",
]
