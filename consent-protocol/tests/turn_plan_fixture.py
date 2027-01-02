"""One isolated dispatch reading for SDK scripts that exercise other contracts."""

from google.adk.models.llm_request import LlmRequest
from google.adk.models.llm_response import LlmResponse
from google.genai import types

from hushh_mcp.one_adk.turn_dispatch import Request


def turn_plan_response(llm_request: LlmRequest) -> LlmResponse | None:
    """Keep the root script and all specialist/authority readings on their own schemas."""
    if llm_request.config.response_schema is not Request:
        return None
    assert not llm_request.tools_dict
    plan = Request(
        steps=[],
        public_link_quote="",
        archive_scope_quote="",
        draft_only=False,
        from_shown_mail=False,
        reply_ordinal=0,
        continues_pending_message=False,
    )
    return LlmResponse(
        content=types.Content(role="model", parts=[types.Part(text=plan.model_dump_json())])
    )
