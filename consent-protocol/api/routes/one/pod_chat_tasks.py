"""Direct owner-only chat task controls, never registered on the hub."""

from typing import Annotated

from fastapi import APIRouter, Body, Depends, HTTPException

from api.routes.external_connectors import PrivateConnectorRoute
from api.routes.one.pod_command_proposals import command_owner_context
from hushh_mcp.one_adk.pod_agui_context import PodChatContext
from hushh_mcp.services.chat_key import CHAT_KEY_ERRORS
from hushh_mcp.services.pod_chat_task_journal import (
    Approve,
    Busy,
    Confirm,
    Control,
    Propose,
    Refused,
    Status,
    Steer,
)
from hushh_mcp.services.pod_chat_tasks import ChatTasks
from hushh_mcp.services.pod_session_authority import SCOPE_POD_ACT

router = APIRouter(prefix="/api/one/pod", route_class=PrivateConnectorRoute)


@router.post("/chat-tasks")
async def chat_tasks(
    command: Annotated[
        Propose | Confirm | Steer | Control | Approve | Status, Body(discriminator="operation")
    ],
    owner: PodChatContext = Depends(command_owner_context),
):
    if SCOPE_POD_ACT not in owner.claims.get("scopes", ()):
        raise HTTPException(403, detail={"code": "scope_not_granted"})
    try:
        tasks = await ChatTasks(owner, command.conversation_id).execute(command)
        await owner.require_access()
        return {"tasks": [task.public() for task in tasks]}
    except Busy:
        raise HTTPException(429, detail={"code": "CHAT_TASK_BUSY"}) from None
    except Refused:
        raise HTTPException(409, detail={"code": "CHAT_TASK_CHANGED_OR_UNAVAILABLE"}) from None
    except CHAT_KEY_ERRORS:
        raise
    except HTTPException:
        raise
    except Exception:
        raise HTTPException(503, detail={"code": "CHAT_TASK_RECOVERY_REQUIRED"}) from None
