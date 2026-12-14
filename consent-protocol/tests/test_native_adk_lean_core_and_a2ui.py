# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""End-to-end regression suite for the Lean Core Native ADK + Morphy-One A2UI v1.0 harness."""

from __future__ import annotations

import json
from types import SimpleNamespace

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


def test_dev_schedule_preview_delivers_reviewable_terms_without_a_standalone_card(monkeypatch):
    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "dev")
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
    assert decoded["content"]["parts"] == [
        {"functionResponse": {"name": "propose_pod_schedule", "response": proposal}}
    ]
    assert proposal["ends_at"] == "2026-12-28T15:30:00+00:00"

    # An inclusive final date must include that morning's run. The storage
    # contract rejects every slot at or after the authorization cutoff.
    recurring = ("Morning note", "Return one line", "daily", "2026-12-13T03:50:00+05:30")
    inclusive = propose_pod_schedule(*recurring, "Asia/Kolkata", "2026-12-22")
    assert inclusive["ends_at"] == "2026-12-22T18:30:00+00:00"
    assert "ends_at" not in propose_pod_schedule(*recurring, "Asia/Kolkata", "2026-02-30")
    assert "ends_at" not in propose_pod_schedule(*recurring, "Invalid/Zone", "2026-12-22")


def test_native_chat_output_projects_a2ui_surfaces_from_enriched_tool_completions(
    monkeypatch,
) -> None:
    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "uat")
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
            "propose_pod_schedule",
            propose_pod_schedule(
                title="Weekly Portfolio Digest",
                instruction="Compile weekly portfolio movers.",
                repeat="weekly",
                run_at="2026-12-14T07:30:00-08:00",
                timezone_name="America/Los_Angeles",
            ),
            "schedule_proposal",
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


def test_tier0_lean_core_budget_13_skills_and_parallel_a2ui_read_boundary() -> None:
    assert len(EXPECTED_ONE_SKILL_NAMES) == 15
    skills = load_one_domain_skills()
    assert len(skills) == 15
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
    assert 8192 <= len(static_a) <= 12_000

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


@pytest.mark.asyncio
async def test_calendar_datetime_dict_formatting_everyday_persona_and_complementarity() -> None:
    import json

    from hushh_mcp.one_adk.chat_adk_app import _NativeVisualComplementarityPlugin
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
    assert "Mon, Dec 14 · All day" in schedule_json
    assert '"Confirmed"' in schedule_json
    assert '"Tentative"' in schedule_json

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

    # 4. Complementarity plugin stamps `_ui_surface` when deterministic card is projected
    plugin = _NativeVisualComplementarityPlugin()
    fake_tool = SimpleNamespace(name="calendar_events")
    fake_ctx = SimpleNamespace(state={"temp:one_native_visual_chat": True})
    updated = await plugin.after_tool_callback(
        tool=fake_tool,
        tool_args={},
        tool_context=fake_ctx,
        result={
            "status": "ok",
            "events": [
                {
                    "summary": "Standup",
                    "start": {"dateTime": "2026-12-12T09:00:00-08:00"},
                }
            ],
        },
    )
    assert isinstance(updated, dict)
    assert updated["_ui_surface"]["rendered"] is True


@pytest.mark.asyncio
async def test_iphone_208_cross_seam_proposal_draft_and_visual_contract(monkeypatch) -> None:
    """Every proposal, draft, and visual tool survives after_tool_callback -> encode_native_chat_output.

    Verifies:
    1. Device-owned proposals (Location, Goals, Pod Schedules, File Schedules) never receive
       `_ui_surface` from `_NativeVisualComplementarityPlugin`, and their validators also strip
       `_ui_surface` defensively while preserving `extra="forbid"` for untrusted fields.
    2. Calendar proposal cards read top-level `proposal_id`, convert UTC times into owner-local
       timezones, and compute exact duration (`15 min`, never `"Event"`).
    3. Schedule/reminder cards format `run_at` in the schedule's local timezone (`9:00 AM PST`,
       never UTC `5:00 PM`) and project controls in non-dev environments too.
    4. Mail draft cards populate To/Subject/body preview from `open_gmail_email_draft` (and
       `state_delta` pending directives) without leaking draft text into durable directives;
       Matched Mail cards expose direct `Open mail` URLs on both `messages` and `items`.
    5. Direct Message drafts (`propose_send_message`) emit a validated `message_draft` card
       with `messages.cancel_send:<id>` and `messages.send_confirm:<id>`.
    6. Every emitted A2UI action intent matches `/^[a-z][a-zA-Z0-9_.:-]{1,159}$/`.
    """
    import re
    from unittest.mock import AsyncMock

    from hushh_mcp.one_adk import (
        agent_tree,
        email_draft_recipients,
        email_draft_tool,
    )
    from hushh_mcp.one_adk.chat_adk_app import _NativeVisualComplementarityPlugin
    from hushh_mcp.one_adk.file_schedule_proposal import propose_file_schedule
    from hushh_mcp.one_adk.goal_plan_proposal import (
        goal_plan_proposal_from_result,
        propose_goal_plan,
        review_saved_goal_workspace,
    )
    from hushh_mcp.one_adk.location_chat_proposal import (
        location_chat_proposal_from_result,
        propose_location_action,
    )
    from hushh_mcp.one_adk.morphy_a2ui import build_message_draft_surface
    from hushh_mcp.one_adk.pod_schedule_proposal import (
        pod_schedule_proposal_from_result,
    )
    from hushh_mcp.one_adk.state_keys import STATE_PENDING_DIRECTIVE

    intent_re = re.compile(r"^[a-z][a-zA-Z0-9_.:-]{1,159}$")
    plugin = _NativeVisualComplementarityPlugin()
    visual_ctx = SimpleNamespace(state={"temp:one_native_visual_chat": True})

    def _event_for(
        tool_name: str,
        response: dict,
        *,
        state_delta: dict | None = None,
    ) -> SimpleNamespace:
        return SimpleNamespace(
            id="evt_cross_seam",
            invocation_id="inv_cross_seam",
            author="one",
            partial=False,
            actions=SimpleNamespace(state_delta=state_delta or {}),
            content=types.Content(
                role="user",
                parts=[types.Part.from_function_response(name=tool_name, response=response)],
            ),
        )

    def _collect_intents(decoded_event: dict) -> list[str]:
        found: list[str] = []
        for part in decoded_event.get("content", {}).get("parts", []):
            fn = part.get("functionResponse") or {}
            if fn.get("name") != "send_a2ui_json_to_client":
                continue
            for msg in fn.get("response", {}).get("validated_a2ui_json", []):
                validate_surface_message(msg)
                for comp in msg["createSurface"]["components"]:
                    if comp.get("component") == "ActionRow":
                        for act in comp.get("actions") or []:
                            found.append(act["intent"])
        return found

    def _decode_data_frame(raw: bytes) -> dict:
        for block in raw.decode("utf-8").split("\n\n"):
            if block.startswith("data: "):
                return json.loads(block[len("data: ") :])
        raise AssertionError(f"Expected SSE data frame, got {raw!r}")

    # 1. Location proposal survives after_tool_callback -> encode_native_chat_output
    loc_proposal = propose_location_action("share_live", ["Kushal"], duration_hours=1)
    assert (
        await plugin.after_tool_callback(
            tool=SimpleNamespace(name="propose_location_action"),
            tool_args={},
            tool_context=visual_ctx,
            result=loc_proposal,
        )
        is None
    )
    # Defensive strip tolerates _ui_surface while still rejecting untrusted extra fields
    assert (
        location_chat_proposal_from_result({**loc_proposal, "_ui_surface": {"rendered": True}})
        == loc_proposal
    )
    assert location_chat_proposal_from_result({**loc_proposal, "latitude": 37.7}) is None
    loc_raw = encode_native_chat_output(
        _event_for("propose_location_action", loc_proposal), location_chat_review=True
    )
    assert _decode_data_frame(loc_raw)["content"]["parts"] == [
        {"functionResponse": {"name": "propose_location_action", "response": loc_proposal}}
    ]
    assert encode_native_chat_output(_event_for("propose_location_action", loc_proposal)) == b""

    # 2. Goal plan + saved workspace + file schedule skip _ui_surface and strip defensively
    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "dev")
    goal_proposal = propose_goal_plan(
        "Ship Build 209",
        "Zero regressions on iPhone",
        ["Verify location", "Verify calendar"],
    )
    ws_offer = review_saved_goal_workspace(
        "goal",
        "view",
        tool_context=SimpleNamespace(state={"temp:one_execution_surface": "typed_chat"}),
    )
    file_sched = propose_file_schedule("2026-12-14T09:00:00-08:00", "weekly")
    for name, res in (
        ("propose_goal_plan", goal_proposal),
        ("review_saved_goal_workspace", ws_offer),
        ("propose_file_schedule", file_sched),
    ):
        assert (
            await plugin.after_tool_callback(
                tool=SimpleNamespace(name=name),
                tool_args={},
                tool_context=visual_ctx,
                result=res,
            )
            is None
        )
    assert (
        goal_plan_proposal_from_result({**goal_proposal, "_ui_surface": {"rendered": True}})
        == goal_proposal
    )
    goal_raw = encode_native_chat_output(_event_for("propose_goal_plan", goal_proposal))
    assert _decode_data_frame(goal_raw)["content"]["parts"] == [
        {"functionResponse": {"name": "propose_goal_plan", "response": goal_proposal}}
    ]

    # 3. Calendar proposal: top-level proposal_id + UTC->PST timezone + exact 15 min duration
    cal_payload = {
        "status": "confirmation_required",
        "proposal_id": "gcal_MixedCaseToken_15minTest",
        "plan": {
            "title": "Quick Sync",
            "start_at": "2026-12-14T17:00:00Z",
            "end_at": "2026-12-14T17:15:00Z",
            "time_zone": "America/Los_Angeles",
            "attendees": ["ivy@example.com"],
        },
    }
    cal_after = await plugin.after_tool_callback(
        tool=SimpleNamespace(name="propose_calendar_event"),
        tool_args={},
        tool_context=visual_ctx,
        result=cal_payload,
    )
    assert isinstance(cal_after, dict) and cal_after["_ui_surface"]["rendered"] is True
    cal_decoded = _decode_data_frame(
        encode_native_chat_output(_event_for("propose_calendar_event", cal_after))
    )
    cal_surface = cal_decoded["content"]["parts"][0]["functionResponse"]["response"][
        "validated_a2ui_json"
    ][0]["createSurface"]
    cal_comps = {c["id"]: c for c in cal_surface["components"]}
    cal_metrics = {i["label"]: i["value"] for i in cal_comps["time_block_metrics"]["items"]}
    assert cal_metrics == {
        "Date": "Mon, Dec 14",
        "Window": "9:00 AM - 9:15 AM PST",
        "Duration": "15 min",
    }
    assert cal_surface["dataModel"]["proposalId"] == "gcal_MixedCaseToken_15minTest"
    cal_intents = _collect_intents(cal_decoded)
    assert "calendar.confirm_proposal:gcal_MixedCaseToken_15minTest" in cal_intents
    assert all(intent_re.fullmatch(intent) for intent in cal_intents)

    # 4. Pod schedule & control: local PST rendering (never UTC 5:00 PM) + non-dev control card
    sched_proposal = propose_pod_schedule(
        title="Call mom",
        instruction="Remind me to call mom at 9 AM.",
        repeat="once",
        run_at="2026-12-14T09:00:00-08:00",
        timezone_name="America/Los_Angeles",
    )
    assert (
        await plugin.after_tool_callback(
            tool=SimpleNamespace(name="propose_pod_schedule"),
            tool_args={},
            tool_context=visual_ctx,
            result=sched_proposal,
        )
        is None
    )
    assert (
        pod_schedule_proposal_from_result({**sched_proposal, "_ui_surface": {"rendered": True}})
        == sched_proposal
    )
    sched_ctrl = review_pod_schedule_control(
        "cancel",
        query="Call mom",
        tool_context=SimpleNamespace(state={"temp:one_execution_surface": "typed_chat"}),
    )
    assert (
        await plugin.after_tool_callback(
            tool=SimpleNamespace(name="review_pod_schedule_control"),
            tool_args={},
            tool_context=visual_ctx,
            result=sched_ctrl,
        )
        is None
    )
    assert (
        pod_schedule_control_from_result({**sched_ctrl, "_ui_surface": {"rendered": True}})
        == sched_ctrl
    )
    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "uat")
    sched_decoded = _decode_data_frame(
        encode_native_chat_output(_event_for("propose_pod_schedule", sched_proposal))
    )
    sched_surface = sched_decoded["content"]["parts"][0]["functionResponse"]["response"][
        "validated_a2ui_json"
    ][0]["createSurface"]
    sched_metrics = {i["label"]: i["value"] for i in sched_surface["components"][1]["items"]}
    assert sched_metrics["Cadence"] == "Once · Mon, Dec 14 · 9:00 AM PST"
    assert "5:00 PM" not in json.dumps(sched_surface)
    assert sched_metrics["Timezone"] == "America/Los_Angeles"
    sched_intents = _collect_intents(sched_decoded)
    assert sched_intents and all(intent_re.fullmatch(intent) for intent in sched_intents)

    ctrl_decoded = _decode_data_frame(
        encode_native_chat_output(_event_for("review_pod_schedule_control", sched_ctrl))
    )
    ctrl_surface = ctrl_decoded["content"]["parts"][0]["functionResponse"]["response"][
        "validated_a2ui_json"
    ][0]["createSurface"]
    assert ctrl_surface["dataModel"]["surfaceKind"] == "schedule_proposal"
    assert "Call mom" in ctrl_surface["components"][0]["title"]
    assert all(intent_re.fullmatch(intent) for intent in _collect_intents(ctrl_decoded))

    # 5. Mail draft card populates To/Subject/body preview & Matched Mail exposes Open mail links
    monkeypatch.setattr(
        email_draft_recipients,
        "ConnectionsService",
        lambda: SimpleNamespace(
            list_connections=lambda _uid: [
                {"displayName": "Ivy Liu", "email": "ivy.liu@example.com"}
            ]
        ),
    )
    monkeypatch.setattr(email_draft_tool, "gmail_send_readiness", AsyncMock(return_value="ready"))
    draft_state: dict = {
        STATE_USER_ID: "owner-1",
        "temp:one_execution_surface": "typed_chat",
        "temp:hussh:email_draft_envelope": True,
    }
    draft_res = await agent_tree.open_gmail_email_draft(
        "Draft a reply to Ivy Liu",
        SimpleNamespace(state=draft_state),
        recipient_names="Ivy Liu",
        subject="Re: Architecture sync",
        body="Hi Ivy, Tuesday at 10 AM PST works great.",
    )
    assert draft_res["status"] == "draft_opened"
    assert "subject" not in draft_state[f"{STATE_PENDING_DIRECTIVE}:gmail_email_draft"]["payload"]
    draft_after = await plugin.after_tool_callback(
        tool=SimpleNamespace(name="open_gmail_email_draft"),
        tool_args={},
        tool_context=visual_ctx,
        result=draft_res,
    )
    assert isinstance(draft_after, dict) and draft_after["_ui_surface"]["rendered"] is True
    draft_decoded = _decode_data_frame(
        encode_native_chat_output(
            _event_for("open_gmail_email_draft", draft_after, state_delta=draft_state)
        )
    )
    draft_surface = draft_decoded["content"]["parts"][0]["functionResponse"]["response"][
        "validated_a2ui_json"
    ][0]["createSurface"]
    draft_comps = {c["id"]: c for c in draft_surface["components"]}
    draft_rows = {r["label"]: r["value"] for r in draft_comps["draft_meta"]["rows"]}
    assert draft_rows["To"] == "ivy.liu@example.com"
    assert draft_rows["Subject"] == "Re: Architecture sync"
    assert "Tuesday at 10 AM PST" in draft_comps["draft_body"]["text"]
    assert draft_surface["dataModel"]["to"] == "ivy.liu@example.com"
    assert draft_surface["dataModel"]["subject"] == "Re: Architecture sync"
    assert all(intent_re.fullmatch(intent) for intent in _collect_intents(draft_decoded))

    mail_search_res = {
        "status": "ok",
        "live_sources": [
            {
                "subject": "Notes: Product Sync",
                "sender": "Gemini <gemini-notes@google.com>",
                "received_at_local": "2026-12-13T10:30:00-08:00",
                "snippet": "Action items for Kushal and Ivy.",
                "thread_id": "19a1b2c3d4e5f601",
                "account_email": "owner@hussh.si",
            }
        ],
    }
    mail_after = await plugin.after_tool_callback(
        tool=SimpleNamespace(name="gmail_search_mail"),
        tool_args={},
        tool_context=visual_ctx,
        result=mail_search_res,
    )
    assert isinstance(mail_after, dict)
    assert "Action items" in mail_after["_ui_surface"]["rule"]
    assert "Open mail" in mail_after["_ui_surface"]["rule"]
    assert "\u2014" not in mail_after["_ui_surface"]["rule"]
    assert "\u2013" not in mail_after["_ui_surface"]["rule"]
    mail_decoded = _decode_data_frame(
        encode_native_chat_output(_event_for("gmail_search_mail", mail_after))
    )
    mail_surface = mail_decoded["content"]["parts"][0]["functionResponse"]["response"][
        "validated_a2ui_json"
    ][0]["createSurface"]
    mail_dm = mail_surface["dataModel"]
    expected_url = "https://mail.google.com/mail/u/0/#all/19a1b2c3d4e5f601"
    assert mail_dm["messages"][0]["openMailUrl"] == expected_url
    assert mail_dm["items"][0]["gmailUrl"] == expected_url
    assert mail_dm["items"][0]["openUrl"] == expected_url

    # 6. Direct message draft (`propose_send_message`) emits validated card + intents + directive
    dm_payload = {
        "status": "confirmation_required",
        "type": "messages.send_proposal",
        "channel": "one_direct_message",
        "proposal_id": "dm_send_0123456789abcdef0123",
        "conversation_id": "conv-priya-01",
        "recipient_name": "Priya Nair",
        "body": "See you at 5 PM!",
        "directive": {
            "kind": "action",
            "payload": {
                "actionId": "messages.send_direct",
                "type": "messages.send_confirm",
                "proposalId": "dm_send_0123456789abcdef0123",
                "recipientName": "Priya Nair",
                "body": "See you at 5 PM!",
            },
        },
    }
    dm_after = await plugin.after_tool_callback(
        tool=SimpleNamespace(name="propose_send_message"),
        tool_args={},
        tool_context=visual_ctx,
        result=dm_payload,
    )
    assert isinstance(dm_after, dict) and dm_after["_ui_surface"]["rendered"] is True
    dm_raw = encode_native_chat_output(_event_for("propose_send_message", dm_after))
    assert b"event: client_directive\n" in dm_raw
    dm_decoded = _decode_data_frame(dm_raw)
    dm_surface = dm_decoded["content"]["parts"][0]["functionResponse"]["response"][
        "validated_a2ui_json"
    ][0]["createSurface"]
    assert dm_surface["dataModel"]["surfaceKind"] == "message_draft"
    dm_intents = _collect_intents(dm_decoded)
    assert dm_intents == [
        "messages.cancel_send:dm_send_0123456789abcdef0123",
        "messages.send_confirm:dm_send_0123456789abcdef0123",
    ]
    assert all(intent_re.fullmatch(intent) for intent in dm_intents)
    direct_msg_card = build_message_draft_surface(
        recipient_name="Priya Nair",
        body="See you at 5 PM!",
        proposal_id="dm_send_0123456789abcdef0123",
    )
    assert validate_surface_message(direct_msg_card)["version"] == "1.0"
