"""Production push admission. No request path talks to the control plane."""

import asyncio
import logging
import os
import time
from collections.abc import Awaitable, Callable
from functools import lru_cache
from typing import Any

_SERVICE = "consent-protocol"
_PROJECT = "hushh-pda"
_POLL_SECONDS = 10
_valid_until = 0.0
logger = logging.getLogger(__name__)


def requires_traffic() -> bool:
    return os.getenv("HUSHH_DEPLOY_ENV") == "production" or (
        os.getenv("GOOGLE_CLOUD_PROJECT") == _PROJECT and os.getenv("K_SERVICE") == _SERVICE
    )


def awaiting_traffic() -> bool:
    return requires_traffic() and time.monotonic() >= _valid_until


def serving(doc: dict[str, Any] | None) -> bool:
    """Require reconciled public traffic, never a candidate URL or latest-ready pointer."""
    revision = os.getenv("K_REVISION", "")
    if not (
        doc
        and revision.startswith(f"{_SERVICE}-")
        and os.getenv("K_SERVICE") == _SERVICE
        and os.getenv("GOOGLE_CLOUD_PROJECT") == _PROJECT
        and os.getenv("HUSHH_DEPLOY_ENV") == "production"
        and os.getenv("HUSHH_DEPLOY_SOURCE") == "deploy-production"
        and os.getenv("HUSHH_TRAFFIC_POSTURE") == "live"
        and os.getenv("ONE_BACKGROUND_PUSH_DISABLED") == "false"
    ):
        return False
    metadata, status = doc["metadata"], doc["status"]
    if (
        metadata["name"] != _SERVICE
        or not metadata.get("generation")
        or metadata["generation"] != status.get("observedGeneration")
        or not any(c["type"] == "Ready" and c["status"] == "True" for c in status["conditions"])
    ):
        return False
    for rows in (doc["spec"]["traffic"], status["traffic"]):
        if not isinstance(rows, list):
            return False
        active = []
        for row in rows:
            percent = row.get("percent", 0)
            if type(percent) is not int or not 0 <= percent <= 100:
                return False
            if percent:
                active.append((row.get("revisionName"), percent))
        if active != [(revision, 100)]:
            return False
    return True


@lru_cache(maxsize=1)
def _client() -> Any:
    """Reuse the process-local ADC client. Never cache its traffic response."""
    from hushh_mcp.services.gcp_run_client import (
        GcpRunClient,
        load_operator_credentials,
    )

    return GcpRunClient(
        project=_PROJECT,
        region="us-central1",
        credentials=load_operator_credentials(""),
    )


def _observe() -> bool:
    return serving(_client().get_service(_SERVICE))


async def supervise(start: Callable[[], Awaitable[None]]) -> None:
    """Start prewarmed workers once after cutover. Revoke on failure or stale observation."""
    global _valid_until
    started = False
    try:
        while True:
            before = time.monotonic()
            try:
                allowed = await asyncio.to_thread(_observe)
            except Exception as exc:  # Malformed response, transport or IAM failure.
                logger.warning("push.serving_unverified reason=%s", type(exc).__name__)
                allowed = False
            _valid_until = before + 2 * _POLL_SECONDS if allowed else 0.0
            if not started and not awaiting_traffic():
                await start()
                started = True
            await asyncio.sleep(_POLL_SECONDS)
    finally:
        _valid_until = 0.0
