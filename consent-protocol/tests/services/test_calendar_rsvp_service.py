"""Calendar-only confirmation cannot consume Mail review authority."""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime, timedelta

import pytest

from hushh_mcp.services.google_connection_service import GoogleConnectionError
from tests.services.test_calendar_attendance_service import _service


def _review(service, calendar, *, review_kind="rsvp"):
    calendar.event["attendees"][1]["responseStatus"] = "needsAction"
    return asyncio.run(
        service.review(
            user_id="owner",
            event_id="event/id",
            response_status="declined",
            time_zone="UTC",
            review_kind=review_kind,
        )
    )


def test_calendar_only_confirmation_cannot_consume_a_mail_review(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    service, calendar, _, mail = _service(monkeypatch)
    review = asyncio.run(
        service.review(
            user_id="owner",
            event_id="event/id",
            response_status="declined",
            send_message=True,
            message="I cannot attend.",
            time_zone="UTC",
        )
    )

    with pytest.raises(GoogleConnectionError):
        asyncio.run(
            service.confirm_rsvp(
                user_id="owner",
                review_id=review["review_id"],
                review_token=review["review_token"],
            )
        )

    assert not any(request.get("method") == "PATCH" for request in calendar.requests)
    assert mail.sends == []


def test_calendar_only_confirmation_binds_account_and_claims_once(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    service, calendar, _, mail = _service(monkeypatch)
    review = _review(service, calendar)
    calendar.connections.account_id = "different-account"
    with pytest.raises(GoogleConnectionError):
        asyncio.run(
            service.confirm_rsvp(
                user_id="owner",
                review_id=review["review_id"],
                review_token=review["review_token"],
            )
        )
    calendar.connections.account_id = "default"

    result = asyncio.run(
        service.confirm_rsvp(
            user_id="owner",
            review_id=review["review_id"],
            review_token=review["review_token"],
        )
    )
    assert result["calendar"] == "declined"
    assert result["email"] == "not_sent"
    assert len([request for request in calendar.requests if request.get("method") == "PATCH"]) == 1
    assert mail.sends == []


@pytest.mark.parametrize(
    ("source", "destination"),
    [
        ("workspace", "rsvp"),
        ("legacy_owner", "rsvp"),
        ("rsvp", "workspace"),
        ("legacy_owner", "workspace"),
        ("workspace", "legacy_owner"),
        ("rsvp", "legacy_owner"),
    ],
)
def test_attendance_review_cannot_cross_authority_routes(
    monkeypatch: pytest.MonkeyPatch, source: str, destination: str
) -> None:
    service, calendar, db, mail = _service(monkeypatch)
    review = _review(service, calendar, review_kind=source)
    with pytest.raises(GoogleConnectionError) as caught:
        if destination == "rsvp":
            asyncio.run(
                service.confirm_rsvp(
                    user_id="owner",
                    review_id=review["review_id"],
                    review_token=review["review_token"],
                )
            )
        else:
            asyncio.run(
                service.confirm(
                    user_id="owner",
                    review_id=review["review_id"],
                    review_token=review["review_token"],
                    review_kind=destination,
                )
            )
    assert caught.value.status_code == 403
    assert db.rows[review["review_id"]]["state"] == "prepared"
    assert not any(request.get("method") == "PATCH" for request in calendar.requests)
    assert mail.sends == []


@pytest.mark.parametrize("review_kind", ["rsvp", "workspace"])
def test_direct_calendar_review_rejects_replay_and_changed_grant(
    monkeypatch: pytest.MonkeyPatch, review_kind: str
) -> None:
    service, calendar, _, mail = _service(monkeypatch)
    review = _review(service, calendar, review_kind=review_kind)
    confirm = service.confirm_rsvp if review_kind == "rsvp" else service.confirm
    kwargs = {
        "user_id": "owner",
        "review_id": review["review_id"],
        "review_token": review["review_token"],
    }
    if review_kind == "workspace":
        kwargs["review_kind"] = "workspace"
    result = asyncio.run(confirm(**kwargs))
    assert result["calendar"] == "declined"
    with pytest.raises(GoogleConnectionError) as caught:
        asyncio.run(confirm(**kwargs))
    assert caught.value.status_code == 409
    assert caught.value.reason_code == "calendar_confirmation_replayed"
    calendar.connections.binding = ("owner", "calendar", "revoked-grant")
    with pytest.raises(GoogleConnectionError) as revoked:
        asyncio.run(confirm(**kwargs))
    assert revoked.value.status_code == 409
    assert len([request for request in calendar.requests if request.get("method") == "PATCH"]) == 1
    assert mail.sends == []


@pytest.mark.parametrize("review_kind", ["rsvp", "workspace"])
def test_direct_calendar_review_rejects_read_only_grant_before_claim(
    monkeypatch: pytest.MonkeyPatch, review_kind: str
) -> None:
    service, calendar, db, mail = _service(monkeypatch)
    review = _review(service, calendar, review_kind=review_kind)
    calendar.allow_manage = False
    confirm = service.confirm_rsvp if review_kind == "rsvp" else service.confirm
    kwargs = {
        "user_id": "owner",
        "review_id": review["review_id"],
        "review_token": review["review_token"],
    }
    if review_kind == "workspace":
        kwargs["review_kind"] = "workspace"
    with pytest.raises(GoogleConnectionError) as caught:
        asyncio.run(confirm(**kwargs))
    assert caught.value.status_code == 403
    assert db.rows[review["review_id"]]["state"] == "prepared"
    assert not any(request.get("method") == "PATCH" for request in calendar.requests)
    assert mail.sends == []


def test_calendar_only_review_rejects_wrong_owner_tampering_and_expiry(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    service, calendar, db, mail = _service(monkeypatch)
    review = _review(service, calendar)
    kwargs = {"review_id": review["review_id"], "review_token": review["review_token"]}
    with pytest.raises(GoogleConnectionError) as wrong_owner:
        asyncio.run(service.confirm_rsvp(user_id="other-owner", **kwargs))
    assert wrong_owner.value.status_code == 403
    with pytest.raises(GoogleConnectionError):
        asyncio.run(
            service.confirm_rsvp(
                user_id="owner", **{**kwargs, "review_token": review["review_token"] + "x"}
            )
        )
    plan = service._open(review["review_token"], "calendar-review-v1")
    plan["expires"] = (datetime.now(UTC) - timedelta(seconds=1)).timestamp()
    with pytest.raises(GoogleConnectionError):
        asyncio.run(
            service.confirm_rsvp(
                user_id="owner",
                **{**kwargs, "review_token": service._seal(plan, "calendar-review-v1")},
            )
        )
    assert db.rows[review["review_id"]]["state"] == "prepared"
    assert not any(request.get("method") == "PATCH" for request in calendar.requests)
    assert mail.sends == []


@pytest.mark.parametrize("review_kind", ["rsvp", "workspace", "legacy_owner"])
@pytest.mark.parametrize("status", ["accepted", "declined"])
async def test_final_invitation_cannot_prepare_another_direct_response(
    monkeypatch, review_kind, status
):
    service, calendar, db, mail = _service(monkeypatch)
    calendar.event["attendees"][1]["responseStatus"] = status
    with pytest.raises(GoogleConnectionError) as caught:
        await service.review(
            user_id="owner", event_id="event/id", review_kind=review_kind, allow_change=True
        )

    assert caught.value.reason_code == "calendar_invitation_already_responded"
    assert not db.rows
    assert not any(request.get("method") == "PATCH" for request in calendar.requests)
    assert not mail.sends


def test_confirm_rechecks_final_invitation_before_provider_write(monkeypatch):
    service, calendar, _, mail = _service(monkeypatch)
    review = _review(service, calendar)
    # A still-valid review prepared by an older release cannot bypass the new rule.
    plan = service._open(review["review_token"], "calendar-review-v1")
    review["review_token"] = service._seal({**plan, "allow_change": True}, "calendar-review-v1")
    calendar.event["attendees"][1]["responseStatus"] = "accepted"

    result = asyncio.run(
        service.confirm_rsvp(
            user_id="owner",
            review_id=review["review_id"],
            review_token=review["review_token"],
        )
    )

    assert result["calendar"] == "failed"
    assert result["calendar_error"] == "You already responded to this invitation."
    assert not any(request.get("method") == "PATCH" for request in calendar.requests)
    assert not mail.sends


@pytest.mark.parametrize("verified", [True, False])
async def test_maybe_requires_provider_attendee_confirmation(monkeypatch, verified):
    from api.routes.one.calendar_workspace_models import CalendarRsvpReview

    service, calendar, _, mail = _service(monkeypatch)
    calendar.event["attendees"][1]["responseStatus"] = "needsAction"
    request = CalendarRsvpReview(event_id="event/id", response_status="tentative")
    review = await service.review(
        user_id="owner",
        review_kind="rsvp",
        **request.model_dump(exclude={"account_id"}, exclude_none=True),
    )
    assert review["response_status"] == "tentative"
    assert not any(call["method"] == "PATCH" for call in calendar.requests)
    provider = calendar._request

    async def patch(**kwargs):
        event = await provider(**kwargs)
        if kwargs["method"] == "PATCH" and not verified:
            event["attendees"][1]["responseStatus"] = "needsAction"
        return event

    monkeypatch.setattr(calendar, "_request", patch)
    result = await service.confirm_rsvp(
        user_id="owner", review_id=review["review_id"], review_token=review["review_token"]
    )
    assert result["calendar"] == ("tentative" if verified else "unknown")
    assert result["email"] == "not_sent" and not mail.sends


async def test_two_reviews_of_maybe_can_only_finalize_once(monkeypatch):
    service, calendar, db, mail = _service(monkeypatch)
    calendar.event["attendees"][1]["responseStatus"] = "tentative"
    params = dict(user_id="owner", event_id="event/id", review_kind="rsvp", allow_change=True)
    with pytest.raises(GoogleConnectionError) as denied:
        await service.review(**params, response_status="tentative")
    assert denied.value.status_code == 409 and not db.rows
    first = await service.review(**params, response_status="declined")
    second = await service.review(**params, response_status="declined")

    async def confirm(review):
        return await service.confirm_rsvp(
            user_id="owner", review_id=review["review_id"], review_token=review["review_token"]
        )

    assert (await confirm(first))["calendar"] == "declined"
    assert (await confirm(second))["calendar"] == "failed"
    assert len([r for r in calendar.requests if r["method"] == "PATCH"]) == 1
    assert not mail.sends
