"""Retain explicitly configured, environment-bound deployment policies."""

from __future__ import annotations

import json
import os
import re
from datetime import date
from pathlib import Path
from runpy import run_path
from typing import Any

_calling_source = (
    Path(__file__).resolve().parents[2]
    / "consent-protocol/hushh_mcp/calling_runtime_settings.py"
)
if _runner_temp := os.getenv("RUNNER_TEMP"):
    _preserved_calling_source = (
        Path(_runner_temp) / "release-tools/calling_runtime_settings.py"
    )
    if _preserved_calling_source.is_file():
        # Main owns the restored writer's policy, including for older apps.
        # Read the preserved dependency without overwriting application source.
        _calling_source = _preserved_calling_source
_calling_policy = run_path(str(_calling_source))


def _retained_referral_config(
    existing: dict[str, Any], *, project: str, environment: str
) -> dict[str, Any]:
    """Retain only an explicitly activated, environment-pinned operator setting."""
    prefix = "referral_scoring_drain_"
    keys = (
        prefix + "enabled",
        prefix + "scheduler_audience",
        prefix + "scheduler_project_id",
        prefix + "scheduler_service_account_email",
    )
    if not any(key in existing for key in keys):
        return {}
    enabled = str(existing.get(keys[0], "")).lower()
    if enabled not in {"true", "false"}:
        raise ValueError("Referral drain activation must be an explicit boolean")
    if enabled == "false":
        return {keys[0]: False}
    lanes = {
        "uat": ("hushh-pda-uat", "https://api.uat.hushh.ai"),
        "production": ("hushh-pda", "https://api.hushh.ai"),
    }
    expected = lanes.get(environment)
    if (
        expected is None
        or project != expected[0]
        or existing.get("environment") != environment
    ):
        raise ValueError(
            "Referral drain configuration belongs to a different environment"
        )
    expected_values = (
        expected[1],
        project,
        f"referral-scoring-sched@{project}.iam.gserviceaccount.com",
    )
    if tuple(existing.get(key) for key in keys[1:]) != expected_values:
        raise ValueError(
            "Referral drain scheduler identity does not match its environment"
        )
    return {keys[0]: True, **dict(zip(keys[1:], expected_values, strict=True))}


DEV_PLG_FLAGS = (
    "one_plg_dev_export_enabled",
    "one_plg_activity_dev_enabled",
)

UAT_PLG_FLAGS = (
    "one_plg_uat_export_enabled",
    "one_plg_activity_uat_enabled",
    "one_plg_attempt_email_enabled",
)


def _retained_plg_config(
    existing: dict[str, Any], *, project: str, environment: str
) -> dict[str, bool]:
    """Preserve explicit pilot settings without importing another lane's activation."""
    retained: dict[str, bool] = {}
    for key in (
        "one_plg_export_enabled",
        "one_plg_activity_enabled",
        "one_plg_activity_all_registered",
        "one_plg_audience_enabled",
        "one_plg_subscription_enabled",
        "one_plg_owner_export_enabled",
        *DEV_PLG_FLAGS,
        *UAT_PLG_FLAGS,
    ):
        if key not in existing:
            continue
        value = existing[key]
        if isinstance(value, bool):
            retained[key] = value
        elif isinstance(value, str) and value in {"true", "false"}:
            retained[key] = value == "true"
        else:
            raise ValueError("PLG activation must be an explicit boolean")
    enabled = {key for key, value in retained.items() if value}
    if environment == "dev" and enabled:
        if (
            project != "hushh-pda-dev"
            or existing.get("environment") != "dev"
            or existing.get("google_cloud_project") != project
            or not enabled
            <= {
                *DEV_PLG_FLAGS,
                "one_plg_activity_enabled",
                "one_plg_attempt_email_enabled",
            }
            or (
                "one_plg_activity_enabled" in enabled
                and "one_plg_activity_dev_enabled" not in enabled
            )
        ):
            raise ValueError(
                "PLG activation belongs only to its verified dev, uat or production environment and project"
            )
    elif environment == "uat" and enabled:
        if (
            project != "hushh-pda-uat"
            or existing.get("environment") != "uat"
            or existing.get("google_cloud_project") != project
            or not enabled <= {*UAT_PLG_FLAGS, "one_plg_activity_enabled"}
            or (
                "one_plg_activity_enabled" in enabled
                and "one_plg_activity_uat_enabled" not in enabled
            )
        ):
            raise ValueError(
                "PLG activation does not match the UAT environment and project"
            )
    elif enabled and (
        environment != "production"
        or project != "hushh-pda"
        or existing.get("environment") != "production"
        or existing.get("google_cloud_project") != "hushh-pda"
        or enabled.intersection({*DEV_PLG_FLAGS, *UAT_PLG_FLAGS})
    ):
        raise ValueError(
            "PLG activation belongs only to its verified dev, uat or production environment and project"
        )
    if environment in {"dev", "uat"}:
        return retained
    return {
        key: value
        for key, value in retained.items()
        if key not in {*DEV_PLG_FLAGS, *UAT_PLG_FLAGS}
    }


def _retained_dev_inference_bridge(
    existing: dict[str, Any], *, project: str, environment: str
) -> dict[str, str]:
    """Retain an explicit dev exception; the runtime owns its semantic validation."""
    key = "pod_dev_inference_bridge_json"
    if key not in existing:
        return {}
    if (
        environment != "dev"
        or project != "hushh-pda-dev"
        or existing.get("environment") != "dev"
        or existing.get("google_cloud_project") != "hushh-pda-dev"
    ):
        raise ValueError(
            "Pod inference bridge belongs only to the dev environment and project"
        )
    value = existing[key]
    if not isinstance(value, str) or not value.strip() or len(value) > 1024:
        raise ValueError(
            "Pod inference bridge must be an explicit bounded configuration string"
        )
    return {key: value}


def _retained_document_delivery(
    existing: dict[str, Any], *, project: str, environment: str
) -> dict[str, Any]:
    """Keep paid-copy storage reachable when new enrollment is switched off."""
    enabled_key = "protected_document_delivery"
    keys = (
        "document_delivery_bucket",
        "document_delivery_bucket_identity",
    )
    if not any(key in existing for key in (enabled_key, *keys)):
        return {}
    enabled = existing.get(enabled_key, False)
    if isinstance(enabled, str) and enabled in {"true", "false"}:
        enabled = enabled == "true"
    if not isinstance(enabled, bool):
        raise ValueError("Document delivery activation must be an explicit boolean")
    values = {key: existing.get(key, "") for key in keys}
    if not enabled and not any(values.values()):
        return {enabled_key: False}
    expected_project = {"uat": "hushh-pda-uat", "production": "hushh-pda"}.get(
        environment
    )
    if (
        expected_project is None
        or project != expected_project
        or existing.get("environment") != environment
        or existing.get("google_cloud_project") != project
    ):
        raise ValueError(
            "Document delivery belongs to a different environment and project"
        )
    if (
        values[keys[0]] != f"{project}-document-delivery"
        or not isinstance(values[keys[1]], str)
        or not re.fullmatch(r"[0-9a-f]{64}", values[keys[1]])
    ):
        raise ValueError(
            "Document delivery requires an explicit qualified storage binding"
        )
    return {enabled_key: enabled, **values}


def _retained_feature_observation_binding(
    existing: dict[str, Any], *, project: str, environment: str
) -> dict[str, Any]:
    """Keep only the explicitly approved aggregate binding for this exact lane."""
    production_key = "one_metrics_feature_observations_binding_json"
    uat_key = "one_metrics_uat_feature_observations_binding_json"
    present = {key for key in (production_key, uat_key) if key in existing}
    if not present:
        return {}
    key = uat_key if environment == "uat" else production_key
    expected = {"production": "hushh-pda", "uat": "hushh-pda-uat"}.get(environment)
    if (
        expected is None
        or project != expected
        or existing.get("environment") != environment
        or existing.get("google_cloud_project") != project
        or present != {key}
    ):
        raise ValueError(
            "Feature observation binding belongs to a different environment"
        )
    try:
        row = existing[key]
        if isinstance(row, str):
            if len(row) > 4000:
                raise ValueError
            row = json.loads(row)
        fields = {
            "approved",
            "reportKind",
            "definitionVersion",
            "sourceGeneration",
            "scopeDigest",
            "populationPolicyRevision",
            "reconciliationDigest",
            "coverageFrom",
        }
        if environment == "uat":
            fields |= {"databaseName", "databaseUser"}
        if (
            not isinstance(row, dict)
            or set(row) != fields
            or row["approved"] is not True
            or row["reportKind"] != "feature_observations"
            or row["definitionVersion"] != "1"
            or len(json.dumps(row)) > 4000
        ):
            raise ValueError
        for field in (
            "sourceGeneration",
            "scopeDigest",
            "populationPolicyRevision",
            "reconciliationDigest",
        ):
            if not isinstance(row[field], str) or not re.fullmatch(
                r"[a-f0-9]{64}", row[field]
            ):
                raise ValueError
        if date.fromisoformat(row["coverageFrom"]).isoformat() != row["coverageFrom"]:
            raise ValueError
        if environment == "uat" and (
            not isinstance(row["databaseName"], str)
            or not re.fullmatch(r"[A-Za-z0-9_]{1,63}", row["databaseName"])
            or not isinstance(row["databaseUser"], str)
            or not re.fullmatch(r"[A-Za-z0-9_.@-]{1,128}", row["databaseUser"])
        ):
            raise ValueError
        return {key: dict(row)}
    except (ValueError, TypeError, KeyError):
        raise ValueError(
            "Feature observation binding must have its exact approved shape"
        ) from None


def retained_settings(
    existing: dict[str, Any], *, project: str, environment: str
) -> dict[str, Any]:
    retained: dict[str, Any] = {
        **_calling_policy["retained_calling_policy"](
            existing, project=project, environment=environment
        ),
        **_retained_referral_config(existing, project=project, environment=environment),
        **_retained_plg_config(existing, project=project, environment=environment),
        **_retained_dev_inference_bridge(
            existing, project=project, environment=environment
        ),
        **_retained_document_delivery(
            existing, project=project, environment=environment
        ),
        **_retained_feature_observation_binding(
            existing, project=project, environment=environment
        ),
        **_retained_feature_observation_binding(
            existing, project=project, environment=environment
        ),
    }
    auth_project = existing.get("firebase_auth_project_id")
    if auth_project is not None:
        expected = {
            "dev": "hushh-pda-dev",
            "uat": "hushh-pda-uat",
            "production": "hushh-pda",
        }.get(environment)
        if (
            not expected
            or project != expected
            or auth_project != expected
            or existing.get("environment") != environment
            or existing.get("google_cloud_project") != project
        ):
            raise ValueError(
                "Firebase Auth selection belongs to a different environment"
            )
        retained["firebase_auth_project_id"] = auth_project
    key = "auth_db_listener_isolation_enabled"
    if key in existing:
        value = existing[key]
        if not isinstance(value, bool) and value not in {"true", "false"}:
            raise ValueError("Listener isolation must be an explicit boolean")
        if (
            existing.get("environment") != environment
            or existing.get("google_cloud_project") != project
        ):
            raise ValueError("Listener isolation belongs to a different runtime")
        retained[key] = value
    return retained
