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
    view: Literal["for_you", "following", "needs_you", "digest"] = "for_you",
    cursor: str | None = Query(default=None, max_length=1024),
    limit: int = Query(default=20, ge=1, le=100),
    owner: str = Depends(require_firebase_auth),
):
    response.headers["Cache-Control"] = "private, no-store"
    try:
        return service().page(owner, view=view, cursor=cursor, limit=limit)
    except Exception as exc:
        raise unavailable(exc) from None


class PreferencesPatch(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, hide_input_in_errors=True)
    digest_times: list[str] | None = Field(default=None, min_length=1, max_length=4)
    quiet_hours_start: str | None = Field(default=None, pattern=r"^([01][0-9]|2[0-3]):[0-5][0-9]$")
    quiet_hours_end: str | None = Field(default=None, pattern=r"^([01][0-9]|2[0-3]):[0-5][0-9]$")
    clear_quiet_hours: bool = False
    focus_mode: bool | None = None
    subagent_tiers: dict[str, Literal["default", "digest", "workspace"]] | None = Field(
        default=None, max_length=100
    )
    time_zone: str | None = Field(default=None, min_length=1, max_length=64)
    digest_enabled: bool | None = None


@router.get("/preferences")
def get_preferences(response: Response, owner: str = Depends(require_firebase_auth)):
    response.headers["Cache-Control"] = "private, no-store"
    try:
        return service().preferences(owner)
    except Exception as exc:
        raise unavailable(exc) from None


@router.patch("/preferences")
def patch_preferences(
    body: PreferencesPatch,
    response: Response,
    owner: str = Depends(require_firebase_auth),
):
    response.headers["Cache-Control"] = "private, no-store"
    try:
        return service().update_preferences(
            owner,
            digest_times=body.digest_times,
            quiet_hours_start=body.quiet_hours_start,
            quiet_hours_end=body.quiet_hours_end,
            clear_quiet_hours=body.clear_quiet_hours,
            focus_mode=body.focus_mode,
            subagent_tiers=body.subagent_tiers,
            time_zone=body.time_zone,
            digest_enabled=body.digest_enabled,
        )
    except (AttentionUnavailable, AttentionChanged) as exc:
        raise unavailable(exc) from None
    except ValueError as exc:
        raise HTTPException(
            422, detail={"code": "FEED_ATTENTION_INVALID", "message": str(exc)}
        ) from None
    except Exception as exc:
        raise unavailable(exc) from None


@router.delete("/preferences/{kind}/{scope_key}")
def delete_preference(
    response: Response,
    kind: Literal["mute_person", "mute_category", "not_interested"],
    scope_key: str = Path(min_length=1, max_length=256),
    owner: str = Depends(require_firebase_auth),
):
    response.headers["Cache-Control"] = "private, no-store"
    try:
        return service().delete_preference(owner, kind, scope_key)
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
        "seen",
        "dismiss",
        "mute_person",
        "mute_category",
        "not_interested",
        "snooze",
        "favourite_person",
        "unfavourite_person",
        "favourite_circle",
        "unfavourite_circle",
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
