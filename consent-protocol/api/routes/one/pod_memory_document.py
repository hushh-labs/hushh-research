# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Owner-local route that keeps the pod's sealed copy of ``memory.md`` current.

Opens only for the owner's own app session (``owner_local_door``), never for a
hub-relayed token. The document itself is never returned: the app already holds
the original, and only scheduled work inside the pod reads this copy.
"""

from __future__ import annotations

import asyncio
from typing import Optional

from fastapi import APIRouter, Header
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field

from api.routes.one.pod_goals_plan import _admit_owner, _hushh_id, _log, _store_errors
from api.utils.private_no_store import PrivateNoStoreRoute
from hushh_mcp.services import pod_memory_document as store
from hushh_mcp.services.pod_session_authority import SCOPE_POD_CONFIG

router = APIRouter(
    prefix="/api/one/pod",
    tags=["personal-agent"],
    route_class=PrivateNoStoreRoute,
)

_REFUSAL_STATUS = {
    "MEMORY_DOCUMENT_STORE_UNAVAILABLE": 503,
    "MEMORY_DOCUMENT_OWNER_MISMATCH": 403,
}


class MemoryDocumentRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True)

    #: None clears the copy.
    markdown: Optional[str] = Field(max_length=store.MAX_MEMORY_DOCUMENT_CHARS, repr=False)
    updated_at: str = Field(alias="updatedAt", min_length=1, max_length=64)


@router.put("/memory/document")
async def put_memory_document(
    payload: MemoryDocumentRequest,
    x_consent_token: Optional[str] = Header(default=None, alias="X-Consent-Token"),
    authorization: Optional[str] = Header(default=None),
):
    owner = await _admit_owner(x_consent_token, authorization, scope=SCOPE_POD_CONFIG, held=True)
    hid = _hushh_id()
    prior_fence = store.get_cached_deletion_fence(owner_user_id=owner, hushh_id=hid)
    prior_epoch = prior_fence.epoch if prior_fence is not None else 0
    try:
        with _store_errors():
            stored = await store.write_memory_document(
                await asyncio.to_thread(_log),
                hushh_id=hid,
                owner_user_id=owner,
                markdown=payload.markdown,
                updated_at=payload.updated_at,
            )
    except store.MemoryDocumentRefused as exc:
        return JSONResponse(
            status_code=_REFUSAL_STATUS.get(exc.code, 422), content={"code": exc.code}
        )
    if stored:
        updated_fence = store.get_cached_deletion_fence(owner_user_id=owner, hushh_id=hid)
        if payload.markdown is None or (
            updated_fence is not None and updated_fence.epoch > prior_epoch
        ):
            from hushh_mcp.one_adk.chat_memory import cancel_pending_summaries_for_owner

            cancel_pending_summaries_for_owner(owner)
    return {"stored": stored}
