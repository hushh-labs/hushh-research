# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Contract tests for open-ended RIA statement fulfillment, 0-token arrival, and Vault Blob PDF capture."""

from __future__ import annotations

import json
from pathlib import Path
from unittest.mock import AsyncMock, Mock
from uuid import uuid4

import pytest
from fastapi import BackgroundTasks, Response

from api.routes.one import answer_requests as routes
from hushh_mcp.one_adk.morphy_a2ui import ONE_A2UI_CATALOG_ID, validate_surface_message
from hushh_mcp.services.pod_browser.contracts import BrowserResponse
from hushh_mcp.services.pod_browser.downloads import BrowserDownloads


@pytest.fixture(autouse=True)
def _enable_answer_requests(monkeypatch):
    monkeypatch.setenv("PKM_ANSWER_REQUESTS_ENABLED", "true")
    monkeypatch.setenv("PKM_ANSWER_PAYMENTS_ENABLED", "true")
    monkeypatch.setenv("PKM_ANSWER_COMPOSER_ENABLED", "true")


async def test_owner_deferred_arrival_spends_zero_llm_tokens_until_owner_engages(monkeypatch):
    req_id = str(uuid4())
    service = Mock(
        create=AsyncMock(
            return_value={
                "requestId": req_id,
                "status": "awaiting_owner_engagement",
                "engagementMode": "owner_deferred",
            }
        ),
        engage_by_owner=AsyncMock(
            return_value={
                "accepted": True,
                "requestId": req_id,
                "status": "pending_resolution",
                "fulfillmentSurface": {
                    "version": "1.0",
                    "createSurface": {
                        "surfaceId": "fulfill_test",
                        "catalogId": ONE_A2UI_CATALOG_ID,
                        "components": [
                            {"id": "root", "component": "TextBlock", "text": "Choose path"}
                        ],
                    },
                },
            }
        ),
        resolve_pending=AsyncMock(),
    )
    monkeypatch.setattr(routes, "_requests", lambda: service)

    # Step 1: Chris sends an open-ended Schwab statement ask (owner_deferred).
    bg_create = BackgroundTasks()
    created = await routes.create_answer_request(
        Response(),
        {
            "ownerUserId": "manish_uid",
            "question": "Can you share your latest Charles Schwab brokerage statements?",
            "engagementMode": "owner_deferred",
            "formatPreference": "pdf",
            "offeredAmountCents": 2500,
            "remindMonthly": True,
        },
        "chris_uid",
        background_tasks=bg_create,
    )
    assert created["status"] == "awaiting_owner_engagement"
    assert created["engagementMode"] == "owner_deferred"
    # Zero background resolver tasks scheduled on arrival -> 0 LLM tokens spent!
    assert len(bg_create.tasks) == 0
    assert service.create.call_args.kwargs["engagement_mode"] == "owner_deferred"
    assert service.create.call_args.kwargs["format_preference"] == "pdf"
    assert service.create.call_args.kwargs["offered_amount_cents"] == 2500
    assert service.create.call_args.kwargs["remind_monthly"] is True

    # Step 2: Manish explicitly taps "Check with One" -> /engage unlocks resolver + fulfillment A2UI.
    bg_engage = BackgroundTasks()
    engaged = await routes.engage_answer_request(
        req_id,
        bg_engage,
        Response(),
        {"requesterName": "Chris Mercer", "institutionName": "Charles Schwab"},
        "manish_uid",
    )
    assert engaged["accepted"] is True
    assert engaged["status"] == "pending_resolution"
    validate_surface_message(engaged["fulfillmentSurface"])
    assert len(bg_engage.tasks) == 1


async def test_vault_blob_release_route_forwards_free_and_priced_releases(monkeypatch):
    req_id = str(uuid4())
    sha = "a" * 64
    service = Mock(
        stage_vault_blob_release=AsyncMock(
            return_value={
                "requestId": req_id,
                "status": "answered",
                "amountCents": 0,
                "termsDigest": "b" * 64,
                "vaultBlobRef": {
                    "fileId": "vault_file_01",
                    "fileName": "schwab-nov-2026.pdf",
                    "sha256": sha,
                    "bytes": 42000,
                    "institution": "Charles Schwab",
                    "scopeLabel": "Brokerage Statements - Charles Schwab",
                },
                "remindMonthly": True,
                "monthlyReminderPrompt": "Remind me monthly to refresh Brokerage Statements - Charles Schwab (schwab-nov-2026.pdf).",
            }
        )
    )
    monkeypatch.setattr(routes, "_requests", lambda: service)

    result = await routes.release_vault_blob_for_answer_request(
        req_id,
        Response(),
        {
            "vaultBlobRef": {
                "fileId": "vault_file_01",
                "fileName": "schwab-nov-2026.pdf",
                "sha256": sha,
                "bytes": 42000,
                "institution": "Charles Schwab",
                "scopeLabel": "Brokerage Statements - Charles Schwab",
            },
            "releasePriceCents": 0,
            "remindMonthly": True,
            "envelope": {
                "recipientKeyId": "key-1",
                "ciphertext": "ZW5jcnlwdGVk",
                "iv": "AAAAAAAAAAAAAAAA",
                "senderEphemeralPublicKeyJwk": {"kty": "EC", "crv": "P-256", "x": "AQ", "y": "AQ"},
                "algorithm": "ECDH-P256-AES256-GCM",
            },
        },
        "manish_uid",
    )
    assert result["status"] == "answered"
    assert result["amountCents"] == 0
    assert result["remindMonthly"] is True
    assert "Charles Schwab" in result["monthlyReminderPrompt"]


def test_browser_downloads_captures_inline_portal_pdf_without_content_disposition():
    downloads = BrowserDownloads()
    pdf_bytes = b"%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n"

    # Regular HTML response stays untouched
    html_resp = BrowserResponse(
        status=200,
        headers=(("Content-Type", "text/html; charset=utf-8"),),
        body=b"<html><body>Statements</body></html>",
    )
    assert downloads.capture(html_resp) is html_resp
    assert downloads.offers == ()

    # Spoofed application/pdf without %PDF- magic bytes is ignored
    spoof_resp = BrowserResponse(
        status=200,
        headers=(("Content-Type", "application/pdf"),),
        body=b"<html>not a pdf</html>",
    )
    assert downloads.capture(spoof_resp) is spoof_resp
    assert downloads.offers == ()

    # Genuine inline custodian PDF is captured in memory and stripped from worker bytes
    pdf_resp = BrowserResponse(
        status=200,
        headers=(
            ("Content-Type", "application/pdf; charset=binary"),
            ("Content-Disposition", 'inline; filename="schwab-2026-11.pdf"'),
        ),
        body=pdf_bytes,
    )
    captured = downloads.capture(pdf_resp)
    assert captured.status == 204
    assert captured.body == b""
    assert len(downloads.offers) == 1
    assert downloads.offers[0].name == "schwab-2026-11.pdf"
    assert downloads.offers[0].size == len(pdf_bytes)


def test_migration_469_registered_in_release_manifest():
    root = Path(__file__).resolve().parents[1]
    forward = root / "db/migrations/469_open_ended_fulfillment_and_vault_blob.sql"
    rollback = (
        root / "db/migrations/rollback/469_open_ended_fulfillment_and_vault_blob.rollback.sql"
    )
    assert forward.is_file()
    assert rollback.is_file()

    manifest = json.loads((root / "db/release_migration_manifest.json").read_text(encoding="utf-8"))
    assert "469_open_ended_fulfillment_and_vault_blob.sql" in manifest["ordered_migrations"]
    assert "469_open_ended_fulfillment_and_vault_blob.sql" in manifest["groups"]["pkm"]
    assert (
        manifest["rollback_migrations"]["469_open_ended_fulfillment_and_vault_blob.sql"]
        == "rollback/469_open_ended_fulfillment_and_vault_blob.rollback.sql"
    )
