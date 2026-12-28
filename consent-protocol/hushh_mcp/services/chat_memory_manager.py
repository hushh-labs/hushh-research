"""Stateless, full-document LTM preparation; the unlocked owner app commits it."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from hushh_mcp.hushh_adk.manifest import ManifestLoader
from hushh_mcp.hushh_adk.single_turn import build_single_turn_agent, run_single_turn

MAX_MEMORY_CHARS = 96_000
MAX_SOURCE_CHARS = 192_000


class MemoryMessage(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: str = Field(min_length=1, max_length=256)
    conversationId: str = Field(min_length=1, max_length=256)
    role: Literal["user", "assistant"]
    content: str = Field(min_length=1, max_length=MAX_SOURCE_CHARS)

    @field_validator("content")
    @classmethod
    def require_source(cls, value: str) -> str:
        # Blank messages contain no memory; preserve indentation in valid Markdown.
        if not value.strip():
            raise ValueError("Memory source message is blank")
        return value


class RewriteMemoryRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    user_id: str = Field(min_length=1, max_length=256)
    current_markdown: str = Field(max_length=MAX_MEMORY_CHARS)
    messages: list[MemoryMessage] = Field(min_length=1, max_length=2048)
    max_tokens: int = Field(default=24_000, ge=256, le=24_000)
    # v1 (default) keeps the existing single-document contract for every current
    # caller, including Private Pods. v2 is the paged one.memory.md.v2 document
    # used by the Hussh-managed hub chat.
    format: Literal["v1", "v2"] = "v1"
    # chat: ambient consolidation; edit: an explicit owner instruction from the
    # Edit memory box; import: an owner-supplied .md file to merge; feed: the app
    # asks for the Feed page alone, rebuilt from what the document already holds.
    mode: Literal["chat", "edit", "import", "feed"] = "chat"

    @model_validator(mode="after")
    def bounded_source(self):
        if sum(len(message.content) for message in self.messages) > MAX_SOURCE_CHARS:
            raise ValueError("Incremental memory source exceeds batch budget")
        if len({(m.conversationId, m.id) for m in self.messages}) != len(self.messages):
            raise ValueError("Duplicate source identity")
        return self


class RewriteMemoryResponse(BaseModel):
    model_config = ConfigDict(extra="forbid")
    markdown: str = Field(min_length=1, max_length=MAX_MEMORY_CHARS)

    @field_validator("markdown")
    @classmethod
    def require_document(cls, value: str) -> str:
        # Reject an unusable replacement without stripping meaningful Markdown indentation.
        if not value.strip():
            raise ValueError("Memory rewrite returned no document")
        return value


class MemoryOwnerRequest(BaseModel):
    """The owner's own words asking to change or remove something on one page."""

    model_config = ConfigDict(extra="forbid")
    page: str = Field(min_length=1, max_length=64)
    action: Literal["correct", "remove"]
    quote: str = Field(min_length=1, max_length=2_000)


class RewritePagedMemoryResponse(RewriteMemoryResponse):
    # The app checks each quote against the real messages before it lets a
    # hand-edited page change or a page disappear.
    owner_requests: list[MemoryOwnerRequest] = Field(default_factory=list, max_length=60)


async def rewrite_chat_memory(body: RewriteMemoryRequest, *, model: Any = None):
    manifest = ManifestLoader.load(
        str(Path(__file__).parents[1] / "agents/chat_memory_manager/agent.yaml")
    )
    schema = RewritePagedMemoryResponse if body.format == "v2" else RewriteMemoryResponse
    agent = build_single_turn_agent(manifest, output_schema=schema, model=model)
    payload: dict[str, Any] = {
        "current_markdown": body.current_markdown,
        "new_messages": [m.model_dump() for m in body.messages],
        "target_tokens": min(body.max_tokens, 16_000),
    }
    if body.format == "v2":
        payload["format"] = "v2"
        payload["mode"] = body.mode
    result = await run_single_turn(
        agent,
        user_id=body.user_id,
        consent_token="owner-chat-memory-preparation",  # noqa: S106 - not an access credential
        prompt_parts=json.dumps(payload, ensure_ascii=False),
        timeout_seconds=90,
    )
    return schema.model_validate(result)
