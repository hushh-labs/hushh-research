# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Owner-local route that keeps the pod's sealed copy of ``memory.md`` current.

Opens only for the owner's own app session (``owner_local_door``), never for a
hub-relayed token. The document itself is never returned. Only an app session
with read authority may collect outstanding reviewed additions.
"""

from __future__ import annotations

import asyncio
from typing import Literal, Optional

from fastapi import APIRouter, Header, HTTPException
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field

from api.routes.one.pod_goals_plan import _admit_owner, _hushh_id, _log, _store_errors
from api.utils.private_no_store import PrivateNoStoreRoute
from hushh_mcp.services import pod_memory_document as store
from hushh_mcp.services.pod_session_authority import SCOPE_PKM_READ, SCOPE_POD_CONFIG

router = APIRouter(
    prefix="/api/one/pod",
    tags=["personal-agent"],
    route_class=PrivateNoStoreRoute,
)

_REFUSAL_STATUS = {
    "MEMORY_DOCUMENT_STORE_UNAVAILABLE": 503,
    "MEMORY_DOCUMENT_OWNER_MISMATCH": 403,
}


class MemoryUpload(BaseModel):
    """An uploaded file some facts were compiled from. Its name only, never its text."""

    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True)

    name: str = Field(min_length=1, max_length=store.MAX_UPLOAD_NAME_CHARS, repr=False)
    compiled_at: str = Field(alias="compiledAt", min_length=1, max_length=64)
    fact_ids: list[str] = Field(alias="factIds", max_length=store.MAX_UPLOAD_FACT_IDS)


class MemoryProvenance(BaseModel):
    """What the app knows about each fact that the text cannot say. Fact ids, never the facts."""

    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True)

    uploads: list[MemoryUpload] = Field(max_length=store.MAX_UPLOADS, repr=False)
    #: The day each fact was first saved, by fact id.
    first_saved: dict[str, str] = Field(
        alias="firstSaved", max_length=store.MAX_FIRST_SAVED, repr=False
    )


class MemoryDocumentRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True)

    #: None clears the copy.
    markdown: Optional[str] = Field(max_length=store.MAX_MEMORY_DOCUMENT_CHARS, repr=False)
    updated_at: str = Field(alias="updatedAt", min_length=1, max_length=64)
    #: Left out by apps that do not send it: what is stored then stays.
    provenance: Optional[MemoryProvenance] = Field(default=None, repr=False)
    #: Separate versioned sensitivity map keyed by page slug or id (never inside Markdown markers).
    page_sensitivity: Optional[dict[str, Literal["private", "standard"]]] = Field(
        default=None, alias="pageSensitivity", max_length=64, repr=False
    )


@router.get("/memory/document/capabilities")
async def get_memory_document_capabilities(
    x_consent_token: Optional[str] = Header(default=None, alias="X-Consent-Token"),
    authorization: Optional[str] = Header(default=None),
):
    """Read-only capability advertisement (zero plaintext, zero store mutation)."""
    await _admit_owner(x_consent_token, authorization, scope=SCOPE_POD_CONFIG, held=True)
    return {"provenanceVersion": 1, "sensitivityVersion": 1}


@router.put("/memory/document")
async def put_memory_document(
    payload: MemoryDocumentRequest,
    x_consent_token: Optional[str] = Header(default=None, alias="X-Consent-Token"),
    authorization: Optional[str] = Header(default=None),
    pending_facts: Literal["0", "1"] | None = None,
):
    owner = await _admit_owner(x_consent_token, authorization, scope=SCOPE_POD_CONFIG, held=True)
    collect = pending_facts == "1" and payload.markdown is not None
    if pending_facts in ("0", "1"):
        reader = await _admit_owner(x_consent_token, authorization, scope=SCOPE_PKM_READ, held=True)
        if reader != owner:
            raise HTTPException(status_code=403, detail={"code": "POD_OWNER_CHANGED"})
    hid = _hushh_id()
    pending: tuple[str, ...] = ()
    prior_fence = store.get_cached_deletion_fence(owner_user_id=owner, hushh_id=hid)
    prior_epoch = prior_fence.epoch if prior_fence is not None else 0
    try:
        with _store_errors():
            log = await asyncio.to_thread(_log)
            stored = await store.write_memory_document(
                log,
                hushh_id=hid,
                owner_user_id=owner,
                markdown=payload.markdown,
                accept_pending=collect if pending_facts in ("0", "1") else None,
                updated_at=payload.updated_at,
                provenance=None if payload.provenance is None else payload.provenance.model_dump(),
                page_sensitivity=payload.page_sensitivity,
            )
            if collect and stored:
                document = await store.read_memory_document(
                    log, hushh_id=hid, owner_user_id=owner, background=True
                )
                if document:
                    pending = document.pending_facts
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
    # Agents from before `provenance`/`pageSensitivity` refuse unknown fields; advertise versions.
    result = {"stored": stored, "provenanceVersion": 1, "sensitivityVersion": 1}
    return {**result, "pendingFacts": list(pending)} if pending else result
