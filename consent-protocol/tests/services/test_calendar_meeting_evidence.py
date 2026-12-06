"""Meeting evidence: exact passages, exact references, and nothing reported that the notes did not say."""

from __future__ import annotations

import pytest

from hushh_mcp.services.calendar_meeting_evidence import (
    MAX_PASSAGE_CHARS,
    MAX_PASSAGES,
    MAX_TOTAL_CHARS,
    artifact_ref,
    bound_passages,
    check_items,
    occurrence_ref,
    passages_from_text,
)

NOTES = (
    "Attendees: Asha, Ben, Carla.\n\n"
    "Decision: we will ship the beta on 12 December. Ben owns the release checklist.\n\n"
    "Action: Asha to send the pricing draft to legal by Friday. Carla will book 2 rooms for the offsite."
)
ART = artifact_ref("default", "file-1")
OCC = occurrence_ref("owner", "default", "primary", "event-1")


def _by_id(passages):
    return {p["passage_id"]: p for p in passages}


def _item(passage, quote, **extra):
    return {
        "kind": "decision",
        "text": "Ship the beta",
        "passage_id": passage["passage_id"],
        "quote": quote,
        **extra,
    }


def test_passages_cut_on_paragraphs_and_their_offsets_point_at_the_exact_words():
    passages = passages_from_text(NOTES, ART)
    assert [p["passage_id"] for p in passages] == [f"{ART}.1", f"{ART}.2", f"{ART}.3"]
    for passage in passages:
        assert NOTES[passage["start"] : passage["end"]] == passage["text"]


def test_a_long_paragraph_is_split_on_sentences_and_never_exceeds_the_passage_size():
    sentence = "The team reviewed the migration plan in detail. "
    text = sentence * 40 + "x" * (MAX_PASSAGE_CHARS * 2)
    passages = passages_from_text(text, ART)
    assert len(passages) > 3
    assert all(0 < len(p["text"]) <= MAX_PASSAGE_CHARS for p in passages)
    for passage in passages:
        assert text[passage["start"] : passage["end"]] == passage["text"]
    assert len({p["passage_id"] for p in passages}) == len(passages)


def test_passages_are_bounded_in_count_and_total_size_and_say_when_text_was_left_out():
    many = passages_from_text(
        "\n\n".join(f"Point number {i} was discussed." for i in range(MAX_PASSAGES + 10)), ART
    )
    kept, truncated = bound_passages(many)
    assert len(kept) == MAX_PASSAGES and truncated is True
    big = passages_from_text("\n\n".join("y" * 500 for _ in range(30)), ART)
    kept, truncated = bound_passages(big)
    assert sum(len(p["text"]) for p in kept) <= MAX_TOTAL_CHARS and truncated is True
    assert bound_passages(passages_from_text("One short note.", ART)) == (
        passages_from_text("One short note.", ART),
        False,
    )


def test_references_are_stable_and_bound_to_the_owner_and_account():
    assert occurrence_ref("owner", "default", "primary", "event-1") == OCC
    assert OCC != occurrence_ref("other", "default", "primary", "event-1")
    assert OCC != occurrence_ref("owner", "work", "primary", "event-1")
    assert artifact_ref("default", "file-1") != artifact_ref("work", "file-1")


def test_an_item_that_quotes_its_passage_is_accepted_with_an_exact_reference():
    passages = _by_id(passages_from_text(NOTES, ART))
    second = passages[f"{ART}.2"]
    result = check_items(
        [
            _item(
                second,
                "ship the beta on 12 December",
                owner="Ben",
                due="12 December",
                text="Ship the beta on 12 December",
            )
        ],
        passages,
        occurrence=OCC,
    )
    assert result["rejected"] == []
    (item,) = result["accepted"]
    assert item["owner"] == "Ben" and item["due"] == "12 December"
    assert item["reference"] == {
        "occurrence_ref": OCC,
        "artifact_ref": ART,
        "passage_id": second["passage_id"],
        "start": second["start"],
        "end": second["end"],
    }
    assert NOTES[item["reference"]["start"] : item["reference"]["end"]] == second["text"]


@pytest.mark.parametrize(
    ("change", "reason"),
    [
        ({"kind": "promise"}, "unknown_kind"),
        ({"text": ""}, "text_missing_or_too_long"),
        ({"text": "x" * 301}, "text_missing_or_too_long"),
        ({"passage_id": "never-retrieved.9"}, "passage_not_retrieved"),
        ({"quote": "we will cancel the beta"}, "quote_not_in_passage"),
        ({"quote": "ship"}, "quote_not_in_passage"),
        ({"quote": None}, "quote_not_in_passage"),
        ({"owner": "Dmitri"}, "owner_not_in_passage"),
        ({"due": "next Tuesday"}, "due_not_in_passage"),
        ({"text": "Ship the beta on 15 December"}, "number_not_in_passage"),
        ({"due": 20261212}, "due_not_in_passage"),
    ],
)
def test_an_item_the_passage_does_not_support_is_refused_and_never_repaired(change, reason):
    passages = _by_id(passages_from_text(NOTES, ART))
    base = _item(passages[f"{ART}.2"], "ship the beta on 12 December", owner="Ben")
    result = check_items([{**base, **change}], passages, occurrence=OCC)
    assert result["accepted"] == [] and [r["reason"] for r in result["rejected"]] == [reason]


def test_matching_ignores_case_and_spacing_but_never_meaning():
    passages = _by_id(passages_from_text(NOTES, ART))
    third = passages[f"{ART}.3"]
    ok = check_items(
        [
            _item(
                third,
                "ASHA to   send the pricing draft",
                kind="action_item",
                owner="asha",
                due="friday",
                text="Send the pricing draft to legal",
            )
        ],
        passages,
        occurrence=OCC,
    )
    assert len(ok["accepted"]) == 1
    wrong_person = check_items(
        [_item(third, "Asha to send the pricing draft", kind="action_item", owner="Ben")],
        passages,
        occurrence=OCC,
    )
    assert wrong_person["rejected"][0]["reason"] == "owner_not_in_passage"


def test_a_missing_owner_stays_unassigned_and_duplicates_are_collapsed():
    passages = _by_id(passages_from_text(NOTES, ART))
    third = passages[f"{ART}.3"]
    item = _item(
        third, "Carla will book 2 rooms", kind="action_item", text="Book 2 rooms for the offsite"
    )
    result = check_items([item, dict(item)], passages, occurrence=OCC)
    assert len(result["accepted"]) == 1 and result["accepted"][0]["owner"] is None
    assert [r["reason"] for r in result["rejected"]] == ["duplicate"]


def test_garbage_input_is_refused_without_raising():
    passages = _by_id(passages_from_text(NOTES, ART))
    assert (
        check_items("not a list", passages, occurrence=OCC)["rejected"][0]["reason"]
        == "items_not_a_list"
    )
    mixed = check_items([None, 7, "x", {}], passages, occurrence=OCC)
    assert mixed["accepted"] == [] and len(mixed["rejected"]) == 4
    many = check_items([{}] * 40, passages, occurrence=OCC)
    assert many["checked"] == 30 and many["rejected"][-1]["reason"] == "too_many_items"
