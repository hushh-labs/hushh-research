"""Additive opt-in Feed presentation; no domain effect endpoint lives here."""

from __future__ import annotations

from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Path, Query, Response
from pydantic import BaseModel, ConfigDict, Field

from api.middleware import require_firebase_auth
from hushh_mcp.services.feed_attention_service import (
    AttentionChanged,
    AttentionUnavailable,
    FeedAttentionService,
)
from hushh_mcp.services.feed_service import FeedService

router = APIRouter(prefix="/feed/attention")


def service() -> FeedAttentionService:
    return FeedAttentionService(FeedService())


def unavailable(exc: Exception) -> HTTPException:
    if isinstance(exc, AttentionUnavailable):
        return HTTPException(404, detail={"code": "FEED_ATTENTION_DISABLED"})
    if isinstance(exc, AttentionChanged):
        return HTTPException(409, detail={"code": "FEED_ATTENTION_CHANGED", "message": str(exc)})
    return HTTPException(503, detail={"code": "FEED_ATTENTION_UNAVAILABLE"})


@router.get("/capabilities")
def capabilities(response: Response, owner: str = Depends(require_firebase_auth)):
    response.headers["Cache-Control"] = "private, no-store"
    return service().capabilities(owner)


@router.get("")
def attention_page(
    response: Response,
    view: Literal["for_you", "needs_you", "digest"] = "for_you",
    cursor: str | None = Query(default=None, max_length=1024),
    limit: int = Query(default=20, ge=1, le=100),
    owner: str = Depends(require_firebase_auth),
):
    response.headers["Cache-Control"] = "private, no-store"
    try:
        return service().page(owner, view=view, cursor=cursor, limit=limit)
    except Exception as exc:
        raise unavailable(exc) from None


@router.get("/{case_id}")
def attention_detail(
    response: Response,
    case_id: str = Path(pattern=r"^[a-f0-9]{64}$"),
    owner: str = Depends(require_firebase_auth),
):
    response.headers["Cache-Control"] = "private, no-store"
    try:
        result = service().detail(owner, case_id)
    except Exception as exc:
        raise unavailable(exc) from None
    if result is None:
        raise HTTPException(404, detail={"code": "FEED_ATTENTION_CASE_UNAVAILABLE"})
    return result


class Feedback(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, hide_input_in_errors=True)
    material_version: str = Field(pattern=r"^[a-f0-9]{64}$")
    operation: Literal[
        "seen", "dismiss", "mute_person", "mute_category", "not_interested", "snooze"
    ]


@router.post("/{case_id}/feedback")
def feedback(
    body: Feedback,
    response: Response,
    case_id: str = Path(pattern=r"^[a-f0-9]{64}$"),
    owner: str = Depends(require_firebase_auth),
):
    response.headers["Cache-Control"] = "private, no-store"
    try:
        return service().feedback(owner, case_id, body.material_version, body.operation)
    except Exception as exc:
        raise unavailable(exc) from None
