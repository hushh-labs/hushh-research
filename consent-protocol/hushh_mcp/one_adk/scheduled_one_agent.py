"""One's authored brain and roster, using the pinned native ADK task mode."""

from __future__ import annotations

from typing import Any

from google.adk.agents import LlmAgent

from hushh_mcp.services.pod_scheduled_authority import scheduled_tool_context
from hushh_mcp.services.pod_scheduled_checkpoint import ScheduledOneResult


def build_scheduled_one_agent(
    *,
    model: Any,
    consent_bundle_lookup=None,
    require_function_call: bool = False,
    memory_available: bool | None = None,
    environment: str | None = None,
    single_memory: bool = False,
) -> LlmAgent:
    # Keep import-time registration and route composition independent of this
    # optional task execution head. The ordinary constructor owns every tool,
    # instruction and callback; task mode omits unbound client-only receipt tools.
    from hushh_mcp.one_adk.agent_tree import build_one_text_agent
    from hushh_mcp.one_adk.scheduled_action_approval import (
        propose_scheduled_checkpoint_note,
        propose_scheduled_gmail_send,
        scheduled_verification_tools_enabled,
    )

    head = build_one_text_agent(
        model=model,
        allow_private_mcp=True,
        execution_mode="task",
        output_schema=ScheduledOneResult,
        consent_bundle_lookup=consent_bundle_lookup,
        memory_available=memory_available,
        single_memory=single_memory,
    )
    if scheduled_verification_tools_enabled(environment):
        existing_names = {
            getattr(t, "name", None) or getattr(t, "__name__", "") for t in head.tools
        }
        if "propose_scheduled_checkpoint_note" not in existing_names:
            from google.adk.tools import FunctionTool

            head.tools = [*head.tools, FunctionTool(propose_scheduled_checkpoint_note)]
    if environment == "dev":
        from google.adk.tools import FunctionTool

        head.tools = [*head.tools, FunctionTool(propose_scheduled_gmail_send)]
    if require_function_call:
        # Task-mode prose ends the Gemini turn without an ADK result. Keep every
        # admitted tool available, including the native, schema-validated finish.
        from google.genai import types

        config = head.generate_content_config or types.GenerateContentConfig()
        if config.tool_config is None:
            config.tool_config = types.ToolConfig(
                function_calling_config=types.FunctionCallingConfig(
                    mode=types.FunctionCallingConfigMode.ANY
                )
            )
        head.generate_content_config = config
    return head


def admitted_scheduled_surface(context: Any) -> bool:
    return bool(
        context.state.get("temp:one_execution_surface") == "scheduled_task"
    ) and scheduled_tool_context(context)


def scheduled_finish_tool(tool: Any, context: Any) -> bool:
    if not admitted_scheduled_surface(context) or getattr(context, "agent_name", None) != "one":
        return False
    # Pinned ADK 2.9 installs this tool during native task construction. A tool
    # named finish_task, or a child task's terminal, cannot bypass the read wall.
    from google.adk.agents.llm.task._finish_task_tool import FinishTaskTool

    return (
        isinstance(tool, FinishTaskTool)
        and tool._task_agent_name == "one"
        and tool.output_schema is ScheduledOneResult
    )
