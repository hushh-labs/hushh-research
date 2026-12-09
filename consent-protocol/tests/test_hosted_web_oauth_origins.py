from __future__ import annotations

import json
from pathlib import Path

from hushh_mcp.services.agent_sandbox.sentinel_proxy_server import (
    HOSTED_WEB_OAUTH_ORIGINS,
)
from hushh_mcp.services.pod_google_oauth import HOSTED_WEB_ORIGINS_BY_ENV


def test_hosted_web_oauth_origins_match_canonical_registry() -> None:
    repo_root = Path(__file__).resolve().parents[2]
    registry = json.loads(
        (repo_root / "deploy" / "google-oauth-web-origins.json").read_text(encoding="utf-8")
    )
    registry_origins = set(registry["hosted_web_oauth_origins"])
    pod_oauth_origins = set().union(*HOSTED_WEB_ORIGINS_BY_ENV.values())
    assert set(HOSTED_WEB_OAUTH_ORIGINS) == registry_origins
    assert pod_oauth_origins == registry_origins

    expected_canonical = {
        f"https://{prefix}{domain}"
        for prefix in ("one.", "stage.one.", "uat.one.", "dev.one.")
        for domain in ("hussh.si", "hushh.si", "hussh.ai", "hushh.ai")
    }
    assert expected_canonical <= set(HOSTED_WEB_OAUTH_ORIGINS)

    covered = {
        origin
        for client in registry["clients"].values()
        for origin in client.get("required_javascript_origins", [])
    }
    assert registry_origins <= covered
