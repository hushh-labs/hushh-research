"""Native ADK 2.15 ComputerUseToolset wiring over the consented PodComputer port.

Delegates legacy and modern Gemini 3.x/4.x action discovery, state binding,
per-loop execution locking, coordinate scaling, URL safety checks, and
``drag_and_drop`` ``start_x/start_y/end_x/end_y`` translation directly to
``google.adk.tools.computer_use.computer_use_toolset.ComputerUseToolset``.

Only thin, deterministic boundary guards remain here:
- Reject out-of-range or non-integer virtual coordinates (0..999) instead of
  letting ADK silently clamp malformed values onto the wrong screen pixel.
- Support optional / explicit-null ``(x, y)`` pairs on ``type`` and ``scroll``
  plus ``magnitude`` / ``amount`` scroll aliases and bounded ``wait`` clamping.
- Clear ``excluded_predefined_functions`` when Vertex rejects that wire field.
- Enforce the owner model-observation fence inside ``gemini_after_model``.
"""

from __future__ import annotations

import math
from typing import Any, Literal, cast

from google.adk.agents.callback_context import CallbackContext
from google.adk.models.llm_request import LlmRequest
from google.adk.models.llm_response import LlmResponse
from google.adk.tools.computer_use.base_computer import ComputerState
from google.adk.tools.computer_use.computer_use_tool import ComputerUseTool
from google.adk.tools.computer_use.computer_use_toolset import ComputerUseToolset
from google.adk.tools.tool_context import ToolContext
from google.genai import types

from .adk_computer import PodComputer
from .contracts import BrowserRefused
from .control import BrowserControl

_COORD_FIELDS = (
    "x",
    "y",
    "destination_x",
    "destination_y",
    "start_x",
    "start_y",
    "end_x",
    "end_y",
)
_OPTIONAL_XY_TOOLS = frozenset({"type", "scroll"})


def _validate_virtual_coords(tool_name: str, args: dict[str, Any]) -> None:
    """Refuse out-of-range or non-integer 0..999 virtual coordinates before clamping."""
    optional_xy = tool_name in _OPTIONAL_XY_TOOLS
    if optional_xy:
        has_x = "x" in args and args["x"] is not None
        has_y = "y" in args and args["y"] is not None
        if has_x != has_y:
            raise BrowserRefused("BROWSER_COORDINATES_INVALID")
    for field in _COORD_FIELDS:
        if field not in args:
            continue
        value = args[field]
        if value is None and optional_xy and field in {"x", "y"}:
            continue
        if type(value) is not int or not 0 <= value <= 999:
            raise BrowserRefused("BROWSER_COORDINATES_INVALID")


class _ValidatedComputerUseTool(ComputerUseTool):
    """ADK ComputerUseTool with strict 0..999 coordinate checks and optional x/y handling."""

    def __init__(
        self,
        *,
        base_tool: ComputerUseTool,
        delegate_type_at: ComputerUseTool | None = None,
        delegate_type_clear: ComputerUseTool | None = None,
        delegate_unpositioned_scroll: ComputerUseTool | None = None,
    ) -> None:
        super().__init__(
            func=base_tool.func,
            screen_size=base_tool._screen_size,
            virtual_screen_size=base_tool._coordinate_space,
        )
        self._delegate_type_at = delegate_type_at
        self._delegate_type_clear = delegate_type_clear
        self._delegate_unpositioned_scroll = delegate_unpositioned_scroll

    async def run_async(self, *, args: dict[str, Any], tool_context: ToolContext) -> Any:
        cleaned = dict(args)
        _validate_virtual_coords(self.name, cleaned)

        if self.name == "type":
            x_val = cleaned.get("x")
            y_val = cleaned.get("y")
            if x_val is not None and y_val is not None and self._delegate_type_at is not None:
                cleaned.setdefault("clear_before_typing", False)
                return await self._delegate_type_at.run_async(
                    args=cleaned, tool_context=tool_context
                )
            cleaned.pop("x", None)
            cleaned.pop("y", None)
            if cleaned.get("clear_before_typing") and self._delegate_type_clear is not None:
                return await self._delegate_type_clear.run_async(
                    args=cleaned, tool_context=tool_context
                )
            cleaned.pop("clear_before_typing", None)
            return await super().run_async(args=cleaned, tool_context=tool_context)

        if self.name == "scroll":
            direction = cleaned.get("direction", "down")
            if direction not in {"up", "down", "left", "right"}:
                raise BrowserRefused("BROWSER_ACTION_INVALID")
            raw_mag: Any
            if cleaned.get("magnitude_in_pixels") is not None:
                raw_mag = cleaned.pop("magnitude_in_pixels")
                cleaned.pop("magnitude", None)
                cleaned.pop("amount", None)
            elif cleaned.get("magnitude") is not None:
                raw_mag = cleaned.pop("magnitude")
                cleaned.pop("amount", None)
            elif cleaned.get("amount") is not None:
                amount = cleaned.pop("amount")
                if isinstance(amount, bool) or not isinstance(amount, (int, float)):
                    raise BrowserRefused("BROWSER_ACTION_INVALID")
                raw_mag = amount * 100
            else:
                raw_mag = 400
            if isinstance(raw_mag, bool) or not isinstance(raw_mag, (int, float)):
                raise BrowserRefused("BROWSER_ACTION_INVALID")
            cleaned["direction"] = direction
            cleaned["magnitude_in_pixels"] = max(1, min(2000, int(round(raw_mag))))
            if cleaned.get("x") is None and cleaned.get("y") is None:
                cleaned.pop("x", None)
                cleaned.pop("y", None)
                if self._delegate_unpositioned_scroll is not None:
                    return await self._delegate_unpositioned_scroll.run_async(
                        args=cleaned, tool_context=tool_context
                    )
            return await super().run_async(args=cleaned, tool_context=tool_context)

        if self.name == "wait":
            seconds = cleaned.get("seconds", 2)
            if isinstance(seconds, bool) or not isinstance(seconds, (int, float)):
                raise BrowserRefused("BROWSER_WAIT_LIMIT")
            if seconds < 0 or seconds > 30:
                raise BrowserRefused("BROWSER_WAIT_LIMIT")
            cleaned["seconds"] = max(0, min(5, math.ceil(seconds)))
            return await super().run_async(args=cleaned, tool_context=tool_context)

        return await super().run_async(args=cleaned, tool_context=tool_context)


class GeminiBrowserToolset(ComputerUseToolset):
    """Thin subclass of ADK 2.15 ComputerUseToolset over PodComputer."""

    def __init__(self, *, computer: PodComputer) -> None:
        super().__init__(computer=computer)
        self._port = computer
        self._validated_tools: list[ComputerUseTool] | None = None

    async def prepare_continuation(self) -> None:
        self._tools = None
        self._validated_tools = None
        await self._port.screen_size()

    async def get_tools(self, readonly_context=None) -> list[ComputerUseTool]:  # type: ignore[override]
        if self._validated_tools is not None:
            return self._validated_tools
        # ADK discovers BaseComputer.initialize as a callable, but it is lifecycle,
        # not a model action. search lacks a task-authorized destination.
        raw_tools = [
            tool
            for tool in await super().get_tools(readonly_context)
            if tool.name not in {"initialize", "search"}
        ]
        by_name = {tool.name: tool for tool in raw_tools}
        size = await self._port.screen_size()
        port = self._port

        async def _type_clear(
            text: str, press_enter: bool = False, clear_before_typing: bool = True
        ) -> ComputerState:
            return await port.type_text(
                text,
                press_enter=bool(press_enter),
                clear_before_typing=bool(clear_before_typing),
            )

        async def _scroll_unpositioned(
            direction: str = "down", magnitude_in_pixels: int = 400
        ) -> ComputerState:
            return await port.scroll_at(
                None,
                None,
                cast(Literal["up", "down", "left", "right"], direction),
                int(magnitude_in_pixels),
            )

        type_clear_tool = ComputerUseTool(
            func=self._wrap_method_with_state_binding(_type_clear, tool_name="type"),
            screen_size=size,
        )
        unpositioned_scroll_tool = ComputerUseTool(
            func=self._wrap_method_with_state_binding(_scroll_unpositioned, tool_name="scroll"),
            screen_size=size,
        )
        validated: list[ComputerUseTool] = []
        for tool in raw_tools:
            validated.append(
                _ValidatedComputerUseTool(
                    base_tool=tool,
                    delegate_type_at=by_name.get("type_text_at") if tool.name == "type" else None,
                    delegate_type_clear=type_clear_tool if tool.name == "type" else None,
                    delegate_unpositioned_scroll=(
                        unpositioned_scroll_tool if tool.name == "scroll" else None
                    ),
                )
            )
        self._tools = validated
        self._validated_tools = validated
        return validated

    async def process_llm_request(
        self, *, tool_context: ToolContext, llm_request: LlmRequest
    ) -> None:
        if self._validated_tools is None:
            await self.get_tools()
        await super().process_llm_request(tool_context=tool_context, llm_request=llm_request)
        # ADK adds exclusions for unimplemented modern verbs. The qualified native
        # endpoint rejects this field with HTTP 400; local tool discovery plus
        # BrowserRecoveryPlugin remain authoritative.
        for tool in llm_request.config.tools or ():
            if isinstance(tool, types.Tool) and tool.computer_use is not None:
                tool.computer_use.excluded_predefined_functions = None


def gemini_after_model(control: BrowserControl):
    async def after_model(callback_context: CallbackContext, llm_response: LlmResponse) -> None:
        del callback_context, llm_response
        # Unknown verbs and malformed coordinates flow natively into ADK's tool
        # dispatch and BrowserRecoveryPlugin; keep the observation fence here.
        await control.require_model_observation()
        return None

    return after_model
