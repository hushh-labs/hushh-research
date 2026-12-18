"""Contract tests for canonical /api/finance/* routes and /api/kai/* compatibility."""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import Mock

from fastapi.routing import APIRoute

from api.routes.finance import finance_router, kai_router
from hushh_mcp.one_adk.legacy_navigation import APP_ROUTES
from hushh_mcp.services import advisor_payment_checkout as checkout


def _route_keys(router) -> set[tuple[str, str]]:
    keys: set[tuple[str, str]] = set()
    for route in router.routes:
        if not isinstance(route, APIRoute):
            continue
        for method in route.methods or ():
            if method in {"HEAD", "OPTIONS"}:
                continue
            keys.add((method, route.path))
    return keys


def test_finance_router_exposes_all_finance_routes_without_gmail_or_support() -> None:
    finance_keys = _route_keys(finance_router)
    kai_keys = _route_keys(kai_router)

    assert finance_keys, "finance_router must mount Finance endpoints"
    assert all(path.startswith("/api/finance") for _, path in finance_keys)
    assert all("/gmail" not in path and "/support" not in path for _, path in finance_keys)

    expected_from_kai = {
        (method, path.replace("/api/kai", "/api/finance", 1))
        for method, path in kai_keys
        if not path.startswith("/api/kai/gmail") and not path.startswith("/api/kai/support")
    }
    assert finance_keys == expected_from_kai


def test_kai_router_retains_gmail_and_support_routes() -> None:
    kai_paths = {path for _, path in _route_keys(kai_router)}
    assert any(path.startswith("/api/kai/gmail") for path in kai_paths)
    assert any(path.startswith("/api/kai/support") for path in kai_paths)
    assert "/api/kai/health" in kai_paths


def test_canonical_finance_urls_in_navigation_and_checkout(monkeypatch) -> None:
    assert APP_ROUTES["finance"] == "/one/finance"
    request_id = "req-123"
    payment = {
        "plan_revision": 1,
        "attempt": 1,
        "plan_hash": "a" * 64,
        "amount_cents": 2500,
        "payee_account": "acct_advisor",
        "checkout_session_id": None,
    }
    session = {
        "id": "cs_test_canonical_url",
        "livemode": False,
        "client_reference_id": request_id,
        "mode": "payment",
        "metadata": checkout.binding(request_id, payment),
        "amount_total": 2500,
        "currency": "usd",
        "status": "open",
        "url": "https://checkout.stripe.com/test",
    }
    create = Mock(return_value=session)
    provider = SimpleNamespace(checkout=SimpleNamespace(Session=SimpleNamespace(create=create)))
    monkeypatch.setattr(checkout, "_app_origin", lambda: "https://one.hushh.ai")

    checkout.create_checkout(provider, "test-key", request_id, payment)
    expected_return = (
        "https://one.hushh.ai/one/finance/portfolio/analysis"
        "?advisorReview=req-123&advisorSection=plan"
    )
    assert create.call_args.kwargs["success_url"] == expected_return
    assert create.call_args.kwargs["cancel_url"] == expected_return
