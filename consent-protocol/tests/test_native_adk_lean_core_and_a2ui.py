# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""End-to-end regression suite for the Lean Core Native ADK + Morphy-One A2UI v1.0 harness."""

from __future__ import annotations

import json
from types import SimpleNamespace
from uuid import UUID

import pytest
from google.genai import types

from api.routes.one.pod_agent_chat import capabilities
from hushh_mcp.one_adk.agent_tree import _compose_one_instruction_parts
from hushh_mcp.one_adk.connector_chat_tools import _VALID_PROVIDERS as ALL_CONNECTORS
from hushh_mcp.one_adk.external_read_boundary import before_external_read_tool
from hushh_mcp.one_adk.morphy_a2ui import (
    ONE_A2UI_CATALOG_ID,
    build_calendar_proposal_surface,
    build_calendar_schedule_surface,
    build_compact_activity_receipt_surface,
    build_connector_status_surface,
    build_drive_share_review_surface,
    build_finance_portfolio_surface,
    build_finance_share_surface,
    build_goal_plan_surface,
    build_location_proposal_surface,
    build_mail_brief_surface,
    build_mail_draft_review_surface,
    build_market_movers_surface,
    build_plaid_cashflow_surface,
    build_portfolio_picker_surface,
    build_portfolio_upload_surface,
    build_schedule_proposal_surface,
    build_sensitive_code_surface,
    build_stock_preview_surface,
    validate_surface_message,
)
from hushh_mcp.one_adk.morphy_a2ui_toolset import (
    build_morphy_a2ui_presenter_tool,
    is_morphy_a2ui_available,
    is_morphy_a2ui_presenter_tool,
    native_a2ui_history_descriptors,
    sanitize_a2ui_surfaces_for_history,
    send_a2ui_json_to_client,
)
from hushh_mcp.one_adk.native_chat_output import encode_native_chat_output
from hushh_mcp.one_adk.pod_schedule_proposal import (
    pod_schedule_control_from_result,
    propose_pod_schedule,
    review_pod_schedule_control,
)
from hushh_mcp.one_adk.skill_toolset import EXPECTED_ONE_SKILL_NAMES, load_one_domain_skills
from hushh_mcp.one_adk.state_keys import STATE_USER_ID
from hushh_mcp.one_adk.workspace_toolsets import GmailToolset


def _dummy_tool_context(state: dict | None = None):
    base_state = {
        "temp:one_native_visual_chat": True,
        "temp:one_execution_surface": "typed_chat",
        STATE_USER_ID: "owner_123",
        "hussh:consent_token": "tok_test",
    }
    if state:
        base_state.update(state)
    return SimpleNamespace(agent_name="one", state=base_state)


@pytest.mark.asyncio
async def test_first_party_morphy_a2ui_and_native_chat_active_across_all_environments(
    monkeypatch,
) -> None:
    for env_name in ("development", "uat", "production"):
        monkeypatch.setenv("ENVIRONMENT", env_name)
        assert is_morphy_a2ui_available() is True
        owner = SimpleNamespace(authority=SimpleNamespace(environment=env_name))
        caps = await capabilities(owner)
        assert caps["nativeAdkChatVersion"] == 1
        assert caps["nativeA2uiVersion"] == 1
        assert caps["nativeA2uiCatalogId"] == ONE_A2UI_CATALOG_ID
        assert caps["nativeFinanceVisualVersion"] == 2


def test_all_14_morphy_one_a2ui_builders_pass_strict_catalog_validation() -> None:
    sample_otp_handle = f"gmail_otp_ref_{123}"
    surfaces = [
        *[
            build_connector_status_surface(
                provider=provider,
                status="connected" if provider != "contacts" else "owner_cloud_required",
                accounts=[{"email": "owner@hussh.si", "primary": True}]
                if provider == "gmail"
                else (),
            )
            for provider in ALL_CONNECTORS
        ],
        build_finance_portfolio_surface(section="holdings"),
        build_plaid_cashflow_surface(connected=True, institution_count=2, account_count=4),
        build_market_movers_surface(view="movers"),
        build_stock_preview_surface(ticker="NVDA", company_name="NVIDIA Corp"),
        build_portfolio_upload_surface(),
        build_portfolio_picker_surface(mode="switch"),
        build_finance_share_surface(audience="verified_advisor"),
        build_mail_brief_surface(
            items=[
                {
                    "sender": "Manish Sainani",
                    "subject": "Abu Dhabi GTM",
                    "summary": "Confirm posting cadence by tomorrow.",
                    "priority": "Needs you",
                }
            ],
            account_labels=["kushal@hushh.ai", "kushaltrivedi1711@gmail.com"],
            follow_up_chips=[
                {"label": "Draft reply", "prompt": "Draft a concise reply to Manish."}
            ],
        ),
        build_mail_draft_review_surface(
            to_Summary="manish@hushh.ai",
            subject="Re: Abu Dhabi GTM",
            body_preview="Confirmed on the posting rhythm.",
            account_email="kushal@hushh.ai",
            mode="reply",
            draft_id="draft_01",
            proposal_id="gmod_DraftReviewFixture_0123456789",
        ),
        build_sensitive_code_surface(secret_ref=sample_otp_handle),
        build_calendar_proposal_surface(
            action="create",
            title="Architecture Sync",
            date_label="Thu, Dec 10",
            time_window="10:00 AM - 10:30 AM PST",
            attendees_summary="Kushal, Manish",
            conflict_summary="No overlapping events",
            proposal_id="cal_prop_1",
        ),
        build_calendar_schedule_surface(
            events=[
                {
                    "time": "10:00 AM",
                    "title": "Architecture Sync",
                    "duration": "30m",
                    "status": "Confirmed",
                }
            ],
            free_window_summary="2h 30m open after 1:00 PM",
        ),
        build_drive_share_review_surface(
            file_name="Q4-Architecture-Review.pdf",
            recipient_label="Trusted circle",
        ),
        build_goal_plan_surface(
            title="Launch Morphy-One A2UI v1.0",
            target_date="2026-12-15",
            approaches=[
                {"id": "lean", "label": "Lean ADK Core", "detail": "2.5k Tier-0 + 13 L2 skills"}
            ],
            milestones=["Lock Private Pod custody", "Validate all 8 connectors"],
        ),
        build_schedule_proposal_surface(
            title="Morning Mail & Calendar Brief",
            cadence_label="Weekdays at 8:00 AM",
            instruction_summary="Summarize urgent unread mail and today's meetings.",
        ),
        build_location_proposal_surface(
            action_label="Share temporary ETA",
            recipients=["Trusted circle"],
            duration_label="30 minutes",
        ),
        build_compact_activity_receipt_surface(
            label="Checked 2 Gmail accounts",
            capability_accent="mail",
        ),
    ]
    assert set(ALL_CONNECTORS) == {
        "gmail",
        "calendar",
        "drive",
        "contacts",
        "plaid",
        "stripe",
        "stripe_paying",
        "location",
        "custom",
    }
    for envelope in surfaces:
        validated = validate_surface_message(envelope)
        assert validated["version"] == "1.0"
        assert validated["createSurface"]["catalogId"] == ONE_A2UI_CATALOG_ID


def test_send_a2ui_json_to_client_validates_and_sanitizes_history() -> None:
    tool = build_morphy_a2ui_presenter_tool()
    assert is_morphy_a2ui_presenter_tool(tool) is True

    ctx = _dummy_tool_context()
    res = send_a2ui_json_to_client(ctx, component="SavedPortfolio", section="allocation")
    assert res["status"] == "card_offered"
    assert len(res["validated_a2ui_json"]) == 1

    stock_res = send_a2ui_json_to_client(ctx, component="FinanceStockPreview", ticker="NVDA")
    assert stock_res["status"] == "card_offered"

    bad_res = send_a2ui_json_to_client(
        ctx,
        a2ui_json='{"version":"1.0","createSurface":{"surfaceId":"bad","catalogId":"evil/v1","components":[]}}',
    )
    assert bad_res["status"] == "invalid_a2ui_surface"

    bars = [{"label": "Write first", "value": 30}, {"label": "Meet first", "value": 45}]
    comparison = send_a2ui_json_to_client(
        ctx,
        a2ui_json={
            "version": "1.0",
            "createSurface": {
                "catalogId": ONE_A2UI_CATALOG_ID,
                "components": [
                    {"id": "root", "component": "SectionStack", "children": ["comparison"]},
                    {
                        "id": "comparison",
                        "component": "BarChart",
                        "label": "Preparation time",
                        "unit": "minutes",
                        "bars": bars,
                    },
                ],
            },
        },
    )
    assert comparison["status"] == "card_offered"
    restored = sanitize_a2ui_surfaces_for_history(comparison)
    assert restored[0]["createSurface"]["components"][1]["bars"] == bars

    # History sanitizer replaces OtpField with expired StatusBadge and strips untrusted dataModel keys
    ephemeral_handle = f"ephemeral_otp_handle_{999}"
    otp_surface = build_sensitive_code_surface(secret_ref=ephemeral_handle)
    otp_surface["createSurface"]["dataModel"]["rawSecretLeak"] = "SHOULD_NOT_PERSIST"
    scrubbed = sanitize_a2ui_surfaces_for_history({"validated_a2ui_json": [otp_surface]})
    assert len(scrubbed) == 1
    dm = scrubbed[0]["createSurface"]["dataModel"]
    assert "rawSecretLeak" not in dm
    assert not any(
        c.get("component") == "OtpField" for c in scrubbed[0]["createSurface"]["components"]
    )
    assert any(
        c.get("component") == "StatusBadge" and c.get("label") == "Sensitive code expired"
        for c in scrubbed[0]["createSurface"]["components"]
    )

    part = types.Part.from_function_response(
        name="send_a2ui_json_to_client",
        response={"status": "card_offered", "validated_a2ui_json": [res["validated_a2ui_json"][0]]},
    )
    descriptors = native_a2ui_history_descriptors(part)
    assert any(d.get("activityType") == "one.a2ui_surface.v1" for d in descriptors)


def test_saved_schedule_control_can_offer_review_only_in_dev_typed_chat(monkeypatch):
    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "dev")
    context = SimpleNamespace(state={"temp:one_execution_surface": "typed_chat"})
    preview = review_pod_schedule_control("resume", refer_to_last=True, tool_context=context)
    assert preview == {
        "status": "review_requested",
        "type": "pod.schedule_control",
        "operation": "resume",
        "query": "",
        "refer_to_last": True,
    }
    assert pod_schedule_control_from_result({**preview, "schedule_id": "untrusted"}) == preview
    assert pod_schedule_control_from_result({**preview, "query": "a different run"}) is None
    context.state["temp:one_execution_surface"] = "scheduled_task"
    assert review_pod_schedule_control("pause", "Pending work", tool_context=context) == {
        "status": "invalid_proposal"
    }


@pytest.mark.parametrize("lane", ["dev", "uat", "production"])
def test_schedule_review_delivers_terms_without_a_second_card(monkeypatch, lane):
    monkeypatch.setenv("HUSHH_DEPLOY_ENV", lane)
    proposal = propose_pod_schedule(
        "Next meeting prep",
        "Prepare for the next meeting on Calendar.",
        "weekly",
        "2026-12-14T07:30:00-08:00",
        "America/Los_Angeles",
        "2026-12-28T07:30:00-08:00",
    )
    event = SimpleNamespace(
        id="evt_1",
        invocation_id="inv_1",
        author="one",
        partial=False,
        content=types.Content(
            role="user",
            parts=[
                types.Part.from_function_response(
                    name="propose_pod_schedule",
                    response={**proposal, "request_id": "untrusted"},
                )
            ],
        ),
    )
    raw = encode_native_chat_output(event)
    decoded = json.loads(raw.decode("utf-8").split("data: ", 1)[1].strip())
    [part] = decoded["content"]["parts"]
    assert UUID(part["functionResponse"].pop("id"))
    assert part == {"functionResponse": {"name": "propose_pod_schedule", "response": proposal}}
    assert proposal["ends_at"] == "2026-12-28T15:30:00+00:00"
    assert "7:30 AM PST" in proposal["display_time"]

    # An inclusive final date must include that morning's run. The storage
    # contract rejects every slot at or after the authorization cutoff.
    recurring = ("Morning note", "Return one line", "daily", "2026-12-13T03:50:00+05:30")
    inclusive = propose_pod_schedule(*recurring, "Asia/Kolkata", "2026-12-22")
    assert inclusive["ends_at"] == "2026-12-22T18:30:00+00:00"
    assert "ends_at" not in propose_pod_schedule(*recurring, "Asia/Kolkata", "2026-02-30")
    assert "ends_at" not in propose_pod_schedule(*recurring, "Invalid/Zone", "2026-12-22")


@pytest.mark.parametrize("environment", ["dev", "uat", "prod"])
def test_schedule_controls_project_only_valid_terms_in_every_environment(monkeypatch, environment):
    monkeypatch.setenv("HUSHH_DEPLOY_ENV", environment)
    control = review_pod_schedule_control(
        "resume",
        refer_to_last=True,
        tool_context=SimpleNamespace(state={"temp:one_execution_surface": "typed_chat"}),
    )
    event = SimpleNamespace(
        id="evt_1",
        invocation_id="inv_1",
        author="one",
        partial=False,
        content=types.Content(
            role="user",
            parts=[
                types.Part.from_function_response(
                    name="review_pod_schedule_control", response=control
                ),
                types.Part.from_function_response(
                    name="propose_pod_schedule", response={"status": "proposal_ready"}
                ),
            ],
        ),
    )
    raw = encode_native_chat_output(event)
    decoded = json.loads(raw.decode("utf-8").split("data: ", 1)[1].strip())
    # An offered card nobody can read says only that, so the app can offer it again.
    assert [
        (part["functionResponse"]["name"], part["functionResponse"]["response"])
        for part in decoded["content"]["parts"]
    ] == [
        ("review_pod_schedule_control", control),
        ("propose_pod_schedule", {"status": "card_unavailable"}),
    ]


def test_native_chat_output_projects_a2ui_surfaces_from_enriched_tool_completions(
    monkeypatch,
) -> None:
    cases = [
        (
            "manage_connector",
            {"provider": "contacts", "status": "owner_cloud_required"},
            "connector_status",
        ),
        (
            "read_plaid_mirror",
            {"status": "ok", "connected": True, "institution_count": 2, "account_count": 3},
            "plaid_cashflow",
        ),
        (
            "propose_calendar_event",
            {
                "status": "proposal_ready",
                "summary": "Founder Review",
                "date": "Fri, Dec 11",
                "time_window": "2:00 PM - 2:30 PM",
            },
            "calendar_proposal",
        ),
        (
            "propose_drive_file_share",
            {
                "status": "proposal_ready",
                "file_name": "Series-A-Deck.pdf",
                "person_name": "Manish Sainani",
            },
            "drive_share_review",
        ),
    ]
    for tool_name, payload, expected_kind in cases:
        monkeypatch.setenv("HUSHH_DEPLOY_ENV", "uat")
        event = SimpleNamespace(
            id="evt_1",
            invocation_id="inv_1",
            author="one",
            partial=False,
            content=types.Content(
                role="user",
                parts=[types.Part.from_function_response(name=tool_name, response=payload)],
            ),
        )
        raw_bytes = encode_native_chat_output(event)
        assert raw_bytes.startswith(b"data: "), f"Expected SSE data frame for {tool_name}"
        decoded = json.loads(raw_bytes.decode("utf-8").split("data: ", 1)[1].strip())
        fn_resp = decoded["content"]["parts"][0]["functionResponse"]
        assert fn_resp["name"] == "send_a2ui_json_to_client"
        surface = fn_resp["response"]["validated_a2ui_json"][0]["createSurface"]
        assert surface["catalogId"] == ONE_A2UI_CATALOG_ID
        assert surface["dataModel"]["surfaceKind"] == expected_kind


def test_tier0_lean_core_budget_skills_and_parallel_a2ui_read_boundary() -> None:
    assert len(EXPECTED_ONE_SKILL_NAMES) == 18
    assert "identity-verification" in EXPECTED_ONE_SKILL_NAMES
    skills = load_one_domain_skills()
    assert len(skills) == 18
    assert tuple(skill.name for skill in skills) == EXPECTED_ONE_SKILL_NAMES
    for skill in skills:
        for text in (skill.frontmatter.description, skill.instructions):
            assert "\u2014" not in text, f"Em dash found in skill {skill.frontmatter.name}"
            assert "\u2013" not in text, f"En dash found in skill {skill.frontmatter.name}"

    parts_a = _compose_one_instruction_parts({"surface": "typed_chat"}, split_clock=True)
    parts_b = _compose_one_instruction_parts(
        {
            "surface": "typed_chat",
            "visual_response_mode": True,
            "pkm_plaid_summary": "2 institutions connected",
            "owner_core_files": {"soul.md": "Crisp executive synthesis."},
        },
        split_clock=True,
    )
    static_a, static_b = parts_a[0], parts_b[0]
    assert static_a == static_b
    assert 8192 <= len(static_a) <= 13_000

    # Presenter tool (`send_a2ui_json_to_client`) is never blocked by unfinished external read gate
    presenter = build_morphy_a2ui_presenter_tool()
    gate_ctx = _dummy_tool_context(
        {
            "temp:one_execution_surface": "typed_chat",
            "temp:one_external_read_started": True,
            "temp:one_external_read_continuation": False,
        }
    )
    assert before_external_read_tool(presenter, {"component": "SavedPortfolio"}, gate_ctx) is None


@pytest.mark.asyncio
async def test_workspace_connector_toolset_fails_closed_outside_private_pod(monkeypatch) -> None:
    monkeypatch.delenv("HUSHH_POD_MODE", raising=False)

    def list_gmail_messages() -> str:
        return "ok"

    toolset = GmailToolset([list_gmail_messages])
    non_pod_live_ctx = SimpleNamespace(
        state={
            "temp:one_execution_surface": "typed_chat",
            "temp:hussh:workspace_chat_admission": False,
        }
    )
    tools = await toolset.get_tools(readonly_context=non_pod_live_ctx)
    assert tools == []


def test_calendar_datetime_dict_formatting_everyday_persona() -> None:
    import json

    from hushh_mcp.one_adk.morphy_a2ui import (
        build_browser_live_preview_surface,
        build_calendar_schedule_surface,
        build_connector_status_surface,
        build_schedule_proposal_surface,
    )
    from hushh_mcp.one_adk.native_chat_output import _enriched_tool_a2ui_surfaces

    # 1. Real Google Calendar nested start/end dicts never leak `{'dateTime': ...}`
    schedule = build_calendar_schedule_surface(
        events=[
            {
                "summary": "Product Design Review",
                "start": {
                    "dateTime": "2026-12-12T10:00:00-08:00",
                    "timeZone": "America/Los_Angeles",
                },
                "end": {"dateTime": "2026-12-12T10:30:00-08:00", "timeZone": "America/Los_Angeles"},
                "status": "confirmed",
            },
            {
                "summary": "Company Offsite",
                "start": {"date": "2026-12-14"},
                "end": {"date": "2026-12-15"},
                "status": "tentative",
            },
        ]
    )
    schedule_json = json.dumps(schedule, ensure_ascii=False)
    assert "dateTime" not in schedule_json
    assert "{'" not in schedule_json
    assert "Sat, Dec 12 · 10:00 AM - 10:30 AM" in schedule_json
    # An all-day event ends the day before the date a calendar stores as its end.
    assert '"Mon, Dec 14 · All day"' in schedule_json
    assert '"Confirmed"' in schedule_json
    assert '"Tentative"' in schedule_json

    # The count comes from the times themselves: not from a declined, finished-before or
    # all-day event, and one meeting read from two accounts never clashes with itself.
    def meeting(title: str, start: str, end: str, **more: object) -> dict:
        return {
            "title": title,
            "start": {"dateTime": f"2026-12-25T{start}:00+05:30"},
            "end": {"dateTime": f"2026-12-25T{end}:00+05:30"},
            **more,
        }

    evening = [
        meeting("Bug review", "19:00", "21:30"),
        meeting("Growth sync", "23:00", "23:30", ical_uid="shared"),
        meeting("Growth sync", "23:00", "23:30", ical_uid="shared", account_id="work"),
        meeting("Focus", "21:30", "22:00", self_response_status="declined"),
        meeting("Dinner", "21:30", "22:30"),
        {"title": "Trip", "start": {"date": "2026-12-24"}, "end": {"date": "2026-12-27"}},
    ]
    partner_call = meeting("Partner call", "23:00", "23:45")
    for events, count, role in (
        (evening, "0", "success"),
        ([*evening, partner_call], "1", "warning"),
    ):
        [card] = _enriched_tool_a2ui_surfaces(
            "calendar_events", {"status": "ok", "events": events, "conflict_count": 9}
        )
        shown = json.dumps(card, ensure_ascii=False)
        assert f'"label": "Conflicts", "value": "{count}", "semanticRole": "{role}"' in shown
        assert "Thu, Dec 24 to Sat, Dec 26 · All day" in shown

    # 2. Calendar proposal enrichment reads nested plan/start dicts cleanly
    proposal_surfaces = _enriched_tool_a2ui_surfaces(
        "propose_calendar_event",
        {
            "status": "proposal_ready",
            "plan": {
                "title": "Founder Sync",
                "start_at": "2026-12-12T14:00:00-08:00",
                "end_at": "2026-12-12T14:45:00-08:00",
                "duration_minutes": 45,
            },
        },
    )
    assert len(proposal_surfaces) == 1
    prop_json = json.dumps(proposal_surfaces[0], ensure_ascii=False)
    assert "dateTime" not in prop_json
    assert "Sat, Dec 12" in prop_json
    assert "2:00 PM - 2:45 PM" in prop_json
    assert "45 min" in prop_json

    # 3. Everyday user persona: zero "sandbox", "private pod", or "MCP" in A2UI surfaces
    for surface in (
        build_connector_status_surface(
            provider="gmail",
            status="connected",
            accounts=[{"email": "owner@hussh.si", "status": "connected", "primary": True}],
        ),
        build_connector_status_surface(provider="custom", status="connect_required"),
        build_browser_live_preview_surface(
            task_id="task_12345678",
            title="Amazon Search",
            origin="https://www.amazon.com",
        ),
        build_schedule_proposal_surface(
            title="Morning Brief",
            cadence_label="Daily",
            instruction_summary="Check urgent emails",
        ),
    ):
        dumped = json.dumps(surface).lower()
        assert "sandbox" not in dumped
        assert "private pod" not in dumped
        assert "mcp" not in dumped


@pytest.mark.asyncio
@pytest.mark.parametrize("populated", [True, False])
async def test_visual_calendar_read_preserves_adk_hook_and_wire_result(populated):
    from contextlib import aclosing

    from google.adk.agents import LlmAgent
    from google.adk.models.base_llm import BaseLlm
    from google.adk.models.llm_response import LlmResponse
    from google.adk.runners import Runner
    from google.adk.sessions import InMemorySessionService

    from hushh_mcp.one_adk import external_read_boundary as boundary
    from hushh_mcp.one_adk.chat_adk_app import build_native_visual_chat_app
    from hushh_mcp.one_adk.native_chat_output import STATE_NATIVE_VISUAL_CHAT

    class CalendarModel(BaseLlm):
        requested: bool = False

        async def generate_content_async(self, llm_request, stream=False):
            part = types.Part(text="Finished.")
            if not self.requested:
                self.requested = True
                part = types.Part(function_call=types.FunctionCall(name="calendar_events", args={}))
            yield LlmResponse(content=types.Content(role="model", parts=[part]))

    meeting = {"title": "Sample", "start": "2026-12-14T11:00:00Z", "end": "2026-12-14T12:00:00Z"}
    result = {"status": "ok", "events": [meeting] if populated else []}

    async def calendar_events() -> dict:
        """Read the synthetic calendar."""
        return result

    executed = []

    def after(tool, args, tool_context, tool_response):
        value = boundary.after_external_read_tool(tool, args, tool_context, tool_response)
        executed.append(bool(tool_context.state.get(boundary.STATE_INVOCATION_TOOLS_EXECUTED)))
        return value

    head = LlmAgent(
        name="one",
        model=CalendarModel(model="synthetic"),
        tools=[calendar_events],
        before_tool_callback=before_external_read_tool,
        after_tool_callback=after,
    )
    app = build_native_visual_chat_app(head, app_name="one")
    sessions = InMemorySessionService()
    session = await sessions.create_session(app_name=app.name, user_id="owner")
    responses = []
    frames = []
    async with Runner(app=app, session_service=sessions) as runner:
        async with aclosing(
            runner.run_async(
                user_id=session.user_id,
                session_id=session.id,
                state_delta={
                    boundary.STATE_EXECUTION_SURFACE: "typed_chat",
                    STATE_NATIVE_VISUAL_CHAT: True,
                },
                new_message=types.Content(role="user", parts=[types.Part(text="My calendar")]),
            )
        ) as events:
            async for event in events:
                for part in (event.content.parts if event.content else []) or []:
                    if part.function_response:
                        responses.append(part.function_response.response)
                        frames.append(encode_native_chat_output(event))

    assert executed == [True]
    assert responses == [result]
    assert bool(b"validated_a2ui_json" in b"".join(frames)) is populated


@pytest.mark.parametrize("enabled", [False, True])
def test_location_has_only_the_gated_review_path(enabled):
    from hushh_mcp.one_adk.location_chat_proposal import propose_location_action

    proposal = propose_location_action("share_live", ["Example"], duration_hours=1)
    event = SimpleNamespace(
        id="event0",
        invocation_id="invocation0",
        author="one",
        partial=False,
        actions=SimpleNamespace(state_delta={}),
        content=types.Content(
            role="user",
            parts=[
                types.Part.from_function_response(
                    name="propose_location_action",
                    response=proposal,
                )
            ],
        ),
    )
    frame = encode_native_chat_output(event, location_chat_review=enabled)
    if enabled:
        assert b"propose_location_action" in frame
        assert b"validated_a2ui_json" not in frame
    else:
        assert frame == b""


def test_a_calendar_review_with_its_own_card_is_not_rendered_twice() -> None:
    """R207-09: the confirmation directive already renders the review card in chat."""
    from hushh_mcp.one_adk.native_chat_output import _enriched_tool_a2ui_surfaces

    response = {
        "status": "confirmation_required",
        "proposal_id": "gcal_" + "a" * 20,
        "plan": {
            "title": "Planning",
            "date": "Fri, Dec 18",
            "time_window": "3:00 PM - 3:30 PM IST",
        },
        "directive": {
            "kind": "action",
            "delegateAgentId": "agent_calendar",
            "payload": {"type": "calendar.execute_proposal", "proposalId": "gcal_" + "a" * 20},
        },
    }
    assert _enriched_tool_a2ui_surfaces("propose_calendar_event", response) == []


def test_interactive_mail_draft_tools_emit_live_function_response_not_static_a2ui() -> None:
    """#11466: Interactive mail drafts open the editable EmailDraftCard, never an empty A2UI card."""
    import json

    from google.adk.events import Event

    from hushh_mcp.one_adk.native_chat_output import _enriched_tool_a2ui_surfaces

    compose_resp = {
        "status": "draft_opened",
        "prefilled": True,
        "envelope": {"to": "pat@example.com", "cc": "priya@example.com", "bcc": ""},
        "draft": {
            "instruction": "Email Pat about launch",
            "to": "pat@example.com",
            "cc": "priya@example.com",
            "bcc": "",
            "subject": "Launch notes",
            "body": "Hi Pat,\n\nHere are the launch notes.",
            "drive_file_id": "drive-file-1",
        },
        "gmail_send": "ready",
        "primary_action": "save_draft",
        "credential_warning": True,
    }
    assert _enriched_tool_a2ui_surfaces("open_gmail_email_draft", compose_resp) == []

    compose_event = Event(
        id="evt-mail-1",
        invocation_id="inv-mail-1",
        author="one",
        content=types.Content(
            role="user",
            parts=[
                types.Part(
                    function_response=types.FunctionResponse(
                        id="call-mail-1",
                        name="open_gmail_email_draft",
                        response=compose_resp,
                    )
                )
            ],
        ),
    )
    raw_compose = encode_native_chat_output(compose_event)
    assert raw_compose.startswith(b"data: ")
    parsed = json.loads(raw_compose.removeprefix(b"data: "))
    part = parsed["content"]["parts"][0]["functionResponse"]
    assert part["id"] == "call-mail-1"
    assert part["name"] == "open_gmail_email_draft"
    assert part["response"]["status"] == "draft_opened"
    assert part["response"]["envelope"] == {
        "to": "pat@example.com",
        "cc": "priya@example.com",
        "bcc": "",
    }
    assert part["response"]["draft"]["subject"] == "Launch notes"
    assert part["response"]["draft"]["body"] == "Hi Pat,\n\nHere are the launch notes."
    assert part["response"]["draft"]["drive_file_id"] == "drive-file-1"
    assert part["response"]["gmail_send"] == "ready"
    assert part["response"]["primary_action"] == "save_draft"
    assert part["response"]["credential_warning"] is True
    assert b"validated_a2ui_json" not in raw_compose

    # Reply draft emits bounded source_mail_ref + body for the interactive reply card.
    reply_ref = "rs1." + "A" * 32
    reply_event = Event(
        id="evt-reply-1",
        invocation_id="inv-reply-1",
        author="one",
        content=types.Content(
            role="user",
            parts=[
                types.Part(
                    function_response=types.FunctionResponse(
                        id="call-reply-1",
                        name="open_gmail_reply_draft",
                        response={
                            "status": "draft_opened",
                            "source_mail_ref": reply_ref,
                            "source_id": "not an id Mail gives an email",
                            "to": "ravi@example.com",
                            "recipient_display": "Ravi",
                            "subject": "Re: Catchup",
                            "body": "Tuesday 3pm works.",
                        },
                    )
                )
            ],
        ),
    )
    raw_reply = encode_native_chat_output(reply_event)
    parsed_reply = json.loads(raw_reply.removeprefix(b"data: "))
    reply_fr = parsed_reply["content"]["parts"][0]["functionResponse"]
    assert reply_fr["name"] == "open_gmail_reply_draft"
    assert reply_fr["response"]["source_mail_ref"] == reply_ref
    assert "source_id" not in reply_fr["response"]
    assert reply_fr["response"]["body"] == "Tuesday 3pm works."

    # Forward draft emits envelope + draft body cleanly.
    fwd_event = Event(
        id="evt-fwd-1",
        invocation_id="inv-fwd-1",
        author="one",
        content=types.Content(
            role="user",
            parts=[
                types.Part(
                    function_response=types.FunctionResponse(
                        id="call-fwd-1",
                        name="open_gmail_forward_draft",
                        response={
                            "status": "draft_opened",
                            "envelope": {"to": "ca@example.com", "cc": "", "subject": "Fwd: Tax"},
                            "draft": {
                                "instruction": "Forward: Fwd: Tax",
                                "to": "ca@example.com",
                                "cc": "",
                                "bcc": "",
                                "subject": "Fwd: Tax",
                                "body": "FYI\n\nOriginal invoice",
                            },
                            "attachments_omitted": ["inv.pdf"],
                        },
                    )
                )
            ],
        ),
    )
    raw_fwd = encode_native_chat_output(fwd_event)
    parsed_fwd = json.loads(raw_fwd.removeprefix(b"data: "))
    fwd_fr = parsed_fwd["content"]["parts"][0]["functionResponse"]
    assert fwd_fr["name"] == "open_gmail_forward_draft"
    assert fwd_fr["response"]["draft"]["body"] == "FYI\n\nOriginal invoice"
    assert fwd_fr["response"]["attachments_omitted"] == ["inv.pdf"]

    # Refusals do NOT emit an open-draft frame, while connect_required still emits a connector card.
    refused_event = Event(
        id="evt-refused",
        invocation_id="inv-refused",
        author="one",
        content=types.Content(
            role="user",
            parts=[
                types.Part.from_function_response(
                    name="open_gmail_email_draft",
                    response={"status": "recipient_choice_needed", "choices": []},
                )
            ],
        ),
    )
    assert encode_native_chat_output(refused_event) == b""

    connect_event = Event(
        id="evt-connect",
        invocation_id="inv-connect",
        author="one",
        content=types.Content(
            role="user",
            parts=[
                types.Part.from_function_response(
                    name="open_gmail_email_draft",
                    response={"status": "connect_required", "message": "Connect Gmail."},
                )
            ],
        ),
    )
    raw_connect = encode_native_chat_output(connect_event)
    assert b"validated_a2ui_json" in raw_connect


@pytest.mark.parametrize("status", ["sent", "already_sent", "outcome_unknown", "failed"])
def test_a_typed_send_tells_the_app_only_which_draft_it_used(status) -> None:
    """The open card for that draft must stop offering Send, so the app has to hear about it."""
    import json

    from google.adk.events import Event

    draft_id = "gmod_" + "d" * 32

    def encode(name: str, response: dict) -> bytes:
        part = types.Part(
            function_response=types.FunctionResponse(id="call-1", name=name, response=response)
        )
        content = types.Content(role="user", parts=[part])
        return encode_native_chat_output(
            Event(id="evt", invocation_id="inv", author="one", content=content)
        )

    opened = encode(
        "open_gmail_email_draft",
        {
            "status": "draft_opened",
            "envelope": {"to": "pat@example.com"},
            "draft": {"body": "Hi", "proposalId": draft_id},
        },
    )
    draft = json.loads(opened.removeprefix(b"data: "))["content"]["parts"][0]["functionResponse"]
    assert draft["response"]["draft"]["proposalId"] == draft_id

    raw = encode(
        "gmail_manage_drafts",
        {"status": status, "proposal_id": draft_id, "to": "pat@example.com", "subject": "Private"},
    )
    if status == "failed":
        assert raw == b""
        return
    sent = json.loads(raw.removeprefix(b"data: "))["content"]["parts"][0]["functionResponse"]
    assert sent["response"] == {"status": status, "proposal_id": draft_id}


def test_matched_mail_card_gated_off_for_receipts_single_reads_and_question_searches() -> None:
    """Cause 4: spend/receipt scans, thread/message reads, and question lookups emit zero Matched mail cards."""
    from hushh_mcp.one_adk.native_chat_output import _enriched_tool_a2ui_surfaces

    twelve_sources = [
        {
            "source_ref": f"mail:{idx}",
            "thread_id": f"thread-{idx}",
            "subject": f"Pinterest alert {idx}",
            "sender": "Pinterest",
            "snippet": "Pins you might like",
            "account_email": "owner@hussh.si",
        }
        for idx in range(1, 13)
    ]

    # 1. Receipt/spend scan emits zero Matched mail cards even with 12 live_sources.
    assert (
        _enriched_tool_a2ui_surfaces(
            "gmail_scan_receipts",
            {
                "status": "ok",
                "totals_by_currency": {"USD": "142.50"},
                "live_sources": twelve_sources,
            },
        )
        == []
    )

    # 2. Thread and single-message reads emit zero Matched mail cards.
    for tool_name in ("gmail_read_thread", "gmail_read_message"):
        assert (
            _enriched_tool_a2ui_surfaces(
                tool_name,
                {"status": "ok", "live_sources": twelve_sources[:3]},
            )
            == []
        )

    # 3. Single-item search lookup emits zero Matched mail cards even with show_list.
    assert (
        _enriched_tool_a2ui_surfaces(
            "gmail_search_mail",
            {
                "status": "ok",
                "presentation_intent": "show_list",
                "live_sources": twelve_sources[:1],
            },
        )
        == []
    )

    # 4. Non-list presentation_intent emits zero Matched mail cards.
    assert (
        _enriched_tool_a2ui_surfaces(
            "gmail_search_mail",
            {
                "status": "ok",
                "presentation_intent": "answer_question",
                "live_sources": twelve_sources,
                "structured": {"metadata_only": True},
            },
        )
        == []
    )

    # 5. Semantic body-hydrated search (spend/follow-up answer) emits zero Matched mail cards.
    assert (
        _enriched_tool_a2ui_surfaces(
            "gmail_search_mail",
            {
                "status": "ok",
                "semantic_reranked": True,
                "live_sources": twelve_sources,
                "structured": {"metadata_only": False},
            },
        )
        == []
    )

    # 6. Empty live_sources emits zero Matched mail cards.
    assert (
        _enriched_tool_a2ui_surfaces(
            "gmail_list_needs_reply",
            {"status": "ok", "live_sources": []},
        )
        == []
    )


def test_matched_mail_card_deduplicates_threads_and_caps_compactly() -> None:
    """Cause 4: explicit mail list/browse cards deduplicate threads and stay capped at 5 rows."""
    from hushh_mcp.one_adk.native_chat_output import _enriched_tool_a2ui_surfaces

    # Duplicate thread_id rows + Re:/Fwd: subject duplicates collapse to unique threads.
    dup_sources = [
        {
            "source_ref": "mail:1",
            "thread_id": "t-alpha",
            "subject": "Q4 Plan",
            "sender": "Priya",
            "snippet": "Latest reply",
            "account_email": "owner@hussh.si",
        },
        {
            "source_ref": "mail:2",
            "thread_id": "t-alpha",
            "subject": "Re: Q4 Plan",
            "sender": "Priya",
            "snippet": "Earlier reply",
            "account_email": "owner@hussh.si",
        },
        {
            "source_ref": "mail:3",
            "thread_id": "t-alpha",
            "subject": "Q4 Plan",
            "sender": "Priya",
            "snippet": "Original note",
            "account_email": "owner@hussh.si",
        },
        {
            "source_ref": "mail:4",
            "subject": "Re: Board Deck",
            "sender": "Manish",
            "snippet": "Updated slides",
            "account_email": "owner@hussh.si",
        },
        {
            "source_ref": "mail:5",
            "subject": "Board Deck",
            "sender": "Manish",
            "snippet": "First draft",
            "account_email": "owner@hussh.si",
        },
        {
            "source_ref": "mail:6",
            "thread_id": "t-gamma",
            "subject": "Investor intro",
            "sender": "Asha",
            "snippet": "Can we meet Thursday?",
            "account_email": "owner@hussh.si",
        },
    ]

    surfaces = _enriched_tool_a2ui_surfaces(
        "gmail_list_needs_reply",
        {"status": "ok", "live_sources": dup_sources},
    )
    assert len(surfaces) == 1
    table = next(
        c for c in surfaces[0]["createSurface"]["components"] if c.get("component") == "DataTable"
    )
    assert len(table["rows"]) == 3
    assert [row[0] for row in table["rows"]] == ["Q4 Plan", "Re: Board Deck", "Investor intro"]

    # Three messages all from one thread collapse to 1 thread -> no card spam.
    assert (
        _enriched_tool_a2ui_surfaces(
            "gmail_list_needs_reply",
            {"status": "ok", "live_sources": dup_sources[:3]},
        )
        == []
    )

    # Ten distinct threads in an explicit show_list search cap compactly at 5 rows.
    ten_distinct = [
        {
            "source_ref": f"mail:{idx}",
            "thread_id": f"thread-{idx}",
            "subject": f"Topic {idx}",
            "sender": f"Sender {idx}",
            "snippet": f"Preview {idx}",
        }
        for idx in range(1, 11)
    ]
    capped = _enriched_tool_a2ui_surfaces(
        "gmail_search_mail",
        {
            "status": "ok",
            "presentation_intent": "show_list",
            "live_sources": ten_distinct,
        },
    )
    assert len(capped) == 1
    capped_table = next(
        c for c in capped[0]["createSurface"]["components"] if c.get("component") == "DataTable"
    )
    assert len(capped_table["rows"]) == 5


def test_sensitive_code_reveal_otp_card_always_emits_without_matched_mail_spam() -> None:
    """Cause 4: OTP reveal surfaces remain unconditional on all direct mail read tools."""
    from hushh_mcp.one_adk.native_chat_output import _enriched_tool_a2ui_surfaces

    otp_payload = {
        "status": "ok",
        "presentation_intent": "show_list",
        "sensitive_code_reveal": {
            "secretRef": "one_secret_ref:otp_123",
            "sender": "Chase Security",
        },
        "live_sources": [
            {"source_ref": "mail:1", "thread_id": "t1", "subject": "Code", "sender": "Chase"},
            {"source_ref": "mail:2", "thread_id": "t2", "subject": "Promo", "sender": "Shop"},
        ],
    }
    for tool_name in ("gmail_search_mail", "gmail_read_thread", "gmail_read_message"):
        surfaces = _enriched_tool_a2ui_surfaces(tool_name, otp_payload)
        assert len(surfaces) == 1
        surface = surfaces[0]["createSurface"]
        assert surface["dataModel"]["surfaceKind"] == "sensitive_code"
        otp_field = next(c for c in surface["components"] if c.get("component") == "OtpField")
        assert otp_field["secretRef"] == "one_secret_ref:otp_123"


def test_mail_draft_review_surface_rejects_empty_placeholder_and_unsealed_drafts() -> None:
    """Never emit empty static Review email draft cards or unsealed mail.review_send surfaces."""
    valid_pid = "gmod_SealedMailProposal_1234567890"

    # Reject missing/placeholder recipient
    for bad_to in ("", "   ", "Recipient", "(No recipient)", "Alex without email"):
        with pytest.raises(ValueError, match="recipient"):
            build_mail_draft_review_surface(
                to_Summary=bad_to,
                subject="Q4 Sync",
                body_preview="Ready to share.",
                proposal_id=valid_pid,
            )

    # Reject placeholder "(No subject)" or completely empty subject + body
    with pytest.raises(ValueError, match="subject"):
        build_mail_draft_review_surface(
            to_Summary="alice@example.com",
            subject="(No subject)",
            body_preview="Body text",
            proposal_id=valid_pid,
        )
    with pytest.raises(ValueError, match="subject or body"):
        build_mail_draft_review_surface(
            to_Summary="alice@example.com",
            subject="",
            body_preview="",
            proposal_id=valid_pid,
        )

    # Reject missing or non-gmod_ proposal_id
    for bad_pid in (None, "", "draft_01", "gcal_1234567890abcdef"):
        with pytest.raises(ValueError, match="proposal_id"):
            build_mail_draft_review_surface(
                to_Summary="alice@example.com",
                subject="Q4 Sync",
                body_preview="Ready to share.",
                draft_id="draft_01",
                proposal_id=bad_pid,
            )

    # Valid server-sealed mail draft card populates dataModel and binds both actions to proposal_id
    valid = build_mail_draft_review_surface(
        to_Summary="alice@example.com",
        subject="Q4 Sync",
        body_preview="See you Thursday at 2 PM.",
        account_email="owner@hussh.si",
        proposal_id=valid_pid,
    )
    assert "—" not in json.dumps(valid)
    dm = valid["createSurface"]["dataModel"]
    assert dm["surfaceKind"] == "mail_draft"
    assert dm["proposalId"] == valid_pid
    assert dm["to"] == "alice@example.com"
    assert dm["subject"] == "Q4 Sync"
    assert dm["body"] == "See you Thursday at 2 PM."
    assert dm["accountEmail"] == "owner@hussh.si"
    actions = next(
        c["actions"] for c in valid["createSurface"]["components"] if c["component"] == "ActionRow"
    )
    assert [a["intent"] for a in actions] == [
        f"mail.open_draft:{valid_pid}",
        f"mail.review_send:{valid_pid}",
    ]

    # Raw LLM-authored empty/unsealed Review email draft card is rejected by validate_surface_message and send_a2ui_json_to_client
    ctx = _dummy_tool_context()
    for bad_surface in (
        {
            "version": "1.0",
            "createSurface": {
                "surfaceId": "bad_empty_draft",
                "catalogId": ONE_A2UI_CATALOG_ID,
                "components": [
                    {
                        "id": "root",
                        "component": "SurfaceCard",
                        "title": "Review email draft",
                        "capabilityAccent": "mail",
                        "children": ["meta", "actions"],
                    },
                    {
                        "id": "meta",
                        "component": "KeyValueList",
                        "rows": [
                            {"label": "To", "value": "Recipient"},
                            {"label": "Subject", "value": "(No subject)"},
                        ],
                    },
                    {
                        "id": "actions",
                        "component": "ActionRow",
                        "align": "end",
                        "actions": [
                            {
                                "label": "Open composer",
                                "intent": "mail.open_draft",
                                "variant": "outline",
                                "density": "default",
                            },
                            {
                                "label": "Review and send",
                                "intent": "mail.review_send",
                                "variant": "primary",
                                "density": "default",
                            },
                        ],
                    },
                ],
                "dataModel": {"surfaceKind": "mail_draft"},
            },
        },
        {
            "version": "1.0",
            "createSurface": {
                "surfaceId": "bad_unsealed_draft",
                "catalogId": ONE_A2UI_CATALOG_ID,
                "components": [
                    {
                        "id": "root",
                        "component": "SurfaceCard",
                        "title": "Review email draft",
                        "capabilityAccent": "mail",
                        "children": ["meta", "actions"],
                    },
                    {
                        "id": "meta",
                        "component": "KeyValueList",
                        "rows": [
                            {"label": "To", "value": "alice@example.com"},
                            {"label": "Subject", "value": "Hello"},
                        ],
                    },
                    {
                        "id": "actions",
                        "component": "ActionRow",
                        "align": "end",
                        "actions": [
                            {
                                "label": "Review and send",
                                "intent": "mail.review_send:draft_01",
                                "variant": "primary",
                                "density": "default",
                            },
                        ],
                    },
                ],
                "dataModel": {
                    "surfaceKind": "mail_draft",
                    "to": "alice@example.com",
                    "subject": "Hello",
                },
            },
        },
    ):
        with pytest.raises(ValueError):
            validate_surface_message(bad_surface)
        res = send_a2ui_json_to_client(ctx, a2ui_json=bad_surface)
        assert res["status"] == "invalid_a2ui_surface"
