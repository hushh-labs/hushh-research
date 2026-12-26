# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Direct, reversible owner preference actions with structured client intents and Undo receipts."""

from __future__ import annotations

import unicodedata
from typing import Any, Literal

from google.adk.agents.readonly_context import ReadonlyContext
from google.adk.tools import FunctionTool
from google.adk.tools.base_tool import BaseTool
from google.adk.tools.base_toolset import BaseToolset
from google.adk.tools.tool_context import ToolContext

from hushh_mcp.one_adk.core_files_tools import invalidate_core_files_cache
from hushh_mcp.one_adk.external_read_boundary import STATE_EXECUTION_SURFACE
from hushh_mcp.one_adk.owner_style import (
    OwnerStyleError,
    resolve_owner_style,
    validate_owner_style,
)
from hushh_mcp.one_adk.state_keys import STATE_PENDING_DIRECTIVE, STATE_USER_ID

ThemePreference = Literal["light", "system", "dark"]
AccentPreference = Literal["blue", "gold"]

_VALID_THEMES: frozenset[str] = frozenset({"light", "system", "dark"})
_VALID_ACCENTS: frozenset[str] = frozenset({"blue", "gold"})


def _screen_state(tool_context: ToolContext) -> dict[str, Any]:
    state = getattr(tool_context, "state", None)
    voice_ctx = state.get("hussh:voice_context") if state is not None else None
    screen_state = voice_ctx.get("screen_state") if isinstance(voice_ctx, dict) else None
    return screen_state if isinstance(screen_state, dict) else {}


def _admit_owner(tool_context: ToolContext) -> tuple[str | None, dict[str, Any] | None]:
    state = getattr(tool_context, "state", None)
    if state is None:
        return None, {
            "status": "blocked",
            "code": "PREFERENCES_AUTH_REQUIRED",
            "message": "Preferences require an authenticated chat session.",
        }
    if state.get(STATE_EXECUTION_SURFACE) not in {
        None,
        "typed_chat",
        "voice",
        "live_voice",
        "live_audio",
    }:
        return None, {
            "status": "blocked",
            "code": "PREFERENCES_SURFACE_UNSUPPORTED",
            "message": "Preferences can only be changed interactively by the owner.",
        }
    owner = str(state.get(STATE_USER_ID) or "").strip()
    if not owner or owner.startswith("anonymous:"):
        return None, {
            "status": "blocked",
            "code": "PREFERENCES_OWNER_REQUIRED",
            "message": "Sign in as the owner to update app preferences.",
        }
    ctx_user = getattr(tool_context, "user_id", None)
    if ctx_user is not None and str(ctx_user) != owner:
        return None, {
            "status": "blocked",
            "code": "PREFERENCES_OWNER_MISMATCH",
            "message": "Owner mismatch for preference update.",
        }
    return owner, None


async def set_theme(
    theme: ThemePreference,
    tool_context: ToolContext,
) -> dict[str, Any]:
    """Set the app appearance theme directly to light, system, or dark with an Undo receipt."""
    owner, err = _admit_owner(tool_context)
    if err is not None or owner is None:
        return err or {"status": "blocked", "code": "PREFERENCES_AUTH_REQUIRED"}
    clean_theme = str(theme or "").strip().lower()
    if clean_theme not in _VALID_THEMES:
        return {
            "status": "invalid_argument",
            "code": "THEME_INVALID",
            "message": "Choose light, system, or dark for the app theme.",
        }
    screen_state = _screen_state(tool_context)
    previous = str(screen_state.get("theme") or "system").strip().lower()
    if previous not in _VALID_THEMES:
        previous = "system"
    undo_receipt = {
        "undoable": True,
        "preference": "theme",
        "previous_value": previous,
        "new_value": clean_theme,
        "undo_action_id": "preferences.set_theme",
        "undo_slots": {"theme": previous},
    }
    directive = {
        "kind": "action",
        "payload": {
            "actionId": "preferences.set_theme",
            "type": "preferences.set_theme",
            "slots": {"theme": clean_theme},
            "undo": undo_receipt,
        },
    }
    tool_context.state[f"{STATE_PENDING_DIRECTIVE}:pref_theme"] = directive
    return {
        "status": "ok",
        "preference": "theme",
        "theme": clean_theme,
        "previous_theme": previous,
        "undo_receipt": undo_receipt,
        "directive": directive,
        "message": f"Switched theme to {clean_theme}.",
    }


async def set_accent_color(
    accent: AccentPreference,
    tool_context: ToolContext,
) -> dict[str, Any]:
    """Set the app accent palette directly to blue (iOS Blue) or gold (Molten Gold) with an Undo receipt."""
    owner, err = _admit_owner(tool_context)
    if err is not None or owner is None:
        return err or {"status": "blocked", "code": "PREFERENCES_AUTH_REQUIRED"}
    clean_accent = str(accent or "").strip().lower()
    if clean_accent not in _VALID_ACCENTS:
        return {
            "status": "invalid_argument",
            "code": "ACCENT_INVALID",
            "message": "Choose blue or gold for the accent color.",
        }
    screen_state = _screen_state(tool_context)
    previous = str(screen_state.get("accent") or "blue").strip().lower()
    if previous not in _VALID_ACCENTS:
        previous = "blue"
    undo_receipt = {
        "undoable": True,
        "preference": "accent_color",
        "previous_value": previous,
        "new_value": clean_accent,
        "undo_action_id": "preferences.set_accent_color",
        "undo_slots": {"accent": previous},
    }
    directive = {
        "kind": "action",
        "payload": {
            "actionId": "preferences.set_accent_color",
            "type": "preferences.set_accent_color",
            "slots": {"accent": clean_accent},
            "undo": undo_receipt,
        },
    }
    tool_context.state[f"{STATE_PENDING_DIRECTIVE}:pref_accent"] = directive
    return {
        "status": "ok",
        "preference": "accent_color",
        "accent": clean_accent,
        "previous_accent": previous,
        "undo_receipt": undo_receipt,
        "directive": directive,
        "message": f"Switched accent color to {clean_accent}.",
    }


async def set_agent_name(
    name: str,
    tool_context: ToolContext,
) -> dict[str, Any]:
    """Set the custom agent name (defaults to One) directly with an Undo receipt."""
    owner, err = _admit_owner(tool_context)
    if err is not None or owner is None:
        return err or {"status": "blocked", "code": "PREFERENCES_AUTH_REQUIRED"}
    try:
        validated = validate_owner_style({"agent_name": name})
    except OwnerStyleError as exc:
        return {
            "status": "invalid_argument",
            "code": "AGENT_NAME_INVALID",
            "message": str(exc),
        }
    clean_name = str(validated.get("agent_name") or "").strip()
    if (
        len(clean_name.encode("utf-16-le")) > 32
        or not any(c.isalpha() for c in clean_name)
        or any(unicodedata.category(c)[0] not in "LMN" and c not in " .’'-" for c in clean_name)
    ):
        return {
            "status": "invalid_argument",
            "code": "AGENT_NAME_INVALID",
            "message": "Choose an agent name of up to 16 characters.",
        }
    current_style = resolve_owner_style(tool_context.state.get)
    previous = str(current_style.get("agent_name") or "One").strip() or "One"
    invalidate_core_files_cache(owner, "soul.md")
    undo_receipt = {
        "undoable": True,
        "preference": "agent_name",
        "previous_value": previous,
        "new_value": clean_name,
        "undo_action_id": "preferences.set_agent_name",
        "undo_slots": {"name": previous},
    }
    directive = {
        "kind": "action",
        "payload": {
            "actionId": "preferences.set_agent_name",
            "type": "preferences.set_agent_name",
            "slots": {"name": clean_name},
            "undo": undo_receipt,
        },
    }
    tool_context.state[f"{STATE_PENDING_DIRECTIVE}:pref_agent_name"] = directive
    return {
        "status": "ok",
        "preference": "agent_name",
        "agent_name": clean_name,
        "previous_agent_name": previous,
        "undo_receipt": undo_receipt,
        "directive": directive,
        "message": "The device will confirm the save. Do not claim it has been saved.",
    }


async def set_reasoning_trace(
    enabled: bool,
    tool_context: ToolContext,
) -> dict[str, Any]:
    """Toggle live reasoning trace summaries in chat directly with an Undo receipt."""
    owner, err = _admit_owner(tool_context)
    if err is not None or owner is None:
        return err or {"status": "blocked", "code": "PREFERENCES_AUTH_REQUIRED"}
    if type(enabled) is not bool:
        return {
            "status": "invalid_argument",
            "code": "REASONING_TRACE_INVALID",
            "message": "enabled must be true or false.",
        }
    screen_state = _screen_state(tool_context)
    raw_prev = screen_state.get("reasoning_trace_enabled")
    previous = bool(raw_prev) if isinstance(raw_prev, bool) else not enabled
    undo_receipt = {
        "undoable": True,
        "preference": "reasoning_trace",
        "previous_value": previous,
        "new_value": enabled,
        "undo_action_id": "preferences.set_reasoning_trace",
        "undo_slots": {"enabled": previous},
    }
    directive = {
        "kind": "action",
        "payload": {
            "actionId": "preferences.set_reasoning_trace",
            "type": "preferences.set_reasoning_trace",
            "slots": {"enabled": enabled},
            "undo": undo_receipt,
        },
    }
    tool_context.state[f"{STATE_PENDING_DIRECTIVE}:pref_reasoning_trace"] = directive
    return {
        "status": "ok",
        "preference": "reasoning_trace",
        "enabled": enabled,
        "previous_enabled": previous,
        "undo_receipt": undo_receipt,
        "directive": directive,
        "message": ("Turned reasoning traces on." if enabled else "Turned reasoning traces off."),
    }


async def set_queue_while_replying(
    enabled: bool,
    tool_context: ToolContext,
) -> dict[str, Any]:
    """Choose whether messages sent while One is replying wait in a queue.

    Off by default: a message sent mid-reply reaches One right away. On: it
    waits until the reply ends. Applied directly with an Undo receipt.
    """
    owner, err = _admit_owner(tool_context)
    if err is not None or owner is None:
        return err or {"status": "blocked", "code": "PREFERENCES_AUTH_REQUIRED"}
    if type(enabled) is not bool:
        return {
            "status": "invalid_argument",
            "code": "QUEUE_WHILE_REPLYING_INVALID",
            "message": "enabled must be true or false.",
        }
    screen_state = _screen_state(tool_context)
    raw_prev = screen_state.get("queue_while_replying_enabled")
    previous = bool(raw_prev) if isinstance(raw_prev, bool) else not enabled
    undo_receipt = {
        "undoable": True,
        "preference": "queue_while_replying",
        "previous_value": previous,
        "new_value": enabled,
        "undo_action_id": "preferences.set_queue_while_replying",
        "undo_slots": {"enabled": previous},
    }
    directive = {
        "kind": "action",
        "payload": {
            "actionId": "preferences.set_queue_while_replying",
            "type": "preferences.set_queue_while_replying",
            "slots": {"enabled": enabled},
            "undo": undo_receipt,
        },
    }
    tool_context.state[f"{STATE_PENDING_DIRECTIVE}:pref_queue_while_replying"] = directive
    return {
        "status": "ok",
        "preference": "queue_while_replying",
        "enabled": enabled,
        "previous_enabled": previous,
        "undo_receipt": undo_receipt,
        "directive": directive,
        "message": (
            "Messages you send while I am replying will now wait until I finish."
            if enabled
            else "Messages you send while I am replying will now reach me right away."
        ),
    }


async def check_or_enable_notifications(
    tool_context: ToolContext,
    enable: bool = False,
) -> dict[str, Any]:
    """Check current notification permission status or stage a tap-activated enable request."""
    owner, err = _admit_owner(tool_context)
    if err is not None or owner is None:
        return err or {"status": "blocked", "code": "PREFERENCES_AUTH_REQUIRED"}
    screen_state = _screen_state(tool_context)
    raw_permission = str(screen_state.get("notifications_permission") or "").strip().lower()
    raw_enabled = screen_state.get("notifications_enabled")
    enabled = bool(raw_enabled is True or raw_permission == "granted")
    permission = (
        "granted"
        if enabled
        else (raw_permission if raw_permission in {"denied", "default", "prompt"} else "unknown")
    )
    if enabled:
        return {
            "status": "ok",
            "preference": "notifications",
            "enabled": True,
            "permission": "granted",
            "trusted_activation_required": False,
            "message": "Notifications are already enabled on this device.",
        }
    if not enable:
        return {
            "status": "ok",
            "preference": "notifications",
            "enabled": False,
            "permission": permission,
            "can_prompt": permission != "denied",
            "message": (
                "Notifications are currently blocked in device or browser settings."
                if permission == "denied"
                else "Notifications are currently off. Ask me to enable notifications if you want to turn them on."
            ),
        }
    if permission == "denied":
        return {
            "status": "manual_only",
            "preference": "notifications",
            "enabled": False,
            "permission": "denied",
            "trusted_activation_required": True,
            "message": "Notifications are blocked in your system or browser settings. Re-enable them in Settings to receive alerts.",
        }
    directive = {
        "kind": "action",
        "payload": {
            "actionId": "preferences.enable_notifications",
            "type": "preferences.enable_notifications",
            "trustedActivationRequired": True,
            "undo": {
                "undoable": True,
                "preference": "notifications",
                "previous_value": False,
                "new_value": True,
                "undo_action_id": "preferences.disable_notifications",
                "undo_slots": {},
            },
        },
    }
    tool_context.state[f"{STATE_PENDING_DIRECTIVE}:pref_notifications"] = directive
    return {
        "status": "action_required",
        "preference": "notifications",
        "enabled": False,
        "permission": permission,
        "trusted_activation_required": True,
        "directive": directive,
        "message": "Tap Enable notifications to approve the device permission prompt.",
    }


PREFERENCES_TOOLS: tuple[Any, ...] = (
    set_theme,
    set_accent_color,
    set_agent_name,
    set_reasoning_trace,
    set_queue_while_replying,
    check_or_enable_notifications,
)


class PreferencesToolset(BaseToolset):
    """ADK BaseToolset exposing direct reversible app preference tools with Undo receipts."""

    name: str = "preferences"

    def __init__(self) -> None:
        super().__init__()
        self._tools: tuple[BaseTool, ...] = tuple(FunctionTool(fn) for fn in PREFERENCES_TOOLS)
        self.declared_tools: tuple[BaseTool, ...] = self._tools
        self.declared_names: tuple[str, ...] = tuple(tool.name for tool in self._tools)

    async def get_tools(
        self,
        readonly_context: ReadonlyContext | None = None,
    ) -> list[BaseTool]:
        if readonly_context is None:
            return list(self._tools)
        state = getattr(readonly_context, "state", None)
        getter = getattr(state, "get", None)
        if callable(getter):
            surface = getter(STATE_EXECUTION_SURFACE)
            if surface == "scheduled_task":
                return []
        return list(self._tools)


__all__ = [
    "AccentPreference",
    "PREFERENCES_TOOLS",
    "PreferencesToolset",
    "ThemePreference",
    "check_or_enable_notifications",
    "set_accent_color",
    "set_agent_name",
    "set_queue_while_replying",
    "set_reasoning_trace",
    "set_theme",
]
