# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""The cloud One does what contracts/agents/one_agent_parity_v1.json says.

hushh-webapp/desktop/tests/parity.test.mjs runs the same cases on the One on a computer.
"""

from __future__ import annotations

import asyncio
import inspect
import json
from contextlib import asynccontextmanager
from types import SimpleNamespace

import pytest

from api.routes.one import pod_turn_stream
from hushh_mcp.one_adk import (
    action_tools,
    agent_tree,
    core_files_tools,
    files_tools,
    pod_schedule_proposal,
    tasks_feed_tools,
)
from hushh_mcp.one_adk.core_files_tools import STATE_SINGLE_MEMORY
from hushh_mcp.one_adk.external_read_boundary import STATE_EXECUTION_SURFACE
from hushh_mcp.one_adk.request_secrets import consume_request_secret, store_request_secret
from hushh_mcp.one_adk.state_keys import STATE_USER_ID
from hushh_mcp.services.generated_contracts import REPO_ROOT
from hushh_mcp.services.pod_files.library import FilesLibrary
from hushh_mcp.services.pod_files.storage import FilesLocalStore

CASES = json.loads(
    (REPO_ROOT / "contracts" / "agents" / "one_agent_parity_v1.json").read_text(encoding="utf-8")
)["cases"]
AREAS = {"memory", "files", "tasks", "schedules", "refused secrets", "approvals", "stopping"}
OWNER = "owner-parity"
TOOLS = {
    tool.__name__: tool
    for tool in (
        action_tools.add_to_pkm,
        core_files_tools.read_core_file,
        core_files_tools.propose_core_file_edit,
        files_tools.search_files,
        files_tools.read_file,
        tasks_feed_tools.list_tasks,
        tasks_feed_tools.create_task,
        tasks_feed_tools.complete_task,
        tasks_feed_tools.reschedule_task,
        tasks_feed_tools.propose_remove_task,
        pod_schedule_proposal.propose_pod_schedule,
        pod_schedule_proposal.review_pod_schedule_control,
    )
}
OUTCOMES = {
    "ok": "done",
    "handed_to_device": "handed_over",
    "confirmation_required": "waiting",
    "proposal_ready": "waiting",
    "review_requested": "waiting",
    "blocked": "refused",
    "invalid_argument": "refused",
    "missing_text": "refused",
    "not_found": "not_found",
}


def _mine(value):
    """This side's part of a tool, its arguments or what is expected."""
    if not isinstance(value, dict) or "cloud" not in value:
        return value
    shared = {key: part for key, part in value.items() if key not in {"cloud", "desktop"}}
    return {**shared, **value["cloud"]} if isinstance(value["cloud"], dict) else value["cloud"]


@pytest.fixture
async def one(tmp_path, monkeypatch):
    """Everything the tools touch, empty, and a way to fill it."""

    async def allow(*_args, **_kwargs):
        return None

    library = FilesLibrary(
        owner=OWNER, key=b"K" * 32, store=FilesLocalStore(str(tmp_path / "files")), check=allow
    )

    @asynccontextmanager
    async def operation(**_kwargs):
        yield library

    monkeypatch.setattr(files_tools, "operation", operation)
    monkeypatch.setattr(files_tools, "require_files_access", allow)
    state = {STATE_EXECUTION_SURFACE: "typed_chat", STATE_USER_ID: OWNER, "hussh:timezone": "UTC"}
    context = SimpleNamespace(user_id=OWNER, state=state)
    store = tasks_feed_tools.InMemoryPodTasksStore()

    async def fill(given):
        for task in given.get("tasks", []):
            saved = await store.create_task(
                OWNER, title=task["title"], due_at=task.get("due_at", "")
            )
            if task.get("completed"):
                await store.complete_task(OWNER, saved["task_id"])
        for number, (name, text) in enumerate(given.get("files", {}).items()):
            made = await files_tools.write_file(name, text, request_id=f"parity-file-{number:02d}")
            assert made["status"] == "ok"
        for name, text in given.get("core_files", {}).items():
            if name == "memory.md":
                state[STATE_SINGLE_MEMORY] = True
                state["hussh:pkm_context"] = store_request_secret(f"<!-- PAGE: memory -->\n{text}")
            else:
                core_files_tools.apply_core_file_edit_proposal(OWNER, name, text, confirmed=True)

    with tasks_feed_tools.pod_tasks_feed_scope(tasks_port=store):
        yield SimpleNamespace(context=context, store=store, fill=fill)
    core_files_tools.clear_owner_core_files_state(OWNER)
    if reference := state.get("hussh:pkm_context"):
        consume_request_secret(reference)


async def _call(one, tool, args):
    rows = await one.store.list_tasks(OWNER, limit=50)
    args = {
        key: next(row["task_id"] for row in rows if row["title"] == value["id_of"])
        if isinstance(value, dict)
        else value
        for key, value in args.items()
    }
    if "tool_context" in inspect.signature(TOOLS[tool]).parameters:
        args["tool_context"] = one.context
    result = TOOLS[tool](**args)
    return await result if inspect.isawaitable(result) else result


async def _stop_between(one, tool, first, never):
    """Runs one tool, stops the reply, and gives the model no chance to run the next."""

    async def turn(on_token):
        await _call(one, tool, first)
        await on_token("One moment")
        await asyncio.Event().wait()
        await _call(one, tool, never)

    key = ("owner", "pod", "incarnation", "browser", "device", "parity")
    stream = pod_turn_stream.stream_turn_events(
        turn, public_error=lambda _: {}, cancellation_key=key
    )
    try:
        assert "One moment" in await anext(stream)
        assert await pod_turn_stream.cancel_stream_turn(key)
        assert "PUPPY_CANCELLED" in "".join([event async for event in stream])
    finally:
        pod_turn_stream._CANCELLED_TURNS.pop(key, None)
    return {"status": "stopped"}


def test_the_file_covers_every_area_and_explains_every_difference():
    assert {case["area"] for case in CASES} == AREAS
    assert len({case["name"] for case in CASES}) == len(CASES)
    for case in CASES:
        sides = {"cloud", "desktop"} & set(case["expect"])
        assert sides in (set(), {"cloud", "desktop"}), case["name"]
        assert bool(sides) == bool(case.get("difference")), case["name"]


@pytest.mark.parametrize("case", CASES, ids=lambda case: case["name"])
async def test_the_cloud_one_does_what_the_file_says(one, case):
    tool, args, expect = _mine(case["tool"]), _mine(case["args"]), _mine(case["expect"])
    await one.fill(case.get("given", {}))

    if tool is None:
        roster = agent_tree._one_roster_tools(single_memory=True)
        names = {getattr(item, "name", getattr(item, "__name__", "")) for item in roster}
        assert "add_to_pkm" in names and case["tool"]["desktop"] not in names
        result, outcome = {}, "no_tool"
    elif case["area"] == "stopping":
        result = await _stop_between(one, tool, args, _mine(case["never"]))
        outcome = result["status"]
    else:
        result = await _call(one, tool, args)
        outcome = OUTCOMES.get(result["status"], result["status"])
    assert outcome == expect["outcome"], result

    if "then" in case:
        payload = result["directive"]["payload"]
        applied = await core_files_tools.apply_confirmed_core_file_edit(
            OWNER,
            payload["fileName"],
            payload["contentOrPatch"],
            confirmed=case["then"] == "approve",
        )
        assert applied["status"] == ("ok" if case["then"] == "approve" else "blocked")

    seen = json.dumps(result, ensure_ascii=False)
    if "code" in expect:
        assert result.get("code", result["status"]) == expect["code"]
    for text in expect.get("contains", []):
        assert text in seen
    for text in expect.get("excludes", []):
        assert text not in seen
    if expect.get("undo"):
        assert result["undoable"] is True
    if "tasks" in expect:
        rows = await one.store.list_tasks(OWNER, limit=50)
        saved = [[row["title"], row["due_at"], row["completed"]] for row in rows]
        assert sorted(saved, key=str) == sorted(expect["tasks"], key=str)
    for name, text in expect.get("core_files", {}).items():
        page = await core_files_tools.read_core_file(name, one.context)
        assert page["untrusted_content"] == text
