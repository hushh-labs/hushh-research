# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Contract tests for 90-day encrypted chat staging, ADK 2.15 artifacts, and A2UI deliverables."""

from __future__ import annotations

import secrets
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
from google.genai import types as genai_types

from api.routes.one.pod_native_chat_request import NativePodChatRequest
from hushh_mcp.one_adk.chat_adk_app import build_chat_adk_app
from hushh_mcp.one_adk.morphy_a2ui import (
    ONE_A2UI_CATALOG_ID,
    build_deliverable_preview_surface,
    validate_surface_message,
)
from hushh_mcp.one_adk.multimodal_attachments import (
    STATE_CHAT_ATTACHMENTS,
    PodMultimodalAttachmentPlugin,
    validate_turn_attachments,
)
from hushh_mcp.one_adk.pod_artifact_service import PodEncryptedArtifactService
from hushh_mcp.services.pod_files.chat_staging import (
    CHAT_STAGING_PARENT_ID,
    MAX_CHAT_ATTACHMENT_BYTES,
    MAX_CHAT_ATTACHMENTS_PER_TURN,
    classify_attachment_lane,
    create_staged_attachment,
    is_staged_entry_expired,
    promote_staged_attachment,
    read_attachment_bytes,
    unpromote_staged_attachment,
    write_generated_deliverable,
)
from hushh_mcp.services.pod_files.contracts import FilesRefused
from hushh_mcp.services.pod_files.library import FilesLibrary
from hushh_mcp.services.pod_object_version import ABSENT


class _MemoryObjectStore:
    def __init__(self) -> None:
        self._objects: dict[str, tuple[bytes, str]] = {}
        self._seq = 0

    async def get(self, path: str) -> bytes | None:
        item = self._objects.get(path)
        return item[0] if item else None

    async def get_with_generation(self, path: str) -> tuple[bytes | None, str]:
        item = self._objects.get(path)
        if item is None:
            return None, ABSENT
        return item[0], item[1]

    async def put_if_generation(
        self, path: str, data: bytes, expected_generation: str
    ) -> str | None:
        current = self._objects.get(path)
        actual_gen = current[1] if current else ABSENT
        if actual_gen != expected_generation:
            return None
        self._seq += 1
        new_gen = str(self._seq)
        self._objects[path] = (data, new_gen)
        return new_gen

    async def list_page(self, prefix: str, cursor: str, limit: int) -> tuple[list[str], str]:
        clean = prefix.rstrip("/") + "/"
        keys = sorted(k for k in self._objects if k.startswith(clean))
        return keys[:limit], ""


def _make_library(owner: str = "owner_test_1") -> FilesLibrary:
    async def _allow() -> None:
        return None

    return FilesLibrary(
        owner=owner,
        key=secrets.token_bytes(32),
        store=_MemoryObjectStore(),
        check=_allow,
    )


def test_two_lane_classifier_routes_media_and_workspace_and_blocks_executables() -> None:
    assert classify_attachment_lane("image/jpeg", "receipt.jpg") == "perception"
    assert classify_attachment_lane("audio/mp4", "note.m4a") == "perception"
    assert classify_attachment_lane("application/pdf", "statement.pdf") == "perception"
    assert classify_attachment_lane("text/csv", "holdings.csv") == "workspace"
    assert classify_attachment_lane("application/octet-stream", "ledger.xlsx") == "workspace"
    assert classify_attachment_lane("text/markdown", "brief.md") == "workspace"

    with pytest.raises(FilesRefused) as exc_info:
        classify_attachment_lane("application/x-msdownload", "malware.exe")
    assert exc_info.value.status == 415


@pytest.mark.asyncio
async def test_staged_attachment_is_hidden_from_root_until_o1_promoted() -> None:
    library = _make_library()
    payload = b"%PDF-1.7\n1 0 obj << /Type /Catalog >> endobj\n"

    created = await create_staged_attachment(
        library,
        name="statement.pdf",
        mime_type="application/pdf",
        size=len(payload),
        request_id="req-pdf-0001",
        thread_id="thread-abc",
        source="device",
    )
    file_id = created["id"]
    assert created["parent"] == CHAT_STAGING_PARENT_ID
    assert created["chatStaging"]["lane"] == "perception"
    assert created["chatStaging"]["retentionDays"] == 90
    assert created["chatStaging"]["promoted"] is False

    await library.put_chunk(file_id, 0, payload)
    completed = await library.complete(file_id)
    assert completed["state"] == "ready"

    # Staged files stay out of root One Files until owner taps Save to Files.
    root_listing = await library.list_folder("root")
    assert root_listing["entries"] == []

    # Decrypted bytes read cleanly before expiry.
    meta, raw = await read_attachment_bytes(library, file_id)
    assert raw == payload
    assert meta["name"] == "statement.pdf"

    # Expiry guard fails closed past 90 days.
    assert is_staged_entry_expired(completed, now_ms=completed["chatStaging"]["expiresAt"] + 1)

    # O(1) Save to Files moves entry into root with bidirectional chat provenance and clears expiry.
    promoted = await promote_staged_attachment(
        library,
        file_id,
        target_parent="root",
        thread_id="thread-abc",
        message_id="msg-42",
    )
    assert promoted["promoted"] is True
    assert promoted["alreadyPromoted"] is False
    assert promoted["parent"] == "root"
    assert promoted["chatProvenance"]["threadId"] == "thread-abc"
    assert promoted["chatProvenance"]["messageId"] == "msg-42"
    assert promoted["chatStaging"]["expiresAt"] is None
    assert not is_staged_entry_expired(promoted, now_ms=10**15)

    # Now visible in One Files root with identical decrypted bytes.
    root_after = await library.list_folder("root")
    assert [entry["id"] for entry in root_after["entries"]] == [file_id]
    _, raw_after = await read_attachment_bytes(library, file_id)
    assert raw_after == payload

    # Repeated promote is idempotent.
    again = await promote_staged_attachment(library, file_id)
    assert again["alreadyPromoted"] is True

    # Reversible undo (unpromote) moves back to CHAT_STAGING_PARENT_ID with 90-day TTL and state=ready.
    unpromoted = await unpromote_staged_attachment(library, file_id)
    assert unpromoted["promoted"] is False
    assert unpromoted["unpromoted"] is True
    assert unpromoted["alreadyUnpromoted"] is False
    assert unpromoted["parent"] == CHAT_STAGING_PARENT_ID
    assert unpromoted["state"] == "ready"
    assert unpromoted["chatStaging"]["promoted"] is False
    assert isinstance(unpromoted["chatStaging"]["expiresAt"], int)
    assert unpromoted["chatStaging"]["retentionDays"] == 90
    assert "chatProvenance" not in unpromoted

    # Hidden from One Files root again, while chat reads continue working cleanly.
    assert (await library.list_folder("root"))["entries"] == []
    _, raw_after_unpromote = await read_attachment_bytes(library, file_id)
    assert raw_after_unpromote == payload

    # Repeated unpromote is idempotent.
    unpromoted_again = await unpromote_staged_attachment(library, file_id)
    assert unpromoted_again["alreadyUnpromoted"] is True
    assert unpromoted_again["promoted"] is False

    # Re-promoting after undo works seamlessly.
    repromoted = await promote_staged_attachment(library, file_id, target_parent="root")
    assert repromoted["promoted"] is True
    assert repromoted["alreadyPromoted"] is False
    assert [entry["id"] for entry in (await library.list_folder("root"))["entries"]] == [file_id]

    # Negative control: ordinary non-staged permanent file cannot be unpromoted.
    perm = await library.create(
        name="permanent.txt", parent="root", size=4, request_id="perm-file-0001"
    )
    await library.put_chunk(perm["id"], 0, b"data")
    await library.complete(perm["id"])
    with pytest.raises(FilesRefused) as exc_info:
        await unpromote_staged_attachment(library, perm["id"])
    assert exc_info.value.code == "CHAT_ATTACHMENT_NOT_STAGED"
    assert exc_info.value.status == 409


@pytest.mark.asyncio
async def test_write_generated_deliverable_and_validated_a2ui_preview_card() -> None:
    library = _make_library()
    csv_bytes = b"ticker,shares,value\nAAPL,10,2300\nNVDA,5,700\n"
    staged = await write_generated_deliverable(
        library,
        name="portfolio-summary.csv",
        mime_type="text/csv",
        data=csv_bytes,
        thread_id="thread-99",
        message_id="msg-99",
    )
    assert staged["state"] == "ready"
    assert staged["chatStaging"]["scope"] == "generated_deliverable"

    surface = build_deliverable_preview_surface(
        file_id=staged["id"],
        file_name=staged["name"],
        mime_type="text/csv",
        byte_size=len(csv_bytes),
        summary="2 holdings exported",
        thread_id="thread-99",
        promoted=False,
    )
    validated = validate_surface_message(surface)
    assert validated["createSurface"]["catalogId"] == ONE_A2UI_CATALOG_ID
    comps = {node["id"]: node for node in validated["createSurface"]["components"]}
    assert comps["document_tile"]["component"] == "DocumentPreviewTile"
    intents = [a["intent"] for a in comps["actions"]["actions"]]
    assert intents == [
        f"deliverable.download:{staged['id']}",
        f"deliverable.save_to_files:{staged['id']}",
    ]


@pytest.mark.asyncio
async def test_pod_encrypted_artifact_service_enforces_owner_isolation() -> None:
    svc = PodEncryptedArtifactService(owner_id="owner_a")
    part = genai_types.Part.from_bytes(data=b"hello-image", mime_type="image/png")

    version = await svc.save_artifact(
        app_name="one",
        user_id="owner_a",
        session_id="sess-1",
        filename="photo.png",
        artifact=part,
        custom_metadata={"fileId": "a" * 32},
    )
    assert version == 0
    loaded = await svc.load_artifact(
        app_name="one", user_id="owner_a", session_id="sess-1", filename="photo.png"
    )
    assert loaded is not None
    assert loaded.inline_data is not None
    assert loaded.inline_data.data == b"hello-image"
    assert await svc.list_artifact_keys(app_name="one", user_id="owner_a", session_id="sess-1") == [
        "photo.png"
    ]

    with pytest.raises(PermissionError):
        await svc.load_artifact(
            app_name="one", user_id="owner_b", session_id="sess-1", filename="photo.png"
        )


@pytest.mark.asyncio
async def test_multimodal_plugin_injects_perception_and_workspace_lanes_once(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("HUSHH_POD_WORKSPACE_ATTACHMENTS_DIR", str(tmp_path))
    img_id = "1" * 32
    csv_id = "2" * 32
    blobs = {
        img_id: ({"id": img_id, "name": "chart.png"}, b"\x89PNG\r\n\x1a\nfake"),
        csv_id: ({"id": csv_id, "name": "balances.csv"}, b"acct,usd\nchecking,1200\n"),
    }

    async def _loader(file_id: str) -> tuple[dict[str, Any], bytes]:
        return blobs[file_id]

    saved_artifacts: list[str] = []

    async def _save_artifact(*, filename: str, artifact: Any, custom_metadata: Any = None) -> int:
        saved_artifacts.append(filename)
        return 0

    plugin = PodMultimodalAttachmentPlugin(loader=_loader)
    callback_context = SimpleNamespace(
        invocation_id="inv-1",
        state={
            "hussh:user_id": "owner_a",
            "hussh:conversation_id": "thread-1",
            STATE_CHAT_ATTACHMENTS: validate_turn_attachments(
                [
                    {
                        "fileId": img_id,
                        "name": "chart.png",
                        "mimeType": "image/png",
                        "byteSize": len(blobs[img_id][1]),
                        "source": "photos",
                    },
                    {
                        "fileId": csv_id,
                        "name": "balances.csv",
                        "mimeType": "text/csv",
                        "byteSize": len(blobs[csv_id][1]),
                        "source": "device",
                    },
                ]
            ),
        },
        save_artifact=_save_artifact,
    )
    user_content = genai_types.Content(role="user", parts=[genai_types.Part(text="Analyze both.")])
    llm_request = SimpleNamespace(model="gemini-2.5-pro", contents=[user_content])

    await plugin.before_model_callback(callback_context=callback_context, llm_request=llm_request)
    # Calling again in the same invocation (e.g., after a tool call) must not duplicate parts.
    await plugin.before_model_callback(callback_context=callback_context, llm_request=llm_request)

    assert len(saved_artifacts) == 1
    assert any(
        getattr(getattr(p, "inline_data", None), "mime_type", None) == "image/png"
        for p in user_content.parts
    )
    workspace_texts = [p.text for p in user_content.parts if isinstance(p.text, str)]
    assert any(
        "Workspace Attachment Mounted" in text and "balances.csv" in text
        for text in workspace_texts
    )
    mounted_files = list(tmp_path.rglob("*balances.csv"))
    assert len(mounted_files) == 1
    assert mounted_files[0].read_bytes() == b"acct,usd\nchecking,1200\n"


def test_native_pod_chat_request_accepts_attachment_only_and_enforces_limits() -> None:
    req = NativePodChatRequest.model_validate(
        {
            "transport": "native-adk-v1",
            "threadId": "thread-1",
            "runId": "run-1",
            "attachments": [
                {
                    "fileId": "a" * 32,
                    "name": "photo.jpg",
                    "mimeType": "image/jpeg",
                    "byteSize": 2048,
                    "source": "camera",
                }
            ],
        }
    )
    assert req.message is None
    assert len(req.attachments) == 1
    assert req.attachments[0].lane == "perception"

    # Reject > 10 attachments.
    with pytest.raises(ValueError):
        validate_turn_attachments(
            [
                {
                    "fileId": f"{i:032x}",
                    "name": f"f{i}.png",
                    "mimeType": "image/png",
                    "byteSize": 100,
                }
                for i in range(MAX_CHAT_ATTACHMENTS_PER_TURN + 1)
            ]
        )

    # Reject > 100 MB combined turn payload (3 x 40 MB = 120 MB).
    with pytest.raises(ValueError):
        validate_turn_attachments(
            [
                {
                    "fileId": f"{i:032x}",
                    "name": f"big{i}.pdf",
                    "mimeType": "application/pdf",
                    "byteSize": 40 * 1024 * 1024,
                }
                for i in range(3)
            ]
        )

    # Reject single file > 50 MB.
    with pytest.raises(ValueError):
        validate_turn_attachments(
            [
                {
                    "fileId": "b" * 32,
                    "name": "huge.pdf",
                    "mimeType": "application/pdf",
                    "byteSize": MAX_CHAT_ATTACHMENT_BYTES + 1,
                }
            ]
        )


def test_build_chat_adk_app_wires_multimodal_plugin_and_optional_compaction(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from google.adk.agents import LlmAgent

    agent = LlmAgent(name="one", model="gemini-2.5-flash", instruction="Test")
    monkeypatch.setenv("HUSHH_ADK_EVENTS_COMPACTION_FORCE_TEST", "1")
    app = build_chat_adk_app(agent, app_name="one")
    assert any(isinstance(p, PodMultimodalAttachmentPlugin) for p in app.plugins)
    # Fail closed: never attach ADK's unfiltered default LlmEventSummarizer,
    # which would persist revoked consent bundles or private account turns.
    assert app.events_compaction_config is None


@pytest.mark.asyncio
async def test_hussh_core_reference_attachments_resolve_zero_upload_and_fail_closed_on_traversal(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from hushh_mcp.one_adk.core_files_tools import (
        apply_core_file_edit_proposal,
        clear_owner_core_files_state,
    )
    from hushh_mcp.one_adk.multimodal_attachments import parse_hussh_reference_uri
    from hushh_mcp.one_adk.request_secrets import consume_request_secret, store_request_secret

    monkeypatch.setenv("HUSHH_POD_WORKSPACE_ATTACHMENTS_DIR", str(tmp_path))
    clear_owner_core_files_state("owner_ref_1")
    pkm_ref = store_request_secret(
        "# Memory\n\n## Facts\n- Allergic to peanuts.\n\n## Identity (identity.md)\n\n# Identity\n- Preferred name: Maya\n",
        preserve_whitespace=True,
    )
    try:
        # 1. Fail-closed path traversal and invalid docId checks.
        for hostile in (
            "hussh://core/../memory.md",
            "hussh://core/../../etc/passwd",
            "hussh://core/memory.md?x=1",
            "hussh://core/memory.md#frag",
            "hussh://core/secrets.md",
            "hussh://core/memory",
            "hussh://core/sub/memory.md",
            "hussh://other/memory.md",
        ):
            with pytest.raises(ValueError):
                parse_hussh_reference_uri(hostile)
            with pytest.raises(ValueError):
                validate_turn_attachments([{"fileId": hostile}])

        # 2. Confirmed Pod override on soul.md + Tier 3 PKM packet on memory.md + inlineSnapshot on style.md.
        apply_core_file_edit_proposal(
            "owner_ref_1", "soul.md", "# Soul\nCustom loyal persona.", confirmed=True
        )
        descriptors = validate_turn_attachments(
            [
                {"fileId": "hussh://core/memory.md", "source": "core_files"},
                {"referenceUri": "hussh://core/soul.md"},
                {
                    "fileId": "hussh://core/style.md",
                    "inlineSnapshot": "# Style\n- Tone: Crisp executive",
                },
            ]
        )
        assert [d["fileId"] for d in descriptors] == [
            "hussh://core/memory.md",
            "hussh://core/soul.md",
            "hussh://core/style.md",
        ]
        assert "# Style" not in str(descriptors), "inlineSnapshot is stored behind request secret"

        async def _never_blob_loader(_file_id: str) -> tuple[dict[str, Any], bytes]:
            raise AssertionError("Zero-upload hussh://core/ reference must not hit blob staging")

        plugin = PodMultimodalAttachmentPlugin(loader=_never_blob_loader)
        callback_context = SimpleNamespace(
            invocation_id="inv-core-ref",
            state={
                "hussh:user_id": "owner_ref_1",
                "hussh:conversation_id": "thread-core",
                "hussh:pkm_context": pkm_ref,
                STATE_CHAT_ATTACHMENTS: descriptors,
            },
        )
        user_content = genai_types.Content(
            role="user", parts=[genai_types.Part(text="How do my core files work?")]
        )
        llm_request = SimpleNamespace(model="claude-sonnet-4-5", contents=[user_content])
        await plugin.before_model_callback(
            callback_context=callback_context, llm_request=llm_request
        )

        joined = "\n".join(p.text for p in user_content.parts if isinstance(p.text, str))
        assert "Allergic to peanuts." in joined
        assert "Custom loyal persona." in joined
        assert "Tone: Crisp executive" in joined
    finally:
        consume_request_secret(pkm_ref)
        clear_owner_core_files_state("owner_ref_1")


@pytest.mark.asyncio
async def test_hussh_wiki_reference_attachments_resolve_from_pod_wiki_and_respect_tombstones(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from hushh_mcp.one_adk.multimodal_attachments import parse_hussh_reference_uri
    from hushh_mcp.services.wiki_memory import WikiLibrary

    monkeypatch.setenv("HUSHH_POD_WORKSPACE_ATTACHMENTS_DIR", str(tmp_path))

    # 1. Fail-closed path traversal and malformed wiki pageId checks.
    for hostile in (
        "hussh://wiki/../wpg_0123456789abcdef",
        "hussh://wiki/wpg_0123456789abcdef/extra",
        "hussh://wiki/not_a_page_id",
        "hussh://wiki/wpg_UPPERCASE0123456",
    ):
        with pytest.raises(ValueError):
            parse_hussh_reference_uri(hostile)
        with pytest.raises(ValueError):
            validate_turn_attachments([{"referenceUri": hostile}])

    # 2. Seed a real encrypted WikiLibrary page + one tombstoned claim.
    async def _allow_wiki() -> None:
        return None

    wiki = WikiLibrary(
        owner="owner_wiki_1",
        key=secrets.token_bytes(32),
        store=_MemoryObjectStore(),
        check=_allow_wiki,
    )
    page_id = "wpg_0123456789abcdef"
    keep_claim = "wcl_1111111111111111"
    forgotten_claim = "wcl_2222222222222222"
    source_id = "wsr_3333333333333333"

    await wiki.register_source(
        {
            "source_id": source_id,
            "kind": "chat_turn",
            "locator": "chat:thread-wiki:turn-1",
            "content_sha256": "a" * 64,
            "observed_at": "2026-12-16",
        },
        idempotency_key="idem-src-0001",
    )
    await wiki.create_page(
        page_id=page_id,
        title="Travel Preferences",
        folder="preferences",
        status_as_of="2026-12-16",
        tldr="Aisle seats on long-haul flights.",
        body="Prefers aisle seats.\nSecret lounge code ALPHA99.",
        claims=[
            {
                "claim_id": keep_claim,
                "statement": "Prefers aisle seats.",
                "status": "active",
                "confidence": 1.0,
                "source_ids": [source_id],
                "observed_at": "2026-12-16",
            },
            {
                "claim_id": forgotten_claim,
                "statement": "Secret lounge code ALPHA99.",
                "status": "active",
                "confidence": 1.0,
                "source_ids": [source_id],
                "observed_at": "2026-12-16",
            },
        ],
        links=[],
        source_ids=[source_id],
        idempotency_key="idem-page-0001",
    )
    await wiki.put_tombstone(
        {
            "tombstone_id": "wtb_5555555555555555",
            "target_kind": "claim",
            "target_id": forgotten_claim,
            "page_id": page_id,
            "reason_code": "owner_request",
            "created_at": 1_800_000_000_000,
        },
        idempotency_key="idem-tb-0001",
    )

    req = NativePodChatRequest.model_validate(
        {
            "transport": "native-adk-v1",
            "threadId": "thread-wiki",
            "runId": "run-wiki",
            "attachments": [{"fileId": f"hussh://wiki/{page_id}", "source": "personal_wiki"}],
        }
    )
    assert req.attachments[0].lane == "workspace"

    plugin = PodMultimodalAttachmentPlugin(wiki_library=wiki)
    callback_context = SimpleNamespace(
        invocation_id="inv-wiki-ref",
        state={
            "hussh:user_id": "owner_wiki_1",
            "hussh:conversation_id": "thread-wiki",
            STATE_CHAT_ATTACHMENTS: [att.to_descriptor() for att in req.attachments],
        },
    )
    user_content = genai_types.Content(
        role="user", parts=[genai_types.Part(text="Summarize this wiki page.")]
    )
    llm_request = SimpleNamespace(model="claude-sonnet-4-5", contents=[user_content])
    await plugin.before_model_callback(callback_context=callback_context, llm_request=llm_request)

    joined = "\n".join(p.text for p in user_content.parts if isinstance(p.text, str))
    assert "Travel Preferences" in joined
    assert "Prefers aisle seats." in joined
    assert "ALPHA99" not in joined, "tombstoned claim prose must never leak into attached wiki page"
