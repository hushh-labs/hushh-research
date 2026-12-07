# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Focused regression tests for silent ADK session compaction and browser PDF basename capture."""

from __future__ import annotations

import json
from dataclasses import dataclass

import pytest
from google.adk.events import Event
from google.adk.sessions import Session
from google.genai import types

from hushh_mcp.one_adk.encrypted_session_service import EncryptedAdkSessionService
from hushh_mcp.one_adk.pod_adk_session_repository import (
    PodAdkSessionPayloadTooLarge,
    PodAdkSessionRepository,
    PodAdkSessionUnavailable,
    _count_live_and_tombstone,
)
from hushh_mcp.services.chat_key import CHAT_CIPHERTEXT_LIKE
from hushh_mcp.services.pod_browser.contracts import BrowserResponse
from hushh_mcp.services.pod_browser.downloads import BrowserDownloads


@dataclass
class _StubSealed:
    ciphertext: str
    iv: str = "iv_stub"
    tag: str = "tag_stub"
    algorithm: str = "aes-256-gcm"


class _PassthroughCipher:
    def seal(self, plain: str, *, owner_id: str, aad: str) -> _StubSealed:
        _ = (owner_id, aad)
        return _StubSealed(ciphertext=f"{CHAT_CIPHERTEXT_LIKE.removesuffix('%')}{plain}")


class _BoundedRepo:
    def __init__(self, max_sealed_bytes: int) -> None:
        self.max_sealed_bytes = max_sealed_bytes


def test_encode_silently_compacts_oversized_session_in_place() -> None:
    svc = EncryptedAdkSessionService.__new__(EncryptedAdkSessionService)
    svc._cipher = _PassthroughCipher()
    svc._repository = _BoundedRepo(max_sealed_bytes=6_000)

    events = []
    for i in range(12):
        events.append(
            Event(
                id=f"ev_{i}",
                invocation_id=f"inv_{i}",
                author="model",
                content=types.Content(
                    role="model",
                    parts=[
                        types.Part(text="r" * 400, thought=True),
                        types.Part(text=f"turn-{i} " + ("x" * 700)),
                    ],
                ),
            )
        )
    session = Session(
        id="main_thread",
        app_name="one",
        user_id="owner_1",
        state={},
        events=events,
        last_update_time=1.0,
    )

    encoded = svc._encode(session)
    assert len(json.dumps(encoded).encode()) <= 6_000
    assert session.id == "main_thread"
    assert len(session.events) >= 1
    assert session.events[-1].invocation_id == "inv_11"
    assert int(session.state.get("hussh:compacted_prefix_events") or 0) > 0


def test_validate_payload_splits_payload_too_large_from_encryption_error() -> None:
    prefix = CHAT_CIPHERTEXT_LIKE.removesuffix("%")
    with pytest.raises(PodAdkSessionPayloadTooLarge, match="sealed limit"):
        PodAdkSessionRepository._validate_payload(
            {
                "ciphertext": prefix + ("a" * (1024 * 1024 + 32)),
                "iv": "iv",
                "tag": "tag",
                "algorithm": "aes-256-gcm",
            }
        )
    with pytest.raises(PodAdkSessionUnavailable, match="Owner-encrypted"):
        PodAdkSessionRepository._validate_payload(
            {
                "ciphertext": "plaintext-missing-prefix",
                "iv": "iv",
                "tag": "tag",
                "algorithm": "aes-256-gcm",
            }
        )


def test_live_and_tombstone_counts_exclude_deleted_sessions() -> None:
    entries = {
        ("one", f"del_{i}"): {"revision": 2, "deleted": True, "session_id": f"del_{i}"}
        for i in range(1200)
    }
    entries[("one", "live_1")] = {"revision": 1, "session_id": "live_1"}
    live, tombstones = _count_live_and_tombstone(entries)
    assert live == 1
    assert tombstones == 1200


def test_browser_downloads_preserves_inline_pdf_url_basename() -> None:
    downloads = BrowserDownloads()
    response = BrowserResponse(
        status=200,
        headers=(("Content-Type", "application/pdf"),),
        body=b"%PDF-1.7\nberkshire 2025 letter bytes",
    )
    ack = downloads.capture(
        response,
        source_url="https://www.berkshirehathaway.com/letters/2025ltr.pdf?download=1",
    )
    assert ack.status == 204
    assert len(downloads.offers) == 1
    assert downloads.offers[0].name == "2025ltr.pdf"
