"""Owner-initiated comparison of public retailer listings."""

from fastapi import APIRouter, Depends, HTTPException, Response

from api.middleware import require_vault_owner_token
from hushh_mcp.services.shopping.availability import shopping_comparison_enabled
from hushh_mcp.services.shopping.storefront import read_comparison

router = APIRouter(prefix="/api/one/shopping", tags=["Shopping"])


@router.get("/hd600", dependencies=[Depends(require_vault_owner_token)])
async def hd600_comparison(response: Response) -> dict:
    if not shopping_comparison_enabled():
        raise HTTPException(status_code=404, detail="Comparison unavailable")
    response.headers["Cache-Control"] = "private, no-store"
    comparison: dict = await read_comparison()
    return comparison
