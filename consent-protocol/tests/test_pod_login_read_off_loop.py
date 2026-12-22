"""A slow hub login lookup never holds the private agent's event loop."""

from __future__ import annotations

import ast
import asyncio
import threading
import time
from pathlib import Path
from typing import Any

import pytest

from hushh_mcp.services import pod_connector_credentials as creds
from hushh_mcp.services.pod_hub_client import PodHubClient

OWNER = "owner-synthetic"
ROOT = Path(__file__).resolve().parents[1]
LOOKUP_SECONDS = 0.4


@pytest.fixture
def slow_hub(monkeypatch: pytest.MonkeyPatch) -> list[str]:
    """A hosted agent that holds no login itself, with a hub that answers slowly."""
    monkeypatch.setattr(creds, "_hub_bridge_active", lambda: True)
    monkeypatch.setattr(creds, "_ACTIVE", {})
    monkeypatch.setattr(creds, "_LOAD_FAILED", False)
    calls: list[str] = []

    def broker(self: Any, *, service: str, action: str = "access_token", **_: Any) -> dict:
        calls.append(f"{service}:{action}")
        time.sleep(LOOKUP_SECONDS)
        return {
            "status": "connected",
            "credentialId": f"hub-{service}",
            "generation": 1,
            "accountSubject": "subject-synthetic",
            "grantedScopes": ["https://www.googleapis.com/auth/calendar.events"],
            "connectedAtMs": 1,
        }

    monkeypatch.setattr(PodHubClient, "broker_google_connector_token", broker)
    return calls


async def _longest_gap(work: Any) -> tuple[Any, float]:
    """The result of ``work`` and the longest the loop went without a turn meanwhile."""
    longest, last, done = 0.0, time.monotonic(), False

    async def tick() -> None:
        nonlocal longest, last
        while not done:
            await asyncio.sleep(0.01)
            now = time.monotonic()
            longest, last = max(longest, now - last), now

    ticker = asyncio.create_task(tick())
    await asyncio.sleep(0.02)
    result = await work
    await asyncio.sleep(0.02)
    done = True
    await ticker
    return result, longest


async def test_the_accounts_screen_keeps_the_loop_running(slow_hub, monkeypatch):
    from api.routes.one import pod_mail_accounts

    async def admitted(*_: Any, **__: Any) -> None:
        return None

    monkeypatch.setattr(pod_mail_accounts, "admit_owner_local", admitted)
    result, gap = await _longest_gap(
        pod_mail_accounts.account_inventory(
            consent_token="synthetic",  # noqa: S106 - not a credential
            connector_id="calendar",
        )
    )
    assert [row["custody"] for row in result["accounts"]] == ["hub"]
    assert slow_hub == ["calendar:grant"]
    assert gap < LOOKUP_SECONDS / 2


async def test_a_calendar_status_read_keeps_the_loop_running(slow_hub):
    from hushh_mcp.services.pod_google_connections import PodGoogleConnections

    status, gap = await _longest_gap(
        PodGoogleConnections(owner_user_id=OWNER).status(user_id=OWNER, service="calendar")
    )
    assert status["connected"] is True
    assert gap < LOOKUP_SECONDS / 2


async def test_every_read_still_asks_the_hub(slow_hub):
    """Moving the wait off the loop must not bring back a cached, revocable answer."""
    for _ in range(2):
        assert await creds.read_login(creds.active_connector_credential, "calendar")
    assert slow_hub == ["calendar:grant", "calendar:grant"]


async def test_an_agent_with_its_own_logins_reads_them_in_place(monkeypatch):
    monkeypatch.setattr(creds, "_hub_bridge_active", lambda: False)
    assert await creds.read_login(threading.get_ident) == threading.get_ident()


async def test_a_refused_lookup_reaches_the_caller(slow_hub, monkeypatch):
    monkeypatch.setattr(creds, "_LOAD_FAILED", True)
    with pytest.raises(creds.ConnectorCredentialsUnavailable):
        await creds.read_login(creds.active_connector_credential, "calendar")


def test_publishing_logins_never_edits_the_copy_a_reader_holds(monkeypatch):
    monkeypatch.setattr(creds, "_ACTIVE", {"gmail": object()})
    held = creds._ACTIVE
    creds._refresh_active(connector="gmail", credential=None)
    assert list(held) == ["gmail"] and not creds._ACTIVE
    creds.set_active_connector_credentials({})
    assert list(held) == ["gmail"]


#: Sync reads that can end in the blocking hub lookup.
_BLOCKING = {
    "active_connector_credential",
    "_brokered_additional_grant",
    "_brokered_gmail_accounts",
    "_owner_credential",
    "_hub_bridged_credential",
    "_fetch_connection_row",
    "modify_permission_granted",
    "current_calendar_mail_grant",
    "held_drive",
    "connected_drive_credentials",
    "current_binding",
    "require_binding",
}
#: These read only custom connectors or logins already held here, never the hub.
_LOCAL_ONLY = {
    ("pod_custody_mcp.py", "active_connector_credential"),
    ("pod_connector_connect.py", "active_connector_credential"),
}


def _blocking_calls(path: Path) -> list[str]:
    found: list[str] = []

    def walk(node: ast.AST, in_async: bool, awaited: bool) -> None:
        if isinstance(node, (ast.FunctionDef, ast.Lambda)):
            in_async = False
        elif isinstance(node, ast.AsyncFunctionDef):
            in_async = True
        elif isinstance(node, ast.Call) and in_async and not awaited:
            name = getattr(node.func, "attr", getattr(node.func, "id", ""))
            connections = "connections" in ast.unparse(node.func)
            if name in _BLOCKING or (name == "require_current" and connections):
                if (path.name, name) not in _LOCAL_ONLY:
                    found.append(f"{path.name}:{node.lineno}:{name}")
        for child in ast.iter_child_nodes(node):
            walk(child, in_async, isinstance(node, ast.Await))

    walk(ast.parse(path.read_text()), False, False)
    return found


def test_no_agent_code_calls_a_blocking_login_read_on_the_loop():
    paths = [
        *ROOT.glob("hushh_mcp/services/pod_*.py"),
        *ROOT.glob("hushh_mcp/one_adk/*.py"),
        *ROOT.glob("api/routes/one/pod_*.py"),
    ]
    assert len(paths) > 50
    assert [call for path in sorted(paths) for call in _blocking_calls(path)] == []
