"""Typed connector continuation admission and hidden-turn projection.

When the owner completes an inline connector authorization or sync (Gmail,
Calendar, Drive, Plaid, Stripe, Location, or a custom connector) inside Chat,
the app sends a short resume turn tagged with a typed ``connectorContinuation``
payload in ``forwardedProps``.

This module owns the server half of that contract:
- Validate the typed provider enum and ``hidden`` flag strictly on turn ingress.
- Record the turn's ADK ``invocation_id`` under ``hussh:hidden_turn:<id>`` in
  encrypted session state so conversation reload hides the synthetic resume
  prompt deterministically by metadata rather than English string matching.
- Never persist raw prompt text or connector secrets in the state marker.
"""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any

STATE_CONNECTOR_CONTINUATION = "temp:hussh:connector_continuation"
HIDDEN_CONTINUATION_STATE_PREFIX = "hussh:hidden_turn:"
VALID_CONNECTOR_CONTINUATION_PROVIDERS: frozenset[str] = frozenset(
    {
        "gmail",
        "calendar",
        "drive",
        "contacts",
        "plaid",
        "stripe",
        "location",
        "custom",
        "browser",
        # A profile card was answered while a task was waiting (people_offers).
        "connections",
    }
)
_MAX_HIDDEN_TURN_MARKERS = 64
_MAX_DECLINED = 3


def admit_connector_continuation(forwarded: Mapping[str, Any] | None) -> dict[str, Any] | None:
    """Return a normalized typed continuation marker, or ``None`` if absent/invalid."""
    if not isinstance(forwarded, Mapping):
        return None
    raw = forwarded.get("connectorContinuation")
    if not isinstance(raw, Mapping):
        return None
    provider = str(raw.get("provider") or "").strip().lower()
    hidden = raw.get("hidden") is True
    if not hidden or provider not in VALID_CONNECTOR_CONTINUATION_PROVIDERS:
        return None
    marker: dict[str, Any] = {"provider": provider, "hidden": True}
    declined = raw.get("declined")
    if provider == "connections" and isinstance(declined, list):
        marker["declined"] = [
            ref for ref in declined[:_MAX_DECLINED] if isinstance(ref, str) and len(ref) <= 1024
        ]
    return marker


def record_hidden_continuation_turn(callback_context: Any) -> None:
    """ADK ``before_agent_callback`` that stamps hidden connector continuation turns."""
    state = getattr(callback_context, "state", None)
    if state is None:
        return None
    marker = state.get(STATE_CONNECTOR_CONTINUATION)
    if not isinstance(marker, Mapping) or marker.get("hidden") is not True:
        return None
    provider = str(marker.get("provider") or "").strip().lower()
    if provider not in VALID_CONNECTOR_CONTINUATION_PROVIDERS:
        return None
    if provider == "connections":
        from hushh_mcp.one_adk.people_offers import note_declined

        note_declined(callback_context)
    invocation_id = str(getattr(callback_context, "invocation_id", "") or "").strip()
    if not invocation_id or len(invocation_id) > 128:
        return None
    existing_keys = (
        [
            key
            for key in state.to_dict().keys()
            if isinstance(key, str) and key.startswith(HIDDEN_CONTINUATION_STATE_PREFIX)
        ]
        if hasattr(state, "to_dict")
        else [
            key
            for key in (state.keys() if isinstance(state, Mapping) else ())
            if isinstance(key, str) and key.startswith(HIDDEN_CONTINUATION_STATE_PREFIX)
        ]
    )
    if len(existing_keys) >= _MAX_HIDDEN_TURN_MARKERS:
        # Keep state bounded while preserving newest continuations.
        for stale_key in existing_keys[: len(existing_keys) - _MAX_HIDDEN_TURN_MARKERS + 1]:
            state[stale_key] = None
    state[f"{HIDDEN_CONTINUATION_STATE_PREFIX}{invocation_id}"] = provider
    return None


def hidden_continuation_invocations(state: Mapping[str, Any] | None) -> dict[str, str]:
    """Return ``{invocation_id: provider}`` for turns marked as hidden continuations."""
    if not isinstance(state, Mapping):
        return {}
    result: dict[str, str] = {}
    for key, value in state.items():
        if not isinstance(key, str) or not key.startswith(HIDDEN_CONTINUATION_STATE_PREFIX):
            continue
        provider = str(value or "").strip().lower()
        invocation_id = key[len(HIDDEN_CONTINUATION_STATE_PREFIX) :].strip()
        if invocation_id and provider in VALID_CONNECTOR_CONTINUATION_PROVIDERS:
            result[invocation_id] = provider
    return result
