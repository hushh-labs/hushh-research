"""Feed plan P2 fixtures: taste learning, context relevance, and weekly seller digest."""

from datetime import datetime, timedelta, timezone

from hushh_mcp.services.feed_attention_policy import (
    AttentionConfig,
    AttentionEvent,
    AttentionFeedback,
    build_seller_digest,
    context_rank,
    select_attention,
)

CONFIG = AttentionConfig()


def _event(identity="case-1", **values):
    now = values.pop("now", datetime(2026, 12, 22, 9, 0, tzinfo=timezone.utc))
    fields = dict(
        intent="update",
        object_id="obj-" + identity,
        actors=("person-1",),
        subagent="finance",
        actionability="inform",
        urgency_deadline=None,
        materiality="outcome",
        session_id="session-" + identity,
        dedupe_key=identity,
        receipt_id="receipt-" + identity,
        expires_at=None,
        sensitivity="private",
        source_id=identity,
        source_version="v1",
        occurred_at=now,
        state="active",
        destination="/one/finance?id=" + identity,
        verified=True,
        current=True,
        delegated=True,
        confirmed=True,
        category="finance",
        person_key="person-1",
    )
    return AttentionEvent(**(fields | values))


def test_context_relevance_boosts_morning_calendar_and_evening_finance_within_tier():
    morning = datetime(2026, 12, 22, 8, 30, tzinfo=timezone.utc)
    evening = datetime(2026, 12, 22, 20, 0, tzinfo=timezone.utc)
    assert context_rank("calendar", morning) == 0 and context_rank("finance", morning) == 1
    assert context_rank("finance", evening) == 0 and context_rank("calendar", evening) == 1

    cal_morning = _event("cal", subagent="calendar", category="calendar", now=morning)
    fin_morning = _event("fin", subagent="finance", category="finance", now=morning)
    m_res = select_attention([fin_morning, cal_morning], [], morning, CONFIG)
    assert m_res.visible[0].latest.subagent == "calendar"

    cal_evening = _event("cal", subagent="calendar", category="calendar", now=evening)
    fin_evening = _event("fin", subagent="finance", category="finance", now=evening)
    e_res = select_attention([cal_evening, fin_evening], [], evening, CONFIG)
    assert e_res.visible[0].latest.subagent == "finance"


def test_taste_penalty_deprioritizes_previously_dismissed_case_on_resurface():
    now = datetime(2026, 12, 22, 14, 0, tzinfo=timezone.utc)
    a = _event("a", subagent="finance", category="finance", source_version="v2", now=now)
    b = _event("b", subagent="finance", category="finance", source_version="v1", now=now)
    first_a = select_attention([a], [], now, CONFIG).visible[0]
    # Dismissed on older v1; now resurfaced on v2, so it stays visible but ranks below fresh b.
    history = [AttentionFeedback("dismiss", first_a.id, "older-version")]
    ranked = select_attention([a, b], history, now, CONFIG)
    assert [c.latest.source_id for c in ranked.visible] == ["b", "a"]


def test_weekly_seller_digest_aggregates_paid_earnings_and_omits_zero_state():
    now = datetime(2026, 12, 22, 12, 0, tzinfo=timezone.utc)
    assert build_seller_digest([], now) is None

    unpaid = _event(
        "unpaid",
        state="processing",
        category="drive",
        proof={"price_cents": 1000},
        now=now - timedelta(days=1),
    )
    assert build_seller_digest([unpaid], now) is None

    paid_rows = [
        _event(
            f"paid-{n}",
            state="paid",
            category="drive",
            person_key=f"buyer-{n}",
            proof={"owner_earning_cents": 911},
            now=now - timedelta(days=n),
        )
        for n in range(1, 4)
    ]
    old_paid = _event(
        "paid-old",
        state="paid",
        category="memory",
        person_key="buyer-old",
        proof={"owner_earning_cents": 500},
        now=now - timedelta(days=14),
    )
    digest = build_seller_digest([*paid_rows, old_paid], now)
    assert digest == {
        "subscriber_count": 3,
        "earned_cents": 2733,
        "scopes": ["drive"],
        "window_days": 7,
    }
