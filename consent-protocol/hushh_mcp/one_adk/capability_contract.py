# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Typed Core Capability Contract for Agent One tools and deterministic UI affordances.

Every registered One tool declares (or fails closed to) an immutable
:class:`ToolCapability` directly on its registration object. Runtime guards and
card projectors compute safety, confirmation, undo, draft-vs-send, and
public-link affordances strictly from ``(capability, settled_state)`` via
:func:`resolve_card_affordances` -- never from model prose or English keyword
heuristics.

No parallel shadow registry lives here: tool modules attach capabilities
directly at registration via :func:`tool_capability`,
:func:`attach_tool_capability`, or :func:`register_toolset_capabilities`. Any
undeclared built-in or custom/third-party MCP tool resolves fail-closed to
:data:`FAIL_CLOSED_CAPABILITY`.
"""

from __future__ import annotations

from collections.abc import Callable, Iterable, Mapping
from dataclasses import dataclass, field
from enum import StrEnum
from types import MappingProxyType
from typing import Any, Final, TypeVar

TOOL_CAPABILITY_ATTR: Final[str] = "__one_tool_capability__"

_T = TypeVar("_T")


class ExternalDispatchClass(StrEnum):
    """Where a tool's side effects travel when executed."""

    NONE = "none"
    INTERNAL_CIRCLE = "internal_circle"
    EXTERNAL = "external"


class ReversibleUntil(StrEnum):
    """Boundary after which an action can no longer be cleanly undone."""

    ALWAYS = "always"
    BEFORE_DISPATCH = "before_dispatch"
    NOT_REVERSIBLE = "not_reversible"


class PrivacyScope(StrEnum):
    """Default visibility / audience scope permitted by the tool."""

    PRIVATE = "private"
    SCOPED_CIRCLE = "scoped_circle"
    PUBLIC_EXPLICIT_ONLY = "public_explicit_only"


class ConfirmationPolicy(StrEnum):
    """Confirmation tier required before execution."""

    AUTO = "auto"
    ASKS_BEFORE_ACTING = "asks_before_acting"
    EXPLICIT_USER_TAP_ONLY = "explicit_user_tap_only"


class DispatchState(StrEnum):
    """Server-settled dispatch status for a staged or executed action.

    - ``NOT_ATTEMPTED``: Staged or unattempted action (default). No external
      dispatch has been attempted yet.
    - ``HELD``: Executed locally or held within a server-verified retraction
      window prior to external delivery.
    - ``SENT``: Confirmed dispatched externally; neither Send nor Undo is valid.
    - ``UNKNOWN``: Dispatch was attempted and timed out or returned no
      definitive server outcome; fail closed on BOTH Send and Undo while
      checking status so a timed-out action can never double-send.
    """

    NOT_ATTEMPTED = "not_attempted"
    HELD = "held"
    SENT = "sent"
    UNKNOWN = "unknown"


def _normalize_clarifications(keys: Iterable[str]) -> tuple[str, ...]:
    cleaned: list[str] = []
    seen: set[str] = set()
    for raw in keys:
        key = str(raw or "").strip()
        if not key or key in seen:
            continue
        seen.add(key)
        cleaned.append(key)
    return tuple(cleaned)


def _normalize_action_key(action: str | None) -> str:
    return str(action or "").strip().lower()


@dataclass(frozen=True, slots=True)
class ToolCapability:
    """Immutable typed safety & affordance metadata attached to a registered tool."""

    external_dispatch_class: ExternalDispatchClass
    reversible_until: ReversibleUntil
    default_privacy_scope: PrivacyScope
    required_clarifications: tuple[str, ...] = ()
    confirmation_policy: ConfirmationPolicy = ConfirmationPolicy.ASKS_BEFORE_ACTING
    action_overrides: Mapping[str, ToolCapability] = field(
        default_factory=lambda: MappingProxyType({}),
        repr=False,
        compare=False,
    )

    def __post_init__(self) -> None:
        object.__setattr__(
            self,
            "external_dispatch_class",
            ExternalDispatchClass(self.external_dispatch_class),
        )
        object.__setattr__(
            self,
            "reversible_until",
            ReversibleUntil(self.reversible_until),
        )
        object.__setattr__(
            self,
            "default_privacy_scope",
            PrivacyScope(self.default_privacy_scope),
        )
        object.__setattr__(
            self,
            "required_clarifications",
            _normalize_clarifications(self.required_clarifications),
        )
        object.__setattr__(
            self,
            "confirmation_policy",
            ConfirmationPolicy(self.confirmation_policy),
        )
        frozen_overrides: dict[str, ToolCapability] = {}
        for raw_key, override in dict(self.action_overrides).items():
            key = _normalize_action_key(raw_key)
            if not key:
                raise ValueError("action_overrides keys must be non-empty action names")
            if not isinstance(override, ToolCapability):
                raise TypeError(
                    f"action_overrides[{key!r}] must be a ToolCapability, got {type(override).__name__}"
                )
            frozen_overrides[key] = override
        object.__setattr__(self, "action_overrides", MappingProxyType(frozen_overrides))

    def for_action(self, action: str | None) -> ToolCapability:
        """Resolve a typed action-variant capability for multi-action tools.

        If this tool declares ``action_overrides`` and a non-empty ``action`` is
        supplied that is NOT declared, fail closed to :data:`FAIL_CLOSED_CAPABILITY`.
        """
        key = _normalize_action_key(action)
        if not key:
            return self
        if not self.action_overrides:
            return self
        return self.action_overrides.get(key, FAIL_CLOSED_CAPABILITY)

    def __copy__(self) -> ToolCapability:
        return self

    def __deepcopy__(self, memo: dict[int, Any]) -> ToolCapability:
        return self

    def __reduce__(self) -> tuple[Any, ...]:
        return (
            _reconstruct_tool_capability,
            (
                self.external_dispatch_class,
                self.reversible_until,
                self.default_privacy_scope,
                self.required_clarifications,
                self.confirmation_policy,
                tuple(self.action_overrides.items()),
            ),
        )

    def to_dict(self) -> dict[str, Any]:
        """Serialize into a clean JSON-safe contract payload."""
        return {
            "external_dispatch_class": str(self.external_dispatch_class),
            "reversible_until": str(self.reversible_until),
            "default_privacy_scope": str(self.default_privacy_scope),
            "required_clarifications": list(self.required_clarifications),
            "confirmation_policy": str(self.confirmation_policy),
        }


def _reconstruct_tool_capability(
    external_dispatch_class: ExternalDispatchClass,
    reversible_until: ReversibleUntil,
    default_privacy_scope: PrivacyScope,
    required_clarifications: tuple[str, ...],
    confirmation_policy: ConfirmationPolicy,
    action_overrides: tuple[tuple[str, ToolCapability], ...],
) -> ToolCapability:
    return ToolCapability(
        external_dispatch_class=external_dispatch_class,
        reversible_until=reversible_until,
        default_privacy_scope=default_privacy_scope,
        required_clarifications=required_clarifications,
        confirmation_policy=confirmation_policy,
        action_overrides=dict(action_overrides),
    )


# Fail-closed default for ANY undeclared built-in tool, unknown tool name,
# unknown multi-action variant, or custom/third-party MCP tool.
FAIL_CLOSED_CAPABILITY: Final[ToolCapability] = ToolCapability(
    external_dispatch_class=ExternalDispatchClass.EXTERNAL,
    reversible_until=ReversibleUntil.NOT_REVERSIBLE,
    default_privacy_scope=PrivacyScope.PRIVATE,
    required_clarifications=(),
    confirmation_policy=ConfirmationPolicy.ASKS_BEFORE_ACTING,
)

# Common reusable capability baselines for direct registration attachment.
READ_ONLY_PRIVATE_CAPABILITY: Final[ToolCapability] = ToolCapability(
    external_dispatch_class=ExternalDispatchClass.NONE,
    reversible_until=ReversibleUntil.ALWAYS,
    default_privacy_scope=PrivacyScope.PRIVATE,
    required_clarifications=(),
    confirmation_policy=ConfirmationPolicy.AUTO,
)

REVERSIBLE_PRIVATE_SAVE_CAPABILITY: Final[ToolCapability] = ToolCapability(
    external_dispatch_class=ExternalDispatchClass.NONE,
    reversible_until=ReversibleUntil.ALWAYS,
    default_privacy_scope=PrivacyScope.PRIVATE,
    required_clarifications=(),
    confirmation_policy=ConfirmationPolicy.AUTO,
)


@dataclass(frozen=True, slots=True)
class SettledExecutionState:
    """Server-settled execution facts for a staged card or completed receipt.

    Populated strictly from typed tool arguments, session/proposal state, and
    execution receipts -- never inferred from free-text model prose.

    ``dispatch_state`` defaults to :attr:`DispatchState.NOT_ATTEMPTED` for
    staged cards not yet dispatched (distinct from :attr:`DispatchState.UNKNOWN`,
    which represents an attempted dispatch with no definitive answer or a timeout
    and fails closed on BOTH Send and Undo).
    """

    dispatch_state: DispatchState = DispatchState.NOT_ATTEMPTED
    draft_only_requested: bool = False
    explicit_public_link_requested: bool = False
    resolved_clarifications: frozenset[str] = field(default_factory=frozenset)
    unresolved_clarifications: frozenset[str] = field(default_factory=frozenset)
    executed: bool = False
    requires_account_selection: bool = False
    draft_saved: bool = False
    supports_draft_save: bool = False
    send_label: str | None = None
    confirm_label: str | None = None
    save_draft_label: str = "Save draft"
    public_link_label: str = "Create public link"
    undo_label: str = "Undo"
    select_account_label: str = "Choose account"
    checking_status_label: str = "Checking status"

    def __post_init__(self) -> None:
        object.__setattr__(
            self,
            "dispatch_state",
            DispatchState(self.dispatch_state),
        )
        object.__setattr__(
            self,
            "resolved_clarifications",
            frozenset(_normalize_clarifications(self.resolved_clarifications)),
        )
        object.__setattr__(
            self,
            "unresolved_clarifications",
            frozenset(_normalize_clarifications(self.unresolved_clarifications)),
        )


@dataclass(frozen=True, slots=True)
class CardAffordances:
    """Deterministic UI & runtime affordances derived from (capability, settled_state)."""

    allow_undo: bool
    allow_send: bool
    allow_public_link: bool
    allow_save_draft: bool
    requires_confirmation: bool
    requires_explicit_tap: bool
    missing_clarifications: tuple[str, ...]
    primary_action_label: str | None
    rendered_actions: tuple[str, ...]
    status_message: str | None = None

    def to_dict(self) -> dict[str, Any]:
        """Serialize into a clean JSON-safe card affordance payload."""
        return {
            "allow_undo": self.allow_undo,
            "allow_send": self.allow_send,
            "allow_public_link": self.allow_public_link,
            "allow_save_draft": self.allow_save_draft,
            "requires_confirmation": self.requires_confirmation,
            "requires_explicit_tap": self.requires_explicit_tap,
            "missing_clarifications": list(self.missing_clarifications),
            "primary_action_label": self.primary_action_label,
            "rendered_actions": list(self.rendered_actions),
            "status_message": self.status_message,
        }


def resolve_card_affordances(
    capability: ToolCapability,
    settled_state: SettledExecutionState | None = None,
) -> CardAffordances:
    """Compute card affordances deterministically from tool capability and settled state.

    Never reads model prose or conversation text. Guarantees:
    - When ``dispatch_state == "unknown"`` (attempted dispatch timed out or returned
      no definitive answer), NEITHER ``allow_send`` NOR ``allow_undo`` may be ``True``
      (``allow_send=False``, ``allow_undo=False``, ``allow_public_link=False``,
      ``allow_save_draft=False``, ``rendered_actions=()``, and
      ``status_message`` / ``primary_action_label`` indicate checking status) so a
      timed-out action can never offer Send again and go out twice.
    - When ``dispatch_state == "not_attempted"``, ``allow_undo`` is ALWAYS ``False``
      and ``allow_send`` follows normal confirmation, clarification, draft-only, and
      public-link gates.
    - ``allow_undo`` is ALWAYS ``False`` when ``settled_state.executed`` is not
      ``True`` or when ``reversible_until == "not_reversible"``.
    - For ``held`` actions, ``allow_undo`` is ``True`` ONLY when ``executed is True``
      and ``reversible_until`` is ``"always"`` or ``"before_dispatch"``.
    - For ``sent`` actions, ``allow_undo`` and ``allow_send`` are ALWAYS ``False``.
    - ``allow_send`` is ``False`` when ``settled_state.draft_only_requested is True``,
      when any required or server-flagged clarification is unresolved, when the
      tool has no external/circle dispatch class, when account selection is still
      required, when already executed/dispatched, when ``dispatch_state == "unknown"``,
      or when a ``public_explicit_only`` tool lacks
      ``explicit_public_link_requested=True``.
    - ``allow_public_link`` is ``False`` whenever
      ``default_privacy_scope != "public_explicit_only"`` or
      ``settled_state.explicit_public_link_requested is False`` or dispatch is
      already attempted/dispatched/unknown.
    """
    state = settled_state if settled_state is not None else SettledExecutionState()

    missing_clarifications = tuple(
        dict.fromkeys(
            [
                *(
                    key
                    for key in capability.required_clarifications
                    if key not in state.resolved_clarifications
                ),
                *sorted(state.unresolved_clarifications),
            ]
        )
    )

    is_dispatchable = capability.external_dispatch_class in {
        ExternalDispatchClass.INTERNAL_CIRCLE,
        ExternalDispatchClass.EXTERNAL,
    }
    is_dispatched = state.dispatch_state is DispatchState.SENT
    is_unknown = state.dispatch_state is DispatchState.UNKNOWN

    if is_unknown:
        checking_label = state.checking_status_label or "Checking status"
        return CardAffordances(
            allow_undo=False,
            allow_send=False,
            allow_public_link=False,
            allow_save_draft=False,
            requires_confirmation=capability.confirmation_policy is not ConfirmationPolicy.AUTO,
            requires_explicit_tap=(
                capability.confirmation_policy is ConfirmationPolicy.EXPLICIT_USER_TAP_ONLY
            ),
            missing_clarifications=missing_clarifications,
            primary_action_label=checking_label,
            rendered_actions=(),
            status_message=checking_label,
        )

    if state.executed is not True or state.dispatch_state is DispatchState.NOT_ATTEMPTED:
        allow_undo = False
    elif capability.reversible_until is ReversibleUntil.NOT_REVERSIBLE:
        allow_undo = False
    else:
        allow_undo = (
            capability.reversible_until in {ReversibleUntil.ALWAYS, ReversibleUntil.BEFORE_DISPATCH}
            and state.dispatch_state is DispatchState.HELD
        )

    allow_public_link = (
        capability.default_privacy_scope is PrivacyScope.PUBLIC_EXPLICIT_ONLY
        and state.explicit_public_link_requested is True
        and not state.executed
        and not is_dispatched
        and not state.requires_account_selection
    )

    public_link_gate_ok = (
        capability.default_privacy_scope is not PrivacyScope.PUBLIC_EXPLICIT_ONLY
        or state.explicit_public_link_requested is True
    )
    allow_send = (
        is_dispatchable
        and public_link_gate_ok
        and not state.draft_only_requested
        and not missing_clarifications
        and not state.executed
        and not is_dispatched
        and not state.requires_account_selection
    )

    allow_save_draft = (
        not state.executed
        and not is_dispatched
        and not state.draft_saved
        and not state.requires_account_selection
        and (state.draft_only_requested or state.supports_draft_save)
    )

    rendered: list[str] = []
    primary_action_label: str | None = None

    if state.executed or is_dispatched:
        if allow_undo:
            rendered.append("undo")
            primary_action_label = state.undo_label
    elif state.requires_account_selection:
        rendered.append("select_account")
        primary_action_label = state.select_account_label
    elif state.draft_only_requested:
        if allow_save_draft:
            rendered.append("save_draft")
            primary_action_label = state.save_draft_label
    elif missing_clarifications:
        if allow_save_draft:
            rendered.append("save_draft")
            primary_action_label = state.save_draft_label
    elif allow_public_link and allow_send:
        rendered.append("create_public_link")
        primary_action_label = state.public_link_label
    elif allow_send:
        rendered.append("send")
        primary_action_label = (
            state.send_label
            or state.confirm_label
            or ("Send" if state.supports_draft_save else "Confirm")
        )
        if allow_save_draft:
            rendered.append("save_draft")
    elif (
        capability.external_dispatch_class is ExternalDispatchClass.NONE
        and capability.confirmation_policy is not ConfirmationPolicy.AUTO
    ):
        rendered.append("confirm")
        primary_action_label = state.confirm_label or "Confirm"

    return CardAffordances(
        allow_undo=allow_undo,
        allow_send=allow_send,
        allow_public_link=allow_public_link,
        allow_save_draft=allow_save_draft,
        requires_confirmation=capability.confirmation_policy is not ConfirmationPolicy.AUTO,
        requires_explicit_tap=(
            capability.confirmation_policy is ConfirmationPolicy.EXPLICIT_USER_TAP_ONLY
        ),
        missing_clarifications=missing_clarifications,
        primary_action_label=primary_action_label,
        rendered_actions=tuple(rendered),
        status_message=None,
    )


# Live index populated strictly by existing tool registration calls
# (``@tool_capability``, ``attach_tool_capability``, ``register_toolset_capabilities``).
_REGISTERED_CAPABILITIES: dict[str, ToolCapability] = {}
_CORE_REGISTRATIONS_LOADED: bool = False
_LOADING_CORE_REGISTRATIONS: bool = False


def _extract_tool_name(tool: Any) -> str:
    agent = getattr(tool, "agent", None)
    if agent is not None and getattr(agent, "name", None):
        return str(agent.name).strip()
    name = getattr(tool, "name", None) or getattr(tool, "__name__", "")
    return str(name or "").strip()


def get_attached_capability(tool: Any) -> ToolCapability | None:
    """Read a :class:`ToolCapability` directly attached to a tool or wrapped callable."""
    if tool is None or isinstance(tool, str):
        return None
    direct = getattr(tool, TOOL_CAPABILITY_ATTR, None)
    if isinstance(direct, ToolCapability):
        return direct
    inner_func = getattr(tool, "func", None)
    if inner_func is not None:
        wrapped = getattr(inner_func, TOOL_CAPABILITY_ATTR, None)
        if isinstance(wrapped, ToolCapability):
            return wrapped
    inner_agent = getattr(tool, "agent", None)
    if inner_agent is not None:
        wrapped_agent = getattr(inner_agent, TOOL_CAPABILITY_ATTR, None)
        if isinstance(wrapped_agent, ToolCapability):
            return wrapped_agent
    return None


def attach_tool_capability(
    tool: _T,
    capability: ToolCapability,
    *,
    name: str | None = None,
    register_name: bool = True,
) -> _T:
    """Attach ``capability`` directly onto ``tool`` without wrapping or changing identity."""
    if not isinstance(capability, ToolCapability):
        raise TypeError(f"Expected ToolCapability, got {type(capability).__name__}")
    setattr(tool, TOOL_CAPABILITY_ATTR, capability)
    inner_func = getattr(tool, "func", None)
    if inner_func is not None and get_attached_capability(inner_func) is None:
        try:
            setattr(inner_func, TOOL_CAPABILITY_ATTR, capability)
        except (AttributeError, TypeError):
            pass
    if register_name:
        resolved_name = str(name or _extract_tool_name(tool)).strip()
        if resolved_name:
            _REGISTERED_CAPABILITIES[resolved_name] = capability
    return tool


def tool_capability(
    *,
    external_dispatch_class: ExternalDispatchClass | str,
    reversible_until: ReversibleUntil | str,
    default_privacy_scope: PrivacyScope | str,
    required_clarifications: Iterable[str] = (),
    confirmation_policy: ConfirmationPolicy | str = ConfirmationPolicy.ASKS_BEFORE_ACTING,
    action_overrides: Mapping[str, ToolCapability] | None = None,
    name: str | None = None,
) -> Callable[[_T], _T]:
    """Decorator attaching an immutable :class:`ToolCapability` directly to a tool callable."""
    capability = ToolCapability(
        external_dispatch_class=ExternalDispatchClass(external_dispatch_class),
        reversible_until=ReversibleUntil(reversible_until),
        default_privacy_scope=PrivacyScope(default_privacy_scope),
        required_clarifications=tuple(required_clarifications),
        confirmation_policy=ConfirmationPolicy(confirmation_policy),
        action_overrides=action_overrides or {},
    )

    def _decorate(func: _T) -> _T:
        return attach_tool_capability(func, capability, name=name)

    return _decorate


def register_toolset_capabilities(capabilities: Mapping[str, ToolCapability]) -> None:
    """Register capabilities declared directly by an existing ADK toolset class."""
    for raw_name, capability in capabilities.items():
        clean_name = str(raw_name or "").strip()
        if not clean_name:
            continue
        if not isinstance(capability, ToolCapability):
            raise TypeError(
                f"Toolset capability for {clean_name!r} must be ToolCapability, "
                f"got {type(capability).__name__}"
            )
        _REGISTERED_CAPABILITIES[clean_name] = capability


def registered_tool_capabilities() -> Mapping[str, ToolCapability]:
    """Read-only view of capabilities attached via existing tool registrations."""
    return MappingProxyType(_REGISTERED_CAPABILITIES)


def _ensure_core_registrations_loaded() -> None:
    """Lazily import One's existing tool registration modules once on cold name lookup."""
    global _CORE_REGISTRATIONS_LOADED, _LOADING_CORE_REGISTRATIONS
    if _CORE_REGISTRATIONS_LOADED or _LOADING_CORE_REGISTRATIONS:
        return
    _LOADING_CORE_REGISTRATIONS = True
    try:
        import hushh_mcp.one_adk.action_tools  # noqa: F401
        import hushh_mcp.one_adk.agent_tree  # noqa: F401
        import hushh_mcp.one_adk.connector_chat_tools  # noqa: F401
        import hushh_mcp.one_adk.memory_page_tools  # noqa: F401
        import hushh_mcp.one_adk.workspace_toolsets  # noqa: F401

        _CORE_REGISTRATIONS_LOADED = True
    finally:
        _LOADING_CORE_REGISTRATIONS = False


def resolve_tool_capability(
    tool_name: Any,
    *,
    action: str | None = None,
    tool: Any = None,
) -> ToolCapability:
    """Resolve the typed :class:`ToolCapability` for any built-in, gateway, or MCP tool.

    Accepts either a trusted tool name ``str`` or a live tool object (callable,
    ADK ``BaseTool``/``FunctionTool``/``McpTool``). Live tool objects MUST carry
    an attached capability (``__one_tool_capability__``); an undeclared live
    object NEVER borrows a built-in capability via ``.name`` or ``.__name__``
    and fails closed immediately to :data:`FAIL_CLOSED_CAPABILITY`. Any unknown
    tool name, unknown multi-action variant, or custom/third-party MCP tool
    likewise fails closed to :data:`FAIL_CLOSED_CAPABILITY`.
    """
    if tool is not None:
        attached = get_attached_capability(tool)
        if attached is not None:
            return attached.for_action(action)
        return FAIL_CLOSED_CAPABILITY

    if not isinstance(tool_name, str):
        attached = get_attached_capability(tool_name)
        if attached is not None:
            return attached.for_action(action)
        return FAIL_CLOSED_CAPABILITY

    resolved_name = tool_name.strip()
    if not resolved_name:
        return FAIL_CLOSED_CAPABILITY

    # Dynamic AG-UI Action Gateway tools derive directly from gateway + approval_policy.
    if resolved_name.startswith("hussh_action_"):
        from hushh_mcp.one_adk.agui_action_tools import resolve_agui_action_capability

        return resolve_agui_action_capability(resolved_name)

    # Generic app-action runners resolve per action_id when provided.
    if resolved_name in {"run_app_action", "propose_app_action"} and action:
        from hushh_mcp.one_adk.agui_action_tools import resolve_agui_action_capability

        return resolve_agui_action_capability(action)

    # Custom/third-party MCP tools (opaque mcp_* digest names) always fail closed
    # without touching or importing built-in modules.
    if resolved_name.startswith("mcp_"):
        return FAIL_CLOSED_CAPABILITY

    found = _REGISTERED_CAPABILITIES.get(resolved_name)
    if found is None and not _CORE_REGISTRATIONS_LOADED:
        _ensure_core_registrations_loaded()
        found = _REGISTERED_CAPABILITIES.get(resolved_name)
    if found is None:
        return FAIL_CLOSED_CAPABILITY
    return found.for_action(action)


__all__ = [
    "CardAffordances",
    "ConfirmationPolicy",
    "DispatchState",
    "ExternalDispatchClass",
    "FAIL_CLOSED_CAPABILITY",
    "PrivacyScope",
    "READ_ONLY_PRIVATE_CAPABILITY",
    "REVERSIBLE_PRIVATE_SAVE_CAPABILITY",
    "ReversibleUntil",
    "SettledExecutionState",
    "TOOL_CAPABILITY_ATTR",
    "ToolCapability",
    "attach_tool_capability",
    "get_attached_capability",
    "register_toolset_capabilities",
    "registered_tool_capabilities",
    "resolve_card_affordances",
    "resolve_tool_capability",
    "tool_capability",
]
