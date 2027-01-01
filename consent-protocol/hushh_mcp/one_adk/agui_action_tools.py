"""Stable AG-UI-safe names and capability resolution for generated Action Gateway contracts."""

from __future__ import annotations

import base64
from collections.abc import Mapping
from typing import Any

from hushh_mcp.one_adk.capability_contract import (
    FAIL_CLOSED_CAPABILITY,
    READ_ONLY_PRIVATE_CAPABILITY,
    REVERSIBLE_PRIVATE_SAVE_CAPABILITY,
    ConfirmationPolicy,
    ExternalDispatchClass,
    PrivacyScope,
    ReversibleUntil,
    ToolCapability,
)

_PREFIX = "hussh_action_"

_PUBLIC_LINK_GATEWAY_ACTIONS: frozenset[str] = frozenset(
    {
        "location.create_public_link",
        "location.share_public_link",
        "location.open_temporary_link",
    }
)
_IRREVERSIBLE_EXTERNAL_GATEWAY_ACTIONS: frozenset[str] = frozenset(
    {
        "location.trigger_sos",
        "profile.delete_account",
    }
)
_SMART_CIRCLE_CAPABILITY = ToolCapability(
    external_dispatch_class=ExternalDispatchClass.INTERNAL_CIRCLE,
    reversible_until=ReversibleUntil.BEFORE_DISPATCH,
    default_privacy_scope=PrivacyScope.SCOPED_CIRCLE,
    required_clarifications=(),
    confirmation_policy=ConfirmationPolicy.ASKS_BEFORE_ACTING,
)
_PUBLIC_LINK_CAPABILITY = ToolCapability(
    external_dispatch_class=ExternalDispatchClass.EXTERNAL,
    reversible_until=ReversibleUntil.BEFORE_DISPATCH,
    default_privacy_scope=PrivacyScope.PUBLIC_EXPLICIT_ONLY,
    required_clarifications=(),
    confirmation_policy=ConfirmationPolicy.EXPLICIT_USER_TAP_ONLY,
)
_LOCATION_PRIVATE_SHARE_CAPABILITY = ToolCapability(
    external_dispatch_class=ExternalDispatchClass.INTERNAL_CIRCLE,
    reversible_until=ReversibleUntil.BEFORE_DISPATCH,
    default_privacy_scope=PrivacyScope.SCOPED_CIRCLE,
    required_clarifications=("audience_scope",),
    confirmation_policy=ConfirmationPolicy.EXPLICIT_USER_TAP_ONLY,
)
_STRICT_TAP_EXTERNAL_CAPABILITY = ToolCapability(
    external_dispatch_class=ExternalDispatchClass.EXTERNAL,
    reversible_until=ReversibleUntil.NOT_REVERSIBLE,
    default_privacy_scope=PrivacyScope.PRIVATE,
    required_clarifications=(),
    confirmation_policy=ConfirmationPolicy.EXPLICIT_USER_TAP_ONLY,
)


def action_id_from_tool_name(tool_name: str) -> str | None:
    value = str(tool_name or "").strip()
    if not value.startswith(_PREFIX):
        return None
    encoded = value[len(_PREFIX) :]
    try:
        padding = "=" * (-len(encoded) % 4)
        return base64.urlsafe_b64decode(encoded + padding).decode("utf-8")
    except (ValueError, UnicodeDecodeError):
        return None


def resolve_agui_action_capability(
    tool_name_or_action_id: str,
    *,
    slots: Mapping[str, Any] | None = None,
) -> ToolCapability:
    """Derive a typed :class:`ToolCapability` directly from the generated Action Gateway.

    Accepts either an encoded ``hussh_action_<b64>`` tool name or a raw gateway
    ``action_id``. Unknown, malformed, or unregistered actions fail closed to
    :data:`FAIL_CLOSED_CAPABILITY`.
    """
    from hushh_mcp.one_adk.approval_policy import approval_tier
    from hushh_mcp.services.action_gateway import (
        get_action_gateway_action,
        is_navigation_action,
    )

    raw = str(tool_name_or_action_id or "").strip()
    if not raw:
        return FAIL_CLOSED_CAPABILITY
    action_id = action_id_from_tool_name(raw) if raw.startswith(_PREFIX) else raw
    if not action_id:
        return FAIL_CLOSED_CAPABILITY
    entry = get_action_gateway_action(action_id)
    if entry is None:
        return FAIL_CLOSED_CAPABILITY
    if is_navigation_action(entry):
        return READ_ONLY_PRIVATE_CAPABILITY
    if action_id in _PUBLIC_LINK_GATEWAY_ACTIONS:
        return _PUBLIC_LINK_CAPABILITY
    if action_id in _IRREVERSIBLE_EXTERNAL_GATEWAY_ACTIONS:
        return _STRICT_TAP_EXTERNAL_CAPABILITY
    if action_id == "location.share_selected":
        return _LOCATION_PRIVATE_SHARE_CAPABILITY
    tier = approval_tier(action_id, slots)
    if tier == "auto_execute":
        return REVERSIBLE_PRIVATE_SAVE_CAPABILITY
    if tier == "smart_approval":
        return _SMART_CIRCLE_CAPABILITY
    return _STRICT_TAP_EXTERNAL_CAPABILITY


__all__ = ["action_id_from_tool_name", "resolve_agui_action_capability"]
