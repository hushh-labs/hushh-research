"""Public capability and Firebase owner Calendar booking endpoints."""

from hashlib import sha256

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.responses import JSONResponse

from api.middlewares.rate_limit import limiter
from hushh_mcp.services.calendar_booking_links import BookingLinks, OwnerRequest, PublicAction
from hushh_mcp.services.google_connection_contract import GoogleConnectionError
from hushh_mcp.services.owner_placement_guard import hub_content_firebase

router = APIRouter(prefix="/booking")


def token(request: Request):
    scheme, _, value = request.headers.get("authorization", "").partition(" ")
    if scheme != "Booking" or not 20 <= len(value) <= 2048:
        raise HTTPException(404, "Invalid booking link.")
    return value


def bucket(request: Request):
    return sha256(request.headers.get("authorization", "").encode()).hexdigest()


async def safe(call, *, public=True):
    headers = {"Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer"}
    try:
        return JSONResponse(await call, headers=headers)
    except GoogleConnectionError as exc:
        code = exc.status_code
        message = "This time or link is no longer available. Refresh and try again."
        if code >= 500 or code in (401, 403):
            message = "Calendar availability could not be verified."
        if not public and exc.reason_code in {
            "calendar_permission_required",
            "account_cap_exceeded",
        }:
            message = str(exc)
        return JSONResponse({"detail": message}, status_code=code, headers=headers)
    except HTTPException as exc:
        if not public:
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
    return await safe(BookingLinks().owner(owner, body), public=False)


@router.get("/public")
@limiter.limit("30/minute")
@limiter.limit("90/minute", key_func=bucket)
async def booking_page(
    request: Request, response: Response, time_zone: str, month: str | None = None
):
    return await safe(BookingLinks().page(token(request), time_zone, month))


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
    return await safe(BookingLinks().act(token(request), body))


@router.delete("/public")
@limiter.limit("20/minute")
@limiter.limit("60/minute", key_func=bucket)
async def release_booking(request: Request, response: Response):
    try:
        body = PublicAction(action="release", hold_id=request.headers.get("x-calendar-hold"))
    except ValueError:
        raise HTTPException(422, "Check your hold.") from None
    return await safe(BookingLinks().act(token(request), body))
