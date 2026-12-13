"""One Personal Information agent chat endpoint (marketplace, read-only, non-streaming)."""

from __future__ import annotations

import logging
from typing import Any

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, ConfigDict, Field

from hushh_mcp.services.chat_key import CHAT_KEY_ERRORS
from hushh_mcp.services.information_chat_service import InformationChatService
from hushh_mcp.services.owner_placement_guard import hub_content_owner
from hushh_mcp.services.product_activity import bind_execution_surface

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/one", tags=["One Personal Information Agent Chat"])


def _service() -> InformationChatService:
    return InformationChatService()


class InformationChatRequest(BaseModel):
    model_config = ConfigDict(populate_by_name=True)

    message: str | None = Field(default=None, max_length=4000)
    conversation_id: str | None = Field(default=None, alias="conversationId", max_length=128)


@router.post("/information/chat")
async def information_chat(
    request: InformationChatRequest,
    token_data: dict = Depends(hub_content_owner),
) -> dict[str, Any]:
    if not request.message:
        raise HTTPException(status_code=422, detail="message is required")
    try:
        # InformationChatService executes through run_specialist_adk_turn, where
        # ProductActivityPlugin already emits execution_observed for agent_personal_information.
        with bind_execution_surface("chat"):
            result: dict[str, Any] = await _service().handle_turn(
                user_id=token_data["user_id"],
                message=request.message,
                consent_token=token_data.get("token", ""),
                conversation_id=request.conversation_id,
            )
        return result
    except CHAT_KEY_ERRORS:
        # Refuse with the recoverable chat-key message (app handler), not a 500.
        raise
    except Exception:
        logger.exception("Information chat turn failed")
        raise HTTPException(status_code=500, detail="Information chat could not be processed")
