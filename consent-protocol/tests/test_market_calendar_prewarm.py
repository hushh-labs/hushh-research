"""The market calendar is built in the idle standby, not on a finance turn.

Live Dev 2026-12-21: the first ``us_market_session_window`` call on a fresh
agent imported ``exchange_calendars`` and built the XNYS calendar on the event
loop inside a finance turn, freezing the pod for 2.8 s. The library reuses the
built calendar, so building it once while the spare is idle removes that freeze.
"""

import sys
from datetime import datetime
from zoneinfo import ZoneInfo

from hushh_mcp.services import market_refresh_policy
from hushh_mcp.services.agent_sandbox import virgin_standby


def test_the_prewarm_builds_the_calendar_later_turns_reuse() -> None:
    import exchange_calendars

    market_refresh_policy.prewarm_market_calendar()

    assert "exchange_calendars" in sys.modules
    assert exchange_calendars.get_calendar("XNYS") is exchange_calendars.get_calendar("XNYS")
    window = market_refresh_policy.us_market_session_window(
        datetime(2026, 12, 21, 12, 0, tzinfo=ZoneInfo("America/New_York"))
    )
    assert window is not None and window[0] < window[1]


def test_the_standby_warmup_builds_the_calendar(monkeypatch) -> None:
    calls: list[str] = []
    monkeypatch.setattr(
        market_refresh_policy, "prewarm_market_calendar", lambda: calls.append("xnys")
    )

    virgin_standby._prewarm_market_calendar()

    assert calls == ["xnys"]


def test_a_failed_calendar_warmup_never_stops_the_standby(monkeypatch, caplog) -> None:
    def broken() -> None:
        raise RuntimeError("calendar data missing")

    monkeypatch.setattr(market_refresh_policy, "prewarm_market_calendar", broken)

    virgin_standby._prewarm_market_calendar()

    assert "market_calendar_prewarm_failed error=RuntimeError" in caplog.text
