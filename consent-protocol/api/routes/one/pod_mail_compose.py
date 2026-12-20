# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Owner-local email drafting inside the owner's Private Pod.

Produces an editable draft only; never contacts Gmail, never sends mail, and
never borrows the Shared Hub's model credentials.
"""

from __future__ import annotations

import asyncio
import logging
from typing import Any

from fastapi import APIRouter, Header, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from api.routes.one.pod_todo_sources import (
    _HEADERS,
    _door,
    _refuse,
    _suggestion_owner,
    private_workspace_model,
)
from api.utils.private_no_store import PrivateNoStoreRoute
from hushh_mcp.agents.email.draft_compose import (
    EmailDraftComposeError,
    compose_email_draft_from_instruction,
)

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/one/pod", tags=["personal-agent"], route_class=PrivateNoStoreRoute)

_MAX_DRAFT_REQUEST_BYTES = 24_000


class PrivateEmailDraftRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    instruction: str = Field(min_length=1, max_length=12_000)


async def run_private_email_draft(
    payload: PrivateEmailDraftRequest,
    *,
    model_factory: Any = None,
    composer: Any = None,
    **door: Any,
) -> dict[str, Any]:
    owner = await _suggestion_owner(door)
    resolve_model = model_factory or private_workspace_model
    compose_fn = composer or compose_email_draft_from_instruction
    draft = await compose_fn(
        instruction=payload.instruction,
        user_id=owner,
        consent_token=door["consent_token"],
        owner_display_name="",
        model=resolve_model(),
    )
    return dict(draft)


@router.post("/gmail/draft")
async def pod_gmail_draft_route(
    request: Request,
    x_consent_token: str | None = Header(default=None, alias="X-Consent-Token"),
    authorization: str | None = Header(default=None),
) -> JSONResponse:
    from api.routes.one.pod_commands import _admitted

    door = await _door(x_consent_token, authorization)
    await _suggestion_owner(door)
    try:
        raw = bytearray()
        async with asyncio.timeout(15):
            async for chunk in request.stream():
                raw.extend(chunk)
                if len(raw) > _MAX_DRAFT_REQUEST_BYTES:
                    raise _refuse(413, "EMAIL_DRAFT_REQUEST_TOO_LARGE")
        try:
            payload = PrivateEmailDraftRequest.model_validate_json(raw)
        except (ValidationError, ValueError):
            raise _refuse(422, "INVALID_EMAIL_DRAFT_REQUEST") from None
        async with _admitted(authorization, request):
            try:
                result = await run_private_email_draft(payload, **door)
            except HTTPException:
                raise
            except EmailDraftComposeError as exc:
                raise _refuse(exc.status_code, exc.code) from None
            except Exception as exc:
                logger.warning("pod.gmail_draft.failed error=%s", type(exc).__name__)
                raise _refuse(503, "DRAFT_UNAVAILABLE") from None
        return JSONResponse(result, headers=_HEADERS)
    except HTTPException:
        raise
    except Exception as exc:
        logger.warning("pod.gmail_draft.failed error=%s", type(exc).__name__)
        raise _refuse(503, "DRAFT_UNAVAILABLE") from None
