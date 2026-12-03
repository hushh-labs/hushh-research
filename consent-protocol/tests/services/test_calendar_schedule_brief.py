"""The Schedule brief: the model chooses and words, code owns every fact and every check."""

from datetime import UTC, datetime

import pytest

from hushh_mcp.services.calendar_schedule_brief import (
    BriefFacts,
    BriefUnavailable,
    PrepNotes,
    compose_brief,
    task_deadline,
    usable_slots,
)

NOW = datetime(2026, 12, 3, 8, 0, tzinfo=UTC)
ZONE = "Asia/Kolkata"


def _slot(ref, start, end):
    return {"slot_ref": ref, "start_at": start, "end_at": end}


def _facts(**over):
    base = {
        "date": "2026-12-03",
        "time_zone": ZONE,
        "meetings": [
            {"ref": "m1", "title": "Client review", "phase": "upcoming"},
            {"ref": "m2", "title": "Supplier call", "phase": "upcoming"},
            {"ref": "m3", "title": "Weekly sync", "phase": "upcoming"},
        ],
        "overlaps": [["m1", "m2"]],
        "tasks": [
            {
                "ref": "t1",
                "title": "Send the pilot invites",
                "due_date": "2026-12-03",
                "slots": [
                    _slot("s1", "2026-12-03T09:00:00Z", "2026-12-03T09:30:00Z"),
                    # 18:00 UTC is 23:30 IST: still on the due day, but it ends after midnight IST.
                    _slot("s2", "2026-12-03T18:15:00Z", "2026-12-03T18:45:00Z"),
                ],
            }
        ],
        "prep_sources": [],
    }
    return BriefFacts.model_validate({**base, **over})


def _runner(items):
    async def run(_prompt):
        return {"items": items}

    return run


async def test_a_task_due_by_date_is_on_time_through_that_whole_local_day():
    assert task_deadline("2026-12-03", None, ZONE) == datetime(2026, 12, 3, 18, 30, tzinfo=UTC)
    assert task_deadline("2026-12-03", "11:00", ZONE) == datetime(2026, 12, 3, 5, 30, tzinfo=UTC)
    facts = _facts()
    kept = usable_slots(facts.tasks[0], ZONE, NOW)
    # s2 ends 00:15 IST on the 4th, after the day-long deadline; s1 ends in time.
    assert [slot.slot_ref for slot in kept] == ["s1"]
    timed = facts.tasks[0].model_copy(update={"due_time": "14:00"})
    assert usable_slots(timed, ZONE, NOW) == []


async def test_a_slot_that_is_past_or_not_one_booking_unit_is_never_offered():
    task = _facts(
        tasks=[
            {
                "ref": "t1",
                "title": "Send the pilot invites",
                "due_date": "2026-12-03",
                "slots": [
                    _slot("past", "2026-12-03T07:00:00Z", "2026-12-03T07:30:00Z"),
                    _slot("long", "2026-12-03T09:00:00Z", "2026-12-03T10:00:00Z"),
                ],
            }
        ]
    ).tasks[0]
    assert usable_slots(task, ZONE, NOW) == []


async def test_only_grounded_suggestions_survive_and_unknown_names_are_dropped():
    items = [
        {
            "kind": "focus",
            "headline": "Protect time for the invites",
            "task_ref": "t1",
            "slot_ref": "s1",
        },
        {"kind": "overlap", "headline": "Decide which call to keep", "meeting_refs": ["m1", "m2"]},
        # Not an overlap the day has, and a task that was not supplied.
        {
            "kind": "prep",
            "headline": "Prepare",
            "meeting_refs": ["m3"],
            "passage_id": "p.9",
            "quote": "made up",
        },
    ]
    result = await compose_brief(
        _facts(), [], owner_id="o", operation_id="x", now=NOW, runner=_runner(items)
    )
    assert [item["kind"] for item in result["items"]] == ["focus", "overlap"]
    assert result["items"][0]["slot"] == {
        "start_at": "2026-12-03T09:00:00Z",
        "end_at": "2026-12-03T09:30:00Z",
    }
    assert result["model_ran"] is True

    invented = [
        {"kind": "focus", "headline": "Work on it", "task_ref": "ghost", "slot_ref": "s1"},
        {
            "kind": "focus",
            "headline": "Work on it",
            "task_ref": "t1",
            "slot_ref": "s2",
        },  # beyond the deadline
        {"kind": "overlap", "headline": "Clash", "meeting_refs": ["m1", "m3"]},  # not overlapping
    ]
    result = await compose_brief(
        _facts(), [], owner_id="o", operation_id="x", now=NOW, runner=_runner(invented)
    )
    assert result["items"] == []


async def test_a_number_the_facts_do_not_contain_is_refused():
    items = [
        {
            "kind": "focus",
            "headline": "Finish the 2 invites at 3pm",
            "task_ref": "t1",
            "slot_ref": "s1",
        },
        {
            "kind": "overlap",
            "headline": "Client review and Supplier call clash",
            "meeting_refs": ["m1", "m2"],
        },
    ]
    result = await compose_brief(
        _facts(), [], owner_id="o", operation_id="x", now=NOW, runner=_runner(items)
    )
    assert [item["kind"] for item in result["items"]] == ["overlap"]


async def test_prep_needs_the_exact_passage_and_a_verbatim_quote():
    prep = [
        PrepNotes(
            meeting_ref="m3",
            source_date="2026-12-02",
            passages=[
                {"passage_id": "a.1", "text": "The sign-in test passed. The pilot can start."}
            ],
        )
    ]
    good = {
        "kind": "prep",
        "headline": "Be ready to start the pilot",
        "detail": "Yesterday's notes say it can begin.",
        "meeting_refs": ["m3"],
        "passage_id": "a.1",
        "quote": "The pilot can start.",
    }
    result = await compose_brief(
        _facts(), prep, owner_id="o", operation_id="x", now=NOW, runner=_runner([good])
    )
    assert (
        result["items"][0]["source_date"] == "2026-12-02"
        and result["items"][0]["quote"] == "The pilot can start."
    )
    paraphrase = {**good, "quote": "The pilot should begin soon."}
    result = await compose_brief(
        _facts(), prep, owner_id="o", operation_id="x", now=NOW, runner=_runner([paraphrase])
    )
    assert result["items"] == []


async def test_no_model_call_when_nothing_could_support_a_suggestion_and_failure_is_explicit():
    called = []

    async def spy(prompt):
        called.append(prompt)
        return {"items": []}

    quiet = _facts(overlaps=[], tasks=[])
    assert (await compose_brief(quiet, [], owner_id="o", operation_id="x", now=NOW, runner=spy))[
        "model_ran"
    ] is False
    assert called == []

    async def broken(_prompt):
        raise RuntimeError("model down")

    with pytest.raises(BriefUnavailable):
        await compose_brief(_facts(), [], owner_id="o", operation_id="x", now=NOW, runner=broken)
