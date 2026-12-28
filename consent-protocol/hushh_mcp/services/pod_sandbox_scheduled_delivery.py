"""Due-time delivery for the Confidential Sandbox through its signed Hub door."""

from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import os
import re
import time
from datetime import UTC, datetime
from urllib.parse import quote

from pydantic import BaseModel, ConfigDict, Field

from hushh_mcp.services.pod_scheduled_contracts import ScheduleRefused, occurrence_id

OFFER_PATH = "/api/one/pod/schedule-delivery/offer"
WORKER_PATH = "/api/one/pod/tasks/worker"
DISPATCH_DEADLINE_SECONDS = 1000
#: For you: the sandbox books its next morning run; the Hub turns it into one signed task.
FEED_WAKE_OFFER_PATH = "/api/one/pod/feed/for-you/wake-offer"
FEED_WAKE_PATH = "/api/one/pod/feed/for-you/wake"
FEED_WAKE_DEADLINE_SECONDS = 300
FEED_WAKE_MAX_AHEAD_SECONDS = 36 * 3600
#: The only owner paths a signed Cloud Task may call through the edge.
SANDBOX_WORKER_PATHS = frozenset({WORKER_PATH, FEED_WAKE_PATH})
WORKER_EMAIL_ENV = "HUSSH_SANDBOX_TASK_WORKER_EMAIL"
QUEUE_ENV = "HUSSH_SANDBOX_TASK_QUEUE"
SCHEDULED_DELIVERY_ENABLED_ENV = "HUSSH_SANDBOX_SCHEDULED_DELIVERY_ENABLED"
_DEV_PROJECT = "hushh-pda-dev"
_PROJECT_BY_LANE: dict[str, str] = {
    "dev": _DEV_PROJECT,
    "uat": "hushh-pda-uat",
    "production": "hushh-pda",
}
_DEFAULT_SCHEDULED_DELIVERY_LANES = frozenset({"dev", "uat"})
_CHECKPOINT_SECONDS = 28 * 86400


def normalize_sandbox_environment(environment: str | None = None) -> str:
    if environment is None:
        from hushh_mcp.services.dev_simulation_guard import deploy_lane

        raw = deploy_lane()
    else:
        raw = str(environment).strip().lower()
    if raw in {"dev", "development"}:
        return "dev"
    if raw == "uat":
        return "uat"
    if raw in {"prod", "production"}:
        return "production"
    return ""


def _normalized_sandbox_lane() -> str:
    return normalize_sandbox_environment()


def sandbox_scheduled_delivery_enabled(environment: str | None = None) -> bool:
    """Per-environment rollout switch: Dev and UAT on by default, Production off by default."""
    lane = normalize_sandbox_environment(environment)
    if lane not in _PROJECT_BY_LANE:
        return False
    override = os.getenv(SCHEDULED_DELIVERY_ENABLED_ENV)
    if override is not None and override.strip() != "":
        clean = override.strip().lower()
        if clean in {"1", "true", "yes", "on"}:
            return True
        if clean in {"0", "false", "no", "off"}:
            return False
        return False
    return lane in _DEFAULT_SCHEDULED_DELIVERY_LANES


class SandboxScheduleOffer(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, hide_input_in_errors=True)
    schedule_id: str = Field(pattern=r"^schedule_[a-f0-9]{32}$")
    revision: int = Field(ge=1, le=2**53 - 1)
    occurrence_id: str = Field(pattern=r"^[a-f0-9]{32}$")
    due_at: int = Field(gt=0, le=253402300799)
    notice_only: bool = False


def sandbox_worker_email() -> str:
    lane = _normalized_sandbox_lane()
    if not sandbox_scheduled_delivery_enabled(lane):
        raise ScheduleRefused("SCHEDULE_CLOUD_DELIVERY_UNQUALIFIED")
    project = _PROJECT_BY_LANE.get(lane, "")
    worker = os.getenv(WORKER_EMAIL_ENV, "")
    if not project or not re.fullmatch(
        rf"[a-z][a-z0-9-]{{4,28}}[a-z0-9]@{re.escape(project)}\.iam\.gserviceaccount\.com", worker
    ):
        raise ScheduleRefused("SCHEDULE_CLOUD_DELIVERY_UNQUALIFIED")
    return worker


class SandboxScheduledDelivery:
    def __init__(self, *, fallback=None):
        self.fallback = fallback

    def require_ready(self) -> None:
        from hushh_mcp.services.pod_owner_cloud import hosted_ace_runtime

        if not hosted_ace_runtime():
            raise ScheduleRefused("SCHEDULE_CLOUD_DELIVERY_UNQUALIFIED")
        sandbox_worker_email()

    async def offer_notice_repair(
        self, schedule_id: str, revision: int, occurrence: str, due_at: int
    ) -> None:
        from hushh_mcp.services.pod_hub_client import PodHubClient, PodHubUnavailable

        self.require_ready()
        try:
            response = await asyncio.to_thread(
                PodHubClient().post,
                OFFER_PATH,
                json={
                    "schedule_id": schedule_id,
                    "revision": revision,
                    "occurrence_id": occurrence,
                    "due_at": due_at,
                    "notice_only": True,
                },
                allow_redirects=False,
            )
        except PodHubUnavailable:
            raise ScheduleRefused("SCHEDULE_NOTICE_WAKE_UNAVAILABLE") from None
        if response.status_code != 204:
            raise ScheduleRefused("SCHEDULE_NOTICE_WAKE_UNAVAILABLE")

    async def offer(self, schedule_id: str, revision: int, occurrence_id: str, due_at: int) -> None:
        from hushh_mcp.services.pod_hub_client import PodHubClient, PodHubUnavailable

        self.require_ready()
        try:
            response = await asyncio.to_thread(
                PodHubClient().post,
                OFFER_PATH,
                json={
                    "schedule_id": schedule_id,
                    "revision": revision,
                    "occurrence_id": occurrence_id,
                    "due_at": due_at,
                },
                allow_redirects=False,
            )
        except PodHubUnavailable:
            raise ScheduleRefused("SCHEDULE_DELIVERY_UNCONFIRMED") from None
        if response.status_code == 204:
            return
        if response.status_code == 503 and self.fallback is not None:
            try:
                body = response.json()
            except ValueError:
                body = None
            detail = body.get("detail") if isinstance(body, dict) else None
            refusal_code = detail.get("code") if isinstance(detail, dict) else None
            if refusal_code in {
                "SCHEDULE_CLOUD_DELIVERY_UNQUALIFIED",
                "SCHEDULE_DELIVERY_NOT_CONFIGURED",
            }:
                await self.fallback.offer(schedule_id, revision, occurrence_id, due_at)
                return
        raise ScheduleRefused("SCHEDULE_DELIVERY_FAILED")


def sandbox_cloud_task(offer: SandboxScheduleOffer, *, placement, now: int) -> tuple[str, dict]:
    """Build a metadata-only task to the caller's verified owner route."""
    from hushh_mcp.services.pooled_sandbox_cutover import _edge_public_base_url

    lane = _normalized_sandbox_lane()
    project = _PROJECT_BY_LANE.get(lane, "")
    worker = sandbox_worker_email()
    queue = os.getenv(QUEUE_ENV, "")
    if not project or not re.fullmatch(
        rf"projects/{re.escape(project)}/locations/us-central1/queues/[a-zA-Z0-9_-]+", queue
    ):
        raise ScheduleRefused("SCHEDULE_DELIVERY_NOT_CONFIGURED")
    base = _edge_public_base_url()
    placement_env = normalize_sandbox_environment(getattr(placement, "environment", ""))
    if (
        not base
        or placement_env != lane
        or placement.url != f"{base}/u/{quote(placement.hushh_id, safe='')}"
        or offer.due_at > now + 366 * 86400
        or (
            offer.notice_only
            and (not sandbox_scheduled_delivery_enabled(lane) or offer.due_at > now + 900)
        )
        or (
            not offer.notice_only
            and offer.occurrence_id
            != occurrence_id(offer.schedule_id, offer.revision, offer.due_at)
        )
    ):
        raise ScheduleRefused("SCHEDULE_DELIVERY_REFUSED")

    remaining = max(0, offer.due_at - now)
    dispatch_at = (
        offer.due_at - max(0, (remaining - 1) // _CHECKPOINT_SECONDS) * _CHECKPOINT_SECONDS
    )
    if dispatch_at < 1:
        raise ScheduleRefused("SCHEDULE_DELIVERY_REFUSED")
    owner_tag = hashlib.sha256(placement.hushh_id.encode()).hexdigest()[:32]
    body = offer.model_dump(exclude={"due_at"}, exclude_defaults=True)
    task_name = (
        f"sandbox-{owner_tag}-{offer.occurrence_id}-notice-{offer.revision}"
        if offer.notice_only
        else f"sandbox-{owner_tag}-{offer.occurrence_id}-{dispatch_at}"
    )
    return queue, {
        "name": f"{queue}/tasks/{task_name}",
        "scheduleTime": datetime.fromtimestamp(dispatch_at, UTC).isoformat(),
        "dispatchDeadline": f"{DISPATCH_DEADLINE_SECONDS}s",
        "httpRequest": {
            "httpMethod": "POST",
            "url": placement.url + WORKER_PATH,
            "headers": {"Content-Type": "application/json"},
            "oidcToken": {"serviceAccountEmail": worker, "audience": placement.url},
            "body": base64.b64encode(json.dumps(body).encode()).decode(),
        },
    }


class FeedWakeOffer(BaseModel):
    """A due time and nothing else: the wake carries no owner content."""

    model_config = ConfigDict(extra="forbid", strict=True, hide_input_in_errors=True)
    due_at: int = Field(gt=0, le=253402300799)


def feed_wake_cloud_task(offer: FeedWakeOffer, *, placement, now: int) -> tuple[str, dict]:
    """One task per owner and due time to the owner's own For you wake route."""
    from hushh_mcp.services.pooled_sandbox_cutover import _edge_public_base_url

    lane = _normalized_sandbox_lane()
    project = _PROJECT_BY_LANE.get(lane, "")
    worker = sandbox_worker_email()
    queue = os.getenv(QUEUE_ENV, "")
    if not project or not re.fullmatch(
        rf"projects/{re.escape(project)}/locations/us-central1/queues/[a-zA-Z0-9_-]+", queue
    ):
        raise ScheduleRefused("SCHEDULE_DELIVERY_NOT_CONFIGURED")
    base = _edge_public_base_url()
    placement_env = normalize_sandbox_environment(getattr(placement, "environment", ""))
    if (
        not base
        or placement_env != lane
        or placement.url != f"{base}/u/{quote(placement.hushh_id, safe='')}"
        or offer.due_at <= now
        or offer.due_at > now + FEED_WAKE_MAX_AHEAD_SECONDS
    ):
        raise ScheduleRefused("SCHEDULE_DELIVERY_REFUSED")
    owner_tag = hashlib.sha256(placement.hushh_id.encode()).hexdigest()[:32]
    return queue, {
        # The same owner and time always names the same task, so repeat offers collapse.
        "name": f"{queue}/tasks/feed-{owner_tag}-{offer.due_at}",
        "scheduleTime": datetime.fromtimestamp(offer.due_at, UTC).isoformat(),
        "dispatchDeadline": f"{FEED_WAKE_DEADLINE_SECONDS}s",
        "httpRequest": {
            "httpMethod": "POST",
            "url": placement.url + FEED_WAKE_PATH,
            "headers": {"Content-Type": "application/json"},
            "oidcToken": {"serviceAccountEmail": worker, "audience": placement.url},
            "body": base64.b64encode(b"{}").decode(),
        },
    }


def enqueue_feed_wake(offer: FeedWakeOffer, *, placement) -> None:
    """Run in the Hub's thread pool with the Hub runtime's ambient identity."""
    queue, task = feed_wake_cloud_task(offer, placement=placement, now=int(time.time()))
    _create_cloud_task(queue, task)


def enqueue_sandbox_schedule(offer: SandboxScheduleOffer, *, placement) -> None:
    """Run in the Hub's thread pool with the Hub runtime's ambient identity."""
    queue, task = sandbox_cloud_task(offer, placement=placement, now=int(time.time()))
    _create_cloud_task(queue, task)


def _create_cloud_task(queue: str, task: dict) -> None:
    import google.auth
    from google.auth.transport.requests import AuthorizedSession

    try:
        credentials, _ = google.auth.default(
            scopes=["https://www.googleapis.com/auth/cloud-platform"]
        )
        with AuthorizedSession(credentials) as session:
            response = session.post(
                f"https://cloudtasks.googleapis.com/v2/{queue}/tasks",
                json={"task": task},
                timeout=20,
                allow_redirects=False,
            )
    except Exception:
        raise ScheduleRefused("SCHEDULE_DELIVERY_UNCONFIRMED") from None
    if response.status_code not in {200, 201, 409}:
        raise ScheduleRefused("SCHEDULE_DELIVERY_FAILED")
