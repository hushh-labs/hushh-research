"""Public UI signal for a completed catalog lookup in this turn."""

from google.genai.types import FunctionResponse

from hushh_mcp.services.shopping.comparison import UPC


def checked_shopping_result(response: FunctionResponse) -> bool:
    if response.name != "compare_hd600_offers":
        return False
    payload = response.response or {}
    return payload.get("status") == "checked" and payload.get("upc") == UPC
