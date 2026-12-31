"""Read public catalog quotes on behalf of the owner of the current private Pod."""

from typing import Any
from uuid import uuid4

from google.adk.tools import FunctionTool
from google.adk.tools.tool_context import ToolContext
from google.genai import types

from hushh_mcp.one_adk.morphy_a2ui import _compose_card_surface, format_human_a2ui_datetime
from hushh_mcp.one_adk.pod_chat_tools import _require_session_access
from hushh_mcp.services.shopping.availability import owner_shopping_available
from hushh_mcp.services.shopping.search import catalog_options, search_offers


async def search_product_offers(
    product: str,
    catalog: str,
    tool_context: ToolContext,
    budget_cents: int | None = None,
    reward_basis_points: int | None = None,
) -> dict[str, Any]:
    """Check public variants; apply USD budget and optional known reward rate locally (100 bps = 1%)."""
    if not owner_shopping_available():
        return {"status": "unavailable"}
    access, error = await _require_session_access(tool_context)
    if access is None:
        return error or {"status": "unavailable"}
    if reward_basis_points is not None and (
        type(reward_basis_points) is not int or not 0 <= reward_basis_points <= 10000
    ):
        return {"status": "invalid_request"}

    async def current_refusal() -> dict[str, Any] | None:
        if not owner_shopping_available():
            return {"status": "unavailable"}
        current, error = await _require_session_access(tool_context)
        if current is not access:
            return error or {"status": "blocked", "code": "POD_CHAT_OWNER_MISMATCH"}
        return None

    async def can_dispatch() -> bool:
        return await current_refusal() is None

    result: dict[str, Any] = await search_offers(
        product, catalog, budget_cents, owner_id=access.owner_id, can_dispatch=can_dispatch
    )
    # A vault lock or session change during the retailer read must withhold the result.
    if refusal := await current_refusal():
        return refusal
    if result["status"] != "found":
        return result
    rows = [
        [offer["product"], offer["variant"], f"${offer['cents'] / 100:,.2f}"]
        for offer in result["offers"]
    ]
    columns = ["Product", "Variant", "Price"]
    if reward_basis_points is not None:
        columns.extend([f"Est. reward ({reward_basis_points / 100:g}%)", "Est. after reward"])
        for row, offer in zip(rows, result["offers"], strict=True):
            cents = offer["cents"]
            reward = (cents * reward_basis_points + 5000) // 10000
            row.extend([f"${reward / 100:,.2f}", f"${(cents - reward) / 100:,.2f}"])
    checked = format_human_a2ui_datetime(result["checkedAt"], time_zone="UTC", include_tz=True)
    source = result["source"]
    subtitle = f"{source} · {checked}" if checked else source
    if result.get("partial"):
        subtitle += " · Some listings unavailable"
    surface = _compose_card_surface(
        surface_id=f"retail_{uuid4().hex}",
        title="Available offers",
        subtitle=subtitle,
        body_ids=["prices"],
        components=[
            {
                "id": "prices",
                "component": "DataTable",
                "label": "Prices before tax and shipping",
                "columns": columns,
                "rows": rows,
                "previewRows": min(3, len(rows)),
            }
        ],
    )
    return {**result, "status": "ok", "surface": surface}


class ShoppingCatalogTool(FunctionTool):
    """Advertise the configured catalogs only when the domain tool family is loaded."""

    def __init__(self) -> None:
        super().__init__(search_product_offers)

    def _get_declaration(self) -> types.FunctionDeclaration | None:
        declaration = super()._get_declaration()
        if declaration is not None:
            choices = ", ".join(option["id"] for option in catalog_options())
            declaration.description = f"{declaration.description} Catalogs: {choices}."
        return declaration
