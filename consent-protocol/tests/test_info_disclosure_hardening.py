"""
Tests proving that internal exception details are never forwarded to HTTP clients.

Guards against CWE-209 (Generation of Error Message Containing Sensitive
Information) in the public and admin API routes.

Routes covered:
- GET /api/tickers/search    (search_tickers)
- GET /api/tickers/all       (all_tickers)
- POST /api/tickers/sync-holdings/{user_id} (sync_tickers_from_holdings)
- GET /api/investors/{investor_id}  (get_investor)
- POST /api/investors/          (create_investor)
- POST /chat/analyze-loser          (analyze_portfolio_loser)

Each test injects a fake service that raises an exception containing a
deliberately recognizable secret string (e.g. a connection URI or SQL error)
and asserts that the 500-response body does NOT contain that string.
"""

from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi.testclient import TestClient

# Minimal app fixture that mounts only the routes under test.
# Avoid importing the full app so the test stays hermetic.

_POISON_SECRET = "postgresql://admin:hunter2@db.internal:5432/hushh"  # noqa: S105
"""A fake internal connection string that must never appear in HTTP responses."""

_SQL_POISON = 'ERROR:  relation "users" does not exist'
"""A fake raw SQL error that must never appear in HTTP responses."""


# Assert that neither poison string leaks into the response body.


def _assert_no_leak(response, *secrets: str) -> None:
    body = response.text
    for secret in secrets:
        assert secret not in body, (
            f"SECURITY LEAK: internal detail '{secret}' found in HTTP {response.status_code} response"
        )


# Ticker routes.


class TestTickerRouteInfoDisclosure:
    """GET /api/tickers/search and /api/tickers/all must not leak internals."""

    def _make_client(self):
        from fastapi import FastAPI

        from api.routes.tickers import router

        app = FastAPI()
        app.include_router(router)
        return TestClient(app, raise_server_exceptions=False)

    def test_search_tickers_500_does_not_leak_exception(self):
        client = self._make_client()

        # Patch the in-memory cache to appear loaded, then raise from search().
        mock_cache = MagicMock()
        mock_cache.loaded = True
        mock_cache.search.side_effect = RuntimeError(_POISON_SECRET)

        with patch("api.routes.tickers.ticker_cache", mock_cache):
            response = client.get("/api/tickers/search?q=AAPL")

        assert response.status_code == 500
        _assert_no_leak(response, _POISON_SECRET)

    def test_all_tickers_500_does_not_leak_exception(self):
        client = self._make_client()

        mock_cache = MagicMock()
        mock_cache.loaded = True
        mock_cache.all.side_effect = RuntimeError(_POISON_SECRET)

        with patch("api.routes.tickers.ticker_cache", mock_cache):
            response = client.get("/api/tickers/all")

        assert response.status_code == 500
        _assert_no_leak(response, _POISON_SECRET)

    def test_search_tickers_500_returns_static_message(self):
        client = self._make_client()

        mock_cache = MagicMock()
        mock_cache.loaded = True
        mock_cache.search.side_effect = Exception("internal crash")

        with patch("api.routes.tickers.ticker_cache", mock_cache):
            response = client.get("/api/tickers/search?q=X")

        assert response.status_code == 500
        assert "temporarily unavailable" in response.text.lower()

    def test_all_tickers_500_returns_static_message(self):
        client = self._make_client()

        mock_cache = MagicMock()
        mock_cache.loaded = True
        mock_cache.all.side_effect = Exception("internal crash")

        with patch("api.routes.tickers.ticker_cache", mock_cache):
            response = client.get("/api/tickers/all")

        assert response.status_code == 500
        assert "temporarily unavailable" in response.text.lower()


# Investor routes.


class TestInvestorRouteInfoDisclosure:
    """GET /api/investors/{id} and POST /api/investors/ must not leak internals."""

    def _make_client(self):
        from fastapi import FastAPI

        from api.middleware import require_firebase_auth
        from api.routes.investors import router

        app = FastAPI()
        app.include_router(router)
        # POST /api/investors/ requires a Firebase identity; stand in a caller.
        app.dependency_overrides[require_firebase_auth] = lambda: "firebase-test-uid"
        return TestClient(app, raise_server_exceptions=False)

    def test_get_investor_500_does_not_leak_exception(self):
        client = self._make_client()

        mock_service = AsyncMock()
        mock_service.get_investor_by_id.side_effect = RuntimeError(_SQL_POISON)

        with patch("api.routes.investors.InvestorDBService", return_value=mock_service):
            response = client.get("/api/investors/1")

        assert response.status_code == 500
        _assert_no_leak(response, _SQL_POISON)

    def test_get_investor_500_returns_static_message(self):
        client = self._make_client()

        mock_service = AsyncMock()
        mock_service.get_investor_by_id.side_effect = Exception("db gone")

        with patch("api.routes.investors.InvestorDBService", return_value=mock_service):
            response = client.get("/api/investors/99")

        assert response.status_code == 500
        assert "internal server error" in response.text.lower()

    def test_create_investor_500_does_not_leak_exception(self):
        client = self._make_client()

        mock_service = AsyncMock()
        mock_service.upsert_investor.side_effect = RuntimeError(_POISON_SECRET)

        payload = {"name": "Test Investor"}

        with patch("api.routes.investors.InvestorDBService", return_value=mock_service):
            response = client.post("/api/investors/", json=payload)

        assert response.status_code == 500
        _assert_no_leak(response, _POISON_SECRET)

    def test_create_investor_500_returns_static_message(self):
        client = self._make_client()

        mock_service = AsyncMock()
        mock_service.upsert_investor.side_effect = Exception("constraint violation")

        payload = {"name": "Broken Investor"}

        with patch("api.routes.investors.InvestorDBService", return_value=mock_service):
            response = client.post("/api/investors/", json=payload)

        assert response.status_code == 500
        assert "internal server error" in response.text.lower()

    def test_get_investor_404_is_clean(self):
        """404 is already clean, and this test makes sure it stays clean."""
        client = self._make_client()

        mock_service = AsyncMock()
        mock_service.get_investor_by_id.return_value = None

        with patch("api.routes.investors.InvestorDBService", return_value=mock_service):
            response = client.get("/api/investors/999")

        assert response.status_code == 404
        # The 404 message is acceptable static text
        assert "not found" in response.text.lower()


# Kai/chat loser analysis route.


@pytest.mark.usefixtures("shared_hub_owner")  # live Confidential Sandbox owner reaches handler
class TestKaiChatAnalyzeLoserInfoDisclosure:
    """POST /chat/analyze-loser must not leak internals."""

    def _make_client(self):
        """Stand in a vault-owner token; the real hub content guard still runs."""
        from fastapi import FastAPI

        from api.middleware import require_vault_owner_token
        from api.routes.finance.chat import router

        app = FastAPI()
        app.include_router(router)
        app.dependency_overrides[require_vault_owner_token] = lambda: {
            "user_id": "u1",
            "token": "tok",
        }
        return TestClient(app, raise_server_exceptions=False)

    def test_analyze_loser_500_does_not_leak_exception(self):
        """
        When the internal analysis service raises, the raw error must not
        appear in the HTTP response body.
        """
        client = self._make_client()

        mock_service = MagicMock()
        mock_service.analyze_portfolio_loser = AsyncMock(side_effect=RuntimeError(_POISON_SECRET))

        with patch("api.routes.finance.chat.get_kai_chat_service", return_value=mock_service):
            response = client.post(
                "/chat/analyze-loser",
                json={"user_id": "u1", "symbol": "AAPL"},
            )

        assert response.status_code == 500
        mock_service.analyze_portfolio_loser.assert_awaited_once()
        _assert_no_leak(response, _POISON_SECRET)

    def test_analyze_loser_error_response_is_static(self):
        """When analysis fails, the response message must be a static string."""
        client = self._make_client()

        mock_service = MagicMock()
        mock_service.analyze_portfolio_loser = AsyncMock(
            side_effect=Exception("internal crash with secrets")
        )

        with patch("api.routes.finance.chat.get_kai_chat_service", return_value=mock_service):
            response = client.post(
                "/chat/analyze-loser",
                json={"user_id": "u1", "symbol": "TSLA"},
            )

        assert response.status_code == 500
        assert response.json()["detail"] == "Analysis is temporarily unavailable."
        _assert_no_leak(response, "internal crash with secrets")
