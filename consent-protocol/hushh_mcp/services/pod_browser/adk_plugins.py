# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Native ADK 2.15 plugins for the bounded private Browser specialist.

Both plugins stay strictly deterministic and fail-closed on security boundaries:

1. ``BrowserRecoveryPlugin`` turns benign, pre-execution model-action mistakes
   (unknown/unimplemented optional verbs, out-of-range virtual coordinates, or
   malformed tool arguments) into structured ADK ``FunctionResponse`` payloads
   carrying the browser's current origin ``url`` (required by Gemini Computer
   Use) so the model can self-correct within a strict per-invocation cap. Hard
   security, consent, SSRF, destination, auth, epoch, rate-limit, credential,
   and uncertain-outcome refusals are NEVER intercepted.

2. ``BrowserScreenshotWindowPlugin`` subclasses ADK's ``ContextFilterPlugin`` to
   strip binary ``image/png`` payloads from older tool results in the outgoing
   ``llm_request.contents`` only, keeping the most recent screenshots intact
   without mutating ``session.events`` or breaking call/response pairing.
"""

from __future__ import annotations

import logging
from typing import Any
from urllib.parse import urlsplit

from google.adk.plugins.base_plugin import BasePlugin
from google.adk.plugins.context_filter_plugin import ContextFilterPlugin
from google.adk.tools.base_tool import BaseTool
from google.adk.tools.computer_use.computer_use_tool import ComputerUseTool
from google.adk.tools.tool_context import ToolContext
from google.genai import types

from .contracts import BrowserRefused
from .control import BrowserControl
from .origin import public_origin

logger = logging.getLogger(__name__)

# Pre-execution model-action mistakes eligible for bounded in-loop reflection.
# Authorization, consent, SSRF, destination, epoch, rate-limit, credential, and
# uncertain-effect refusals are deliberately absent and always fail closed.
RECOVERABLE_MODEL_ACTION_CODES: frozenset[str] = frozenset(
    {
        "BROWSER_NATIVE_ACTION_UNSUPPORTED",
        "BROWSER_COORDINATES_INVALID",
        "BROWSER_ACTION_INVALID",
        "BROWSER_WAIT_LIMIT",
        "BROWSER_ACTION_FAILED",
        "BROWSER_NAVIGATION_TIMEOUT",
    }
)

_DEFAULT_GUIDANCE_BY_CODE: dict[str, str] = {
    "BROWSER_NATIVE_ACTION_UNSUPPORTED": (
        "That browser action is not supported here. Choose from the supported browser "
        "actions (click, double_click, triple_click, right_click, middle_click, move, "
        "type, scroll, press_key, hotkey, drag_and_drop, navigate, go_back, go_forward, "
        "wait, take_screenshot, finish_task) or return finish_task with outcome='needs_owner' "
        "if owner intervention is required."
    ),
    "BROWSER_COORDINATES_INVALID": (
        "Coordinates must be integers within the 0..999 virtual grid, and optional "
        "x/y pairs must either both be provided or both omitted. Check the latest "
        "screenshot and retry with valid integer coordinates."
    ),
    "BROWSER_ACTION_INVALID": (
        "The browser action arguments were invalid. Check direction, button, key names, "
        "and numeric bounds, then retry with valid arguments."
    ),
    "BROWSER_WAIT_LIMIT": (
        "Wait duration must be a number between 0 and 30 seconds (clamped to 5 seconds "
        "per step). Retry with a shorter wait or take_screenshot."
    ),
    "BROWSER_ACTION_FAILED": (
        "That browser step did not complete cleanly, and no uncertain side effect was recorded. "
        "Call take_screenshot to inspect the current page state before retrying or navigating "
        "directly, or finish_task with outcome='needs_owner' if the page needs human review."
    ),
    "BROWSER_NAVIGATION_TIMEOUT": (
        "The page took too long to finish loading for that step. Call take_screenshot to see "
        "whether the destination loaded, then continue or retry once cleanly."
    ),
}


def _safe_current_origin(control: BrowserControl) -> str:
    """Return origin-only URL for Gemini Computer Use error responses."""
    frame = control.latest_frame
    if frame is None or not frame.url or frame.url == "about:blank":
        return "about:blank"
    try:
        parsed = urlsplit(frame.url)
        return str(public_origin(f"{parsed.scheme}://{parsed.netloc}"))
    except BrowserRefused:
        return "about:blank"


class BrowserRecoveryPlugin(BasePlugin):
    """Bounded ADK tool-error reflection for benign Gemini Computer Use mistakes."""

    def __init__(
        self,
        *,
        control: BrowserControl,
        max_recoverable_errors: int = 3,
    ) -> None:
        if max_recoverable_errors < 0:
            raise ValueError("max_recoverable_errors must be >= 0")
        super().__init__(name="hussh_browser_recovery_plugin")
        self._control = control
        self._max_recoverable_errors = max_recoverable_errors
        self._counts_by_invocation: dict[str, int] = {}

    def _classify(self, tool: BaseTool, error: Exception) -> str | None:
        if self._control.outcome_uncertain:
            return None
        if isinstance(error, BrowserRefused):
            return error.code if error.code in RECOVERABLE_MODEL_ACTION_CODES else None
        if getattr(tool, "description", "") == "Tool not found" and isinstance(error, ValueError):
            return "BROWSER_NATIVE_ACTION_UNSUPPORTED"
        if isinstance(tool, ComputerUseTool) and isinstance(error, (TypeError, ValueError)):
            return "BROWSER_ACTION_INVALID"
        return None

    async def on_tool_error_callback(
        self,
        *,
        tool: BaseTool,
        tool_args: dict[str, Any],
        tool_context: ToolContext,
        error: Exception,
    ) -> dict[str, Any] | None:
        del tool_args
        # Never raise inside ADK PluginManager when control is already uncertain
        # or observation is paused/revoked; return None so the original error
        # propagates cleanly without wrapping BrowserRefused in RuntimeError.
        if self._control.outcome_uncertain:
            return None
        try:
            await self._control.require_model_observation()
        except BrowserRefused:
            return None
        code = self._classify(tool, error)
        if code is None:
            return None
        invocation_key = str(getattr(tool_context, "invocation_id", "") or "default")
        attempt = self._counts_by_invocation.get(invocation_key, 0) + 1
        self._counts_by_invocation[invocation_key] = attempt
        tool_name = str(getattr(tool, "name", "") or "unknown")
        # Metadata-only warning: never include URLs, goals, arguments, or screenshots.
        logger.warning(
            "pod_browser.recoverable_action_error code=%s tool=%s attempt=%d max=%d",
            code,
            tool_name,
            attempt,
            self._max_recoverable_errors,
        )
        if attempt > self._max_recoverable_errors:
            if isinstance(error, BrowserRefused):
                return None
            raise BrowserRefused(code) from None
        return {
            "error": _DEFAULT_GUIDANCE_BY_CODE[code],
            "code": code,
            "url": _safe_current_origin(self._control),
            "retry_attempt": attempt,
            "max_retries": self._max_recoverable_errors,
        }


def _is_png_response_part(media: types.FunctionResponsePart) -> bool:
    inline = getattr(media, "inline_data", None)
    return bool(inline is not None and getattr(inline, "mime_type", None) == "image/png")


def _trim_older_screenshots(
    contents: list[types.Content], *, max_screenshots: int
) -> list[types.Content]:
    """Strip PNG bytes from tool FunctionResponses older than the last N screenshots."""
    if max_screenshots < 1 or not contents:
        return contents
    locations: list[tuple[int, int]] = []
    for content_idx, content in enumerate(contents):
        for part_idx, part in enumerate(content.parts or ()):
            fr = part.function_response
            if fr is None or not fr.parts:
                continue
            if any(_is_png_response_part(media) for media in fr.parts):
                locations.append((content_idx, part_idx))
    drop_count = len(locations) - max_screenshots
    if drop_count <= 0:
        return contents
    drop_targets = set(locations[:drop_count])
    updated_contents = list(contents)
    by_content: dict[int, set[int]] = {}
    for content_idx, part_idx in drop_targets:
        by_content.setdefault(content_idx, set()).add(part_idx)
    for content_idx, part_indices in by_content.items():
        content = contents[content_idx]
        new_parts = list(content.parts or ())
        for part_idx in part_indices:
            part = new_parts[part_idx]
            fr = part.function_response
            if fr is None:
                continue
            kept_media = [media for media in (fr.parts or ()) if not _is_png_response_part(media)]
            new_response = dict(fr.response) if isinstance(fr.response, dict) else {}
            new_response["screenshot_omitted"] = True
            new_fr = fr.model_copy(
                update={
                    "response": new_response,
                    "parts": kept_media or None,
                }
            )
            new_parts[part_idx] = part.model_copy(update={"function_response": new_fr})
        updated_contents[content_idx] = content.model_copy(update={"parts": new_parts})
    return updated_contents


class BrowserScreenshotWindowPlugin(ContextFilterPlugin):
    """ADK ContextFilterPlugin capping retained PNG frames per outgoing model call."""

    def __init__(self, *, max_screenshots: int = 6) -> None:
        if max_screenshots < 1:
            raise ValueError("max_screenshots must be >= 1")
        self._max_screenshots = max_screenshots
        super().__init__(
            name="hussh_browser_screenshot_window_plugin",
            custom_filter=lambda contents: _trim_older_screenshots(
                contents, max_screenshots=self._max_screenshots
            ),
        )
