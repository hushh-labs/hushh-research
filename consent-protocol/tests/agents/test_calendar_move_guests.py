"""Moving an event never asks again about the people who are already on it."""

from unittest.mock import AsyncMock

import pytest

from tests.agents.test_calendar_guest_review import CARD, chat  # noqa: F401
from tests.agents.test_calendar_participants import plan, reschedule  # noqa: F401

ARI, SAM, BO = "ari@example.com", "sam@elsewhere.example", "bo@studio.example"


@pytest.fixture
def move(chat, reschedule):  # noqa: F811
    """One event with three guests, two of whom Calendar knows by name."""
    guests = [
        {"email": "Ari@Example.com", "display_name": "Ari Vale"},
        {"email": SAM, "display_name": "Sam Oak"},
        {"email": BO, "display_name": None},
    ]
    chat.service.get_event = AsyncMock(return_value={"event": {"attendees": guests}})
    return reschedule


@pytest.mark.parametrize("surface", ["typed_chat", "voice"])
@pytest.mark.parametrize(
    "listed",
    [
        {"attendees": [" ARI@example.com ", f"Sam <{SAM}>", BO]},
        {"attendees": ["Ari Vale", "Sam Oak", BO]},
        {"add_attendees": [ARI, SAM]},
        {"attendee_names": ["Ari Vale", "Sam Oak"]},
    ],
)
async def test_a_move_that_repeats_the_guests_changes_only_the_time(chat, move, surface, listed):  # noqa: F811
    chat.state["temp:one_execution_surface"] = surface
    result = await move("move it to 6", **listed)
    assert result["status"] == "confirmation_required"
    # Nobody is added or removed. A whole list, when it is passed on, is the same three people.
    assert plan(chat) in ({}, {"attendees": [ARI, SAM, BO]})


@pytest.mark.parametrize(
    "listed",
    [
        {"add_attendees": [ARI], "attendee_names": ["Cy"]},
        {"add_attendees": ["Sam Oak"], "attendee_names": ["Cy", "Ari Vale"]},
        {"attendees": [ARI, SAM, BO, "Cy"]},
    ],
)
async def test_adding_one_person_while_moving_adds_only_them(chat, move, listed):  # noqa: F811
    result = await move("move it to 6 and add Cy", operation="add", **listed)
    assert result["status"] == "confirmation_required"
    assert plan(chat) == {"add_attendees": ["cy@example.com"]}


async def test_only_the_new_guest_is_asked_about(chat, move):  # noqa: F811
    result = await move(
        "move it to 6 and add Drew",
        operation="add",
        add_attendees=[ARI, SAM],
        attendee_names=["Drew"],
    )
    assert result["status"] == "input_required"
    waiting = [p["name"] for p in result["people"] if p["status"] != "matched_unique"]
    assert waiting == ["Drew"]
    chat.service.propose.assert_not_awaited()


async def test_an_address_the_owner_never_gave_is_still_asked_about(chat, move):  # noqa: F811
    result = await move(
        "move it to 6 and add Drew", operation="add", add_attendees=[ARI, "drew@elsewhere.example"]
    )
    assert result["reason_code"] == "calendar_guest_address_unconfirmed"
    assert "d…" in result["message"] and CARD not in chat.state


async def test_an_event_that_cannot_be_read_vouches_for_nobody(chat, move):  # noqa: F811
    chat.service.get_event = AsyncMock(side_effect=RuntimeError)
    result = await move(
        "move it to 6 and add Cy", operation="add", add_attendees=[SAM], attendee_names=["Cy"]
    )
    assert result["reason_code"] == "calendar_guest_address_unconfirmed"


async def test_a_move_that_names_nobody_reads_no_guests(chat, move):  # noqa: F811
    assert (await move("move it to 6"))["status"] == "confirmation_required"
    chat.service.get_event.assert_not_awaited()
