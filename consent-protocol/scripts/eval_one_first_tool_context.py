"""Import-safe synthetic context contracts for first-tool evaluation.

These fixtures qualify selection experiments; they never execute tools or
supply an authenticated owner's information or connector access.
"""

from __future__ import annotations

import hashlib
import json
from collections.abc import Callable, Iterable, Sequence
from dataclasses import asdict, dataclass
from typing import Any, cast


@dataclass(frozen=True)
class Case:
    id: str
    family: str
    prompt: str
    expected: tuple[str, ...]
    screen: str | None = None
    runtime_context: str = "empty"


class _EmptyReadonlyContext:
    """Stub ReadonlyContext with empty state: the runtime instruction's neutral shape."""

    state: dict[str, Any] = {}


def parse_case(raw: Any, position: int) -> Case:
    if not isinstance(raw, dict):
        raise ValueError(f"case #{position} is not an object")
    case_id = raw.get("id")
    family = raw.get("family")
    prompt = raw.get("prompt")
    expected = raw.get("expected")
    screen = raw.get("screen")
    runtime_context = raw.get("runtime_context", "empty")
    if not isinstance(case_id, str) or not case_id.strip():
        raise ValueError(f"case #{position} has no id")
    if not isinstance(family, str) or not family.strip():
        raise ValueError(f"case {case_id!r} has no family")
    if not isinstance(prompt, str) or not prompt.strip():
        raise ValueError(f"case {case_id!r} has no prompt")
    if (
        not isinstance(expected, list)
        or not expected
        or not all(isinstance(item, str) and item.strip() for item in expected)
    ):
        raise ValueError(f"case {case_id!r} needs a non-empty expected list of strings")
    if screen is not None and not isinstance(screen, str):
        raise ValueError(f"case {case_id!r} screen must be a string")
    if runtime_context not in ("empty", "typed_chat"):
        raise ValueError(f"case {case_id!r} has an unsupported runtime context")
    return Case(
        id=case_id,
        family=family,
        prompt=prompt,
        expected=tuple(dict.fromkeys(expected)),
        screen=screen or None,
        runtime_context=runtime_context,
    )


def prompt_with_screen(case: Case) -> str:
    if not case.screen:
        return case.prompt
    return f"[App route context] Current screen: {case.screen}\n\n{case.prompt}"


def case_inputs_sha256(cases: Sequence[Case]) -> str:
    """Hash selected, parsed cases in probe order, including the screen-prefixed prompt."""
    inputs = [{**asdict(case), "probe_prompt": prompt_with_screen(case)} for case in cases]
    canonical = json.dumps(inputs, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def compose_instruction(tree: Any, runtime_context: str = "empty") -> str:
    context = _EmptyReadonlyContext()
    if runtime_context == "typed_chat":
        from hushh_mcp.one_adk.mail_instruction import STATE_EMAIL_DRAFT_ENVELOPE

        context.state = {
            tree.STATE_EXECUTION_SURFACE: "typed_chat",
            tree.STATE_USER_ID: "synthetic-first-tool-evaluation",
            # The shipping web client declares draft contract 2.
            STATE_EMAIL_DRAFT_ENVELOPE: True,
        }
    elif runtime_context != "empty":
        raise ValueError("unsupported runtime context")
    return str(tree._one_runtime_instruction(context))


def instruction_overrides(
    cases: Sequence[Case], *, custom: bool, compose: Callable[[str], str]
) -> dict[str, str]:
    if custom:
        return {}
    return {
        case.id: compose(case.runtime_context) for case in cases if case.runtime_context != "empty"
    }


def receipt_declarations(names: Iterable[str], types: Any) -> list[Any]:
    """Typed chat's device receipt tools, with the schema the hub admits."""
    from hushh_mcp.one_adk.receipt_client_tools import receipt_tool_declaration

    declarations = []
    for spec in map(receipt_tool_declaration, sorted(names)):
        params = {"parameters_json_schema": spec.pop("parameters")}
        declarations.append(types.FunctionDeclaration(**spec, **params))
    return declarations


def surface_declarations(declarations: Sequence[Any], instruction: str) -> list[Any]:
    """Only typed chat declares the device receipt tools; other surfaces never see them."""
    from hushh_mcp.one_adk.follow_up_suggestions import FOLLOW_UP_INSTRUCTION
    from hushh_mcp.one_adk.receipt_client_tools import RECEIPT_TOOL_NAMES

    if FOLLOW_UP_INSTRUCTION in instruction:
        return list(declarations)
    return [item for item in declarations if item.name not in RECEIPT_TOOL_NAMES]


def admitted_instructions(
    cases: Sequence[Case], instruction: str, overrides: dict[str, str] | None
) -> dict[str, str]:
    instructions = {case.id: (overrides or {}).get(case.id, instruction) for case in cases}
    # An inadmissible expected tool is an invalid experiment, not a model miss.
    for case in cases:
        composed = instructions[case.id]
        forbidden: set[str] = set()
        if "MAIL READ ADMISSION: disabled." in composed:
            forbidden.add("ask_email_agent")
        if "DRIVE READ ADMISSION: disabled." in composed:
            forbidden.update(("ask_documents_agent", "inspect_selected_drive_files"))
        if all(tool in forbidden for tool in case.expected):
            raise ValueError(f"case {case.id!r} expects a tool forbidden by its runtime context")
    return instructions


def instruction_fingerprints(
    cases: Sequence[Case], instruction: str, overrides: dict[str, str], *, custom: bool
) -> dict[str, dict[str, str]]:
    return {
        case.id: {
            "runtime_context": "custom_instruction" if custom else case.runtime_context,
            "sha256": hashlib.sha256(overrides.get(case.id, instruction).encode()).hexdigest(),
        }
        for case in cases
    }


async def production_contexts(cases: Sequence[Case], *, model_name: str) -> dict[str, Any]:
    """Capture declarations after ADK callbacks. No owner access, tools or inference."""
    from datetime import UTC, datetime
    from types import SimpleNamespace
    from zoneinfo import ZoneInfo

    from google.adk.models.llm_response import LlmResponse
    from google.adk.runners import Runner
    from google.adk.sessions import InMemorySessionService
    from google.genai import types

    from api.routes.one.pod_agent_chat import _trusted_turn_state
    from hushh_mcp.agents.calendar.read_projection import turn_clock
    from hushh_mcp.one_adk import agent_tree as tree
    from hushh_mcp.one_adk.chat_adk_app import build_native_visual_chat_app
    from hushh_mcp.one_adk.location_chat_proposal import legacy_location_chat_action
    from hushh_mcp.one_adk.mcp_turn_scope import mcp_turn_scope
    from hushh_mcp.one_adk.native_chat_output import STATE_NATIVE_VISUAL_CHAT
    from hushh_mcp.one_adk.pod_agui_context import PodChatContext
    from hushh_mcp.one_adk.tool_scoping import STATE_ACTIVE_TOOL_FAMILIES, TOOL_FAMILIES
    from hushh_mcp.one_adk.workspace_toolsets import STATE_CONNECTED_WORKSPACE_PROVIDERS
    from hushh_mcp.runtime_providers.adk_model import ProviderAdkModel

    instant = datetime(2026, 1, 2, 3, tzinfo=UTC)
    identity = "synthetic-first-tool-evaluation"
    owner = SimpleNamespace(
        owner=identity,
        claims={},
        authority=SimpleNamespace(environment="dev", local_token=lambda _: ""),
    )
    rows = []
    rosters = {}
    previous: dict[str, dict[str, Any]] = {}
    workspace = ("calendar", "gmail", "drive")
    profiles = [
        ("disconnected", "gemini", model_name, (), None),
        ("connected_unknown_clock", "gemini", model_name, workspace, None),
        ("connected_local_clock", "gemini", model_name, workspace, "America/Los_Angeles"),
        ("alternative_head", "openai", "gpt-5", workspace, "America/Los_Angeles"),
        ("calendar_only", "gemini", model_name, ("calendar",), "America/Los_Angeles"),
        ("location_inline_review", "gemini", model_name, workspace, "America/Los_Angeles"),
    ]

    class OfflineHead(ProviderAdkModel):
        async def generate_content_async(self, llm_request, stream=False):
            raise AssertionError("Context audit reached inference")
            yield

    async def refuse_private_connectors(_):
        return False

    captured = []

    def snapshot(callback_context, llm_request):
        names = sorted(
            {
                declaration.name
                for tool in llm_request.config.tools or []
                for declaration in tool.function_declarations or []
            }
        )
        signature = hashlib.sha256(json.dumps(names).encode()).hexdigest()
        rosters[signature] = names
        clock = turn_clock(callback_context).strip()
        tails = [
            part.text
            for content in llm_request.contents
            for part in content.parts or []
            if part.text and part.text.startswith(tree._DYNAMIC_TURN_CONTEXT_MARKER)
        ]
        if len(tails) != 1 or not clock or clock not in tails[0]:
            raise ValueError("Owner clock missing from assembled turn")
        zone = callback_context.state.get(tree.STATE_TIMEZONE)
        local_date = instant.astimezone(ZoneInfo(zone)).date().isoformat() if zone else None
        if local_date and local_date not in clock:
            raise ValueError("Owner clock did not use the pinned local day")
        captured.append(
            dict(
                local_date=local_date,
                roster=signature,
                prefix_sha256=hashlib.sha256(
                    str(llm_request.config.system_instruction).encode()
                ).hexdigest(),
                tail_sha256=hashlib.sha256(tails[0].encode()).hexdigest(),
            )
        )
        return LlmResponse(content=types.Content(role="model", parts=[types.Part(text="Offline")]))

    for label, provider, model, connected, zone in profiles:
        agent = tree.build_one_text_agent(
            model=OfflineHead(provider=provider, model=model, credential=""),
            allow_private_mcp=True,
            include_client_receipt_tools=False,
            include_thought_summaries=True,
        )
        # Keep the production semantic router but never prefetch private or external data.
        app = build_native_visual_chat_app(agent, app_name=tree.ONE_APP_NAME)
        sessions = InMemorySessionService()
        callbacks = agent.before_model_callback
        if not isinstance(callbacks, list) or not callbacks:
            raise RuntimeError("Missing native request callbacks")
        agent.before_model_callback = [*callbacks, snapshot]
        async with Runner(app=app, session_service=sessions) as runner:
            for index, case in enumerate(cases):
                thread = f"audit-{index}"
                screen: dict[str, Any] = {"screen": case.screen} if case.screen else {}
                inline = label == "location_inline_review"
                if inline:
                    screen["route"] = {"pathname": "/one/chat"}
                state, _ = _trusted_turn_state(
                    thread,
                    dict(
                        timezone=zone,
                        screenContext=screen,
                        locationChatReview=inline,
                        locationChatConversation=inline,
                        locationChatTimedApproval=inline,
                        emailDraftContract=2,
                        calendarReviewContract=1,
                        emailReadReceiptContract=2,
                    ),
                    cast(PodChatContext, owner),
                )
                state.update(
                    {
                        STATE_CONNECTED_WORKSPACE_PROVIDERS: list(connected),
                        # Every tool family in use, so profiles compare connection
                        # and review gating only; on-use family scoping is measured
                        # by scripts/eval_one_tool_surface.py.
                        STATE_ACTIVE_TOOL_FAMILIES: list(TOOL_FAMILIES),
                        STATE_NATIVE_VISUAL_CHAT: True,
                        "temp:hussh:split_dynamic_context": True,
                        "temp:hussh:turn_started_at": instant.timestamp(),
                    }
                )
                await sessions.create_session(
                    app_name=tree.ONE_APP_NAME, user_id=identity, session_id=thread
                )
                async with mcp_turn_scope(
                    thread,
                    owner_id=identity,
                    vault_only=True,
                    configurations=[],
                    owner_admission=refuse_private_connectors,
                ):
                    async for _ in runner.run_async(
                        user_id=identity,
                        session_id=thread,
                        state_delta=state,
                        new_message=types.Content(
                            role="user", parts=[types.Part(text=case.prompt)]
                        ),
                    ):
                        pass
                if len(captured) != 1:
                    raise ValueError("Expected one assembled request per context")
                capture = captured.pop()
                names = rosters[capture["roster"]]
                expected = {item.partition(":")[0] for item in case.expected} - {"no_tool"}
                # A declared gateway can redirect an exact action. Preserve the
                # frozen labels and report the redirect without crediting it.
                redirected = {}
                available = []
                for item in case.expected:
                    name, _, action = item.partition(":")
                    if name != "no_tool" and name not in names:
                        continue
                    if name == "run_app_action" and (
                        redirect := legacy_location_chat_action(state, action)
                    ):
                        redirected[item] = redirect["next_tool"]
                    else:
                        available.append(item)
                prior = previous.get(case.id)
                changes = None
                if prior:
                    before = set(rosters[prior["roster"]])
                    changes = dict(
                        from_profile=prior["profile"],
                        added=sorted(set(names) - before),
                        removed=sorted(before - set(names)),
                        prefix_changed=capture["prefix_sha256"] != prior["prefix_sha256"],
                        tail_changed=capture["tail_sha256"] != prior["tail_sha256"],
                    )
                rows.append(
                    dict(
                        case_id=case.id,
                        profile=label,
                        provider=provider,
                        model=model,
                        changes=changes,
                        clock="local" if zone else "unknown",
                        connected=list(connected),
                        timezone=zone,
                        location_review=state.get(tree.STATE_LOCATION_CHAT_REVIEW) is True,
                        expected=list(case.expected),
                        available_routes=available,
                        redirected_expected=redirected,
                        routing_disagreement=not available,
                        missing_expected=sorted(expected - set(names)),
                        any_expected_available="no_tool" in case.expected
                        or bool(expected.intersection(names)),
                        **capture,
                    )
                )
                # Provider, Calendar and location variants share the local-clock baseline.
                if label in {"disconnected", "connected_unknown_clock", "connected_local_clock"}:
                    previous[case.id] = rows[-1]
                await sessions.delete_session(
                    app_name=tree.ONE_APP_NAME, user_id=identity, session_id=thread
                )
    return {
        "schema_version": "one.first_tool_context.v1",
        "inference_calls": 0,
        "surface": "native_typed_pod",
        "turn_instant_utc": instant.isoformat(),
        "availability_only": True,
        "prefetch": False,
        "rosters": rosters,
        "observations": rows,
    }
