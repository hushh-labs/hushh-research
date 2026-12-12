"""Resolve where a person's agent runs: a pod (Confidential Sandbox or BYOC), pending, or unplaced.

Legacy Shared Hosting has been completely removed. Every account runs on a
Private Pod (Confidential Sandbox ``hussh_pods`` or owner-managed ``byoc``);
missing placement resolves to ``unplaced`` so pooled sandbox cutover or the
private hosting chooser places the owner onto a Private Pod.
"""

from __future__ import annotations

import logging
from datetime import datetime, timedelta, timezone
from typing import Any, Optional

from hushh_mcp.services.compute_backend import (
    HOSTED_CLOUD_TARGETS,
    is_known_pod_target,
    is_owner_cloud_target,
)
from hushh_mcp.services.placement_observation import read_optional_placement

logger = logging.getLogger(__name__)

#: A setup the person began but whose sign-in has not come back yet.
CONSENT_PENDING_STAGE = "consent_pending"

#: How long an untouched begin keeps a person pending. A sign-in that never came
#: back stops counting after this, so an abandoned "Connect" does not hold an
#: unplaced person off the chooser forever.
INTENT_EXPIRES_AFTER = timedelta(hours=1)


def resolve_hosting_mode(
    *,
    row: dict | None,
    registry_read_ok: bool,
    setup_job: dict | None,
    setup_job_read_ok: bool,
    now: Optional[datetime] = None,
) -> str:
    """Resolve placement from the owner registry and setup job.

    Missing or inconsistent evidence is never interpreted as permission to create a
    different kind of host, and the absence of a pod placement is ``unplaced``.
    """
    if not registry_read_ok or not setup_job_read_ok:
        return "unknown"

    deployment_target = str((row or {}).get("deployment_target") or "").strip()
    if deployment_target and not is_known_pod_target(deployment_target):
        return "unknown"

    status = str((row or {}).get("status") or "").strip()
    if status in {"pending", "provisioning", "connecting"}:
        return "pending"

    if is_owner_cloud_target(deployment_target):
        return "byoc"
    if deployment_target in HOSTED_CLOUD_TARGETS:
        return "hussh_pods"
    if status in {"provisioned", "needs_reinit", "suspended"}:
        return "unknown"
    if row is not None and status not in {"", "unprovisioned", "reaped"}:
        return "unknown"
    if not _unassigned_placement_clear(row):
        return "unknown"

    if setup_job is not None and abandoned_intent(setup_job, now=now):
        setup_job = None
    if setup_job is not None and not setup_job_superseded_by_detach(row, setup_job):
        stage = str(setup_job.get("stage") or "").strip()
        if stage == "attached":
            return "unknown"
        return "pending"
    return "unplaced"


def _instant(value: Any) -> Optional[datetime]:
    """A timestamp from a row (datetime, ISO text or epoch milliseconds), UTC-aware."""
    if isinstance(value, datetime):
        parsed = value
    elif isinstance(value, (int, float)) and not isinstance(value, bool):
        parsed = datetime.fromtimestamp(float(value) / 1000.0, tz=timezone.utc)
    elif isinstance(value, str) and value.strip():
        try:
            parsed = datetime.fromisoformat(value.strip().replace("Z", "+00:00"))
        except ValueError:
            return None
    else:
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)


def abandoned_intent(setup_job: dict, *, now: Optional[datetime] = None) -> bool:
    """True for an untouched begin (``consent_pending``) older than the expiry.

    Only an intent row qualifies: no worker, no project, still at its first stage.
    An intent whose time does not read stays pending (fail closed to pending).
    """
    if str(setup_job.get("stage") or "").strip() != CONSENT_PENDING_STAGE:
        return False
    if str(setup_job.get("status") or "").strip() != "pending":
        return False
    if str(setup_job.get("project_id") or "").strip():
        return False
    touched = _instant(setup_job.get("updated_at") or setup_job.get("created_at"))
    if touched is None:
        return False
    return (now or datetime.now(timezone.utc)) - touched > INTENT_EXPIRES_AFTER


def _whole_second(value: datetime) -> datetime:
    """``detachedAt`` is written at whole seconds; compare both sides at that precision.

    Otherwise a choice or job made earlier in the same second as a detach reads newer.
    A tie then counts as before the detach (fail closed to the chooser).
    """
    return value.replace(microsecond=0)


def _detach_history_readable(row: dict | None) -> bool:
    """Malformed placement history cannot establish permission to use Shared."""
    metadata = (row or {}).get("backend_metadata")
    if metadata is None:
        return True
    if not isinstance(metadata, dict):
        return False
    if "detachedPlacements" not in metadata:
        return True
    detached = metadata["detachedPlacements"]
    return isinstance(detached, list) and all(isinstance(item, dict) for item in detached)


def _last_detach(row: dict | None) -> Optional[dict]:
    metadata = (row or {}).get("backend_metadata")
    detached = metadata.get("detachedPlacements") if isinstance(metadata, dict) else None
    if not isinstance(detached, list) or not detached or not isinstance(detached[-1], dict):
        return None
    return detached[-1]


def _unassigned_placement_clear(row: dict | None) -> bool:
    """An empty target cannot release unresolved resources or lifecycle work."""
    if not _detach_history_readable(row):
        return False
    record = row or {}
    resource_fields = (
        "backend",
        "external_agent_id",
        "pod_pubkey",
        "pod_key_id",
        "pod_signing_pubkey",
        "pod_signing_key_id",
        "user_cloud_project",
        "user_cloud_region",
        "user_cloud_bootstrap_sa",
        "user_cloud_authorized_at",
        "user_cloud_tenant_id",
        "user_cloud_subscription_id",
        "user_cloud_resource_group",
    )
    if any(record.get(field) not in (None, "") for field in resource_fields):
        return False
    metadata = record.get("backend_metadata") or {}
    if set(metadata) - {"detachedPlacements"}:
        return False
    route = record.get("a2a_route")
    if route:
        # Detach deliberately preserves the stable identity route. Only its
        # recorded snapshot establishes that this is history, not an assignment.
        detached = _last_detach(row)
        if not detached or route != detached.get("a2a_route"):
            return False
        for field in ("user_id", "hushh_id"):
            if record.get(field) != detached.get(field):
                return False
    return True


def setup_job_superseded_by_detach(row: dict | None, setup_job: dict) -> bool:
    """A setup job for a placement the owner has since detached or left for ACE is history."""
    from hushh_mcp.services.hosted_ace_placement import has_hosted_ace_evidence

    if has_hosted_ace_evidence(row) and str(setup_job.get("status") or "").strip() != "running":
        return True
    detach = _last_detach(row)
    if detach is None:
        return False
    created_at = _instant(setup_job.get("created_at"))
    detached_at = _instant(detach.get("detachedAt"))
    if created_at is not None and detached_at is not None:
        return _whole_second(created_at) <= _whole_second(detached_at)
    if str(setup_job.get("stage") or "").strip() != "attached":
        return False
    project = str(setup_job.get("project_id") or "").strip()
    return bool(project) and project == str(detach.get("user_cloud_project") or "").strip()


async def setup_job_is_detached_history(user_id: str, setup_job: dict) -> bool:
    """Read the registry and apply ``setup_job_superseded_by_detach`` to a setup job."""
    from hushh_mcp.services import personal_agent_registry_repo as registry

    try:
        row = await registry.PersonalAgentRegistryRepo().get(user_id)
    except Exception:
        logger.warning("setup_job_detach_check.registry_unreadable user=%s", user_id)
        return False
    return setup_job_superseded_by_detach(row, setup_job)


async def resolve_observed_hosting_mode(
    *, user_id: str, row: dict | None, registry_read_ok: bool
) -> str:
    """Complete a registry observation with setup-job evidence."""
    setup_job = None
    setup_job_read_ok = registry_read_ok
    if registry_read_ok and not str((row or {}).get("deployment_target") or "").strip():
        from hushh_mcp.services.byoc_setup_job_service import ByocSetupJobRepo

        try:
            setup_job = await read_optional_placement(
                ByocSetupJobRepo(), user_id, table="byoc_setup_jobs"
            )
        except Exception:
            logger.warning("personal_agent.hosting_setup_observation_unavailable")
            setup_job_read_ok = False
    return resolve_hosting_mode(
        row=row,
        registry_read_ok=registry_read_ok,
        setup_job=setup_job,
        setup_job_read_ok=setup_job_read_ok,
    )


async def get_owner_hosting_mode(user_id: str) -> str:
    """Read placement for an already authenticated owner; unavailable fails closed."""
    from hushh_mcp.services.personal_agent_registry_repo import PersonalAgentRegistryRepo

    try:
        row = await read_optional_placement(
            PersonalAgentRegistryRepo(), user_id, table="personal_agent_registry"
        )
    except Exception:
        logger.warning("personal_agent.hosting_registry_observation_unavailable")
        return "unknown"
    return await resolve_observed_hosting_mode(user_id=user_id, row=row, registry_read_ok=True)


__all__ = [
    "CONSENT_PENDING_STAGE",
    "INTENT_EXPIRES_AFTER",
    "abandoned_intent",
    "get_owner_hosting_mode",
    "resolve_hosting_mode",
    "resolve_observed_hosting_mode",
    "setup_job_superseded_by_detach",
]
