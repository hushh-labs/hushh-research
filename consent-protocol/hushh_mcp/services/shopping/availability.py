"""Development rollout shared by the HTTP route and the Agent One tool."""

import os

from hushh_mcp.runtime_settings import get_app_runtime_settings
from hushh_mcp.services.pod_owner_cloud import personal_sandbox_workspace_runtime


def shopping_comparison_enabled() -> bool:
    return (
        get_app_runtime_settings().environment in {"dev", "development"}
        and os.environ.get("SHOPPING_COMPARISON_ENABLED") != "0"
    )


def owner_shopping_available() -> bool:
    return shopping_comparison_enabled() and personal_sandbox_workspace_runtime()
