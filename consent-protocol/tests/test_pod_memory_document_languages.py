# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""A fact removed from ``memory.md`` stays removed in every spaced script."""

from __future__ import annotations

import unicodedata

import pytest

from hushh_mcp.services import pod_memory_document as doc

IDS = {"hushh_id": "hid-1", "owner_user_id": "owner-1"}
HEAD = "<!-- PAGE: memory -->\n"


def _fence(
    removed: str, *, kept: str = "", previous: dict | None = None
) -> doc.MemoryDeletionFence:
    before = {**(previous or {}), "markdown": f"{HEAD}{kept}\n{removed}\n"}
    return doc._compute_next_deletion_fence(
        **IDS, previous_record=before, next_markdown=f"{HEAD}{kept}\n"
    )


def _reload(fence: doc.MemoryDeletionFence) -> doc.MemoryDeletionFence:
    record = {
        "deletion_epoch": fence.epoch,
        "deletion_fence": [e.to_record() for e in fence.entries],
    }
    return doc._extract_fence_from_record(record, **IDS)


@pytest.mark.parametrize(
    ("removed", "said_again", "unrelated"),
    [
        ("- शहर: हैदराबाद", "मैं हैदराबाद में रहता हूँ", "मैं दिल्ली में रहता हूँ"),
        ("- मुझे मूंगफली से एलर्जी है", "मुझे मूंगफली से एलर्जी है, याद रखना", "मुझे आज काम से जल्दी जाना है"),
        ("- শহর: ঢাকা", "আমি ঢাকায় থাকি", "আমি কলকাতায় থাকি"),
        ("- আমার চিংড়ি মাছে অ্যালার্জি আছে", "চিংড়ি মাছে আমার অ্যালার্জি", "আমার একটি কাজ আছে"),
        ("- నగరం: హైదరాబాద్", "నేను హైదరాబాద్\u200cలో ఉంటాను", "నేను విజయవాడలో ఉంటాను"),
        ("- నాకు వేరుశెనగ అలెర్జీ ఉంది", "నాకు వేరుశెనగ అలెర్జీ", "నాకు ఒక పని ఉంది"),
        ("- Ciudad: Málaga", "Vivo en MÁLAGA", "Vivo en Sevilla"),
        ("- Город: Казань", "Мой город Казань", "Мой город Москва"),
        ("- City: Austin", "I moved to Austin", "I moved to Boston"),
    ],
)
def test_removed_fact_stays_hidden_and_unrelated_text_does_not(removed, said_again, unrelated):
    fence = _reload(_fence(removed))
    assert fence.matches_text(said_again)
    assert not fence.matches_text(unrelated)


def test_common_words_without_a_stopword_list_do_not_hide_other_messages():
    # Tamil has no list here, so two shared common words must not be enough.
    fence = _reload(_fence("- எனக்கு காலை உணவில் வேர்க்கடலை சாப்பிட்டால் ஒவ்வாமை வரும் என்று சொன்னேன்"))
    assert fence.matches_text("எனக்கு வேர்க்கடலை சாப்பிட்டால் ஒவ்வாமை வரும் காலை")
    assert not fence.matches_text("எனக்கு நாளை மழை வரும் என்று தோன்றுகிறது")


def test_composed_and_decomposed_text_match():
    fence = _fence("- Ciudad: Málaga")
    assert fence.matches_text(unicodedata.normalize("NFD", "Vivo en Málaga"))


def test_english_words_and_match_rule_are_unchanged():
    text = "Remember I'm allergic to peanuts_and 42 foods!"
    assert doc._words(text) == doc._TOKEN_RE.findall(text.lower())
    entry = _fence("- Allergic to peanuts and cashews").entries[0]
    assert entry.min_match == 0
    assert "min_match" not in entry.to_record()


def test_fingerprints_saved_before_this_rule_still_match():
    saved = {
        "epoch": 1,
        "tokens": [doc._hash_token("hid-1", t) for t in doc._TOKEN_RE.findall("favorito málaga")],
    }
    fence = doc._extract_fence_from_record({"deletion_epoch": 1, "deletion_fence": [saved]}, **IDS)
    assert fence.matches_text("Mi lugar favorito es Málaga")


@pytest.mark.parametrize("bad", [True, -1, 0, 9, "2"])
def test_a_bad_match_count_falls_back_to_the_english_rule(bad):
    entry = doc.DeletionFenceEntry.from_record({"epoch": 1, "tokens": ["a", "b"], "min_match": bad})
    assert entry is not None
    assert entry.needed == 2


def test_adding_the_fact_back_lifts_the_guard():
    first = _fence("- शहर: हैदराबाद")
    record = {
        "markdown": HEAD,
        "deletion_epoch": first.epoch,
        "deletion_fence": [e.to_record() for e in first.entries],
    }
    after = doc._compute_next_deletion_fence(
        **IDS, previous_record=record, next_markdown=f"{HEAD}- शहर: हैदराबाद\n"
    )
    assert not after.matches_text("मैं हैदराबाद में रहता हूँ")


def test_clearing_a_long_memory_keeps_every_removed_fact():
    lines = "\n".join(f"- Contact {i}: person{i}" for i in range(400))
    fence = doc._compute_next_deletion_fence(
        **IDS, previous_record={"markdown": HEAD + lines}, next_markdown=None
    )
    assert fence.matches_text("Call person0 today")
    assert fence.matches_text("Call person399 today")
