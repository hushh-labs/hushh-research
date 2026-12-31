"""The hub holds the owner's consent records. Shopping searches run on the private Pod."""

from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, Response

from api.middleware import require_vault_owner_token
from hushh_mcp.consent.subscriptions import SubscriptionError, SubscriptionStatus
from hushh_mcp.services.information_subscription_service import InformationSubscriptionService
from hushh_mcp.services.shopping.availability import shopping_comparison_enabled

router = APIRouter(prefix="/api/one/shopping", tags=["Shopping"])


def subscription_service() -> InformationSubscriptionService:
    return InformationSubscriptionService()


def _shopping_scope(scope: str) -> bool:
    return scope.startswith("attr.shopping.preferences.")


def _read_error(exc: SubscriptionError) -> HTTPException:
    if exc.code == "SHOPPING_HISTORY_BUSY":
        return HTTPException(
            status_code=503,
            detail={"code": exc.code, "message": exc.message},
            headers={"Cache-Control": "private, no-store", "Retry-After": "2"},
        )
    return HTTPException(status_code=exc.status_code, detail=exc.message)


@router.get("/subscriptions")
async def shopping_subscriptions(
    response: Response,
    cursor: str | None = Query(default=None, min_length=1, max_length=96),
    limit: int = Query(default=20, ge=1, le=40),
    owner: dict = Depends(require_vault_owner_token),
    service: InformationSubscriptionService = Depends(subscription_service),
) -> dict:
    if not shopping_comparison_enabled():
        raise HTTPException(status_code=404, detail="Shopping unavailable")
    response.headers["Cache-Control"] = "private, no-store"
    try:
        page: dict = await service.shopping_report_page(owner["user_id"], cursor, limit)
        return page
    except SubscriptionError as exc:
        raise _read_error(exc) from exc


@router.get("/subscriptions/{subscription_id}/flows")
async def shopping_subscription_flows(
    subscription_id: UUID,
    response: Response,
    cursor: int | None = Query(default=None, ge=1, le=2**63 - 1),
    limit: int = Query(default=20, ge=1, le=40),
    owner: dict = Depends(require_vault_owner_token),
    service: InformationSubscriptionService = Depends(subscription_service),
) -> dict:
    if not shopping_comparison_enabled():
        raise HTTPException(status_code=404, detail="Shopping unavailable")
    response.headers["Cache-Control"] = "private, no-store"
    try:
        page: dict = await service.shopping_flow_page(
            owner["user_id"], subscription_id, cursor, limit
        )
        return page
    except SubscriptionError as exc:
        raise _read_error(exc) from exc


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
