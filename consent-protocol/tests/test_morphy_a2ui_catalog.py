# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Contract tests for the Morphy-One Google A2UI v1.0 catalog and builders."""

from __future__ import annotations

from pathlib import Path

import pytest

from hushh_mcp.one_adk.morphy_a2ui import (
    ONE_A2UI_CATALOG_ID,
    build_browser_live_preview_surface,
    build_fulfillment_choice_surface,
    build_open_ended_ask_surface,
    build_owner_arrival_surface,
    build_vault_blob_release_surface,
    catalog_component_names,
    load_morphy_one_a2ui_catalog,
    validate_surface_message,
)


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
    assert len(catalog_component_names()) == 64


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

    # Every sibling button inside every ActionRow keeps uniform density for visual symmetry.
    for message in surfaces:
        for comp in message["createSurface"]["components"]:
            if comp.get("component") == "ActionRow":
                densities = {a.get("density", "default") for a in comp.get("actions", [])}
                assert len(densities) <= 1, f"Asymmetric ActionRow densities: {densities}"
                assert densities <= {"default"}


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
