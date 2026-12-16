"""Authenticated UAT-only selection on fixed synthetic inputs. No tool dispatch."""

import asyncio
import os
import re
from uuid import uuid4

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, ConfigDict, Field

from api.routes.external_connectors import PrivateConnectorRoute
from api.routes.one.pod_command_proposals import command_owner_context
from api.routes.one.pod_turn import PodTurnRequest, _resolve_model, _resolve_owner_target
from hushh_mcp.one_adk.pod_agui_context import PodChatContext
from hushh_mcp.one_adk.uat_replay_cases import case_inputs_sha256, get_case, receipt_label
from hushh_mcp.runtime_providers.gemini_config import resolve_fleet_model_name
from hushh_mcp.runtime_settings import pod_mode, pod_sentinel_model_enabled
from hushh_mcp.services.pod_platform import pod_revision_name
from hushh_mcp.services.pod_session_authority import SCOPE_POD_STATUS

_MODEL = "gemini-4-hydrogen"
_PROJECT = "hushh-pda-uat"
_inference = asyncio.Lock()


def _deployment() -> tuple[str, str]:
    # Warm standby imports routers before receiving its lease. Bind on each request.
    tag = os.getenv("HUSSH_POD_IMAGE_TAG", "")
    revision = pod_revision_name()
    if (
        not pod_mode()
        or os.getenv("HUSHH_DEPLOY_ENV") != "uat"
        or os.getenv("HUSSH_SENTINEL_VERTEX_PROJECT") != _PROJECT
        or any(
            os.getenv(name) not in (None, "", "uat")
            for name in ("APP_ENV", "ENVIRONMENT", "DEPLOY_ENV", "_DEPLOY_ENV")
        )
        or os.getenv("GOOGLE_CLOUD_PROJECT") not in (None, "", _PROJECT)
        or not re.fullmatch(r"uat-[a-f0-9]{40}-[1-9][0-9]*-[1-9][0-9]*", tag)
        or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}", revision)
    ):
        raise HTTPException(404, detail="Replay unavailable")
    return tag, revision


router = APIRouter(
    prefix="/api/one/pod",
    route_class=PrivateConnectorRoute,
    dependencies=[Depends(_deployment)],
    include_in_schema=False,
)


class ReplayRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    case_id: str = Field(min_length=1, max_length=128)
    attempt: int = Field(ge=1, le=2)


def _managed_model() -> None:
    # An owner-selected model always wins. Never send a sealed key into the replay.
    options = PodTurnRequest(message="Synthetic UAT evaluation")
    _, (provider, model, mode) = _resolve_owner_target(options, *_resolve_model(options))
    if (
        provider != "gemini"
        or mode != "sentinel_vertex"
        or not pod_sentinel_model_enabled()
        or resolve_fleet_model_name(model) != _MODEL
    ):
        raise HTTPException(409, detail="Replay model unavailable")


async def _selection(case_id: str) -> tuple[str | None, str]:
    from hushh_mcp.one_adk.uat_replay_isolation import isolated_request
    from hushh_mcp.one_adk.uat_replay_model import select_first_tool

    request = await isolated_request(case_id, model_name=_MODEL)
    return await select_first_tool(request)


@router.post("/first-tool-replay")
async def first_tool_replay(
    payload: ReplayRequest, owner: PodChatContext = Depends(command_owner_context)
):
    if owner.authority.environment != "uat" or SCOPE_POD_STATUS not in owner.claims.get(
        "scopes", ()
    ):
        raise HTTPException(403, detail="Replay unavailable")
    identity = _deployment()
    try:
        get_case(payload.case_id)
        digest = case_inputs_sha256()
    except ValueError:
        raise HTTPException(422, detail="Invalid replay case") from None
    # Only one synthetic selection may consume this Pod at a time.
    if _inference.locked():
        raise HTTPException(429, detail="Replay busy")
    async with _inference:
        try:
            await owner.require_access()
            _managed_model()
            async with asyncio.timeout(90):
                first, roster = await _selection(payload.case_id)
            await owner.require_access()
            if _deployment() != identity:
                raise HTTPException(409, detail="Replay source changed")
        except HTTPException:
            raise
        except Exception:
            raise HTTPException(503, detail="Replay unavailable") from None
    return {
        "schema": "one.uat.first_tool.v1",
        "case_id": payload.case_id,
        "attempt": payload.attempt,
        "model": _MODEL,
        "image_tag": identity[0],
        "revision": identity[1],
        "case_inputs_sha256": digest,
        "roster_sha256": roster,
        "first_tool": receipt_label(first),
        "tools_executed": 0,
        "synthetic": True,
        "request_id": uuid4().hex,
    }
