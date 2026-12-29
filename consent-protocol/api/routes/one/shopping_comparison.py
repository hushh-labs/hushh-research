"""Owner-initiated comparison of public retailer listings."""

from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Response
from pydantic import BaseModel, ConfigDict, Field

from api.middleware import require_vault_owner_token
from hushh_mcp.consent.subscriptions import SubscriptionError, SubscriptionStatus
from hushh_mcp.services.information_subscription_service import InformationSubscriptionService
from hushh_mcp.services.owner_placement_guard import hub_content_owner
from hushh_mcp.services.shopping.availability import shopping_comparison_enabled
from hushh_mcp.services.shopping.search import search_offers
from hushh_mcp.services.shopping.storefront import read_comparison

router = APIRouter(prefix="/api/one/shopping", tags=["Shopping"])


@router.get("/hd600", dependencies=[Depends(require_vault_owner_token)])
async def hd600_comparison(response: Response) -> dict:
    if not shopping_comparison_enabled():
        raise HTTPException(status_code=404, detail="Comparison unavailable")
    response.headers["Cache-Control"] = "private, no-store"
    comparison: dict = await read_comparison()
    return comparison


class ProductSearch(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    product: str = Field(min_length=2, max_length=100)
    catalog: str = Field(min_length=2, max_length=20)
    budget_cents: int | None = Field(default=None, gt=0)


@router.post("/search", dependencies=[Depends(hub_content_owner)])
async def product_search(request: ProductSearch, response: Response) -> dict:
    if not shopping_comparison_enabled():
        raise HTTPException(status_code=404, detail="Comparison unavailable")
    response.headers["Cache-Control"] = "private, no-store"
    result: dict = await search_offers(request.product, request.catalog, request.budget_cents)
    if result["status"] == "invalid_request":
        raise HTTPException(status_code=422, detail="Enter product terms and a supported catalog")
    return result


def subscription_service() -> InformationSubscriptionService:
    return InformationSubscriptionService()


def _shopping_scope(scope: str) -> bool:
    return scope.startswith("attr.shopping.preferences.")


@router.get("/subscriptions")
async def shopping_subscriptions(
    response: Response,
    owner: dict = Depends(require_vault_owner_token),
    service: InformationSubscriptionService = Depends(subscription_service),
) -> dict:
    if not shopping_comparison_enabled():
        raise HTTPException(status_code=404, detail="Shopping unavailable")
    response.headers["Cache-Control"] = "private, no-store"
    report = await service.transparency_report(owner["user_id"])
    return {"report": [row for row in report if _shopping_scope(row["subscription"]["scope"])]}


@router.post("/subscriptions/{subscription_id}/stop")
async def stop_shopping_subscription(
    subscription_id: UUID,
    response: Response,
    owner: dict = Depends(require_vault_owner_token),
    service: InformationSubscriptionService = Depends(subscription_service),
) -> dict:
    if not shopping_comparison_enabled():
        raise HTTPException(status_code=404, detail="Shopping unavailable")
    response.headers["Cache-Control"] = "private, no-store"
    user_id = owner["user_id"]
    current = await service.store.get(str(subscription_id))
    if (
        current is None
        or current.owner_user_id != user_id
        or not _shopping_scope(current.grant.scope)
    ):
        raise HTTPException(status_code=404, detail="Subscription unavailable")
    try:
        if current.status is not SubscriptionStatus.REVOKED:
            current = await service.revoke(user_id, str(subscription_id))
    except SubscriptionError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.message) from exc
    return {
        "subscription": current.owner_view(),
        "backing_grant": await service.backing_grant(current),
    }
