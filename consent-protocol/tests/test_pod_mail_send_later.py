"""Send later on the owner's own agent: any approved email, once, at the time they chose.

The real proposal and schedule routes, the real sealed log, journal, runner and action ledger.
Only Gmail, the clock and the cloud timer are made up.
"""

from __future__ import annotations

import base64
import email
import time
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from api.routes.one import pod_actions, pod_scheduled_tasks
from hushh_mcp.services import mail_scheduled_files as scheduled_files
from hushh_mcp.services import pod_memory_service
from hushh_mcp.services.mail_attachment_staging import attachment_staging
from hushh_mcp.services.pod_files.storage import FilesLocalStore
from hushh_mcp.services.pod_scheduled_contracts import ScheduleRefused, occurrence_id
from hushh_mcp.services.pod_scheduled_mail import CAPABILITY, LATEST_SEND_S, ScheduledMailFollowup
from hushh_mcp.services.pod_scheduled_tasks import ScheduleAccess, ScheduledTasks
from tests import pod_connector_harness as h
from tests import test_pod_mail_saved_drafts as saved_drafts
from tests.test_pod_mail_inbox import ACCOUNT, GRANT, SESSION, _connect, _login, _source
from tests.test_pod_mail_inbox import gmail as gmail

TASKS = "/api/one/pod/tasks"
BOX = {"owner": h.OWNER_UID, "account": ACCOUNT, "connection": GRANT, "address": "b@example.test"}
DRAFT = {"to": "ada@example.test", "subject": "Terms", "body": "Thirty days works."}


class Agent:
    """One owner's agent, which can be restarted on the same sealed log."""

    def __init__(self) -> None:
        self.now = int(time.time())
        self.revoked = False
        self.delivery = SimpleNamespace(require_ready=lambda: None, offer=AsyncMock())
        self.restart()

    def restart(self, incarnation: str = "epoch") -> None:
        async def held() -> None:
            return None

        async def grant(_grant: dict) -> int:
            if self.revoked:
                raise ScheduleRefused("SCHEDULE_GRANT_REVOKED")
            return self.now + 30 * 86400

        log = pod_memory_service._resolve_log()
        permit = SimpleNamespace(release=AsyncMock())
        grants = SimpleNamespace(owner_id=h.OWNER_UID)
        self.runtime = ScheduledTasks(
            access=ScheduleAccess(h.OWNER_UID, h.OWNER_HUSHH, incarnation, held),
            log=log,
            capabilities={CAPABILITY: ScheduledMailFollowup(grants, log, held)},
            delivery=self.delivery,
            admission=SimpleNamespace(acquire_turn=AsyncMock(return_value=permit)),
            check_grant=grant,
            clock=lambda: self.now,
        )

    async def due(self, task: dict[str, Any], late: int = 0) -> dict[str, Any]:
        """The timer fires, exactly as it was offered when the email was scheduled."""
        self.now = task["next_run_at"] + late
        schedule, revision, occurrence, at = self.delivery.offer.call_args_list[-1].args
        assert (schedule, at) == (task["id"], task["next_run_at"])
        assert occurrence == occurrence_id(schedule, revision, at)
        return await self.runtime.run(schedule, revision, occurrence)


@pytest.fixture
def agent(gmail, monkeypatch) -> Agent:
    running = Agent()
    authority = SimpleNamespace(hushh_id=h.OWNER_HUSHH, environment="dev")
    claims = {"user_id": h.OWNER_UID, "subject_id": "browser", "version": 1, "scopes": ["pod.act"]}
    monkeypatch.setattr(
        pod_scheduled_tasks, "verified_session", lambda *_a, **_k: (authority, claims)
    )
    monkeypatch.setattr(pod_scheduled_tasks, "active_scheduled_tasks", lambda: running.runtime)
    return running


@pytest.fixture
def client(agent):
    app = FastAPI()
    app.include_router(pod_actions.router)
    app.include_router(pod_scheduled_tasks.router)
    with TestClient(app, raise_server_exceptions=False) as opened:
        yield opened


def _approve(client, **terms: Any) -> dict[str, Any]:
    body = {"action": "send_email", "draft": DRAFT, "mailbox": BOX, **terms}
    answer = client.post("/api/one/pod/actions/gmail/proposals", headers=SESSION, json=body)
    assert answer.status_code == 200, answer.text
    return answer.json()


def _schedule(client, agent, approved: dict[str, Any], **changes: Any) -> httpx.Response:
    due = changes.pop("due", agent.now + 7200)
    review = {"review_hash": approved["review_hash"]} if "review_hash" in approved else {}
    request = {
        "request_id": approved["proposal_id"],
        "title": "Email to ada@example.test: Terms",
        "capability": CAPABILITY,
        "parameters": {"proposal": approved["proposal_id"], "due": due, **review},
        "first_run_at": due,
        "timezone": "UTC",
        "authorization_expires_at": due + LATEST_SEND_S,
        "confirmed": True,
        **changes,
    }
    return client.post(TASKS, headers=SESSION, json=request)


def _scheduled(client, agent, **terms: Any) -> dict[str, Any]:
    answer = _schedule(client, agent, _approve(client, **terms))
    assert answer.status_code == 200, answer.text
    assert answer.json()["state"] == "scheduled"
    return answer.json()


def _mail(sent: dict[str, Any]) -> Any:
    return email.message_from_bytes(base64.urlsafe_b64decode(sent["raw"]))


def _confirm(client, approved: dict[str, Any]) -> httpx.Response:
    return client.post(
        f"/api/one/pod/actions/{approved['proposal_id']}/confirm",
        headers=SESSION,
        json={k: v for k, v in approved.items() if k == "review_hash"},
    )


async def test_an_approved_email_waits_then_goes_out_exactly_once(gmail, client, agent):
    listed = client.get(TASKS, headers=SESSION).json()
    assert listed["mail_send_later"] is listed["mail_send_later_files"] is True
    task = _scheduled(client, agent)
    assert [row["id"] for row in client.get(TASKS, headers=SESSION).json()["tasks"]] == [task["id"]]
    assert gmail.sent == []
    assert (await agent.due(task))["state"] == "completed"
    assert (await agent.due(task))["state"] == "completed"  # The timer can fire twice.
    [sent] = gmail.sent
    message = _mail(sent)
    assert (message["To"], message["Subject"]) == ("ada@example.test", "Terms")
    assert "Thirty days works." in message.get_payload()


async def test_an_approved_email_from_the_default_mailbox_can_wait_too(gmail, client, agent):
    from hushh_mcp.services import pod_connector_credentials as credentials

    credentials.set_active_connector_credentials({"gmail": _login(account_id="")})
    approved = _approve(client, mailbox=None)
    assert "review_hash" not in approved
    task = _schedule(client, agent, approved).json()
    assert (await agent.due(task))["state"] == "completed"
    assert len(gmail.sent) == 1


async def test_a_reply_keeps_its_conversation(gmail, client, agent):
    gmail.add(
        "t",
        {
            "payload": {
                "mimeType": "text/plain",
                "headers": [
                    {"name": "From", "value": "Ada <ada@example.test>"},
                    {"name": "To", "value": "b@example.test"},
                    {"name": "Subject", "value": "Terms"},
                    {"name": "Message-ID", "value": "<one@example.test>"},
                ],
            }
        },
    )
    reply = {"account": ACCOUNT, "connection": GRANT, "source": _source("tm1")}
    task = _scheduled(client, agent, draft={"body": "Yes."}, reply=reply)
    assert (await agent.due(task))["state"] == "completed"
    [sent] = gmail.sent
    assert sent["threadId"] == "t"
    assert _mail(sent)["In-Reply-To"] == "<one@example.test>"


async def test_scheduling_uses_up_the_approval_and_a_repeat_changes_nothing(gmail, client, agent):
    approved = _approve(client)
    due = agent.now + 7200
    first = _schedule(client, agent, approved, due=due)
    again = _schedule(client, agent, approved, due=due)
    assert first.json()["id"] == again.json()["id"]
    refused = _confirm(client, approved)
    assert refused.status_code == 409 and gmail.sent == []
    assert (await agent.due(again.json()))["state"] == "completed"
    assert len(gmail.sent) == 1


async def test_an_email_already_sent_cannot_be_scheduled(gmail, client, agent):
    approved = _approve(client)
    assert _confirm(client, approved).status_code == 200
    refused = _schedule(client, agent, approved)
    assert refused.status_code == 409
    assert refused.json()["detail"]["code"] == "SCHEDULE_MAIL_APPROVAL_INVALID"
    assert len(gmail.sent) == 1


@pytest.mark.parametrize(
    "changes",
    [
        {"request_id": "another-request"},
        {"repeat": "daily"},
        {"first_run_at": int(time.time()) + 3600},
    ],
)
async def test_a_schedule_that_differs_from_the_approval_is_refused(gmail, client, agent, changes):
    approved = _approve(client)
    refused = _schedule(client, agent, approved, **changes)
    assert refused.status_code == 409
    assert refused.json()["detail"]["code"] == "SCHEDULE_MAIL_APPROVAL_INVALID"
    # Nothing was used up: the owner can still send what they reviewed.
    assert _confirm(client, approved).status_code == 200


async def test_a_past_time_is_refused_and_keeps_the_approval(gmail, client, agent):
    approved = _approve(client)
    refused = _schedule(client, agent, approved, due=agent.now - 5)
    assert refused.json()["detail"]["code"] == "SCHEDULE_TIME_REFUSED"
    assert _confirm(client, approved).status_code == 200


# An email's files wait in the owner's own storage, because an agent's memory ends with a restart.

PDF = b"%PDF-1.4 synthetic" + bytes(range(256)) * 40


def _attach(name: str = "Terms.pdf", content: bytes = PDF) -> dict[str, Any]:
    held = attachment_staging().stage(
        owner=h.OWNER_UID, name=name, declared_mime="application/pdf", content=content
    )
    return {"id": held.id, "size": held.size, "sha256": held.sha256}


def _with_files(*files: dict[str, Any]) -> dict[str, Any]:
    return {"draft": {**DRAFT, "attachments": list(files)}}


def _kept() -> list[Any]:
    """The files waiting in storage, by their object."""
    root = pod_memory_service._resolve_log().object_store._root
    return sorted((root / scheduled_files.PREFIX).glob("*.bin"))


def _names(sent: dict[str, Any]) -> list[tuple[str | None, bytes]]:
    return [
        (part.get_filename(), part.get_payload(decode=True))
        for part in _mail(sent).walk()
        if part.get_filename()
    ]


def _forget_memory(agent) -> None:
    attachment_staging()._held.clear()
    agent.restart()


@pytest.fixture(autouse=True)
def no_files_in_memory():
    attachment_staging()._held.clear()


async def test_files_survive_a_restart_and_go_out_once_with_the_email(gmail, client, agent):
    task = _scheduled(client, agent, **_with_files(_attach(), _attach("Rates.pdf", b"rates")))
    [stored] = _kept()
    assert b"Terms.pdf" not in stored.read_bytes() and b"synthetic" not in stored.read_bytes()
    _forget_memory(agent)
    assert (await agent.due(task))["state"] == "completed"
    _forget_memory(agent)
    assert (await agent.due(task))["state"] == "completed"
    [sent] = gmail.sent
    assert _names(sent) == [("Terms.pdf", PDF), ("Rates.pdf", b"rates")]
    assert _kept() == []


async def test_a_reply_carries_its_files_too(gmail, client, agent):
    gmail.add(
        "t",
        {
            "payload": {
                "mimeType": "text/plain",
                "headers": [
                    {"name": "From", "value": "Ada <ada@example.test>"},
                    {"name": "To", "value": "b@example.test"},
                    {"name": "Subject", "value": "Terms"},
                    {"name": "Message-ID", "value": "<one@example.test>"},
                ],
            }
        },
    )
    reply = {"account": ACCOUNT, "connection": GRANT, "source": _source("tm1")}
    draft = {"body": "Attached.", "attachments": [_attach()]}
    task = _scheduled(client, agent, draft=draft, reply=reply)
    _forget_memory(agent)
    assert (await agent.due(task))["state"] == "completed"
    [sent] = gmail.sent
    assert sent["threadId"] == "t" and _names(sent) == [("Terms.pdf", PDF)]
    assert _kept() == []


async def test_a_cancelled_email_leaves_no_files_behind(gmail, client, agent):
    task = _scheduled(client, agent, **_with_files(_attach()))
    assert len(_kept()) == 1
    _cancel(client, task)
    assert _kept() == []
    assert (await agent.due(task))["state"] == "cancelled"
    assert gmail.sent == []


@pytest.mark.parametrize("damage", ["gone", "altered", "another email's"])
async def test_an_email_never_goes_out_without_its_files(gmail, client, agent, damage):
    _scheduled(client, agent, draft={**DRAFT, "body": "Two.", "attachments": [_attach()]})
    [other] = _kept()
    task = _scheduled(client, agent, **_with_files(_attach()))
    [stored] = [path for path in _kept() if path != other]
    if damage == "gone":
        await pod_memory_service._resolve_log().object_store.delete(
            f"{scheduled_files.PREFIX}/{stored.name}"
        )
    elif damage == "altered":
        sealed = stored.read_bytes()
        stored.write_bytes(sealed[:-1] + bytes([sealed[-1] ^ 1]))
    else:
        stored.write_bytes(other.read_bytes())
    ended = await agent.due(task)
    assert (ended["state"], ended["last_run"]["state"]) == ("needs_review", "needs_review")
    assert gmail.writes() == []


async def test_storage_that_fails_at_send_time_sends_nothing(gmail, client, agent, monkeypatch):
    task = _scheduled(client, agent, **_with_files(_attach()))
    store = pod_memory_service._resolve_log().object_store
    read = store.get_bounded_with_generation

    async def broken(key: str, *, max_bytes: int):
        if key.startswith(scheduled_files.PREFIX):
            raise httpx.ConnectError("storage")
        return await read(key, max_bytes=max_bytes)

    monkeypatch.setattr(store, "get_bounded_with_generation", broken)
    ended = await agent.due(task)
    # Nothing reached Gmail, so this is not an unclear send.
    assert (ended["state"], ended["last_run"]["state"]) == ("needs_review", "needs_review")
    assert gmail.writes() == []


@pytest.mark.parametrize("why", ["expired", "storage"])
async def test_files_that_cannot_be_kept_leave_the_approval(gmail, client, agent, monkeypatch, why):
    approved = _approve(client, **_with_files(_attach()))
    if why == "expired":
        held = dict(attachment_staging()._held)
        attachment_staging()._held.clear()
    else:
        store = pod_memory_service._resolve_log().object_store
        write = store.put_if_generation

        async def full(key: str, data: bytes, expected):
            if key.startswith(scheduled_files.PREFIX):
                raise RuntimeError("full")
            return await write(key, data, expected)

        monkeypatch.setattr(store, "put_if_generation", full)
    _refused(
        _schedule(client, agent, approved),
        "SCHEDULE_MAIL_FILES_EXPIRED" if why == "expired" else "SCHEDULE_MAIL_FILES_NOT_KEPT",
    )
    if why == "expired":
        attachment_staging()._held.update(held)
    assert client.get(TASKS, headers=SESSION).json()["tasks"] == []
    assert _confirm(client, approved).status_code == 200
    assert _names(gmail.sent[0]) == [("Terms.pdf", PDF)]


async def test_an_approval_already_used_keeps_no_files(gmail, client, agent):
    approved = _approve(client, draft_key=KEY, **_with_files(_attach()))
    other = _approve(client, draft_key=KEY)
    assert _confirm(client, other).status_code == 200
    _refused(_schedule(client, agent, approved), "SCHEDULE_DRAFT_ALREADY_SENT")
    assert _kept() == []


async def test_files_a_stopped_agent_left_behind_are_swept(agent, monkeypatch):
    log = pod_memory_service._resolve_log()
    monkeypatch.setattr(log, "_store", FilesLocalStore(str(log.object_store._root)))
    now = int(time.time())

    async def keep(until: int) -> str:
        return await scheduled_files.keep(log, owner=h.OWNER_UID, refs=[_attach()], until=until)

    old, waiting = await keep(now - 2 * 86400), await keep(now + 60)
    newest = await keep(now + 86400)
    left = {f"{scheduled_files.PREFIX}/{path.name}" for path in _kept()}
    assert old not in left and left == {waiting, newest}


async def test_it_survives_a_restart_and_still_goes_out_once(gmail, client, agent):
    task = _scheduled(client, agent)
    agent.restart()
    assert (await agent.due(task, late=600))["state"] == "completed"
    agent.restart()
    assert (await agent.due(task, late=700))["state"] == "completed"
    assert len(gmail.sent) == 1


async def test_a_send_cut_off_by_a_restart_is_never_repeated(gmail, client, agent, monkeypatch):
    task = _scheduled(client, agent)
    log = pod_memory_service._resolve_log()

    def stops_after_sending(request: httpx.Request) -> httpx.Response:
        # Gmail took the email, and this process never writes another word.
        monkeypatch.setattr(log, "append", AsyncMock(side_effect=OSError("stopped")))
        raise httpx.ReadError("stopped")

    gmail.broken[("POST", "/messages/send")] = stops_after_sending
    with pytest.raises(OSError, match="stopped"):
        await agent.due(task)
    monkeypatch.delattr(log, "append")
    gmail.broken.clear()
    agent.restart()
    ended = await agent.due(task, late=300)
    assert (ended["state"], ended["last_run"]["state"]) == ("needs_review", "outcome_uncertain")
    assert gmail.writes() == ["/messages/send"]


async def test_a_cancelled_email_never_goes_out(gmail, client, agent):
    task = _scheduled(client, agent)
    control = {"schedule_id": task["id"], "revision": task["revision"], "operation": "cancel"}
    cancelled = client.post(f"{TASKS}/control", headers=SESSION, json=control)
    assert cancelled.json()["state"] == "cancelled"
    assert (await agent.due(task))["state"] == "cancelled"
    assert gmail.sent == []


@pytest.mark.parametrize(
    "answer", [httpx.ReadTimeout("lost"), 500], ids=["lost answer", "gmail error"]
)
async def test_an_unclear_outcome_needs_review_and_is_not_sent_again(gmail, client, agent, answer):
    task = _scheduled(client, agent)
    gmail.broken[("POST", "/messages/send")] = answer
    ended = await agent.due(task)
    assert (ended["state"], ended["last_run"]["state"]) == ("needs_review", "outcome_uncertain")
    gmail.broken.clear()
    assert (await agent.due(task, late=60))["state"] == "needs_review"
    resume = {
        "schedule_id": task["id"],
        "revision": ended["revision"],
        "operation": "resume",
        "confirmed": True,
    }
    refused = client.post(f"{TASKS}/control", headers=SESSION, json=resume)
    assert refused.json()["detail"]["code"] == "SCHEDULE_OUTCOME_UNCERTAIN"
    assert gmail.writes() == ["/messages/send"]


@pytest.mark.parametrize("change", ["reconnected", "read only", "disconnected", "revoked", "late"])
async def test_it_is_checked_again_at_send_time(gmail, client, agent, change):
    from hushh_mcp.services import pod_connector_credentials as credentials

    task = _scheduled(client, agent)
    if change == "reconnected":
        _connect(_login(credential_id="66666666-2222-4333-8444-555555555555"))
    elif change == "read only":
        _connect(_login(granted_scopes=("openid", "email", *h.SCOPES["gmail"])))
    elif change == "disconnected":
        credentials.set_active_connector_credentials({})
    elif change == "revoked":
        agent.revoked = True
    ended = await agent.due(task, late=LATEST_SEND_S if change == "late" else 0)
    assert ended["state"] == "needs_review"
    assert gmail.writes() == []


# One draft from chat, with every way to send it. The card and a typed "Send it" share its key.


async def _open_draft(monkeypatch) -> tuple[Any, str]:
    """One prepares a draft in chat, on an agent with one mailbox."""
    from hushh_mcp.one_adk import agent_tree, email_draft_tool
    from hushh_mcp.one_adk.pending_email_draft import (
        STATE_PENDING_EMAIL_DRAFT,
        admit_pending_email_draft,
    )
    from hushh_mcp.services import pod_connector_credentials as credentials

    credentials.set_active_connector_credentials({"gmail": _login(account_id="")})
    monkeypatch.setattr(email_draft_tool, "gmail_send_readiness", AsyncMock(return_value="ready"))
    chat = h.tool_context(**{"temp:hussh:email_draft_envelope": True})
    opened = await agent_tree.open_gmail_email_draft(
        request="Write to ada@example.test", tool_context=chat, **DRAFT
    )
    # The app reports the open card beside every message, so a typed yes can be checked against it.
    chat.state[STATE_PENDING_EMAIL_DRAFT] = admit_pending_email_draft({"pendingEmailDraft": DRAFT})
    return chat, opened["proposal_id"]


async def _typed(chat, key: str) -> dict[str, Any]:
    from hushh_mcp.agents.email.workspace_tools import gmail_manage_drafts

    return await gmail_manage_drafts(chat, action="send_prepared", proposal_id=key)


def _card(client, key: str, box: dict[str, Any] | None = None) -> dict[str, Any]:
    return _approve(client, mailbox=box, draft_key=key)


def _tap_send(client, approved: dict[str, Any]) -> httpx.Response:
    body = {"review_hash": approved["review_hash"]} if "review_hash" in approved else None
    url = f"/api/one/pod/actions/{approved['proposal_id']}/confirm"
    return client.post(url, headers=SESSION, json=body)


def _cancel(client, task: dict[str, Any]) -> None:
    control = {"schedule_id": task["id"], "revision": task["revision"], "operation": "cancel"}
    answer = client.post(f"{TASKS}/control", headers=SESSION, json=control)
    assert answer.json()["state"] == "cancelled", answer.text


def _refused(answer: httpx.Response, code: str) -> None:
    assert answer.status_code == 409, answer.text
    assert answer.json()["detail"]["code"] == code


KEY = "gmod_" + "k" * 32


@pytest.mark.parametrize("box", [BOX, None], ids=["chosen mailbox", "default mailbox"])
async def test_a_scheduled_draft_cannot_also_be_sent_by_button(
    gmail, client, agent, monkeypatch, box
):
    if box is None:
        _, key = await _open_draft(monkeypatch)
    else:
        key = KEY
    first, second = _card(client, key, box), _card(client, key, box)
    task = _schedule(client, agent, first).json()
    _refused(_tap_send(client, second), "EMAIL_ACTION_SCHEDULED")
    # Reviewing the draft again does not open another way around it.
    body = {"action": "send_email", "draft": DRAFT, "mailbox": box, "draft_key": key}
    again = client.post("/api/one/pod/actions/gmail/proposals", headers=SESSION, json=body)
    _refused(again, "EMAIL_ACTION_SCHEDULED")
    assert gmail.sent == []
    assert (await agent.due(task))["state"] == "completed"
    _refused(_tap_send(client, second), "EMAIL_ACTION_ALREADY_USED")
    assert len(gmail.sent) == 1


@pytest.mark.parametrize("way", ["button", "typing"])
async def test_a_sent_draft_cannot_be_scheduled(gmail, client, agent, monkeypatch, way):
    chat, key = await _open_draft(monkeypatch)
    waiting, sending = _card(client, key), _card(client, key)
    if way == "button":
        assert _tap_send(client, sending).status_code == 200
    else:
        assert (await _typed(chat, key))["status"] == "sent"
    _refused(_schedule(client, agent, waiting), "SCHEDULE_DRAFT_ALREADY_SENT")
    assert client.get(TASKS, headers=SESSION).json()["tasks"] == []
    assert len(gmail.sent) == 1


async def test_a_draft_cannot_be_scheduled_twice(gmail, client, agent):
    first, second = _card(client, KEY, BOX), _card(client, KEY, BOX)
    task = _schedule(client, agent, first).json()
    _refused(
        _schedule(client, agent, second, due=agent.now + 9000), "SCHEDULE_DRAFT_ALREADY_SCHEDULED"
    )
    assert len(client.get(TASKS, headers=SESSION).json()["tasks"]) == 1
    assert (await agent.due(task))["state"] == "completed"
    assert len(gmail.sent) == 1


@pytest.mark.parametrize("way", ["button", "typing", "schedule"])
async def test_a_cancelled_schedule_frees_the_draft_and_never_goes_out(
    gmail, client, agent, monkeypatch, way
):
    chat, key = await _open_draft(monkeypatch)
    stopped = _schedule(client, agent, _card(client, key)).json()
    offered = agent.delivery.offer.call_args_list[-1].args
    _cancel(client, stopped)
    if way == "button":
        assert _tap_send(client, _card(client, key)).status_code == 200
    elif way == "typing":
        assert (await _typed(chat, key))["status"] == "sent"
    else:
        later = _schedule(client, agent, _card(client, key), due=agent.now + 9000).json()
        assert (await agent.due(later))["state"] == "completed"
    assert len(gmail.sent) == 1
    agent.now = max(agent.now, stopped["next_run_at"])
    assert (await agent.runtime.run(*offered[:3]))["state"] == "cancelled"
    assert len(gmail.sent) == 1


async def test_the_draft_says_it_is_scheduled_until_it_is_cancelled(
    gmail, client, agent, monkeypatch
):
    """A card opened again has only the draft's id to ask with."""
    _, key = await _open_draft(monkeypatch)

    def state() -> str:
        answer = client.get(f"/api/one/pod/actions/{key}/status", headers=SESSION)
        return answer.json()["state"]

    assert state() == "prepared"
    task = _schedule(client, agent, _card(client, key)).json()
    assert state() == "scheduled"
    _cancel(client, task)
    assert state() == "prepared"


async def test_a_schedule_that_could_not_be_saved_frees_the_draft(
    gmail, client, agent, monkeypatch
):
    from hushh_mcp.services import pod_scheduled_tasks as scheduler

    monkeypatch.setattr(scheduler, "MAX_SCHEDULES", 0)
    refused = _schedule(client, agent, _card(client, KEY, BOX))
    _refused(refused, "SCHEDULE_LIMIT_REACHED")
    assert _tap_send(client, _card(client, KEY, BOX)).status_code == 200
    assert len(gmail.sent) == 1


async def test_a_schedule_that_needs_review_sends_nothing_again(gmail, client, agent, monkeypatch):
    """Gmail took the email and the answer was lost: nothing may send that draft again."""
    _, key = await _open_draft(monkeypatch)
    waiting = _card(client, key)
    task = _schedule(client, agent, _card(client, key)).json()
    gmail.broken[("POST", "/messages/send")] = httpx.ReadTimeout("lost")
    assert (await agent.due(task))["state"] == "needs_review"
    gmail.broken.clear()
    assert (await agent.due(task, late=60))["state"] == "needs_review"
    _refused(_tap_send(client, waiting), "EMAIL_ACTION_OUTCOME_UNKNOWN")
    _refused(_schedule(client, agent, waiting), "SCHEDULE_OUTCOME_UNCERTAIN")
    assert gmail.writes() == ["/messages/send"]


async def test_a_schedule_stopped_before_gmail_waits_for_a_new_yes(gmail, client, agent):
    """Nothing left the mailbox, so the owner may approve the draft again. Nobody else can."""
    from hushh_mcp.services import pod_connector_credentials as credentials

    task = _schedule(client, agent, _card(client, KEY, BOX)).json()
    credentials.set_active_connector_credentials({})
    ended = await agent.due(task)
    assert ended["state"] == "needs_review"
    _connect(_login())
    resume = {
        "schedule_id": task["id"],
        "revision": ended["revision"],
        "operation": "resume",
        "confirmed": True,
    }
    client.post(f"{TASKS}/control", headers=SESSION, json=resume)
    again = client.get(TASKS, headers=SESSION).json()["tasks"][0]
    assert (await agent.due(again))["state"] == "needs_review"
    assert gmail.writes() == []
    assert _tap_send(client, _card(client, KEY, BOX)).status_code == 200
    assert len(gmail.sent) == 1


async def test_a_schedule_resumed_after_its_time_frees_the_draft(gmail, client, agent):
    task = _schedule(client, agent, _card(client, KEY, BOX)).json()

    def control(operation: str, revision: int) -> httpx.Response:
        body = {"schedule_id": task["id"], "revision": revision, "operation": operation}
        confirmed = {"confirmed": True} if operation == "resume" else {}
        return client.post(f"{TASKS}/control", headers=SESSION, json=body | confirmed)

    paused = control("pause", task["revision"])
    assert paused.json()["state"] == "paused", paused.text
    agent.now = task["next_run_at"] + 60
    resumed = control("resume", paused.json()["revision"])
    if resumed.status_code == 200:
        again = client.get(TASKS, headers=SESSION).json()["tasks"][0]
        assert (await agent.due(again))["state"] == "needs_review"
    assert gmail.sent == []
    assert _tap_send(client, _card(client, KEY, BOX)).status_code == 200
    assert len(gmail.sent) == 1


async def test_a_saved_draft_cannot_go_out_beside_its_scheduled_copy(gmail, client, agent):
    from hushh_mcp.services import pod_connector_credentials as credentials
    from hushh_mcp.services.pod_action_proposals import DraftAlreadyHandled, pod_action_proposals
    from hushh_mcp.services.pod_gmail_mailbox import KIND, PodGmailMailboxActions

    credentials.set_active_connector_credentials({"gmail": _login(account_id="")})
    _scheduled(client, agent, mailbox=None)
    saved = await PodGmailMailboxActions(h.OWNER_UID).propose_prepared_draft(
        user_id=h.OWNER_UID, draft_payload=DRAFT, draft_id="gmaildraft1"
    )
    assert saved["action"] == "send_draft"
    with pytest.raises(DraftAlreadyHandled):
        await pod_action_proposals().claim(
            proposal_id=saved["proposal_id"], owner_id=h.OWNER_UID, kind=KIND
        )


async def test_a_send_that_slips_in_while_scheduling_still_goes_out_once(
    gmail, client, agent, monkeypatch
):
    """The tap lands after the approval is retired and before the waiting copy is written."""
    from hushh_mcp.services.pod_action_proposals import PodActionProposalStore
    from hushh_mcp.services.pod_gmail_mailbox import PodGmailMailboxActions

    first, second = _card(client, KEY, BOX), _card(client, KEY, BOX)
    issue = PodActionProposalStore.issue

    async def raced(store, **record):
        if record["payload"].get("scheduled_for"):
            await PodGmailMailboxActions(h.OWNER_UID).execute(
                user_id=h.OWNER_UID,
                proposal_id=second["proposal_id"],
                review_hash=second["review_hash"],
                require_access=AsyncMock(),
            )
        return await issue(store, **record)

    monkeypatch.setattr(PodActionProposalStore, "issue", raced)
    task = _schedule(client, agent, first).json()
    assert len(gmail.sent) == 1
    assert (await agent.due(task))["state"] == "needs_review"
    assert len(gmail.sent) == 1


@pytest.mark.parametrize("terms", [{}, {"mailbox": None}], ids=["chosen mailbox", "default"])
async def test_the_same_email_written_again_cannot_go_out_beside_its_scheduled_copy(
    gmail, client, agent, terms
):
    """After a lost answer the owner writes it again in the Mail window, which has no draft key."""
    if terms:
        from hushh_mcp.services import pod_connector_credentials as credentials

        credentials.set_active_connector_credentials({"gmail": _login(account_id="")})
    task = _scheduled(client, agent, **terms)
    _refused(_confirm(client, _approve(client, **terms)), "EMAIL_ACTION_SCHEDULED")
    _refused(
        _schedule(client, agent, _approve(client, **terms)), "SCHEDULE_DRAFT_ALREADY_SCHEDULED"
    )
    other = _approve(client, **terms, draft={**DRAFT, "body": "Something else."})
    assert _confirm(client, other).status_code == 200
    assert len(gmail.sent) == 1
    await agent.due(task)
    assert len(gmail.sent) == 2
    # Once it went out, writing the same words again is a new email.
    assert _confirm(client, _approve(client, **terms)).status_code == 200


@pytest.mark.parametrize("changed", [False, True])
async def test_a_gmail_draft_waits_as_itself_and_goes_out_once(gmail, client, agent, changed):
    """The opened draft is what goes out, so no copy stays behind. Changed meanwhile, nothing goes."""
    drafts = saved_drafts.Drafts(gmail)
    draft_id = drafts.put(saved_drafts._written())
    opened = saved_drafts._opened(client, _source("dm1"))
    prepared = saved_drafts._propose(client, "send_email", opened)
    assert prepared.status_code == 200, prepared.text
    answer = _schedule(client, agent, prepared.json())
    assert answer.status_code == 200, answer.text
    assert (gmail.sent, list(drafts.held)) == ([], [draft_id])
    if changed:
        drafts.put(saved_drafts._written("From Gmail"), draft_id=draft_id)
    assert (await agent.due(answer.json()))["state"] == ("needs_review" if changed else "completed")
    assert len(gmail.sent) == (0 if changed else 1)
    assert list(drafts.held) == ([draft_id] if changed else [])


async def test_a_scheduled_gmail_draft_says_so_until_its_schedule_is_cancelled(
    gmail, client, agent
):
    """The window needs the schedule to warn about it and to cancel it before a change."""
    drafts = saved_drafts.Drafts(gmail)
    drafts.put(saved_drafts._written())
    opened = saved_drafts._opened(client, _source("dm1"))
    assert opened["scheduled"] is None
    prepared = saved_drafts._propose(client, "send_email", opened).json()
    task = _schedule(client, agent, prepared).json()
    waiting = saved_drafts._opened(client, _source("dm1"))["scheduled"]
    assert waiting == {"id": task["id"], "at": task["next_run_at"], "changed": False}
    cancel = {"schedule_id": waiting["id"], "revision": task["revision"], "operation": "cancel"}
    answer = client.post(f"{TASKS}/control", headers=SESSION, json={**cancel, "confirmed": False})
    assert (answer.status_code, answer.json()["state"]) == (200, "cancelled")
    assert saved_drafts._opened(client, _source("dm1"))["scheduled"] is None


async def test_a_scheduled_gmail_draft_that_changed_never_promises_its_old_send(
    gmail, client, agent
):
    """Edited in Gmail, the old send is refused at its time. Scheduled again, only the new one counts."""
    drafts = saved_drafts.Drafts(gmail)
    draft_id = drafts.put(saved_drafts._written())
    opened = saved_drafts._opened(client, _source("dm1"))
    old = _schedule(client, agent, saved_drafts._propose(client, "send_email", opened).json())
    drafts.put(saved_drafts._written("From Gmail"), draft_id=draft_id)
    edited = saved_drafts._opened(client, _source(drafts.held[draft_id]["id"]))
    assert edited["scheduled"] == {
        "id": old.json()["id"],
        "at": old.json()["next_run_at"],
        "changed": True,
    }
    again = saved_drafts._propose(client, "send_email", edited).json()
    new = _schedule(client, agent, again, due=agent.now + 9000)
    assert new.status_code == 200, new.text
    assert saved_drafts._opened(client, edited["source"])["scheduled"] == {
        "id": new.json()["id"],
        "at": new.json()["next_run_at"],
        "changed": False,
    }


@pytest.mark.parametrize("ended", [False, True])
async def test_a_gmail_draft_scheduled_twice_goes_out_once_at_the_new_time(
    gmail, client, agent, ended
):
    """The app ends the old schedule last, or never when it is closed. Saving already stops that send."""
    drafts = saved_drafts.Drafts(gmail)
    drafts.put(saved_drafts._written())
    first = saved_drafts._opened(client, _source("dm1"))
    old = _schedule(client, agent, saved_drafts._propose(client, "send_email", first).json())
    saved = saved_drafts._confirm(client, saved_drafts._propose(client, "save_draft", first))
    assert saved.status_code == 200, saved.text
    again = {**first, **saved.json()["result"]["saved"]}
    if not ended:
        # Closed right here, the window says on return that the old time does not hold.
        assert saved_drafts._opened(client, again["source"])["scheduled"]["changed"] is True
    offered_old = agent.delivery.offer.call_args
    new = _schedule(
        client,
        agent,
        saved_drafts._propose(client, "send_email", again).json(),
        due=agent.now + 9000,
    )
    assert new.status_code == 200, new.text
    offered_new = agent.delivery.offer.call_args
    if ended:
        cancel = {"schedule_id": old.json()["id"], "revision": old.json()["revision"]}
        cancel |= {"operation": "cancel", "confirmed": False}
        assert client.post(f"{TASKS}/control", headers=SESSION, json=cancel).status_code == 200
    else:
        agent.delivery.offer.call_args_list.append(offered_old)
        assert (await agent.due(old.json()))["state"] == "needs_review"
    assert gmail.sent == []
    agent.delivery.offer.call_args_list.append(offered_new)
    assert (await agent.due(new.json()))["state"] == "completed"
    assert len(gmail.sent) == 1
