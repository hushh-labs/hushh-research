"""An agent runs on the model its owner picked, kept in its own configuration record.

The hub's saved preference cannot reach a pod (it has no database), so a picker that
wrote only there would show one model while the agent ran another.
"""

from __future__ import annotations

import pytest

from api.routes.one import pod_ai_selection as selection_routes
from api.routes.one import pod_turn
from hushh_mcp.runtime_providers import model_catalog
from hushh_mcp.services import pod_ai_selection, pod_config, pod_text_model, private_gcp_deployment
from hushh_mcp.services.pod_ai_selection import AiSelection
from hushh_mcp.services.pod_config import PodConfig, PodConfigError

HELIUM, HYDROGEN = "gemini-helium", "gemini-4-hydrogen"


@pytest.fixture(autouse=True)
def _clean():
    pod_config.set_active_pod_config(None)
    pod_ai_selection.set_active_ai_selection(None)
    yield
    pod_config.set_active_pod_config(None)
    pod_ai_selection.set_active_ai_selection(None)


def _choose(model: str) -> None:
    pod_config.set_active_pod_config(PodConfig(text_model=model))


def test_the_choice_decides_the_model_every_turn_resolves() -> None:
    default = pod_turn._resolve_model()[1]
    other = HYDROGEN if default != HYDROGEN else HELIUM
    _choose(other)
    assert pod_turn._resolve_model() == ("gemini", other)
    _choose("")
    assert pod_turn._resolve_model() == ("gemini", default)


def test_only_an_offered_model_can_be_saved() -> None:
    assert pod_config.apply_changes(PodConfig(), {"text_model": HELIUM}).text_model == HELIUM
    assert (
        pod_config.apply_changes(PodConfig(text_model=HELIUM), {"text_model": ""}).text_model == ""
    )
    for refused in ("gemini-3.8-flash", "gpt-5.1", "not-a-model", None, 1, True):
        with pytest.raises(PodConfigError):
            pod_config.apply_changes(PodConfig(), {"text_model": refused})


def test_a_withdrawn_choice_falls_back_instead_of_failing(monkeypatch) -> None:
    default = pod_turn._resolve_model()[1]
    _choose(HELIUM)
    monkeypatch.setattr(model_catalog, "FLEET_TEXT_MODEL_CHOICES", (HYDROGEN,))
    assert pod_turn._resolve_model()[1] == default
    # The stored record is read the same way after a restart, and keeps the other fields.
    stored = {**PodConfig().as_dict(), "text_model": HELIUM, "memory_review_max_records": 7}
    loaded = pod_config.config_from_records(
        [{"kind": "pod_config_v1", "payload": {"hushh_id": "one", "config": stored}}],
        hushh_id="one",
    )
    assert (loaded.text_model, loaded.memory_review_max_records) == ("", 7)


def test_a_hosted_pilot_stays_on_its_admitted_model(monkeypatch) -> None:
    default = pod_turn._resolve_model()[1]
    _choose(HYDROGEN if default != HYDROGEN else HELIUM)
    monkeypatch.setattr(private_gcp_deployment, "hosted_runtime_deployment", lambda: object())
    assert pod_turn._resolve_model()[1] == default
    assert pod_text_model.owner_text_model_choices("gemini", owner_key=False) == ()


def test_another_provider_is_never_given_a_gemini_choice() -> None:
    _choose(HELIUM)
    assert pod_text_model.owner_text_model("openai", "gpt-5.1") == "gpt-5.1"
    assert pod_text_model.owner_text_model_choices("azure_openai", owner_key=False) == ()


async def _read(monkeypatch, provider: str, model: str) -> dict:
    from hushh_mcp.services import pod_ai_effective_connection as connection

    async def admitted(*_args, **_kwargs):
        return None

    monkeypatch.setattr(selection_routes, "_admit_owner_local", admitted)
    monkeypatch.setattr(
        connection,
        "effective_connection",
        lambda: {"state": "configured", "provider": provider, "model": model},
    )
    return await selection_routes.run_ai_selection_get(consent_token="synthetic")  # noqa: S106


@pytest.mark.asyncio
async def test_the_status_read_offers_the_choices_and_marks_what_runs(monkeypatch) -> None:
    _choose(HELIUM)
    body = await _read(monkeypatch, "gemini", HELIUM)
    assert body["selectedTextModel"] == HELIUM
    assert [(c["model_id"], c["label"], c["is_active"]) for c in body["textModelChoices"]] == [
        (HELIUM, "Gemini Helium", True),
        (HYDROGEN, "Gemini 4 Hydrogen", False),
    ]


@pytest.mark.asyncio
async def test_no_choice_is_offered_when_picking_would_change_nothing(monkeypatch) -> None:
    assert (await _read(monkeypatch, "azure_openai", "gpt-6-luna"))["textModelChoices"] == []
    pod_ai_selection.set_active_ai_selection(
        AiSelection(
            provider="gemini",
            model=HYDROGEN,
            api_key="synthetic-sealed-key",
            transport="developer_api",
            vertex_project=None,
            vertex_location=None,
            issued_at_ms=1,
            selection_id="sel-1",
            checked_at_ms=1,
        )
    )
    body = await _read(monkeypatch, "gemini", HYDROGEN)
    assert (body["selectedTextModel"], body["textModelChoices"]) == (None, [])
