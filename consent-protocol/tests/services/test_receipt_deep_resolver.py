"""Core contract tests and negative controls for Stage-4 deep resolver, telemetry, and Hub route."""

# ruff: noqa: S106 -- synthetic test tokens only.
from __future__ import annotations

import inspect
import json
import logging
from collections.abc import AsyncGenerator
from typing import Any
from unittest.mock import AsyncMock, MagicMock

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from google.adk.models.base_llm import BaseLlm
from google.adk.models.llm_response import LlmResponse
from google.genai import types

from api.middleware import require_firebase_auth, require_vault_owner_token
from api.routes.kai import gmail as hub_gmail
from hushh_mcp.agents.email.runtime import (
    EMAIL_RECEIPT_BATCH_RECONCILER_SCHEMA,
    EMAIL_RECEIPT_DEEP_RESOLVER_SCHEMA,
    EMAIL_RECEIPT_OCR_SCHEMA,
    load_email_gene,
    load_email_subagent,
)
from hushh_mcp.operons.mail.receipt_deep_resolver import (
    MultimodalUnsupportedError,
    run_receipt_attachment_ocr,
    run_receipt_deep_resolver,
)
from hushh_mcp.operons.mail.receipt_reconciler import reconcile_receipt_batch
from hushh_mcp.operons.mail.receipt_resolver_tools import (
    MAX_ATTACHMENT_BYTES,
    ReceiptResolverPorts,
    ResolverAttachmentRef,
    ResolverToolSession,
    build_pinned_resolver_tools,
    compute_resolvable_signals,
    detect_allowed_attachment_mime,
)

_CANARIES = ("CANARY_MERCHANT_99", "9876.54", "secret@example.com")


class _ScriptedLlm(BaseLlm):
    model: str = "test-scripted-llm"
    responses: list[LlmResponse] = []
    index: int = 0

    async def generate_content_async(
        self, llm_request: Any, stream: bool = False
    ) -> AsyncGenerator[LlmResponse, None]:
        _ = (llm_request, stream)
        resp = self.responses[min(self.index, len(self.responses) - 1)]
        self.index += 1
        yield resp


class _TextOnlyLlm(BaseLlm):
    model: str = "test-text-only-llm"

    async def generate_content_async(
        self, llm_request: Any, stream: bool = False
    ) -> AsyncGenerator[LlmResponse, None]:
        _ = (llm_request, stream)
        raise MultimodalUnsupportedError("Model does not support image input")
        yield  # pragma: no cover


def _usage() -> types.GenerateContentResponseUsageMetadata:
    return types.GenerateContentResponseUsageMetadata(
        prompt_token_count=180, candidates_token_count=40, thoughts_token_count=15
    )


def _fc_response(name: str, args: dict[str, Any]) -> LlmResponse:
    return LlmResponse(
        content=types.Content(
            role="model", parts=[types.Part(function_call=types.FunctionCall(name=name, args=args))]
        ),
        usage_metadata=_usage(),
    )


def _text_response(payload: dict[str, Any]) -> LlmResponse:
    return LlmResponse(
        content=types.Content(role="model", parts=[types.Part.from_text(text=json.dumps(payload))]),
        usage_metadata=_usage(),
    )


def _ports(**overrides: Any) -> ReceiptResolverPorts:
    async def noop() -> None:
        return None

    async def empty_list(*_a: Any) -> list[dict[str, Any]]:
        return []

    async def empty_bytes(*_a: Any) -> bytes:
        return b""

    async def empty_str(*_a: Any) -> str:
        return ""

    async def no_ocr(*_a: Any) -> dict[str, Any]:
        return {"status": "multimodal_unsupported"}

    base: dict[str, Any] = {
        "require_access": noop,
        "fetch_thread_siblings": empty_list,
        "fetch_attachment_bytes": empty_bytes,
        "parse_pdf_text": empty_str,
        "ocr_attachment": no_ocr,
        "fetch_merchant_peers": empty_list,
    }
    base.update(overrides)
    return ReceiptResolverPorts(**base)


async def test_pinned_tools_block_raw_ids_and_non_direct_peer_domains():
    peer_calls: list[str] = []

    async def record_peer(query: str, _mid: str, _lim: int, _b: list[int]) -> list[dict[str, Any]]:
        peer_calls.append(query)
        return [{"subject": "LetsAimIt invoice", "from_name": "LetsAimIt", "snippet": "AI plan"}]

    ports = _ports(fetch_merchant_peers=record_peer)
    forbidden = {"thread_id", "attachment_id", "message_id", "domain", "query"}
    for blocked_domain, role in (
        ("mail.sendgrid.net", "esp_relay"),
        ("gmail.com", "webmail"),
        ("receipts.stripe.com", "payment_processor"),
        ("tracking.fedex.com", "carrier"),
    ):
        session = ResolverToolSession("m1", "t1", blocked_domain, role)
        tools = build_pinned_resolver_tools(session, ports)
        for tool in tools:
            assert not (forbidden & set(inspect.signature(tool.func).parameters))
        refused = await tools[2].func(limit=3)
        assert refused["status"] == "refused" and refused["reason"] == "non_direct_sender_domain"
    assert peer_calls == [], "non-direct domains must incur 0 Gmail peer API calls"

    direct_session = ResolverToolSession("m1", "t1", "billing.letsaimit.com", "direct_candidate")
    direct_tools = build_pinned_resolver_tools(direct_session, ports)
    allowed = await direct_tools[2].func(limit=2)
    assert allowed["status"] == "ok" and allowed["count"] == 1
    assert peer_calls == ["from:letsaimit.com newer_than:180d -in:spam -in:trash"]


async def test_attachment_tool_rejects_svg_corrupt_oversized_and_handles_multimodal_fallback():
    ocr_calls = 0

    async def ocr_stub(content: bytes, mime: str) -> dict[str, Any]:
        nonlocal ocr_calls
        ocr_calls += 1
        return await run_receipt_attachment_ocr(
            content=content,
            mime_type=mime,
            ocr_gene=load_email_subagent("agent_email_receipt_ocr"),
            output_schema=EMAIL_RECEIPT_OCR_SCHEMA,
            user_id="owner-1",
            consent_token="tok-1",
            model=_TextOnlyLlm(),
        )

    payloads = {
        "att-svg": b"<svg xmlns='http://www.w3.org/2000/svg'><script>x</script></svg>",
        "att-corrupt": b"not-a-valid-image-or-pdf",
        "att-big": b"%PDF-1.7 " + b"0" * MAX_ATTACHMENT_BYTES,
        "att-png": b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR",
    }

    async def fetch_bytes(_mid: str, ref: ResolverAttachmentRef, _b: list[int]) -> bytes:
        return payloads[ref.attachment_id or ""]

    refs = (
        ResolverAttachmentRef(0, "bad.svg", "image/png", 64, "att-svg"),
        ResolverAttachmentRef(1, "corrupt.jpg", "image/jpeg", 64, "att-corrupt"),
        ResolverAttachmentRef(2, "big.pdf", "application/pdf", MAX_ATTACHMENT_BYTES, "att-big"),
        ResolverAttachmentRef(3, "scan.png", "image/png", 64, "att-png"),
    )
    session = ResolverToolSession("m1", "t1", "shop.com", "direct_candidate", attachments=refs)
    tools = build_pinned_resolver_tools(
        session, _ports(fetch_attachment_bytes=fetch_bytes, ocr_attachment=ocr_stub)
    )
    read_attach = tools[1].func
    assert (await read_attach(attachment_index=0))["status"] == "rejected"
    assert (await read_attach(attachment_index=1))["status"] == "rejected"
    assert (await read_attach(attachment_index=2))["status"] == "rejected"
    assert (await read_attach(attachment_index=9))["status"] == "rejected"
    assert ocr_calls == 0

    fallback = await read_attach(attachment_index=3)
    assert fallback == {"status": "multimodal_unsupported"}
    assert session.multimodal_unsupported is True
    assert ocr_calls == 1
    assert detect_allowed_attachment_mime(b"RIFF1234WEBP") == "image/webp"


def _base_receipt_fixture() -> tuple[dict[str, Any], dict[str, Any]]:
    base_item = {
        "source_id": "gmail_live_abc.sig",
        "gmail_message_id": "m-44",
        "gmail_thread_id": "t-44",
        "merchant_name": None,
        "category": "Uncategorized",
        "icon_hint": "general",
        "amount": None,
        "amount_decimal": None,
        "currency": None,
        "attention_state": "needs_review",
        "attention_reason": "low_confidence",
        "resolvable_signals": ["thread_context", "merchant_peers"],
    }
    base_evidence = {
        "subject": "Order #44 pending total",
        "snippet": "CANARY_MERCHANT_99 order update",
        "body": "We will confirm final billing shortly for CANARY_MERCHANT_99.",
        "sender_domain": "billing.acme.com",
        "sender_domain_role": "direct_candidate",
    }
    return base_item, base_evidence


async def test_deep_resolver_resolves_thread_total_and_telemetry_pii_canary():
    async def fetch_thread(_tid: str, _mid: str, _max: int, _b: list[int]) -> list[dict[str, Any]]:
        return [
            {
                "subject": "Re: Order #44",
                "date": "2026-11-22",
                "snippet": "Final Invoice Total: EUR 1.234,56",
                "excerpt": "Merchant: CANARY_MERCHANT_99 Final Invoice Total: EUR 1.234,56 secret@example.com 9876.54",
            }
        ]

    base_item, base_evidence = _base_receipt_fixture()
    captured: list[str] = []

    class _Cap(logging.Handler):
        def emit(self, record: logging.LogRecord) -> None:
            captured.append(self.format(record))

    tlog = logging.getLogger("hushh_mcp.operons.mail.receipt_telemetry_plugin")
    cap_handler = _Cap()
    tlog.setLevel(logging.INFO)
    tlog.addHandler(cap_handler)
    try:
        good_llm = _ScriptedLlm(
            responses=[
                _fc_response("read_same_thread_messages", {"max_messages": 2}),
                _fc_response(
                    "finish_task",
                    {
                        "resolved": True,
                        "amount_value": "1234.56",
                        "currency_code": "EUR",
                        "amount_quote": "Final Invoice Total: EUR 1.234,56",
                        "amount_source": "thread",
                        "merchant_name": "CANARY_MERCHANT_99",
                        "merchant_evidence": "Merchant: CANARY_MERCHANT_99",
                    },
                ),
            ]
        )
        outcome = await run_receipt_deep_resolver(
            resolver_gene=load_email_subagent("agent_email_receipt_deep_resolver"),
            output_schema=EMAIL_RECEIPT_DEEP_RESOLVER_SCHEMA,
            base_item=base_item,
            base_evidence=base_evidence,
            session=ResolverToolSession("m-44", "t-44", "billing.acme.com", "direct_candidate"),
            ports=_ports(fetch_thread_siblings=fetch_thread),
            user_id="owner-1",
            consent_token="tok-1",
            model=good_llm,
        )
    finally:
        tlog.removeHandler(cap_handler)

    assert outcome.status == "resolved" and outcome.reason_code == "resolved"
    assert outcome.tools_used == ["read_same_thread_messages"]
    assert outcome.item is not None
    assert outcome.item["extraction_tier"] == "tier2_adk_deep"
    assert outcome.item["amount_provenance"] == "thread"
    assert outcome.item["amount_decimal"] == "1234.56" and outcome.item["currency"] == "EUR"
    assert outcome.item["attention_state"] == "none"

    joined = "\n".join(captured)
    assert "receipt_pipeline.telemetry" in joined and "stage=deep_resolve" in joined
    assert "model_calls=2" in joined and "prompt_tokens=360" in joined
    assert "resolver_tools_used=read.same.thread.messages" in joined
    assert "[REDACTED]" not in joined
    for canary in _CANARIES:
        assert canary not in joined, f"PII canary leaked to telemetry logs: {canary}"


async def test_deep_resolver_rejects_hallucination_and_honors_kill_switch(
    monkeypatch: pytest.MonkeyPatch,
):
    base_item, base_evidence = _base_receipt_fixture()
    bad_llm = _ScriptedLlm(
        responses=[
            _fc_response(
                "finish_task",
                {
                    "resolved": True,
                    "amount_value": "9999.00",
                    "currency_code": "USD",
                    "amount_quote": "Invented Total USD 9999.00",
                    "amount_source": "email_body",
                },
            )
        ]
    )
    unchanged = await run_receipt_deep_resolver(
        resolver_gene=load_email_subagent("agent_email_receipt_deep_resolver"),
        output_schema=EMAIL_RECEIPT_DEEP_RESOLVER_SCHEMA,
        base_item=base_item,
        base_evidence=base_evidence,
        session=ResolverToolSession("m-44", "t-44", "billing.acme.com", "direct_candidate"),
        ports=_ports(),
        user_id="owner-1",
        consent_token="tok-1",
        model=bad_llm,
    )
    assert unchanged.status == "unchanged" and unchanged.reason_code == "no_new_evidence"

    monkeypatch.setenv("KAI_RECEIPT_DEEP_RESOLVER_ENABLED", "0")
    disabled = await run_receipt_deep_resolver(
        resolver_gene=load_email_subagent("agent_email_receipt_deep_resolver"),
        output_schema=EMAIL_RECEIPT_DEEP_RESOLVER_SCHEMA,
        base_item=base_item,
        base_evidence=base_evidence,
        session=ResolverToolSession("m-44", "t-44", "billing.acme.com", "direct_candidate"),
        ports=_ports(),
        user_id="owner-1",
        consent_token="tok-1",
        model=bad_llm,
    )
    assert disabled.status == "unavailable" and disabled.reason_code == "disabled"


async def test_stage3_reconciler_real_adk_runner_and_telemetry_canary():
    captured: list[str] = []

    class _Cap(logging.Handler):
        def emit(self, record: logging.LogRecord) -> None:
            captured.append(self.format(record))

    tlog = logging.getLogger("hushh_mcp.operons.mail.receipt_telemetry_plugin")
    cap_handler = _Cap()
    tlog.setLevel(logging.INFO)
    tlog.addHandler(cap_handler)
    items = [
        {
            "_reconcile_ref": "r0",
            "merchant_name": "CANARY_MERCHANT_99",
            "merchant_domain": "canary.com",
            "category": "Bills",
            "icon_hint": "bills",
            "short_detail": "Subscription secret@example.com 9876.54",
        },
        {
            "_reconcile_ref": "r1",
            "merchant_name": "CANARY_MERCHANT_99",
            "merchant_domain": "canary.com",
            "category": "Uncategorized",
            "icon_hint": "general",
            "short_detail": "Renewal",
        },
    ]
    llm = _ScriptedLlm(
        responses=[
            _text_response(
                {
                    "items": [
                        {"ref": "r0", "category": "AI Tools", "icon_hint": "software"},
                        {"ref": "r1", "category": "AI Tools", "icon_hint": "software"},
                    ]
                }
            )
        ]
    )
    try:
        outcome = await reconcile_receipt_batch(
            items,
            user_id="owner-1",
            consent_token="tok-1",
            gene_loader=lambda: load_email_gene("agent_email_receipt_reconciler"),
            output_schema=EMAIL_RECEIPT_BATCH_RECONCILER_SCHEMA,
            model=llm,
        )
    finally:
        tlog.removeHandler(cap_handler)

    assert outcome.skipped is False and outcome.degraded is False
    assert items[0]["category"] == "AI Tools" and items[1]["category"] == "AI Tools"
    joined = "\n".join(captured)
    assert "receipt_pipeline.telemetry" in joined and "stage=reconcile" in joined
    for canary in _CANARIES:
        assert canary not in joined


def test_resolvable_signals_and_hub_resolve_route_contract(
    monkeypatch: pytest.MonkeyPatch, active_account_lifecycle: Any
):
    from hushh_mcp.services import owner_placement_guard

    assert compute_resolvable_signals(
        amount=None,
        attention_state="none",
        attention_reason=None,
        gmail_thread_id="t-1",
        has_resolvable_attachment=True,
        category="Uncategorized",
        merchant_name="Acme",
        sender_domain_role="direct_candidate",
    ) == ["thread_context", "attachment_ocr", "merchant_peers"]
    assert (
        compute_resolvable_signals(
            amount=42.0,
            attention_state="none",
            attention_reason=None,
            gmail_thread_id="t-1",
            has_resolvable_attachment=True,
            category="Uncategorized",
            merchant_name=None,
            sender_domain_role="esp_relay",
        )
        == []
    )

    monkeypatch.setattr(
        owner_placement_guard, "get_owner_hosting_mode", AsyncMock(return_value="shared")
    )
    service = MagicMock()
    service.resolve = AsyncMock(
        return_value={
            "status": "unchanged",
            "item": None,
            "tools_used": ["read_same_thread_messages"],
            "reason_code": "no_new_evidence",
        }
    )
    monkeypatch.setattr(hub_gmail, "_live_receipts_service", lambda: service)
    monkeypatch.setattr(hub_gmail, "_revalidate_live_receipt_access", AsyncMock())

    app = FastAPI()
    app.include_router(hub_gmail.router)
    app.dependency_overrides[require_firebase_auth] = lambda: "owner"
    app.dependency_overrides[require_vault_owner_token] = lambda: {
        "user_id": "owner",
        "token": "vault-tok",
    }
    client = TestClient(app)

    ok = client.post(
        "/gmail/receipts/resolve",
        json={"user_id": "owner", "source_id": "gmail_live_abc.sig"},
    )
    assert ok.status_code == 200
    assert ok.headers["cache-control"] == "private, no-store"
    assert ok.json()["reason_code"] == "no_new_evidence"

    # Negative controls: extra field forbidden (422) and mismatched owner refused (403).
    extra = client.post(
        "/gmail/receipts/resolve",
        json={"user_id": "owner", "source_id": "gmail_live_abc.sig", "thread_id": "evil"},
    )
    wrong_owner = client.post(
        "/gmail/receipts/resolve",
        json={"user_id": "other", "source_id": "gmail_live_abc.sig"},
    )
    assert extra.status_code == 422
    assert wrong_owner.status_code == 403
