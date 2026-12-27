"""The typed signal that the person asked for a file.

The app can turn a table or list in an answer into a PDF or a spreadsheet. A
long table of real data gets those buttons on its own. Anything else gets them
only when the person asked for a file, and only the model can tell that in any
language, so it says so here instead of the app matching English words.

This is reply chrome, like suggested next steps: it reads nothing, writes
nothing, and needs no extra model call when it ends an answered step.
"""

from __future__ import annotations

import re
from typing import Any

from google.adk.tools.tool_context import ToolContext

from hushh_mcp.one_adk.external_read_boundary import STATE_EXECUTION_SURFACE
from hushh_mcp.one_adk.follow_up_suggestions import (
    FILE_OFFER_TOOL_NAME,
    current_answer_text,
    ends_turn_after_answer_and_only_call,
)

# A table row or a list item: the two shapes the app can turn into a file.
_FILE_ROW = re.compile(r"^\s*(?:[-*•]|\d+[.)])\s+\S|^\s*\|.*\S.*\|", re.MULTILINE)
_MIN_FILE_ROWS = 2


async def offer_file_download(tool_context: ToolContext) -> dict[str, Any]:
    """Put PDF and spreadsheet download buttons under your answer.

    The person asked, in any language, for a file, export, download, PDF, CSV or
    spreadsheet: call this in your first response, beside whatever reads the data.
    Nothing else shows the buttons. Then write the full table or list as your answer.
    Never for an ordinary answer, or for a file in Google Drive.
    """
    if tool_context.state.get(STATE_EXECUTION_SURFACE) != "typed_chat":
        return {"status": "unavailable"}
    if len(_FILE_ROW.findall(current_answer_text(tool_context))) < _MIN_FILE_ROWS:
        # Asked for before the answer is written. The app shows nothing until it has rows.
        return {
            "status": "ready",
            "next_step": "Write the full table or list now. The buttons appear under it.",
        }
    if ends_turn_after_answer_and_only_call(tool_context, FILE_OFFER_TOOL_NAME):
        tool_context.actions.skip_summarization = True
    return {"status": "shown"}


def offers_file(response: Any) -> bool:
    """Whether this stored or live tool result put the download buttons on screen."""
    payload = getattr(response, "response", None)
    return (
        getattr(response, "name", None) == FILE_OFFER_TOOL_NAME
        and isinstance(payload, dict)
        and payload.get("status") in ("ready", "shown")
    )


__all__ = ["FILE_OFFER_TOOL_NAME", "offer_file_download", "offers_file"]
