"""Hub Calendar grants must produce the same capabilities on the serving Pod."""

import pytest

from api.routes.one.google import _normalize_calendar_scopes
from hushh_mcp.services.pod_connector_tokens import ConnectorTokenError, required_scopes

CALENDAR = "https://www.googleapis.com/auth/calendar"


@pytest.mark.parametrize(
    "suffixes, read, manage, list_calendars",
    [
        ((".events", ".events.freebusy"), True, True, False),
        ((".events.readonly", ".events.freebusy"), True, False, False),
        ((".events", ".freebusy"), True, True, False),
        ((".events.readonly", ".freebusy"), True, False, False),
        (("",), True, True, True),
        ((".readonly",), True, False, True),
        ((".calendarlist",), False, False, True),
        ((".events",), False, False, False),
        ((".events.freebusy",), False, False, False),
        ((), False, False, False),
    ],
)
def test_calendar_broker_capabilities(suffixes, read, manage, list_calendars):
    raw = [CALENDAR + suffix for suffix in suffixes]
    normalized = _normalize_calendar_scopes(raw)
    assert normalized == _normalize_calendar_scopes(raw + normalized)
    assert set(raw) <= set(normalized)
    for level, allowed in [
        ("read", read),
        ("manage", manage),
        ("read_calendar_list", list_calendars),
    ]:
        if allowed:
            assert required_scopes("calendar", level, tuple(normalized))
        else:
            with pytest.raises(ConnectorTokenError):
                required_scopes("calendar", level, tuple(normalized))


def test_standard_writable_grant_keeps_broker_digest_inputs_stable():
    scopes = [CALENDAR + ".events", CALENDAR + ".freebusy", "openid"]
    assert _normalize_calendar_scopes(scopes) == sorted(scopes)
