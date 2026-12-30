"""Product lookup runs on the owner's private agent, using its locally verified app session."""

from fastapi import APIRouter, Depends, Header, HTTPException, Response
from pydantic import BaseModel, ConfigDict, Field

from api.routes.one.pod_owner_door import admit_owner_local, owner_local_door
from hushh_mcp.services.pod_owner_cloud import pod_owner_user_id, private_pod_runtime
from hushh_mcp.services.pod_session_authority import SCOPE_POD_ACT
from hushh_mcp.services.shopping.availability import shopping_comparison_enabled
from hushh_mcp.services.shopping.search import catalog_options, search_offers

router = APIRouter(prefix="/api/one/pod/shopping", tags=["Pod shopping"])


async def shopping_owner(
    response: Response,
    authorization: str | None = Header(default=None),
    x_consent_token: str | None = Header(default=None),
) -> str:
    if not shopping_comparison_enabled() or not private_pod_runtime():
        raise HTTPException(404, detail="Shopping unavailable")
    door = await owner_local_door(x_consent_token, authorization, scope=SCOPE_POD_ACT, held=True)
    if not door.get("consent_token"):
        raise HTTPException(401, detail="Owner session required")
    claims = await admit_owner_local(scope=SCOPE_POD_ACT, **door)
    owner: str | None = pod_owner_user_id()
    if not owner or claims.get("user_id") != owner:
        raise HTTPException(403, detail="Owner session unavailable")
    response.headers["Cache-Control"] = "private, no-store"
    return owner


class ProductSearch(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    product: str = Field(min_length=2, max_length=100)
    catalog: str = Field(min_length=2, max_length=20)
    budget_cents: int | None = Field(default=None, gt=0, le=100_000_000)


@router.get("/catalogs", dependencies=[Depends(shopping_owner)])
async def shopping_catalogs() -> dict:
    return {"catalogs": catalog_options()}


@router.post("/search")
async def product_search(request: ProductSearch, owner: str = Depends(shopping_owner)) -> dict:
    result: dict = await search_offers(
        request.product, request.catalog, request.budget_cents, owner_id=owner
    )
    if result["status"] == "invalid_request":
        raise HTTPException(422, detail="Enter product terms and a supported catalog")
    return result
