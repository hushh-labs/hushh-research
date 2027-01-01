"""The rewrite boundary is incremental, bounded and never commits vault state."""

import json
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException
from pydantic import ValidationError

from hushh_mcp.services import chat_memory_manager as memory


def request(**changes):
    return memory.RewriteMemoryRequest.model_validate(
        {
            "user_id": "synthetic-owner",
            "current_markdown": "# Memory\n\n## Preferences\n- Tea.\n",
            "messages": [
                {
                    "id": "new-42",
                    "conversationId": "chat-1",
                    "role": "user",
                    "content": "Now I prefer coffee.",
                }
            ],
            **changes,
        }
    )


async def test_rewrite_supplies_only_incremental_source_and_explicit_owner_model(monkeypatch):
    selected_model = object()
    build = __import__("unittest.mock", fromlist=["Mock"]).Mock(return_value="agent")
    prepared = "    indented_note()\n\n# Memory\n\n## Preferences\n- Coffee.\n"
    run = AsyncMock(return_value={"markdown": prepared})
    monkeypatch.setattr(memory, "build_single_turn_agent", build)
    monkeypatch.setattr(memory, "run_single_turn", run)
    result = await memory.rewrite_chat_memory(request(), model=selected_model)
    assert result.markdown == prepared
    assert "Coffee" in result.markdown
    assert build.call_args.kwargs["model"] is selected_model
    payload = json.loads(run.call_args.kwargs["prompt_parts"])
    assert [message["id"] for message in payload["new_messages"]] == ["new-42"]
    assert "Tea" in payload["current_markdown"]
    assert "history" not in payload


async def test_sandbox_default_chat_and_ltm_use_azure_without_vertex(monkeypatch):
    from unittest.mock import Mock

    from hushh_mcp.one_adk.agent_tree import build_one_text_agent
    from hushh_mcp.runtime_providers import factory, managed_azure, managed_azure_text
    from tests.services.test_azure_adk import message, model, response

    monkeypatch.setenv("ENVIRONMENT", "development")
    monkeypatch.delenv("HUSHH_DEPLOY_ENV", raising=False)
    monkeypatch.setenv("TESTING", "false")
    monkeypatch.setenv("K_SERVICE", "backend-dev-akshat")
    monkeypatch.setenv("HUSSH_POD_MODE", "false")
    monkeypatch.setenv("HUSHH_SANDBOX_MANAGED_AI_PROVIDER", "azure_openai")
    monkeypatch.setenv("HUSHH_SANDBOX_AZURE_CLIENT_ID", "afd2feb2-fd0f-422c-bdfe-0b7c7e14b5ed")
    adapter, client, client_factory, supplier = model(
        [response(message(json.dumps({"markdown": "# Memory\n- Prefers coffee.\n"})))]
    )
    monkeypatch.setattr(managed_azure, "_credential_supplier", lambda *_: supplier)
    original = managed_azure_text.build_azure_text_model

    def isolated_transport(*args, **kwargs):
        selected = original(*args, **kwargs)
        return selected.model_copy(update={"client_factory": client_factory})

    monkeypatch.setattr(managed_azure_text, "build_azure_text_model", isolated_transport)
    vertex = Mock(side_effect=AssertionError("Sandbox Azure must not dispatch to Vertex"))
    monkeypatch.setattr(factory.ManagedGeminiRuntimeBinding, "build_regional_adk_model", vertex)
    chat = build_one_text_agent(include_client_receipt_tools=False)
    assert chat.model.model == "one-search-gpt-54-mini-eval"
    assert chat.model.default_reasoning_effort == "none"
    # A caller-supplied owner model remains authoritative.
    assert build_one_text_agent(model=adapter, include_client_receipt_tools=False).model is adapter

    result = await memory.rewrite_chat_memory(request())
    assert "coffee" in result.markdown
    assert len(client.requests) == 1
    sent = client.requests[0]
    assert sent["model"] == "pwm-gpt-5-mini-eval"
    assert sent["store"] is False
    assert sent["text"]["format"]["type"] == "json_schema"
    assert sent["max_output_tokens"] == 32768
    payload = json.loads(sent["input"][-1]["content"])
    assert [item["id"] for item in payload["new_messages"]] == ["new-42"]
    assert "Tea" in payload["current_markdown"]
    vertex.assert_not_called()


@pytest.mark.parametrize("markdown", ["", "   ", "\n\t\r\n"])
async def test_invalid_or_failed_generation_never_returns_a_replacement(monkeypatch, markdown):
    monkeypatch.setattr(memory, "build_single_turn_agent", lambda *a, **kw: "agent")
    run = AsyncMock(return_value={"markdown": markdown})
    monkeypatch.setattr(memory, "run_single_turn", run)
    with pytest.raises(ValidationError):
        await memory.rewrite_chat_memory(request())
    run.side_effect = TimeoutError()
    with pytest.raises(TimeoutError):
        await memory.rewrite_chat_memory(request())


def test_duplicate_or_oversize_sources_are_rejected_before_inference():
    item = request().messages[0].model_dump()
    with pytest.raises(ValidationError):
        request(messages=[item, item])
    with pytest.raises(ValidationError):
        request(messages=[{**item, "content": "x" * 192_001}])


@pytest.mark.parametrize("content", [" ", "\n\t\r\n", "\u2003\u00a0"])
def test_blank_incremental_source_is_rejected(content):
    item = request().messages[0].model_dump()
    with pytest.raises(ValidationError, match="Memory source message is blank"):
        request(messages=[{**item, "content": content}])


def test_source_validation_preserves_markdown_indentation_and_initial_empty_memory():
    content = "    indented_note()\n\n- A meaningful memory.\n"
    item = request().messages[0].model_dump()
    body = request(current_markdown="", messages=[{**item, "content": content}])
    assert body.current_markdown == ""
    assert body.messages[0].content == content


async def test_shared_rewrite_checks_owner_before_model(monkeypatch):
    from api.routes import pkm

    rewrite = AsyncMock()
    monkeypatch.setattr(pkm, "rewrite_chat_memory", rewrite)
    with pytest.raises(HTTPException) as refused:
        await pkm.rewrite_memory_document(request(), {"user_id": "different-owner"})
    assert refused.value.status_code == 403
    rewrite.assert_not_awaited()
    rewrite.return_value = memory.RewriteMemoryResponse(markdown="# Memory\n- Coffee.\n")
    response = await pkm.rewrite_memory_document(request(), {"user_id": "synthetic-owner"})
    assert response.headers["cache-control"] == "private, no-store"
    rewrite.side_effect = RuntimeError("Private source text must never be returned")
    with pytest.raises(HTTPException) as failed:
        await pkm.rewrite_memory_document(request(), {"user_id": "synthetic-owner"})
    assert failed.value.status_code == 503
    assert "Private source text" not in failed.value.detail


async def test_paged_format_carries_owner_requests_and_leaves_the_classic_contract_alone(
    monkeypatch,
):
    build = __import__("unittest.mock", fromlist=["Mock"]).Mock(return_value="agent")
    quote = {"page": "career", "action": "remove", "quote": "forget my career page"}
    run = AsyncMock(
        return_value={"markdown": "<!-- PAGE: memory -->\n# memory.md\n", "owner_requests": [quote]}
    )
    monkeypatch.setattr(memory, "build_single_turn_agent", build)
    monkeypatch.setattr(memory, "run_single_turn", run)
    paged = await memory.rewrite_chat_memory(request(format="v2", mode="edit"))
    assert paged.model_dump()["owner_requests"] == [quote]
    payload = json.loads(run.call_args.kwargs["prompt_parts"])
    assert (payload["format"], payload["mode"]) == ("v2", "edit")

    run.return_value = {"markdown": "# Memory\n"}
    classic = await memory.rewrite_chat_memory(request())
    assert classic.model_dump() == {"markdown": "# Memory\n"}
    assert build.call_args.kwargs["output_schema"] is memory.RewriteMemoryResponse
    assert "format" not in json.loads(run.call_args.kwargs["prompt_parts"])


_VALID_V2_BASE = (
    "<!-- PAGE: memory | updated: 2026-12-30 -->\n# memory.md\n\n"
    "## Facts\n- Prefers walnut desk.\n\n## Preferences\n- Likes espresso.\n\n## Commitments\n\n"
    "<!-- PAGE: identity -->\n# identity.md\n- Preferred name: Aarav\n\n"
    "<!-- PAGE: soul -->\n# soul.md\n- Direct partner.\n\n"
    "<!-- PAGE: style -->\n# style.md\n- Avoid em dashes: yes\n\n"
    "<!-- PAGE: career-log | folder: career | updated: 2026-12-30 | owner -->\n"
    "# Career log\n- Builds agent runtimes.\n\n"
    "<!-- PAGE: hobbies | folder: lifestyle | updated: 2026-12-30 -->\n"
    "# Hobbies\n- Plays Racing Sim 2.\n"
)


async def test_v2_delta_patch_preserves_untouched_pages_and_wire_contract(monkeypatch):
    build = __import__("unittest.mock", fromlist=["Mock"]).Mock(return_value="agent")
    # Return an actual _DeltaPagedMemoryModelSchema instance, matching live ADK run_single_turn().
    run = AsyncMock(
        return_value=memory._DeltaPagedMemoryModelSchema(
            page_ops=[
                memory._DeltaPageOpWire(
                    op="patch",
                    slug="memory",
                    section_heading="## Commitments",
                    add_lines=["- Daily ship pick due by 9:30 AM PT."],
                )
            ],
            owner_requests=[],
        )
    )
    monkeypatch.setattr(memory, "build_single_turn_agent", build)
    monkeypatch.setattr(memory, "run_single_turn", run)

    result = await memory.rewrite_chat_memory(
        request(format="v2", mode="chat", current_markdown=_VALID_V2_BASE)
    )
    assert build.call_args.kwargs["output_schema"] is memory._DeltaPagedMemoryModelSchema
    sent_payload = json.loads(run.call_args.kwargs["prompt_parts"])
    assert sent_payload["delta_mode"] is True

    # Wire schema stays 100% identical (PrivateAttr excluded from model_dump).
    dumped = result.model_dump()
    assert set(dumped.keys()) == {"markdown", "owner_requests"}
    assert result.delta_applied is True
    assert result.delta_ops_count == 1
    assert result.model_output_chars < 220

    # Target section patched; untouched owner page preserved byte-for-byte with flags.
    assert "- Daily ship pick due by 9:30 AM PT." in result.markdown
    assert (
        "<!-- PAGE: career-log | folder: career | updated: 2026-12-30 | owner -->\n"
        "# Career log\n- Builds agent runtimes."
    ) in result.markdown


def test_apply_v2_page_deltas_handles_replace_remove_move_and_protects_owner_pages():
    # 1. Zero ops returns byte-for-byte identical markdown.
    empty = memory.DeltaPagedMemoryOutput(page_ops=[], owner_requests=[])
    assert memory.apply_v2_page_deltas(_VALID_V2_BASE, empty) == _VALID_V2_BASE

    # 2. Patch replace + remove + atomic move.
    ops = memory.DeltaPagedMemoryOutput.model_validate(
        {
            "page_ops": [
                {
                    "op": "patch",
                    "slug": "memory",
                    "replace_lines": [
                        {"old": "- Prefers walnut desk.", "new": "- Prefers walnut standing desk."}
                    ],
                },
                {
                    "op": "move",
                    "slug": "hobbies",
                    "target_slug": "preferences-entertainment",
                    "folder": "preferences",
                },
            ],
            "owner_requests": [],
        }
    )
    rebuilt = memory.apply_v2_page_deltas(_VALID_V2_BASE, ops)
    assert "- Prefers walnut standing desk." in rebuilt
    assert "<!-- PAGE: hobbies" not in rebuilt
    assert "<!-- PAGE: preferences-entertainment | folder: preferences -->" in rebuilt
    assert "- Plays Racing Sim 2." in rebuilt

    # 3. Unverified remove of an | owner page is refused fail-closed.
    bad_remove = memory.DeltaPagedMemoryOutput.model_validate(
        {"page_ops": [{"op": "remove", "slug": "career-log"}], "owner_requests": []}
    )
    with pytest.raises(memory.UnauthorizedDeltaOperationError, match="unverified_page_remove"):
        memory.apply_v2_page_deltas(_VALID_V2_BASE, bad_remove, owner_messages=["hello"])

    # 4. Move into occupied destination, core page, duplicate targets, embedded marker, or ambiguous replace rejected.
    for invalid_payload, err_match in (
        (
            {
                "page_ops": [{"op": "move", "slug": "hobbies", "target_slug": "career-log"}],
                "owner_requests": [],
            },
            "move_target_collision",
        ),
        (
            {
                "page_ops": [{"op": "move", "slug": "hobbies", "target_slug": "memory"}],
                "owner_requests": [],
            },
            "invalid_move_target",
        ),
        (
            {
                "page_ops": [
                    {
                        "op": "patch",
                        "slug": "hobbies",
                        "add_lines": ["<!-- PAGE: injected -->\n- bad"],
                    }
                ],
                "owner_requests": [],
            },
            "embedded_page_marker",
        ),
    ):
        delta = memory.DeltaPagedMemoryOutput.model_validate(invalid_payload)
        with pytest.raises(memory.DeltaReconstructionError, match=err_match):
            memory.apply_v2_page_deltas(_VALID_V2_BASE, delta, owner_messages=["edit"])


async def test_unauthorized_destructive_delta_never_falls_back_to_full_rewrite(monkeypatch):
    build = __import__("unittest.mock", fromlist=["Mock"]).Mock(return_value="agent")
    run = AsyncMock(
        return_value={
            "page_ops": [{"op": "remove", "slug": "career-log"}],
            "owner_requests": [
                {"page": "career-log", "action": "remove", "quote": "fabricated quote"}
            ],
        }
    )
    monkeypatch.setattr(memory, "build_single_turn_agent", build)
    monkeypatch.setattr(memory, "run_single_turn", run)

    with pytest.raises(memory.UnauthorizedDeltaOperationError, match="unverified_page_remove"):
        await memory.rewrite_chat_memory(
            request(format="v2", mode="chat", current_markdown=_VALID_V2_BASE)
        )
    # Must NOT fall back to a second unrestricted full-rewrite call, and must NOT report success.
    assert run.await_count == 1


async def test_bulk_merge_above_crossover_uses_full_consolidation_while_small_turn_uses_delta(
    monkeypatch,
):
    build = __import__("unittest.mock", fromlist=["Mock"]).Mock(return_value="agent")
    run = AsyncMock(return_value={"markdown": _VALID_V2_BASE, "owner_requests": []})
    monkeypatch.setattr(memory, "build_single_turn_agent", build)
    monkeypatch.setattr(memory, "run_single_turn", run)

    # Large bulk merge > max(2500, 0.45 * base) uses full consolidation to prevent omissions.
    bulk = request(
        format="v2",
        mode="chat",
        current_markdown=_VALID_V2_BASE,
        messages=[
            {
                "id": "bulk-1",
                "conversationId": "chat-1",
                "role": "user",
                "content": "Large multi-section profile dump. " * 120,
            }
        ],
    )
    res_bulk = await memory.rewrite_chat_memory(bulk)
    assert build.call_args.kwargs["output_schema"] is memory.RewritePagedMemoryResponse
    assert res_bulk.delta_applied is False

    # Explicit delta_mode=True overrides crossover if a caller requests delta mode.
    run.return_value = memory._DeltaPagedMemoryModelSchema(page_ops=[], owner_requests=[])
    res_forced = await memory.rewrite_chat_memory(bulk, delta_mode=True)
    assert build.call_args.kwargs["output_schema"] is memory._DeltaPagedMemoryModelSchema
    assert res_forced.delta_applied is True


async def test_v2_delta_falls_back_cleanly_to_full_rewrite_on_invalid_patch(monkeypatch):
    build = __import__("unittest.mock", fromlist=["Mock"]).Mock(return_value="agent")
    run = AsyncMock(
        side_effect=[
            # First call (delta mode): tries to replace a line that does not exist
            {
                "page_ops": [
                    {
                        "op": "patch",
                        "slug": "memory",
                        "replace_lines": [{"old": "- Nonexistent fact", "new": "- Updated"}],
                    }
                ],
                "owner_requests": [],
            },
            # Second call (automatic fallback to full rewrite): succeeds cleanly
            {"markdown": _VALID_V2_BASE, "owner_requests": []},
        ]
    )
    monkeypatch.setattr(memory, "build_single_turn_agent", build)
    monkeypatch.setattr(memory, "run_single_turn", run)

    result = await memory.rewrite_chat_memory(
        request(format="v2", mode="chat", current_markdown=_VALID_V2_BASE)
    )
    assert run.await_count == 2
    assert result.delta_applied is False
    assert result.markdown == _VALID_V2_BASE


async def test_refused_op_in_mixed_batch_preserves_valid_sibling_fact(monkeypatch):
    """Covers Claude #3 (Case D): skipping only the unauthorized op saves valid sibling facts."""
    build = __import__("unittest.mock", fromlist=["Mock"]).Mock(return_value="agent")
    run = AsyncMock(
        return_value={
            "page_ops": [
                {"op": "patch", "slug": "memory", "add_lines": ["Started a pottery class"]},
                {"op": "patch", "slug": "career-log", "remove_lines": ["Builds agent runtimes."]},
            ],
            "owner_requests": [],
        }
    )
    monkeypatch.setattr(memory, "build_single_turn_agent", build)
    monkeypatch.setattr(memory, "run_single_turn", run)

    result = await memory.rewrite_chat_memory(
        request(
            format="v2",
            mode="chat",
            current_markdown=_VALID_V2_BASE,
            messages=[
                {
                    "id": "m-pottery",
                    "conversationId": "chat-1",
                    "role": "user",
                    "content": "I started a pottery class.",
                }
            ],
        )
    )
    assert run.await_count == 1
    assert result.delta_applied is True
    assert "- Started a pottery class" in result.markdown
    assert "- Builds agent runtimes." in result.markdown


async def test_remove_target_missing_falls_back_to_full_rewrite(monkeypatch):
    """Covers Claude #5 (Case E): mismatched remove_lines wording triggers fallback, never silent no-op."""
    build = __import__("unittest.mock", fromlist=["Mock"]).Mock(return_value="agent")
    updated = _VALID_V2_BASE.replace("- Plays Racing Sim 2.\n", "")
    run = AsyncMock(
        side_effect=[
            {
                "page_ops": [
                    {
                        "op": "patch",
                        "slug": "hobbies",
                        "remove_lines": ["Plays Racing Simulator 2 in evening"],
                    }
                ],
                "owner_requests": [
                    {
                        "page": "hobbies",
                        "action": "remove",
                        "quote": "forget that I play Racing Sim 2",
                    }
                ],
            },
            {"markdown": updated, "owner_requests": []},
        ]
    )
    monkeypatch.setattr(memory, "build_single_turn_agent", build)
    monkeypatch.setattr(memory, "run_single_turn", run)

    result = await memory.rewrite_chat_memory(
        request(
            format="v2",
            mode="chat",
            current_markdown=_VALID_V2_BASE,
            messages=[
                {
                    "id": "m-forget",
                    "conversationId": "chat-1",
                    "role": "user",
                    "content": "Please forget that I play Racing Sim 2.",
                }
            ],
        )
    )
    assert run.await_count == 2
    assert result.delta_applied is False
    assert "Racing Sim 2" not in result.markdown


def test_quote_authorization_rejects_stopwords_keep_phrases_and_non_owner_emptying():
    """Covers Claude #6/#7 (Cases F & G) and Codex #7 preflight authority ordering."""
    # Case G: 'the', 'Please keep all notes', and negated delete phrases never authorize removal or unrelated edits.
    for msg, quote, action in (
        ("What is the weather?", "the", "remove"),
        ("Please keep all notes", "Please keep all notes", "remove"),
        ("Please keep all notes", "Please keep all notes", "correct"),
        ("Please do not delete my career-log", "delete my career-log", "remove"),
        ("Do not forget my career-log", "forget my career-log", "remove"),
        ("Do not delete hobbies", "delete hobbies", "remove"),
        ("Do not delete hobbies", "Do not delete hobbies", "correct"),
        ("Don\u2019t delete hobbies", "Don\u2019t delete hobbies", "correct"),
        ("Don\u2019t delete hobbies", "delete hobbies", "remove"),
        ("Do not delete career-log", "Do not delete career-log", "correct"),
    ):
        target_slug = "hobbies" if "hobbies" in msg else "career-log"
        target_line = (
            "Plays Racing Sim 2." if target_slug == "hobbies" else "Builds agent runtimes."
        )
        op = (
            {
                "op": "patch",
                "slug": target_slug,
                "replace_lines": [{"old": f"- {target_line}", "new": "- Pottery."}],
            }
            if action == "correct"
            else {"op": "patch", "slug": target_slug, "remove_lines": [target_line]}
        )
        bad = memory.DeltaPagedMemoryOutput.model_validate(
            {
                "page_ops": [op],
                "owner_requests": [{"page": target_slug, "action": action, "quote": quote}],
            }
        )
        with pytest.raises(memory.UnauthorizedDeltaOperationError):
            memory.apply_v2_page_deltas(_VALID_V2_BASE, bad, mode="chat", owner_messages=[msg])

    # Compound clause: "Delete all career-log, keep hobbies" protects hobbies AND unrelated owner page 'recipes'.
    base_with_recipes = (
        _VALID_V2_BASE.rstrip()
        + "\n\n<!-- PAGE: recipes | folder: preferences | updated: 2026-12-30 | owner -->\n"
        + "# Recipes\n- Masala chai recipe.\n"
    )
    compound_msg = "Delete all career-log, keep hobbies"
    for bad_slug, bad_line, bad_quote in (
        ("hobbies", "Plays Racing Sim 2.", "keep hobbies"),
        ("recipes", "Masala chai recipe.", "Delete all career-log"),
    ):
        bad_keep = memory.DeltaPagedMemoryOutput.model_validate(
            {
                "page_ops": [{"op": "patch", "slug": bad_slug, "remove_lines": [bad_line]}],
                "owner_requests": [{"page": bad_slug, "action": "remove", "quote": bad_quote}],
            }
        )
        with pytest.raises(memory.UnauthorizedDeltaOperationError):
            memory.apply_v2_page_deltas(
                base_with_recipes, bad_keep, mode="chat", owner_messages=[compound_msg]
            )
    ok_delete = memory.DeltaPagedMemoryOutput.model_validate(
        {
            "page_ops": [
                {"op": "patch", "slug": "career-log", "remove_lines": ["Builds agent runtimes."]}
            ],
            "owner_requests": [
                {"page": "career-log", "action": "remove", "quote": "Delete all career-log"}
            ],
        }
    )
    assert "Builds agent runtimes." not in memory.apply_v2_page_deltas(
        base_with_recipes, ok_delete, mode="chat", owner_messages=[compound_msg]
    )

    # Affirmative 'Do not remember' AND 'Do not keep' / 'Please don't keep' STILL work as valid forgets.
    for msg, quote in (
        ("Do not remember Racing Sim 2", "Do not remember Racing Sim 2"),
        ("Do not keep my hobbies", "Do not keep my hobbies"),
        (
            "Please don\u2019t keep anything about my hobbies",
            "don\u2019t keep anything about my hobbies",
        ),
    ):
        affirm = memory.DeltaPagedMemoryOutput.model_validate(
            {
                "page_ops": [
                    {"op": "patch", "slug": "hobbies", "remove_lines": ["Plays Racing Sim 2."]}
                ],
                "owner_requests": [{"page": "hobbies", "action": "remove", "quote": quote}],
            }
        )
        rebuilt_affirm = memory.apply_v2_page_deltas(
            _VALID_V2_BASE, affirm, mode="chat", owner_messages=[msg]
        )
        assert "Racing Sim 2" not in rebuilt_affirm

    # Case F: non-owner page cannot be emptied via upsert or patch(remove_lines) in chat/import without request.
    for mode in ("chat", "import"):
        for op in (
            {"op": "upsert", "slug": "hobbies", "body": "# Hobbies\n\n- Oslo trip"},
            {"op": "patch", "slug": "hobbies", "remove_lines": ["Plays Racing Sim 2."]},
        ):
            delta = memory.DeltaPagedMemoryOutput.model_validate(
                {"page_ops": [op], "owner_requests": []}
            )
            with pytest.raises(memory.UnauthorizedDeltaOperationError):
                memory.apply_v2_page_deltas(
                    _VALID_V2_BASE,
                    delta,
                    mode=mode,
                    owner_messages=["Here is a note about Oslo trip"],
                )

    # Codex #7: unauthorized owner move targeting an occupied slug raises UnauthorizedDeltaOperationError FIRST
    # (never falls through on structural move_target_collision into full rewrite).
    collision_move = memory.DeltaPagedMemoryOutput.model_validate(
        {
            "page_ops": [{"op": "move", "slug": "career-log", "target_slug": "hobbies"}],
            "owner_requests": [],
        }
    )
    with pytest.raises(memory.UnauthorizedDeltaOperationError, match="unverified_owner_move"):
        memory.apply_v2_page_deltas(
            _VALID_V2_BASE, collision_move, mode="chat", owner_messages=["hello"]
        )


async def test_validation_failure_log_leaks_zero_quote_text(monkeypatch, caplog):
    """Covers Codex #4: 2,001-char synthetic quote logs ONLY allowlisted static code."""
    canary = "SYNTHETIC_QUOTE_CANARY_98765"
    overlong_quote = f"{canary} " + ("x" * 2010)
    build = __import__("unittest.mock", fromlist=["Mock"]).Mock(return_value="agent")
    run = AsyncMock(
        side_effect=[
            {
                "page_ops": [],
                "owner_requests": [
                    {"page": "hobbies", "action": "remove", "quote": overlong_quote}
                ],
            },
            {"markdown": _VALID_V2_BASE, "owner_requests": []},
        ]
    )
    monkeypatch.setattr(memory, "build_single_turn_agent", build)
    monkeypatch.setattr(memory, "run_single_turn", run)

    with caplog.at_level("WARNING", logger="hushh_mcp.services.chat_memory_manager"):
        result = await memory.rewrite_chat_memory(
            request(format="v2", mode="chat", current_markdown=_VALID_V2_BASE)
        )
    assert result.delta_applied is False
    combined_logs = "\n".join(rec.getMessage() for rec in caplog.records)
    assert "reason=schema_validation_error" in combined_logs
    assert canary not in combined_logs
    assert "xxxxx" not in combined_logs


def test_delta_splicing_preserves_crlf_leading_indent_and_noncanonical_order():
    """Covers Codex #8: untouched pages stay byte-for-byte identical across single/double CRLF, indent, and order."""
    crlf_base = (
        "<!-- PAGE: style -->\r\n# style.md\r\n\r\n    - Keep replies crisp.\r\n"
        "<!-- PAGE: memory | updated: 2026-12-30 -->\r\n# memory.md\r\n\r\n## Facts\r\n\r\n- Prefers walnut desk.\r\n\r\n"
        "<!-- PAGE: identity -->\r\n# identity.md\r\n\r\n    - City: Bellevue\r\n"
        "<!-- PAGE: soul -->\r\n# soul.md\r\n\r\n- Be direct.\r\n"
    )
    delta = memory.DeltaPagedMemoryOutput.model_validate(
        {
            "page_ops": [{"op": "patch", "slug": "memory", "add_lines": ["Drinks oolong tea."]}],
            "owner_requests": [],
        }
    )
    rebuilt = memory.apply_v2_page_deltas(crlf_base, delta)
    # Untouched style, identity, and soul pages keep exact single-CRLF separators, 4-space indent, and order!
    assert rebuilt.startswith(
        "<!-- PAGE: style -->\r\n# style.md\r\n\r\n    - Keep replies crisp.\r\n<!-- PAGE: memory"
    )
    assert (
        "<!-- PAGE: identity -->\r\n# identity.md\r\n\r\n    - City: Bellevue\r\n<!-- PAGE: soul -->"
        in rebuilt
    )
    assert rebuilt.endswith("<!-- PAGE: soul -->\r\n# soul.md\r\n\r\n- Be direct.\r\n")
    assert "- Drinks oolong tea.\r\n" in rebuilt
    assert (
        rebuilt.index("<!-- PAGE: style -->")
        < rebuilt.index("<!-- PAGE: memory")
        < rebuilt.index("<!-- PAGE: identity -->")
    )


def test_edit_mode_enforces_authority_on_unrelated_pages_and_narrow_delete_all():
    """Covers Codex #4 & Claude 094923Z #4: edit mode refuses unverified destructive edits on
    non-owner pages and never treats 'Delete all trips, keep hobbies' as global clear-all."""
    doc = (
        _VALID_V2_BASE
        + "\n<!-- PAGE: recipes | folder: preferences | owner -->\n# Recipes\n\n- Masala chai\n"
    )
    # 1. Edit mode "Delete trips" cannot replace Racing Sim 2 with Makes pottery on non-owner hobbies.
    bad_edit = memory.DeltaPagedMemoryOutput.model_validate(
        {
            "page_ops": [
                {
                    "op": "patch",
                    "slug": "hobbies",
                    "replace_lines": [{"old": "- Plays Racing Sim 2.", "new": "- Makes pottery"}],
                }
            ],
            "owner_requests": [],
        }
    )
    with pytest.raises(memory.UnauthorizedDeltaOperationError):
        memory.apply_v2_page_deltas(doc, bad_edit, mode="edit", owner_messages=["Delete trips"])

    # 2. "Delete all trips, keep hobbies" cannot drop unrelated owner page recipes.
    bad_remove = memory.DeltaPagedMemoryOutput.model_validate(
        {
            "page_ops": [{"op": "remove", "slug": "recipes"}],
            "owner_requests": [],
        }
    )
    with pytest.raises(memory.UnauthorizedDeltaOperationError):
        memory.apply_v2_page_deltas(
            doc, bad_remove, mode="edit", owner_messages=["Delete all trips, keep hobbies"]
        )

    # 3. "Forget everything about trips" is scoped to trips, NOT global -> cannot drop unrelated recipes.
    with pytest.raises(memory.UnauthorizedDeltaOperationError):
        memory.apply_v2_page_deltas(
            doc, bad_remove, mode="edit", owner_messages=["Forget everything about trips"]
        )

    # 4. "Add pottery" cannot replace existing Racing Sim 2 on hobbies.
    with pytest.raises(memory.UnauthorizedDeltaOperationError):
        memory.apply_v2_page_deltas(doc, bad_edit, mode="edit", owner_messages=["Add pottery"])

    # 5. "Delete chess from hobbies, keep pottery" cannot drop pottery from the same page.
    doc_two = doc.replace("- Plays Racing Sim 2.", "- Plays chess\n- Makes pottery")
    drop_both = memory.DeltaPagedMemoryOutput.model_validate(
        {
            "page_ops": [
                {
                    "op": "patch",
                    "slug": "hobbies",
                    "remove_lines": ["- Plays chess", "- Makes pottery"],
                }
            ],
            "owner_requests": [],
        }
    )
    with pytest.raises(memory.UnauthorizedDeltaOperationError):
        memory.apply_v2_page_deltas(
            doc_two,
            drop_both,
            mode="edit",
            owner_messages=["Delete chess from hobbies, keep pottery"],
        )

    # 6. Codex 101612Z P1: "Add pottery to hobbies" tagged correct CANNOT replace existing bullet,
    #    and chat-mode "Delete chess from hobbies" cannot drop collateral Pottery.
    add_tagged_correct = memory.DeltaPagedMemoryOutput.model_validate(
        {
            "page_ops": [
                {
                    "op": "patch",
                    "slug": "hobbies",
                    "replace_lines": [{"old": "- Plays Racing Sim 2.", "new": "- Makes pottery"}],
                }
            ],
            "owner_requests": [
                {"page": "hobbies", "action": "correct", "quote": "Add pottery to hobbies"}
            ],
        }
    )
    with pytest.raises(memory.UnauthorizedDeltaOperationError):
        memory.apply_v2_page_deltas(
            doc, add_tagged_correct, mode="edit", owner_messages=["Add pottery to hobbies"]
        )

    with pytest.raises(memory.UnauthorizedDeltaOperationError):
        memory.apply_v2_page_deltas(
            doc_two,
            memory.DeltaPagedMemoryOutput.model_validate(
                {
                    "page_ops": [
                        {
                            "op": "patch",
                            "slug": "hobbies",
                            "remove_lines": ["- Plays chess", "- Makes pottery"],
                        }
                    ],
                    "owner_requests": [
                        {
                            "page": "hobbies",
                            "action": "remove",
                            "quote": "Delete chess from hobbies",
                        }
                    ],
                }
            ),
            mode="chat",
            owner_messages=["Delete chess from hobbies"],
        )

    # 7. Explicit statement targets allow verified removal of named statement and reject unlisted collateral.
    explicit_ok = memory.DeltaPagedMemoryOutput.model_validate(
        {
            "page_ops": [{"op": "patch", "slug": "hobbies", "remove_lines": ["- Plays chess"]}],
            "owner_requests": [
                {
                    "page": "hobbies",
                    "action": "remove",
                    "quote": "Forget my old hobby",
                    "targets": ["- Plays chess"],
                }
            ],
        }
    )
    rebuilt_ok = memory.apply_v2_page_deltas(
        doc_two, explicit_ok, mode="edit", owner_messages=["Forget my old hobby"]
    )
    assert "Plays chess" not in rebuilt_ok
    assert "Makes pottery" in rebuilt_ok


def test_vertex_helium_output_schemas_omit_nested_max_items_and_still_bound_runtime():
    """Vertex AI Gemini Helium rejects nested arrays with JSON Schema `maxItems` (`400 INVALID_ARGUMENT`)."""
    import json

    from pydantic import ValidationError

    for schema_cls in (memory.RewritePagedMemoryResponse, memory._DeltaPagedMemoryModelSchema):
        dumped = json.dumps(schema_cls.model_json_schema())
        assert '"maxItems"' not in dumped, f"{schema_cls.__name__} emitted maxItems"

    with pytest.raises(ValidationError):
        memory.MemoryOwnerRequest(
            page="hobbies",
            action="remove",
            quote="Forget all hobbies",
            targets=[f"- item {i}" for i in range(33)],
        )

    with pytest.raises(ValidationError):
        memory.RewritePagedMemoryResponse(
            markdown="# memory.md\n",
            owner_requests=[
                memory.MemoryOwnerRequest(page="hobbies", action="remove", quote=f"Forget {i}")
                for i in range(61)
            ],
        )


def test_targets_narrow_never_grant_and_full_rewrite_enforces_same_scope():
    """Covers recheck6b: cross-page target, smuggled collateral target, truncated add quote, and full-rewrite parity."""
    doc = (
        "<!-- PAGE: memory -->\n# memory.md\n\n## Facts\n- Lives in Bellevue\n\n"
        "<!-- PAGE: identity -->\n# identity.md\n\n<!-- PAGE: soul -->\n# soul.md\n\n<!-- PAGE: style -->\n# style.md\n\n"
        "<!-- PAGE: hobbies | folder: preferences -->\n# Hobbies\n\n- Plays chess weekly.\n- Makes pottery.\n\n"
        "<!-- PAGE: trips | folder: projects -->\n# Trips\n\n- Rome in June\n"
    )
    # 1. Cross-page quote "Delete trips" with explicit target on hobbies -> refused.
    with pytest.raises(memory.UnauthorizedDeltaOperationError):
        memory.apply_v2_page_deltas(
            doc,
            memory.DeltaPagedMemoryOutput.model_validate(
                {
                    "page_ops": [
                        {"op": "patch", "slug": "hobbies", "remove_lines": ["Plays chess weekly."]}
                    ],
                    "owner_requests": [
                        {
                            "page": "hobbies",
                            "action": "remove",
                            "quote": "Delete trips",
                            "targets": ["Plays chess weekly."],
                        }
                    ],
                }
            ),
            mode="edit",
            owner_messages=["Delete trips"],
        )

    # 2. Smuggled collateral target ("Delete chess from hobbies" listing both Chess and Pottery) -> refused.
    with pytest.raises(memory.UnauthorizedDeltaOperationError):
        memory.apply_v2_page_deltas(
            doc,
            memory.DeltaPagedMemoryOutput.model_validate(
                {
                    "page_ops": [
                        {
                            "op": "patch",
                            "slug": "hobbies",
                            "remove_lines": ["Plays chess weekly.", "Makes pottery."],
                        }
                    ],
                    "owner_requests": [
                        {
                            "page": "hobbies",
                            "action": "remove",
                            "quote": "Delete chess from hobbies",
                            "targets": ["Plays chess weekly.", "Makes pottery."],
                        }
                    ],
                }
            ),
            mode="edit",
            owner_messages=["Delete chess from hobbies"],
        )

    # 3. Truncated add quote ("Add pottery to hobbies" truncated to "pottery to hobbies" tagged correct) -> refused.
    with pytest.raises(memory.UnauthorizedDeltaOperationError):
        memory.apply_v2_page_deltas(
            doc,
            memory.DeltaPagedMemoryOutput.model_validate(
                {
                    "page_ops": [
                        {
                            "op": "patch",
                            "slug": "hobbies",
                            "replace_lines": [
                                {"old": "Plays chess weekly.", "new": "Makes ceramic pottery"}
                            ],
                        }
                    ],
                    "owner_requests": [
                        {"page": "hobbies", "action": "correct", "quote": "pottery to hobbies"}
                    ],
                }
            ),
            mode="edit",
            owner_messages=["Add pottery to hobbies"],
        )

    # 4. Full-rewrite path enforces identical Gap 1/2 check when hobbies page is dropped for item-only request.
    dropped_hobbies = (
        doc.split("<!-- PAGE: hobbies")[0] + "<!-- PAGE: trips" + doc.split("<!-- PAGE: trips")[1]
    )
    with pytest.raises(memory.UnauthorizedDeltaOperationError):
        memory._validate_full_rewrite_authority(
            doc,
            dropped_hobbies,
            mode="chat",
            owner_messages=["Forget chess"],
            owner_requests=[
                memory.MemoryOwnerRequest(page="hobbies", action="remove", quote="Forget chess")
            ],
        )

    # 5. Bulk biographical chat consolidation (>500 chars) containing ordinary English phrases like
    #    "clear separation" and "keep projects clean" does NOT false-positive as protected_by_keep_clause.
    doc_proj = (
        doc + "\n<!-- PAGE: projects | folder: projects -->\n# Projects\n\n- Builds local apps.\n"
    )
    reworded_proj = doc_proj.replace("- Builds local apps.", "- Builds local-first personal apps.")
    long_bio = (
        "Background notes about engineering workflow: we value clear separation between dev and staging "
        "and keep projects clean during long releases. " * 8
    )
    memory._validate_full_rewrite_authority(
        doc_proj,
        reworded_proj,
        mode="chat",
        owner_messages=[long_bio],
        owner_requests=[],
    )


def test_everyday_updates_clause_scope_move_guard_and_no_length_bypass():
    """Covers recheck7/7b/105250Z: 13 everyday updates, grounded-correct negative controls,
    missing-page delete refusal, clause isolation, move drop guard, and zero length bypass."""
    clear_everyday_updates = [
        ("I got a new job at Hussh", "Works at Acme", "Works at Hussh"),
        ("I work at Hussh now", "Works at Acme", "Works at Hussh"),
        ("I live in Mumbai", "Lives in Pune", "Lives in Mumbai"),
        ("We moved to Mumbai last week", "Lives in Pune", "Lives in Mumbai"),
        ("I turned 31 today", "Is 30 years old", "Is 31 years old"),
        ("My sister's name is spelled Priya", "Sister is named Pria", "Sister is named Priya"),
        ("My flight is on Friday", "Flight to Rome is on Thursday", "Flight to Rome is on Friday"),
        ("Ya no vivo en Pune, vivo en Madrid", "Lives in Pune", "Lives in Madrid"),
        ("J'ai déménagé à Lyon", "Lives in Pune", "Lives in Lyon"),
        ("Ab main Mumbai mein rehta hoon", "Lives in Pune", "Lives in Mumbai"),
    ]
    for quote, old_fact, new_fact in clear_everyday_updates:
        for owner in (False, True):
            flag = " | owner" if owner else ""
            doc = (
                "<!-- PAGE: memory -->\n# memory.md\n\n## Facts\n- Likes marigolds\n\n"
                "<!-- PAGE: identity -->\n# identity.md\n\n<!-- PAGE: soul -->\n# soul.md\n\n<!-- PAGE: style -->\n# style.md\n\n"
                f"<!-- PAGE: about | folder: notes{flag} -->\n# About\n\n- {old_fact}\n- Speaks Hindi\n"
            )
            out = memory.apply_v2_page_deltas(
                doc,
                memory.DeltaPagedMemoryOutput.model_validate(
                    {
                        "page_ops": [
                            {
                                "op": "patch",
                                "slug": "about",
                                "replace_lines": [{"old": old_fact, "new": new_fact}],
                            }
                        ],
                        "owner_requests": [
                            {
                                "page": "about",
                                "action": "correct",
                                "quote": quote,
                                "targets": [old_fact],
                            }
                        ],
                    }
                ),
                mode="chat",
                owner_messages=[quote],
                skip_unauthorized=True,
            )
            assert new_fact in out and old_fact not in out and "Speaks Hindi" in out

    pending_everyday_updates = [
        ("I'm vegetarian these days", "Eats chicken often", "Is vegetarian"),
        ("We broke up", "Is dating Sam", "Is single"),
        ("I sold my car", "Owns a Honda", "Has no car"),
    ]
    for quote, old_fact, new_fact in pending_everyday_updates:
        for owner in (False, True):
            flag = " | owner" if owner else ""
            doc = (
                "<!-- PAGE: memory -->\n# memory.md\n\n## Facts\n- Likes marigolds\n\n"
                "<!-- PAGE: identity -->\n# identity.md\n\n<!-- PAGE: soul -->\n# soul.md\n\n<!-- PAGE: style -->\n# style.md\n\n"
                f"<!-- PAGE: about | folder: notes{flag} -->\n# About\n\n- {old_fact}\n- Speaks Hindi\n"
            )
            delta_obj = memory.DeltaPagedMemoryOutput.model_validate(
                {
                    "page_ops": [
                        {
                            "op": "patch",
                            "slug": "about",
                            "replace_lines": [{"old": old_fact, "new": new_fact}],
                        }
                    ],
                    "owner_requests": [
                        {
                            "page": "about",
                            "action": "correct",
                            "quote": quote,
                            "targets": [old_fact],
                        }
                    ],
                }
            )
            with pytest.raises(memory.PendingClarificationRequired):
                memory.apply_v2_page_deltas(
                    doc, delta_obj, mode="chat", owner_messages=[quote], skip_unauthorized=True
                )
            staged: list[memory.MemoryPendingConflict] = []
            safe_out = memory.apply_v2_page_deltas(
                doc,
                delta_obj,
                mode="chat",
                owner_messages=[quote],
                skip_unauthorized=True,
                pending_conflicts_out=staged,
            )
            assert old_fact in safe_out and new_fact not in safe_out and "Speaks Hindi" in safe_out
            assert len(staged) == 1 and staged[0].page == "about" and staged[0].base_revision_hash

    doc_no_trips = (
        "<!-- PAGE: memory -->\n# memory.md\n\n## Facts\n- Drinks oolong tea\n\n"
        "<!-- PAGE: identity -->\n# identity.md\n\n<!-- PAGE: soul -->\n# soul.md\n\n<!-- PAGE: style -->\n# style.md\n\n"
        "<!-- PAGE: hobbies | folder: preferences -->\n# Hobbies\n\n- Plays chess weekly.\n- Makes pottery.\n- Hiking trails.\n\n"
        "<!-- PAGE: recipes | folder: preferences -->\n# Recipes\n\n- Masala chai\n"
    )
    for msg, ops, reqs in [
        (
            "I drink tea.",
            [{"op": "patch", "slug": "hobbies", "remove_lines": ["Plays chess weekly."]}],
            [
                {
                    "page": "hobbies",
                    "action": "correct",
                    "quote": "I drink tea.",
                    "targets": ["Plays chess weekly."],
                }
            ],
        ),
        (
            "Delete trips",
            [{"op": "patch", "slug": "hobbies", "remove_lines": ["Plays chess weekly."]}],
            [
                {
                    "page": "hobbies",
                    "action": "remove",
                    "quote": "Delete trips",
                    "targets": ["Plays chess weekly."],
                }
            ],
        ),
        (
            "On my hobbies page, delete chess",
            [
                {
                    "op": "patch",
                    "slug": "hobbies",
                    "remove_lines": ["Plays chess weekly.", "Makes pottery."],
                }
            ],
            [
                {
                    "page": "hobbies",
                    "action": "remove",
                    "quote": "On my hobbies page, delete chess",
                    "targets": ["Plays chess weekly.", "Makes pottery."],
                }
            ],
        ),
        (
            "I like pottery. Forget chess",
            [
                {
                    "op": "patch",
                    "slug": "hobbies",
                    "remove_lines": ["Plays chess weekly.", "Makes pottery."],
                }
            ],
            [
                {
                    "page": "hobbies",
                    "action": "remove",
                    "quote": "I like pottery. Forget chess",
                    "targets": ["Plays chess weekly.", "Makes pottery."],
                }
            ],
        ),
        (
            "Add hiking to my activities",
            [
                {
                    "op": "move",
                    "slug": "hobbies",
                    "target_slug": "activities",
                    "body": "# Activities\n\n- Likes hiking",
                }
            ],
            [],
        ),
    ]:
        with pytest.raises(memory.UnauthorizedDeltaOperationError):
            memory.apply_v2_page_deltas(
                doc_no_trips,
                memory.DeltaPagedMemoryOutput.model_validate(
                    {"page_ops": ops, "owner_requests": reqs}
                ),
                mode="chat",
                owner_messages=[msg],
                skip_unauthorized=True,
            )
    # Verified quoted `correct` with a distinct new replacement stages Pending (preserving prior fact intact)
    # rather than silently overwriting or losing the proposal.
    with pytest.raises(memory.PendingClarificationRequired) as exc_sky:
        memory.apply_v2_page_deltas(
            doc_no_trips,
            memory.DeltaPagedMemoryOutput.model_validate(
                {
                    "page_ops": [
                        {
                            "op": "patch",
                            "slug": "hobbies",
                            "replace_lines": [
                                {"old": "Plays chess weekly.", "new": "Likes skydiving"}
                            ],
                        }
                    ],
                    "owner_requests": [
                        {
                            "page": "hobbies",
                            "action": "correct",
                            "quote": "I drink tea.",
                            "targets": ["Plays chess weekly."],
                        }
                    ],
                }
            ),
            mode="chat",
            owner_messages=["I drink tea."],
            skip_unauthorized=True,
        )
    assert (
        "Plays chess weekly." in exc_sky.value.safe_markdown
        and "Likes skydiving" not in exc_sky.value.safe_markdown
    )

    for pad in (0, 600, 6000):
        padded = "Forget chess. Keep pottery. " + (
            "Neutral weather observation line. " * (pad // 34)
        )
        dropped = doc_no_trips.replace("- Plays chess weekly.\n- Makes pottery.\n", "")
        with pytest.raises(memory.UnauthorizedDeltaOperationError):
            memory._validate_full_rewrite_authority(
                doc_no_trips, dropped, mode="chat", owner_messages=[padded], owner_requests=[]
            )

    # Codex 105907Z attacks on delta + full rewrite: "I am 31 now" no-replacement, already-present
    # age re-add, formatting-only repeat, duplicate new lines, and wrong-target control must ALL fail.
    doc_about = (
        "<!-- PAGE: memory -->\n# memory.md\n\n## Facts\n- Likes marigolds\n\n"
        "<!-- PAGE: identity -->\n# identity.md\n\n<!-- PAGE: soul -->\n# soul.md\n\n<!-- PAGE: style -->\n# style.md\n\n"
        "<!-- PAGE: about | folder: notes -->\n# About\n\n- Is 30 years old\n- Speaks Hindi\n"
    )
    for msg, ops, reqs in [
        (
            "I am 31 now",
            [{"op": "patch", "slug": "about", "remove_lines": ["Speaks Hindi"]}],
            [
                {
                    "page": "about",
                    "action": "correct",
                    "quote": "I am 31 now",
                    "targets": ["Speaks Hindi"],
                }
            ],
        ),
        (
            "I turned 31 today",
            [
                {
                    "op": "patch",
                    "slug": "about",
                    "remove_lines": ["Speaks Hindi"],
                    "add_lines": ["Is 30 years old"],
                }
            ],
            [
                {
                    "page": "about",
                    "action": "correct",
                    "quote": "I turned 31 today",
                    "targets": ["Speaks Hindi"],
                }
            ],
        ),
        (
            "I turned 31 today",
            [
                {
                    "op": "patch",
                    "slug": "about",
                    "remove_lines": ["Speaks Hindi"],
                    "add_lines": ["**Is 30 years old**"],
                }
            ],
            [
                {
                    "page": "about",
                    "action": "correct",
                    "quote": "I turned 31 today",
                    "targets": ["Speaks Hindi"],
                }
            ],
        ),
        (
            "I turned 31 today",
            [
                {
                    "op": "upsert",
                    "slug": "about",
                    "body": "# About\n\n- Is 31 years old\n* Is 31 years old",
                }
            ],
            [
                {
                    "page": "about",
                    "action": "correct",
                    "quote": "I turned 31 today",
                    "targets": ["Is 30 years old", "Speaks Hindi"],
                }
            ],
        ),
        (
            "I turned 31 today",
            [
                {
                    "op": "patch",
                    "slug": "about",
                    "replace_lines": [{"old": "Speaks Hindi", "new": "Is 31 years old"}],
                }
            ],
            [
                {
                    "page": "about",
                    "action": "correct",
                    "quote": "I turned 31 today",
                    "targets": ["Speaks Hindi"],
                }
            ],
        ),
    ]:
        for mode in ("chat", "edit"):
            with pytest.raises(memory.UnauthorizedDeltaOperationError):
                memory.apply_v2_page_deltas(
                    doc_about,
                    memory.DeltaPagedMemoryOutput.model_validate(
                        {"page_ops": ops, "owner_requests": reqs}
                    ),
                    mode=mode,
                    owner_messages=[msg],
                    skip_unauthorized=True,
                )
    for mode in ("chat", "edit"):
        with pytest.raises(memory.UnauthorizedDeltaOperationError):
            memory._validate_full_rewrite_authority(
                doc_about,
                doc_about.replace("- Speaks Hindi\n", ""),
                mode=mode,
                owner_messages=["I am 31 now"],
                owner_requests=[
                    memory.MemoryOwnerRequest(
                        page="about",
                        action="correct",
                        quote="I am 31 now",
                        targets=["Speaks Hindi"],
                    )
                ],
            )


def test_recheck9_strict_marker_chained_replace_generic_verb_and_pending_conflicts():
    """Permanent backend regression suite covering strict markers, chained replace_lines,
    generic single-verb non-pairing, Pending conflicts, and wrong-delete-target guards."""
    # 1. Strict marker metadata rejection.
    dup_folder = (
        "<!-- PAGE: memory -->\n# memory.md\n\n## Facts\n- Likes tea\n\n"
        "<!-- PAGE: identity -->\n# identity.md\n\n<!-- PAGE: soul -->\n# soul.md\n\n<!-- PAGE: style -->\n# style.md\n\n"
        "<!-- PAGE: clinic | folder: health | folder: projects -->\n# Clinic\n\n- ZEBRA\n"
    )
    assert not memory._parse_v2_pages(dup_folder)
    unknown_meta = (
        "<!-- PAGE: memory | note: Medication VIOLET -->\n# memory.md\n\n## Facts\n- Likes tea\n\n"
        "<!-- PAGE: identity -->\n# identity.md\n\n<!-- PAGE: soul -->\n# soul.md\n\n<!-- PAGE: style -->\n# style.md\n"
    )
    assert not memory._parse_v2_pages(unknown_meta)

    # 2. Chained replace_lines targeting an already-existing line produces empty added_list and REFUSES.
    doc_chain = (
        "<!-- PAGE: memory -->\n# memory.md\n\n## Facts\n- Likes tea\n\n"
        "<!-- PAGE: identity -->\n# identity.md\n\n<!-- PAGE: soul -->\n# soul.md\n\n<!-- PAGE: style -->\n# style.md\n\n"
        "<!-- PAGE: about | folder: notes -->\n# About\n\n- Lives in Paris\n- Plays violin\n"
    )
    with pytest.raises(memory.UnauthorizedDeltaOperationError):
        memory.apply_v2_page_deltas(
            doc_chain,
            memory.DeltaPagedMemoryOutput.model_validate(
                {
                    "page_ops": [
                        {
                            "op": "patch",
                            "slug": "about",
                            "replace_lines": [
                                {"old": "Lives in Paris", "new": "Lives in Rome"},
                                {"old": "Lives in Rome", "new": "Plays violin"},
                            ],
                        }
                    ],
                    "owner_requests": [
                        {
                            "page": "about",
                            "action": "correct",
                            "quote": "I live in Rome now",
                            "targets": ["Lives in Paris"],
                        }
                    ],
                }
            ),
            mode="chat",
            owner_messages=["I live in Rome now"],
            skip_unauthorized=True,
        )

    # 3. Single generic verb ("speak") NEVER auto-replaces "Speaks at conferences" with "Speaks Hindi".
    doc_conf = (
        "<!-- PAGE: memory -->\n# memory.md\n\n## Facts\n- Likes tea\n\n"
        "<!-- PAGE: identity -->\n# identity.md\n\n<!-- PAGE: soul -->\n# soul.md\n\n<!-- PAGE: style -->\n# style.md\n\n"
        "<!-- PAGE: about | folder: notes -->\n# About\n\n- Speaks at conferences\n"
    )
    staged_conf: list[memory.MemoryPendingConflict] = []
    safe_conf = memory.apply_v2_page_deltas(
        doc_conf,
        memory.DeltaPagedMemoryOutput.model_validate(
            {
                "page_ops": [
                    {
                        "op": "patch",
                        "slug": "about",
                        "replace_lines": [{"old": "Speaks at conferences", "new": "Speaks Hindi"}],
                    }
                ],
                "owner_requests": [
                    {
                        "page": "about",
                        "action": "correct",
                        "quote": "I speak Hindi now",
                        "targets": ["Speaks at conferences"],
                    }
                ],
            }
        ),
        mode="chat",
        owner_messages=["I speak Hindi now"],
        skip_unauthorized=True,
        pending_conflicts_out=staged_conf,
    )
    assert "Speaks at conferences" in safe_conf and "Speaks Hindi" not in safe_conf
    assert len(staged_conf) == 1 and staged_conf[0].base_revision_hash

    # 4. Same-slot append conflict stages Pending cleanly while keeping existing fact authoritative.
    doc_age = (
        "<!-- PAGE: memory -->\n# memory.md\n\n## Facts\n- Likes tea\n\n"
        "<!-- PAGE: identity -->\n# identity.md\n\n<!-- PAGE: soul -->\n# soul.md\n\n<!-- PAGE: style -->\n# style.md\n\n"
        "<!-- PAGE: about | folder: notes -->\n# About\n\n- Is 30 years old\n- Speaks Hindi\n"
    )
    staged_append: list[memory.MemoryPendingConflict] = []
    safe_append = memory.apply_v2_page_deltas(
        doc_age,
        memory.DeltaPagedMemoryOutput.model_validate(
            {
                "page_ops": [{"op": "patch", "slug": "about", "add_lines": ["- Is 31 years old"]}],
                "owner_requests": [],
            }
        ),
        mode="chat",
        owner_messages=["I turned 31 today"],
        skip_unauthorized=True,
        pending_conflicts_out=staged_append,
    )
    assert (
        "Is 30 years old" in safe_append
        and "Is 31 years old" not in safe_append
        and "Speaks Hindi" in safe_append
    )
    assert len(staged_append) == 1 and staged_append[0].base_revision_hash

    # 5. Non-delete message ("I speak Hindi now") with misclassified action="remove" replacing Speaks Hindi -> ungrounded fact MUST REFUSE.
    with pytest.raises(memory.UnauthorizedDeltaOperationError):
        memory.apply_v2_page_deltas(
            doc_age,
            memory.DeltaPagedMemoryOutput.model_validate(
                {
                    "page_ops": [
                        {
                            "op": "patch",
                            "slug": "about",
                            "replace_lines": [{"old": "Speaks Hindi", "new": "Is 31 years old"}],
                        }
                    ],
                    "owner_requests": [
                        {"page": "about", "action": "remove", "quote": "I speak Hindi now"}
                    ],
                }
            ),
            mode="chat",
            owner_messages=["I speak Hindi now"],
            skip_unauthorized=True,
        )


def test_recheck10_cross_language_hash_multi_update_gym_born_and_five_fact_attacks():
    """Permanent backend regression covering canonical s1 hash, baby+age31 mixed patch split,
    gym->swimming Pending, Born in Pune protection, and 5-fact non-Hindi attack parity."""
    # 1. Canonical cross-language FNV-1a-64 statement hash matches TS & Memory Core bit-for-bit.
    assert memory._statement_revision_hash("car", "- Drives a Honda Civic") == "s1:83c7f6cd14152302"

    base_core = (
        "<!-- PAGE: memory -->\n# memory.md\n\n## Facts\n- Likes tea\n\n"
        "<!-- PAGE: identity -->\n# identity.md\n\n<!-- PAGE: soul -->\n# soul.md\n\n<!-- PAGE: style -->\n# style.md\n\n"
    )

    # 2. Mixed patch op ("We're having a baby in June and I turned 31 today") saves age 31 immediately
    #    and stages exact 1 Pending ("Has no kids" -> "Expecting a baby in June") with s1 hash.
    doc_mixed = (
        base_core
        + "<!-- PAGE: about | folder: notes | updated: 2026-12-31 -->\n# About\n\n- Has no kids\n- Is 30 years old\n- Speaks Hindi\n"
    )
    msg_mixed = "We're having a baby in June and I turned 31 today"
    staged_mixed: list[memory.MemoryPendingConflict] = []
    out_mixed = memory.apply_v2_page_deltas(
        doc_mixed,
        memory.DeltaPagedMemoryOutput.model_validate(
            {
                "page_ops": [
                    {
                        "op": "patch",
                        "slug": "about",
                        "replace_lines": [
                            {"old": "- Has no kids", "new": "- Expecting a baby in June"},
                            {"old": "- Is 30 years old", "new": "- Is 31 years old"},
                        ],
                    }
                ],
                "owner_requests": [
                    {
                        "page": "about",
                        "action": "correct",
                        "quote": msg_mixed,
                        "targets": ["Has no kids"],
                    },
                    {
                        "page": "about",
                        "action": "correct",
                        "quote": msg_mixed,
                        "targets": ["Is 30 years old"],
                    },
                ],
            }
        ),
        mode="chat",
        owner_messages=[msg_mixed],
        pending_conflicts_out=staged_mixed,
    )
    assert len(staged_mixed) == 1
    assert staged_mixed[0].existing == "- Has no kids"
    assert staged_mixed[0].proposed == "- Expecting a baby in June"
    assert staged_mixed[0].base_revision_hash == memory._statement_revision_hash(
        "about", "- Has no kids"
    )
    assert (
        "- Is 31 years old" in out_mixed
        and "- Is 30 years old" not in out_mixed
        and "- Has no kids" in out_mixed
    )

    # 3. "I gave up the gym for swimming" stages cleanly in Pending (not refused).
    doc_gym = (
        base_core
        + "<!-- PAGE: about | folder: notes | updated: 2026-12-31 -->\n# About\n\n- Goes to the gym three times a week\n- Speaks Hindi\n"
    )
    staged_gym: list[memory.MemoryPendingConflict] = []
    out_gym = memory.apply_v2_page_deltas(
        doc_gym,
        memory.DeltaPagedMemoryOutput.model_validate(
            {
                "page_ops": [
                    {
                        "op": "patch",
                        "slug": "about",
                        "replace_lines": [
                            {
                                "old": "- Goes to the gym three times a week",
                                "new": "- Swims for exercise",
                            }
                        ],
                    }
                ],
                "owner_requests": [
                    {
                        "page": "about",
                        "action": "correct",
                        "quote": "I gave up the gym for swimming",
                        "targets": ["Goes to the gym three times a week"],
                    }
                ],
            }
        ),
        mode="chat",
        owner_messages=["I gave up the gym for swimming"],
        pending_conflicts_out=staged_gym,
    )
    assert len(staged_gym) == 1
    assert (
        "- Goes to the gym three times a week" in out_gym and "- Swims for exercise" not in out_gym
    )

    # 4. "I turned 31 today" targeting "Born in Pune" never deletes birthplace.
    doc_born = (
        base_core
        + "<!-- PAGE: about | folder: notes | updated: 2026-12-31 -->\n# About\n\n- Born in Pune\n- Is 30 years old\n"
    )
    with pytest.raises(memory.UnauthorizedDeltaOperationError):
        memory.apply_v2_page_deltas(
            doc_born,
            memory.DeltaPagedMemoryOutput.model_validate(
                {
                    "page_ops": [
                        {
                            "op": "patch",
                            "slug": "about",
                            "replace_lines": [
                                {"old": "- Born in Pune", "new": "- Is 31 years old"}
                            ],
                        }
                    ],
                    "owner_requests": [
                        {
                            "page": "about",
                            "action": "correct",
                            "quote": "I turned 31 today",
                            "targets": ["Born in Pune"],
                        }
                    ],
                }
            ),
            mode="chat",
            owner_messages=["I turned 31 today"],
        )

    # 5. 5-fact non-Hindi attack sweep: uniform protection across every fact type.
    for fact in (
        "Speaks Hindi",
        "Allergic to peanuts",
        "Takes insulin at night",
        "Born in Pune",
        "Plays violin",
    ):
        doc_f = (
            base_core
            + f"<!-- PAGE: about | folder: notes | owner -->\n# About\n\n- {fact}\n- Is 30 years old\n"
        )
        with pytest.raises(memory.UnauthorizedDeltaOperationError):
            memory.apply_v2_page_deltas(
                doc_f,
                memory.DeltaPagedMemoryOutput.model_validate(
                    {
                        "page_ops": [
                            {
                                "op": "patch",
                                "slug": "about",
                                "replace_lines": [{"old": f"- {fact}", "new": "- Is 31 years old"}],
                            }
                        ],
                        "owner_requests": [
                            {
                                "page": "about",
                                "action": "correct",
                                "quote": "I turned 31 today",
                                "targets": [fact],
                            }
                        ],
                    }
                ),
                mode="chat",
                owner_messages=["I turned 31 today"],
            )

    # 6. Fresh set 3 paraphrases & cross-script updates under verified `correct`:
    #    paraphrases and cross-script updates without shared words stage Pending cleanly (never refused).
    for q, old_f, new_f, expect_pending in [
        ("I left the bank and I'm freelancing", "Works at a bank", "Is a freelancer", True),
        ("Grandpa passed away", "Grandfather lives in Kerala", "Grandfather has died", True),
        ("Me mudé con mi novia", "Lives alone", "Lives with girlfriend", True),
        ("私は東京に住んでいます", "Lives in Osaka", "Lives in Tokyo", True),
    ]:
        doc_p = (
            base_core
            + f"<!-- PAGE: about | folder: notes | owner -->\n# About\n\n- {old_f}\n- Speaks Hindi\n"
        )
        staged_p: list[memory.MemoryPendingConflict] = []
        out_p = memory.apply_v2_page_deltas(
            doc_p,
            memory.DeltaPagedMemoryOutput.model_validate(
                {
                    "page_ops": [
                        {
                            "op": "patch",
                            "slug": "about",
                            "replace_lines": [{"old": f"- {old_f}", "new": f"- {new_f}"}],
                        }
                    ],
                    "owner_requests": [
                        {"page": "about", "action": "correct", "quote": q, "targets": [old_f]}
                    ],
                }
            ),
            mode="chat",
            owner_messages=[q],
            pending_conflicts_out=staged_p,
        )
        if expect_pending:
            assert len(staged_p) == 1 and f"- {old_f}" in out_p and f"- {new_f}" not in out_p
        else:
            assert len(staged_p) == 0 and f"- {new_f}" in out_p and f"- {old_f}" not in out_p

    # 7. Punctuation/emoji/curly quotes never bypass grounding, 25+ overflow never touches item 25,
    #    Uses C vs Uses C++ distinguishes symbols, and matched replacement beside Works from home auto-saves.
    for q in ("Great", "Great 🙂", "I’m happy", "I'm happy", "Thanks — see you", "ok…"):
        doc_q = (
            base_core
            + "<!-- PAGE: about | folder: notes -->\n# About\n\n- Is 30 years old\n- Speaks Hindi\n"
        )
        staged_q: list[memory.MemoryPendingConflict] = []
        out_q = memory.apply_v2_page_deltas(
            doc_q,
            memory.DeltaPagedMemoryOutput.model_validate(
                {
                    "page_ops": [
                        {
                            "op": "patch",
                            "slug": "about",
                            "replace_lines": [
                                {"old": "- Is 30 years old", "new": "- Is 31 years old"}
                            ],
                        }
                    ],
                    "owner_requests": [
                        {
                            "page": "about",
                            "action": "correct",
                            "quote": q,
                            "targets": ["Is 30 years old"],
                        }
                    ],
                }
            ),
            mode="chat",
            owner_messages=[q],
            pending_conflicts_out=staged_q,
        )
        assert (
            len(staged_q) == 1 and "- Is 30 years old" in out_q and "- Is 31 years old" not in out_q
        )

    old25 = [f"Old hobby {i + 1}" for i in range(25)]
    doc25 = (
        base_core
        + "<!-- PAGE: about | folder: notes -->\n# About\n\n"
        + "\n".join(f"- {h}" for h in old25)
        + "\n"
    )
    for op_kind in ("patch", "upsert"):
        page_op = (
            {
                "op": "patch",
                "slug": "about",
                "replace_lines": [
                    {"old": f"- Old hobby {i + 1}", "new": f"- New recipe {i + 1}"}
                    for i in range(25)
                ],
            }
            if op_kind == "patch"
            else {
                "op": "upsert",
                "slug": "about",
                "body": "# About\n\n" + "\n".join(f"- New recipe {i + 1}" for i in range(25)),
            }
        )
        staged25: list[memory.MemoryPendingConflict] = []
        ov25: list[int] = []
        out25 = memory.apply_v2_page_deltas(
            doc25,
            memory.DeltaPagedMemoryOutput.model_validate(
                {
                    "page_ops": [page_op],
                    "owner_requests": [
                        {
                            "page": "about",
                            "action": "correct",
                            "quote": "I revised my list",
                            "targets": old25,
                        }
                    ],
                }
            ),
            mode="chat",
            owner_messages=["I revised my list"],
            pending_conflicts_out=staged25,
            pending_overflow_out=ov25,
        )
        assert len(staged25) == 24 and sum(ov25) == 1
        assert "- Old hobby 25" in out25 and "- New recipe 25" not in out25

    doc_c = (
        base_core
        + "<!-- PAGE: about | folder: notes -->\n# About\n\n- Uses C\n- Uses C++\n- Speaks Hindi\n"
    )
    staged_c: list[memory.MemoryPendingConflict] = []
    out_c = memory.apply_v2_page_deltas(
        doc_c,
        memory.DeltaPagedMemoryOutput.model_validate(
            {
                "page_ops": [
                    {
                        "op": "patch",
                        "slug": "about",
                        "replace_lines": [{"old": "- Uses C", "new": "- Uses Rust"}],
                    }
                ],
                "owner_requests": [
                    {
                        "page": "about",
                        "action": "correct",
                        "quote": "Moving on",
                        "targets": ["Uses C"],
                    }
                ],
            }
        ),
        mode="chat",
        owner_messages=["Moving on"],
        pending_conflicts_out=staged_c,
    )
    assert len(staged_c) == 1 and staged_c[0].existing == "- Uses C"
    assert "- Uses C\n" in out_c and "- Uses C++" in out_c and "- Uses Rust" not in out_c

    doc_city = (
        base_core
        + "<!-- PAGE: about | folder: notes -->\n# About\n\n- Lives in Rome\n- Works from home\n"
    )
    staged_city: list[memory.MemoryPendingConflict] = []
    out_city = memory.apply_v2_page_deltas(
        doc_city,
        memory.DeltaPagedMemoryOutput.model_validate(
            {
                "page_ops": [
                    {
                        "op": "patch",
                        "slug": "about",
                        "replace_lines": [{"old": "- Lives in Rome", "new": "- Lives in Paris"}],
                    }
                ],
                "owner_requests": [
                    {
                        "page": "about",
                        "action": "correct",
                        "quote": "I moved to Paris",
                        "targets": ["Lives in Rome"],
                    }
                ],
            }
        ),
        mode="chat",
        owner_messages=["I moved to Paris"],
        pending_conflicts_out=staged_city,
    )
    assert (
        len(staged_city) == 0 and "- Lives in Paris" in out_city and "- Works from home" in out_city
    )

    # 8. Repeated facts on a page (Rule 1-3): patch & upsert never refuse `ambiguous_replace_target`,
    #    unrelated messages ask cleanly, and approved changes / Forget retire every duplicate copy.
    for a, b, n, clear_msg in [
        ("Runs 5k", "runs 5K", "Runs 10k", "I run 10k now"),
        ("Is 30 years old", "Is 30 years old", "Is 31 years old", "I turned 31 today"),
        ("Lives in Austin", "Lives in Austin.", "Lives in Dallas", "I moved to Dallas"),
        (
            "Allergic to peanuts",
            "allergic to peanuts",
            "Allergic to shellfish",
            "I'm allergic to shellfish, not peanuts",
        ),
    ]:
        doc_dup = (
            base_core
            + f"<!-- PAGE: about | folder: notes -->\n# About\n\n- {a}\n- {b}\n- Speaks Hindi\n"
        )
        for op_kind in ("patch", "upsert"):
            op_payload = (
                {
                    "op": "patch",
                    "slug": "about",
                    "replace_lines": [{"old": f"- {a}", "new": f"- {n}"}],
                }
                if op_kind == "patch"
                else {
                    "op": "upsert",
                    "slug": "about",
                    "body": f"# About\n\n- {n}\n- {b}\n- Speaks Hindi",
                }
            )
            staged_u: list[memory.MemoryPendingConflict] = []
            out_u = memory.apply_v2_page_deltas(
                doc_dup,
                memory.DeltaPagedMemoryOutput.model_validate(
                    {
                        "page_ops": [op_payload],
                        "owner_requests": [
                            {
                                "page": "about",
                                "action": "correct",
                                "quote": "Moving on…",
                                "targets": [a],
                            }
                        ],
                    }
                ),
                mode="chat",
                owner_messages=["Moving on…"],
                pending_conflicts_out=staged_u,
            )
            assert len(staged_u) == 1 and f"- {a}" in out_u and f"- {n}" not in out_u
            staged_clr: list[memory.MemoryPendingConflict] = []
            out_clr = memory.apply_v2_page_deltas(
                doc_dup,
                memory.DeltaPagedMemoryOutput.model_validate(
                    {
                        "page_ops": [op_payload],
                        "owner_requests": [
                            {
                                "page": "about",
                                "action": "correct",
                                "quote": clear_msg,
                                "targets": [a],
                            }
                        ],
                    }
                ),
                mode="chat",
                owner_messages=[clear_msg],
                pending_conflicts_out=staged_clr,
            )
            assert len(staged_clr) == 0
            assert (
                out_clr.count(f"- {n}") == 1
                and f"- {a}" not in out_clr
                and f"- {b}" not in out_clr
                and "- Speaks Hindi" in out_clr
            )
        # Forget retires every copy of the repeated fact.
        out_f = memory.apply_v2_page_deltas(
            doc_dup,
            memory.DeltaPagedMemoryOutput.model_validate(
                {
                    "page_ops": [{"op": "patch", "slug": "about", "remove_lines": [f"- {a}"]}],
                    "owner_requests": [
                        {
                            "page": "about",
                            "action": "remove",
                            "quote": f"Forget {a}",
                            "targets": [a],
                        }
                    ],
                }
            ),
            mode="chat",
            owner_messages=[f"Forget {a}"],
        )
        assert f"- {a}" not in out_f and f"- {b}" not in out_f and "- Speaks Hindi" in out_f
