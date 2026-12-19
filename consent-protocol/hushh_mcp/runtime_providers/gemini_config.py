"""Generation-aware Gemini configuration for the two supported text releases.

Owner decision 2026-11-14 rolled support to Gemini 4 Hydrogen, with
gemini-4-hydrogen as the fleet default across home Vertex projects on global.
Owner decision 2026-12-18 replaces the second slot (formerly 3.8 Flash) with
Gemini Helium on global; Hydrogen stays the default. Helium shares this adapter
policy by owner decision; its sampling and thinking fields are not yet measured.
The existing MINIMAL-to-LOW policy remains a fleet normalization rule; None
engages the provider's dynamic auto-thinking default, and authored LOW, MEDIUM,
and HIGH levels pass through. The adapter keeps sampling policy centralized.
Unknown model ids pass through without acquiring this compatibility policy.
"""

from __future__ import annotations

import logging
import threading
from typing import Any

logger = logging.getLogger(__name__)

# Default first, then the second slot. Exactly two ids; the policy test enforces it.
SUPPORTED_GEMINI_TEXT_MODELS: tuple[str, ...] = ("gemini-4-hydrogen", "gemini-helium")

_SUPPORTED_MODEL_NAMES = frozenset(
    name for model in SUPPORTED_GEMINI_TEXT_MODELS for name in (model, f"models/{model}")
)

# Both supported releases replaced these with thinking_level; the provider accepts them
# silently (measured: temperature 0.2 returned 200) but they no longer mean anything, so
# the adapter drops them rather than let a caller believe they took effect.
_GEMINI_FLASH_UNSUPPORTED_FIELDS = frozenset({"candidate_count", "temperature", "top_k", "top_p"})

# Thinking levels the supported releases accept, as the provider spells them.
SUPPORTED_THINKING_LEVELS: tuple[str, ...] = ("LOW", "MEDIUM", "HIGH")
_REJECTED_THINKING_LEVEL = "MINIMAL"
_COERCED_THINKING_LEVEL = "LOW"


def _normalize_model(model: str | None) -> str:
    return str(model or "").strip().lower()


def is_supported_gemini_text_model(model: str | None) -> bool:
    """True only for the two supported releases (bare or ``models/``-prefixed)."""
    return _normalize_model(model) in _SUPPORTED_MODEL_NAMES


# Retired text ids a stored owner configuration may still name, mapped to the current
# default profile. A retired id maps to the default, never to the newer second slot:
# gemini-helium is unbenchmarked and must not reach people through normalization.
RETIRED_GEMINI_TEXT_MODEL_ALIASES: dict[str, str] = {
    "gemini-3.8-flash": "gemini-4-hydrogen",
}
_NORMALIZATIONS_LOGGED: set[tuple[str, str]] = set()
_NORMALIZATIONS_LOCK = threading.Lock()


def normalize_retired_text_model(model: str) -> str:
    """Map a retired Gemini text id (bare or ``models/``) to the default; else unchanged.

    Logged once per process for each retired id, with only the old and new model ids.
    """
    replacement = RETIRED_GEMINI_TEXT_MODEL_ALIASES.get(
        _normalize_model(model).removeprefix("models/")
    )
    if replacement is None:
        return model
    key = (_normalize_model(model), replacement)
    with _NORMALIZATIONS_LOCK:
        first = key not in _NORMALIZATIONS_LOGGED
        _NORMALIZATIONS_LOGGED.add(key)
    if first:
        logger.warning("gemini_config.retired_model_normalized from=%s to=%s", key[0], replacement)
    return replacement


# Deprecated alias, kept for tests/test_fleet_text_model_switch.py (outside this change's
# write set). New code names the policy, not a generation range.
is_gemini_flash_v3 = is_supported_gemini_text_model


def _level_name(level: Any) -> str:
    """The provider spelling of a level: enum member or string, any case, any prefix."""
    raw = str(getattr(level, "value", level) or "").strip().upper()
    if raw.startswith("THINKING_LEVEL_"):
        raw = raw[len("THINKING_LEVEL_") :]
    return raw


def _coerce_thinking_level(level: Any) -> Any:
    """MINIMAL becomes LOW in the same shape it arrived (enum member or string)."""
    if _level_name(level) != _REJECTED_THINKING_LEVEL:
        return level
    enum_type = type(level)
    if hasattr(enum_type, _COERCED_THINKING_LEVEL):
        return getattr(enum_type, _COERCED_THINKING_LEVEL)
    return _COERCED_THINKING_LEVEL


def _sanitize_thinking_config(thinking_cfg: Any) -> Any:
    """Apply the supported-release thinking contract to a dict or ThinkingConfig-like value.

    ``include_thoughts`` and ``thinking_budget`` pass through as they always have.
    ``thinking_level`` passes through, except MINIMAL which the fleet policy normalizes and
    the adapter maps to LOW. A ``None`` level is left to the provider default.
    """
    if thinking_cfg is None:
        return None
    if isinstance(thinking_cfg, dict):
        cleaned = {key: value for key, value in thinking_cfg.items() if value is not None}
        if "thinking_level" in cleaned:
            cleaned["thinking_level"] = _coerce_thinking_level(cleaned["thinking_level"])
        return cleaned or None
    if not hasattr(thinking_cfg, "thinking_level"):
        return thinking_cfg
    level = getattr(thinking_cfg, "thinking_level", None)
    if level is None or _level_name(level) != _REJECTED_THINKING_LEVEL:
        return thinking_cfg
    kwargs_tc: dict[str, Any] = {"thinking_level": _coerce_thinking_level(level)}
    for field in ("include_thoughts", "thinking_budget"):
        value = getattr(thinking_cfg, field, None)
        if value is not None:
            kwargs_tc[field] = value
    try:
        return type(thinking_cfg)(**kwargs_tc)
    except Exception:
        # A config the adapter cannot rebuild must not reach the provider carrying the
        # rejected level; dropping it falls back to the provider default.
        return None


def generation_config_kwargs(model: str | None, **kwargs: Any) -> dict[str, Any]:
    """Return provider-compatible kwargs; unsupported ids pass through unchanged."""
    result = {key: value for key, value in kwargs.items() if value is not None}
    if not is_supported_gemini_text_model(model):
        return result
    for field in _GEMINI_FLASH_UNSUPPORTED_FIELDS:
        result.pop(field, None)
    if "thinking_config" not in result:
        return result
    sanitized = _sanitize_thinking_config(result["thinking_config"])
    if sanitized is None:
        result.pop("thinking_config", None)
        return result
    result["thinking_config"] = sanitized
    return result


def thinking_config_for(model: str | None, level: str | None, types_module: Any) -> Any:
    """Build a ``ThinkingConfig`` for ``model`` from an authored level, or ``None``.

    ``level`` is one of minimal, low, medium, high (any case; manifests author the
    lowercase words). ``None`` means no preference and yields ``None`` so the provider
    default applies. For a supported release MINIMAL is coerced to LOW to keep one
    fleet thinking floor; any other id receives the level as authored. An unknown level
    is a caller defect and raises rather than reaching the provider.
    """
    if level is None or not str(level).strip():
        return None
    name = _level_name(level)
    if name not in (*SUPPORTED_THINKING_LEVELS, _REJECTED_THINKING_LEVEL):
        raise ValueError(
            f"unknown thinking_level {level!r}; expected one of minimal, low, medium, high"
        )
    if is_supported_gemini_text_model(model) and name == _REJECTED_THINKING_LEVEL:
        name = _COERCED_THINKING_LEVEL
    level_enum = getattr(types_module, "ThinkingLevel", None)
    resolved = getattr(level_enum, name, name) if level_enum is not None else name
    return types_module.ThinkingConfig(thinking_level=resolved)


def build_generate_content_config(types_module: Any, model: str | None, **kwargs: Any) -> Any:
    """Build the SDK config after applying the model compatibility contract."""
    return types_module.GenerateContentConfig(**generation_config_kwargs(model, **kwargs))


_FLEET_MODEL_ALIASES = {"default", "gemini-default", "active", "gemini-active", "gemini_default"}


def resolve_fleet_model_name(model: str | None, *, processing_scope: str | None = None) -> str:
    """Map the fleet alias (`gemini-default` and friends) to the switched text model.

    Manifests name the alias so one setting (HUSSH_GEMINI_TEXT_MODEL, read by
    constants.GEMINI_MODEL) moves every text agent; any other id passes through.
    """
    from hushh_mcp.constants import GEMINI_MODEL

    normalized = str(model or "").strip()
    if not normalized or normalized.lower() in _FLEET_MODEL_ALIASES:
        if processing_scope is not None:
            if processing_scope != "drive_document_requests":
                raise ValueError("Unsupported managed text processing scope")
            from hushh_mcp.managed_ai_config import load_drive_text_policy

            policy = load_drive_text_policy()
            if policy is not None:
                return str(policy["model"])
        return str(GEMINI_MODEL)
    return normalized
