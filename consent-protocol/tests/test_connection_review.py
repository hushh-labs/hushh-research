"""A fresh review does not reuse any previous person reference."""

import pytest

from api.routes.one import connections

PERSON = {"displayName": "Menasri Vale", "userId": "synthetic", "relationship": "none"}


@pytest.mark.parametrize(
    "items,more",
    [
        ([], False),
        ([PERSON, PERSON], False),
        ([PERSON], True),
        ([{**PERSON, "relationship": "pending_outgoing"}], False),
        ([{**PERSON, "displayName": "Menasri Valeo"}], False),
        ([{**PERSON, "userId": "owner"}], False),
    ],
)
def test_review_requires_one_exact_available_match(items, more):
    page = {"items": items, "hasMore": more}
    assert connections._fresh_review("owner", "a" * 64, "Menasri Vale", page) is None


def test_review_seals_only_a_new_owner_and_chat_bound_choice(monkeypatch):
    from hushh_mcp.services import connect_person_ref

    seen = {}
    monkeypatch.setattr(
        connect_person_ref, "seal_connect_person", lambda **kw: seen.update(kw) or "fresh"
    )
    review = connections._fresh_review(
        "owner", "a" * 64, "Menasri Vale", {"items": [PERSON], "hasMore": False}
    )
    assert review == {"name": "Menasri Vale", "relationship": "none", "personRef": "fresh"}
    assert seen["owner"] == "owner" and seen["chat"] == "a" * 64 and seen["target"] == "synthetic"
