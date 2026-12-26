"""What One sends the model on a first typed message, and how many characters it may cost.

Every character here is read again on every model step, so a tool description or rule that
grows makes each reply slower. Raise a limit only with a measured reason.
"""

from __future__ import annotations

import json
from collections.abc import AsyncGenerator
from typing import Any

import pytest
from google.adk.models.base_llm import BaseLlm
from google.adk.models.llm_request import LlmRequest
from google.adk.models.llm_response import LlmResponse
from google.adk.runners import Runner
from google.adk.sessions import InMemorySessionService
from google.genai import types

from hushh_mcp.one_adk.agent_tree import build_one_text_agent
from hushh_mcp.one_adk.prompt_kernel import FIRST_CHAT_QUESTION, STATE_FIRST_CHAT_QUESTION
from hushh_mcp.one_adk.tool_scoping import lean_declaration
from hushh_mcp.runtime_settings import pod_mode

ACCOUNTS = ("calendar", "gmail", "drive")
POD = {
    "HUSSH_POD_MODE": "1",
    "HUSSH_SANDBOX_PROFILE": "virgin_pool_v1",
    "HUSSH_LEASE_ID": "lease",
    "HUSSH_ID": "owner",
}


@pytest.fixture(params=["shared", "pod"], autouse=True)
def runtime(request, monkeypatch) -> str:
    """Live chats run in a private pod, which builds One from a different tool list."""
    for name, value in POD.items():
        if request.param == "pod":
            monkeypatch.setenv(name, value)
        else:
            monkeypatch.delenv(name, raising=False)
    return request.param


class _Capture(BaseLlm):
    requests: list[Any] = []

    async def generate_content_async(
        self, llm_request: LlmRequest, stream: bool = False
    ) -> AsyncGenerator[LlmResponse, None]:
        del stream
        self.requests.append(llm_request)
        yield LlmResponse(content=types.Content(role="model", parts=[types.Part(text="Hi.")]))


async def _first_request(connected: tuple[str, ...], naming=False) -> LlmRequest:
    model = _Capture(model="gemini-helium")
    sessions = InMemorySessionService()
    await sessions.create_session(app_name="one", user_id="owner", session_id="chat")
    agent = build_one_text_agent(
        model=model,
        include_client_receipt_tools=False,
        allow_workspace_tools=not pod_mode(),
        allow_private_mcp=pod_mode(),
    )
    async with Runner(app_name="one", agent=agent, session_service=sessions) as runner:
        async for _ in runner.run_async(
            user_id="owner",
            session_id="chat",
            new_message=types.Content(role="user", parts=[types.Part(text="hi")]),
            state_delta={
                STATE_FIRST_CHAT_QUESTION: naming,
                "hussh:user_id": "owner",
                "temp:one_execution_surface": "typed_chat",
                "temp:hussh:connected_workspace_providers": list(connected),
                "temp:hussh:missing_workspace_providers": [
                    name for name in ACCOUNTS if name not in connected
                ],
            },
        ):
            pass
    assert len(model.requests) == 1
    return model.requests[0]


def _tools(request: LlmRequest) -> dict[str, str]:
    return {
        item.name: json.dumps(
            item.model_dump(exclude_none=True, mode="json"), separators=(",", ":")
        )
        for tool in request.config.tools or []
        for item in tool.function_declarations or []
    }


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("connected", "rules", "schemas"), [(ACCOUNTS, 26_600, 34_500), ((), 26_000, 22_000)]
)
@pytest.mark.parametrize("naming", [False, True])
async def test_the_first_message_stays_inside_its_budget(connected, rules, schemas, naming):
    request = await _first_request(connected, naming)
    assert (FIRST_CHAT_QUESTION in str(request.config.system_instruction)) is naming
    declared = _tools(request)

    assert len(str(request.config.system_instruction)) <= rules
    assert sum(map(len, declared.values())) <= schemas


@pytest.mark.asyncio
async def test_one_step_needs_no_tool_lookup_for_what_it_is_told_to_do():
    """Each of these is named by a rule in the first message, so it must already be there."""
    declared = _tools(await _first_request(("calendar",)))

    assert {
        "manage_connector",
        "calendar_events",
        "calendar_free_slots",
        "propose_calendar_event",
        "propose_information_request",
    } <= declared.keys()


@pytest.mark.asyncio
async def test_connecting_with_someone_new_goes_to_the_tool_that_shows_their_card():
    """Without this line One asked the consent specialist, and no Send request card appeared."""
    description = json.loads(_tools(await _first_request(ACCOUNTS))["list_my_connections"])[
        "description"
    ]
    said = " ".join(description.split())

    assert "connect with someone new also starts here, never with ask_consent_agent" in said
    assert "Send request appears" in said
    assert "Connect with X first" in said and "request_connection=true" in said


def _declaration(schema: dict[str, Any], name: str = "calendar_events") -> Any:
    return types.FunctionDeclaration(name=name, description="d", parameters_json_schema=schema)


def test_a_lean_schema_keeps_every_field_and_rule():
    lean = lean_declaration(
        _declaration(
            {
                "type": "object",
                "title": "calendar_eventsParams",
                "properties": {
                    "title": {"type": "string", "title": "Title", "maxLength": 80},
                    "zone": {
                        "anyOf": [{"type": "string"}, {"type": "null"}],
                        "default": None,
                        "title": "Zone",
                    },
                    "size": {"type": "string", "enum": ["title", "short"], "title": "Size"},
                },
                "required": ["title"],
            }
        )
    ).parameters_json_schema

    # A field that is itself called title stays; only the generated labels go.
    assert lean["properties"]["title"] == {"type": "string", "maxLength": 80}
    assert lean["properties"]["zone"]["type"] == "string"
    assert lean["properties"]["size"]["enum"] == ["title", "short"]
    assert lean["required"] == ["title"]
    assert "title" not in lean


def test_an_added_connectors_schema_is_sent_as_its_server_wrote_it():
    schema = {"type": "object", "title": "T", "properties": {"a": {"title": "A"}}}
    declaration = _declaration(schema, name="mcp_" + "a" * 40)

    assert lean_declaration(declaration).parameters_json_schema == schema
