"""Pinned ADK BaseComputer adapter over an owner-authorized execution port."""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from typing import Literal, cast
from urllib.parse import urlsplit

from google.adk.tools.computer_use.base_computer import (
    BaseComputer,
    ComputerEnvironment,
    ComputerState,
)

from .contracts import BrowserAction, BrowserRefused, Operation
from .control import BrowserControl
from .origin import public_origin

_KEY_ALIASES: dict[str, str] = {
    "enter": "Enter",
    "return": "Enter",
    "kp_enter": "Enter",
    "esc": "Escape",
    "escape": "Escape",
    "tab": "Tab",
    "backspace": "Backspace",
    "back_space": "Backspace",
    "delete": "Delete",
    "del": "Delete",
    "space": "Space",
    " ": "Space",
    "spacebar": "Space",
    "ctrl": "Control",
    "control": "Control",
    "control_l": "Control",
    "control_r": "Control",
    "cmd": "Meta",
    "command": "Meta",
    "meta": "Meta",
    "super": "Meta",
    "super_l": "Meta",
    "alt": "Alt",
    "option": "Alt",
    "alt_l": "Alt",
    "shift": "Shift",
    "shift_l": "Shift",
    "up": "ArrowUp",
    "arrowup": "ArrowUp",
    "arrow_up": "ArrowUp",
    "down": "ArrowDown",
    "arrowdown": "ArrowDown",
    "arrow_down": "ArrowDown",
    "left": "ArrowLeft",
    "arrowleft": "ArrowLeft",
    "arrow_left": "ArrowLeft",
    "right": "ArrowRight",
    "arrowright": "ArrowRight",
    "arrow_right": "ArrowRight",
    "pageup": "PageUp",
    "page_up": "PageUp",
    "prior": "PageUp",
    "pagedown": "PageDown",
    "page_down": "PageDown",
    "next": "PageDown",
    "home": "Home",
    "end": "End",
    "insert": "Insert",
}


def normalize_browser_key(raw: str) -> str:
    """Normalize provider key names onto canonical Playwright key tokens."""
    if not isinstance(raw, str):
        raise BrowserRefused("BROWSER_ACTION_INVALID")
    if raw == " ":
        return "Space"
    cleaned = raw.strip()
    if not cleaned:
        raise BrowserRefused("BROWSER_ACTION_INVALID")
    return _KEY_ALIASES.get(cleaned.lower(), cleaned)


def _validate_mouse_button(button: str) -> Literal["left", "right", "middle"]:
    if button not in {"left", "right", "middle"}:
        raise BrowserRefused("BROWSER_ACTION_INVALID")
    return cast(Literal["left", "right", "middle"], button)


class PodComputer(BaseComputer):
    def __init__(
        self,
        control: BrowserControl,
        *,
        processing_check: Callable[[], Awaitable[dict]],
        allowed_origins: frozenset[str],
        width: int | None = None,
        height: int | None = None,
        close_control: bool = True,
        open_public_web: bool = False,
    ) -> None:
        current_size = (control.viewport.width, control.viewport.height)
        if (width is not None or height is not None) and (width, height) != current_size:
            raise BrowserRefused("BROWSER_VIEWPORT_UNSUPPORTED")
        self._control = control
        self._size = current_size
        self._processing_check = processing_check
        self._close_control = close_control
        self._open_public_web = bool(open_public_web)
        min_origins = 0 if self._open_public_web else 1
        max_origins = 256 if self._open_public_web else 20
        if not min_origins <= len(allowed_origins) <= max_origins or any(
            public_origin(origin) != origin for origin in allowed_origins
        ):
            raise BrowserRefused("BROWSER_PROCESSING_ORIGINS_INVALID")
        self._allowed_origins = set(allowed_origins)

    async def initialize(self) -> None:
        # ADK initializes BEFORE prepare(tool_context). No authority may be
        # acquired from model-visible ToolContext or session state here.
        await self._control.initialize()

    async def screen_size(self) -> tuple[int, int]:
        await self._control.initialize()
        self._size = (self._control.viewport.width, self._control.viewport.height)
        return self._size

    async def environment(self) -> ComputerEnvironment:
        return ComputerEnvironment.ENVIRONMENT_BROWSER

    async def _act(
        self, operation: Operation, *, native_focus: bool = False, **values
    ) -> ComputerState:
        epoch = await self._control.require_model_observation()
        await self._processing_check()
        await self._control.require_model_observation(expected_epoch=epoch)
        try:
            action = BrowserAction(
                operation=operation,
                sequence=self._control.next_sequence,
                control_epoch=self._control.control_epoch,
                **values,
            )
        except ValueError:
            raise BrowserRefused("BROWSER_ACTION_INVALID") from None
        frame = await self._control.execute(action, native_focus=native_focus)
        await self._control.require_model_observation()
        await self._processing_check()
        await self._control.require_model_observation(expected_epoch=epoch)
        if (frame.width, frame.height) != self._size:
            raise BrowserRefused("BROWSER_VIEWPORT_CHANGED")
        # OAuth callbacks can carry credentials in query/fragment/path. The
        # executor keeps its URL private; the provider receives origin only.
        if frame.url == "about:blank":
            origin = "about:blank"  # Empty initial page contains no website state.
        else:
            parsed = urlsplit(frame.url)
            origin = public_origin(f"{parsed.scheme}://{parsed.netloc}")
            if origin not in self._allowed_origins:
                if not self._open_public_web or len(self._allowed_origins) >= 256:
                    raise BrowserRefused("BROWSER_SCREEN_PROCESSING_REFUSED")
                self._allowed_origins.add(origin)
        return ComputerState(screenshot=frame.png, url=origin)

    async def open_web_browser(self) -> ComputerState:
        return await self.current_state()

    async def current_state(self) -> ComputerState:
        return await self._act("observe")

    async def click_at(self, x: int, y: int) -> ComputerState:
        return await self._act("click", x=x, y=y)

    async def click(self, x: int, y: int, button: str = "left") -> ComputerState:
        """Modern ADK 2.15 click action auto-discovered by ComputerUseToolset."""
        return await self.click_with(x, y, button=_validate_mouse_button(button), click_count=1)

    async def double_click(self, x: int, y: int, button: str = "left") -> ComputerState:
        """Modern ADK 2.15 optional mouse action auto-discovered by ComputerUseToolset."""
        return await self.click_with(x, y, button=_validate_mouse_button(button), click_count=2)

    async def triple_click(self, x: int, y: int, button: str = "left") -> ComputerState:
        """Modern ADK 2.15 optional mouse action auto-discovered by ComputerUseToolset."""
        return await self.click_with(x, y, button=_validate_mouse_button(button), click_count=3)

    async def right_click(self, x: int, y: int) -> ComputerState:
        """Modern ADK 2.15 optional mouse action auto-discovered by ComputerUseToolset."""
        return await self.click_with(x, y, button="right", click_count=1)

    async def middle_click(self, x: int, y: int) -> ComputerState:
        """Modern ADK 2.15 optional mouse action auto-discovered by ComputerUseToolset."""
        return await self.click_with(x, y, button="middle", click_count=1)

    async def click_with(
        self,
        x: int,
        y: int,
        *,
        button: Literal["left", "right", "middle"] = "left",
        click_count: int = 1,
    ) -> ComputerState:
        if button == "left" and click_count == 1:
            return await self._act("click", x=x, y=y)
        return await self._act("click", x=x, y=y, button=button, click_count=click_count)

    async def hover_at(self, x: int, y: int) -> ComputerState:
        return await self._act("hover", x=x, y=y)

    async def type_text(
        self,
        text: str,
        press_enter: bool = False,
        clear_before_typing: bool = False,
    ) -> ComputerState:
        return await self._act(
            "type",
            native_focus=True,
            text=text,
            press_enter=press_enter,
            clear_before_typing=clear_before_typing,
            focus_existing=True,
        )

    async def type_text_at(
        self,
        x: int,
        y: int,
        text: str,
        press_enter: bool = False,
        clear_before_typing: bool = True,
    ) -> ComputerState:
        return await self._act(
            "type",
            x=x,
            y=y,
            text=text,
            press_enter=press_enter,
            clear_before_typing=clear_before_typing,
        )

    async def scroll_document(
        self, direction: Literal["up", "down", "left", "right"]
    ) -> ComputerState:
        return await self._act("scroll", direction=direction, magnitude=600)

    async def scroll_at(
        self,
        x: int | None,
        y: int | None,
        direction: Literal["up", "down", "left", "right"],
        magnitude: int,
    ) -> ComputerState:
        if x is None and y is None:
            return await self._act("scroll", direction=direction, magnitude=magnitude)
        return await self._act("scroll", x=x, y=y, direction=direction, magnitude=magnitude)

    async def wait(self, seconds: int) -> ComputerState:
        if type(seconds) is not int or not 0 <= seconds <= 5:
            raise BrowserRefused("BROWSER_WAIT_LIMIT")
        # Fences/revocation are still checked before returning the observation.
        await asyncio.sleep(seconds)
        return await self.current_state()

    async def go_back(self) -> ComputerState:
        return await self._act("back")

    async def go_forward(self) -> ComputerState:
        return await self._act("forward")

    async def search(self) -> ComputerState:
        if self._open_public_web:
            return await self._act("navigate", url="https://www.google.com/")
        # No implicit search destination absent from the task grant.
        raise BrowserRefused("BROWSER_EXPLICIT_DESTINATION_REQUIRED")

    async def navigate(self, url: str) -> ComputerState:
        return await self._act("navigate", url=url)

    async def key_combination(self, keys: list[str]) -> ComputerState:
        if not isinstance(keys, list) or not keys:
            raise BrowserRefused("BROWSER_ACTION_INVALID")
        normalized = tuple(normalize_browser_key(key) for key in keys)
        return await self._act("keys", keys=normalized)

    async def drag_and_drop(
        self, x: int, y: int, destination_x: int, destination_y: int
    ) -> ComputerState:
        return await self._act(
            "drag", x=x, y=y, destination_x=destination_x, destination_y=destination_y
        )

    async def close(self) -> None:
        if self._close_control:
            await self._control.stop()
