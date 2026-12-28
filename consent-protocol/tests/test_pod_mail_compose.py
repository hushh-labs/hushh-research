# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Tests for shared pure email drafting and Private Pod POST /api/one/pod/gmail/draft."""

from __future__ import annotations

import json
from contextlib import asynccontextmanager
from typing import Any
from unittest.mock import AsyncMock

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from api.routes.one import pod_commands, pod_mail_compose
from hushh_mcp.agents.email.draft_compose import (
    EmailDraftComposeError,
    compose_email_draft_from_instruction,
)
from hushh_mcp.hushh_adk.single_turn import decode_single_turn_output


@pytest.mark.asyncio
async def test_compose_email_draft_from_instruction_normalizes_structured_output():
    captured: dict[str, Any] = {}

    async def fake_runner(**kwargs: Any) -> dict[str, Any]:
        captured.update(kwargs)
        return {
            "to": [" pat@example.com ", ""],
            "cc": ["priya@example.com"],
            "bcc": [],
            "subject": "  Follow-up on launch  ",
            "body": "Hi Pat,\n\nSharing the launch notes.\n\nBest,\nKushal",
            "missing_details": ["confirm exact meeting link", " "],
        }

    sample_token = "local-consent-ref"
    draft = await compose_email_draft_from_instruction(
        instruction="Email Pat about launch notes and cc Priya",
        user_id="owner-1",
        consent_token=sample_token,
        owner_display_name="Kushal",
        model="fake-pod-model",
        runner=fake_runner,
    )

    assert draft == {
        "to": ["pat@example.com"],
        "cc": ["priya@example.com"],
        "bcc": [],
        "subject": "Follow-up on launch",
        "body": "Hi Pat,\n\nSharing the launch notes.\n\nBest,\nKushal",
        "missing_details": ["confirm exact meeting link"],
    }
    assert captured["gene_id"] == "agent_email_draft"
    assert captured["model"] == "fake-pod-model"
    assert "Kushal" in captured["prompt"]
    assert "Email Pat about launch notes" in captured["prompt"]


@pytest.mark.asyncio
async def test_compose_says_which_field_a_missing_address_belongs_in():
    lee = {"field": "bcc", "name": "Lee", "question": "What is Lee's address?"}

    async def fake_runner(**kwargs: Any) -> dict[str, Any]:
        value = {
            "to": [],
            "cc": [],
            "bcc": [],
            "subject": "Venue",
            "body": "Hi Pat",
            "missing_details": ["Which day?"],
            "missing_recipients": [lee, {"field": "to", "name": "", "question": " "}],
        }
        return decode_single_turn_output(json.dumps(value), kwargs["output_schema"])

    draft = await compose_email_draft_from_instruction(
        instruction="Email Pat and bcc Lee",
        user_id="owner-1",
        consent_token="local-consent-ref",  # noqa: S106
        runner=fake_runner,
    )
    assert draft["missing_recipients"] == [lee]
    # An older app shows only these, so the question is among them too.
    assert draft["missing_details"] == ["Which day?", "What is Lee's address?"]


@pytest.mark.asyncio
async def test_compose_never_shows_a_field_name_and_asks_for_a_named_greeting():
    prompts: list[str] = []

    async def fake_runner(**kwargs: Any) -> dict[str, Any]:
        prompts.append(kwargs["prompt"])
        details = ["recipient_email", "meetingLink", "to", "Budget", "Which day_plan?", "iPhone"]
        return {"to": [], "subject": "Plan", "body": "See below.", "missing_details": details}

    draft = await compose_email_draft_from_instruction(
        instruction="Email the plan",
        user_id="owner-1",
        consent_token="local-consent-ref",  # noqa: S106
        runner=fake_runner,
    )
    assert draft["missing_details"] == [
        "recipient email",
        "meeting link",
        "recipient",
        "Budget",
        "Which day_plan?",
        "iPhone",
    ]
    assert "never with a bare Hello" in prompts[0]


@pytest.mark.asyncio
async def test_compose_email_draft_from_instruction_validates_inputs_and_maps_errors():
    sample_token = "local-consent-ref"
    with pytest.raises(EmailDraftComposeError) as missing:
        await compose_email_draft_from_instruction(
            instruction="   ", user_id="u1", consent_token=sample_token
        )
    assert missing.value.code == "MISSING_INSTRUCTION"
    assert missing.value.status_code == 400

    with pytest.raises(EmailDraftComposeError) as unauth:
        await compose_email_draft_from_instruction(
            instruction="Hi", user_id="", consent_token=sample_token
        )
    assert unauth.value.code == "OWNER_AUTHORITY_REQUIRED"
    assert unauth.value.status_code == 403

    async def bad_schema(**_kwargs: Any) -> dict[str, Any]:
        raise ValueError("schema violation")

    with pytest.raises(EmailDraftComposeError) as invalid:
        await compose_email_draft_from_instruction(
            instruction="Draft a note",
            user_id="u1",
            consent_token=sample_token,
            runner=bad_schema,
        )
    assert invalid.value.code == "DRAFT_INVALID"
    assert invalid.value.status_code == 502

    async def empty_body(**_kwargs: Any) -> dict[str, Any]:
        return {"to": ["pat@example.com"], "cc": [], "bcc": [], "subject": "Hi", "body": "   "}

    with pytest.raises(EmailDraftComposeError) as incomplete:
        await compose_email_draft_from_instruction(
            instruction="Draft a note",
            user_id="u1",
            consent_token=sample_token,
            runner=empty_body,
        )
    assert incomplete.value.code == "DRAFT_INVALID"
    assert incomplete.value.status_code == 502

    async def runtime_down(**_kwargs: Any) -> dict[str, Any]:
        raise RuntimeError("upstream secret failure")

    with pytest.raises(EmailDraftComposeError) as unavailable:
        await compose_email_draft_from_instruction(
            instruction="Draft a note",
            user_id="u1",
            consent_token=sample_token,
            runner=runtime_down,
        )
    assert unavailable.value.code == "DRAFT_UNAVAILABLE"
    assert unavailable.value.status_code == 503


def _pod_client(monkeypatch: pytest.MonkeyPatch) -> TestClient:
    app = FastAPI()
    app.include_router(pod_mail_compose.router)

    async def fake_door(_consent: str | None, _auth: str | None) -> dict[str, Any]:
        return {"consent_token": "local-pod-token"}

    @asynccontextmanager
    async def fake_admitted(_auth: str | None, _request: Any):
        yield

    monkeypatch.setattr(pod_mail_compose, "_door", fake_door)
    monkeypatch.setattr(pod_mail_compose, "_suggestion_owner", AsyncMock(return_value="owner-1"))
    monkeypatch.setattr(pod_commands, "_admitted", fake_admitted)
    return TestClient(app)


def test_pod_gmail_draft_route_composes_via_owner_pod_model(monkeypatch: pytest.MonkeyPatch):
    client = _pod_client(monkeypatch)
    seen: dict[str, Any] = {}

    async def fake_composer(**kwargs: Any) -> dict[str, Any]:
        seen.update(kwargs)
        return {
            "to": ["pat@example.com"],
            "cc": [],
            "bcc": [],
            "subject": "Quarterly review",
            "body": "Hi Pat,\n\nHere is the update.",
            "missing_details": [],
        }

    monkeypatch.setattr(pod_mail_compose, "private_workspace_model", lambda: "owner-model")
    monkeypatch.setattr(pod_mail_compose, "compose_email_draft_from_instruction", fake_composer)

    response = client.post(
        "/api/one/pod/gmail/draft",
        json={"instruction": "Write Pat a quarterly review update"},
        headers={"Authorization": "Bearer pst1.owner"},
    )

    assert response.status_code == 200
    assert response.headers["cache-control"] == "private, no-store"
    assert response.json()["subject"] == "Quarterly review"
    assert response.json()["body"] == "Hi Pat,\n\nHere is the update."
    assert seen["user_id"] == "owner-1"
    assert seen["model"] == "owner-model"


@pytest.mark.parametrize(("signer", "signed"), [("Sam Rivera", "Sam Rivera"), ("x@y.test", None)])
def test_a_draft_for_the_mail_window_is_plain_text_with_a_real_name_or_none(
    monkeypatch: pytest.MonkeyPatch, signer: str, signed: str | None
):
    from hushh_mcp.agents.email import draft_compose

    client = _pod_client(monkeypatch)
    prompts: list[str] = []

    async def gene(**kwargs: Any) -> dict[str, Any]:
        prompts.append(kwargs["prompt"])
        return {"to": [], "cc": [], "bcc": [], "subject": "Hall", "body": "Hi,\n\nIs it free?"}

    monkeypatch.setattr(pod_mail_compose, "private_workspace_model", lambda: "owner-model")
    monkeypatch.setattr(
        pod_mail_compose,
        "compose_email_draft_from_instruction",
        lambda **kwargs: draft_compose.compose_email_draft_from_instruction(runner=gene, **kwargs),
    )
    response = client.post(
        "/api/one/pod/gmail/draft",
        json={"instruction": "Ask if the hall is free", "plain": True, "signer": signer},
        headers={"Authorization": "Bearer pst1.owner"},
    )

    assert response.status_code == 200, response.text
    (prompt,) = prompts
    assert prompt.endswith("Write the body in plain text. Use no Markdown or other markup.")
    assert (signed in prompt) if signed else (signer not in prompt)


def test_pod_gmail_draft_route_validates_payload_and_maps_compose_errors(
    monkeypatch: pytest.MonkeyPatch,
):
    client = _pod_client(monkeypatch)

    bad_extra = client.post(
        "/api/one/pod/gmail/draft",
        json={"instruction": "Hi", "unexpected": True},
        headers={"Authorization": "Bearer pst1.owner"},
    )
    assert bad_extra.status_code == 422
    assert bad_extra.json()["detail"]["code"] == "INVALID_EMAIL_DRAFT_REQUEST"

    too_large = client.post(
        "/api/one/pod/gmail/draft",
        content=("{" + '"instruction":"' + ("x" * 25_000) + '"}').encode(),
        headers={"Authorization": "Bearer pst1.owner", "Content-Type": "application/json"},
    )
    assert too_large.status_code == 413
    assert too_large.json()["detail"]["code"] == "EMAIL_DRAFT_REQUEST_TOO_LARGE"

    async def fail_compose(**_kwargs: Any) -> dict[str, Any]:
        raise EmailDraftComposeError("DRAFT_INVALID", "Invalid draft", status_code=502)

    monkeypatch.setattr(pod_mail_compose, "private_workspace_model", lambda: "owner-model")
    monkeypatch.setattr(pod_mail_compose, "compose_email_draft_from_instruction", fail_compose)

    failed = client.post(
        "/api/one/pod/gmail/draft",
        json={"instruction": "Write Pat"},
        headers={"Authorization": "Bearer pst1.owner"},
    )
    assert failed.status_code == 502
    assert failed.json()["detail"]["code"] == "DRAFT_INVALID"


def _held_code(owner: str) -> str:
    from hushh_mcp.services import gmail_sensitive_content as guard

    return guard._store_ephemeral(
        owner_user_id=owner,
        conversation_id="conversation-1",
        kind="otp",
        codes=["482913"],
        sender="Bank",
        subject="Your sign-in code",
        received_at="2026-12-20T10:00:00Z",
        now=None,
    )


def test_the_agent_reveals_its_own_held_code_once(monkeypatch: pytest.MonkeyPatch):
    from hushh_mcp.services import gmail_sensitive_content as guard

    guard.clear_ephemeral_store_for_tests()
    client = _pod_client(monkeypatch)
    reveal_ref = _held_code("owner-1")

    first = client.post(
        "/api/one/pod/gmail/reveal-ephemeral",
        json={"reveal_ref": reveal_ref},
        headers={"Authorization": "Bearer pst1.owner"},
    )
    again = client.post(
        "/api/one/pod/gmail/reveal-ephemeral",
        json={"reveal_ref": reveal_ref},
        headers={"Authorization": "Bearer pst1.owner"},
    )

    assert first.status_code == 200
    assert first.headers["cache-control"] == "private, no-store"
    assert first.json()["codes"] == ["482913"]
    assert again.status_code == 404
    assert again.json()["detail"]["code"] == "EPHEMERAL_CODE_UNAVAILABLE"


def test_a_code_held_for_another_owner_is_not_revealed(monkeypatch: pytest.MonkeyPatch):
    from hushh_mcp.services import gmail_sensitive_content as guard

    guard.clear_ephemeral_store_for_tests()
    client = _pod_client(monkeypatch)
    reveal_ref = _held_code("someone-else")

    response = client.post(
        "/api/one/pod/gmail/reveal-ephemeral",
        json={"reveal_ref": reveal_ref},
        headers={"Authorization": "Bearer pst1.owner"},
    )

    assert response.status_code == 404
    assert "482913" not in response.text


def test_a_malformed_reveal_request_is_refused(monkeypatch: pytest.MonkeyPatch):
    client = _pod_client(monkeypatch)

    for body in (
        {"reveal_ref": "not-a-reference"},
        {"reveal_ref": "otp1.abcdefghijklmnop", "x": 1},
    ):
        response = client.post(
            "/api/one/pod/gmail/reveal-ephemeral",
            json=body,
            headers={"Authorization": "Bearer pst1.owner"},
        )
        assert response.status_code == 422
        assert response.json()["detail"]["code"] == "INVALID_EPHEMERAL_CODE_REQUEST"
