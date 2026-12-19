"""A sealed owner selection that still names a retired Gemini id keeps working.

gemini-3.8-flash left the supported pair on 2026-12-18 (gemini-helium took its slot).
A selection sealed before then must not fail closed or lose the adapter's sampling and
thinking rules, and normalization must land on the default profile, never on helium,
which is unbenchmarked and must not reach people silently.
"""

from __future__ import annotations

import logging

import pytest

from api.routes.one.pod_turn import PodTurnRequest
from hushh_mcp.constants import FLEET_TEXT_MODEL_DEFAULT
from hushh_mcp.runtime_providers import gemini_config
from hushh_mcp.services import pod_ai_selection
from hushh_mcp.services.pod_ai_selection import AiSelection
from hushh_mcp.services.pod_ai_selection_check import selection_model

RETIRED = "gemini-3.8-flash"


def _selection(model: str | None) -> AiSelection:
    return AiSelection(
        provider="gemini",
        model=model,
        api_key="synthetic-sealed-key",
        transport="developer_api",
        vertex_project=None,
        vertex_location=None,
        issued_at_ms=1,
        selection_id="sel-1",
        checked_at_ms=1,
    )


@pytest.fixture(autouse=True)
def _clean(monkeypatch):
    monkeypatch.setattr(gemini_config, "_NORMALIZATIONS_LOGGED", set())
    pod_ai_selection.set_active_ai_selection(None)
    yield
    pod_ai_selection.set_active_ai_selection(None)


def test_the_retired_alias_map_targets_only_the_default_never_helium() -> None:
    assert FLEET_TEXT_MODEL_DEFAULT == "gemini-4-hydrogen"
    assert gemini_config.RETIRED_GEMINI_TEXT_MODEL_ALIASES == {RETIRED: "gemini-4-hydrogen"}
    for retired, target in gemini_config.RETIRED_GEMINI_TEXT_MODEL_ALIASES.items():
        assert retired not in gemini_config.SUPPORTED_GEMINI_TEXT_MODELS
        assert target == FLEET_TEXT_MODEL_DEFAULT
        assert target != "gemini-helium"


@pytest.mark.parametrize("stored", [RETIRED, f"models/{RETIRED}", RETIRED.upper()])
def test_a_retired_selection_resolves_to_the_default_even_when_helium_is_offered(stored) -> None:
    # gemini_default=helium proves normalization never borrows the second slot.
    assert selection_model("gemini", stored, gemini_default="gemini-helium") == "gemini-4-hydrogen"


def test_current_ids_and_other_providers_pass_through_unchanged() -> None:
    for model in ("gemini-4-hydrogen", "gemini-helium", "gemini-3.7-flash"):
        assert selection_model("gemini", model, gemini_default="gemini-4-hydrogen") == model
    # Another provider's model is never rewritten, even if it shares the spelling.
    assert selection_model("openai", RETIRED, gemini_default="gemini-4-hydrogen") == RETIRED
    # No model named still means the lane default, unchanged.
    assert selection_model("gemini", None, gemini_default="gemini-4-hydrogen") == (
        "gemini-4-hydrogen"
    )


def test_the_owner_turn_target_runs_the_default_for_a_retired_sealed_selection() -> None:
    from api.routes.one.pod_turn_target import owner_selected_turn

    pod_ai_selection.set_active_ai_selection(_selection(RETIRED))
    owned = owner_selected_turn(PodTurnRequest(message="hi"), "gemini", "gemini-helium")
    assert owned is not None
    _request, (provider, model, _mode) = owned
    assert (provider, model) == ("gemini", "gemini-4-hydrogen")


def test_normalized_selection_keeps_the_sampling_and_thinking_rules() -> None:
    from google.genai import types

    model = selection_model("gemini", RETIRED, gemini_default="gemini-4-hydrogen")
    assert gemini_config.is_supported_gemini_text_model(model)
    kwargs = gemini_config.generation_config_kwargs(
        model,
        temperature=0.2,
        top_p=0.9,
        thinking_config={"thinking_level": "MINIMAL"},
    )
    assert "temperature" not in kwargs and "top_p" not in kwargs
    assert kwargs["thinking_config"] == {"thinking_level": "LOW"}
    assert gemini_config.thinking_config_for(model, "minimal", types).thinking_level == (
        types.ThinkingLevel.LOW
    )
    # Negative control: the raw retired id would have lost both rules.
    raw = gemini_config.generation_config_kwargs(RETIRED, temperature=0.2)
    assert raw == {"temperature": 0.2}


def test_normalization_is_logged_once_with_only_the_old_and_new_ids(caplog) -> None:
    caplog.set_level(logging.WARNING, logger=gemini_config.__name__)
    for _ in range(3):
        selection_model("gemini", RETIRED, gemini_default="gemini-4-hydrogen")
    records = [r for r in caplog.records if "retired_model_normalized" in r.getMessage()]
    assert len(records) == 1
    assert records[0].getMessage() == (
        "gemini_config.retired_model_normalized from=gemini-3.8-flash to=gemini-4-hydrogen"
    )
