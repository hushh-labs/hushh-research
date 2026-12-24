"""Public stock screening for agents: ``GET /api/one/pod/market/screening``.

The screening list (investable tiers, avoid list, criteria) is Hussh reference
data in the hub database. An agent holds no database credential, so its stock
tools ask here instead. The answer is the same bounded view the tool builds on
the hub, for one ticker the caller names: nothing about any person.

Only a verified agent may call it, so the curated list is not public.
Mounted on the hub only.
"""

from __future__ import annotations

from typing import Any, Optional

from fastapi import APIRouter, Header, HTTPException, Query, Request

from api.routes.one.pod_identity_auth import verify_pod_request
from hushh_mcp.one_adk.finance_market_tools import normalize_tickers, screening_view
from hushh_mcp.services.renaissance_service import get_renaissance_service

router = APIRouter(prefix="/api/one/pod/market", tags=["personal-agent"])


@router.get("/screening")
async def get_pod_market_screening(
    request: Request,
    symbol: str = Query(min_length=1, max_length=16),
    authorization: Optional[str] = Header(default=None),
) -> dict[str, Any]:
    if await verify_pod_request(request, authorization) is None:
        raise HTTPException(status_code=401, detail="agent identity required")
    symbols = normalize_tickers(symbol, limit=1)
    if not symbols:
        raise HTTPException(status_code=422, detail="pass one ticker symbol")
    context = await get_renaissance_service().get_analysis_context(symbols[0])
    return {"ticker": symbols[0], "screening": screening_view(context)}
