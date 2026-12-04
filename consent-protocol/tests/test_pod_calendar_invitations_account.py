"""A private agent's own Calendar login must name its account, or Invitations never loads.

``invitation_snapshot`` (and the reply path) refuse to read without the connected Google address,
because an invitation is only the owner's when the owner is on its attendee list. The shared hub's
connection service always returns that address. The pod's ``PodGoogleConnections.status`` did not,
so every private-hosted owner saw "Reconnect Calendar to verify your account." even though the
login was healthy. The earlier door and service tests stubbed ``status`` and could not see it.

These tests run the real pod connection class and the real snapshot code together.
"""

from __future__ import annotations

from types import SimpleNamespace

import pytest

from hushh_mcp.services import pod_connector_credentials as store
from hushh_mcp.services.calendar_invitations import invitation_snapshot
from hushh_mcp.services.google_connection_service import GoogleConnectionError
from hushh_mcp.services.pod_google_connections import PodGoogleConnections

OWNER = "ha1_invitations_owner"
EMAIL = "owner@example.com"
SCOPE = "https://www.googleapis.com/auth/calendar.readonly"


def _login(
    *, email: str = EMAIL, status: str = store.STATUS_CONNECTED
) -> store.ConnectorCredential:
    return store.ConnectorCredential(
        credential_id="calendar-login",
        connector_id="calendar",
        provider="google",
        account_subject="google-subject",
        granted_scopes=(SCOPE,),
        client_profile="hussh_web",
        client_id="client",
        generation=1,
        status=status,
        connected_at_ms=1,
        issued_at_ms=1,
        account_email=email,
    )


@pytest.fixture(autouse=True)
def _held(monkeypatch):
    monkeypatch.setenv("HUSSH_ID", OWNER)
    store.set_active_connector_credentials({})
    yield
    store.set_active_connector_credentials({})


def _hold(credential: store.ConnectorCredential) -> None:
    store.set_active_connector_credentials({"calendar": credential})


def _invitation() -> dict:
    return {
        "id": "invite-1",
        "etag": '"v1"',
        "title": "Design review",
        "status": "confirmed",
        "ical_uid": "invite-1",
        "organizer": {"email": "maya@example.com"},
        "start": {"dateTime": "2030-10-14T10:00:00Z"},
        "end": {"dateTime": "2030-10-14T10:45:00Z"},
        "attendees": [{"email": EMAIL, "response_status": "needsAction", "self": True}],
    }


def _schedule(connections: PodGoogleConnections) -> SimpleNamespace:
    async def list_events(**_):
        return {"events": [_invitation()]}

    async def check(*_):
        return None

    async def binding(_user):
        return ("binding",)

    async def calendars(_user, *, binding=None):
        return [
            {
                "id": "primary",
                "primary": True,
                "name": "Owner",
                "access_role": "owner",
                "time_zone": "UTC",
            }
        ]

    return SimpleNamespace(
        calendar=SimpleNamespace(
            connections=connections, list_events=list_events, _check_read_binding=check
        ),
        _read_binding=binding,
        _included_calendars=calendars,
    )


async def test_the_pod_login_names_its_google_account():
    _hold(_login())

    status = await PodGoogleConnections(owner_user_id=OWNER).status(
        user_id=OWNER, service="calendar"
    )

    assert status["connected"] is True
    assert status["google_email"] == EMAIL


async def test_invitations_load_on_the_pod_login_with_no_stubbed_status():
    _hold(_login())

    snapshot = await invitation_snapshot(
        _schedule(PodGoogleConnections(owner_user_id=OWNER)),
        user_id=OWNER,
        start_at="2030-10-01T00:00:00Z",
        end_at="2030-11-01T00:00:00Z",
        time_zone="UTC",
    )

    assert snapshot["account_email"] == EMAIL
    assert [event["id"] for event in snapshot["events"]] == ["invite-1"]
    assert snapshot["pending_count"] == 1


async def test_a_login_that_never_recorded_its_address_still_asks_to_reconnect():
    """Negative control: an unknown account is never guessed, so nothing is read for it."""
    _hold(_login(email=""))

    with pytest.raises(GoogleConnectionError) as refused:
        await invitation_snapshot(
            _schedule(PodGoogleConnections(owner_user_id=OWNER)),
            user_id=OWNER,
            start_at="2030-10-01T00:00:00Z",
            end_at="2030-11-01T00:00:00Z",
            time_zone="UTC",
        )

    assert refused.value.status_code == 401
    assert str(refused.value) == "Reconnect Calendar to verify your account."


async def test_a_login_that_needs_reauth_never_names_an_account():
    _hold(_login(status=store.STATUS_NEEDS_REAUTH))

    status = await PodGoogleConnections(owner_user_id=OWNER).status(
        user_id=OWNER, service="calendar"
    )

    assert status["connected"] is False
    assert not status.get("google_email")
