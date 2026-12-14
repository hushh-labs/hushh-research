import json
import secrets
from unittest.mock import AsyncMock

import pytest
from pydantic import ValidationError

from hushh_mcp.services.one_todo_suggestions import (
    GoalTaskMatchRequest,
    TaskSuggestionRequest,
    suggest_tasks,
)

TOKEN = secrets.token_urlsafe()


@pytest.fixture(autouse=True)
def enabled(monkeypatch):
    monkeypatch.setenv("ONE_TODO_SUGGESTIONS_ENABLED", "true")


def request(**updates):
    return TaskSuggestionRequest.model_validate(
        {
            "allow_model_processing": True,
            "sources": [
                {"ref": "s1", "capability": "calendar", "summary": "An upcoming team meeting."}
            ],
            **updates,
        }
    )


@pytest.mark.asyncio
async def test_agent_authors_exact_task_and_only_offered_refs_leave_no_authority_in_prompt():
    output = {
        "items": [
            {
                "source_ref": "s1",
                "title": "Prepare the meeting notes",
                "reason": "The upcoming team meeting needs preparation.",
            }
        ]
    }
    runner, access = AsyncMock(return_value=output), AsyncMock()
    result = await suggest_tasks(
        request(),
        user_id="owner-fixture",
        consent_token=TOKEN,
        require_access=access,
        runner=runner,
    )
    assert result.model_dump() == output
    assert access.await_count == 2
    prompt = runner.call_args.kwargs["prompt"]
    assert "owner-fixture" not in prompt and TOKEN not in prompt


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "capability",
    ["messages", "finance", "wallet", "location", "ria", "gmail", "calendar", "pkm", "consent"],
)
async def test_every_visible_capability_can_reach_the_same_one_gene(capability):
    runner = AsyncMock(return_value={"items": []})
    body = request(
        sources=[{"ref": "s1", "capability": capability, "summary": "Current owner task summary."}]
    )
    assert not (
        await suggest_tasks(
            body,
            user_id="owner",
            consent_token=TOKEN,
            require_access=AsyncMock(),
            runner=runner,
        )
    ).items
    assert capability in runner.call_args.kwargs["prompt"]


@pytest.mark.asyncio
async def test_unapproved_processing_never_dispatches_a_model():
    runner = AsyncMock()
    with pytest.raises(PermissionError):
        await suggest_tasks(
            request(allow_model_processing=False),
            user_id="owner",
            consent_token=TOKEN,
            require_access=AsyncMock(),
            runner=runner,
        )
    runner.assert_not_called()


@pytest.mark.asyncio
async def test_goal_matches_use_only_approved_opaque_candidates(monkeypatch):
    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "dev")
    monkeypatch.setenv("ONE_TODO_SUGGESTIONS_ENABLED", "false")
    body = GoalTaskMatchRequest.model_validate(
        {
            "allow_model_processing": True,
            "goal": {"title": "Buy a car", "outcome": "Have a reliable way to commute"},
            "candidates": [
                {"ref": "s1", "title": "Compare dealership prices"},
                {"ref": "s2", "title": "Draft my class presentation"},
            ],
        }
    )
    runner = AsyncMock(
        return_value={
            "items": [
                {
                    "source_ref": "s1",
                    "title": "Compare prices",
                    "reason": "This helps plan a purchase.",
                }
            ]
        }
    )
    access = AsyncMock()
    options = {
        "user_id": "owner",
        "consent_token": TOKEN,
        "require_access": access,
        "runner": runner,
    }
    result = await suggest_tasks(body, **options)
    assert [item.source_ref for item in result.items] == ["s1"]
    assert json.loads(runner.call_args.kwargs["prompt"]) == {
        "goal": body.goal.model_dump(),
        "saved_task_candidates": [candidate.model_dump() for candidate in body.candidates],
    }
    assert access.await_count == 2
    runner.reset_mock()
    with pytest.raises(PermissionError):
        await suggest_tasks(body.model_copy(update={"allow_model_processing": False}), **options)
    runner.assert_not_awaited()
    runner.return_value["items"][0]["source_ref"] = "s3"
    with pytest.raises(ValueError, match="unoffered task source reference"):
        await suggest_tasks(body, **options)
    runner.reset_mock()
    runner.return_value["items"][0]["source_ref"] = "s1"
    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "uat")
    uat_result = await suggest_tasks(body, **options)
    assert [item.source_ref for item in uat_result.items] == ["s1"]
    runner.reset_mock()
    monkeypatch.setenv("HUSHH_DEPLOY_ENV", "production")
    with pytest.raises(RuntimeError, match="disabled"):
        await suggest_tasks(body, **options)
    runner.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("refs", [["invented"], ["s1", "s1"]])
async def test_unoffered_or_duplicate_output_fails_without_a_semantic_fallback(refs):
    runner = AsyncMock(
        return_value={
            "items": [
                {"source_ref": ref, "title": "Agent title", "reason": "Agent reason"}
                for ref in refs
            ]
        }
    )
    with pytest.raises(ValueError):
        await suggest_tasks(
            request(),
            user_id="owner",
            consent_token=TOKEN,
            require_access=AsyncMock(),
            runner=runner,
        )


@pytest.mark.asyncio
@pytest.mark.parametrize("checks", [[PermissionError()], [None, PermissionError()]])
async def test_revoked_authority_refuses_dispatch_or_the_late_result(checks):
    runner = AsyncMock(return_value={"items": []})
    with pytest.raises(PermissionError):
        await suggest_tasks(
            request(),
            user_id="owner",
            consent_token=TOKEN,
            require_access=AsyncMock(side_effect=checks),
            runner=runner,
        )
    assert runner.await_count == len(checks) - 1


def test_request_rejects_extra_private_blobs_and_non_boolean_approval():
    with pytest.raises(ValidationError):
        request(vault_key="not-accepted")
    with pytest.raises(ValidationError):
        request(allow_model_processing="true")
    with pytest.raises(ValidationError):
        request(
            sources=[
                {
                    "ref": "s1",
                    "capability": "calendar",
                    "summary": "x",
                    "message_body": "not-accepted",
                }
            ]
        )


@pytest.mark.asyncio
async def test_kill_switch_prevents_model_dispatch(monkeypatch):
    monkeypatch.setenv("ONE_TODO_SUGGESTIONS_ENABLED", "false")
    runner = AsyncMock()
    with pytest.raises(RuntimeError, match="disabled"):
        await suggest_tasks(
            request(),
            user_id="owner",
            consent_token=TOKEN,
            require_access=AsyncMock(),
            runner=runner,
        )
    runner.assert_not_called()


@pytest.mark.asyncio
async def test_source_selection_excludes_unselected_summaries_before_model_processing():
    runner = AsyncMock(return_value={"items": []})
    await suggest_tasks(
        request(
            selected_capabilities=["calendar", "gmail", "messages"],
            sources=[
                {"ref": "s1", "capability": "calendar", "summary": "A confirmed meeting."},
                {"ref": "s2", "capability": "wallet", "summary": "Unselected wallet summary."},
                {"ref": "s3", "capability": "gmail", "summary": "An email follow-up."},
            ],
        ),
        user_id="owner",
        consent_token=TOKEN,
        require_access=AsyncMock(),
        runner=runner,
    )
    summaries = json.loads(runner.call_args.kwargs["prompt"])["owner_supplied_summaries"]
    assert [source["ref"] for source in summaries] == ["s1", "s3"]
    assert "Unselected wallet summary" not in runner.call_args.kwargs["prompt"]


@pytest.mark.asyncio
@pytest.mark.parametrize("capabilities", [[], ["messages"]])
async def test_no_selected_evidence_returns_no_tasks_without_model_dispatch(capabilities):
    runner, access = AsyncMock(), AsyncMock()
    result = await suggest_tasks(
        request(selected_capabilities=capabilities),
        user_id="owner",
        consent_token=TOKEN,
        require_access=access,
        runner=runner,
    )
    assert result.items == []
    assert access.await_count == 2
    runner.assert_not_called()


@pytest.mark.asyncio
async def test_model_cannot_return_a_reference_to_an_unselected_source():
    runner = AsyncMock(
        return_value={
            "items": [{"source_ref": "s2", "title": "Agent title", "reason": "Agent reason"}]
        }
    )
    with pytest.raises(ValueError, match="unoffered"):
        await suggest_tasks(
            request(
                selected_capabilities=["calendar"],
                sources=[
                    {"ref": "s1", "capability": "calendar", "summary": "An upcoming meeting."},
                    {"ref": "s2", "capability": "wallet", "summary": "A card request."},
                ],
            ),
            user_id="owner",
            consent_token=TOKEN,
            require_access=AsyncMock(),
            runner=runner,
        )


@pytest.mark.parametrize(
    "capabilities", [["calendar", "calendar"], ["unknown"], "calendar", ["calendar"] * 10]
)
def test_source_selection_rejects_duplicates_unknown_ids_and_invalid_shapes(capabilities):
    with pytest.raises(ValidationError):
        request(selected_capabilities=capabilities)


@pytest.mark.asyncio
@pytest.mark.parametrize("checks", [[PermissionError()], [None, PermissionError()]])
async def test_empty_selection_does_not_bypass_owner_revalidation(checks):
    runner = AsyncMock()
    with pytest.raises(PermissionError):
        await suggest_tasks(
            request(selected_capabilities=[]),
            user_id="owner",
            consent_token=TOKEN,
            require_access=AsyncMock(side_effect=checks),
            runner=runner,
        )
    runner.assert_not_called()


@pytest.mark.asyncio
async def test_duplicate_refs_across_selected_and_unselected_sources_refuse_dispatch():
    runner = AsyncMock()
    with pytest.raises(ValueError, match="duplicate task source"):
        await suggest_tasks(
            request(
                selected_capabilities=["calendar"],
                sources=[
                    {"ref": "s1", "capability": "calendar", "summary": "A meeting."},
                    {"ref": "s1", "capability": "wallet", "summary": "A card request."},
                ],
            ),
            user_id="owner",
            consent_token=TOKEN,
            require_access=AsyncMock(),
            runner=runner,
        )
    runner.assert_not_called()


@pytest.mark.asyncio
async def test_already_pending_work_is_not_sent_to_the_model_again():
    output = {"items": [{"source_ref": "s2", "title": "Agent title", "reason": "Agent reason"}]}
    runner = AsyncMock(return_value=output)
    result = await suggest_tasks(
        request(
            sources=[
                {
                    "ref": "s1",
                    "capability": "calendar",
                    "summary": "Already pending meeting preparation.",
                    "already_pending": True,
                },
                {"ref": "s2", "capability": "gmail", "summary": "A new follow-up."},
            ]
        ),
        user_id="owner",
        consent_token=TOKEN,
        require_access=AsyncMock(),
        runner=runner,
    )
    assert result.model_dump() == output
    summaries = json.loads(runner.call_args.kwargs["prompt"])["owner_supplied_summaries"]
    assert [source["ref"] for source in summaries] == ["s2"]
    assert "Already pending meeting preparation" not in runner.call_args.kwargs["prompt"]


@pytest.mark.asyncio
async def test_all_pending_work_returns_no_suggestions_without_model_dispatch():
    runner, access = AsyncMock(), AsyncMock()
    result = await suggest_tasks(
        request(
            sources=[
                {
                    "ref": "s1",
                    "capability": "calendar",
                    "summary": "An existing task.",
                    "already_pending": True,
                }
            ]
        ),
        user_id="owner",
        consent_token=TOKEN,
        require_access=access,
        runner=runner,
    )
    assert result.items == []
    assert access.await_count == 2
    runner.assert_not_called()


@pytest.mark.asyncio
async def test_model_cannot_reintroduce_a_pending_source_reference():
    runner = AsyncMock(
        return_value={
            "items": [{"source_ref": "s1", "title": "Agent title", "reason": "Agent reason"}]
        }
    )
    with pytest.raises(ValueError, match="unoffered"):
        await suggest_tasks(
            request(
                sources=[
                    {
                        "ref": "s1",
                        "capability": "calendar",
                        "summary": "An existing task.",
                        "already_pending": True,
                    },
                    {"ref": "s2", "capability": "gmail", "summary": "A new follow-up."},
                ]
            ),
            user_id="owner",
            consent_token=TOKEN,
            require_access=AsyncMock(),
            runner=runner,
        )


@pytest.mark.asyncio
@pytest.mark.parametrize("checks", [[PermissionError()], [None, PermissionError()]])
async def test_all_pending_work_does_not_bypass_owner_revalidation(checks):
    runner = AsyncMock()
    with pytest.raises(PermissionError):
        await suggest_tasks(
            request(
                sources=[
                    {
                        "ref": "s1",
                        "capability": "calendar",
                        "summary": "An existing task.",
                        "already_pending": True,
                    }
                ]
            ),
            user_id="owner",
            consent_token=TOKEN,
            require_access=AsyncMock(side_effect=checks),
            runner=runner,
        )
    runner.assert_not_called()
