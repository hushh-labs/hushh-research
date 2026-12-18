# tests/test_finance_analyze.py
"""
Unit tests for Kai analyze endpoint (/api/kai/analyze)

Tests VAULT_OWNER token enforcement and error handling.
"""

from datetime import UTC, datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from fastapi.testclient import TestClient

from api.routes.finance.analyze import router


@pytest.fixture
def client(shared_hub_owner, monkeypatch):
    """Create test client with router."""
    from fastapi import FastAPI

    from hushh_mcp.services.consent_db import ConsentDBService

    monkeypatch.setattr(ConsentDBService, "is_token_active", AsyncMock(return_value=True))
    app = FastAPI()
    app.include_router(router)

    return TestClient(app)


class TestAnalyzeRequiresVaultOwnerToken:
    """
    Test that /api/kai/analyze requires VAULT_OWNER token.
    No Firebase Auth fallback allowed per Consent-First Architecture.
    """

    @pytest.mark.asyncio
    async def test_analyze_missing_token_returns_401(self, client):
        """Test that missing Authorization header returns 401."""
        response = client.post("/analyze", json={"user_id": "test_user", "ticker": "AAPL"})

        assert response.status_code == 401
        assert "Bearer" in response.headers.get("WWW-Authenticate", "")
        assert "Missing Authorization header" in response.json()["detail"]

    @pytest.mark.asyncio
    async def test_analyze_invalid_token_returns_401(self, client):
        """Test that invalid token returns 401."""
        response = client.post(
            "/analyze",
            json={"user_id": "test_user", "ticker": "AAPL"},
            headers={"Authorization": "Bearer invalid_token_here"},
        )

        assert response.status_code == 401
        assert response.json()["detail"] == "Token validation failed."
        assert response.headers["WWW-Authenticate"] == "Bearer"

    @pytest.mark.asyncio
    async def test_analyze_mismatched_user_id_returns_403(self, client, vault_owner_token_for_user):
        """Test that user_id mismatch returns 403."""
        token = vault_owner_token_for_user("user_a")

        # Try to use it for user B
        response = client.post(
            "/analyze",
            json={"user_id": "user_b", "ticker": "AAPL"},
            headers={"Authorization": f"Bearer {token}"},
        )

        assert response.status_code == 403
        assert "User ID does not match" in response.json()["detail"]

    @pytest.mark.asyncio
    async def test_analyze_valid_token_succeeds(
        self, client, vault_owner_token_for_user, monkeypatch
    ):
        """Test that valid VAULT_OWNER token allows analysis."""
        from hushh_mcp.agents.finance import orchestrator

        token = vault_owner_token_for_user("test_user")
        result = SimpleNamespace(
            decision_id="test-analysis",
            ticker="AAPL",
            decision="hold",
            confidence=0.72,
            headline="Wait for earnings",
            processing_mode="auto",
            timestamp=datetime(2026, 12, 7, 18, tzinfo=UTC),
        )
        analyze = AsyncMock(return_value=result)
        factory = Mock(
            return_value=SimpleNamespace(
                analyze=analyze,
                decision_generator=SimpleNamespace(to_json=lambda _: '{"ticker":"AAPL"}'),
            )
        )
        monkeypatch.setattr(orchestrator, "KaiOrchestrator", factory)

        response = client.post(
            "/analyze",
            json={"user_id": "test_user", "ticker": "AAPL", "risk_profile": "balanced"},
            headers={"Authorization": f"Bearer {token}"},
        )

        assert response.status_code == 200, response.json()
        assert response.json()["decision"] == "hold"
        analyze.assert_awaited_once_with(ticker="AAPL", consent_token=token, context=None)


class TestAnalyzeRequestValidation:
    """Test request validation and error handling."""

    @pytest.mark.asyncio
    async def test_analyze_missing_ticker_returns_422(self, client, vault_owner_token_for_user):
        """Test that missing ticker returns 422 validation error."""
        token = vault_owner_token_for_user("test_user")

        response = client.post(
            "/analyze",
            json={"user_id": "test_user"},
            headers={"Authorization": f"Bearer {token}"},
        )

        assert response.status_code == 422

    @pytest.mark.asyncio
    async def test_analyze_invalid_risk_profile_returns_422(
        self, client, vault_owner_token_for_user
    ):
        """Test that invalid risk_profile returns 422."""
        token = vault_owner_token_for_user("test_user")

        response = client.post(
            "/analyze",
            json={"user_id": "test_user", "ticker": "AAPL", "risk_profile": "invalid"},
            headers={"Authorization": f"Bearer {token}"},
        )

        assert response.status_code == 422


if __name__ == "__main__":
    pytest.main([__file__, "-v"])
