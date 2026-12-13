"""One's bounded task suggestions over explicitly approved owner summaries.

No tools, source reads, conversation storage, task writes or action execution.
Source references prove grounding in the supplied summaries, not provider truth.
"""

from __future__ import annotations

import json
from collections.abc import Awaitable, Callable
from pathlib import Path
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, StrictBool, field_validator

from hushh_mcp.runtime_settings import _clean_env, one_todo_suggestions_enabled

CapabilityId = Literal[
    "messages", "finance", "wallet", "location", "ria", "gmail", "calendar", "pkm", "consent"
]


class TaskSource(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    ref: str = Field(pattern=r"^s[0-9]{1,4}$")
    capability: CapabilityId
    summary: str = Field(min_length=1, max_length=240)
    already_pending: StrictBool = False


class TaskSuggestionRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    allow_model_processing: StrictBool
    sources: list[TaskSource] = Field(min_length=1, max_length=100)
    selected_capabilities: list[CapabilityId] | None = Field(default=None, max_length=9)

    @field_validator("selected_capabilities")
    @classmethod
    def unique_capabilities(cls, value: list[CapabilityId] | None) -> list[CapabilityId] | None:
        if value is not None and len(value) != len(set(value)):
            raise ValueError("duplicate selected capability")
        return value


class GoalLinkTarget(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, str_strip_whitespace=True)
    title: str = Field(min_length=1, max_length=240)
    outcome: str = Field(min_length=1, max_length=4000)


class SavedTaskCandidate(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, str_strip_whitespace=True)
    ref: str = Field(pattern=r"^s[0-9]{1,4}$")
    title: str = Field(min_length=1, max_length=240)


class GoalTaskMatchRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    allow_model_processing: StrictBool
    goal: GoalLinkTarget
    candidates: list[SavedTaskCandidate] = Field(min_length=1, max_length=100)


TaskSuggestionInput = TaskSuggestionRequest | GoalTaskMatchRequest


def task_suggestion_input_enabled(request: TaskSuggestionInput) -> bool:
    if isinstance(request, GoalTaskMatchRequest):
        return _clean_env("HUSHH_DEPLOY_ENV").lower() in {"dev", "development", "uat", "staging"}
    return one_todo_suggestions_enabled()


class TaskSuggestion(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    source_ref: str
    title: str = Field(min_length=1, max_length=160)
    reason: str = Field(min_length=1, max_length=240)


class TaskSuggestions(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    items: list[TaskSuggestion] = Field(default_factory=list, max_length=12)


async def run_todo_gene(
    *, prompt: str, user_id: str, consent_token: str, model: object | None = None
) -> object:
    from hushh_mcp.hushh_adk.manifest import ManifestLoader
    from hushh_mcp.hushh_adk.single_turn import build_single_turn_agent, run_single_turn

    manifest = ManifestLoader.load(
        str(Path(__file__).resolve().parents[1] / "agents/one/agent.yaml")
    )
    gene = next(child for child in manifest.subagents if child.id == "one_todo_suggestions")
    if gene.runtime.adk_mode != "single_turn" or gene.privacy.plaintext_telemetry:
        raise ValueError("invalid task suggestion boundary")
    result = await run_single_turn(
        build_single_turn_agent(gene, output_schema=TaskSuggestions, model=model),
        prompt_parts=prompt,
        user_id=user_id,
        consent_token=consent_token,
        timeout_seconds=25,
    )
    return result.model_dump() if isinstance(result, BaseModel) else result


async def suggest_tasks(
    request: TaskSuggestionInput,
    *,
    user_id: str,
    consent_token: str,
    require_access: Callable[[], Awaitable[None]],
    runner: Callable[..., Awaitable[object]] = run_todo_gene,
) -> TaskSuggestions:
    if not task_suggestion_input_enabled(request):
        raise RuntimeError("Task suggestions are disabled")
    if not request.allow_model_processing:
        raise PermissionError("Task summary processing was not approved")
    offered = request.candidates if isinstance(request, GoalTaskMatchRequest) else request.sources
    if len({source.ref for source in offered}) != len(offered):
        raise ValueError("duplicate task source reference")
    sources: list[SavedTaskCandidate] | list[TaskSource]
    payload: dict[str, object]
    if isinstance(request, GoalTaskMatchRequest):
        sources = request.candidates
        payload = {
            "goal": request.goal.model_dump(),
            "saved_task_candidates": [source.model_dump() for source in sources],
        }
    else:
        sources = [
            source
            for source in request.sources
            if (
                request.selected_capabilities is None
                or source.capability in request.selected_capabilities
            )
            and not source.already_pending
        ]
        payload = {"owner_supplied_summaries": [source.model_dump() for source in sources]}
    refs = {source.ref for source in sources}
    await require_access()
    if sources:
        response = TaskSuggestions.model_validate(
            await runner(
                prompt=json.dumps(payload),
                user_id=user_id,
                consent_token=consent_token,
            )
        )
    else:
        response = TaskSuggestions()
    selected = [item.source_ref for item in response.items]
    if len(set(selected)) != len(selected) or any(ref not in refs for ref in selected):
        raise ValueError("unoffered task source reference")
    await require_access()
    if not task_suggestion_input_enabled(request):
        raise RuntimeError("Task suggestions are disabled")
    return response
