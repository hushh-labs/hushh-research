# api/routes/finance/__init__.py
"""
Agent Kai API Routes - Modular Package

This package organizes Kai routes into logical modules:
- chat.py: Conversational chat endpoint with auto-learning
- portfolio.py: Portfolio import and analysis
- plaid_vault.py: Zero-knowledge Plaid passthrough (device holds the access token; no server storage)
- analyze.py: Non-streaming analysis endpoint
- stream.py: SSE streaming analysis endpoint
- decisions.py: Decision history (reads from domain_summaries; legacy CRUD returns 410)
- consent.py: Kai-specific consent grants
- support.py: Profile support and bug-report messaging via Gmail API
- agent_chat.py: Gemini-backed Agent text chat with encrypted durable history
- location.py: legacy prototype only; not mounted for product traffic

All sub-routers are aggregated into `kai_router` for backward compatibility.
"""

from fastapi import APIRouter

from .analyze import router as analyze_router
from .chat import router as chat_router
from .consent import router as consent_router
from .decisions import router as decisions_router
from .gmail import router as gmail_router
from .health import router as health_router
from .local_runtime import router as local_runtime_router
from .losers import router as losers_router
from .market_insights import router as market_insights_router
from .plaid_vault import router as plaid_vault_router
from .portfolio import router as portfolio_router
from .price_history import router as price_history_router
from .stream import router as stream_router
from .support import router as support_router

# Canonical Finance router (/api/finance) plus compatibility alias (/api/kai)
# so live native builds, Gmail/Plaid callbacks, and older clients keep working cleanly.
finance_router = APIRouter(prefix="/api/finance", tags=["finance"])
kai_router = APIRouter(prefix="/api/kai", tags=["kai"])

# NOTE: Keep these paths listed for route-contract verification.
# The verify-route-contracts script checks for literal strings in this file.
KAI_ROUTE_CONTRACT_PATHS = [
    "/health",
    "/local-runtime/capability",
    "/chat",
    "/chat/history/{conversation_id}",
    "/chat/conversations/{user_id}",
    "/chat/initial-state/{user_id}",
    "/consent/grant",
    "/analyze",
    "/analyze/stream",
    "/analyze/run/start",
    "/analyze/run/active",
    "/analyze/run/{run_id}/stream",
    "/analyze/run/{run_id}/cancel",
    "/portfolio/import",
    "/portfolio/import/stream",
    "/portfolio/import/run/start",
    "/portfolio/import/run/active",
    "/portfolio/import/run/{run_id}/stream",
    "/portfolio/import/run/{run_id}/cancel",
    "/portfolio/summary/{user_id}",
    "/plaid/vault/link-token",
    "/plaid/vault/exchange",
    "/plaid/vault/snapshot",
    "/plaid/vault/remove",
    "/gmail/connect/start",
    "/gmail/connect/complete",
    "/gmail/status/{user_id}",
    "/gmail/disconnect",
    "/gmail/sync",
    "/gmail/reconcile",
    "/gmail/sync/{run_id}",
    "/gmail/receipts/{user_id}",
    "/gmail/receipts/scan",
    "/gmail/receipts/detail",
    "/gmail/receipts/notice",
    "/gmail/receipts/notice/source",
    "/gmail/receipts-memory/preview",
    "/gmail/receipts-memory/artifacts/{artifact_id}",
    "/gmail/webhook",
    "/support/message",
    "/dashboard/profile-picks/{user_id}",
    "/portfolio/analyze-losers",
    "/portfolio/analyze-losers/stream",
    "/market/insights/baseline/{user_id}",
    "/market/insights/{user_id}",
    "/market/news/baseline/{user_id}",
    "/market/news/{user_id}",
    "/market/history/{user_id}",
    "/stock-preview/{user_id}",
]

_FINANCE_SUBROUTERS = (
    health_router,
    chat_router,
    portfolio_router,
    plaid_vault_router,
    consent_router,
    analyze_router,
    stream_router,
    decisions_router,
    losers_router,
    local_runtime_router,
    market_insights_router,
    price_history_router,
)

for _subrouter in _FINANCE_SUBROUTERS:
    finance_router.include_router(_subrouter)
    kai_router.include_router(_subrouter)

# Mail and Support remain under their existing compatibility prefix.
kai_router.include_router(gmail_router)
kai_router.include_router(support_router)

# Export for server.py
router = kai_router
