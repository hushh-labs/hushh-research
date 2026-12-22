"""Private Messages preferences, separate from the message content transport."""

import logging
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Response
from pydantic import BaseModel, ConfigDict, StrictBool, model_validator
from starlette.concurrency import run_in_threadpool

from api.middleware import require_firebase_auth
from api.routes.one.private_message_route import PrivateMessageRoute
from hushh_mcp.services.direct_message_preferences import (
    DirectMessagePreferencesError,
    DirectMessagePreferencesService,
)

logger = logging.getLogger(__name__)
router = APIRouter(
    prefix="/api/one/messages/conversations",
    tags=["Messages preferences"],
    route_class=PrivateMessageRoute,
)


class ChatPreferencesPatch(BaseModel):
    model_config = ConfigDict(extra="forbid")
    muted: StrictBool | None = None
    favorite: StrictBool | None = None
    pinned: StrictBool | None = None
    archived: StrictBool | None = None

    @model_validator(mode="after")
    def require_explicit_boolean_changes(self):
        if not self.model_fields_set or any(
            getattr(self, key) is None for key in self.model_fields_set
        ):
            raise ValueError("Supply at least one chat setting as true or false.")
        return self


def _service() -> DirectMessagePreferencesService:
    return DirectMessagePreferencesService()


def _error(reason: Exception) -> HTTPException:
    if isinstance(reason, DirectMessagePreferencesError):
        return HTTPException(reason.status_code, {"code": reason.code, "message": str(reason)})
    logger.warning("messages.preferences.unavailable type=%s", type(reason).__name__)
    return HTTPException(
        503,
        {"code": "PREFERENCES_UNAVAILABLE", "message": "Chat settings are unavailable. Try again."},
    )


@router.get("/{conversation_id}/preferences")
async def get_preferences(
    response: Response, conversation_id: UUID, owner: str = Depends(require_firebase_auth)
):
    response.headers["Cache-Control"] = "private, no-store"
    try:
        return await run_in_threadpool(_service().get, owner, str(conversation_id))
    except Exception as reason:
        raise _error(reason) from reason


@router.patch("/{conversation_id}/preferences")
async def update_preferences(
    payload: ChatPreferencesPatch,
    response: Response,
    conversation_id: UUID,
    owner: str = Depends(require_firebase_auth),
):
    response.headers["Cache-Control"] = "private, no-store"
    try:
        return await run_in_threadpool(
            _service().update, owner, str(conversation_id), payload.model_dump(exclude_unset=True)
        )
    except Exception as reason:
        raise _error(reason) from reason
