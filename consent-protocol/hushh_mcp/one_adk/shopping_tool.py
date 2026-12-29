"""Read a fixed public catalog on an authorized Agent One chat turn."""

from google.adk.tools.tool_context import ToolContext

from hushh_mcp.adk_bridge.delegation import validate_first_party_owner_token
from hushh_mcp.one_adk.request_secrets import resolve_request_secret
from hushh_mcp.services.shopping.availability import shopping_comparison_enabled
from hushh_mcp.services.shopping.storefront import read_comparison


async def compare_hd600_offers(tool_context: ToolContext) -> dict:
    """Check US prices and reviewed card rewards for new Sennheiser HD 600 headphones."""
    state = tool_context.state
    owner = state.get("hussh:user_id")
    if not shopping_comparison_enabled() or state.get("temp:one_execution_surface") != "typed_chat":
        return {"status": "unavailable"}
    if not owner or tool_context.user_id != owner:
        return {"status": "unlock_required"}
    token = resolve_request_secret(state.get("hussh:consent_token"))
    if not await validate_first_party_owner_token(owner, token):
        return {"status": "unlock_required"}
    comparison = await read_comparison()
    return {"status": "checked", "detailPath": "/one/shopping", **comparison}
