"""Public capability and Firebase owner Calendar booking endpoints."""

import logging
from hashlib import sha256

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.responses import JSONResponse

from api.middlewares.rate_limit import limiter
from hushh_mcp.services.calendar_booking_links import BookingLinks, OwnerRequest, PublicAction
from hushh_mcp.services.calendar_booking_store import SHORT_CODE
from hushh_mcp.services.google_connection_contract import GoogleConnectionError
from hushh_mcp.services.owner_placement_guard import hub_content_firebase

router = APIRouter(prefix="/booking")
logger = logging.getLogger(__name__)

_OWNER_MESSAGES = {
    "calendar_booking_confirmation_pending": "Google Calendar has not confirmed this meeting yet. Check this request again.",
    "calendar_no_eligible_account": "Booking links need a Google Calendar account available to the booking service. Your Calendar connection may still work elsewhere.",
    "calendar_destination_unavailable": "The selected Calendar account can no longer receive bookings. Choose a writable account and try again.",
    "calendar_booking_coverage_required": "Booking links need availability access to every selected conflict calendar.",
    "calendar_reauthorization_required": "Google Calendar needs authorization before this booking link can be saved.",
    "booking_conflict": "The booking settings or Calendar access changed. Review them and try again.",
    "booking_unavailable": "This booking review or record expired. Open Booking Links and try again.",
    "booking_revoked": "This booking link has been revoked.",
    "booking_too_large": "Shorten the booking details and try again.",
}


def token(request: Request):
    scheme, _, value = request.headers.get("authorization", "").partition(" ")
    # A full capability, or the 10 character code of a short /b/<code> link.
    if scheme != "Booking" or not (SHORT_CODE.fullmatch(value) or 20 <= len(value) <= 2048):
        raise HTTPException(404, "Invalid booking link.")
    return value


async def guest(value: str, call):
    """Run a guest call with the sealed capability, resolving a short code to its owner first."""
    links = BookingLinks()
    return await call(links, await links.capability_for(value))


def bucket(request: Request):
    return sha256(request.headers.get("authorization", "").encode()).hexdigest()


async def safe(call, *, owner_action: str | None = None):
    headers = {"Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer"}
    try:
        return JSONResponse(await call, headers=headers)
    except GoogleConnectionError as exc:
        code = exc.status_code
        if owner_action is not None:
            logger.info(
                "calendar_booking.owner_refused action=%s status=%s reason=%s",
                owner_action,
                code,
                exc.reason_code,
            )
            message = _OWNER_MESSAGES.get(
                exc.reason_code, "Calendar access could not be verified for this booking link."
            )
            if exc.reason_code in {"calendar_permission_required", "account_cap_exceeded"}:
                message = str(exc)
            detail = {"code": exc.reason_code, "message": message}
            return JSONResponse({"detail": detail}, status_code=code, headers=headers)
        if exc.reason_code == "calendar_booking_confirmation_pending":
            return JSONResponse(
                {"detail": {"code": exc.reason_code, "message": str(exc)}},
                status_code=code,
                headers=headers,
            )
        if exc.reason_code == "booking_revoked":
            return JSONResponse(
                {"detail": {"code": exc.reason_code, "message": str(exc)}},
                status_code=code,
                headers=headers,
            )
        message = "This time or link is no longer available. Refresh and try again."
        if code >= 500 or code in (401, 403):
            message = "Calendar availability could not be verified."
        return JSONResponse({"detail": message}, status_code=code, headers=headers)
    except HTTPException as exc:
        if owner_action is not None:
            raise
        return JSONResponse(
            {"detail": "Calendar availability could not be verified."},
            status_code=exc.status_code,
            headers=headers,
        )
    except (ValueError, OverflowError):
        return JSONResponse(
            {"detail": "Check the booking details and try again."}, status_code=422, headers=headers
        )


@router.post("/owner")
@limiter.limit("60/minute")
async def owner_booking(
    request: Request,
    response: Response,
    body: OwnerRequest,
    owner: str = Depends(hub_content_firebase),
):
    return await safe(BookingLinks().owner(owner, body), owner_action=body.action)


@router.get("/public")
@limiter.limit("30/minute")
@limiter.limit("90/minute", key_func=bucket)
async def booking_page(
    request: Request,
    response: Response,
    time_zone: str,
    month: str | None = None,
    receipt_only: bool = False,
):
    return await safe(
        guest(
            token(request),
            lambda links, capability: links.page(
                capability, time_zone, month, receipt_only=receipt_only
            ),
        )
    )


@router.post("/public")
@limiter.limit("20/minute")
@limiter.limit("60/minute", key_func=bucket)
async def booking_action(request: Request, response: Response):
    raw = bytearray()
    async for chunk in request.stream():
        if len(raw) + len(chunk) > 24000:
            raise HTTPException(413)
        raw.extend(chunk)
    try:
        body = PublicAction.model_validate_json(raw)
    except ValueError:
        raise HTTPException(422, "Check your booking details.") from None
    return await safe(guest(token(request), lambda links, capability: links.act(capability, body)))


@router.delete("/public")
@limiter.limit("20/minute")
@limiter.limit("60/minute", key_func=bucket)
async def release_booking(request: Request, response: Response):
    try:
        body = PublicAction(action="release", hold_id=request.headers.get("x-calendar-hold"))
    except ValueError:
        raise HTTPException(422, "Check your hold.") from None
    return await safe(guest(token(request), lambda links, capability: links.act(capability, body)))
