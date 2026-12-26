"""A cross-source day brief is an on-demand One read, not a Calendar handoff."""

from types import SimpleNamespace

import pytest

from hushh_mcp.one_adk.text_runtime import _event_sources
from hushh_mcp.one_adk.tool_scoping import active_tool_families, scope_declarations


@pytest.mark.parametrize("door", ["calendar_events", "gmail_search_mail"])
def test_day_brief_joins_on_help_and_never_activates_calendar_writes(door):
    names = [door, "read_my_day", "propose_calendar_reschedule"]
    tools = [SimpleNamespace(name=name) for name in names]
    assert "read_my_day" not in {item.name for item in scope_declarations(tools, [])}
    call = SimpleNamespace(name="load_skill", args={"skill_name": "how-to-help"})
    history = [SimpleNamespace(parts=[SimpleNamespace(function_call=call)])]
    loaded = active_tool_families({}, history)
    assert loaded == ["my_day"]
    scoped = {item.name for item in scope_declarations(tools, loaded)}
    assert "read_my_day" in scoped
    assert "propose_calendar_reschedule" not in scoped


def test_calendar_attribution_requires_an_actual_calendar_tool():
    calls = [SimpleNamespace(name="read_my_day")]
    event = SimpleNamespace(author="one", get_function_calls=lambda: calls)
    assert _event_sources(event) == []
    calls.append(SimpleNamespace(name="calendar_events"))
    assert [source.agent_id for source in _event_sources(event)] == ["agent_calendar"]
