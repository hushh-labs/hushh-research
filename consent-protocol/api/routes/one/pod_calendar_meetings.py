"""Meeting files, notes and One's Schedule brief for a private Google custody, read inside the pod.

The hub's ``CalendarMeetingArtifacts`` resolver, the one that finds a meeting's Meet record and its
generated recording, notes and transcript, runs unchanged on the pod's own Google login. These
doors only address a meeting and shape what leaves: a meeting is named by the keyed digest an
earlier day read returned (the pod re-reads that civil day and matches it, so a caller can open
only a meeting the day already showed), and no provider event or calendar identifier is returned.

All reads require the owner's app session. Meeting files and notes also require
``ONE_PRIVATE_MEETING_FILES_ENABLED``. Calendar activity and archive have their own
read-only door outside that rollout, and the brief sends only verified suggestions.
"""

from __future__ import annotations

import asyncio
import hashlib
from functools import partial
from types import SimpleNamespace
from typing import Any, Literal

from fastapi import APIRouter, Depends, Header, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from api.middlewares.rate_limit import (
    CALENDAR_RATE_LIMITED,
    RateLimits,
    consume_shared_rate_limit_budget,
)
from api.routes.one._connector_guards import require_one_calendar_enabled
from api.routes.one.pod_calendar_schedule import (
    _ACCOUNT,
    _HEADERS,
    ScheduleEvent,
    _event,
    _failure,
    _schedule,
)
from api.routes.one.pod_todo_sources import _admit, _door, _key, _refuse
from api.utils.private_no_store import PrivateNoStoreRoute
from hushh_mcp.one_feature_settings import one_private_meeting_files_enabled
from hushh_mcp.services.calendar_read_runtime import (
    lookup_event_digest,
    read_cache_active,
    read_cache_scope,
    remember_event_digest,
)
from hushh_mcp.services.pod_connector_credentials import read_login

router = APIRouter(
    prefix="/api/one/pod",
    tags=["personal-agent"],
    route_class=PrivateNoStoreRoute,
    dependencies=[Depends(require_one_calendar_enabled)],
)

_MAX_BODY = 24_576
_FILE_KINDS = {"recording", "notes"}


class _Day(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    account_id: str = Field(default="default", pattern=_ACCOUNT)
    date: str = Field(min_length=10, max_length=10)
    time_zone: str = Field(min_length=1, max_length=128)


class CalendarActivityRead(_Day):
    mode: Literal["activity", "archive", "combined"]
    history_offset: int = Field(default=0, ge=0, le=1199)


class MeetingLibraryRead(_Day):
    cursor: str | None = Field(default=None, min_length=40, max_length=40000)
    mode: Literal["files", "overview", "history", "activity", "archive", "combined"] = "files"
    query: str = Field(default="", max_length=120)
    history_offset: int = Field(default=0, ge=0, le=1199)
    days: int = Field(default=1, ge=1, le=14)


class MeetingFilesRead(ScheduleEvent):
    pass


class MeetingFileLink(ScheduleEvent):
    artifact_ref: str = Field(pattern=r"^[a-f0-9]{16}$")
    download: bool = False


class _Earlier(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    id: str = Field(pattern=r"^[a-f0-9]{64}$")
    date: str = Field(min_length=10, max_length=10)


class _Known(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    ref: str = Field(min_length=1, max_length=120)
    text: str = Field(min_length=1, max_length=300)


class MeetingWorkspaceRead(ScheduleEvent):
    earlier: list[_Earlier] = Field(default_factory=list, max_length=2)
    known: list[_Known] = Field(default_factory=list, max_length=20)


def _require_enabled() -> None:
    if not one_private_meeting_files_enabled():
        raise _refuse(404, "CALENDAR_MEETING_FILES_NOT_ENABLED")


def _artifacts(account_id: str = "default") -> tuple[Any, Any, Any, str]:
    """The shared resolver on the pod's own Google login."""
    from hushh_mcp.services.calendar_insights_service import CalendarInsightsService
    from hushh_mcp.services.calendar_meeting_artifacts import CalendarMeetingArtifacts

    calendar, schedule = _schedule(account_id)
    insights = CalendarInsightsService(
        schedule=schedule,
        account_id=account_id,
        read_grant=partial(
            calendar.connections.read_calendar_grant_identity, account_id=account_id
        ),
    )
    # The Drive-connector lifecycle fence only serves hub chat; a pod has no second Drive grant.
    resolver = CalendarMeetingArtifacts(insights=insights, oauth=SimpleNamespace(lifecycle=None))
    return calendar, schedule, resolver, account_id


async def _find(
    schedule: Any,
    calendar: Any,
    owner: str,
    ref: str,
    date: str,
    zone: str,
    *,
    account_id: str = "default",
) -> tuple[dict[str, Any], dict[str, Any]]:
    """The provider event a keyed digest names, resolved directly via digest index or civil-day fallback."""
    held = await read_login(calendar.connections.require_current)
    cached_ids = lookup_event_digest(
        user_id=owner,
        account_id=account_id,
        subject=held.account_subject,
        digest=ref,
    )
    get_event_fn = getattr(calendar, "get_event", None)
    if cached_ids is not None and callable(get_event_fn):
        cal_id, ev_id = cached_ids
        try:
            raw_event = await get_event_fn(user_id=owner, calendar_id=cal_id, event_id=ev_id)
            if isinstance(raw_event, dict):
                candidate = {**raw_event, "calendar_id": raw_event.get("calendar_id") or cal_id}
                shaped = _event(candidate, owner, held.account_subject)
                if shaped["id"] == ref:
                    return candidate, shaped
        except Exception:  # noqa: BLE001 - fall back to civil-day scan on miss
            pass
    result = await schedule.today(user_id=owner, date=date, time_zone=zone)
    events = result.get("events")
    if not isinstance(events, list):
        raise _refuse(502, "CALENDAR_INVALID_RESPONSE")
    for item in events:
        if (
            isinstance(item, dict)
            and isinstance(item.get("id"), str)
            and isinstance(item.get("calendar_id"), str)
        ):
            shaped = _event(item, owner, held.account_subject)
            remember_event_digest(
                user_id=owner,
                account_id=account_id,
                subject=held.account_subject,
                digest=shaped["id"],
                calendar_id=item["calendar_id"],
                event_id=item["id"],
            )
            if shaped["id"] == ref:
                return item, shaped
    raise _refuse(404, "CALENDAR_EVENT_NOT_FOUND")


def _artifact(item: dict[str, Any], account: str) -> dict[str, Any]:
    from hushh_mcp.services.calendar_meeting_evidence import artifact_ref

    allowed = {"state", "kind", "title", "mime_type", "can_download", "download_reason"}
    shaped = {key: item[key] for key in allowed if key in item}
    shaped["artifact_ref"] = artifact_ref(account, str(item.get("file_id") or ""))
    shaped["url"] = item.get("url") if isinstance(item.get("url"), str) else None
    return shaped


def _files(detail: dict[str, Any], account: str) -> dict[str, Any]:
    return {
        "availability": detail.get("availability") or {},
        "discovery": detail.get("discovery"),
        "complete": bool(detail.get("complete")),
        "artifacts": [
            _artifact(item, account)
            for item in detail.get("artifacts") or []
            if isinstance(item, dict) and item.get("kind") in _FILE_KINDS
        ],
    }


async def _read_calendar_insights(
    read: CalendarActivityRead | MeetingLibraryRead, **door: Any
) -> dict[str, Any]:
    """Calendar-only Insights on the bound account, independent of meeting-file access.

    Every mode here is a display-only read, so identical Google calls inside the short window
    are shared (the middleware already opens this scope for ``/insights``; the meeting-library
    door is not on its list). Calendar writes drop the owner's copies.
    """
    if read_cache_active():
        return await _read_calendar_insights_now(read, **door)
    with read_cache_scope():
        return await _read_calendar_insights_now(read, **door)


async def _read_calendar_insights_now(
    read: CalendarActivityRead | MeetingLibraryRead, **door: Any
) -> dict[str, Any]:
    from hushh_mcp.services.calendar_insights_service import CalendarInsightsService

    owner = await _admit(door)
    calendar, schedule = _schedule(read.account_id)
    try:
        from hushh_mcp.services.pod_connector_credentials import ensure_loaded

        await ensure_loaded()
        held = await read_login(calendar.connections.require_current)
        binding = await schedule._read_binding(owner)
        if read.mode in {"activity", "archive", "combined"}:
            from hushh_mcp.services.calendar_insights_activity import (
                activity_event,
                read_activity,
                read_activity_combined,
            )

            def _present_event(event: dict[str, Any]) -> dict[str, Any]:
                return dict(
                    activity_event(
                        event,
                        event_id=_key(
                            owner, held.account_subject, f"{event['calendar_id']}:{event['id']}"
                        ),
                        calendar_id=_key(
                            owner, held.account_subject, f"calendar:{event['calendar_id']}"
                        ),
                        private=True,
                        owner=owner,
                    )
                )

            svc = CalendarInsightsService(schedule=schedule, account_id=read.account_id)
            if read.mode == "combined":
                response = await read_activity_combined(
                    svc,
                    owner=owner,
                    day=read.date,
                    zone=read.time_zone,
                    offset=read.history_offset,
                    present=_present_event,
                )
            else:
                response = await read_activity(
                    svc,
                    owner=owner,
                    day=read.date,
                    zone=read.time_zone,
                    mode="activity" if read.mode == "activity" else "archive",
                    offset=read.history_offset,
                    present=_present_event,
                )
        elif read.mode == "overview":
            response = await CalendarInsightsService(
                schedule=schedule, account_id=read.account_id
            ).overview(user_id=owner, date=read.date, time_zone=read.time_zone)
        elif isinstance(read, MeetingLibraryRead):
            response = await _history(read, owner, schedule, binding, held.account_subject)
        else:
            raise _refuse(422, "CALENDAR_WINDOW_INVALID")
        await _admit(door)
        await calendar._check_read_binding(owner, binding)
        await read_login(calendar.connections.require_current)
        return {**response, "account_id": read.account_id}
    except HTTPException:
        raise
    except ValueError:
        raise _refuse(422, "CALENDAR_WINDOW_INVALID") from None
    except Exception as exc:
        raise _failure(exc) from None


async def _history(
    read: MeetingLibraryRead, owner: str, schedule: Any, binding: tuple[str, ...], subject: str
) -> dict[str, Any]:
    from hushh_mcp.services.calendar_meeting_history import calendar_history
    from hushh_mcp.services.pod_action_proposals import (
        ProposalStoreUnavailable,
        pod_action_proposals,
    )

    try:
        receipts = await pod_action_proposals().calendar_cancellations(
            owner_id=owner, account_id=read.account_id, account_subject=subject
        )
        history_ready = True
    except ProposalStoreUnavailable:
        receipts, history_ready = [], False
    result: dict[str, Any] = await calendar_history(
        schedule,
        owner=owner,
        binding=binding,
        day=read.date,
        zone=read.time_zone,
        query=read.query,
        offset=read.history_offset,
        receipts=receipts,
        history_ready=history_ready,
        present=lambda event: _event(event, owner, subject),
    )
    return result


async def run_meeting_library(read: MeetingLibraryRead, **door: Any) -> dict[str, Any]:
    if read.mode != "files":
        return await _read_calendar_insights(read, **door)
    _require_enabled()
    if read_cache_active():
        return await _run_meeting_library_now(read, **door)
    with read_cache_scope():
        return await _run_meeting_library_now(read, **door)


async def _run_meeting_library_now(read: MeetingLibraryRead, **door: Any) -> dict[str, Any]:
    owner = await _admit(door)
    calendar, _, resolver, account = _artifacts(read.account_id)
    try:
        held = await read_login(calendar.connections.require_current)
        library = await resolver.insights.library(
            user_id=owner,
            date=read.date,
            time_zone=read.time_zone,
            cursor=read.cursor,
            query="",
            kind="all",
            days=read.days,
        )
        await _admit(door)
        await read_login(calendar.connections.require_current)
        rows = []
        for row in library.get("meetings") or []:
            if not isinstance(row, dict) or not isinstance(row.get("calendar_id"), str):
                continue
            keys = [
                _key(owner, held.account_subject, f"{source['calendar_id']}:{source['event_id']}")
                for source in row.get("sources") or []
                if isinstance(source, dict)
            ] or [_key(owner, held.account_subject, f"{row['calendar_id']}:{row['id']}")]
            rows.append(
                {
                    "id": keys[0],
                    "ids": keys[:12],
                    "occurrence_id": hashlib.sha256(
                        f"{owner}:{row.get('occurrence_id')}".encode()
                    ).hexdigest(),
                    "file_state": row.get("file_state"),
                    "artifact_kinds": [
                        k for k in row.get("artifact_kinds") or [] if k in _FILE_KINDS
                    ],
                    "availability": {
                        k: v for k, v in (row.get("availability") or {}).items() if k in _FILE_KINDS
                    },
                    "discovery": row.get("discovery"),
                }
            )
        return {
            "meetings": rows,
            "complete": bool(library.get("complete")),
            "next_cursor": library.get("next_cursor"),
            "limitations": [str(x)[:64] for x in library.get("limitations") or []][:12],
            "meeting_file_access": library.get("meeting_file_access"),
            "date": read.date,
            "time_zone": read.time_zone,
        }
    except HTTPException:
        raise
    except Exception as exc:
        raise _failure(exc) from None


async def run_meeting_files(read: MeetingFilesRead, **door: Any) -> dict[str, Any]:
    _require_enabled()
    owner = await _admit(door)
    calendar, schedule, resolver, account = _artifacts(read.account_id)
    try:
        item, shaped = await _find(
            schedule, calendar, owner, read.id, read.date, read.time_zone, account_id=account
        )
        detail = await resolver.detail(
            user_id=owner,
            calendar_id=item["calendar_id"],
            event_id=item["id"],
            date=read.date,
            time_zone=read.time_zone,
            content=False,
        )
        await _admit(door)
        await read_login(calendar.connections.require_current)
        return {"event": {"id": shaped["id"]}, **_files(detail, account)}
    except HTTPException:
        raise
    except Exception as exc:
        raise _failure(exc) from None


async def run_meeting_file_link(read: MeetingFileLink, **door: Any) -> dict[str, Any]:
    """The Google link for one file the account can still read right now, re-checked live."""
    _require_enabled()
    owner = await _admit(door)
    calendar, schedule, resolver, account = _artifacts(read.account_id)
    try:
        item, _ = await _find(
            schedule, calendar, owner, read.id, read.date, read.time_zone, account_id=account
        )
        detail = await resolver.detail(
            user_id=owner,
            calendar_id=item["calendar_id"],
            event_id=item["id"],
            date=read.date,
            time_zone=read.time_zone,
            content=False,
        )
        await _admit(door)
        await read_login(calendar.connections.require_current)
        file = next(
            (
                a
                for a in detail.get("artifacts") or []
                if isinstance(a, dict)
                and a.get("kind") in _FILE_KINDS
                and a.get("state") == "available"
                and _artifact(a, account)["artifact_ref"] == read.artifact_ref
            ),
            None,
        )
        if file is None:
            raise _refuse(403, "CALENDAR_MEETING_FILE_UNAVAILABLE")
        doc = file.get("mime_type") == "application/vnd.google-apps.document"
        url = file.get("url")
        if read.download:
            if not file.get("can_download"):
                raise _refuse(403, "CALENDAR_MEETING_FILE_DOWNLOAD_RESTRICTED")
            url = file.get("pdf_export_url") if doc else file.get("download_url")
        if not isinstance(url, str):
            raise _refuse(503, "CALENDAR_MEETING_FILE_LINK_UNAVAILABLE")
        return {"url": url, "format": ("pdf" if doc else "original") if read.download else "open"}
    except HTTPException:
        raise
    except Exception as exc:
        raise _failure(exc) from None


async def run_meeting_workspace(read: MeetingWorkspaceRead, **door: Any) -> dict[str, Any]:
    from hushh_mcp.services.calendar_meeting_workspace import Target, build_workspace

    _require_enabled()
    owner = await _admit(door)
    calendar, schedule, resolver, account = _artifacts(read.account_id)
    try:
        item, _ = await _find(
            schedule, calendar, owner, read.id, read.date, read.time_zone, account_id=account
        )
        earlier = []
        for prior in read.earlier:
            found, _ = await _find(
                schedule, calendar, owner, prior.id, prior.date, read.time_zone, account_id=account
            )
            earlier.append(Target(found["calendar_id"], found["id"], prior.date, read.time_zone))
        result = await build_workspace(
            artifacts=resolver,
            owner_id=owner,
            account_id=account,
            current=Target(item["calendar_id"], item["id"], read.date, read.time_zone),
            earlier=earlier,
            known=[known.model_dump() for known in read.known],
            operation_id=hashlib.sha256(f"{owner}:{read.id}:{read.date}".encode()).hexdigest()[:24],
            include_text=False,
        )
        await _admit(door)
        await read_login(calendar.connections.require_current)
        workspace: dict[str, Any] = result
        return workspace
    except HTTPException:
        raise
    except Exception as exc:
        raise _failure(exc) from None


async def run_schedule_brief(facts: Any, **door: Any) -> dict[str, Any]:
    """One's verified suggestions for a day. Earlier-occurrence notes are read here, never returned."""
    from hushh_mcp.services.calendar_meeting_workspace import Target, prep_notes
    from hushh_mcp.services.calendar_schedule_brief import BriefUnavailable, compose_brief

    owner = await _admit(door)
    calendar, schedule, resolver, account = _artifacts()
    try:
        prep = []
        if one_private_meeting_files_enabled():
            eligible = [req for req in facts.prep_sources if req.source_id]
            if eligible:
                sem = asyncio.Semaphore(4)

                async def _load_one_prep(request: Any) -> Any:
                    async with sem:
                        found, _ = await _find(
                            schedule,
                            calendar,
                            owner,
                            request.source_id,
                            request.source_date,
                            facts.time_zone,
                            account_id=account,
                        )
                        return await prep_notes(
                            resolver,
                            owner_id=owner,
                            account_id=account,
                            meeting_ref=request.meeting_ref,
                            source_date=request.source_date,
                            target=Target(
                                found["calendar_id"],
                                found["id"],
                                request.source_date,
                                facts.time_zone,
                            ),
                        )

                loaded = await asyncio.gather(*(_load_one_prep(req) for req in eligible))
                prep = [notes for notes in loaded if notes is not None]
        try:
            result = await compose_brief(
                facts,
                prep,
                owner_id=owner,
                operation_id=hashlib.sha256(f"{owner}:{facts.date}".encode()).hexdigest()[:24],
            )
        except BriefUnavailable:
            raise _refuse(503, "CALENDAR_BRIEF_UNAVAILABLE") from None
        await _admit(door)
        await read_login(calendar.connections.require_current)
        brief: dict[str, Any] = result
        return brief
    except HTTPException:
        raise
    except Exception as exc:
        raise _failure(exc) from None


async def _body(request: Request, model: type[BaseModel]) -> Any:
    raw = bytearray()
    async for chunk in request.stream():
        raw.extend(chunk)
        if len(raw) > _MAX_BODY:
            raise _refuse(413, "CALENDAR_WINDOW_INVALID")
    try:
        return model.model_validate_json(raw)
    except (ValidationError, ValueError):
        raise _refuse(422, "CALENDAR_WINDOW_INVALID") from None


def _spend(path: str, owner: str) -> None:
    """A private agent serves one person; this stops a looping client spending their Google quota."""
    if path.endswith("/brief"):
        limit = RateLimits.CALENDAR_BRIEF
    elif path.endswith(("/files", "/file-link")):
        limit = RateLimits.CALENDAR_DETAIL_READ
    else:
        limit = RateLimits.CALENDAR_READ
    if not consume_shared_rate_limit_budget(limit_value=limit, scope=f"pod{path}", key=owner):
        raise HTTPException(
            status_code=429,
            detail=dict(CALENDAR_RATE_LIMITED),
            headers={**_HEADERS, "Retry-After": "60"},
        )


def _route(path: str, model: type[BaseModel], run: Any) -> None:
    async def handler(
        request: Request,
        x_consent_token: str | None = Header(default=None, alias="X-Consent-Token"),
        authorization: str | None = Header(default=None),
    ) -> JSONResponse:
        door = await _door(x_consent_token, authorization)
        _spend(path, await _admit(door))
        body = await _body(request, model)
        return JSONResponse(await run(body, **door), headers=_HEADERS)

    handler.__name__ = "pod_" + path.strip("/").replace("/", "_").replace("-", "_")
    router.post(path)(handler)


def _brief_model() -> type[BaseModel]:
    from hushh_mcp.services.calendar_schedule_brief import BriefFacts

    model: type[BaseModel] = BriefFacts
    return model


_route("/calendar/schedule/brief", _brief_model(), run_schedule_brief)
_route("/calendar/insights", CalendarActivityRead, _read_calendar_insights)
_route("/calendar/meetings/library", MeetingLibraryRead, run_meeting_library)
_route("/calendar/meetings/files", MeetingFilesRead, run_meeting_files)
_route("/calendar/meetings/file-link", MeetingFileLink, run_meeting_file_link)
_route("/calendar/meetings/workspace", MeetingWorkspaceRead, run_meeting_workspace)
