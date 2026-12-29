"""Owner-initiated comparison of public retailer listings."""

from fastapi import APIRouter, Depends, HTTPException, Response
from pydantic import BaseModel, ConfigDict, Field

from api.middleware import require_vault_owner_token
from hushh_mcp.services.shopping.availability import shopping_comparison_enabled
from hushh_mcp.services.shopping.search import search_offers
from hushh_mcp.services.shopping.storefront import read_comparison

router = APIRouter(prefix="/api/one/shopping", tags=["Shopping"])


@router.get("/hd600", dependencies=[Depends(require_vault_owner_token)])
async def hd600_comparison(response: Response) -> dict:
    if not shopping_comparison_enabled():
        raise HTTPException(status_code=404, detail="Comparison unavailable")
    response.headers["Cache-Control"] = "private, no-store"
    return await read_comparison()


class ProductSearch(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    product: str = Field(min_length=2, max_length=100)
    catalog: str = Field(min_length=2, max_length=20)
    budget_cents: int | None = Field(default=None, gt=0)


@router.post("/search", dependencies=[Depends(require_vault_owner_token)])
async def product_search(request: ProductSearch, response: Response) -> dict:
    if not shopping_comparison_enabled():
        raise HTTPException(status_code=404, detail="Comparison unavailable")
    response.headers["Cache-Control"] = "private, no-store"
    result = await search_offers(request.product, request.catalog, request.budget_cents)
    if result["status"] == "invalid_request":
        raise HTTPException(status_code=422, detail="Enter product terms and a supported catalog")
    return result
