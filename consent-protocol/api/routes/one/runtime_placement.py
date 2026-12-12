"""Placement helpers for the One runtime routes: Private Pod switching and setup status.

Kept beside ``runtime.py`` (which is over its size budget) rather than in it. The
routes stay there; what they decide lives here so it can be read and tested alone.
"""

from __future__ import annotations

import logging
from typing import TYPE_CHECKING, Any, Literal

from fastapi import HTTPException

from hushh_mcp.services.placement_observation import PlacementReader, read_optional_placement

if TYPE_CHECKING:
    from hushh_mcp.services.user_cloud_service import UserCloud

logger = logging.getLogger(__name__)


def require_byoc_setup_enabled() -> None:
    """Reader schema availability never authorizes owner-cloud mutations."""
    from hushh_mcp.runtime_settings import personal_agent_enabled

    if not personal_agent_enabled():
        raise _refuse(503, "BYOC_UNAVAILABLE", "Cloud setup is not available in this environment.")


#: Stage entries ``owner_cloud_attach`` appends to a recorded setup job.
ATTACH_BLOCKED_STAGE = "attach_blocked"
ATTACH_STARTED_STAGE = "attach_started"


async def observe_managed_cloud(
    repo: PlacementReader, user_id: str
) -> tuple[dict | None, UserCloud | None]:
    """Observe placement before managed readiness; uncertainty never selects a host."""
    from api.routes.one import runtime

    try:
        observed = runtime.registry_host_snapshot(
            await read_optional_placement(repo, user_id, table="personal_agent_registry")
        )
    except Exception:  # noqa: BLE001 - unreadable placement is not absent placement
        raise runtime._cloud_status_unavailable() from None
    cloud = await runtime.resolve_user_cloud(user_id, registry_row=observed)
    if cloud is not None and cloud.lookup_failed:
        raise runtime._cloud_status_unavailable()
    return observed, cloud


async def require_setup_intent(
    user_id: str, *, provider: Literal["gcp", "azure"], project: str = ""
) -> None:
    """Both provider consent routes require the same durable pending admission."""
    from hushh_mcp.services.byoc_setup_intent import record_or_observe_intent
    from hushh_mcp.services.pod_files.contracts import FilesRefused
    from hushh_mcp.services.shared_files.registry import protect_placement_change

    try:
        async with protect_placement_change(user_id):
            recorded = await record_or_observe_intent(user_id, provider=provider, project=project)
    except FilesRefused as exc:
        raise _refuse(
            exc.status,
            exc.code,
            "Your Files library is unchanged. Moving it to a private agent is not available yet.",
        ) from None
    if not recorded:
        raise _refuse(
            503, "BYOC_SETUP_UNRECORDED", "Cloud setup could not be saved. Please try again."
        )


def _refuse(status: int, code: str, message: str) -> HTTPException:
    return HTTPException(status_code=status, detail={"code": code, "message": message})


async def _placement(user_id: str) -> str:
    from api.routes.one import personal_agent

    status = await personal_agent.resolve_personal_agent_status(user_id=user_id)
    return str(status.get("hostingMode") or "unknown")


async def switch_hosting_placement(user_id: str, *, target: Literal["own_cloud"]) -> dict[str, Any]:
    """Switch an owner's hosting mode safely from Profile Hosting onto Bring Your Own Cloud."""
    from hushh_mcp.services import byoc_setup_intent
    from hushh_mcp.services.personal_agent_placement_detach import detach_placement
    from hushh_mcp.services.personal_agent_registry_repo import PersonalAgentRegistryRepo

    if target != "own_cloud":
        raise _refuse(
            422,
            "INVALID_HOSTING_TARGET",
            "Only Bring your own cloud is supported through this switch.",
        )
    require_byoc_setup_enabled()

    mode = await _placement(user_id)
    if mode == "pending":
        try:
            cleared = await byoc_setup_intent.clear_intent(user_id)
        except Exception as exc:  # noqa: BLE001 - unreadable intent stays fail-closed
            raise _hosting_unavailable() from exc
        if cleared:
            mode = await _placement(user_id)
    if mode == "unknown":
        raise _hosting_unavailable()
    if mode == "pending":
        raise _refuse(
            409,
            "POD_SETUP_IN_PROGRESS",
            "Your cloud setup is still running. Wait for it to finish before switching hosting.",
        )

    detached_prior = False
    if mode == "hussh_pods":
        row = await PersonalAgentRegistryRepo().get(user_id)
        if row and row.get("external_agent_id"):
            try:
                detached = await detach_placement(
                    row=row,
                    reason="owner switched to Bring your own cloud",
                    allow_stalled_states=True,
                )
            except ValueError as exc:
                raise _refuse(409, "HOSTING_SWITCH_BLOCKED", str(exc)) from exc
            if detached is None:
                raise _refuse(
                    409,
                    "HOSTING_STATE_CHANGED",
                    "Hosting changed while switching. Refresh and try again.",
                )
            detached_prior = True
            return {"hostingMode": "unplaced", "detachedPriorHost": True}
    return {"hostingMode": mode, "detachedPriorHost": detached_prior}


def _hosting_unavailable() -> HTTPException:
    return _refuse(
        503,
        "HOSTING_STATUS_UNAVAILABLE",
        "We could not confirm your current pod setup. Try again.",
    )


def attach_blocked(stages: list[Any]) -> str | None:
    """The typed reason the last automatic attach stopped, or None once one started."""
    for entry in reversed(stages):
        if not isinstance(entry, dict):
            continue
        if entry.get("stage") == ATTACH_STARTED_STAGE:
            return None
        if entry.get("stage") == ATTACH_BLOCKED_STAGE:
            code = str(entry.get("code") or "").strip()
            return code or "ATTACH_BLOCKED"
    return None


def setup_status_fields(row: dict) -> dict[str, Any]:
    """The setup-status response for one job row, intent rows included."""
    from hushh_mcp.services import byoc_setup_job_service as jobs
    from hushh_mcp.services.byoc_setup_intent import intent_entry

    stages = list(row.get("stages") or [])
    intent = intent_entry(row) or {}
    return {
        "status": str(row.get("status") or ""),
        "stage": str(row.get("stage") or ""),
        "stages": stages,
        "projectId": str(row.get("project_id") or intent.get("project") or ""),
        "jobId": str(row.get("job_id") or ""),
        "errorCode": row.get("error_code"),
        "errorMessage": row.get("error_message"),
        "stale": jobs.is_stale(row),
        "updatedAt": str(row.get("updated_at") or "") or None,
        "attachBlocked": attach_blocked(stages),
    }


__all__ = ["attach_blocked", "setup_status_fields", "switch_hosting_placement"]


async def _require_unassigned_byoc(user_id: str) -> None:
    """First-time cloud setup cannot migrate or replace an active owner pod, except pooled ACE."""
    from api.routes.one.runtime_placement import require_byoc_setup_enabled
    from hushh_mcp.services.hosted_ace_placement import has_hosted_ace_evidence
    from hushh_mcp.services.personal_agent_placement_detach import detach_placement
    from hushh_mcp.services.personal_agent_registry_repo import PersonalAgentRegistryRepo
    from hushh_mcp.services.pooled_sandbox_cutover import sandbox_pool_cutover_enabled

    require_byoc_setup_enabled()
    repo = PersonalAgentRegistryRepo()
    try:
        row = await repo.get(user_id)
    except Exception as exc:
        raise HTTPException(
            status_code=503,
            detail={
                "code": "POD_ASSIGNMENT_UNVERIFIED",
                "message": "Cloud setup could not verify your existing agent.",
            },
        ) from exc
    if (
        row
        and sandbox_pool_cutover_enabled()
        and str(row.get("deployment_target") or "").strip().lower() == "ace"
        and str(row.get("backend") or "").strip().lower() in {"", "ace"}
        and has_hosted_ace_evidence(row)
        and bool(row.get("external_agent_id"))
    ):
        try:
            detached = await detach_placement(
                row=dict(row),
                reason="owner started Bring your own cloud setup",
                allow_stalled_states=True,
            )
        except ValueError as exc:
            raise _refuse(409, "HOSTING_SWITCH_BLOCKED", str(exc)) from exc
        if detached is None:
            raise _refuse(
                409,
                "HOSTING_STATE_CHANGED",
                "Hosting changed while starting cloud setup. Refresh and try again.",
            )
        row = await repo.get(user_id)
    if row and (
        row.get("external_agent_id")
        or row.get("status") in {"provisioning", "connecting", "provisioned"}
    ):
        raise HTTPException(
            status_code=409,
            detail={
                "code": "POD_ASSIGNMENT_PRESERVED",
                "message": "Your existing pod is preserved. Cloud moves need a separate migration.",
            },
        )
