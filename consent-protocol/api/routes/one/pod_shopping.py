"""Product lookup runs on the owner's private agent, using its locally verified app session."""

import asyncio

from fastapi import APIRouter, Depends, Header, HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from api.routes.one.pod_actions import _bounded_body
from api.routes.one.pod_owner_door import admit_owner_local, owner_local_door
from hushh_mcp.services.pod_owner_cloud import pod_owner_user_id
from hushh_mcp.services.pod_session_authority import SCOPE_POD_ACT
from hushh_mcp.services.shopping.availability import owner_shopping_available
from hushh_mcp.services.shopping.search import catalog_options, search_offers

router = APIRouter(prefix="/api/one/pod/shopping", tags=["Pod shopping"])


MAX_SEARCH_BODY_BYTES = 2048
SEARCH_BODY_TIMEOUT_SECONDS = 5.0


async def shopping_owner(
    response: Response,
    authorization: str | None = Header(default=None),
    x_consent_token: str | None = Header(default=None),
) -> str:
    owner = await _admit_shopping_owner(authorization, x_consent_token)
    response.headers["Cache-Control"] = "private, no-store"
    return owner


async def _admit_shopping_owner(
    authorization: str | None, x_consent_token: str | None, *, force_held: bool = False
) -> str:
    if not owner_shopping_available():
        raise HTTPException(404, detail="Shopping unavailable")
    door = await owner_local_door(
        x_consent_token, authorization, scope=SCOPE_POD_ACT, held=True, force_held=force_held
    )
    if not door.get("consent_token"):
        raise HTTPException(401, detail="Owner session required")
    claims = await admit_owner_local(scope=SCOPE_POD_ACT, **door)
    owner: str | None = pod_owner_user_id()
    if not owner or claims.get("user_id") != owner:
        raise HTTPException(403, detail="Owner session unavailable")
    return owner


class ProductSearch(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    product: str = Field(min_length=2, max_length=100)
    catalog: str = Field(min_length=2, max_length=20)
    budget_cents: int | None = Field(default=None, gt=0, le=100_000_000)


@router.get("/catalogs", dependencies=[Depends(shopping_owner)])
async def shopping_catalogs() -> dict:
    return {"catalogs": catalog_options()}


@router.post(
    "/search",
    openapi_extra={
        "requestBody": {
            "required": True,
            "content": {"application/json": {"schema": ProductSearch.model_json_schema()}},
        }
    },
)
async def product_search(request: Request, owner: str = Depends(shopping_owner)) -> dict:
    try:
        async with asyncio.timeout(SEARCH_BODY_TIMEOUT_SECONDS):
            raw = await _bounded_body(request, MAX_SEARCH_BODY_BYTES, "SHOPPING_SEARCH_TOO_LARGE")
    except TimeoutError:
        raise HTTPException(408, detail="Shopping request timed out") from None
    try:
        query = ProductSearch.model_validate_json(raw)
    except ValidationError:
        raise HTTPException(422, detail="Enter product terms and a supported catalog") from None
    authorization = request.headers.get("authorization")
    consent = request.headers.get("x-consent-token")

    async def require_access() -> None:
        current = await _admit_shopping_owner(authorization, consent, force_held=True)
        if current != owner:
            raise HTTPException(403, detail="Owner session unavailable")

    async def can_dispatch() -> bool:
        # A shared quote must not carry this session's refusal into another caller.
        try:
            await require_access()
        except HTTPException:
            return False
        return True

    await require_access()
    result: dict = await search_offers(
        query.product,
        query.catalog,
        query.budget_cents,
        owner_id=owner,
        can_dispatch=can_dispatch,
    )
    await require_access()
    if result["status"] == "invalid_request":
        raise HTTPException(422, detail="Enter product terms and a supported catalog")
    return result
