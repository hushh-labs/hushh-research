"""Bounded connector-status projection; private labels require explicit admission."""

from __future__ import annotations

import os
from datetime import datetime
from typing import Any

from hushh_mcp.services.external_connector_credentials_service import (
    ExternalConnectorCredentialError,
)


def active_external_oauth_client_id(connector_id: str) -> str | None:
    """Resolve the active configured OAuth client ID for any reviewed external connector."""
    normalized = str(connector_id or "").strip().lower()
    if not normalized:
        return None
    if normalized == "google_drive":
        return os.getenv("GOOGLE_DRIVE_OAUTH_CLIENT_ID", "").strip() or None
    from hushh_mcp.services.curated_connector_manifest import get_manifest

    manifest = get_manifest(normalized)
    if manifest is None or not manifest.client_id_env:
        return None
    return os.getenv(manifest.client_id_env, "").strip() or None


def public_status(
    *,
    open_credential,
    user_id: str,
    connector_id: str,
    row: dict[str, Any],
    include_private: bool,
    expected_oauth_client_id: str | None = None,
) -> dict[str, Any]:
    status = row["status"]
    label = row.get("connected_account_label") if include_private else None
    profile = None
    last_error_code = row.get("last_error_code")
    if (
        include_private
        and row.get("envelope_version") == 2
        and status
        in {
            "connected",
            "verifying",
            "needs_reauth",
        }
    ):
        try:
            credential = open_credential(user_id=user_id, connector_id=connector_id, row=row)
            label = credential.get("accountLabel")
            if connector_id == "google_drive":
                profile = credential.get("profile", "selected")
                if profile not in {"selected", "live"}:
                    profile = None
            active_client_id = (
                expected_oauth_client_id
                if expected_oauth_client_id is not None
                else active_external_oauth_client_id(connector_id)
            )
            stored_client_id = str(credential.get("oauthClientId") or "").strip()
            if (
                status in {"connected", "verifying"}
                and active_client_id
                and stored_client_id
                and stored_client_id != active_client_id
            ):
                status = "needs_reauth"
                last_error_code = "policy_drift"
        except ExternalConnectorCredentialError:
            status, label = "needs_reauth", None
    connected_at = row.get("connected_at")
    if isinstance(connected_at, datetime):
        connected_at = connected_at.isoformat()
    return {
        "connectorId": connector_id,
        "status": status,
        "accountLabel": str(label)[:254] if label else None,
        "connectedAt": connected_at,
        "validationState": row.get("validation_state", "unverified"),
        "profile": profile,
        "revocationOutcome": row.get("revocation_outcome", "not_attempted"),
        "lastErrorCode": last_error_code
        if last_error_code
        in {"grant_rejected", "policy_drift", "provider_unavailable", "insufficient_scope"}
        else None,
    }
