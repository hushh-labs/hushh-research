"""Deterministic Chromium inputs; consent and execution scope stay with the caller."""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from typing import TYPE_CHECKING, TypeVar

from .contracts import BrowserAction, BrowserRefused

if TYPE_CHECKING:
    from playwright.async_api import Page
T = TypeVar("T")


def _argument(value: T | None) -> T:
    if value is None:
        raise BrowserRefused("BROWSER_ACTION_INVALID")
    return value


async def perform_action(
    page: Page,
    action: BrowserAction,
    timeout_ms: float,
    navigate: Callable[[Page, BrowserAction, float], Awaitable[None]],
) -> None:
    match action.operation:
        case "navigate":
            await navigate(page, action, timeout_ms)
        case "click":
            await page.mouse.click(
                _argument(action.x),
                _argument(action.y),
                button=action.button or "left",
                click_count=action.click_count or 1,
            )
        case "hover":
            await page.mouse.move(_argument(action.x), _argument(action.y))
        case "type":
            # Validate every required argument before touching mouse/keyboard so
            # BROWSER_ACTION_INVALID is strictly a pre-dispatch refusal.
            text = _argument(action.text)
            click_xy = None if action.focus_existing else (_argument(action.x), _argument(action.y))
            if click_xy is not None:
                await page.mouse.click(click_xy[0], click_xy[1])
            if action.clear_before_typing:
                await page.keyboard.press("ControlOrMeta+A")
                await page.keyboard.press("Backspace")
            await page.keyboard.insert_text(text)
            if action.press_enter:
                await page.keyboard.press("Enter")
        case "scroll":
            if action.magnitude is None or action.direction is None:
                raise BrowserRefused("BROWSER_ACTION_INVALID")
            scroll_xy = (action.x, _argument(action.y)) if action.x is not None else None
            if scroll_xy is not None:
                await page.mouse.move(scroll_xy[0], scroll_xy[1])
            x, y = {
                "up": (0, -action.magnitude),
                "down": (0, action.magnitude),
                "left": (-action.magnitude, 0),
                "right": (action.magnitude, 0),
            }[action.direction]
            await page.mouse.wheel(x, y)
        case "back":
            try:
                await page.go_back(wait_until="domcontentloaded", timeout=timeout_ms)
            except TimeoutError:
                pass
        case "forward":
            try:
                await page.go_forward(wait_until="domcontentloaded", timeout=timeout_ms)
            except TimeoutError:
                pass
        case "reload":
            await page.reload(wait_until="domcontentloaded", timeout=timeout_ms)
        case "keys":
            await page.keyboard.press("+".join(action.keys))
        case "drag":
            # Validate all drag endpoints before pressing the mouse button so
            # BROWSER_ACTION_INVALID is strictly a pre-dispatch refusal.
            start_x = _argument(action.x)
            start_y = _argument(action.y)
            end_x = _argument(action.destination_x)
            end_y = _argument(action.destination_y)
            await page.mouse.move(start_x, start_y)
            await page.mouse.down()
            try:
                await page.mouse.move(end_x, end_y, steps=5)
            finally:
                await page.mouse.up()
        case "observe":
            pass
        case "resize":
            await page.set_viewport_size(
                {"width": _argument(action.width), "height": _argument(action.height)}
            )
