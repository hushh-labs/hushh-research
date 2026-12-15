"""Owner-only, vault-sealed Puppy transcripts. Never persist the inference request."""

from __future__ import annotations

import time
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from google.adk.events import Event
from google.adk.sessions import Session
from google.genai import types
from pydantic import BaseModel, Field

from hushh_mcp.one_adk.pod_agui_context import PodChatContext

router = APIRouter(prefix="/puppy/conversations")
APP = "puppy"


async def owner_context(request: Request) -> PodChatContext:
    from api.routes.one.pod_turn import _require_enabled

    _require_enabled()
    owner = PodChatContext(request.headers.get("authorization"))
    await owner.require_access()
    return owner


def _text(event: Event) -> str:
    if not event.content or not event.content.parts or event.content.parts[0].text is None:
        raise ValueError("A saved Puppy exchange must contain text.")
    return event.content.parts[0].text


def _summary(session: Session) -> dict:
    return {
        "id": session.id,
        "title": session.state.get("hussh:thread_title")
        or session.state["hussh:thread_summary_title"],
        "status": "active",
        "message_count": len(session.events),
        "updated_at": datetime.fromtimestamp(session.last_update_time, timezone.utc).isoformat(),
        "created_at": session.state["created_at"],
        "revision": session.state["turn_count"],
        "model": session.state.get("model"),
        "catalogVersion": session.state.get("catalogVersion"),
    }


async def _read(owner: PodChatContext, thread: UUID) -> Session | None:
    return await owner.sessions.get_session(
        app_name=APP, user_id=owner.owner, session_id=str(thread)
    )


@router.get("")
async def conversations(owner: PodChatContext = Depends(owner_context)):
    result = await owner.sessions.list_sessions(app_name=APP, user_id=owner.owner)
    sessions = result.sessions
    # The shared recency list stops after 100 ciphertexts. Only older accounts
    # need stable-id traversal. Never truncate at an unreadable page.
    if len(sessions) >= 100:
        sessions = []
        cursor = ""
        while True:
            page, after, _ = await owner.sessions.scan_sessions_page(
                app_name=APP, user_id=owner.owner, after_session_id=cursor
            )
            sessions.extend(page)
            if after is None:
                break
            cursor = after
    await owner.require_access()
    return {
        "conversations": [_summary(s) for s in sorted(sessions, key=lambda s: -s.last_update_time)]
    }


@router.get("/{thread}")
async def history(
    thread: UUID,
    before: str | None = Query(None, max_length=160),
    owner: PodChatContext = Depends(owner_context),
):
    session = await _read(owner, thread)
    if session is None:
        raise HTTPException(404, "Conversation not found.")
    events = session.events
    end = len(events)
    if before:
        end = next((i for i, e in enumerate(events) if e.id == before and e.author == "user"), -1)
        if end < 0:
            raise HTTPException(409, detail={"code": "PUPPY_THREAD_CHANGED"})
    start = max(0, end - 50)
    await owner.require_access()
    return {
        "conversation": _summary(session),
        "before": events[start].id if start else None,
        "turns": [
            {
                "id": e.id,
                "role": "user" if e.author == "user" else "assistant",
                "text": _text(e),
                **({"replyTo": e.invocation_id + "_u"} if e.author != "user" else {}),
            }
            for e in events[start:end]
        ],
    }


class Rename(BaseModel):
    title: str = Field(min_length=1, max_length=160, pattern=r"\S")


@asynccontextmanager
async def _mutation():
    from hushh_mcp.services.pod_upgrade_admission import ADMISSION, pod_incarnation

    permit = await ADMISSION.acquire_turn(incarnation=pod_incarnation())
    try:
        yield
    finally:
        await permit.release()


@router.patch("/{thread}")
async def rename(thread: UUID, payload: Rename, owner: PodChatContext = Depends(owner_context)):
    async with _mutation():
        session = await owner.sessions.set_title(
            app_name=APP, user_id=owner.owner, session_id=str(thread), title=payload.title
        )
    if session is None:
        raise HTTPException(404, "Conversation not found.")
    return _summary(session)


@router.delete("/{thread}", status_code=204)
async def delete(thread: UUID, owner: PodChatContext = Depends(owner_context)):
    async with _mutation():
        await owner.sessions.delete_owned_session(
            app_name=APP, user_id=owner.owner, session_id=str(thread)
        )
    return Response(status_code=204)


class SavedTurn:
    def __init__(self, owner: PodChatContext, session: Session, request_id: str):
        self.owner = owner
        self.session = session
        self.request_id = request_id

    @classmethod
    async def prepare(cls, owner: PodChatContext, thread: str, revision: int, request_id: str):
        try:
            key = UUID(thread)
        except ValueError:
            raise HTTPException(422, "Invalid conversation id.") from None
        session = await _read(owner, key)
        if session is None and revision == 0:
            session = Session(
                app_name=APP,
                user_id=owner.owner,
                id=str(key),
                state={"turn_count": 0, "created_at": datetime.now(timezone.utc).isoformat()},
            )
        if (
            session is None
            or session.state["turn_count"] != revision
            or any(event.invocation_id == request_id for event in session.events)
        ):
            raise HTTPException(409, detail={"code": "PUPPY_THREAD_CHANGED"})
        return cls(owner, session, request_id)

    def history(self) -> list[dict[str, str]]:
        from hushh_mcp.one_adk.rolling_horizon import (
            HORIZON_CACHE_STEP_TURNS,
            VERBATIM_USER_TURN_HORIZON,
        )

        # Keep enough older pairs for the bounded digest. Only shift the
        # starting edge by whole blocks, preserving prefix reuse between cuts.
        pairs = len(self.session.events) // 2
        overflow = max(0, pairs - VERBATIM_USER_TURN_HORIZON - 12)
        start = (overflow // HORIZON_CACHE_STEP_TURNS) * HORIZON_CACHE_STEP_TURNS * 2
        return [
            {"role": "user" if e.author == "user" else "assistant", "content": _text(e)}
            for e in self.session.events[start:]
        ]

    async def commit(self, question: str, answer: str, model: str, catalog: str | None) -> dict:
        if not answer:
            raise HTTPException(502, detail={"code": "PUPPY_EMPTY_REPLY"})
        await self.owner.require_access()
        s = self.session
        for role, text, suffix in (("user", question, "_u"), ("model", answer, "_a")):
            s.events.append(
                Event(
                    id=self.request_id + suffix,
                    invocation_id=self.request_id,
                    author="user" if role == "user" else "puppy",
                    content=types.Content(role=role, parts=[types.Part.from_text(text=text)]),
                )
            )
        s.last_update_time = time.time()
        s.state.setdefault("hussh:thread_summary_title", " ".join(question.split())[:80] or "Puppy")
        s.state["turn_count"] += 1
        if model and model != "local" and catalog:
            s.state.update(model=model, catalogVersion=catalog)
        if not await self.owner.sessions.commit_complete_snapshot(
            s, create=s.state["turn_count"] == 1
        ):
            raise HTTPException(409, detail={"code": "PUPPY_THREAD_CHANGED"})
        return _summary(s)
