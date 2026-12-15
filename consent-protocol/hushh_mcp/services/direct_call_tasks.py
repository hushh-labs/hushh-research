"""Cloud Tasks admission for the transactional incoming-call outbox.

No task contains an APNs token, user identity, signaling, or relay credentials.
"""

from __future__ import annotations

import base64
import json
import os
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from uuid import UUID

import google.auth
from google.auth.transport.requests import AuthorizedSession

from hushh_mcp.services.direct_call_policy import CallError

_ORIGINS = {
    "dev": ("hushh-pda-dev", {"https://consent-protocol-621416509462.us-central1.run.app"}),
    "uat": (
        "hushh-pda-uat",
        {"https://api.uat.hushh.ai", "https://consent-protocol-f2gsa4kfsq-uc.a.run.app"},
    ),
}


@dataclass(frozen=True)
class TaskConfig:
    project: str
    origin: str

    @classmethod
    def load(cls) -> TaskConfig:
        environment = os.getenv("ENVIRONMENT", "").lower()
        value = _ORIGINS.get(environment)
        origin = os.getenv("DIRECT_CALLS_TASK_ORIGIN", "")
        if not value or origin not in value[1] or os.getenv("GOOGLE_CLOUD_PROJECT", "") != value[0]:
            raise CallError("CALL_VOIP_UNAVAILABLE", "Calling delivery is unavailable.", 503)
        return cls(value[0], origin)

    @property
    def queue(self) -> str:
        return f"projects/{self.project}/locations/us-central1/queues/direct-call-voip"

    @property
    def worker(self) -> str:
        return f"direct-call-voip-worker@{self.project}.iam.gserviceaccount.com"

    @property
    def scheduler(self) -> str:
        return f"direct-call-retention-sched@{self.project}.iam.gserviceaccount.com"


def enabled() -> bool:
    return os.getenv("DIRECT_CALLS_TASKS_ENABLED") == "1"


def available() -> bool:
    if not enabled():
        return True
    try:
        TaskConfig.load()
    except CallError:
        return False
    return True


def enqueue(call_id: str, expires_at: int, delivery_id: str) -> None:
    """Create tasks after staging; an early worker retries while the call prepares."""
    config = TaskConfig.load()
    call_id = str(UUID(call_id))
    delivery_id = str(UUID(delivery_id))
    body = base64.b64encode(
        json.dumps({"callId": call_id, "expiresAt": expires_at}).encode()
    ).decode()
    task = {
        "name": f"{config.queue}/tasks/call-{delivery_id}-initial",
        "dispatchDeadline": "30s",
        "httpRequest": {
            "httpMethod": "POST",
            "url": config.origin + "/api/internal/direct-calls/dispatch",
            "headers": {"Content-Type": "application/json"},
            "oidcToken": {"serviceAccountEmail": config.worker, "audience": config.origin},
            "body": body,
        },
    }
    try:
        credentials, _ = google.auth.default(
            scopes=["https://www.googleapis.com/auth/cloud-platform"]
        )
        # A second, delayed task revisits committed pending work if the first
        # task exhausts its retries. Both must be accepted before ringing.
        delay = min(15, max(0, expires_at - int(time.time()) - 5))
        recovery = {
            **task,
            "name": f"{config.queue}/tasks/call-{delivery_id}-recovery",
            "scheduleTime": datetime.fromtimestamp(time.time() + delay, timezone.utc)
            .isoformat()
            .replace("+00:00", "Z"),
        }
        with AuthorizedSession(credentials) as session:
            for item in (task, recovery):
                response = session.post(
                    f"https://cloudtasks.googleapis.com/v2/{config.queue}/tasks",
                    json={"task": item},
                    timeout=5,
                    allow_redirects=False,
                )
                # A conflict may be a tombstone, not a live delivery.
                if response.status_code not in {200, 201}:
                    raise ValueError("task unavailable")
    except Exception:
        # Never include provider response bodies, credentials or task bodies in errors.
        raise CallError("CALL_VOIP_UNAVAILABLE", "Calling delivery is unavailable.", 503) from None
