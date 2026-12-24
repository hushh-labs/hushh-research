# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Tests for Native Stripe Paying setup vs Seller Payouts, bill payment prep, and A2UI surfaces."""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any
from uuid import uuid4

import httpx
import pytest
from fastapi import FastAPI

from api.routes import scope_commerce as routes
from hushh_mcp.one_adk import connector_chat_tools
from hushh_mcp.one_adk.external_read_boundary import STATE_EXECUTION_SURFACE
from hushh_mcp.one_adk.morphy_a2ui import (
    ONE_A2UI_CATALOG_ID,
    build_connector_status_surface,
    build_payment_preparation_surface,
    validate_surface_message,
)
from hushh_mcp.one_adk.workspace_mcp_tools import WORKSPACE_CHAT_ADMISSION_STATE
from hushh_mcp.services.scope_commerce.stripe_adapter import StripeScopeCommerceAdapter
from tests.helpers.scope_commerce_provider import _funding_service, _FundingAdapter, _OperationStore


def _owner_ctx(
    user_id: str = "owner_stripe_1",
    *,
    screen_state: dict[str, Any] | None = None,
) -> Any:
    return SimpleNamespace(
        user_id=user_id,
        state={
            STATE_EXECUTION_SURFACE: "typed_chat",
            WORKSPACE_CHAT_ADMISSION_STATE: True,
            "hussh:user_id": user_id,
            "hussh:consent_token": "tok_owner_valid",
            "hussh:voice_context": {"screen_state": screen_state or {}},
        },
    )


@pytest.mark.asyncio
async def test_stripe_adapter_lists_non_secret_payment_methods() -> None:
    class FakeCustomer:
        @staticmethod
        def list_payment_methods(
            customer_id: str, *, api_key: str, limit: int = 10
        ) -> dict[str, Any]:
            assert customer_id == "cus_paying_123"
            assert api_key == "sk_test_fake"
            assert limit == 10
            return {
                "data": [
                    {
                        "id": "pm_card_visa_4242",
                        "type": "card",
                        "billing_details": {"email": "secret@example.com", "name": "Owner Secret"},
                        "card": {
                            "brand": "visa",
                            "last4": "4242",
                            "exp_month": 11,
                            "exp_year": 2029,
                            "fingerprint": "fp_should_never_leak",
                        },
                    }
                ]
            }

    fake_stripe = SimpleNamespace(Customer=FakeCustomer)
    adapter = StripeScopeCommerceAdapter("sk_test_fake", "whsec_fake", stripe_api=fake_stripe)
    methods = await adapter.list_payment_methods("cus_paying_123")
    assert methods == [
        {
            "connected": True,
            "brand": "visa",
            "last4": "4242",
            "exp_month": 11,
            "exp_year": 2029,
            "payment_method_id": "pm_card_visa_4242",
        }
    ]
    serialized = str(methods)
    assert "secret@example.com" not in serialized
    assert "fp_should_never_leak" not in serialized


@pytest.mark.asyncio
async def test_funding_checkout_payment_method_setup_and_list() -> None:
    class SetupAdapter(_FundingAdapter):
        def __init__(self) -> None:
            super().__init__()
            self.created_setup_requests: list[dict[str, Any]] = []
            self.saved_methods: list[dict[str, Any]] = []

        async def create(
            self, kind: str, request: dict[str, Any], *, idempotency_key: str
        ) -> dict[str, Any]:
            if kind == "customer":
                return {
                    "id": "cus_test_payer_1",
                    "object": "customer",
                    "metadata": request["metadata"],
                    "livemode": False,
                }
            if kind == "payment_method_setup":
                self.created_setup_requests.append(dict(request))
                return {
                    "id": "cs_test_setup_1",
                    "object": "checkout.session",
                    "mode": "setup",
                    "customer": request["customer"],
                    "client_reference_id": request["client_reference_id"],
                    "metadata": request["metadata"],
                    "livemode": False,
                    "url": "https://checkout.stripe.com/c/pay/cs_test_setup_1",
                }
            return await super().create(kind, request, idempotency_key=idempotency_key)

        async def list_payment_methods(
            self, customer_id: str, *, limit: int = 10
        ) -> list[dict[str, Any]]:
            assert customer_id.startswith("cus_")
            return list(self.saved_methods)

    class CustomerOperationStore(_OperationStore):
        def __init__(self) -> None:
            super().__init__()
            self.customers: dict[str, dict[str, Any]] = {}

        async def bind_environment(self, *, platform_account_id: str, livemode: bool) -> None:
            _ = (platform_account_id, livemode)

        async def fetchval(self, sql: str, *args: Any) -> Any:
            _ = (sql, args)
            return False

        async def execute(self, sql: str, *args: Any) -> Any:
            if "scope_commerce_stripe_customers" in sql:
                user_id, customer_id, livemode = args
                self.customers.setdefault(
                    user_id,
                    {"user_id": user_id, "customer_id": customer_id, "livemode": livemode},
                )
                return "INSERT 0 1"
            return await super().execute(sql, *args)

        async def fetchrow(self, sql: str, *args: Any) -> Any:
            if "scope_commerce_stripe_customers" in sql:
                return self.customers.get(args[0])
            return await super().fetchrow(sql, *args)

    adapter = SetupAdapter()
    store = CustomerOperationStore()
    service = _funding_service(store, adapter)

    # Before any setup, list_payment_methods returns disconnected without creating a customer.
    empty = await service.list_payment_methods(user_id="payer_1")
    assert empty["connected"] is False
    assert empty["payment_methods"] == []
    assert store.customers == {}

    # Create setup checkout session: mode="setup", currency="usd", payment_method_types=["card", "link"], charged=False.
    op_id = str(uuid4())
    setup = await service.payment_method_setup_checkout(
        payer_user_id="payer_1",
        operation_id=op_id,
        return_surface="one",
    )
    assert setup["status"] == "setup_open"
    assert setup["charged"] is False
    assert setup["checkoutUrl"] == "https://checkout.stripe.com/c/pay/cs_test_setup_1"
    assert len(adapter.created_setup_requests) == 1
    req = adapter.created_setup_requests[0]
    assert req["mode"] == "setup"
    assert req["currency"] == "usd"
    assert req["payment_method_types"] == ["card", "link"]
    assert "payer_1" in store.customers

    # Once Stripe has a saved payment method, list_payment_methods returns non-secret summary.
    adapter.saved_methods = [
        {
            "connected": True,
            "brand": "mastercard",
            "last4": "5555",
            "exp_month": 8,
            "exp_year": 2030,
            "payment_method_id": "pm_mc_5555",
        }
    ]
    listed = await service.list_payment_methods(user_id="payer_1")
    assert listed["connected"] is True
    assert listed["brand"] == "mastercard"
    assert listed["last4"] == "5555"
    assert listed["payment_method_id"] == "pm_mc_5555"


@pytest.mark.asyncio
async def test_scope_commerce_payment_method_routes(monkeypatch: pytest.MonkeyPatch) -> None:
    class FakeProvider:
        async def list_payment_methods(self, *, user_id: str) -> dict[str, Any]:
            assert user_id == "owner_route_1"
            return {
                "connected": True,
                "brand": "visa",
                "last4": "4242",
                "exp_month": 12,
                "exp_year": 2028,
                "payment_method_id": "pm_visa_4242",
                "payment_methods": [
                    {
                        "connected": True,
                        "brand": "visa",
                        "last4": "4242",
                        "exp_month": 12,
                        "exp_year": 2028,
                        "payment_method_id": "pm_visa_4242",
                    }
                ],
            }

        async def payment_method_setup_checkout(
            self,
            *,
            payer_user_id: str,
            operation_id: str,
            return_surface: str = "one",
        ) -> dict[str, Any]:
            assert payer_user_id == "owner_route_1"
            assert return_surface == "one"
            return {
                "setupId": operation_id,
                "checkoutUrl": "https://checkout.stripe.com/c/pay/cs_route_setup",
                "returnUrl": "https://one.hussh.si/one?paymentMethodSetup=1",
                "status": "setup_open",
                "charged": False,
            }

    from api.middleware import require_firebase_auth_read_only

    monkeypatch.setattr(routes, "_enabled", lambda: True)
    monkeypatch.setattr(routes, "_provider", FakeProvider)

    app = FastAPI()
    app.include_router(routes.router)
    app.dependency_overrides[require_firebase_auth_read_only] = lambda: "owner_route_1"

    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        get_resp = await client.get("/api/scope-commerce/payment-methods")
        assert get_resp.status_code == 200
        assert get_resp.headers["cache-control"] == "private, no-store"
        get_body = get_resp.json()
        assert get_body["enabled"] is True
        assert get_body["connected"] is True
        assert get_body["brand"] == "visa"
        assert get_body["last4"] == "4242"

        post_resp = await client.post("/api/scope-commerce/payment-methods/setup", json={})
        assert post_resp.status_code == 200
        assert post_resp.headers["cache-control"] == "private, no-store"
        post_body = post_resp.json()
        assert post_body["url"] == "https://checkout.stripe.com/c/pay/cs_route_setup"
        assert post_body["mode"] == "setup"
        assert post_body["charged"] is False


@pytest.mark.asyncio
async def test_manage_connector_routes_stripe_paying_away_from_seller_payouts(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(connector_chat_tools, "pod_mode", lambda: False)

    async def fake_validate(_owner: str, _token: Any) -> bool:
        return True

    monkeypatch.setattr(connector_chat_tools, "validate_first_party_owner_token", fake_validate)
    monkeypatch.setattr(connector_chat_tools, "resolve_request_secret", lambda v: v)

    payout_called = False

    async def fail_if_payout_called(_owner: str, _screen: dict[str, Any]) -> dict[str, bool]:
        nonlocal payout_called
        payout_called = True
        return {"connected": True, "payouts_enabled": True, "details_submitted": True}

    monkeypatch.setattr(connector_chat_tools, "_stripe_posture", fail_if_payout_called)

    # Case 1: provider="stripe" with purpose="paying" MUST route to stripe_paying, NEVER payouts!
    ctx = _owner_ctx(
        screen_state={
            "stripe_paying_connected": True,
            "stripe_paying_brand": "visa",
            "stripe_paying_last4": "4242",
            "stripe_paying_payment_method_id": "pm_123",
        }
    )
    res_paying = await connector_chat_tools.manage_connector(
        provider="stripe",
        tool_context=ctx,
        operation="connect",
        purpose="paying",
    )
    assert payout_called is False
    assert res_paying["provider"] == "stripe_paying"
    assert res_paying["purpose"] == "paying"
    assert res_paying["connected"] is True
    assert res_paying["charged"] is False
    assert res_paying["brand"] == "visa"
    assert res_paying["last4"] == "4242"
    assert "Nothing is charged before you tap confirm" in res_paying["message"]

    # Case 2: provider="stripe_paying" when disconnected returns connect_required and never calls payouts.
    disconnected_ctx = _owner_ctx(screen_state={})
    res_unlinked = await connector_chat_tools.manage_connector(
        provider="stripe_paying",
        tool_context=disconnected_ctx,
        operation="connect",
    )
    assert payout_called is False
    assert res_unlinked["provider"] == "stripe_paying"
    assert res_unlinked["purpose"] == "paying"
    assert res_unlinked["status"] == "connect_required"
    assert res_unlinked["charged"] is False

    # Case 3: provider="stripe" with default/payouts purpose stays on Seller Payouts.
    res_payouts = await connector_chat_tools.manage_connector(
        provider="stripe",
        tool_context=disconnected_ctx,
        operation="status",
    )
    assert payout_called is True
    assert res_payouts["provider"] == "stripe"
    assert res_payouts["purpose"] == "payouts"


@pytest.mark.asyncio
async def test_prepare_bill_payment_validates_and_never_charges(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(connector_chat_tools, "pod_mode", lambda: False)

    async def fake_validate(_owner: str, _token: Any) -> bool:
        return True

    monkeypatch.setattr(connector_chat_tools, "validate_first_party_owner_token", fake_validate)
    monkeypatch.setattr(connector_chat_tools, "resolve_request_secret", lambda v: v)

    ctx = _owner_ctx(
        screen_state={
            "stripe_paying_connected": True,
            "stripe_paying_brand": "visa",
            "stripe_paying_last4": "4242",
            "stripe_paying_payment_method_id": "pm_visa_4242",
        }
    )
    prepared = await connector_chat_tools.prepare_bill_payment(
        merchant="PG&E Electric",
        amount=142.35,
        currency="usd",
        due_date="2027-01-20",
        billing_cycle="monthly",
        bill_url="https://www.pge.com/pay",
        tool_context=ctx,
    )
    assert prepared["status"] == "confirmation_required"
    assert prepared["charged"] is False
    assert prepared["merchant"] == "PG&E Electric"
    assert prepared["amount"] == 142.35
    assert prepared["currency"] == "USD"
    assert prepared["due_date"] == "2027-01-20"
    assert prepared["paying_method"]["connected"] is True
    assert prepared["paying_method"]["last4"] == "4242"
    assert prepared["next_step_kind"] == "owner_confirm_tap"

    bad_url = await connector_chat_tools.prepare_bill_payment(
        merchant="PG&E Electric",
        amount=142.35,
        bill_url="http://insecure.example.com/pay",
        tool_context=ctx,
    )
    assert bad_url["status"] == "invalid_argument"
    assert bad_url["charged"] is False


def test_morphy_a2ui_stripe_paying_and_payment_preparation_surfaces() -> None:
    connector_surface = build_connector_status_surface(
        provider="stripe_paying",
        status="connect_required",
    )
    validated_conn = validate_surface_message(connector_surface)
    assert validated_conn["createSurface"]["catalogId"] == ONE_A2UI_CATALOG_ID
    assert validated_conn["createSurface"]["dataModel"]["provider"] == "stripe_paying"
    assert validated_conn["createSurface"]["dataModel"]["purpose"] == "paying"

    prep_connected = build_payment_preparation_surface(
        merchant="Comcast Internet",
        amount=79.99,
        currency="USD",
        due_date="2027-01-12",
        billing_cycle="monthly",
        paying_method={"connected": True, "brand": "visa", "last4": "4242"},
    )
    validated_connected = validate_surface_message(prep_connected)
    assert validated_connected["createSurface"]["dataModel"]["charged"] is False
    assert validated_connected["createSurface"]["dataModel"]["payingMethodConnected"] is True
    conn_actions = next(
        c["actions"]
        for c in validated_connected["createSurface"]["components"]
        if c["component"] == "ActionRow"
    )
    assert any(a["intent"].startswith("payment.confirm:") for a in conn_actions)

    prep_unlinked = build_payment_preparation_surface(
        merchant="Comcast Internet",
        amount=79.99,
        currency="USD",
        due_date="2027-01-12",
        billing_cycle="monthly",
        paying_method={"connected": False},
    )
    validated_unlinked = validate_surface_message(prep_unlinked)
    assert validated_unlinked["createSurface"]["dataModel"]["charged"] is False
    unlinked_actions = next(
        c["actions"]
        for c in validated_unlinked["createSurface"]["components"]
        if c["component"] == "ActionRow"
    )
    assert any(a["intent"] == "connector.connect:stripe_paying" for a in unlinked_actions)
