"""Regression tests for Location KPI 1 fixes (LOC-001, LOC-002, LOC-003, LOC-016)."""

from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from hushh_mcp.agents.location.tools import V2_LOCATION_TOOLS, open_map, search_places
from hushh_mcp.hushh_adk.context import HushhContext
from hushh_mcp.services.google_maps_service import GoogleMapsService
from hushh_mcp.services.location_chat_service import (
    _ACTION_RESULT_TEMPLATES,
    _QUERY_TOOL_NAMES,
    _function_declarations,
)


def _mock_context() -> HushhContext:
    ctx = MagicMock(spec=HushhContext)
    ctx.user_id = "test-user-1"
    ctx.service_ports = {}
    return ctx


def test_v2_location_tools_include_search_and_open_map():
    names = {getattr(t, "name", getattr(t, "__name__", "")) for t in V2_LOCATION_TOOLS}
    assert "search_places" in names
    assert "open_map" in names
    assert "search_places" in _QUERY_TOOL_NAMES
    assert "open_map" in _QUERY_TOOL_NAMES
    assert ("open_map", "completed") in _ACTION_RESULT_TEMPLATES


def test_function_declarations_include_search_and_open_map():
    class _FakeType:
        OBJECT = "OBJECT"
        STRING = "STRING"
        NUMBER = "NUMBER"
        BOOLEAN = "BOOLEAN"

    class _FakeTypes:
        Type = _FakeType
        Schema = staticmethod(lambda **kw: kw)
        FunctionDeclaration = staticmethod(lambda **kw: kw)

    decls = _function_declarations(_FakeTypes)
    by_name = {d["name"]: d for d in decls}
    assert "search_places" in by_name
    assert "open_map" in by_name
    assert "already ON" in by_name["request_device_location_permission"]["description"]


@pytest.mark.asyncio
async def test_open_map_returns_route_client_action():
    fn = getattr(open_map, "__wrapped__", open_map)
    with patch("hushh_mcp.agents.location.tools._ctx", return_value=_mock_context()):
        result = await fn()
    assert result == {"clientAction": {"type": "route", "path": "/one/location/map"}}


@pytest.mark.asyncio
async def test_search_places_returns_coordinate_free_results():
    fn = getattr(search_places, "__wrapped__", search_places)
    fake_results = [
        {"placeId": "p1", "text": "Blue Bottle Coffee, San Francisco"},
        {"placeId": "p2", "text": "Third Wave Coffee, Koramangala, Bengaluru"},
    ]
    with (
        patch("hushh_mcp.agents.location.tools._ctx", return_value=_mock_context()),
        patch(
            "hushh_mcp.services.google_maps_service.GoogleMapsService.autocomplete",
            new=AsyncMock(return_value=fake_results),
        ),
    ):
        result = await fn("coffee")
    assert len(result["places"]) == 2
    assert result["places"][0] == {
        "placeId": "p1",
        "name": "Blue Bottle Coffee, San Francisco",
    }


@pytest.mark.asyncio
async def test_autocomplete_nearby_only_drops_missing_distance_meters():
    mock_response = MagicMock()
    mock_response.status_code = 200
    mock_response.json.return_value = {
        "suggestions": [
            {
                "placePrediction": {
                    "placeId": "far-no-distance",
                    "text": {"text": "Kurla, Mumbai Highway"},
                }
            },
            {
                "placePrediction": {
                    "placeId": "too-far",
                    "text": {"text": "Distant Cafe"},
                    "distanceMeters": 1200,
                }
            },
            {
                "placePrediction": {
                    "placeId": "within-500m",
                    "text": {"text": "Nearby Cafe"},
                    "distanceMeters": 250,
                }
            },
        ]
    }
    mock_client = AsyncMock()
    mock_client.post = AsyncMock(return_value=mock_response)
    mock_client.__aenter__ = AsyncMock(return_value=mock_client)
    mock_client.__aexit__ = AsyncMock(return_value=False)

    with (
        patch("hushh_mcp.services.google_maps_service._require_key", return_value="test-key"),
        patch("hushh_mcp.services.google_maps_service._async_client", return_value=mock_client),
    ):
        results = await GoogleMapsService().autocomplete(
            "coffee", lat=12.9716, lng=77.5946, nearby_only=True
        )

    assert len(results) == 1
    assert results[0]["placeId"] == "within-500m"
    assert results[0]["distanceMeters"] == 250
