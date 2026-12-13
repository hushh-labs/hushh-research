# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Contract tests for the Morphy-One Google A2UI v1.0 catalog and builders."""

from __future__ import annotations

from pathlib import Path

import pytest

from hushh_mcp.one_adk.morphy_a2ui import (
    ONE_A2UI_CATALOG_ID,
    build_browser_live_preview_surface,
    build_counter_offer_confirmation_surface,
    build_deliverable_preview_surface,
    build_fulfillment_choice_surface,
    build_mail_brief_surface,
    build_open_ended_ask_surface,
    build_owner_arrival_surface,
    build_portfolio_optimizer_surface,
    build_revoke_answer_confirmation_surface,
    build_stock_decision_surface,
    build_vault_blob_release_surface,
    catalog_component_names,
    load_morphy_one_a2ui_catalog,
    validate_surface_message,
)
from hushh_mcp.one_adk.native_chat_output import _mail_brief_surface, _read_only_visual_message


def test_morphy_one_catalog_synced_across_monorepo() -> None:
    repo_root = Path(__file__).resolve().parents[2]
    canonical = (repo_root / "contracts/a2ui/morphy-one.v1.catalog.json").read_text(
        encoding="utf-8"
    )
    backend_copy = (
        repo_root / "consent-protocol/contracts/a2ui/morphy-one.v1.catalog.json"
    ).read_text(encoding="utf-8")
    frontend_copy = (
        repo_root / "hushh-webapp/contracts/a2ui/morphy-one.v1.catalog.json"
    ).read_text(encoding="utf-8")

    assert backend_copy.replace("\r\n", "\n") == canonical.replace("\r\n", "\n")
    assert frontend_copy.replace("\r\n", "\n") == canonical.replace("\r\n", "\n")

    catalog = load_morphy_one_a2ui_catalog()
    assert catalog["catalogId"] == ONE_A2UI_CATALOG_ID
    assert len(catalog_component_names()) == 66


def test_all_morphy_one_builders_emit_valid_v1_surfaces() -> None:
    surfaces = [
        build_open_ended_ask_surface(
            recipient_name="Manish Kumar",
            question="Latest Schwab brokerage statements",
            purpose="Quarterly portfolio review",
            format_preference="pdf",
            period_start="2026-10-01",
            period_end="2026-11-28",
            offered_amount_cents=2500,
            institution_name="Charles Schwab",
        ),
        build_owner_arrival_surface(
            request_id="req_1234567890abcdef",
            requester_name="Chris Mercer",
            question="Latest Schwab brokerage statements",
            format_preference="pdf",
            offered_amount_cents=2500,
        ),
        build_fulfillment_choice_surface(
            request_id="req_1234567890abcdef",
            requester_name="Chris Mercer",
            institution_name="Charles Schwab",
            format_preference="pdf",
        ),
        build_vault_blob_release_surface(
            request_id="req_1234567890abcdef",
            requester_name="Chris Mercer",
            file_name="schwab-brokerage-statement-2026-11.pdf",
            institution_name="Charles Schwab",
            offered_amount_cents=2500,
        ),
        build_browser_live_preview_surface(
            task_id="browser_1234567890abcdef",
            title="Schwab Statements",
            origin="https://client.schwab.com",
            phase="needs_owner",
        ),
        build_deliverable_preview_surface(
            file_id="file_1234567890abcdef",
            file_name="2025ltr.pdf",
            mime_type="application/pdf",
            byte_size=91423,
            summary="Official 2025 shareholder letter.",
        ),
        build_counter_offer_confirmation_surface(
            request_id="req_1234567890abcdef",
            counterpart_name="Chris Mercer",
            question="Official 2025 shareholder letter PDF",
            proposed_amount_cents=1200,
            current_amount_cents=500,
        ),
        build_portfolio_optimizer_surface(
            overall_score=78,
            risk_profile="balanced",
            currency="USD",
            observation_date="2026-12-11",
            health_radar=[{"dimension": "Diversification", "score": 82, "detail": "12 holdings"}],
            losers=[{"symbol": "JNJ", "unrealized_gain_loss_pct": -7.4}],
        ),
        build_stock_decision_surface(
            ticker="NVDA",
            decision="BUY",
            conviction=0.78,
            company_name="NVIDIA Corporation",
            price_label="$127.95",
            change_label="+1.90%",
            summary="High-conviction AI compute leader with strong FCF margin.",
            pillars=[{"specialist": "Fundamental", "stance": "BUY", "summary": "Tier 1 FCF"}],
            artifact_id="kai_decision_nvda_test",
        ),
        build_revoke_answer_confirmation_surface(
            request_id="req_1234567890abcdef",
            counterpart_name="Chris Mercer",
            question="Official 2025 shareholder letter PDF",
        ),
        build_mail_brief_surface(
            items=[("Review contract", "Needs reply before Friday")],
        ),
    ]

    for message in surfaces:
        validated = validate_surface_message(message)
        assert validated["version"] == "1.0"
        assert validated["createSurface"]["catalogId"] == ONE_A2UI_CATALOG_ID
        assert validated["createSurface"]["components"][0]["id"] == "root"

    ask_components = {c["id"]: c for c in surfaces[0]["createSurface"]["components"]}
    assert not ({"format_choice", "period_range", "remind_monthly"} & set(ask_components))
    assert "institutionBadge" not in ask_components["root"]
    ask_primary = ask_components["actions"]["actions"][1]
    assert ask_primary["label"] == "Send request"

    arrival_details = next(
        c for c in surfaces[1]["createSurface"]["components"] if c["id"] == "details"
    )
    assert all(row["label"] != "Format" for row in arrival_details["rows"])

    fulfill_components = {c["id"]: c for c in surfaces[2]["createSurface"]["components"]}
    assert "monthly_toggle" not in fulfill_components
    assert "institutionBadge" not in fulfill_components["root"]
    fulfill_intents = {a["intent"] for a in fulfill_components["actions"]["actions"]}
    assert "open_plaid_link" not in fulfill_intents

    release_components = {c["id"]: c for c in surfaces[3]["createSurface"]["components"]}
    assert "monthly_toggle" not in release_components
    assert "institutionBadge" not in release_components["doc_tile"]

    # Every sibling button inside every ActionRow keeps uniform density and align="end".
    for message in surfaces:
        for comp in message["createSurface"]["components"]:
            if comp.get("component") == "ActionRow":
                assert comp.get("align") == "end"
                densities = {a.get("density", "default") for a in comp.get("actions", [])}
                assert len(densities) <= 1, f"Asymmetric ActionRow densities: {densities}"
                assert densities <= {"default"}
                primary_count = sum(
                    1 for a in comp.get("actions", []) if a.get("variant") == "primary"
                )
                assert primary_count <= 1

    # Offer labels and currency field copy avoid redundant ($0) and (USD / hussh Coins) clutter.
    assert ask_components["bounty_offer"]["label"] == "Optional offer (USD)"
    assert release_components["price_field"]["label"] == "Price (USD)"
    assert "subtitle" not in fulfill_components["root"]


def test_validate_surface_message_fails_closed_on_unknown_catalog_or_component() -> None:
    with pytest.raises(ValueError, match="catalogId"):
        validate_surface_message(
            {
                "version": "1.0",
                "createSurface": {
                    "surfaceId": "bad",
                    "catalogId": "evil.example:custom/v1",
                    "components": [{"id": "root", "component": "TextBlock", "text": "hi"}],
                },
            }
        )

    with pytest.raises(ValueError, match="Unknown Morphy-One A2UI component"):
        validate_surface_message(
            {
                "version": "1.0",
                "createSurface": {
                    "surfaceId": "bad",
                    "catalogId": ONE_A2UI_CATALOG_ID,
                    "components": [{"id": "root", "component": "RawHtmlInject"}],
                },
            }
        )

    with pytest.raises(ValueError, match="capabilityAccent"):
        validate_surface_message(
            {
                "version": "1.0",
                "createSurface": {
                    "surfaceId": "bad_accent",
                    "catalogId": ONE_A2UI_CATALOG_ID,
                    "components": [
                        {
                            "id": "root",
                            "component": "SurfaceCard",
                            "capabilityAccent": "files",
                            "children": [],
                        }
                    ],
                },
            }
        )


def test_validate_surface_message_enforces_graph_symmetry_and_slot_order() -> None:
    # Acyclic graph enforcement.
    with pytest.raises(ValueError, match="cycle"):
        validate_surface_message(
            {
                "version": "1.0",
                "createSurface": {
                    "surfaceId": "cyclic",
                    "catalogId": ONE_A2UI_CATALOG_ID,
                    "components": [
                        {"id": "root", "component": "SectionStack", "children": ["a"]},
                        {"id": "a", "component": "SectionStack", "children": ["root"]},
                    ],
                },
            }
        )

    # SurfaceCard nesting depth <= 1 (direct or via layout wrapper).
    with pytest.raises(ValueError, match="nesting depth"):
        validate_surface_message(
            {
                "version": "1.0",
                "createSurface": {
                    "surfaceId": "nested_card",
                    "catalogId": ONE_A2UI_CATALOG_ID,
                    "components": [
                        {"id": "root", "component": "SurfaceCard", "children": ["wrap"]},
                        {"id": "wrap", "component": "SectionStack", "children": ["inner"]},
                        {"id": "inner", "component": "SurfaceCard", "children": ["txt"]},
                        {"id": "txt", "component": "TextBlock", "text": "Nested"},
                    ],
                },
            }
        )

    # Sibling SurfaceCards under a SectionStack have depth 1 and remain valid.
    validate_surface_message(
        {
            "version": "1.0",
            "createSurface": {
                "surfaceId": "sibling_cards",
                "catalogId": ONE_A2UI_CATALOG_ID,
                "components": [
                    {"id": "root", "component": "SectionStack", "children": ["c1", "c2"]},
                    {"id": "c1", "component": "SurfaceCard", "children": ["t1"]},
                    {"id": "c2", "component": "SurfaceCard", "children": ["t2"]},
                    {"id": "t1", "component": "TextBlock", "text": "One"},
                    {"id": "t2", "component": "TextBlock", "text": "Two"},
                ],
            },
        }
    )

    # Uniform ActionRow density.
    with pytest.raises(ValueError, match="uniform density"):
        validate_surface_message(
            {
                "version": "1.0",
                "createSurface": {
                    "surfaceId": "mixed_density",
                    "catalogId": ONE_A2UI_CATALOG_ID,
                    "components": [
                        {"id": "root", "component": "SurfaceCard", "children": ["actions"]},
                        {
                            "id": "actions",
                            "component": "ActionRow",
                            "align": "end",
                            "actions": [
                                {"label": "Back", "intent": "go_back", "density": "compact"},
                                {"label": "Save", "intent": "save_now", "density": "default"},
                            ],
                        },
                    ],
                },
            }
        )

    # Max 1 primary action per ActionRow.
    with pytest.raises(ValueError, match="at most 1 primary"):
        validate_surface_message(
            {
                "version": "1.0",
                "createSurface": {
                    "surfaceId": "two_primaries",
                    "catalogId": ONE_A2UI_CATALOG_ID,
                    "components": [
                        {"id": "root", "component": "SurfaceCard", "children": ["actions"]},
                        {
                            "id": "actions",
                            "component": "ActionRow",
                            "align": "end",
                            "actions": [
                                {"label": "A", "intent": "act_a", "variant": "primary"},
                                {"label": "B", "intent": "act_b", "variant": "primary"},
                            ],
                        },
                    ],
                },
            }
        )

    # Premature ActionRow placed above an input inside root.children.
    with pytest.raises(ValueError, match="after input components"):
        validate_surface_message(
            {
                "version": "1.0",
                "createSurface": {
                    "surfaceId": "premature_actions",
                    "catalogId": ONE_A2UI_CATALOG_ID,
                    "components": [
                        {
                            "id": "root",
                            "component": "SurfaceCard",
                            "children": ["actions", "price"],
                        },
                        {
                            "id": "actions",
                            "component": "ActionRow",
                            "align": "end",
                            "actions": [
                                {"label": "Send", "intent": "send_now", "variant": "primary"}
                            ],
                        },
                        {
                            "id": "price",
                            "component": "CurrencyField",
                            "fieldName": "amountUsd",
                            "label": "Price (USD)",
                        },
                    ],
                },
            }
        )

    # DataTable cell exceeding 200 chars fails closed.
    with pytest.raises(ValueError, match="200 chars"):
        validate_surface_message(
            {
                "version": "1.0",
                "createSurface": {
                    "surfaceId": "long_cell",
                    "catalogId": ONE_A2UI_CATALOG_ID,
                    "components": [
                        {"id": "root", "component": "SurfaceCard", "children": ["tbl"]},
                        {
                            "id": "tbl",
                            "component": "DataTable",
                            "label": "Rows",
                            "columns": ["Email", "Summary"],
                            "rows": [["Subject", "x" * 201]],
                        },
                    ],
                },
            }
        )

    # Missing root component fails closed.
    with pytest.raises(ValueError, match="root"):
        validate_surface_message(
            {
                "version": "1.0",
                "createSurface": {
                    "surfaceId": "no_root",
                    "catalogId": ONE_A2UI_CATALOG_ID,
                    "components": [{"id": "body", "component": "TextBlock", "text": "Hi"}],
                },
            }
        )


def test_owner_arrival_surface_supports_agreed_state_zero_fee_and_omitted_actions() -> None:
    free_arrival = build_owner_arrival_surface(
        request_id="req_free_12345678",
        requester_name="Chris Mercer",
        question="Share flight confirmation",
        offered_amount_cents=0,
    )
    free_comps = {c["id"]: c for c in free_arrival["createSurface"]["components"]}
    assert free_comps["bounty_badge"]["label"] == "No fee"
    assert "($0)" not in free_comps["bounty_badge"]["label"]
    assert "actions" in free_comps

    agreed_arrival = build_owner_arrival_surface(
        request_id="req_paid_12345678",
        requester_name="Chris Mercer",
        question="Share 2025 shareholder letter",
        offered_amount_cents=1200,
        negotiation_state="accepted",
        include_actions=False,
    )
    agreed_comps = {c["id"]: c for c in agreed_arrival["createSurface"]["components"]}
    assert agreed_comps["root"]["semanticRole"] == "success"
    assert agreed_comps["bounty_badge"]["semanticRole"] == "success"
    assert "agreed" in agreed_comps["bounty_badge"]["label"]
    assert "actions" not in agreed_comps
    assert "actions" not in agreed_comps["root"]["children"]
    assert agreed_arrival["createSurface"]["dataModel"]["negotiationState"] == "accepted"


def test_mail_brief_surface_and_native_visual_gate_fail_closed(monkeypatch) -> None:
    long_summary = "Important renewal detail " * 15
    surface = build_mail_brief_surface(
        items=[{"subject": "Renewal", "detail": long_summary, "source_ref": "mail:secret-1"}]
    )
    table = surface["createSurface"]["components"][1]
    assert table["columns"] == ["Email", "Summary"]
    assert len(table["rows"]) == 1
    assert len(table["rows"][0]) == 2
    assert len(table["rows"][0][1]) <= 200
    assert "mail:secret-1" not in str(surface)
    assert _read_only_visual_message(surface) is True

    # Invalid components inside createSurface fail closed in _read_only_visual_message.
    bad_visual = {
        "version": "1.0",
        "createSurface": {
            "surfaceId": "bad_nested",
            "catalogId": ONE_A2UI_CATALOG_ID,
            "components": [
                {"id": "root", "component": "SurfaceCard", "children": ["inner"]},
                {"id": "inner", "component": "SurfaceCard", "children": ["txt"]},
                {"id": "txt", "component": "TextBlock", "text": "No"},
            ],
        },
    }
    assert _read_only_visual_message(bad_visual) is False

    # Streaming createSurface header without components remains accepted.
    assert (
        _read_only_visual_message(
            {
                "version": "1.0",
                "createSurface": {
                    "surfaceId": "stream-open",
                    "catalogId": ONE_A2UI_CATALOG_ID,
                    "sendDataModel": False,
                },
            }
        )
        is True
    )

    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "dev")
    projected = _mail_brief_surface(
        {
            "status": "ok",
            "is_complete": True,
            "structured": {
                "connector": "mail",
                "status": "ok",
                "sources": [{"source_ref": "mail:1", "label": "Mail", "kind": "message"}],
            },
            "mail_brief": {
                "checked_at": "2026-12-07",
                "requested": ["action_items"],
                "counts_by_category": {"action_items": 2},
                "coverage": {
                    "checked": 2,
                    "analyzed": 2,
                    "unreadable": 0,
                    "unnamed_sender_messages": 0,
                    "more_mail_outside_page": False,
                    "text_shortened": False,
                },
                "items": [
                    {
                        "source_ref": "mail:1",
                        "subject": "Review contract",
                        "detail": "Important renewal detail. " * 10,
                        "category": "action_items",
                        "state": "active",
                    },
                    {
                        "source_ref": "mail:2",
                        "subject": "Uncited",
                        "category": "action_items",
                        "state": "active",
                    },
                ],
            },
        }
    )
    assert projected is not None
    assert "mail:1" not in str(projected)
    assert len(projected["createSurface"]["components"][1]["rows"]) == 1
    assert len(projected["createSurface"]["components"][1]["rows"][0][1]) <= 200


@pytest.mark.asyncio
async def test_pkm_answer_service_passes_negotiation_state_and_history() -> None:
    from unittest.mock import AsyncMock, Mock

    from hushh_mcp.services.pkm_answer_request_service import PkmAnswerRequestService

    history = [
        {
            "round": 1,
            "actor": "requester",
            "amountCents": 500,
            "note": "Initial offer",
            "at": "2026-12-07T00:00:00+00:00",
        },
        {
            "round": 2,
            "actor": "owner",
            "amountCents": 1200,
            "note": "Includes full PDF",
            "at": "2026-12-07T00:05:00+00:00",
        },
    ]

    class _FakeConn:
        def execute(self, stmt, *_a, **_kw):
            sql = str(stmt)
            m = Mock()
            if "FROM pkm_answer_requests r" in sql:
                m.mappings.return_value.all.return_value = [
                    {
                        "request_id": "req-chat-1",
                        "requester_user_id": "req_u",
                        "requester_label": "Chris Mercer",
                        "question": "2025 shareholder letter PDF",
                        "status": "awaiting_owner_engagement",
                        "offered_amount_cents": 500,
                        "agreed_amount_cents": 1200,
                        "amount_cents": None,
                        "negotiation_state": "accepted",
                        "negotiation_round": 2,
                        "negotiation_history": history,
                        "vault_blob_ref": None,
                        "answered_at": None,
                    }
                ]
            elif "FROM pkm_answer_requests" in sql:
                m.mappings.return_value.all.return_value = [
                    {
                        "request_id": "req-owner-12345678",
                        "requester_user_id": "req_u",
                        "question": "2025 shareholder letter PDF",
                        "period_start": None,
                        "period_end": None,
                        "status": "awaiting_owner_engagement",
                        "engagement_mode": "owner_deferred",
                        "format_preference": "pdf",
                        "offered_amount_cents": 500,
                        "agreed_amount_cents": 1200,
                        "negotiation_state": "accepted",
                        "negotiation_round": 2,
                        "negotiation_history": history,
                        "escrow_id": None,
                        "owner_steering_prompt": None,
                        "linked_browser_task_id": None,
                        "not_found_reason": None,
                        "remind_monthly": False,
                        "vault_blob_ref": None,
                        "resolution_mode": "skipped",
                        "resolution_skipped_reason": None,
                        "created_at": None,
                        "answered_at": None,
                        "revoked_at": None,
                        "disposed_at": None,
                    }
                ]
            elif "FROM pkm_answer_request_scopes" in sql:
                m.mappings.return_value.all.return_value = []
            elif "FROM actor_identity_cache" in sql:
                m.mappings.return_value.first.return_value = {"display_name": "Chris Mercer"}
            elif "FROM live_file_grants" in sql or "live_file_grant" in sql:
                m.mappings.return_value.all.return_value = []
            else:
                m.mappings.return_value.all.return_value = []
                m.mappings.return_value.first.return_value = None
            return m

    svc = PkmAnswerRequestService()
    svc._transaction = AsyncMock(side_effect=lambda fn: fn(_FakeConn()))

    pending = await svc.pending_for_owner(owner_user_id="owner_u")
    assert len(pending) == 1
    arrival = pending[0]["arrivalSurface"]
    comps = {c["id"]: c for c in arrival["createSurface"]["components"]}
    assert comps["root"]["semanticRole"] == "success"
    assert comps["bounty_badge"]["semanticRole"] == "success"
    assert "agreed" in comps["bounty_badge"]["label"]

    chat_items = await svc.list_owner_requests_for_chat(owner_user_id="owner_u")
    assert len(chat_items) == 1
    assert chat_items[0]["negotiationHistory"] == history


def test_a2ui_surface_composition_lazy_skill_loads_cleanly() -> None:
    from google.adk.skills import load_skill_from_dir

    skill_dir = (
        Path(__file__).resolve().parents[1] / "hushh_mcp/agents/one/skills/a2ui-surface-composition"
    )
    skill = load_skill_from_dir(skill_dir)
    assert skill.name == "a2ui-surface-composition"
    assert 0 < len(skill.description) <= 1024
    assert len(skill.instructions) >= 400
    assert "\u2014" not in skill.description and "\u2013" not in skill.description
    assert "\u2014" not in skill.instructions and "\u2013" not in skill.instructions
    for archetype in (
        "Ticket Pass",
        "Live Cinema Stage",
        "Editorial Digest",
        "Visual Time-Block",
        "Editorial Ledger",
        "Document Specimen",
        "Compact Activity Receipt",
    ):
        assert archetype in skill.instructions


def test_zero_hop_finance_a2ui_auto_projection_respects_flag_and_records_timing(
    monkeypatch,
) -> None:
    import time

    from hushh_mcp.one_adk import agui_turn_timing
    from hushh_mcp.one_adk.native_chat_output import (
        project_durable_post_tool_a2ui_surfaces,
        project_post_tool_a2ui_surfaces,
    )

    # Negative control: flag OFF produces zero new Finance auto-projections.
    monkeypatch.setenv("ONE_FINANCE_CHAT_SEMANTIC_BRAIN", "false")
    assert (
        project_post_tool_a2ui_surfaces(
            "read_portfolio_snapshot", {"status": "ok", "section": "performance"}
        )
        == []
    )
    assert (
        project_post_tool_a2ui_surfaces(
            "get_market_quotes",
            {"status": "ok", "quotes": [{"ticker": "NVDA", "name": "NVIDIA", "price": 142.5}]},
        )
        == []
    )

    # Flag ON projects validated hussh.ai:morphy-one/v1 surfaces in <1ms.
    monkeypatch.setenv("ONE_FINANCE_CHAT_SEMANTIC_BRAIN", "true")
    timing = agui_turn_timing.TurnTiming(head="one", run="a2ui0001", started_at=time.perf_counter())
    token = agui_turn_timing._CURRENT_TURN.set(timing)
    try:
        portfolio = project_post_tool_a2ui_surfaces(
            "read_portfolio_snapshot",
            {"status": "ok", "section": "performance", "picker_mode": "switch"},
        )
        assert [s["createSurface"]["dataModel"]["surfaceKind"] for s in portfolio] == [
            "finance_portfolio",
            "portfolio_picker",
        ]
        assert portfolio[0]["createSurface"]["dataModel"]["section"] == "performance"

        single_quote = project_post_tool_a2ui_surfaces(
            "get_market_quotes",
            {
                "status": "ok",
                "quotes": [
                    {
                        "ticker": "NVDA",
                        "name": "NVIDIA Corp",
                        "price": 142.5,
                        "change_percent_today": 2.45,
                        "as_of": "2026-12-13T15:00:00Z",
                    }
                ],
            },
        )
        assert len(single_quote) == 1
        assert single_quote[0]["createSurface"]["dataModel"]["surfaceKind"] == "stock_preview"
        assert single_quote[0]["createSurface"]["dataModel"]["stock"]["price"] == "$142.50"
        assert single_quote[0]["createSurface"]["dataModel"]["stock"]["change"] == "+2.45%"

        multi_quotes = project_post_tool_a2ui_surfaces(
            "get_market_quotes",
            {
                "status": "ok",
                "quotes": [
                    {
                        "ticker": "NVDA",
                        "name": "NVIDIA Corp",
                        "price": 142.5,
                        "change_percent_today": 2.45,
                        "source": "yahoo_quote_fast",
                    },
                    {
                        "ticker": "AAPL",
                        "name": "Apple Inc",
                        "price": 234.1,
                        "change_percent_today": -0.65,
                        "source": "yahoo_quote_fast",
                    },
                ],
                "unavailable": ["FAKE"],
            },
        )
        assert len(multi_quotes) == 1
        assert multi_quotes[0]["createSurface"]["dataModel"]["surfaceKind"] == "market_quotes"

        verdict = project_post_tool_a2ui_surfaces(
            "get_cached_stock_verdict",
            {
                "status": "ok",
                "ticker": "MSFT",
                "screening": {"tier": 1, "quality_verdict": "investable"},
                "quote": {"name": "Microsoft", "price": 450.0, "change_percent_today": 1.1},
            },
        )
        assert verdict[0]["createSurface"]["dataModel"]["surfaceKind"] == "stock_preview"
        assert "Tier 1" in verdict[0]["createSurface"]["components"][0]["subtitle"]

        upload = project_post_tool_a2ui_surfaces("import_portfolio_artifact", {"status": "staged"})
        assert upload[0]["createSurface"]["dataModel"]["surfaceKind"] == "portfolio_upload"

        advisors = project_post_tool_a2ui_surfaces(
            "search_verified_advisors", {"status": "ok", "count": 2, "advisors": []}
        )
        assert advisors[0]["createSurface"]["dataModel"]["surfaceKind"] == "finance_share"
        assert advisors[0]["createSurface"]["dataModel"]["audience"] == "verified_advisor"

        plaid = project_post_tool_a2ui_surfaces(
            "read_plaid_financial_posture",
            {"status": "ok", "connected": True, "institution_count": 2, "account_count": 4},
        )
        assert plaid[0]["createSurface"]["dataModel"]["surfaceKind"] == "plaid_cashflow"

        # Durable history projection stays PII-free for portfolio reads.
        durable = project_durable_post_tool_a2ui_surfaces(
            "read_portfolio_context",
            {
                "status": "read_complete",
                "section": "allocation",
                "private_balance": "$999,999.99",
            },
        )
        assert len(durable) == 1
        assert "999,999" not in str(durable)

        for surface in [
            *portfolio,
            *single_quote,
            *multi_quotes,
            *verdict,
            *upload,
            *advisors,
            *plaid,
            *durable,
        ]:
            validate_surface_message(surface)
            assert _read_only_visual_message(surface)

        assert timing.a2ui_emit_ms > 0.0
    finally:
        agui_turn_timing._CURRENT_TURN.reset(token)
