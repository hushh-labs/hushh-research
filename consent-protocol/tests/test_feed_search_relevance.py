# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Regression tests for Feed search human-facing label matching and word-prefix boundaries."""

from __future__ import annotations

from hushh_mcp.services.feed_activity_policy import EVENTS
from hushh_mcp.services.feed_search_contract import event_search_terms, scope_label_sql, terms_sql
from hushh_mcp.services.feed_search_query import search_sql


def test_event_search_terms_never_leak_internal_lifecycle_tokens() -> None:
    for event_type in (
        "location_share_created",
        "calendar_event_created",
        "mail_information_request_detected",
        "direct_message_received",
        "calendar_reconnect_required",
        "funding_transfer_status",
        "document_share_outcome",
    ):
        words = " ".join(event_search_terms(event_type, EVENTS[event_type])).lower().split()
        for internal in ("created", "detected", "received", "required", "status", "outcome"):
            assert internal not in words, (
                f"{event_type} leaked internal token {internal!r}: {words}"
            )


def test_location_and_consent_events_expose_visible_copy_terms() -> None:
    created_terms = [
        t.lower()
        for t in event_search_terms("location_share_created", EVENTS["location_share_created"])
    ]
    assert "location shared" in created_terms
    assert all(not word.startswith("crea") for term in created_terms for word in term.split())

    expired_terms = [
        t.lower()
        for t in event_search_terms("location_share_expired", EVENTS["location_share_expired"])
    ]
    assert "location expired" in expired_terms

    consent_terms = [
        t.lower() for t in event_search_terms("consent_granted", EVENTS["consent_granted"])
    ]
    assert "sharing started" in consent_terms
    assert "shared" in consent_terms


def test_search_sql_excludes_raw_event_type_and_uses_word_prefix_and_scope_labels() -> None:
    sql = search_sql("WHERE f.user_id = :user_id")
    assert "replace(m.event_type,'_',' ')" not in sql
    assert "strpos(words,term)=0" not in sql
    assert "left(word,length(term))=term" in sql
    assert "emergency alert sos ended" in sql
    assert "emergency alert sos" in sql
    assert scope_label_sql("m") in sql
    assert "'Cards'" in scope_label_sql("m")
    assert "'KYC'" in scope_label_sql("m")
    assert "'Drive'" in scope_label_sql("m")


def test_terms_sql_covers_every_authored_event() -> None:
    sql = terms_sql("m")
    assert "WHEN m.event_type='location_share_created'" in sql
    assert "WHEN m.event_type='document_share_payment_confirmed'" in sql
    assert "'receipt'" in sql
    assert "'created'" not in sql
