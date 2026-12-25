# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Owner-local email drafting and one-time code reveal inside the owner's Private Pod.

Drafting produces an editable draft only; never contacts Gmail, never sends
mail, and never borrows the Shared Hub's model credentials. A code reveal hands
the owner a verification code this agent held back from a mail read; the code
lives only in this agent's memory, so only this agent can answer.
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
from hushh_mcp.services.gmail_sensitive_content import (
    EPHEMERAL_REF_PATTERN,
    reveal_ephemeral_code,
)
from hushh_mcp.services.pod_mail_draft import clean_person_name

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/one/pod", tags=["personal-agent"], route_class=PrivateNoStoreRoute)

_MAX_DRAFT_REQUEST_BYTES = 24_000
_MAX_REVEAL_REQUEST_BYTES = 512


class PrivateEmailDraftRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    instruction: str = Field(min_length=1, max_length=12_000)
    # The Mail window: a body without Markdown, signed with the owner's own name when it is a real one.
    plain: bool = False
    signer: str | None = Field(default=None, max_length=80)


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
    instruction = payload.instruction
    if payload.plain:
        # The Mail window sends the body as typed, so Markdown would reach the reader as symbols.
        instruction += "\n\nWrite the body in plain text. Use no Markdown or other markup."
    draft = await compose_fn(
        instruction=instruction,
        user_id=owner,
        consent_token=door["consent_token"],
        owner_display_name=clean_person_name(payload.signer) or "",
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


class PrivateCodeRevealRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    reveal_ref: str = Field(min_length=1, max_length=160, pattern=EPHEMERAL_REF_PATTERN)


@router.post("/gmail/reveal-ephemeral")
async def pod_gmail_reveal_ephemeral_route(
    request: Request,
    x_consent_token: str | None = Header(default=None, alias="X-Consent-Token"),
    authorization: str | None = Header(default=None),
) -> JSONResponse:
    """Hand the owner one held-back code, once. Never logged, never stored on disk."""
    door = await _door(x_consent_token, authorization)
    owner = await _suggestion_owner(door)
    raw = bytearray()
    async with asyncio.timeout(15):
        async for chunk in request.stream():
            raw.extend(chunk)
            if len(raw) > _MAX_REVEAL_REQUEST_BYTES:
                raise _refuse(413, "EPHEMERAL_CODE_REQUEST_TOO_LARGE")
    try:
        payload = PrivateCodeRevealRequest.model_validate_json(raw)
    except (ValidationError, ValueError):
        raise _refuse(422, "INVALID_EPHEMERAL_CODE_REQUEST") from None
    revealed = await asyncio.to_thread(
        reveal_ephemeral_code, reveal_ref=payload.reveal_ref, owner_user_id=owner
    )
    if revealed is None:
        raise _refuse(404, "EPHEMERAL_CODE_UNAVAILABLE")
    return JSONResponse(dict(revealed), headers=_HEADERS)
