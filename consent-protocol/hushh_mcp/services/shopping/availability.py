"""Development rollout shared by the HTTP route and the Agent One tool."""

import os

from hushh_mcp.runtime_settings import get_app_runtime_settings


def shopping_comparison_enabled() -> bool:
    return (
        get_app_runtime_settings().environment in {"dev", "development"}
        and os.environ.get("SHOPPING_COMPARISON_ENABLED") != "0"
    )
