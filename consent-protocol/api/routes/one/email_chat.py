"""Owner-scoped Gmail chat endpoint (non-streaming compatibility surface).

Mirrors the Information Marketplace chat: a conversational Gmail turn with scope-checked read/compose tools. Reuses the connected ``gmail.readonly`` connection; VAULT_OWNER
consent is verified via the token dependency.
"""

from __future__ import annotations

import logging
from typing import Any

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, ConfigDict, Field

from hushh_mcp.services.chat_key import CHAT_KEY_ERRORS
from hushh_mcp.services.email_chat_service import EmailChatService
from hushh_mcp.services.owner_placement_guard import hub_content_owner
from hushh_mcp.services.product_activity import bind_execution_surface, observe_execution_span

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/one", tags=["One Email Agent Chat"])


def _service() -> EmailChatService:
    return EmailChatService()


class EmailChatRequest(BaseModel):
    model_config = ConfigDict(populate_by_name=True)

    message: str | None = Field(default=None, max_length=4000)
    conversation_id: str | None = Field(default=None, alias="conversationId", max_length=128)


@router.post("/email/chat")
async def email_chat(
    request: EmailChatRequest,
    token_data: dict = Depends(hub_content_owner),
) -> dict[str, Any]:
    if not request.message:
        raise HTTPException(status_code=422, detail="message is required")
    try:
        service = _service()
        if getattr(service, "_use_adk", False):
            # ADK-backed email turns already emit execution_observed via ProductActivityPlugin.
            with bind_execution_surface("chat"):
                result: dict[str, Any] = await service.handle_turn(
                    user_id=token_data["user_id"],
                    message=request.message,
                    consent_token=token_data.get("token", ""),
                    conversation_id=request.conversation_id,
                )
            return result
        async with observe_execution_span(
            token_data["user_id"],
            "agent:agent_email",
            blocked_exceptions=(PermissionError, *CHAT_KEY_ERRORS),
            surface="chat",
        ):
            result = await service.handle_turn(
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
        logger.exception("Email chat turn failed")
        raise HTTPException(status_code=500, detail="Email chat could not be processed")
