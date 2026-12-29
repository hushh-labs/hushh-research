"""Read a fixed public catalog on an authorized Agent One chat turn."""

from google.adk.tools.tool_context import ToolContext

from hushh_mcp.adk_bridge.delegation import validate_first_party_owner_token
from hushh_mcp.one_adk.request_secrets import resolve_request_secret
from hushh_mcp.services.shopping.availability import shopping_comparison_enabled
from hushh_mcp.services.shopping.storefront import read_comparison


async def _access_error(tool_context: ToolContext) -> dict | None:
    state = tool_context.state
    owner = state.get("hussh:user_id")
    if not shopping_comparison_enabled() or state.get("temp:one_execution_surface") != "typed_chat":
        return {"status": "unavailable"}
    if not owner or tool_context.user_id != owner:
        return {"status": "unlock_required"}
    token = resolve_request_secret(state.get("hussh:consent_token"))
    if not await validate_first_party_owner_token(owner, token):
        return {"status": "unlock_required"}
    return None


async def search_product_offers(
    product: str, catalog: str, tool_context: ToolContext, budget_cents: int | None = None
) -> dict:
    """Find available US product variants. Catalog: audio, keyboards, monitors, coffee, kitchen or shoes.
    Supply public product terms only. Budget is an optional positive USD amount in cents.
    """
    from hushh_mcp.services.shopping.search import search_offers

    error = await _access_error(tool_context)
    if error:
        return error
    result: dict = await search_offers(product, catalog, budget_cents)
    if result["status"] == "found":
        result["buyer_requests_path"] = "/one/shopping?view=catalog#buyer-requests"
    return result


async def compare_hd600_offers(tool_context: ToolContext) -> dict:
    """Check US prices and reviewed card rewards for new Sennheiser HD 600 headphones."""
    error = await _access_error(tool_context)
    if error:
        return error
    comparison = await read_comparison()
    return {"status": "checked", "detailPath": "/one/shopping", **comparison}
