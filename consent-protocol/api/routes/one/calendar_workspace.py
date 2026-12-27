"""Connected Calendar workspace APIs, separate from lifecycle/chat/setup contracts."""

from __future__ import annotations

import asyncio
import logging
from contextlib import nullcontext

from fastapi import APIRouter, Depends, HTTPException, Request, Response

from api.middleware import (
    require_firebase_auth,
    verify_user_id_match,
)
from api.middlewares.observability import get_request_id
from api.middlewares.rate_limit import RateLimits, limiter, person_budget
from api.routes.one._connector_guards import require_one_calendar_enabled
from api.routes.one.calendar import _http
from api.routes.one.calendar_booking_links import router as booking_router
from api.routes.one.calendar_workspace_models import (
    CalendarAttendanceConfirm,
    CalendarAttendanceReview,
    CalendarAvailabilityWindow,
    CalendarBoardDay,
    CalendarBoardRange,
    CalendarConflictConfirmRequest,
    CalendarConflictReviewRequest,
    CalendarDay,
    CalendarHoldRelease,
    CalendarHolds,
    CalendarInsightsDay,
    CalendarInvitationDayView,
    CalendarInvitationDecision,
    CalendarInvitationsWindow,
    CalendarMeetingDownload,
    CalendarMeetingFileRequest,
    CalendarMeetingOutcome,
    CalendarMeetingPage,
    CalendarMeetingRequiredSelection,
    CalendarMeetingSelection,
    CalendarMeetingStatusBatch,
    CalendarMeetingWorkspace,
    CalendarPeopleLookup,
    CalendarPublicOptions,
    CalendarRsvpConfirm,
    CalendarRsvpReview,
    CalendarSync,
    CalendarWorkspaceAttendanceConfirm,
    CalendarWorkspaceAttendanceReview,
    CalendarWorkspaceConflictConfirm,
    CalendarWorkspaceConflictReview,
)
from api.routes.one.calendar_workspace_models import (
    CalendarDeclineChoice as CalendarDeclineChoice,
)
from api.routes.one.calendar_workspace_models import (
    CalendarEventRef as CalendarEventRef,
)
from api.routes.one.calendar_workspace_models import (
    CalendarOpeningWindow as CalendarOpeningWindow,
)
from hushh_mcp.services.calendar_directory_portraits import (
    calendar_connection_portraits,
    calendar_directory_portraits,
    invitation_response_with_portraits,
)
from hushh_mcp.services.calendar_invitation_review import series_review
from hushh_mcp.services.calendar_read_runtime import read_cache_scope
from hushh_mcp.services.calendar_rsvp_batch import (
    InvitationBatch,
    ReviewRefused,
    SqlReplyLedger,
    restore_receipts,
)
from hushh_mcp.services.calendar_rsvp_batch import (
    execute as execute_batch,
)
from hushh_mcp.services.calendar_schedule_brief import BriefFacts
from hushh_mcp.services.google_connection_service import GoogleConnectionError
from hushh_mcp.services.owner_placement_guard import (
    admit_hub_content,
    hub_content_firebase,
    hub_content_firebase_read_only,
    hub_content_owner,
)

router = APIRouter(
    prefix="/api/one/calendar",
    tags=["One Calendar Workspace"],
    dependencies=[Depends(require_one_calendar_enabled)],
)
router.include_router(booking_router)

# Every signed-in route below spends from the owner's own per-minute budget, after sign-in is
# verified. Booking links and the public guest page keep their own limits.
_CHECK_SIGNED_IN_READ = [
    Depends(
        person_budget("calendar:check", RateLimits.CALENDAR_CHECK, hub_content_firebase_read_only)
    )
]
_READ_OWNER = [Depends(person_budget("calendar:read", RateLimits.CALENDAR_READ, hub_content_owner))]
_READ_SIGNED_IN = [
    Depends(person_budget("calendar:read", RateLimits.CALENDAR_READ, hub_content_firebase))
]
_READ_SIGNED_IN_READ = [
    Depends(
        person_budget("calendar:read", RateLimits.CALENDAR_READ, hub_content_firebase_read_only)
    )
]
_WRITE_OWNER = [
    Depends(person_budget("calendar:write", RateLimits.CALENDAR_WRITE, hub_content_owner))
]
_WRITE_SIGNED_IN = [
    Depends(person_budget("calendar:write", RateLimits.CALENDAR_WRITE, hub_content_firebase))
]


# Schedule reads require Firebase identity and the owner's Google Calendar grant.
# Calendar mutations below have separate, explicit Firebase + Google grant
# boundaries; read authority alone never grants a mutation.
def _schedule(account_id: str = "default"):
    if account_id != "default":
        from hushh_mcp.services.calendar_account_board_service import account_schedule

        return account_schedule(account_id)
    from hushh_mcp.services.calendar_schedule_service import get_calendar_schedule_service

    return get_calendar_schedule_service()


def _selected_schedule(account_id: str):
    return _schedule() if account_id == "default" else _schedule(account_id)


def _spends(scope: str, limit: str, identify=hub_content_firebase_read_only) -> list:
    """The same per-person ceiling a private agent puts on its twin of this route."""
    return [Depends(person_budget(scope, limit, identify))]


@router.post("/board/day", dependencies=_READ_SIGNED_IN_READ)
async def calendar_board_day(
    payload: CalendarBoardDay,
    response: Response,
    firebase_uid: str = Depends(hub_content_firebase_read_only),
):
    try:
        from hushh_mcp.services.calendar_account_board_service import CalendarAccountBoardService

        response.headers["Cache-Control"] = "private, no-store"
        return await CalendarAccountBoardService().day(user_id=firebase_uid, **payload.model_dump())
    except Exception as exc:
        raise _http(exc) from exc


@router.post("/board/range", dependencies=_READ_SIGNED_IN_READ)
async def calendar_board_range(
    payload: CalendarBoardRange,
    response: Response,
    firebase_uid: str = Depends(hub_content_firebase_read_only),
):
    try:
        from hushh_mcp.services.calendar_account_board_service import CalendarAccountBoardService

        response.headers["Cache-Control"] = "private, no-store"
        return await CalendarAccountBoardService().events_between(
            user_id=firebase_uid, **payload.model_dump()
        )
    except Exception as exc:
        raise _http(exc) from exc


@router.post("/conflicts/review", dependencies=_WRITE_OWNER)
async def calendar_conflict_review(
    payload: CalendarConflictReviewRequest,
    token: dict = Depends(hub_content_owner),
    firebase_uid: str = Depends(require_firebase_auth),
):
    verify_user_id_match(firebase_uid, token["user_id"])
    from hushh_mcp.services.gmail_delivery_service import GmailDeliveryError
    from hushh_mcp.services.gmail_receipts_service import GmailApiError

    try:
        from hushh_mcp.services.calendar_conflict_service import CalendarConflictService

        return await CalendarConflictService().review(
            user_id=token["user_id"], **payload.model_dump()
        )
    except (GmailDeliveryError, GmailApiError) as exc:
        raise HTTPException(
            status_code=exc.status_code,
            detail={"code": exc.code, "reason_code": exc.code, "message": str(exc)},
        ) from exc
    except Exception as exc:
        raise _http(exc) from exc


@router.post("/conflicts/confirm", dependencies=_WRITE_OWNER)
async def calendar_conflict_confirm(
    payload: CalendarConflictConfirmRequest,
    token: dict = Depends(hub_content_owner),
    firebase_uid: str = Depends(require_firebase_auth),
):
    verify_user_id_match(firebase_uid, token["user_id"])
    try:
        from hushh_mcp.services.calendar_conflict_service import CalendarConflictService

        return await CalendarConflictService().confirm(
            user_id=token["user_id"], **payload.model_dump()
        )
    except Exception as exc:
        raise _http(exc) from exc


@router.post("/conflicts/workspace/review", dependencies=_WRITE_SIGNED_IN)
async def calendar_workspace_conflict_review(
    payload: CalendarWorkspaceConflictReview,
    response: Response,
    firebase_uid: str = Depends(hub_content_firebase),
):
    """Prepare exact Calendar and organizer Mail terms for direct workspace review."""
    from hushh_mcp.services.gmail_delivery_service import GmailDeliveryError
    from hushh_mcp.services.gmail_receipts_service import GmailApiError

    try:
        from hushh_mcp.services.calendar_conflict_service import CalendarConflictService

        response.headers["Cache-Control"] = "private, no-store"
        return await CalendarConflictService().review(user_id=firebase_uid, **payload.model_dump())
    except (GmailDeliveryError, GmailApiError) as exc:
        raise HTTPException(
            status_code=exc.status_code,
            detail={"code": exc.code, "reason_code": exc.code, "message": str(exc)},
        ) from exc
    except Exception as exc:
        raise _http(exc) from exc


@router.post("/conflicts/workspace/confirm", dependencies=_WRITE_SIGNED_IN)
async def calendar_workspace_conflict_confirm(
    payload: CalendarWorkspaceConflictConfirm,
    response: Response,
    firebase_uid: str = Depends(hub_content_firebase),
):
    try:
        from hushh_mcp.services.calendar_conflict_service import CalendarConflictService

        response.headers["Cache-Control"] = "private, no-store"
        return await CalendarConflictService().confirm(user_id=firebase_uid, **payload.model_dump())
    except Exception as exc:
        raise _http(exc) from exc


@router.post("/schedule/today", dependencies=_READ_SIGNED_IN_READ)
async def schedule_today(
    payload: CalendarDay,
    response: Response,
    firebase_uid: str = Depends(hub_content_firebase_read_only),
):
    try:
        response.headers["Cache-Control"] = "private, no-store"
        return await _schedule().today(
            user_id=firebase_uid,
            include_hidden_invitations=True,
            **payload.model_dump(),
        )
    except Exception as exc:
        raise _http(exc) from exc


@router.post("/schedule/availability", dependencies=_READ_SIGNED_IN_READ)
async def schedule_availability(
    payload: CalendarAvailabilityWindow,
    response: Response,
    firebase_uid: str = Depends(hub_content_firebase_read_only),
):
    try:
        response.headers["Cache-Control"] = "private, no-store"
        return await _schedule().free_windows(
            user_id=firebase_uid, **payload.model_dump(exclude_none=True)
        )
    except Exception as exc:
        # Correlate classified failures without account IDs or provider payloads.
        logging.getLogger(__name__).warning(
            "calendar.availability.failed request_id=%s reason_code=%s status=%s",
            get_request_id(),
            exc.reason_code if isinstance(exc, GoogleConnectionError) else "backend_failure",
            exc.status_code if isinstance(exc, GoogleConnectionError) else 503,
        )
        error = _http(exc)
        error.headers = {**(error.headers or {}), "Cache-Control": "private, no-store"}
        options = getattr(exc, "calendar_options", None)
        if (
            isinstance(exc, GoogleConnectionError)
            and options is not None
            and isinstance(error.detail, dict)
        ):
            error.detail = {**error.detail, "calendar_options": options}
        raise error from exc


@router.post("/invitations", dependencies=_READ_SIGNED_IN_READ)
async def invitations(
    payload: CalendarInvitationsWindow,
    response: Response,
    firebase_uid: str = Depends(hub_content_firebase_read_only),
):
    try:
        response.headers["Cache-Control"] = "private, no-store"
        schedule = _selected_schedule(payload.account_id)
        data = await invitation_response_with_portraits(firebase_uid, schedule, payload)
        if payload.review_card and payload.review_chat:
            data["receipts"] = await restore_receipts(
                SqlReplyLedger(schedule, firebase_uid), firebase_uid, payload, data["events"]
            )
            await admit_hub_content(firebase_uid, "one_calendar_invitations")
        else:
            data["review"] = await series_review(schedule, firebase_uid, payload.account_id, data)
        return data
    except Exception as exc:
        raise _http(exc) from exc


@router.post(
    "/people/lookup",
    dependencies=_spends("calendar-people-lookup", RateLimits.CALENDAR_READ),
)
async def calendar_people_lookup(
    payload: CalendarPeopleLookup,
    response: Response,
    firebase_uid: str = Depends(hub_content_firebase_read_only),
):
    """The same Hussh names and photos Invitations shows, for one meeting's guests.

    The guests come from the meeting as the owner's own Calendar grant reads it, never
    from the caller, so no other address can be looked up here.
    """
    response.headers["Cache-Control"] = "private, no-store"
    try:
        _, event = await _insights(payload.account_id).raw_event(
            user_id=firebase_uid,
            calendar_id=payload.calendar_id,
            event_id=payload.event_id,
        )
    except Exception as exc:
        raise _http(exc) from exc
    people = await calendar_directory_portraits(owner_user_id=firebase_uid, events=[event])
    await admit_hub_content(firebase_uid, "one_calendar_people_lookup")
    return {"people": people}


@router.post(
    "/people/connections",
    dependencies=_spends(
        "calendar-people-connections", RateLimits.CALENDAR_READ, require_firebase_auth
    ),
)
async def calendar_people_connections(
    response: Response,
    firebase_uid: str = Depends(require_firebase_auth),
):
    """A private agent's owner: their own connections only, with nothing from their calendar."""
    response.headers["Cache-Control"] = "private, no-store"
    return {"people": await calendar_connection_portraits(firebase_uid)}


@router.post("/invitations/decision", dependencies=_CHECK_SIGNED_IN_READ)
async def invitation_decision(
    payload: CalendarInvitationDecision,
    response: Response,
    firebase_uid: str = Depends(hub_content_firebase_read_only),
):
    """Whether the whole requested interval is free on every connected calendar, and the next opening.

    Read only: it starts no reply, writes nothing and creates no review. An account or calendar that
    could not be read leaves the answer unknown, never free.
    """
    try:
        response.headers["Cache-Control"] = "private, no-store"
        return await _selected_schedule(payload.account_id).invitation_decision(
            user_id=firebase_uid, **payload.model_dump(exclude={"account_id"})
        )
    except Exception as exc:
        raise _http(exc) from exc


@router.post("/invitations/day-view", dependencies=_CHECK_SIGNED_IN_READ)
async def invitation_day_view(
    payload: CalendarInvitationDayView,
    response: Response,
    firebase_uid: str = Depends(hub_content_firebase_read_only),
):
    """One local day for proposing a new time: the owner's busy time and the other people's.

    Read only: busy times, and the names of the meetings behind them where the owner's own accounts
    may see them in Google Calendar. Never a body, place, guest or link of anyone's calendar. A person
    whose calendar cannot be read is ``unknown`` with a reason, never free, and never blocks the
    day; an account of the owner that could not be read is named. It starts no reply.
    """
    try:
        response.headers["Cache-Control"] = "private, no-store"
        return await _selected_schedule(payload.account_id).invitation_day_view(
            user_id=firebase_uid, **payload.model_dump(exclude={"account_id"})
        )
    except Exception as exc:
        raise _http(exc) from exc


@router.post("/attendance/review", dependencies=_WRITE_OWNER)
async def attendance_review(
    payload: CalendarAttendanceReview,
    token: dict = Depends(hub_content_owner),
    firebase_uid: str = Depends(require_firebase_auth),
):
    verify_user_id_match(firebase_uid, token["user_id"])
    from hushh_mcp.services.gmail_delivery_service import GmailDeliveryError
    from hushh_mcp.services.gmail_receipts_service import GmailApiError

    try:
        return await _selected_schedule(payload.account_id).review(
            user_id=token["user_id"], **payload.model_dump(exclude={"account_id"})
        )
    except (GmailDeliveryError, GmailApiError) as exc:
        raise HTTPException(
            status_code=exc.status_code,
            detail={"code": exc.code, "reason_code": exc.code, "message": str(exc)},
        ) from exc
    except Exception as exc:
        raise _http(exc) from exc


@router.post("/attendance/rsvp/batch", dependencies=_WRITE_SIGNED_IN)
async def attendance_rsvp_batch(
    payload: InvitationBatch, response: Response, firebase_uid: str = Depends(hub_content_firebase)
):
    """Calendar replies only. The signed-in owner sees an exact choice on each row."""
    response.headers["Cache-Control"] = "private, no-store"
    schedule = _selected_schedule(payload.account_id)

    async def current():
        await admit_hub_content(firebase_uid, "one_calendar_rsvp_batch")

    try:
        async with asyncio.timeout(42):
            result = await execute_batch(
                SqlReplyLedger(schedule, firebase_uid), firebase_uid, payload, schedule, current
            )
            await current()
            return result
    except HTTPException:
        raise
    except ReviewRefused as exc:
        raise HTTPException(status_code=exc.status, detail="Calendar review unavailable") from None
    except Exception:
        raise HTTPException(status_code=503, detail="Calendar response unconfirmed") from None


@router.post("/attendance/rsvp/review", dependencies=_WRITE_SIGNED_IN)
async def attendance_rsvp_review(
    payload: CalendarRsvpReview,
    response: Response,
    firebase_uid: str = Depends(hub_content_firebase),
):
    """Review only the signed-in owner's Calendar RSVP under its Google grant."""
    try:
        response.headers["Cache-Control"] = "private, no-store"
        return await _selected_schedule(payload.account_id).review(
            user_id=firebase_uid,
            **payload.model_dump(exclude={"account_id"}, exclude_none=True),
            review_kind="rsvp",
            offer_times=False,
            send_message=False,
            mail_only_retry=False,
            exact_time=False,
            message="",
        )
    except Exception as exc:
        raise _http(exc) from exc


@router.post("/attendance/confirm", dependencies=_WRITE_OWNER)
async def attendance_confirm(
    payload: CalendarAttendanceConfirm,
    token: dict = Depends(hub_content_owner),
    firebase_uid: str = Depends(require_firebase_auth),
):
    verify_user_id_match(firebase_uid, token["user_id"])
    try:
        return await _selected_schedule(payload.account_id).confirm(
            user_id=token["user_id"], **payload.model_dump(exclude={"account_id"})
        )
    except Exception as exc:
        raise _http(exc) from exc


@router.post("/attendance/rsvp/confirm", dependencies=_WRITE_SIGNED_IN)
async def attendance_rsvp_confirm(
    payload: CalendarRsvpConfirm,
    response: Response,
    firebase_uid: str = Depends(hub_content_firebase),
):
    """Confirm only a sealed, mail-free RSVP; never consume a Mail review here."""
    try:
        response.headers["Cache-Control"] = "private, no-store"
        return await _selected_schedule(payload.account_id).confirm_rsvp(
            user_id=firebase_uid,
            **payload.model_dump(exclude={"account_id"}),
        )
    except Exception as exc:
        raise _http(exc) from exc


@router.post("/attendance/workspace/review", dependencies=_WRITE_SIGNED_IN)
async def attendance_workspace_review(
    payload: CalendarWorkspaceAttendanceReview,
    response: Response,
    firebase_uid: str = Depends(hub_content_firebase),
):
    """Prepare a first-party Calendar action with exact owner-reviewed terms."""
    from hushh_mcp.services.gmail_delivery_service import GmailDeliveryError
    from hushh_mcp.services.gmail_receipts_service import GmailApiError

    try:
        response.headers["Cache-Control"] = "private, no-store"
        return await _selected_schedule(payload.account_id).review(
            user_id=firebase_uid,
            **payload.model_dump(exclude={"account_id"}),
            review_kind="workspace",
        )
    except (GmailDeliveryError, GmailApiError) as exc:
        raise HTTPException(
            status_code=exc.status_code,
            detail={"code": exc.code, "reason_code": exc.code, "message": str(exc)},
        ) from exc
    except Exception as exc:
        raise _http(exc) from exc


@router.post("/attendance/workspace/confirm", dependencies=_WRITE_SIGNED_IN)
async def attendance_workspace_confirm(
    payload: CalendarWorkspaceAttendanceConfirm,
    response: Response,
    firebase_uid: str = Depends(hub_content_firebase),
):
    try:
        response.headers["Cache-Control"] = "private, no-store"
        return await _selected_schedule(payload.account_id).confirm(
            user_id=firebase_uid,
            **payload.model_dump(exclude={"account_id"}),
            review_kind="workspace",
        )
    except Exception as exc:
        raise _http(exc) from exc


@router.post("/rescheduling/options")
@limiter.limit("10/minute")
async def public_rescheduling_options(request: Request, payload: CalendarPublicOptions):
    # The encrypted, expiring capability grants only the reviewed free slots.
    # No owner token, event reads or booking/mutation authority is exposed.
    from fastapi.responses import JSONResponse

    from hushh_mcp.services.calendar_schedule_service import CalendarScheduleService

    try:
        plan = CalendarScheduleService._open(payload.token, "calendar-public-v1")
        return JSONResponse(
            await _selected_schedule(plan.get("account_id", "default")).public_options(
                token=payload.token
            ),
            headers={"Cache-Control": "no-store", "Referrer-Policy": "no-referrer"},
        )
    except Exception as exc:
        raise _http(exc) from exc


def _insights(account_id="default"):
    from hushh_mcp.services.calendar_insights_service import CalendarInsightsService

    return CalendarInsightsService(schedule=_selected_schedule(account_id), account_id=account_id)


def _artifacts(account_id="default"):
    from hushh_mcp.services.calendar_meeting_artifacts import CalendarMeetingArtifacts

    return CalendarMeetingArtifacts(insights=_insights(account_id))


@router.post("/insights", dependencies=_spends("calendar-insights", RateLimits.CALENDAR_READ))
async def insights(
    payload: CalendarInsightsDay,
    response: Response,
    firebase_uid: str = Depends(hub_content_firebase_read_only),
):
    response.headers["Cache-Control"] = "private, no-store"
    try:
        return await _insights(payload.account_id).overview(
            user_id=firebase_uid, **payload.model_dump(exclude={"account_id"})
        )
    except Exception as exc:
        raise _http(exc) from exc


@router.post(
    "/meetings",
    dependencies=[
        Depends(
            person_budget(
                "calendar-meetings", RateLimits.CALENDAR_READ, hub_content_firebase_read_only
            )
        )
    ],
)
async def meeting_library(
    payload: CalendarMeetingPage,
    response: Response,
    refresh: bool = False,
    firebase_uid: str = Depends(hub_content_firebase_read_only),
):
    response.headers["Cache-Control"] = "private, no-store"
    # Past meetings, the weekly activity and history search are display-only reads, so identical
    # Google calls inside the short window are shared. Writes drop the owner's copies.
    display = payload.mode in {"history", "activity", "archive", "combined"}
    with read_cache_scope(refresh=refresh) if display else nullcontext():
        return await _meeting_library(payload, firebase_uid)


async def _meeting_library(payload: CalendarMeetingPage, firebase_uid: str):
    try:
        service = _insights(payload.account_id)
        if payload.mode == "history":
            from hushh_mcp.services.calendar_meeting_history import calendar_history

            binding = await service.schedule._read_binding(firebase_uid)
            reader = getattr(
                getattr(service.calendar.connections, "owner", service.calendar.connections),
                "read_calendar_grant_identity",
                None,
            )
            grant = (
                await reader(user_id=firebase_uid, account_id=payload.account_id)
                if callable(reader)
                else None
            )
            receipts_reader = getattr(service.calendar.proposals, "calendar_cancellations", None)
            receipts = (
                await receipts_reader(
                    user_id=firebase_uid,
                    account_id=payload.account_id,
                    subject=grant.provider_subject,
                )
                if grant and grant.binding == binding and callable(receipts_reader)
                else []
            )
            result = await calendar_history(
                service.schedule,
                owner=firebase_uid,
                binding=binding,
                day=payload.date,
                zone=payload.time_zone,
                query=payload.query,
                offset=payload.history_offset,
                receipts=receipts,
                present=lambda event: {
                    field: event.get(field)
                    for field in ("id", "calendar_id", "title", "start", "end", "status")
                },
            )
            await service.calendar._check_read_binding(firebase_uid, binding)
            result["account_id"] = payload.account_id

        elif payload.mode in {"activity", "archive", "combined"}:
            from hushh_mcp.services.calendar_insights_activity import (
                activity_event,
                read_activity,
                read_activity_combined,
            )

            def _present_hub_event(event: dict) -> dict:
                return dict(
                    activity_event(
                        event,
                        event_id=event["id"],
                        calendar_id=event["calendar_id"],
                        private=False,
                        owner=firebase_uid,
                    )
                )

            if payload.mode == "combined":
                result = await read_activity_combined(
                    service,
                    owner=firebase_uid,
                    day=payload.date,
                    zone=payload.time_zone,
                    offset=payload.history_offset,
                    present=_present_hub_event,
                )
            else:
                result = await read_activity(
                    service,
                    owner=firebase_uid,
                    day=payload.date,
                    zone=payload.time_zone,
                    mode="activity" if payload.mode == "activity" else "archive",
                    offset=payload.history_offset,
                    present=_present_hub_event,
                )
        else:
            result = await service.library(
                user_id=firebase_uid,
                **payload.model_dump(exclude={"account_id", "mode", "history_offset"}),
            )
        await admit_hub_content(firebase_uid, "one_calendar_meeting_library")
        return result
    except Exception as exc:
        raise _http(exc) from exc


@router.post("/meetings/outcome", dependencies=_WRITE_OWNER)
async def meeting_outcome(
    payload: CalendarMeetingOutcome,
    response: Response,
    token: dict = Depends(hub_content_owner),
):
    from hushh_mcp.services.calendar_insights_activity import save_meeting_outcome

    response.headers["Cache-Control"] = "private, no-store"
    try:
        return await save_meeting_outcome(
            _insights(payload.account_id),
            owner=token["user_id"],
            day=payload.date,
            zone=payload.time_zone,
            text=payload.outcome,
            matches=lambda event: (
                event.get("calendar_id") == payload.calendar_id
                and event.get("id") == payload.event_id
            ),
        )
    except Exception as exc:
        raise _http(exc) from exc


@router.post(
    "/meetings/detail",
    dependencies=[
        Depends(
            person_budget(
                "calendar-meeting-detail",
                RateLimits.CALENDAR_DETAIL_READ,
                hub_content_firebase_read_only,
            )
        )
    ],
)
async def meeting_detail(
    payload: CalendarMeetingSelection,
    response: Response,
    firebase_uid: str = Depends(hub_content_firebase_read_only),
):
    from api.routes.one.calendar_meeting_actions import meeting_detail as action

    result = await action(payload, response, firebase_uid, artifacts=_artifacts, http_error=_http)
    await admit_hub_content(firebase_uid, "one_calendar_meeting_detail")
    return result


@router.post(
    "/meetings/workspace",
    dependencies=_spends("calendar-meeting-workspace", RateLimits.CALENDAR_READ),
)
async def meeting_workspace(
    payload: CalendarMeetingWorkspace,
    response: Response,
    firebase_uid: str = Depends(hub_content_firebase_read_only),
):
    """Notes, original text and verified findings for one exact occurrence of a meeting."""
    from hushh_mcp.services.calendar_meeting_workspace import Target, build_workspace

    response.headers["Cache-Control"] = "private, no-store"

    def target(item) -> Target:
        return Target(
            item.calendar_id,
            item.event_id,
            item.date,
            item.time_zone,
            item.occurrence_id,
            item.expected_grant,
        )

    try:
        async with asyncio.timeout(40):
            result = await build_workspace(
                artifacts=_artifacts(payload.account_id),
                owner_id=firebase_uid,
                account_id=payload.account_id,
                current=target(payload),
                earlier=[
                    target(item)
                    for item in payload.earlier
                    if item.account_id == payload.account_id
                ],
                known=[item.model_dump() for item in payload.known],
                operation_id=payload.occurrence_id[:24],
                include_text=False,
            )
        await admit_hub_content(firebase_uid, "one_calendar_meeting_workspace")
        return result
    except TimeoutError as exc:
        raise HTTPException(
            status_code=504, detail={"message": "Meeting notes took too long to read. Try again."}
        ) from exc
    except Exception as exc:
        raise _http(exc) from exc


@router.post("/schedule/brief", dependencies=_spends("calendar-brief", RateLimits.CALENDAR_BRIEF))
async def schedule_brief(
    payload: BriefFacts,
    response: Response,
    firebase_uid: str = Depends(hub_content_firebase_read_only),
):
    """One's verified suggestions for a day. The model's wording, code's checks."""
    from hushh_mcp.services.calendar_meeting_workspace import Target, prep_notes
    from hushh_mcp.services.calendar_schedule_brief import BriefUnavailable, compose_brief

    response.headers["Cache-Control"] = "private, no-store"
    try:
        prep = []
        for request in payload.prep_sources:
            if not (request.account_id and request.calendar_id and request.event_id):
                continue
            notes = await prep_notes(
                _artifacts(request.account_id),
                owner_id=firebase_uid,
                account_id=request.account_id,
                meeting_ref=request.meeting_ref,
                source_date=request.source_date,
                target=Target(
                    request.calendar_id,
                    request.event_id,
                    request.source_date,
                    payload.time_zone,
                    request.occurrence_id,
                    request.expected_grant,
                ),
            )
            if notes is not None:
                prep.append(notes)
        result = await compose_brief(
            payload, prep, owner_id=firebase_uid, operation_id=f"{firebase_uid[:8]}:{payload.date}"
        )
        await admit_hub_content(firebase_uid, "one_calendar_schedule_brief")
        return result
    except BriefUnavailable as exc:
        raise HTTPException(
            status_code=503, detail={"message": "One's suggestions are unavailable right now."}
        ) from exc
    except Exception as exc:
        raise _http(exc) from exc


@router.post("/meetings/requests", status_code=202, dependencies=_WRITE_OWNER)
async def request_meeting_files(
    payload: CalendarMeetingFileRequest,
    response: Response,
    token: dict = Depends(hub_content_owner),
    firebase_uid: str = Depends(require_firebase_auth),
):
    from api.routes.one.calendar_meeting_request_actions import create_request

    verify_user_id_match(firebase_uid, token["user_id"])
    return await create_request(payload, response, token, http_error=_http)


@router.post("/meetings/request-readiness", dependencies=_READ_OWNER)
async def meeting_request_readiness(
    payload: CalendarMeetingRequiredSelection,
    response: Response,
    token: dict = Depends(hub_content_owner),
    firebase_uid: str = Depends(require_firebase_auth),
):
    from api.routes.one.calendar_meeting_request_actions import request_readiness

    verify_user_id_match(firebase_uid, token["user_id"])
    return await request_readiness(payload, response, token, http_error=_http)


@router.post("/meetings/request-statuses", dependencies=_READ_OWNER)
async def meeting_request_statuses(
    payload: CalendarMeetingStatusBatch,
    response: Response,
    token: dict = Depends(hub_content_owner),
    firebase_uid: str = Depends(require_firebase_auth),
):
    verify_user_id_match(firebase_uid, token["user_id"])
    response.headers["Cache-Control"] = "private, no-store"
    from api.routes.drive_sharing_owner import ContentOwner

    owner = ContentOwner(token["user_id"], token["token"])
    await owner.require_current()
    semaphore = asyncio.Semaphore(3)

    async def one(selection):
        async with semaphore:
            await owner.require_current()
            try:
                result = await _artifacts(selection.account_id).approved_status(
                    user_id=owner.user_id, **selection.model_dump(exclude={"account_id"})
                )
            except Exception:
                return {"occurrence_id": selection.occurrence_id, "status": "unverified"}
            await owner.require_current()
            return result

    meetings = await asyncio.gather(*(one(item) for item in payload.meetings))
    await owner.require_current()
    return {"meetings": meetings}


@router.post(
    "/meetings/approved-detail",
    dependencies=_spends(
        "calendar-approved-detail", RateLimits.CALENDAR_DETAIL_READ, require_firebase_auth
    ),
)
async def approved_meeting_detail(
    payload: CalendarMeetingRequiredSelection,
    response: Response,
    token: dict = Depends(hub_content_owner),
    firebase_uid: str = Depends(require_firebase_auth),
):
    from api.routes.drive_sharing_owner import ContentOwner
    from api.routes.one.calendar_meeting_actions import meeting_detail as action

    verify_user_id_match(firebase_uid, token["user_id"])
    owner = ContentOwner(token["user_id"], token["token"])
    await owner.require_current()
    result = await action(
        payload,
        response,
        owner.user_id,
        artifacts=_artifacts,
        http_error=_http,
        include_approved=True,
    )
    await owner.require_current()
    return result


@router.post(
    "/meetings/download",
    dependencies=_spends("calendar-meeting-download", RateLimits.CALENDAR_DETAIL_READ),
)
async def meeting_download(
    payload: CalendarMeetingDownload,
    response: Response,
    firebase_uid: str = Depends(hub_content_firebase_read_only),
):
    """Recheck the exact occurrence and file, then hand off to Google download."""
    return await _meeting_file_action(payload, response, firebase_uid, download=True)


@router.post(
    "/meetings/open", dependencies=_spends("calendar-meeting-open", RateLimits.CALENDAR_DETAIL_READ)
)
async def meeting_open(
    payload: CalendarMeetingDownload,
    response: Response,
    firebase_uid: str = Depends(hub_content_firebase_read_only),
):
    """Recheck the exact occurrence and file before opening it in Google."""
    return await _meeting_file_action(payload, response, firebase_uid, download=False)


@router.post(
    "/meetings/approved-open",
    dependencies=_spends(
        "calendar-approved-open", RateLimits.CALENDAR_DETAIL_READ, require_firebase_auth
    ),
)
async def approved_meeting_open(
    payload: CalendarMeetingDownload,
    response: Response,
    token: dict = Depends(hub_content_owner),
    firebase_uid: str = Depends(require_firebase_auth),
):
    return await _approved_meeting_file_action(
        payload, response, token, firebase_uid, download=False
    )


@router.post(
    "/meetings/approved-download",
    dependencies=_spends(
        "calendar-approved-download", RateLimits.CALENDAR_DETAIL_READ, require_firebase_auth
    ),
)
async def approved_meeting_download(
    payload: CalendarMeetingDownload,
    response: Response,
    token: dict = Depends(hub_content_owner),
    firebase_uid: str = Depends(require_firebase_auth),
):
    return await _approved_meeting_file_action(
        payload, response, token, firebase_uid, download=True
    )


async def _approved_meeting_file_action(payload, response, token, firebase_uid, *, download):
    from api.routes.drive_sharing_owner import ContentOwner
    from api.routes.one.calendar_meeting_actions import meeting_file_action

    verify_user_id_match(firebase_uid, token["user_id"])
    owner = ContentOwner(token["user_id"], token["token"])
    await owner.require_current()
    result = await meeting_file_action(
        payload,
        response,
        owner.user_id,
        download=download,
        artifacts=_artifacts,
        http_error=_http,
        include_approved=True,
    )
    await owner.require_current()
    return result


async def _meeting_file_action(payload, response, firebase_uid, *, download):
    from api.routes.one.calendar_meeting_actions import meeting_file_action

    result = await meeting_file_action(
        payload,
        response,
        firebase_uid,
        download=download,
        artifacts=_artifacts,
        http_error=_http,
    )
    await admit_hub_content(firebase_uid, "one_calendar_meeting_file_action")
    return result


@router.post("/meetings/context", dependencies=_READ_OWNER)
async def meeting_context(
    payload: CalendarMeetingSelection,
    response: Response,
    token: dict = Depends(hub_content_owner),
    firebase_uid: str = Depends(require_firebase_auth),
):
    verify_user_id_match(firebase_uid, token["user_id"])
    # Any connected account may be selected; the reader still proves that account's own
    # Calendar grant and its matching Drive connection before it returns any meeting text.
    from api.routes.one.calendar_meeting_actions import meeting_chat_context

    return await meeting_chat_context(
        payload,
        response,
        firebase_uid,
        artifacts=_artifacts,
        http_error=_http,
    )


def _holds(account_id: str):
    from hushh_mcp.services.calendar_holds import CalendarHoldService

    schedule = _selected_schedule(account_id)
    return schedule.calendar, CalendarHoldService(calendar=schedule.calendar, db=schedule.db)


@router.post("/holds", dependencies=_READ_SIGNED_IN)
async def calendar_holds(
    payload: CalendarHolds,
    response: Response,
    firebase_uid: str = Depends(hub_content_firebase),
):
    """The owner's open holds, brought up to date first: expired holds are removed and an
    organizer's accepted invitation for exactly the held time clears its hold."""
    from hushh_mcp.services.calendar_holds import hold_hours, holds_enabled

    try:
        response.headers["Cache-Control"] = "private, no-store"
        calendar, holds = _holds(payload.account_id)
        binding = await calendar.connections.read_grant_binding(
            user_id=firebase_uid, service="calendar"
        )
        return {
            "holds": await holds.reconcile(user_id=firebase_uid, binding=binding),
            "hold_hours": hold_hours(),
            "enabled": holds_enabled(),
        }
    except Exception as exc:
        raise _http(exc) from exc


@router.post("/holds/release", dependencies=_WRITE_SIGNED_IN)
async def calendar_hold_release(
    payload: CalendarHoldRelease,
    response: Response,
    firebase_uid: str = Depends(hub_content_firebase),
):
    """Withdraw a hold. It stays listed until Google confirms the event is gone."""
    try:
        response.headers["Cache-Control"] = "private, no-store"
        calendar, holds = _holds(payload.account_id)
        binding = await calendar.connections.read_grant_binding(
            user_id=firebase_uid, service="calendar"
        )
        return {
            "hold": await holds.release(
                user_id=firebase_uid,
                hold_id=payload.hold_id,
                reason="withdrawn",
                binding=binding,
            )
        }
    except Exception as exc:
        raise _http(exc) from exc


@router.post("/sync", dependencies=_READ_SIGNED_IN)
async def calendar_sync(
    payload: CalendarSync,
    response: Response,
    firebase_uid: str = Depends(hub_content_firebase),
):
    """Sync this account's primary calendar from Google, then list identifiers and times that
    changed after ``since_seq``. Titles and attendees are never stored: read the live event."""
    from hushh_mcp.services.calendar_sync import CalendarSyncService

    try:
        response.headers["Cache-Control"] = "private, no-store"
        schedule = _selected_schedule(payload.account_id)
        binding = await schedule.calendar.connections.read_grant_binding(
            user_id=firebase_uid, service="calendar"
        )
        if binding is None:
            raise GoogleConnectionError(
                "Connect Google Calendar first.",
                status_code=403,
                reason_code="calendar_not_connected",
            )
        service = CalendarSyncService(calendar=schedule.calendar, db=schedule.db)
        outcome = (
            await service.sync(user_id=firebase_uid, calendar_id="primary", binding=binding)
            if payload.run
            else None
        )
        changes = await service.changes_since(
            user_id=firebase_uid, calendar_id="primary", since=payload.since_seq
        )
        return {"sync": outcome, **changes}
    except Exception as exc:
        raise _http(exc) from exc
