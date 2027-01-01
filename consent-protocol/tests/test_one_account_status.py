"""One knows which accounts are missing, says so once, and shows the Connect card."""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from ag_ui.core import EventType
from google.genai import types

from hushh_mcp.one_adk import agent_tree, connector_chat_tools, workspace_toolsets
from hushh_mcp.one_adk.account_status import account_status_instruction, where_to_start
from hushh_mcp.one_adk.workspace_toolsets import (
    STATE_CONNECTED_WORKSPACE_PROVIDERS as CONNECTED,
)
from hushh_mcp.one_adk.workspace_toolsets import (
    STATE_MISSING_WORKSPACE_PROVIDERS,
    settle_pod_workspace_providers,
)
from hushh_mcp.one_adk.workspace_toolsets import (
    STATE_MISSING_WORKSPACE_PROVIDERS as MISSING,
)
from tests.test_one_follow_up_suggestions import _run_turn, _text

NO_BANK = {
    "screen_state": {
        "plaid_connected": False,
        "plaid_institution_count": 0,
        "plaid_status_authoritative": True,
    }
}
WHY = "With Gmail connected I can find what needs a reply today."


def test_connected_and_missing_accounts_are_named_from_the_check_already_made() -> None:
    text = account_status_instruction(
        {CONNECTED: ["drive"], MISSING: ["gmail", "calendar"], "hussh:voice_context": NO_BANK}
    )

    assert "Connected: Google Drive." in text
    assert (
        "Not connected right now: Gmail (provider 'gmail'), Google Calendar "
        "(provider 'calendar'), bank accounts (provider 'plaid')." in text
    )


@pytest.mark.parametrize(
    "state",
    [
        {},
        {CONNECTED: ["gmail"]},
        {CONNECTED: ["gmail"], MISSING: []},
        # A bank the app only thinks is missing is not a verified fact.
        {
            CONNECTED: ["gmail"],
            "hussh:voice_context": {
                "screen_state": {"plaid_connected": False, "plaid_institution_count": 0}
            },
        },
    ],
)
def test_an_account_nobody_checked_is_never_called_missing(state) -> None:
    assert account_status_instruction(state) == ""


async def test_an_app_that_could_not_be_checked_is_in_neither_list(monkeypatch) -> None:
    async def check(domain, _state):
        return {"gmail": True, "calendar": False}.get(domain)

    monkeypatch.setattr(workspace_toolsets, "pod_mode", lambda: True)
    monkeypatch.setattr(workspace_toolsets, "personal_sandbox_workspace_runtime", lambda: True)
    monkeypatch.setattr(workspace_toolsets, "one_calendar_enabled", lambda: True)
    monkeypatch.setattr(workspace_toolsets, "one_mail_enabled", lambda: True)
    monkeypatch.setattr(workspace_toolsets, "_pod_provider_connected", check)
    context = SimpleNamespace(state={})

    await settle_pod_workspace_providers(context)

    assert context.state[CONNECTED] == ["gmail"]
    assert context.state[MISSING] == ["calendar"]


async def test_contacts_is_not_offered_where_it_cannot_be_connected(monkeypatch) -> None:
    """Google Contacts runs only in the owner's own cloud, so a Connect button would dead end."""
    monkeypatch.setattr(workspace_toolsets, "owner_cloud_agent", lambda: False)

    assert await workspace_toolsets._pod_provider_connected("contacts", {}) is None


async def test_a_login_store_that_cannot_be_read_is_not_a_missing_account(monkeypatch) -> None:
    from hushh_mcp.services import pod_connector_credentials as credentials

    def unreadable():
        raise RuntimeError("log unreadable")

    monkeypatch.setattr(credentials, "connector_states", unreadable)

    assert await workspace_toolsets._pod_provider_connected("gmail", {}) is None


def _instruction(surface: str, missing: tuple[str, ...] = ("gmail",)) -> str:
    context = SimpleNamespace(
        state={
            "temp:one_execution_surface": surface,
            "hussh:user_id": "owner",
            CONNECTED: [],
            MISSING: list(missing),
        },
        invocation_id="inv",
    )
    return "".join(
        part or "" for part in agent_tree._compose_one_instruction_parts(context, split_clock=True)
    )


def test_typed_chat_is_told_and_voice_is_not() -> None:
    assert "Not connected right now: Gmail" in _instruction("typed_chat")
    assert "Asked how to help" in _instruction("typed_chat")
    assert "Not connected right now" not in _instruction("voice")
    assert "Asked how to help" not in _instruction("voice")


def test_the_help_guide_travels_only_when_it_is_asked_for() -> None:
    from hushh_mcp.one_adk.skill_toolset import load_one_domain_skills

    skills = {skill.name: skill.instructions for skill in load_one_domain_skills()}
    guide = skills["how-to-help"]
    everyday, everything = guide.split('## "Show everything you can do"')
    assert "Never list features" in everyday
    # The full list is one tap away, and only there.
    assert "12 Dashboard areas" in everything
    # A list of what One can do offers a missing account as a choice and opens no card.
    assert "next steps line" in everything and "Never the connect line" in everything
    assert not any("12 Dashboard areas" in text for name, text in skills.items() if text != guide)
    sent = _instruction("typed_chat")
    assert "read_my_day." in sent and "load skill 'how-to-help'" in sent
    assert "never list features" not in sent.lower()


def test_an_owner_with_no_calendar_or_mail_is_helped_without_an_extra_step() -> None:
    everyone = ("gmail", "calendar", "drive", "contacts")
    sent = _instruction("typed_chat", everyone)
    assert "read_my_day" not in sent
    # Either one is a day to read.
    for connected in ("gmail", "calendar"):
        missing = tuple(name for name in everyone if name != connected)
        assert "read_my_day." in _instruction("typed_chat", missing)
    assert "never list features" in sent
    # Only these owners carry the short guide, so its size is held here.
    state = {CONNECTED: [], MISSING: list(everyone)}
    assert len(account_status_instruction(state) + where_to_start(state)) < 1_200


def _connect(provider: str) -> types.Part:
    return types.Part(
        function_call=types.FunctionCall(name="manage_connector", args={"provider": provider})
    )


@pytest.fixture
def connector(monkeypatch):
    """The real tool, with only the account lookup standing in."""
    status = {"status": "connect_required", "connected": False}
    monkeypatch.setattr(connector_chat_tools, "pod_mode", lambda: False)
    monkeypatch.setattr(
        connector_chat_tools, "validate_first_party_owner_token", AsyncMock(return_value=True)
    )
    monkeypatch.setattr(
        "hushh_mcp.one_adk.workspace_mcp_tools.discover_workspace_tools",
        AsyncMock(side_effect=lambda provider, _ctx: {**status, "provider": provider}),
    )
    original = connector_chat_tools.manage_connector

    async def admitted(provider, tool_context, **kwargs):
        tool_context.state["hussh:consent_token"] = "tok"  # noqa: S105 - stand-in
        tool_context.state["hussh:user_id"] = "owner"
        tool_context.state[connector_chat_tools.WORKSPACE_CHAT_ADMISSION_STATE] = True
        return await original(provider, tool_context, **kwargs)

    admitted.__name__ = "manage_connector"
    return SimpleNamespace(call=admitted, status=status)


def _context(*parts: types.Part, call_id: str = "c0") -> SimpleNamespace:
    from google.adk.events import Event

    for index, part in enumerate(p for p in parts if p.function_call):
        part.function_call.id = f"c{index}"
    event = Event(
        invocation_id="inv", author="one", content=types.Content(role="model", parts=list(parts))
    )
    return SimpleNamespace(
        user_id="owner",
        invocation_id="inv",
        function_call_id=call_id,
        session=SimpleNamespace(events=[event]),
        actions=SimpleNamespace(skip_summarization=None),
        state={"temp:one_execution_surface": "typed_chat"},
    )


async def test_same_turn_connect_retry_keeps_one_live_and_restored_action(connector) -> None:
    """A retry must not grant a second connect action or hide a different provider."""
    from hushh_mcp.one_adk.history_projection import _safe_workspace_connector_setup_descriptor
    from hushh_mcp.one_adk.native_chat_output import project_post_tool_a2ui_surfaces

    context = _context(_connect("calendar"))
    first = await connector.call("calendar", context)
    second = await connector.call("calendar", context)
    other = await connector.call("gmail", context)
    connector.status.update(status="permission_required")
    changed = await connector.call("calendar", context)
    again = await connector.call("calendar", _context(_connect("calendar")))
    for payload, expected in [
        (first, True),
        (second, False),
        (other, True),
        (changed, True),
        (again, True),
    ]:
        assert bool(project_post_tool_a2ui_surfaces("manage_connector", payload)) is expected
        part = types.Part(
            function_response=types.FunctionResponse(name="manage_connector", response=payload)
        )
        assert bool(_safe_workspace_connector_setup_descriptor(None, [part])) is expected


@pytest.mark.parametrize("providers", [("gmail",), ("gmail", "calendar")])
async def test_the_connect_card_ends_the_answer_it_belongs_to(connector, providers) -> None:
    parts = [types.Part(text=WHY), *map(_connect, providers)]
    context = _context(*parts)

    result = await connector.call(providers[0], context)

    assert result["status"] == "connect_required"
    assert context.actions.skip_summarization is True


@pytest.mark.parametrize(
    ("parts", "status"),
    [
        # Nothing was said, so a card alone would be a silent turn.
        ([_connect("gmail")], {}),
        # Another tool still has a result to be told.
        (
            [
                types.Part(text=WHY),
                _connect("gmail"),
                types.Part(function_call=types.FunctionCall(name="list_tasks", args={})),
            ],
            {},
        ),
        # The account turned out to be connected, so One must carry on with the request.
        ([types.Part(text=WHY), _connect("gmail")], {"status": "ok", "connected": True}),
        ([types.Part(text=WHY), _connect("gmail")], {"status": "unavailable"}),
    ],
)
async def test_otherwise_one_still_reads_the_result(connector, parts, status) -> None:
    connector.status.update(status)
    context = _context(*parts)

    await connector.call("gmail", context)

    assert context.actions.skip_summarization is None


@pytest.mark.parametrize(
    "parts",
    [
        [types.Part(text=WHY), _connect("gmail"), _connect("calendar")],
        [types.Part(text=f"{WHY}\n\n[[connect: gmail | calendar]]")],
    ],
    ids=["the model's own calls", "the closing line"],
)
async def test_a_whole_turn_needs_one_model_call(connector, monkeypatch, parts) -> None:
    monkeypatch.setattr(connector_chat_tools, "manage_connector", connector.call)

    model, events, _ = await _run_turn(
        [parts], state={STATE_MISSING_WORKSPACE_PROVIDERS: ["calendar", "gmail"]}
    )

    assert model.calls == 1
    assert _text(events) == WHY
    opened = [event.tool_call_name for event in events if event.type == EventType.TOOL_CALL_START]
    assert opened == ["manage_connector", "manage_connector"]


async def test_when_the_card_cannot_open_one_is_asked_again_and_says_so(
    connector, monkeypatch
) -> None:
    monkeypatch.setattr(connector_chat_tools, "manage_connector", connector.call)
    connector.status.update({"status": "unavailable"})

    model, events, _ = await _run_turn(
        [
            [types.Part(text=f"{WHY}\n\n[[connect: gmail]]")],
            [types.Part(text="I could not open the Gmail card right now.")],
        ],
        state={STATE_MISSING_WORKSPACE_PROVIDERS: ["gmail"]},
    )

    assert model.calls == 2
    assert _text(events).endswith("I could not open the Gmail card right now.")
    assert str(events[-1].type).endswith("RUN_FINISHED")
