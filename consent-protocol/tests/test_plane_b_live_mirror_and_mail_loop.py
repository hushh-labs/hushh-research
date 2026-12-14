"""Regression tests for Plane B: flat MailAnalysis wire schema, pod multi-account mail reads,
and cross-device live turn mirroring over pod_chat_transport."""

from __future__ import annotations

import asyncio
import json

import pytest

from hushh_mcp.one_adk import pod_chat_transport as transport
from hushh_mcp.services import pod_connector_credentials as pod_store
from hushh_mcp.services.email_mail_brief import (
    MailAnalysisWireAnswer,
    normalize_mail_analysis_answer,
)
from hushh_mcp.services.pod_gmail_local import PodGmailConnection


def test_mail_analysis_wire_schema_has_no_nested_arrays_and_normalizes_both_shapes():
    schema = MailAnalysisWireAnswer.model_json_schema()
    finding_def = schema["$defs"]["MailAnalysisWireFinding"]
    for field_name, prop in finding_def["properties"].items():
        assert prop.get("type") != "array", f"nested array field {field_name} breaks Vertex 400"

    from_wire = normalize_mail_analysis_answer(
        {
            "findings": [
                {
                    "category": "action_items",
                    "source_ref": "mail:1",
                    "update_refs_csv": "mail:2, mail:5",
                    "detail": "Reply to investor follow-up",
                    "state": "active",
                    "due_at": None,
                    "event_at": None,
                }
            ]
        }
    )
    assert from_wire.findings[0].update_refs == ["mail:2", "mail:5"]

    from_legacy = normalize_mail_analysis_answer(
        {
            "findings": [
                {
                    "category": "security_alerts",
                    "source_ref": "mail:3",
                    "update_refs": ["mail:4"],
                    "detail": "New device sign-in",
                    "state": "active",
                    "due_at": None,
                    "event_at": None,
                }
            ]
        }
    )
    assert from_legacy.findings[0].update_refs == ["mail:4"]


async def test_pod_multi_account_gmail_discovery_and_email_attribution(monkeypatch):
    from hushh_mcp.agents.email import chat_tools

    primary = pod_store.ConnectorCredential(
        credential_id="cred-primary",
        connector_id="gmail",
        provider="google",
        account_subject="sub-primary",
        granted_scopes=("https://www.googleapis.com/auth/gmail.readonly",),
        client_profile="web",
        client_id="cid",
        generation=1,
        status=pod_store.STATUS_CONNECTED,
        connected_at_ms=1000,
        issued_at_ms=1000,
        refresh_token="rt-1",  # noqa: S106 - test fixture
        account_id="",
        account_email="primary@hussh.si",
    )
    secondary = pod_store.ConnectorCredential(
        credential_id="cred-secondary",
        connector_id="gmail",
        provider="google",
        account_subject="sub-secondary",
        granted_scopes=("https://www.googleapis.com/auth/gmail.readonly",),
        client_profile="web",
        client_id="cid",
        generation=1,
        status=pod_store.STATUS_CONNECTED,
        connected_at_ms=2000,
        issued_at_ms=2000,
        refresh_token="rt-2",  # noqa: S106 - test fixture
        account_id="a" * 32,
        account_email="work@hussh.si",
    )
    monkeypatch.setattr(pod_store, "mail_account_credentials", lambda: (primary, secondary))
    monkeypatch.setattr(
        pod_store, "active_connector_credential", lambda cid, account_id="": primary
    )
    monkeypatch.setattr(
        pod_store,
        "active_mail_account",
        lambda acct_id: secondary if acct_id == "a" * 32 else primary,
    )
    primary_conn = PodGmailConnection("owner-1")
    monkeypatch.setattr(chat_tools, "get_gmail_receipts_service", lambda: primary_conn)

    # Primary connection surfaces stored account_email directly.
    primary_row = primary_conn._fetch_connection_row(user_id="owner-1")
    assert primary_row is not None
    assert primary_row["google_email"] == "primary@hussh.si"

    # Secondary pod mailbox is discovered and constructed via PodGmailConnection.
    extras = await chat_tools._additional_gmail_accounts("owner-1")
    assert len(extras) == 1
    assert extras[0]["account_id"] == "a" * 32
    assert extras[0]["google_email"] == "work@hussh.si"
    svc = chat_tools._make_additional_gmail_service("owner-1", extras[0])
    assert isinstance(svc, PodGmailConnection)
    sec_row = svc._fetch_connection_row(user_id="owner-1")
    assert sec_row is not None
    assert sec_row["google_email"] == "work@hussh.si"

    cards = chat_tools._live_source_cards(
        [
            {
                "source_ref": "mail:1",
                "sender": "Manish",
                "subject": "GTM",
                "account_email": "work@hussh.si",
            }
        ]
    )
    assert cards[0]["account_email"] == "work@hussh.si"


@pytest.mark.asyncio
async def test_live_cross_device_mirror_replays_and_broadcasts_owner_events():
    owner = "owner-mirror-test"
    conv = "conv-mirror-1"
    gate = asyncio.Event()
    second_emitted = asyncio.Event()

    async def source():
        yield 'event: start\ndata: {"sessionId":"conv-mirror-1"}\n\n'
        yield 'event: message\ndata: {"delta":"hello "}\n\n'
        await gate.wait()
        yield 'event: message\ndata: {"delta":"world"}\n\n'
        second_emitted.set()
        yield "event: done\ndata: {}\n\n"

    events_stream = transport.subscribe_owner_run_events(owner, keepalive_seconds=5.0)
    snapshot_frame = await anext(events_stream)
    assert snapshot_frame.startswith(b"event: snapshot\n")
    assert json.loads(snapshot_frame.split(b"data: ", 1)[1])["active"] == []

    primary_stream = transport.stream_pod_chat_frames(
        source,
        owner_id=owner,
        conversation_id=conv,
        encode=lambda s: s.encode(),
        is_terminal=lambda s: s.startswith("event: done"),
        busy_frame=lambda: b'event: error\ndata: {"code":"POD_CHAT_BUSY"}\n\n',
        error_frame=lambda _: b'event: error\ndata: {"code":"AGENT_ERROR"}\n\n',
        transport="native-adk-v1",
    )

    # Primary receives first two frames while turn stays open on `gate`.
    f1 = await anext(primary_stream)
    f2 = await anext(primary_stream)
    assert b"start" in f1 and b"hello " in f2
    assert transport.has_active_chat_turn(owner)

    # Owner event stream announced run_started.
    started_frame = await asyncio.wait_for(anext(events_stream), timeout=1.0)
    assert started_frame.startswith(b"event: run_started\n")
    started_data = json.loads(started_frame.split(b"data: ", 1)[1])
    assert started_data["conversationId"] == conv
    assert started_data["transport"] == "native-adk-v1"

    # A different owner cannot attach.
    assert transport.attach_pod_chat_frames("other-owner", conv) is None

    # Second device attaches mid-turn and gets full replay + live tail.
    attached = transport.attach_pod_chat_frames(owner, conv)
    assert attached is not None
    attached_transport, mirror_stream = attached
    assert attached_transport == "native-adk-v1"

    gate.set()
    primary_rest = [f1, f2, *[frame async for frame in primary_stream]]
    mirror_all = [frame async for frame in mirror_stream]
    assert mirror_all == primary_rest
    assert len(mirror_all) == 4

    # Owner event stream announces run_finished and active flag clears.
    finished_frame = await asyncio.wait_for(anext(events_stream), timeout=1.0)
    assert finished_frame.startswith(b"event: run_finished\n")
    assert not transport.has_active_chat_turn(owner)
    assert transport.attach_pod_chat_frames(owner, conv) is None

    await events_stream.aclose()
