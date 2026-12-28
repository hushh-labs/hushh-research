# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""End-to-end tests for Confidential Sandbox domain toolsets, signed owner feeds, and zero-DB pod parity."""

from __future__ import annotations

import base64
import time
import uuid
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import patch

import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey

from api.routes.one import pod_owner_feed as owner_feed_route
from hushh_mcp.agents.personal_information.agent import build_personal_information_agent
from hushh_mcp.consent import token_signing
from hushh_mcp.constants import ConsentScope
from hushh_mcp.hushh_adk.context import HushhContext
from hushh_mcp.hushh_adk.tools import hushh_tool
from hushh_mcp.hushh_adk.turn import hushh_tool_error_callback
from hushh_mcp.one_adk import (
    action_tools,
    advisor_tools,
    earnings_tools,
    files_tools,
    goal_plan_proposal,
    messages_circle_tools,
    pod_schedule_proposal,
    portfolio_context_contract,
    tasks_feed_tools,
)
from hushh_mcp.one_adk.external_read_boundary import STATE_EXECUTION_SURFACE
from hushh_mcp.one_adk.state_keys import STATE_PENDING_DIRECTIVE, STATE_USER_ID
from hushh_mcp.services import pod_data_door as door
from hushh_mcp.services import pod_owner_feed_client
from hushh_mcp.services import pod_owner_feed_envelope as envelope_mod
from hushh_mcp.services.connections_service import ConnectionsService
from hushh_mcp.services.directory_candidate_statement import (
    DIRECTORY_CANDIDATE_SQL,
    DIRECTORY_VIEWER_SELF_EXCLUSION_SQL,
    dedupe_person_entries,
)
from hushh_mcp.services.pod_files.library import FilesLibrary
from hushh_mcp.services.pod_files.storage import FilesLocalStore
from hushh_mcp.services.pod_owner_feed_client import PodOwnerFeedClient
from hushh_mcp.services.pod_owner_read_ports import OwnerFeedMarketplacePort
from hushh_mcp.services.pod_request_signing import VerifiedPod

OWNER = "owner-sandbox-uid"
POD = "ha1_sandbox_pod"
SIGNING_KID = "pods_" + "c" * 32
POD_KEY_ID = "pod-fedcba0123456789"


def _seed() -> str:
    raw = Ed25519PrivateKey.generate().private_bytes(
        serialization.Encoding.Raw, serialization.PrivateFormat.Raw, serialization.NoEncryption()
    )
    return base64.b64encode(raw).decode()


def _x25519_public_b64(key: X25519PrivateKey) -> str:
    raw = key.public_key().public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw)
    return base64.b64encode(raw).decode()


def _typed_ctx(
    owner: str = OWNER,
    *,
    surface: str = "typed_chat",
    extra_state: dict[str, Any] | None = None,
) -> SimpleNamespace:
    state: dict[str, Any] = {
        STATE_USER_ID: owner,
        STATE_EXECUTION_SURFACE: surface,
        "hussh:consent_token": "tok_owner_pod",
        "hussh:timezone": "Asia/Kolkata",
        "hussh:voice_context": {"screen": "chat", "screen_state": {}},
    }
    if extra_state:
        state.update(extra_state)
    return SimpleNamespace(user_id=owner, state=state)


class _Registry:
    def __init__(self, row: dict[str, Any]) -> None:
        self.row = row

    async def get_by_hushh_id(self, hushh_id: str) -> dict[str, Any] | None:
        return self.row if self.row["hushh_id"] == hushh_id else None

    async def get(self, user_id: str) -> dict[str, Any] | None:
        return self.row if self.row["user_id"] == user_id else None


class _SignedFeedHub:
    """Serves real Ed25519-signed, X25519-sealed owner-feed envelopes for any registered kind."""

    def __init__(self, keypair: Any, fixtures: dict[str, dict[str, Any]]) -> None:
        self._keypair = keypair
        self._fixtures = fixtures
        self.calls: list[tuple[str, str]] = []

    def get(self, path: str, *, params: dict[str, Any] | None = None) -> Any:
        del params
        kind = path.rsplit("/", 1)[-1]
        self.calls.append(("GET", kind))
        row = {
            "user_id": OWNER,
            "hushh_id": POD,
            "status": "provisioned",
            "deployment_target": "user_gcp",
            "pod_signing_key_id": SIGNING_KID,
            "pod_key_id": self._keypair.key_id,
            "pod_pubkey": _x25519_public_b64(self._keypair.private_key),
            "backend_metadata": {},
        }

        async def _verify(_req: Any, _auth: Any, *, owner_bound: bool) -> VerifiedPod:
            assert owner_bound is True
            return VerifiedPod(POD, key_id=SIGNING_KID)

        async def _reader(read_kind: str, owner_id: str, **_kwargs: Any) -> dict[str, Any]:
            assert owner_id == OWNER
            return self._fixtures[read_kind]

        import asyncio

        served = asyncio.run(
            owner_feed_route.serve_owner_feed(
                SimpleNamespace(),
                kind,
                None,
                registry=_Registry(row),
                verifier=_verify,
                reader=_reader,
            )
        )
        return SimpleNamespace(status_code=200, json=lambda: served)


@pytest.fixture
def pod_env(monkeypatch: pytest.MonkeyPatch) -> SimpleNamespace:
    monkeypatch.setenv("HUSSH_ID", POD)
    monkeypatch.setenv("PERSONAL_AGENT_ENABLED", "1")
    monkeypatch.setenv("HUSSH_POD_MODE", "1")
    monkeypatch.setenv("HUSSH_POD_KMS_KEY", "synthetic-owner-kms")
    monkeypatch.delenv("HUSSH_POD_KEY_VAULT_KEY", raising=False)
    monkeypatch.setenv("OWNER_FEED_ED25519_PRIVATE_KEY", _seed())
    monkeypatch.delenv("OWNER_FEED_ED25519_PUBLIC_KEYS", raising=False)
    token_signing.reset_caches()
    keypair = SimpleNamespace(private_key=X25519PrivateKey.generate(), key_id=POD_KEY_ID)
    yield keypair
    token_signing.reset_caches()


# ---------------------------------------------------------------------------
# 1. Eliminate ALL 7 Location Hub-DB Leaks in Private Pods
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_all_7_location_tools_use_signed_owner_feed_with_zero_hub_db_calls(
    pod_env: SimpleNamespace,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    now = datetime.now(timezone.utc)
    recent_iso = (now - timedelta(days=2)).isoformat()
    old_iso = (now - timedelta(days=20)).isoformat()
    future_iso = (now + timedelta(minutes=45)).isoformat()

    location_summary_raw = {
        "eligible": {
            "people": [
                {
                    "name": "Priya Nair",
                    "readyToReceive": True,
                    "circles": ["Trusted", "Family"],
                    "isTrusted": True,
                    "maskedPhone": "+1******44",
                    "publicKeyJwk": {"d": "PRIVATE-SCALAR-MUST-DROP"},
                }
            ],
            "circles": [{"name": "Trusted", "memberCount": 4, "kind": "custom"}],
        },
        "sharingHistory": {
            "days": 30,
            "entries": [
                {
                    "recipientLabel": "Priya Nair",
                    "status": "active",
                    "shareMode": "live",
                    "precision": "exact",
                    "createdAt": recent_iso,
                    "expiresAt": future_iso,
                    "revokedAt": None,
                    "lat": 37.7749,
                },
                {
                    "recipientLabel": "olduser@example.com",
                    "status": "expired",
                    "shareMode": "live",
                    "precision": "approx",
                    "createdAt": old_iso,
                    "expiresAt": old_iso,
                    "revokedAt": None,
                },
            ],
        },
        "checkinHistory": {
            "days": 90,
            "byPlace": {"Office": 1, "Airport": 1},
            "entries": [
                {"place": "Office", "recipientLabel": "Priya Nair", "createdAt": recent_iso},
                {"place": "Airport", "recipientLabel": "Neelesh", "createdAt": old_iso},
            ],
        },
        "lastSos": {
            "hasSosHistory": True,
            "occurredAt": recent_iso,
            "durationHours": 2.0,
            "recipients": [{"recipientLabel": "Priya Nair", "status": "expired"}],
        },
        "publicLinks": {
            "links": [
                {
                    "inviteId": "pub-link-1",
                    "status": "active",
                    "remainingMinutes": 45,
                    "remainingLabel": "45 minutes left",
                    "expiresAt": future_iso,
                    "shareUrl": "https://one.hussh.si/s/secret-bearer",
                }
            ]
        },
        "setupStatus": {
            "sharingState": "on",
            "precision": "exact",
            "consentAccepted": True,
            "osPermissionReported": "granted",
            "isPaused": False,
            "pausedUntil": None,
            "neverShareLocationHistory": False,
            "setupRequired": False,
            "available": True,
            "unavailableReason": None,
        },
        "incomingShares": {
            "activeShares": [
                {"ownerDisplayName": "Neelesh", "expiresAt": future_iso, "status": "active"}
            ],
            "expiredWindowDays": 30,
            "expiredShares": [
                {
                    "ownerDisplayName": "Priya Nair",
                    "status": "expired",
                    "createdAt": recent_iso,
                    "expiresAt": recent_iso,
                },
                {
                    "ownerDisplayName": "Old Peer",
                    "status": "expired",
                    "createdAt": old_iso,
                    "expiresAt": old_iso,
                },
            ],
        },
    }

    circle_chat_raw = {
        "circles": [
            {
                "circleId": "circle-trusted-1",
                "name": "Trusted",
                "kind": "other",
                "systemKind": "trusted",
                "role": "owner",
                "memberCount": 3,
                "members": [
                    {
                        "displayName": "Jhumma",
                        "personRef": "ref-owner",
                        "role": "owner",
                        "relationship": "self",
                        "isOwner": True,
                        "isSelf": True,
                        "publicKeyJwk": {"d": "MUST-DROP"},
                    },
                    {
                        "displayName": "Priya Nair",
                        "personRef": "ref-priya",
                        "role": "member",
                        "relationship": "connected",
                        "isOwner": False,
                        "isSelf": False,
                    },
                    {
                        "displayName": "Neelesh",
                        "personRef": "ref-neelesh",
                        "role": "member",
                        "relationship": "connected",
                        "isOwner": False,
                        "isSelf": False,
                    },
                ],
                "recentMessages": [],
            }
        ]
    }

    # Verify fail-closed projection drops sensitive fields and sanitizes emails
    projected_loc = door.project_location_summary_state(location_summary_raw)
    assert "PRIVATE-SCALAR-MUST-DROP" not in repr(projected_loc)
    assert "secret-bearer" not in repr(projected_loc)
    assert "37.7749" not in repr(projected_loc)
    assert "+1******44" not in repr(projected_loc)
    assert projected_loc["sharingHistory"]["entries"][1]["recipientLabel"] == "olduser"
    assert door.project_location_summary_state(projected_loc) == projected_loc

    # Nested untrusted objects fail closed with OwnerFeedRefused("BAD_PROJECTION")
    with pytest.raises(envelope_mod.OwnerFeedRefused, match="BAD_PROJECTION"):
        envelope_mod.sign_feed(
            kind="location_summary",
            owner_id=OWNER,
            hushh_id=POD,
            projection={
                **location_summary_raw,
                "eligible": {"people": [{"name": {"nested": "sneaky"}}], "circles": []},
            },
            issued_at_ms=int(time.time() * 1000),
        )

    hub = _SignedFeedHub(
        pod_env,
        {"location_summary": location_summary_raw, "circle_chat": circle_chat_raw},
    )
    client = PodOwnerFeedClient(hub=hub, keypair=pod_env)
    monkeypatch.setattr(pod_owner_feed_client, "owner_feed_client", lambda: client)

    # Hard tripwire: neither Hub DB Location service may EVER be instantiated in pod_mode
    def _forbid_db(*_args: Any, **_kwargs: Any) -> Any:
        raise AssertionError("Hub DB service must never be called inside a Private Pod!")

    monkeypatch.setattr(action_tools, "OneLocationAgentService", _forbid_db)
    monkeypatch.setattr(action_tools, "OneLocationCircleService", _forbid_db)

    from hushh_mcp.one_adk import mcp_turn_scope

    class _AdmittedTurn:
        vault_only = True

        async def owner_is_admitted(self, tool_context: Any) -> bool:
            return getattr(tool_context, "user_id", None) == OWNER

    monkeypatch.setattr(mcp_turn_scope, "current_mcp_turn", lambda: _AdmittedTurn())

    ctx = _typed_ctx()

    # 1. list_eligible_location_recipients
    eligible = await action_tools.list_eligible_location_recipients(ctx)
    assert eligible["status"] == "ok"
    assert eligible["peopleCount"] == 1
    assert eligible["people"][0]["name"] == "Priya Nair"
    assert eligible["people"][0]["circles"] == ["Trusted", "Family"]

    # 2. get_location_sharing_history (7d window filters out 20d entry)
    sharing = await action_tools.get_location_sharing_history(ctx, days=7)
    assert sharing["status"] == "ok"
    assert sharing["totalCount"] == 1
    assert sharing["activeCount"] == 1
    assert sharing["entries"][0]["recipientLabel"] == "Priya Nair"

    # 3. get_location_checkin_history (7d window filters out 20d Airport check-in)
    checkins = await action_tools.get_location_checkin_history(ctx, days=7)
    assert checkins["status"] == "ok"
    assert checkins["totalCount"] == 1
    assert checkins["byPlace"] == {"Office": 1}

    # 4. get_last_sos_summary
    sos = await action_tools.get_last_sos_summary(ctx)
    assert sos["status"] == "ok"
    assert sos["hasSosHistory"] is True
    assert sos["recipientCount"] == 1
    assert sos["allEnded"] is True

    # 5. list_my_public_location_links
    links = await action_tools.list_my_public_location_links(ctx)
    assert links["status"] == "ok"
    assert links["activeCount"] == 1
    assert links["links"][0]["inviteId"] == "pub-link-1"
    assert "left" in links["links"][0]["remainingLabel"]

    # 6. get_location_setup_status
    setup = await action_tools.get_location_setup_status(ctx)
    assert setup["status"] == "ok"
    assert setup["available"] is True
    assert setup["sharingState"] == "on"

    # 7. list_location_shared_with_me(include_expired=True)
    incoming = await action_tools.list_location_shared_with_me(ctx, include_expired=True, days=7)
    assert incoming["status"] == "ok"
    assert incoming["activeCount"] == 1
    assert incoming["expiredCount"] == 1
    assert incoming["expiredShares"][0]["ownerDisplayName"] == "Priya Nair"

    # Bonus: get_location_circle_members also reads signed circle_chat feed with zero DB calls
    roster = await action_tools.get_location_circle_members("Trusted", ctx)
    assert roster["status"] == "ok"
    assert [m["displayName"] for m in roster["members"]] == ["Jhumma", "Priya Nair", "Neelesh"]

    # When owner feed client is unavailable, tools return clean plain-English unavailable status
    monkeypatch.setattr(pod_owner_feed_client, "owner_feed_client", lambda: None)
    degraded = await action_tools.get_location_setup_status(ctx)
    assert degraded["status"] == "unavailable"
    assert degraded["code"] == "LOCATION_FEED_UNAVAILABLE"
    assert "Location setup status" in degraded["message"]


# ---------------------------------------------------------------------------
# 2. Direct Messages & Circle Chat Full E2E Toolset
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_messages_and_circle_toolset_e2e_signed_feeds_and_proposals(
    pod_env: SimpleNamespace,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    toolset = messages_circle_tools.MessagesAndCircleToolset()
    assert toolset.declared_names == (
        "list_recent_messages",
        "read_message_thread",
        "list_circle_messages",
        "list_circle_members",
        "propose_send_message",
        "propose_send_circle_message",
    )

    monkeypatch.setattr(messages_circle_tools, "pod_mode", lambda: False)
    assert await toolset.get_tools() == []
    monkeypatch.setattr(messages_circle_tools, "pod_mode", lambda: True)
    assert (
        len(await toolset.get_tools(SimpleNamespace(state={STATE_EXECUTION_SURFACE: "typed_chat"})))
        == 6
    )
    assert (
        await toolset.get_tools(SimpleNamespace(state={STATE_EXECUTION_SURFACE: "scheduled_task"}))
        == []
    )

    messages_raw = {
        "unreadCount": 2,
        "conversations": [
            {
                "conversationId": "conv-priya-01",
                "peerPersonRef": "pref-priya",
                "peerDisplayName": "Priya Nair",
                "canSend": True,
                "unreadCount": 2,
                "lastMessageAt": "2026-12-12T12:00:00Z",
                "latestMessage": {
                    "id": "m-2",
                    "senderRole": "peer",
                    "senderName": "Priya Nair",
                    "preview": "Are we still on for 5 PM?",
                    "createdAt": "2026-12-12T12:00:00Z",
                    "isRead": False,
                    "content_ciphertext": "SECRET-CIPHERTEXT-DROP",
                },
                "recentMessages": [
                    {
                        "id": "m-1",
                        "senderRole": "me",
                        "senderName": "You",
                        "content": "Let us meet after the demo.",
                        "createdAt": "2026-12-12T11:30:00Z",
                        "isRead": True,
                    },
                    {
                        "id": "m-2",
                        "senderRole": "peer",
                        "senderName": "Priya Nair",
                        "content": "Are we still on for 5 PM?",
                        "createdAt": "2026-12-12T12:00:00Z",
                        "isRead": False,
                        "content_iv": "SECRET-IV-DROP",
                    },
                ],
            }
        ],
    }

    circle_chat_raw = {
        "circles": [
            {
                "circleId": "circle-trusted",
                "name": "Trusted",
                "kind": "other",
                "isSystem": True,
                "systemKind": "trusted",
                "role": "owner",
                "memberCount": 3,
                "unreadCount": 0,
                "latestSequence": 0,
                "muted": False,
                "members": [
                    {
                        "displayName": "Jhumma",
                        "personRef": "pref-self",
                        "role": "owner",
                        "relationship": "self",
                        "isOwner": True,
                        "isSelf": True,
                    },
                    {
                        "displayName": "Priya Nair",
                        "personRef": "pref-priya",
                        "role": "member",
                        "relationship": "connected",
                        "isOwner": False,
                        "isSelf": False,
                    },
                    {
                        "displayName": "Sharu Khan",
                        "personRef": "pref-sharu",
                        "role": "member",
                        "relationship": "connected",
                        "isOwner": False,
                        "isSelf": False,
                    },
                ],
                "recentMessages": [],
            },
            {
                "circleId": "circle-family",
                "name": "Family",
                "kind": "family",
                "isSystem": False,
                "systemKind": None,
                "role": "owner",
                "memberCount": 3,
                "unreadCount": 1,
                "latestSequence": 7,
                "muted": False,
                "members": [
                    {
                        "displayName": "Jhumma",
                        "personRef": "pref-self",
                        "role": "owner",
                        "relationship": "self",
                        "isOwner": True,
                        "isSelf": True,
                    },
                    {
                        "displayName": "Priya Nair",
                        "personRef": "pref-priya",
                        "role": "member",
                        "relationship": "connected",
                        "isOwner": False,
                        "isSelf": False,
                    },
                    {
                        "displayName": "Sharu Khan",
                        "personRef": "pref-sharu",
                        "role": "member",
                        "relationship": "connected",
                        "isOwner": False,
                        "isSelf": False,
                    },
                ],
                "recentMessages": [
                    {
                        "id": "cm-7",
                        "sequence": 7,
                        "senderName": "Priya Nair",
                        "createdAt": "2026-12-12T11:45:00Z",
                        "deleted": False,
                        "encrypted": True,
                        "content": None,
                        "ciphertext": "E2EE-BLOB-MUST-DROP",
                    }
                ],
            },
        ]
    }

    # Projection drops ciphertext/iv blobs
    assert "SECRET-CIPHERTEXT-DROP" not in repr(door.project_messages_state(messages_raw))
    assert "E2EE-BLOB-MUST-DROP" not in repr(door.project_circle_chat_state(circle_chat_raw))

    hub = _SignedFeedHub(pod_env, {"messages": messages_raw, "circle_chat": circle_chat_raw})
    client = PodOwnerFeedClient(hub=hub, keypair=pod_env)
    monkeypatch.setattr(pod_owner_feed_client, "owner_feed_client", lambda: client)

    ctx = _typed_ctx()

    recent = await messages_circle_tools.list_recent_messages(ctx, limit=10)
    assert recent["status"] == "ok"
    assert recent["unread_count"] == 2
    assert recent["threads"][0]["person_name"] == "Priya Nair"

    thread = await messages_circle_tools.read_message_thread("Priya", ctx)
    assert thread["status"] == "ok"
    assert thread["conversation_id"] == "conv-priya-01"
    assert len(thread["messages"]) == 2
    assert thread["messages"][-1]["content"] == "Are we still on for 5 PM?"

    # Trusted circle roster explicitly names ALL members (not only the owner!)
    members = await messages_circle_tools.list_circle_members(ctx, circle_name="Trusted")
    assert members["status"] == "ok"
    assert members["member_count"] == 3
    assert members["member_names"] == ["Jhumma", "Priya Nair", "Sharu Khan"]
    assert members["other_member_names"] == ["Priya Nair", "Sharu Khan"]

    # System Trusted circle is excluded from group-chat listings; ordinary circles remain visible
    trusted_chat = await messages_circle_tools.list_circle_messages(ctx, circle_name="Trusted")
    assert trusted_chat["status"] == "not_found"

    circle_msgs = await messages_circle_tools.list_circle_messages(ctx, circle_name="Family")
    assert circle_msgs["status"] == "ok"
    assert circle_msgs["count"] == 1
    assert circle_msgs["messages"][0]["senderName"] == "Priya Nair"
    assert "end-to-end encrypted" in (circle_msgs["encryption_note"] or "")

    # Outbound DM proposal is strictly confirmation-gated and never asks for an email
    dm_prop = await messages_circle_tools.propose_send_message(
        "Priya Nair", "Yes, 5 PM works great!", ctx
    )
    assert dm_prop["status"] == "confirmation_required"
    assert dm_prop["channel"] == "one_direct_message"
    assert dm_prop["email_required"] is False
    assert dm_prop["sent"] is False
    assert dm_prop["conversation_id"] == "conv-priya-01"
    assert dm_prop["recipient_person_ref"] == "pref-priya"
    assert f"{STATE_PENDING_DIRECTIVE}:dm_send" in ctx.state
    directive = ctx.state[f"{STATE_PENDING_DIRECTIVE}:dm_send"]["payload"]
    assert directive["recipientPersonRef"] == "pref-priya"
    assert directive["body"] == "Yes, 5 PM works great!"
    assert str(uuid.UUID(directive["clientMessageId"])) == directive["clientMessageId"]

    # Outbound Circle Chat proposal is strictly confirmation-gated
    circle_prop = await messages_circle_tools.propose_send_circle_message(
        "Family", "Landed safely at the airport!", ctx
    )
    assert circle_prop["status"] == "confirmation_required"
    assert circle_prop["channel"] == "one_circle_chat"
    assert circle_prop["circle_id"] == "circle-family"
    assert circle_prop["recipient_names"] == ["Priya Nair", "Sharu Khan"]
    assert circle_prop["sent"] is False
    assert f"{STATE_PENDING_DIRECTIVE}:circle_chat_send" in ctx.state


@pytest.mark.asyncio
async def test_dm_memory_share_only_offers_exact_current_items_for_owner_selection(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from hushh_mcp.one_adk.external_read_boundary import after_external_read_tool
    from hushh_mcp.services import pod_memory_document, pod_memory_service

    first, second = "I like tea.", "I speak Hindi."
    pending = "Unconfirmed detail"
    private = "Never selected"
    document = pod_memory_document.MemoryDocument(
        markdown=f"<!-- PAGE: memory -->\n- {first}\n- {second}\n- {pending}\n- {private}",
        updated_at="2026-12-01",
        pending_facts=(pending,),
    )
    fence = pod_memory_document.MemoryDeletionFence(POD, OWNER, has_document=True)

    async def read(log: object, *, hushh_id: str, owner_user_id: str):
        assert (log, hushh_id, owner_user_id) == ("owner-log", POD, OWNER)
        return document

    async def messages(owner: str) -> dict[str, Any]:
        assert owner == OWNER
        return {
            "conversations": [
                {
                    "conversationId": "thread-1",
                    "peerDisplayName": "Alex Smith",
                    "peerPersonRef": "person-1",
                    "canSend": True,
                }
            ]
        }

    async def circles(owner: str) -> dict[str, Any]:
        assert owner == OWNER
        return {"circles": []}

    monkeypatch.setenv("HUSSH_ID", POD)
    monkeypatch.setattr(pod_memory_service, "_resolve_log", lambda: "owner-log")
    monkeypatch.setattr(pod_memory_document, "read_memory_document", read)
    monkeypatch.setattr(pod_memory_document, "get_cached_deletion_fence", lambda **kw: fence)
    monkeypatch.setattr(messages_circle_tools, "_load_messages_state", messages)
    monkeypatch.setattr(messages_circle_tools, "_load_circle_chat_state", circles)
    ctx = _typed_ctx(extra_state={"temp:one_verified_approvals": ["direct_messages"]})
    ctx.invocation_id = "turn-1"
    key = f"{STATE_PENDING_DIRECTIVE}:dm_send"
    direct = messages_circle_tools.propose_send_message
    ordinary = await direct("Alex Smith", "Hello", ctx)
    assert ordinary["directive"]["payload"]["alwaysAllowed"] is True
    ctx.state.pop(key)
    after_external_read_tool(SimpleNamespace(name="read_wiki_page"), {}, ctx, {"status": "ok"})
    assert (await direct("Alex Smith", first, ctx))["code"] == "MESSAGE_MEMORY_ITEMS_REQUIRED"
    for items in ([], [first, first], [first, pending], [first, "I like tea!"], ["- " + first]):
        denied = await direct("Alex Smith", private, ctx, memory_items=items)
        assert denied["code"] == "MESSAGE_MEMORY_ITEMS_UNVERIFIED"
        assert private not in repr(denied) and first not in repr(denied)
        assert key not in ctx.state

    proposed = await direct("Alex Smith", private, ctx, memory_items=[second, first])
    assert proposed["status"] == "confirmation_required" and proposed["sent"] is False
    payload = ctx.state.pop(key)["payload"]
    assert payload["recipientPersonRef"] == "person-1"
    assert payload["memoryItems"] == [second, first]
    assert payload["trustedActivationRequired"] is True and payload["needsConfirmation"] is True
    assert "alwaysAllowed" not in payload and "body" not in payload and "body" not in proposed
    assert private not in repr(proposed) and pending not in repr(proposed)

    document = None
    ctx.state["hussh:pkm_context"] = f"<!-- PAGE: memory -->\n- {first}"
    refused = await direct("", "", ctx, "thread-1", memory_items=[first])
    assert refused["code"] == "MESSAGE_MEMORY_ITEMS_UNVERIFIED"
    assert key not in ctx.state


@pytest.mark.asyncio
async def test_dm_memory_share_requires_one_exact_connected_recipient(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    peer = {
        "conversationId": "thread-1",
        "peerDisplayName": "Alex Smith",
        "peerPersonRef": "person-1",
        "canSend": True,
    }

    async def messages(owner: str) -> dict[str, Any]:
        return {"conversations": [peer]}

    async def circles(owner: str) -> dict[str, Any]:
        member = {"displayName": "Alex Smith", "personRef": "person-2", "relationship": "connected"}
        return {"circles": [{"members": [member]}]}

    monkeypatch.setattr(messages_circle_tools, "_load_messages_state", messages)
    monkeypatch.setattr(messages_circle_tools, "_load_circle_chat_state", circles)
    ctx = _typed_ctx()
    for name, thread, code in (
        ("Alex", "", "MESSAGE_RECIPIENT_NOT_FOUND"),
        ("Alex Smith", "", "MESSAGE_RECIPIENT_AMBIGUOUS"),
        ("Other Person", "thread-1", "MESSAGE_RECIPIENT_NOT_FOUND"),
        ("", "thread-1", "DIRECT_MESSAGE_DISCONNECTED"),
    ):
        if not name:
            peer["canSend"] = False
        result = await messages_circle_tools.propose_send_message(
            name, "", ctx, thread, memory_items=["Saved fact"]
        )
        assert result["code"] == code and result["sent"] is False
        assert "Saved fact" not in repr(result)
        assert f"{STATE_PENDING_DIRECTIVE}:dm_send" not in ctx.state


@pytest.mark.asyncio
async def test_dm_proposal_never_guesses_an_ambiguous_or_missing_recipient(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def messages(_owner: str) -> dict[str, Any]:
        return {
            "conversations": [
                {"peerDisplayName": "Alex Smith", "peerPersonRef": "alex-1"},
                {"peerDisplayName": "Alex Jones", "peerPersonRef": "alex-2"},
            ]
        }

    async def circles(_owner: str) -> dict[str, Any]:
        return {
            "circles": [
                {
                    "members": [
                        {"displayName": "Alex", "personRef": "alex-3"},
                    ]
                }
            ]
        }

    monkeypatch.setattr(messages_circle_tools, "_load_messages_state", messages)
    monkeypatch.setattr(messages_circle_tools, "_load_circle_chat_state", circles)
    ctx = _typed_ctx()
    ambiguous = await messages_circle_tools.propose_send_message("Alex", "Hello", ctx)
    assert ambiguous["code"] == "MESSAGE_RECIPIENT_AMBIGUOUS"
    assert f"{STATE_PENDING_DIRECTIVE}:dm_send" not in ctx.state

    missing = await messages_circle_tools.propose_send_message("Unknown", "Hello", ctx)
    assert missing["code"] == "MESSAGE_RECIPIENT_NOT_FOUND"
    assert f"{STATE_PENDING_DIRECTIVE}:dm_send" not in ctx.state


@pytest.mark.asyncio
async def test_dm_proposal_circle_fallback_requires_one_unique_exact_person(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def messages(_owner: str) -> dict[str, Any]:
        return {"conversations": []}

    async def circles(_owner: str) -> dict[str, Any]:
        return {
            "circles": [
                {
                    "members": [
                        {"displayName": "Alex", "personRef": "alex-1"},
                        {"displayName": "Alex", "personRef": "alex-2"},
                    ]
                }
            ]
        }

    monkeypatch.setattr(messages_circle_tools, "_load_messages_state", messages)
    monkeypatch.setattr(messages_circle_tools, "_load_circle_chat_state", circles)
    ctx = _typed_ctx()
    proposal = await messages_circle_tools.propose_send_message("Alex", "Hello", ctx)
    assert proposal["code"] == "MESSAGE_RECIPIENT_AMBIGUOUS"
    assert f"{STATE_PENDING_DIRECTIVE}:dm_send" not in ctx.state


@pytest.mark.asyncio
async def test_dm_proposal_does_not_guess_between_conversation_and_circle_matches(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def messages(_owner: str) -> dict[str, Any]:
        return {"conversations": [{"peerDisplayName": "Alex Smith", "peerPersonRef": "alex-1"}]}

    async def circles(_owner: str) -> dict[str, Any]:
        return {"circles": [{"members": [{"displayName": "Alex Jones", "personRef": "alex-2"}]}]}

    monkeypatch.setattr(messages_circle_tools, "_load_messages_state", messages)
    monkeypatch.setattr(messages_circle_tools, "_load_circle_chat_state", circles)
    ctx = _typed_ctx()
    proposal = await messages_circle_tools.propose_send_message("Alex", "Hello", ctx)
    assert proposal["code"] == "MESSAGE_RECIPIENT_AMBIGUOUS"
    assert f"{STATE_PENDING_DIRECTIVE}:dm_send" not in ctx.state


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", ["unavailable", "marked", "count", "unknown_member"])
async def test_incomplete_circle_audience_never_stages_or_publishes_members(
    failure: str, pod_env: SimpleNamespace, monkeypatch: pytest.MonkeyPatch
) -> None:
    from hushh_mcp.one_adk import mcp_turn_scope

    class Turn:
        vault_only = True

        async def owner_is_admitted(self, tool_context: Any) -> bool:
            return tool_context.user_id == OWNER

    monkeypatch.setattr(mcp_turn_scope, "current_mcp_turn", lambda: Turn())
    circle = {
        "circleId": "circle-private",
        "name": "Trusted",
        "memberCount": 3 if failure == "count" else 2,
        "members": [
            {"displayName": "Me", "isSelf": True},
            {"displayName": None if failure == "unknown_member" else "Private Name"},
        ],
    }
    state = {"circles": [circle], "rosterIncomplete": failure == "marked"}
    hub = _SignedFeedHub(pod_env, {"circle_chat": state})
    client = PodOwnerFeedClient(hub=hub, keypair=pod_env)
    monkeypatch.setattr(
        pod_owner_feed_client,
        "owner_feed_client",
        lambda: None if failure == "unavailable" else client,
    )
    ctx = _typed_ctx()
    proposal = await messages_circle_tools.propose_send_circle_message(
        "Trusted", "private-body", ctx
    )
    assert proposal["sent"] is False
    assert f"{STATE_PENDING_DIRECTIVE}:circle_chat_send" not in ctx.state
    for result in (
        proposal,
        await messages_circle_tools.list_circle_members(ctx),
        await messages_circle_tools.list_circle_members(ctx, circle_name="Trusted"),
        await action_tools.get_location_circle_members("Trusted", ctx),
    ):
        assert result["status"] == "unavailable"
        assert not {"members", "member_names", "circles", "directive", "body"} & result.keys()
        assert "Private Name" not in repr(result)
    assert not any(key.endswith(":get_location_circle_members") for key in ctx.state)
    if failure != "unavailable":
        metadata = await messages_circle_tools.list_circle_messages(ctx, circle_name="Trusted")
        assert metadata["status"] == "ok"


@pytest.mark.asyncio
async def test_location_members_rejects_partial_hub_detail(monkeypatch: pytest.MonkeyPatch) -> None:
    async def admitted(_ctx):
        return OWNER, None

    async def hub(_owner):
        return None

    class CircleService:
        def list_circles(self, *, user_id):
            return [{"id": "one", "name": "Trusted"}]

        def get_circle(self, *, user_id, circle_id):
            return {
                "name": "Trusted",
                "memberCount": 2,
                "members": [{"displayName": "Private Name"}],
            }

    monkeypatch.setattr(action_tools, "_information_read_user_id", admitted)
    monkeypatch.setattr(action_tools, "_pod_circle_chat_state", hub)
    monkeypatch.setattr(action_tools, "OneLocationCircleService", CircleService)
    ctx = _typed_ctx()
    result = await action_tools.get_location_circle_members("Trusted", ctx)
    assert result["status"] == "failed"
    assert "members" not in result and "Private Name" not in repr(result)
    assert not any(key.endswith(":get_location_circle_members") for key in ctx.state)


@pytest.mark.asyncio
@pytest.mark.parametrize("reason", ["empty", "missing_id", "only_self", "ambiguous"])
async def test_circle_proposal_requires_one_resolved_audience(
    reason: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def circles(_owner: str) -> dict[str, Any]:
        members = [{"displayName": "Me", "isSelf": True}]
        if reason != "only_self":
            members.append({"displayName": "Other", "isSelf": False})
        circle = {
            "name": "Trusted",
            "circleId": "" if reason == "missing_id" else "one",
            "members": members,
        }
        rows = [] if reason == "empty" else [circle]
        if reason == "ambiguous":
            rows.append({**circle, "circleId": "two"})
        return {"circles": rows}

    monkeypatch.setattr(messages_circle_tools, "_load_circle_chat_state", circles)
    ctx = _typed_ctx()
    result = await messages_circle_tools.propose_send_circle_message("Trusted", "private-body", ctx)
    assert result["status"] == {"empty": "not_found", "ambiguous": "ambiguous"}.get(
        reason, "unavailable"
    )
    assert result["sent"] is False
    assert "private-body" not in repr(result)
    assert f"{STATE_PENDING_DIRECTIVE}:circle_chat_send" not in ctx.state


@pytest.mark.asyncio
async def test_dm_proposal_rejects_incomplete_signed_roster(
    pod_env: SimpleNamespace, monkeypatch: pytest.MonkeyPatch
) -> None:
    peer = {"conversationId": "thread", "peerDisplayName": "Alex Smith", "peerPersonRef": "alex"}
    circle = {"circleId": "shared", "members": [{"displayName": "Alex Smith", "personRef": "alex"}]}
    hub = _SignedFeedHub(
        pod_env,
        {
            "messages": {"conversations": [peer]},
            "circle_chat": {"circles": [circle], "rosterIncomplete": True},
        },
    )
    client = PodOwnerFeedClient(hub=hub, keypair=pod_env)
    monkeypatch.setattr(pod_owner_feed_client, "owner_feed_client", lambda: client)
    assert (await messages_circle_tools._load_circle_chat_state(OWNER))["rosterIncomplete"] is True
    ctx = _typed_ctx()
    result = await messages_circle_tools.propose_send_message("Alex", "Hello", ctx)
    assert result["code"] == "MESSAGES_UNAVAILABLE"
    assert f"{STATE_PENDING_DIRECTIVE}:dm_send" not in ctx.state


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "roster",
    [
        None,
        {},
        {"circles": [], "rosterIncomplete": True},
        {"circles": [{"memberCount": 2, "members": [{"isSelf": True}]}]},
        {"circles": [{"members": [{"displayName": "Circle member", "personRef": "unknown"}]}]},
        {"circles": [{"members": [{"displayName": "Alex", "personRef": None}]}]},
        {"circles": [{"members": [{"displayName": "Alex Jones", "personRef": None}]}]},
        {"circles": [{"members": [{"displayName": "Alex Smith", "personRef": "  "}]}]},
    ],
)
async def test_dm_proposal_requires_verified_roster_for_name_but_not_thread(
    monkeypatch: pytest.MonkeyPatch, roster: dict[str, Any] | None
) -> None:
    async def messages(_owner: str) -> dict[str, Any]:
        return {
            "conversations": [
                {
                    "conversationId": "thread-1",
                    "peerDisplayName": "Alex Smith",
                    "peerPersonRef": "person-1",
                }
            ]
        }

    async def circles(_owner: str) -> dict[str, Any]:
        if roster is None:
            raise RuntimeError("private-roster-detail")
        return roster

    monkeypatch.setattr(messages_circle_tools, "_load_messages_state", messages)
    monkeypatch.setattr(messages_circle_tools, "_load_circle_chat_state", circles)
    ctx = _typed_ctx()
    for thread in ("", "Alex"):
        result = await messages_circle_tools.propose_send_message(
            "Alex", "private-body", ctx, thread
        )
        assert result["code"] == (
            "MESSAGE_RECIPIENT_NOT_FOUND" if thread else "MESSAGES_UNAVAILABLE"
        )
        assert result["sent"] is False
        assert f"{STATE_PENDING_DIRECTIVE}:dm_send" not in ctx.state
        assert all(value not in repr(result) for value in ("private-", "Alex", "person-1"))

    verified = await messages_circle_tools.propose_send_message("", "Hello", ctx, "thread-1")
    assert verified["status"] == "confirmation_required"
    assert verified["recipient_person_ref"] == "person-1"


@pytest.mark.asyncio
async def test_dm_proposal_accepts_complete_roster_with_same_person_across_circles(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def messages(_owner: str) -> dict[str, Any]:
        return {"conversations": [{"peerDisplayName": "Alex Smith", "peerPersonRef": "person-1"}]}

    async def circles(_owner: str) -> dict[str, Any]:
        member = {"displayName": "Alex Smith", "personRef": "person-1"}
        return {"circles": [{"members": [member, {"isSelf": True}]}, {"members": [member]}]}

    monkeypatch.setattr(messages_circle_tools, "_load_messages_state", messages)
    monkeypatch.setattr(messages_circle_tools, "_load_circle_chat_state", circles)
    result = await messages_circle_tools.propose_send_message("Alex", "Hello", _typed_ctx())
    assert result["status"] == "confirmation_required"
    assert result["recipient_person_ref"] == "person-1"


@pytest.mark.asyncio
async def test_dm_proposal_does_not_guess_when_messages_are_unavailable(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def messages(_owner: str) -> dict[str, Any]:
        raise RuntimeError("unavailable")

    monkeypatch.setattr(messages_circle_tools, "_load_messages_state", messages)
    ctx = _typed_ctx()
    proposal = await messages_circle_tools.propose_send_message("Alex", "Hello", ctx)
    assert proposal["code"] == "MESSAGES_UNAVAILABLE"
    assert f"{STATE_PENDING_DIRECTIVE}:dm_send" not in ctx.state


# ---------------------------------------------------------------------------
# 3. Verified Financial Advisor (RIA) Full E2E Toolset
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_advisor_toolset_e2e_signed_feed_brief_and_booking_proposal(
    pod_env: SimpleNamespace,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    toolset = advisor_tools.AdvisorToolset()
    assert toolset.declared_names == (
        "get_advisor_setup_status",
        "search_verified_advisors",
        "prepare_advisor_review_brief",
        "propose_advisor_enquiry_or_booking",
    )

    advisors_raw = {
        "setupStatus": {
            "hasActiveAdvisor": False,
            "activeReviewCount": 0,
            "pendingReviewCount": 1,
            "connectedAdvisorCount": 1,
            "isVerifiedRiaOwner": False,
        },
        "advisors": [
            {
                "personRef": "pref-adv-1",
                "name": "Maya Patel, CFP",
                "firm": "Sierra Fiduciary Wealth",
                "crd": "6543210",
                "secNumber": "801-123456",
                "verified": True,
                "specialties": ["Tax Optimization", "Retirement Planning", "RSU Strategy"],
                "feeStructure": "Fee-only flat retainer ($2,500/year) or 0.65% AUM",
                "commissionDisclosure": "Fee-only fiduciary; zero product commissions.",
                "bio": "Helps tech executives manage concentrated equity and tax-loss harvesting.",
                "profileUrl": "/one/finance/advisors/6543210",
                "ready": True,
                "connected": True,
                "publicKeyJwk": {"d": "SECRET-ADVISOR-KEY"},
            }
        ],
        "activeRequests": [
            {
                "requestId": "req-adv-1",
                "advisorName": "Maya Patel, CFP",
                "advisorCrd": "6543210",
                "advisorPersonRef": "pref-adv-1",
                "status": "pending",
                "createdAt": "2026-12-10T10:00:00Z",
                "hasMeeting": False,
                "hasPlanOffer": True,
                "feeSummary": "$250.00 USD",
            }
        ],
    }

    assert "SECRET-ADVISOR-KEY" not in repr(door.project_advisors_state(advisors_raw))

    hub = _SignedFeedHub(pod_env, {"advisors": advisors_raw})
    client = PodOwnerFeedClient(hub=hub, keypair=pod_env)
    monkeypatch.setattr(pod_owner_feed_client, "owner_feed_client", lambda: client)

    ctx = _typed_ctx()

    status = await advisor_tools.get_advisor_setup_status(ctx)
    assert status["status"] == "ok"
    assert status["pending_review_count"] == 1
    assert "FINRA BrokerCheck" in status["regulator_verify_reminder"]

    found = await advisor_tools.search_verified_advisors(
        ctx, query="Maya", specialty="Tax", max_results=5
    )
    assert found["status"] == "ok"
    assert found["count"] == 1
    adv = found["advisors"][0]
    assert adv["crd"] == "6543210"
    assert adv["sec_number"] == "801-123456"
    assert adv["profile_url"] == "/people/pref-adv-1"
    assert "adviserinfo.sec.gov/individual/summary/6543210" in adv["regulator_verify_url"]
    assert "Fee-only" in adv["fee_structure"]
    assert "zero product commissions" in adv["commission_disclosure"]
    assert adv["fit_rationale"]

    brief = await advisor_tools.prepare_advisor_review_brief(
        "6543210",
        "RSU diversification, quarterly tax planning",
        ctx,
        include_portfolio_summary=True,
    )
    assert brief["status"] == "draft_ready"
    assert brief["shared_silently"] is False
    assert brief["consent_required_before_sharing"] is True
    assert brief["fee_confirmation_before_payment"] is True
    assert brief["brief"]["focus_topics"] == ["RSU diversification", "quarterly tax planning"]

    booking = await advisor_tools.propose_advisor_enquiry_or_booking(
        "6543210",
        "consultation_booking",
        "Would like a 30-minute portfolio concentration review.",
        ctx,
        preferred_slot="Thu 2:00 PM PT",
    )
    assert booking["status"] == "confirmation_required"
    assert booking["submitted"] is False
    assert booking["fee_confirmed_before_payment"] is True
    assert booking["directive"]["payload"]["backendRoute"] == "/api/one/finance/advisor-reviews"
    assert f"{STATE_PENDING_DIRECTIVE}:advisor_action" in ctx.state
    assert "Find an advisor" not in booking["message"]


# ---------------------------------------------------------------------------
# 4. Earnings, Pricing & Payouts Toolset + Marketplace Cap Bypass + Error Callback
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_earnings_toolset_marketplace_cap_bypass_and_personal_info_error_callback(
    pod_env: SimpleNamespace,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    toolset = earnings_tools.EarningsToolset()
    assert toolset.declared_names == (
        "get_my_earnings_summary",
        "get_my_request_pricing",
        "list_my_payout_history",
        "propose_request_pricing_update",
    )

    earnings_raw = {
        "summary": {
            "pendingCents": 4500,
            "withdrawableCents": 12000,
            "withdrawingCents": 0,
            "debtCents": 0,
            "currency": "usd",
            "payoutsEnabled": True,
            "sellerStatus": "eligible",
            "platformStatus": "ready",
            "canSetPaidTariff": True,
            "canSetFreeTariff": True,
            "reviewHref": "/one/profile/account",
            "stripeAccountId": "acct_SECRET_DROP",
            "estimate": {
                "sliceCount": 3,
                "pricedSliceCount": 2,
                "totalPotentialMonthlyCents": 9500,
                "pendingRequestCount": 1,
                "approvedBuyerCount": 2,
                "interestedBuyerCount": 5,
                "note": "Research estimate only.",
            },
        },
        "pricing": [
            {
                "scopeHandle": "scp_shopping",
                "machineScope": "attr.shopping.preferences",
                "label": "Shopping Preferences",
                "priceCents": 1500,
                "currency": "usd",
                "baseDurationSeconds": 2592000,
                "tariffRevision": 2,
            }
        ],
        "payoutHistory": [
            {
                "id": "pay_001",
                "kind": "withdrawal",
                "status": "settled",
                "amountCents": 8000,
                "grossCents": 8250,
                "currency": "USD",
                "direction": "outgoing",
                "createdAt": "2026-12-01T09:00:00Z",
                "scopeLabel": "Shopping Preferences",
                "counterpartLabel": "Acme Research",
                "bankRoutingSecret": "021000021-DROP",
            }
        ],
    }

    projected_earn = door.project_earnings_state(earnings_raw)
    assert "acct_SECRET_DROP" not in repr(projected_earn)
    assert "021000021-DROP" not in repr(projected_earn)

    hub = _SignedFeedHub(pod_env, {"earnings": earnings_raw})
    client = PodOwnerFeedClient(hub=hub, keypair=pod_env)
    monkeypatch.setattr(pod_owner_feed_client, "owner_feed_client", lambda: client)

    ctx = _typed_ctx()

    summary = await earnings_tools.get_my_earnings_summary(ctx)
    assert summary["status"] == "ok"
    assert summary["withdrawable_formatted"] == "$120.00"
    assert summary["pending_formatted"] == "$45.00"
    assert summary["payouts_enabled"] is True

    pricing = await earnings_tools.get_my_request_pricing(ctx)
    assert pricing["status"] == "ok"
    assert pricing["count"] == 1
    assert pricing["pricing_rules"][0]["price_usd"] == 15.0

    payouts = await earnings_tools.list_my_payout_history(ctx, limit=5)
    assert payouts["status"] == "ok"
    assert payouts["count"] == 1
    assert payouts["payouts"][0]["amount_formatted"] == "$80.00"

    price_prop = await earnings_tools.propose_request_pricing_update(
        "attr.shopping.preferences", 25.0, ctx, rationale="Reflect higher buyer demand"
    )
    assert price_prop["status"] == "confirmation_required"
    assert price_prop["applied"] is False
    assert price_prop["previous_price_cents"] == 1500
    assert price_prop["new_price_cents"] == 2500
    assert f"{STATE_PENDING_DIRECTIVE}:pricing_update" in ctx.state

    bad_price = await earnings_tools.propose_request_pricing_update("scp_shopping", -5.0, ctx)
    assert bad_price["status"] == "invalid_argument"

    # Marketplace cap.pkm.marketplace.view owner-feed bypass with empty scope token ""
    port = OwnerFeedMarketplacePort(OWNER, client)

    @hushh_tool(scope=ConsentScope.CAP_PKM_MARKETPLACE_VIEW)
    async def read_market_slice() -> dict[str, Any]:
        return {"ok": True}

    with HushhContext(
        OWNER,
        "pod-session:local",
        service_ports={"marketplace_information": port},
        scope_tokens={"cap.pkm.marketplace.view": ""},
    ):
        assert await read_market_slice() == {"ok": True}

    # Foreign owner still fails closed
    with HushhContext(
        "other-user",
        "pod-session:local",
        service_ports={"marketplace_information": port},
        scope_tokens={"cap.pkm.marketplace.view": ""},
    ):
        with pytest.raises(PermissionError, match="Marketplace owner mismatch"):
            await read_market_slice()

    # PersonalInformationAgent attaches hushh_tool_error_callback
    monkeypatch.setenv("TESTING", "1")
    pi_agent = build_personal_information_agent(model="gemini-2.5-flash")
    assert pi_agent.on_tool_error_callback is hushh_tool_error_callback


# ---------------------------------------------------------------------------
# 5. Portfolio Contract, Schedule Cancel + Local TZ, Direct Goal Save,
#    Ranked Feed, Unified Files+Drive Search, and Connect Multi-UID Dedup
# ---------------------------------------------------------------------------


def test_portfolio_context_contract_expansion_and_backward_compatibility() -> None:
    req = portfolio_context_contract.validate_portfolio_context_request(
        {"section": "holdings", "source": "active"}
    )
    expanded_payload = {
        "status": "ok",
        "source": "statement",
        "selection": "active",
        "date_kind": "statement_end",
        "as_of": "2026-09-30",
        "currency": "USD",
        "total_value": 152500.5,
        "cash_value": 12500.5,
        "receivables_value": 500.0,
        "statement_date": "2026-09-30",
        "stale_days": 73,
        "is_stale": True,
        "is_synthetic_test": False,
        "holdings": {
            "positions": [
                {
                    "ticker": "AAPL",
                    "name": "Apple Inc.",
                    "currency": "USD",
                    "market_value": 45000.0,
                    "quantity": 200.0,
                    "unit_price": 225.0,
                    "cost_basis": 38000.0,
                    "unrealized_gain": 7000.0,
                }
            ],
            "total_count": 1,
            "matched_count": 1,
        },
    }
    validated = portfolio_context_contract.validate_portfolio_context_result(req, expanded_payload)
    assert validated["total_value"] == 152500.5
    assert validated["cash_value"] == 12500.5
    assert validated["receivables_value"] == 500.0
    assert validated["stale_days"] == 73
    assert validated["is_stale"] is True
    assert validated["is_synthetic_test"] is False
    holding = validated["holdings"]["positions"][0]
    assert holding["quantity"] == 200.0
    assert holding["unit_price"] == 225.0
    assert holding["cost_basis"] == 38000.0
    assert holding["unrealized_gain"] == 7000.0

    # A live-priced row may carry the day change and price time; other extras stay refused.
    row = expanded_payload["holdings"]["positions"][0]
    row.update(price_basis="live", change_percent_today=1.5, price_as_of="2026-12-24T21:00:00Z")
    live = portfolio_context_contract.validate_portfolio_context_result(req, expanded_payload)
    assert live["holdings"]["positions"][0]["change_percent_today"] == 1.5
    row["account_number"] = "x"
    with pytest.raises(ValueError):
        portfolio_context_contract.validate_portfolio_context_result(req, expanded_payload)

    # Legacy payload omitting new optional fields remains 100% valid
    legacy_payload = {
        "status": "ok",
        "source": "plaid",
        "selection": "active",
        "date_kind": "last_synced",
        "as_of": "2026-12-12T10:00:00Z",
        "currency": "USD",
        "holdings": {
            "positions": [
                {"ticker": "MSFT", "name": "Microsoft", "currency": "USD", "market_value": 10000.0}
            ],
            "total_count": 1,
            "matched_count": 1,
        },
    }
    legacy_out = portfolio_context_contract.validate_portfolio_context_result(req, legacy_payload)
    assert "total_value" not in legacy_out
    assert "quantity" not in legacy_out["holdings"]["positions"][0]


def test_pod_schedule_cancel_across_all_envs_and_local_timezone_rendering(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    ctx = _typed_ctx()
    for deploy_env in ("dev", "uat", "staging", "prod"):
        monkeypatch.setenv("HUSHH_DEPLOY_ENV", deploy_env)
        cancelled = pod_schedule_proposal.review_pod_schedule_control(
            "cancel", query="Daily water reminder", tool_context=ctx
        )
        assert cancelled == {
            "status": "review_requested",
            "type": "pod.schedule_control",
            "operation": "cancel",
            "query": "Daily water reminder",
            "refer_to_last": False,
        }
        assert pod_schedule_proposal.pod_schedule_control_from_result(cancelled) == cancelled

    # Scheduled background surface still fails closed
    bg_ctx = _typed_ctx(surface="scheduled_task")
    assert pod_schedule_proposal.review_pod_schedule_control(
        "cancel", query="Daily water reminder", tool_context=bg_ctx
    ) == {"status": "invalid_proposal"}

    # 9:00 AM IST (+05:30) equals 3:30 AM UTC, and display_time must show 9:00 AM IST (Asia/Kolkata)
    proposal = pod_schedule_proposal.propose_pod_schedule(
        title="Morning standup reminder",
        instruction="Remind me about standup.",
        repeat="daily",
        run_at="2026-12-15T09:00:00+05:30",
        timezone_name="Asia/Kolkata",
    )
    assert proposal["run_at"] == "2026-12-15T03:30:00+00:00"
    assert proposal["run_at_local"] == "2026-12-15T09:00:00+05:30"
    assert "9:00 AM IST (Asia/Kolkata)" in proposal["display_time"]
    assert pod_schedule_proposal.pod_schedule_proposal_from_result(proposal) == proposal


def test_schedule_defaults_to_owner_zone_and_preserves_explicit_zone():
    ctx = _typed_ctx()
    ctx.state["hussh:timezone"] = "America/Los_Angeles"
    args = dict(
        title="Review",
        instruction="Review my feed.",
        repeat="once",
        run_at="2026-12-15T17:00:00Z",
        tool_context=ctx,
    )
    proposal = pod_schedule_proposal.propose_pod_schedule(**args)
    assert proposal["timezone"] == "America/Los_Angeles"
    assert "9:00 AM PST" in proposal["display_time"]
    assert pod_schedule_proposal.pod_schedule_proposal_from_result(proposal) == proposal
    invalid = {**proposal, "timezone": "Invalid/Zone"}
    assert pod_schedule_proposal.pod_schedule_proposal_from_result(invalid) is None
    explicit = pod_schedule_proposal.propose_pod_schedule(**args, timezone_name="UTC")
    assert "5:00 PM UTC" in explicit["display_time"]
    assert proposal["run_at"] == explicit["run_at"]
    ctx.state["hussh:timezone"] = "../invalid"
    assert pod_schedule_proposal.propose_pod_schedule(**args)["status"] == "invalid_argument"


def test_explicit_private_goal_requests_one_owner_write_without_claiming_success(monkeypatch):
    from hushh_mcp.one_adk.external_read_boundary import STATE_EXTERNAL_READ

    request = "Create a goal to finish the paperwork"
    ctx = _typed_ctx()
    ctx.invocation_id = "current-turn"
    ctx.user_content = SimpleNamespace(role="user", parts=[SimpleNamespace(text=request)])
    args = dict(
        title="Paperwork",
        outcome="Submitted",
        steps=["Gather documents"],
        direct_save=True,
        tool_context=ctx,
        save_request=request,
    )
    for lane in ("dev", "uat", "production"):
        monkeypatch.setenv("HUSHH_DEPLOY_ENV", lane)
        pending = goal_plan_proposal.propose_goal_plan(**args)
        assert pending["status"] == "save_requested"
        assert "directive" not in pending and "undo_receipt" not in pending
        assert f"{STATE_PENDING_DIRECTIVE}:goal_direct_save" not in ctx.state
        assert goal_plan_proposal.goal_plan_proposal_from_result(pending) == pending
        assert goal_plan_proposal.propose_goal_plan(**args) == pending
        assert (
            goal_plan_proposal.goal_plan_proposal_from_result({**pending, "status": "saved"})
            is None
        )
        assert (
            goal_plan_proposal.goal_plan_proposal_from_result({**pending, "draft_id": "raw"})
            is None
        )
    background = _typed_ctx(surface="scheduled_task")
    assert (
        goal_plan_proposal.propose_goal_plan(**{**args, "tool_context": background})["status"]
        == "invalid_proposal"
    )
    ctx.invocation_id = "new-turn"
    assert goal_plan_proposal.propose_goal_plan(**args)["draft_id"] != pending["draft_id"]
    assert (
        goal_plan_proposal.propose_goal_plan(**{**args, "save_request": "different"})["status"]
        == "proposal_ready"
    )
    ctx.state[STATE_EXTERNAL_READ] = ctx.invocation_id
    assert goal_plan_proposal.propose_goal_plan(**args)["status"] == "proposal_ready"


@pytest.mark.asyncio
async def test_ranked_feed_buckets_and_why_shown() -> None:
    now = datetime.now(timezone.utc)

    class _RankedFeedPort:
        async def list_feed(self, owner_id: str, *, limit: int = 20) -> dict[str, Any]:
            del owner_id, limit
            return {
                "unread_count": 2,
                "items": [
                    {
                        "id": 3,
                        "source_domain": "kai",
                        "event_type": "portfolio_snapshot",
                        "actor_label": "Finance",
                        "read_at": (now - timedelta(days=5)).isoformat(),
                        "created_at": (now - timedelta(days=5)).isoformat(),
                    },
                    {
                        "id": 2,
                        "source_domain": "calendar",
                        "event_type": "event_synced",
                        "actor_label": "Calendar",
                        "read_at": None,
                        "created_at": (now - timedelta(hours=2)).isoformat(),
                    },
                    {
                        "id": 1,
                        "source_domain": "consent",
                        "event_type": "access_request_pending",
                        "actor_label": "Manish",
                        "read_at": None,
                        "created_at": (now - timedelta(minutes=10)).isoformat(),
                    },
                ],
            }

        async def dismiss(self, owner_id: str, *, item_id: int) -> dict[str, Any]:
            del owner_id, item_id
            return {"dismissed": True, "dismissal_token": "tok"}

    ctx = _typed_ctx()
    with tasks_feed_tools.pod_tasks_feed_scope(feed_port=_RankedFeedPort()):
        feed = await tasks_feed_tools.list_feed_activity(ctx)

    assert feed["status"] == "ok"
    assert [item["id"] for item in feed["items"]] == [1, 2, 3]
    assert [item["priority_bucket"] for item in feed["items"]] == ["act_now", "today", "later"]
    assert all(isinstance(item["why_shown"], str) and item["why_shown"] for item in feed["items"])
    assert feed["bucket_counts"] == {"act_now": 1, "today": 1, "later": 1}


@pytest.mark.asyncio
async def test_unified_files_and_drive_search_preview_cards_and_upload_cta(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def allow(*_args: Any, **_kwargs: Any) -> None:
        return None

    lib = FilesLibrary(
        owner=OWNER,
        key=b"K" * 32,
        store=FilesLocalStore(str(tmp_path / "files")),
        check=allow,
    )

    @asynccontextmanager
    async def fake_op(**_kwargs: Any):
        yield lib

    monkeypatch.setattr(files_tools, "operation", fake_op)
    monkeypatch.setattr(files_tools, "require_files_access", allow)

    created = await files_tools.write_file(
        "Q4-Tax-Notes.md", "# Q4 Tax Notes\nReview deductions.", request_id="unified-search-001"
    )
    assert created["status"] == "ok"

    class _FakeDrivePort:
        async def search_drive(self, query: str, *, limit: int = 10) -> list[dict[str, Any]]:
            del limit
            if "tax" in query.lower():
                return [
                    {
                        "id": "gdrive_file_99",
                        "name": "2026 Tax Projection.pdf",
                        "mimeType": "application/pdf",
                        "size": 42000,
                        "webViewLink": "https://drive.google.com/file/d/gdrive_file_99/view",
                    }
                ]
            return []

    with files_tools.pod_drive_search_scope(_FakeDrivePort()):
        hit = await files_tools.search_files("tax", include_drive=True)
        assert hit["status"] == "ok"
        assert hit["missing_file_upload_cta"] is False
        assert hit["sources_searched"] == ["one_files", "google_drive"]
        sources = {m["source"] for m in hit["matches"]}
        assert sources == {"one_files", "google_drive"}
        for match in hit["matches"]:
            card = match["preview_card"]
            assert card["kind"] == "file_preview"
            assert card["tappable"] is True
            assert card["openHref"]

        miss = await files_tools.search_files("nonexistent-passport-scan", include_drive=True)
        assert miss["status"] == "ok"
        assert miss["matches"] == []
        assert miss["missing_file_upload_cta"] is True
        assert miss["upload_cta"]["actionId"] == "files.upload"


def test_connect_multi_uid_dedup_and_strict_viewer_self_exclusion() -> None:
    # SQL statement embeds viewer self-exclusion by verified email and phone
    assert "viewer_identity.email_verified = TRUE" in DIRECTORY_VIEWER_SELF_EXCLUSION_SQL
    assert "viewer_identity.phone_verified = TRUE" in DIRECTORY_VIEWER_SELF_EXCLUSION_SQL
    assert "{viewer_self_exclusion}" in DIRECTORY_CANDIDATE_SQL

    # Pure person-level multi-UID dedup + viewer self-exclusion
    raw_entries = [
        # Viewer's own alternate UID sharing verified email -> MUST BE EXCLUDED
        {
            "userId": "uid-viewer-alt-email",
            "displayName": "Jhumma Alt",
            "email": "JHUMMA@Example.com",
            "emailVerified": True,
        },
        # Viewer's own alternate UID sharing verified phone -> MUST BE EXCLUDED
        {
            "userId": "uid-viewer-alt-phone",
            "displayName": "Jhumma Phone",
            "phoneNumber": "+1 (415) 555-0199",
            "phoneVerified": True,
        },
        # Duplicate Neelesh entries across two UIDs -> COLLAPSED TO ONE
        {
            "userId": "uid-neelesh-1",
            "displayName": "Neelesh",
            "email": "neelesh@hushh.ai",
            "emailVerified": True,
            "photoUrl": None,
        },
        {
            "userId": "uid-neelesh-2",
            "displayName": "Neelesh",
            "email": "neelesh@gmail.com",
            "emailVerified": True,
            "photoUrl": "https://cdn.example/neelesh.png",
        },
        # Spacing-variant duplicate Sharukhan + Sharu Khan -> COLLAPSED TO ONE ("Sharu Khan")
        {
            "userId": "uid-sharu-1",
            "displayName": "Sharukhan",
            "email": None,
            "phoneNumber": "+91 98765 43210",
            "phoneVerified": True,
        },
        {
            "userId": "uid-sharu-2",
            "displayName": "Sharu Khan",
            "email": "sharu.khan@example.com",
            "emailVerified": True,
            "phoneNumber": "9876543210",
            "phoneVerified": True,
            "photoUrl": "https://cdn.example/sharu.png",
        },
        # Two genuinely different people sharing a first name with distinct verified emails -> KEPT
        {
            "userId": "uid-alex-1",
            "displayName": "Alex Chen",
            "email": "alex.chen.one@acme.com",
            "emailVerified": True,
        },
        {
            "userId": "uid-alex-2",
            "displayName": "Alex Chen",
            "email": "achen.second@beta.org",
            "emailVerified": True,
        },
    ]
    deduped = dedupe_person_entries(
        raw_entries,
        viewer_user_id="uid-viewer-main",
        viewer_email="jhumma@example.com",
        viewer_phone="4155550199",
    )
    uids = [row["userId"] for row in deduped]
    assert "uid-viewer-alt-email" not in uids
    assert "uid-viewer-alt-phone" not in uids
    assert [row["displayName"] for row in deduped].count("Neelesh") == 1
    sharu_rows = [row for row in deduped if "sharu" in str(row["displayName"]).lower()]
    assert len(sharu_rows) == 1
    assert sharu_rows[0]["displayName"] == "Sharu Khan"
    assert [row["userId"] for row in deduped if row["displayName"] == "Alex Chen"] == [
        "uid-alex-1",
        "uid-alex-2",
    ]

    # ConnectionsService.list_connections collapses multi-UID duplicates and excludes viewer UID
    rows = [
        {
            "connection_id": "c-self",
            "user_id": "viewer-1",
            "display_name": "Viewer Self",
            "photo_url": None,
            "email": "viewer@example.com",
            "email_verified": True,
            "created_at": "2026-12-10T00:00:00Z",
        },
        {
            "connection_id": "c-sharu-1",
            "user_id": "uid-sharu-1",
            "display_name": "Sharukhan",
            "photo_url": None,
            "email": None,
            "email_verified": False,
            "phone_number": "+919876543210",
            "phone_verified": True,
            "created_at": "2026-12-11T00:00:00Z",
        },
        {
            "connection_id": "c-sharu-2",
            "user_id": "uid-sharu-2",
            "display_name": "Sharu Khan",
            "photo_url": "https://cdn.example/sharu.png",
            "email": "sharu@example.com",
            "email_verified": True,
            "phone_number": "9876543210",
            "phone_verified": True,
            "created_at": "2026-12-12T00:00:00Z",
        },
    ]

    class _FakeDB:
        def execute_raw(self, _sql: str, _params: dict[str, Any]) -> Any:
            return SimpleNamespace(data=rows)

    svc = ConnectionsService()
    with (
        patch("hushh_mcp.services.connections_service.get_db", lambda: _FakeDB()),
        patch(
            "hushh_mcp.services.connections_service.active_directory_user_ids",
            lambda ids: set(ids),
        ),
    ):
        listed = svc.list_connections("viewer-1")
    assert len(listed) == 1
    assert listed[0]["displayName"] == "Sharu Khan"
    assert "_dedupe_phone" not in listed[0]


def test_hygiene_zero_em_dashes_en_dashes_or_forbidden_tokens_in_new_modules() -> None:
    root = Path(__file__).resolve().parents[1]
    modules = [
        root / "hushh_mcp/one_adk/messages_circle_tools.py",
        root / "hushh_mcp/one_adk/advisor_tools.py",
        root / "hushh_mcp/one_adk/earnings_tools.py",
        root / "tests/test_confidential_sandbox_domain_tools.py",
    ]
    banned = ("anti" + "gravity", "mu" + "se")
    for path in modules:
        text = path.read_text(encoding="utf-8")
        assert "\u2014" not in text, f"em dash found in {path}"
        assert "\u2013" not in text, f"en dash found in {path}"
        lowered = text.lower()
        for token in banned:
            assert token not in lowered, f"forbidden token found in {path}"
