"""Wave 3-4 regression tests: Maps L1 TTL cache, dossier cache, eval honesty & pod observability."""

from __future__ import annotations

import json
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock

import pytest

from hushh_mcp.services import google_maps_service as gms

REPO_ROOT = Path(__file__).resolve().parents[2]


@pytest.mark.asyncio
async def test_google_maps_reverse_geocode_and_route_eta_use_l1_ttl_cache(monkeypatch) -> None:
    gms.clear_places_cache()
    monkeypatch.setattr(gms, "_require_key", lambda: "test-maps-key")

    geo_response = MagicMock()
    geo_response.status_code = 200
    geo_response.json.return_value = {
        "status": "OK",
        "results": [
            {
                "formatted_address": "123 Market St, San Francisco, CA",
                "types": ["point_of_interest"],
                "address_components": [
                    {"long_name": "Market Hub", "short_name": "Market Hub", "types": ["premise"]},
                    {"long_name": "United States", "short_name": "US", "types": ["country"]},
                ],
            }
        ],
    }

    eta_response = MagicMock()
    eta_response.status_code = 200
    eta_response.json.return_value = {
        "routes": [
            {
                "duration": "600s",
                "staticDuration": "540s",
                "distanceMeters": 4200,
            }
        ]
    }

    fake_client = MagicMock()
    fake_client.get = AsyncMock(return_value=geo_response)
    fake_client.post = AsyncMock(return_value=eta_response)

    class _Ctx:
        async def __aenter__(self):
            return fake_client

        async def __aexit__(self, *args):
            return False

    monkeypatch.setattr(gms, "_async_client", lambda: _Ctx())

    svc = gms.GoogleMapsService()
    first_geo = await svc.reverse_geocode(lat=37.77491, lng=-122.41941)
    second_geo = await svc.reverse_geocode(lat=37.77492, lng=-122.41942)
    assert first_geo == second_geo
    assert first_geo["formattedAddress"] == "123 Market St, San Francisco, CA"
    assert fake_client.get.await_count == 1

    first_eta = await svc.route_eta(
        origin_lat=37.7749, origin_lng=-122.4194, dest_lat=37.7849, dest_lng=-122.4094
    )
    second_eta = await svc.route_eta(
        origin_lat=37.7751, origin_lng=-122.4192, dest_lat=37.7851, dest_lng=-122.4092
    )
    assert first_eta == second_eta
    assert first_eta["etaSeconds"] == 600
    assert fake_client.post.await_count == 1

    gms.clear_places_cache()
    await svc.reverse_geocode(lat=37.77491, lng=-122.41941)
    assert fake_client.get.await_count == 2
    gms.clear_places_cache()


def test_observability_chat_log_metrics_cover_pods_edge_and_tool_outcomes() -> None:
    metrics_dir = REPO_ROOT / "deploy" / "observability" / "log-metrics"
    for filename in (
        "obs_agent_chat_terminal_count.json",
        "obs_agent_chat_no_answer_count.json",
        "obs_agent_chat_first_answer_ms.json",
        "obs_agent_chat_first_visible_ms.json",
        "obs_agent_stream_failure_count.json",
        "obs_agent_chat_tool_outcome_failure_count.json",
    ):
        payload = json.loads((metrics_dir / filename).read_text(encoding="utf-8"))
        flt = payload["filter"]
        assert "one-pod-.*" in flt, filename
        assert "edge-gateway" in flt, filename
        assert "k8s_container" in flt, filename
        assert "__BACKEND_SERVICE__" in flt, filename


def test_finance_domain_toolset_enables_dossier_cache_for_live_committee_runs() -> None:
    toolset_path = (
        REPO_ROOT / "consent-protocol" / "hushh_mcp" / "one_adk" / "finance_domain_toolset.py"
    )
    source = toolset_path.read_text(encoding="utf-8")
    assert "use_dossier_cache=not bool(override_agents)" in source


def test_eval_finance_chat_discloses_offline_synthetic_metrics() -> None:
    eval_path = REPO_ROOT / "consent-protocol" / "scripts" / "eval_finance_chat.py"
    source = eval_path.read_text(encoding="utf-8")
    assert '"offline_synthetic_metrics": True' in source
    assert '"synthetic_cache_hit_pct": True' in source
