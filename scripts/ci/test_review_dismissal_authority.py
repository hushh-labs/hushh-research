# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Offline regression checks for author dismissal of a protected review."""

import pytest

from review_dismissal_authority import check_review_dismissals

HEAD, OLD = "a" * 40, "b" * 40
EDITORS = {"owner", "second", "author"}


def review(identity=1, login="Owner", state="DISMISSED", second=1, commit=OLD):
    return {
        "id": identity, "user": {"login": login}, "state": state, "commit_id": commit,
        "submitted_at": f"2026-12-25T14:41:{second:02d}Z",
    }


def dismissal(identity=1, actor="AUTHOR", state="changes_requested", second=7):
    return {
        "event": "review_dismissed", "actor": {"login": actor},
        "dismissed_review": {"review_id": identity, "state": state},
        "created_at": f"2026-12-25T14:41:{second:02d}Z",
    }


def check(events, reviews, membership=EDITORS.__contains__):
    return check_review_dismissals(
        author="Author", head=HEAD, events=events, reviews=reviews, is_authority=membership,
    )


def test_unrelated_activity_neither_requires_membership_nor_grants_exemptions():
    assert check([{"event": "labeled"}], [review(state="APPROVED")], pytest.fail) == set()
    assert check([dismissal(state="approved")], [review()], pytest.fail) == set()
    assert check([dismissal(actor="second")], [review()], pytest.fail) == set()
    assert check([dismissal()], [review(login="outsider")]) == set()
    assert check([dismissal(actor="outsider")], [review(login="outsider")]) == set()


def test_only_exact_editor_self_withdrawal_is_exempt():
    assert check(
        [dismissal(2, actor="owner"), dismissal(1, actor="owner", state="approved")],
        [review(1), review(2, commit=HEAD)],
    ) == {2}


@pytest.mark.parametrize("commit", [HEAD, OLD])
def test_author_dismissal_blocks_even_after_head_change(commit):
    with pytest.raises(ValueError, match="#11902.*CHANGES_REQUESTED"):
        check([dismissal()], [review(commit=commit)])


@pytest.mark.parametrize("login", ["OWNER", "Second"])
def test_independent_newer_current_approval_resolves_dismissal(login):
    assert check(
        [dismissal()],
        [review(2, login, "APPROVED", 8, HEAD), review(), review(3, login, "COMMENTED", 9)],
    ) == {1}


@pytest.mark.parametrize("candidate", [
    review(2, "author", "APPROVED", 8, HEAD),
    review(2, "outsider", "APPROVED", 8, HEAD),
    review(2, "owner", "APPROVED", 8, OLD),
    review(2, "owner", "APPROVED", 6, HEAD),
    review(2, "owner", "APPROVED", 7, HEAD),
    review(2, "owner", "COMMENTED", 8, HEAD),
    review(2, "owner", "PENDING", 8, HEAD),
])
def test_ineffective_approval_cannot_clear_block(candidate):
    with pytest.raises(ValueError, match="#11902.*independent"):
        check([dismissal()], [review(), candidate])


def test_superseded_or_withdrawn_approval_cannot_clear_block():
    approved = review(2, "second", "APPROVED", 8, HEAD)
    for second in (8, 9):
        with pytest.raises(ValueError, match="#11902.*independent"):
            check([dismissal()], [review(), review(3, "second", "CHANGES_REQUESTED", second), approved])
    with pytest.raises(ValueError, match="#11902.*independent"):
        check([dismissal(), dismissal(2, "second", "approved", 9)],
              [review(), review(2, "second", "DISMISSED", 8, HEAD)])


def test_approval_must_follow_last_author_dismissal_regardless_of_input_order():
    events = [dismissal(2, second=10), dismissal(1)]
    rows = [review(1), review(2, "second")]
    with pytest.raises(ValueError, match="#11902.*independent"):
        check(events, [*rows, review(3, "owner", "APPROVED", 9, HEAD)])
    assert check(events, [*rows, review(3, "owner", "APPROVED", 11, HEAD)]) == {1, 2}


@pytest.mark.parametrize(("events", "reviews"), [
    (None, []), ([], None), ([{}], []), ([], [None]),
    ([], [review()]), ([dismissal()], []), ([dismissal(2)], [review()]),
    ([dismissal(True)], [review()]), ([dismissal()], [review(True)]),
    ([dismissal()], [review(), review()]), ([dismissal(), dismissal()], [review()]),
    ([dismissal()], [review(state="APPROVED")]),
    ([dismissal(state=None)], [review()]), ([dismissal(state="dismissed")], [review()]),
    ([dismissal(actor="ghost")], [review()]),
    ([dismissal(actor=None)], [review()]), ([dismissal() | {"actor": None}], [review()]),
    ([dismissal()], [review(login="")]), ([dismissal()], [review(state="UNKNOWN")]),
    ([dismissal(second=0)], [review()]), ([dismissal() | {"created_at": None}], [review()]),
    ([dismissal()], [review(), review(2, "second", "APPROVED", 60, HEAD)]),
    ([dismissal()], [review(), review(2, "second", "APPROVED", 8, None)]),
])
def test_ambiguous_or_missing_evidence_fails_closed(events, reviews):
    with pytest.raises(ValueError, match="#11902"):
        check(events, reviews)


def test_unknown_authority_is_not_a_negative_membership_result():
    with pytest.raises(ValueError, match="#11902.*membership"):
        check([dismissal()], [review()], lambda login: None)
