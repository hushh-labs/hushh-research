# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Say, per tool, whether One Live keeps talking while the tool runs.

Vertex treats a Live tool with no declared ``behavior`` as ``NON_BLOCKING``, so
leaving it unset lets the model carry on past a change it has only asked for.
Every tool of the Live head is therefore declared explicitly: slow lookups on
the short list below run in the background, and everything else, including any
tool this file has never heard of, holds the turn until its result is back.

Background results need no explicit ``scheduling``: Vertex applies
``WHEN_IDLE`` when it is omitted. Setting it on the tool would also stamp the
text head's responses, because both heads share the same tool objects.

ADK opens the Live connection before any ``before_model_callback`` runs, so the
declarations are marked while the request is assembled, by a toolset that sits
last in the roster and contributes no tools of its own.
"""

from __future__ import annotations

from typing import Any

from google.adk.agents.readonly_context import ReadonlyContext
from google.adk.models.llm_request import LlmRequest
from google.adk.tools.base_tool import BaseTool
from google.adk.tools.base_toolset import BaseToolset
from google.adk.tools.tool_context import ToolContext
from google.genai import types

# Lookups that change nothing and can take seconds. A delegate belongs here only
# when every tool it can reach is itself a lookup: ``finance`` qualifies, and the
# ``ask_*`` delegates do not, because each of them can also prepare a change.
BACKGROUND_LIVE_TOOLS: frozenset[str] = frozenset(
    {
        "calendar_availability",
        "calendar_calendars",
        "calendar_changes",
        "calendar_event_detail",
        "calendar_events",
        "calendar_free_slots",
        "calendar_insights",
        "calendar_invitations",
        "calendar_meeting_notes",
        "calendar_schedules",
        "calendar_shared_free_slots",
        "calendar_summary",
        "finance",
        "get_market_quotes",
        "get_ticker_news",
        "gmail_list_needs_reply",
        "gmail_mailbox_insights",
        "gmail_read_attachment",
        "gmail_read_thread",
        "gmail_scan_receipts",
        "gmail_search_mail",
        "google_search",
        "inspect_selected_drive_files",
        "read_google_drive",
        "read_my_day",
        "read_wiki_page",
        "search_wiki",
    }
)

# Models whose Vertex documentation covers background tool calls. Others keep
# the declaration they had, so a rollback model never sees an unknown field.
_ASYNC_TOOL_MODELS: frozenset[str] = frozenset({"gemini-3.8-live"})


def live_tool_behavior(name: str) -> types.Behavior:
    """Background only for a known lookup; anything unknown holds the turn."""
    return types.Behavior.NON_BLOCKING if name in BACKGROUND_LIVE_TOOLS else types.Behavior.BLOCKING


class LiveToolBehaviorToolset(BaseToolset):
    """Declares ``behavior`` on every Live function without touching the shared tools."""

    def __init__(self, *, model_id: str) -> None:
        super().__init__()
        self._enabled = str(model_id or "").strip() in _ASYNC_TOOL_MODELS

    async def get_tools(self, readonly_context: ReadonlyContext | None = None) -> list[BaseTool]:
        del readonly_context
        return []

    async def process_llm_request(
        self, *, tool_context: ToolContext, llm_request: LlmRequest
    ) -> None:
        del tool_context
        config = llm_request.config
        if not self._enabled or not config.tools:
            return
        marked: list[Any] = []
        for entry in config.tools:
            if not isinstance(entry, types.Tool) or not entry.function_declarations:
                marked.append(entry)
                continue
            marked.append(
                entry.model_copy(
                    update={
                        "function_declarations": [
                            declaration.model_copy(
                                update={"behavior": live_tool_behavior(declaration.name or "")}
                            )
                            for declaration in entry.function_declarations
                        ]
                    }
                )
            )
        config.tools = marked
