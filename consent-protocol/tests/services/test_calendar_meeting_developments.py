"""Meeting developments: a finding is kept only when the notes support it and it is the viewer's own."""

import pytest

from hushh_mcp.services.calendar_meeting_developments import (
    DevelopmentsUnavailable,
    Occurrence,
    compose_developments,
    concise,
    names_viewer,
    reset_developments_answers,
    viewer_names,
)
from hushh_mcp.services.calendar_meeting_evidence import passages_from_text

TODAY_NOTES = (
    "The sign-in test passed. The pilot can start.\n\n"
    "Sharuk Khan will send customer invites by Friday.\n\n"
    "Priya to confirm the venue."
)
MONDAY_NOTES = (
    "The sign-in test is still failing.\n\nSharuk Khan will send customer invites by Friday."
)


def _occurrence(date, text, artifact):
    return Occurrence(
        date=date,
        occurrence_ref=f"occ-{date}",
        artifact_ref=artifact,
        revision="7:2026-11-25T09:00:00Z",
        passages=passages_from_text(text, artifact),
    )


CURRENT = _occurrence("2026-11-25", TODAY_NOTES, "art1")
MONDAY = _occurrence("2026-11-23", MONDAY_NOTES, "art0")
NAMES = viewer_names("sharuk@example.com", "Sharuk Khan", ["Priya Rao"])


@pytest.fixture(autouse=True)
def _fresh_answers():
    reset_developments_answers()
    yield
    reset_developments_answers()


def _runner(payload):
    async def run(_prompt):
        return payload

    return run


async def _compose(payload, *, known=(), names=NAMES, earlier=(MONDAY,)):
    # Each call here asks the model afresh with its own canned answer; remembering is tested on its own.
    reset_developments_answers()
    return await compose_developments(
        owner_id="owner-1",
        operation_id="op",
        series_ref="series-1",
        names=list(names),
        current=CURRENT,
        earlier=list(earlier),
        known=list(known),
        runner=_runner(payload),
    )


def test_the_viewer_is_only_named_by_verified_facts_and_a_shared_given_name_is_not_enough():
    assert "Sharuk Khan" in NAMES and "Sharuk" in NAMES and "sharuk@example.com" in NAMES
    clash = viewer_names("sam@example.com", "Sam Lee", ["Sam Ortiz"])
    assert "Sam" not in clash and "Sam Lee" in clash
    assert names_viewer("Sharuk Khan will send", NAMES)
    assert not names_viewer("Sharukh Khan will send", NAMES)  # a similar name is not the viewer
    assert not names_viewer("Priya to confirm", NAMES)


async def test_a_followup_needs_the_viewer_named_in_its_passage_and_keeps_its_source():
    mine = {
        "text": "Send customer invites by Friday",
        "passage_id": "art1.2",
        "quote": "Sharuk Khan will send customer invites by Friday.",
        "owner_quote": "Sharuk Khan",
        "due_quote": "by Friday",
    }
    someone_else = {
        "text": "Confirm the venue",
        "passage_id": "art1.3",
        "quote": "Priya to confirm the venue.",
        "owner_quote": "Priya",
    }
    attendance_only = {**mine, "text": "Send customer invites", "owner_quote": "Sharuk"}
    result = await _compose({"followups": [mine, someone_else]})
    assert [item["text"] for item in result["followups"]] == ["Send customer invites by Friday"]
    item = result["followups"][0]
    assert item["due_wording"] == "by Friday" and item["known"] is False
    assert item["source"]["occurrence_ref"] == "occ-2026-11-25"
    assert item["source"]["revision"] == "7:2026-11-25T09:00:00Z"
    assert (
        item["source"]["passage_id"] == "art1.2" and item["source"]["start"] < item["source"]["end"]
    )
    # "Sharuk" alone is the viewer's given name and nobody else's here, so it verifies too.
    assert (await _compose({"followups": [attendance_only]}))["followups"]
    # Without verified names nothing can belong to the viewer.
    assert (await _compose({"followups": [mine]}, names=[]))["followups"] == []


async def test_a_restated_obligation_reuses_its_identity_and_an_unknown_one_is_refused():
    restated = {
        "text": "Send customer invites by Friday",
        "passage_id": "art1.2",
        "quote": "Sharuk Khan will send customer invites by Friday.",
        "owner_quote": "Sharuk Khan",
        "known_ref": "task-77",
    }
    known = [{"ref": "task-77", "text": "Send customer invites by Friday"}]
    linked = await _compose({"followups": [restated]}, known=known)
    assert linked["followups"][0]["ref"] == "task-77" and linked["followups"][0]["known"] is True
    assert (await _compose({"followups": [{**restated, "known_ref": "task-99"}]}, known=known))[
        "followups"
    ] == []
    first = await _compose({"followups": [{**restated, "known_ref": None}]})
    again = await _compose({"followups": [{**restated, "known_ref": None}]})
    assert first["followups"][0]["ref"] == again["followups"][0]["ref"]  # deterministic identity


async def test_nothing_invented_survives_a_made_up_quote_owner_deadline_or_number():
    bad = [
        {
            "text": "Send invites",
            "passage_id": "art1.2",
            "quote": "Sharuk will email everyone tomorrow.",
            "owner_quote": "Sharuk Khan",
        },
        {
            "text": "Send invites by Monday",
            "passage_id": "art1.2",
            "quote": "Sharuk Khan will send customer invites by Friday.",
            "owner_quote": "Sharuk Khan",
            "due_quote": "by Monday",
        },
        {
            "text": "Send 40 invites",
            "passage_id": "art1.2",
            "quote": "Sharuk Khan will send customer invites by Friday.",
            "owner_quote": "Sharuk Khan",
        },
        {
            "text": "Send invites",
            "passage_id": "art9.9",
            "quote": "Sharuk Khan",
            "owner_quote": "Sharuk Khan",
        },
    ]
    assert (await _compose({"followups": bad}))["followups"] == []


async def test_a_change_must_cite_both_occurrences_and_the_lead_its_own_passage():
    change = {
        "text": "The sign-in test now passes",
        "passage_id": "art1.1",
        "quote": "The sign-in test passed.",
        "previous_passage_id": "art0.1",
        "previous_quote": "The sign-in test is still failing.",
    }
    uncited = {**change, "previous_passage_id": None, "previous_quote": None}
    wrong_side = {**change, "previous_quote": "The pilot can start."}
    lead = {"text": "The pilot can start", "passage_id": "art1.1", "quote": "The pilot can start."}
    result = await _compose({"lead": lead, "changes": [change, uncited, wrong_side]})
    assert [item["text"] for item in result["changes"]] == ["The sign-in test now passes"]
    assert result["changes"][0]["earlier"]["source"]["date"] == "2026-11-23"
    assert result["lead"]["source"]["revision"] == "7:2026-11-25T09:00:00Z"
    # Only the occurrences supplied can be compared.
    assert (await _compose({"changes": [change]}, earlier=()))["changes"] == []


async def test_no_notes_means_no_call_and_a_model_failure_is_explicit():
    empty = Occurrence(date="2026-11-25", occurrence_ref="o", artifact_ref="a", passages=[])
    result = await compose_developments(
        owner_id="o",
        operation_id="x",
        series_ref="s",
        names=NAMES,
        current=empty,
        earlier=[],
        known=[],
        runner=_runner({}),
    )
    assert result["model_ran"] is False and result["followups"] == []

    async def broken(_prompt):
        raise RuntimeError("down")

    with pytest.raises(DevelopmentsUnavailable):
        await compose_developments(
            owner_id="o",
            operation_id="x",
            series_ref="s",
            names=NAMES,
            current=CURRENT,
            earlier=[],
            known=[],
            runner=broken,
        )


def test_a_summary_is_whole_sentences_that_fit_and_never_a_cut_word():
    assert concise("The pilot can start.") == "The pilot can start."
    long_tail = "The sign-in test passed. " + "Then a very long account follows. " * 12
    assert concise(long_tail) == "The sign-in test passed. Then a very long account follows."[
        :60
    ] or concise(long_tail).startswith("The sign-in test passed.")
    assert len(concise(long_tail) or "") <= 180
    assert concise("x" * 400) is None  # no sentence fits, so nothing is shown rather than a cut one


async def test_a_long_lead_is_shown_as_its_leading_sentences_and_stays_grounded():
    long_lead = {
        "text": "The sign-in test passed. " + "The pilot can start once everyone is ready. " * 10,
        "passage_id": CURRENT.passages[0]["passage_id"],
        "quote": "The sign-in test passed.",
    }
    result = await _compose({"lead": long_lead})
    assert result["lead"] is not None and len(result["lead"]["text"]) <= 180
    assert result["lead"]["text"].startswith("The sign-in test passed.")


async def test_an_unchanged_occurrence_is_not_read_by_the_model_again():
    calls = []

    async def counting(_prompt):
        calls.append(1)
        return {
            "lead": {
                "text": "The pilot can start.",
                "passage_id": CURRENT.passages[0]["passage_id"],
                "quote": "The pilot can start",
            }
        }

    async def ask(owner="owner-1", earlier=(MONDAY,)):
        return await compose_developments(
            owner_id=owner,
            operation_id="op",
            series_ref="series-1",
            names=list(NAMES),
            current=CURRENT,
            earlier=list(earlier),
            known=[],
            runner=counting,
        )

    first = await ask()
    again = await ask()
    assert len(calls) == 1 and first["model_ran"] is True and again["model_ran"] is False
    assert again["lead"] == first["lead"]  # checked again from the same notes, not trusted blindly
    # A different owner, or different notes to compare with, is a different question.
    await ask(owner="owner-2")
    await ask(earlier=())
    assert len(calls) == 3
