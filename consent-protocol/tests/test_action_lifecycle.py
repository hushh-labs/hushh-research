"""Only a receipt makes an action real. A draft never becomes a memory of something done."""

from __future__ import annotations

from types import SimpleNamespace

import pytest
from google.adk.events import Event
from google.adk.sessions import Session
from google.genai import types

from hushh_mcp.hushh_adk.manifest import ManifestLoader
from hushh_mcp.one_adk.action_lifecycle import (
    PAST_ACTIONS_RULE,
    claims_action_happened,
    lasting_events,
    recallable,
    receipt_turns,
    stage_note,
    turn_stages,
)
from hushh_mcp.one_adk.agent_memory_instruction import agent_memory_instruction
from hushh_mcp.one_adk.chat_memory import summary_snapshot
from hushh_mcp.one_adk.rolling_horizon import compile_rolling_thread_digest


def said(turn, author, text):
    role = "user" if author == "user" else "model"
    return Event(
        id=f"{turn}-{author}-{abs(hash(text)) % 10**8}",
        author=author,
        invocation_id=turn,
        content=types.Content(role=role, parts=[types.Part(text=text)]),
    )


def used(turn, tool, response, **args):
    return [
        Event(
            author="one",
            invocation_id=turn,
            content=types.Content(
                role="model",
                parts=[types.Part(function_call=types.FunctionCall(name=tool, args=args))],
            ),
        ),
        Event(
            author="one",
            invocation_id=turn,
            content=types.Content(
                role="user",
                parts=[
                    types.Part(
                        function_response=types.FunctionResponse(name=tool, response=response)
                    )
                ],
            ),
        ),
    ]


READY = {"status": "confirmation_required"}
MANGO = [
    said("t1", "user", "meet giri jhumma ankit at 5"),
    *used("t1", "propose_calendar_event", READY),
    said("t1", "one", "Project Mango is ready for 5 PM."),
    said("t2", "user", "giri ko hata do"),
    *used("t2", "propose_calendar_event", READY),
    said("t2", "one", "Project Mango is with Jhumma and Ankit."),
    said("t3", "user", "what's the capital of Peru?"),
    said("t3", "one", "Lima. Project Mango is still waiting for you."),
]


def texts(events):
    return [p.text for e in events for p in e.content.parts if p.text]


@pytest.mark.parametrize(
    ("tool", "args", "response", "stage"),
    [
        ("propose_calendar_event", {}, READY, ("calendar", "draft_prepared")),
        (
            "propose_calendar_event",
            {},
            {"status": "input_required"},
            ("calendar", "pending_clarification"),
        ),
        ("propose_calendar_event", {}, {"status": "failed"}, ("calendar", "discussed")),
        # A preparing tool can't make its own draft real, whatever word it returns.
        ("propose_calendar_event", {}, {"status": "confirmed"}, ("calendar", "draft_prepared")),
        ("open_gmail_email_draft", {}, {"status": "sent"}, ("email", "draft_prepared")),
        (
            "confirm_prepared_calendar_proposal",
            {},
            {"status": "confirmed"},
            ("calendar", "completed"),
        ),
        (
            "propose_app_action",
            {"action_id": "connect.send_request"},
            {"status": "confirm_pending"},
            ("connections", "draft_prepared"),
        ),
        (
            "propose_app_action",
            {"action_id": "location.share_selected"},
            {"status": "cancelled"},
            ("location", "cancelled"),
        ),
    ],
)
def test_the_stage_comes_from_the_tool_and_never_from_words(tool, args, response, stage):
    events = [said("t", "one", "Done, it is booked and sent!"), *used("t", tool, response, **args)]
    assert turn_stages(events) == {"t": stage}


def test_opening_a_screen_is_not_an_outside_action():
    events = used("t", "propose_app_action", {"status": "ok"}, action_id="connect.open_people")
    assert turn_stages(events) == {}


def test_a_draft_never_reaches_what_other_chats_remember():
    assert texts(lasting_events(MANGO)) == ["what's the capital of Peru?"]


def test_a_receipt_is_remembered_and_ends_the_draft():
    done = [
        *MANGO,
        said("t4", "user", "yes book it"),
        *used("t4", "confirm_prepared_calendar_proposal", {"status": "confirmed"}),
        said("t4", "one", "Project Mango is booked."),
        said("t5", "one", "Anything else?"),
    ]
    assert texts(lasting_events(done))[-2:] == ["Project Mango is booked.", "Anything else?"]


def test_chats_without_actions_are_kept_unchanged():
    events = [said("a", "user", "I am vegetarian"), said("a", "one", "Got it, vegetarian.")]
    assert lasting_events(events) is events


async def test_private_pod_memory_never_stores_the_draft(monkeypatch):
    from hushh_mcp.one_adk import pod_chat_memory

    stored = []

    class Service:
        async def add_session_to_memory(self, session):
            stored.extend(texts(session.events))

    async def allowed():
        return None

    memory = SimpleNamespace(
        context=SimpleNamespace(owner="owner", hushh_id="one", require_access=allowed),
        service=Service(),
    )
    session = Session(id="s", app_name="one", user_id="owner", events=MANGO, state={})
    add = pod_chat_memory.PodChatMemory._add_session_to_memory_with_status
    assert await add(memory, session) is True
    assert stored == ["what's the capital of Peru?"]


CLAIM = "Project Mango is scheduled for 5 PM."
CANCELLED = [
    said("t1", "user", "meet giri at 5"),
    *used("t1", "propose_calendar_event", READY),
    said("t1", "one", "Project Mango is ready to review."),
    said("t2", "user", "add ankit"),
    *used("t2", "propose_calendar_event", {"status": "input_required"}),
    said("t2", "one", "Which Ankit?"),
    said("t3", "user", "cancel it"),
    *used("t3", "propose_calendar_event", {"status": "cancelled"}),
    said("t3", "one", "Okay, nothing was booked."),
]


def _pod(bank=None):
    """The pod's own memory service, as every classic writer and reader reaches it."""
    from hushh_mcp.services.pod_memory_service import build_pod_memory_service

    return build_pod_memory_service(
        hushh_id="one", pod_key=b"k" * 32, bank=bank, provider_consent=bank is not None
    )


def _chat(events):
    return Session(id="s", app_name="one", user_id="owner", events=events, state={})


async def _commit(service, events, earlier=()):
    """One finished turn, saved the way the Private Pod saves it."""
    from hushh_mcp.one_adk import pod_chat_memory

    async def allowed():
        return None

    async def get_session(**_kwargs):
        return _chat(events)

    context = SimpleNamespace(
        owner="owner",
        hushh_id="one",
        require_access=allowed,
        sessions=SimpleNamespace(get_session=get_session),
    )
    memory = pod_chat_memory.PodChatMemory(context, service)
    memory._prior_event_ids = {event.id for event in earlier}
    await memory.commit(SimpleNamespace(thread_id="s"))
    return memory


async def _fresh_chat_recall(service, query="project mango scheduled"):
    """Everything classic memory would tell a brand new chat."""
    found = await service.search_memory(app_name="one", user_id="one", query=query)
    recalled = [part.text for entry in found.memories for part in entry.content.parts]
    return "\n".join([*recalled, await service.digest(4000)])


async def test_a_later_turn_still_knows_the_draft_was_never_booked():
    # "It's all arranged" makes no claim the words alone would show, so only the draft and
    # its cancellation, in turns that were already saved, tell it apart.
    service = _pod()
    late = [said("t4", "user", "thanks"), said("t4", "one", "Project Mango is all arranged!")]
    await _commit(service, [*CANCELLED, *late], earlier=CANCELLED)
    recalled = await _fresh_chat_recall(service, "project mango thanks arranged")
    assert "thanks" in recalled and "Mango" not in recalled


@pytest.mark.parametrize("door", ["chat", "session", "raw record", "saved fact"])
async def test_a_scheduled_claim_without_a_receipt_is_never_recalled(door):
    # The draft, the open question and the cancellation are all gone. Only the claim is left.
    service = _pod()
    claim = [said("t9", "one", CLAIM)]
    if door == "chat":
        await _commit(service, claim)
    elif door == "session":
        await service.add_session_to_memory(_chat(claim).model_copy(update={"user_id": "one"}))
    elif door == "raw record":
        for author in ("one", None, "memory_bank"):
            service.store.add(text=CLAIM, author=author)
    else:
        await service.remember(CLAIM)
    assert "Mango" not in await _fresh_chat_recall(service)


async def test_a_provider_that_paraphrases_the_claim_is_not_believed():
    from google.adk.memory.base_memory_service import SearchMemoryResponse
    from google.adk.memory.memory_entry import MemoryEntry

    seen = []

    class Bank:
        async def add_session_to_memory(self, session):
            seen.extend(texts(session.events))

        async def search_memory(self, **_kwargs):
            told = [CLAIM, "The owner likes tea."]
            return SearchMemoryResponse(
                memories=[
                    MemoryEntry(content=types.Content(parts=[types.Part(text=one)])) for one in told
                ]
            )

    service = _pod(Bank())
    await _commit(service, [said("a", "user", "I like tea"), said("b", "one", CLAIM)])
    assert seen == ["I like tea"]
    recalled = await _fresh_chat_recall(service)
    assert "tea" in recalled and "Mango" not in recalled


async def test_a_meeting_with_a_receipt_is_still_recalled():
    service = _pod()
    booked = [
        *CANCELLED,
        said("t5", "user", "book Project Mango at 5 after all"),
        *used("t5", "propose_calendar_event", READY),
        *used("t5", "confirm_prepared_calendar_proposal", {"status": "confirmed"}),
        said("t5", "one", CLAIM),
    ]
    await _commit(service, booked, earlier=CANCELLED)
    assert CLAIM in await _fresh_chat_recall(service)


async def test_what_the_owner_said_about_their_own_life_is_kept():
    service = _pod()
    await _commit(service, [said("a", "user", "my flight to Goa is booked for the 12th")])
    assert "Goa" in await _fresh_chat_recall(service, "flight goa")


def test_one_receipt_does_not_cover_an_unfinished_second_action():
    events = [
        *used("t", "open_gmail_email_draft", {"status": "draft_opened"}),
        *used("t", "confirm_prepared_calendar_proposal", {"status": "confirmed"}),
        said("t", "one", "Booked, and the email was sent."),
    ]
    assert receipt_turns(events) == frozenset()
    assert texts(lasting_events(events)) == []


@pytest.mark.parametrize(
    "text",
    [
        "I've booked it.",
        "Invite sent to Giri.",
        "It's on your calendar.",
        "The review is completed.",
        "Mango book ho gaya",
        "mail bhej diya",
        "मीटिंग बुक हो गई",
    ],
)
def test_words_that_need_a_receipt(text):
    assert claims_action_happened(text)
    assert not recallable(text, author=None, receipt=False)
    assert recallable(text, author=None, receipt=True)


def test_a_reviewed_fact_never_claims_an_action():
    from hushh_mcp.one_adk.memory_review_tools import MemoryReviewSink

    sink = MemoryReviewSink(known_ids=frozenset({"old"}))
    refused = {"status": "refused", "reason": "action_claim_needs_receipt"}
    assert sink.remember(CLAIM) == refused
    assert sink.supersede("old", CLAIM) == refused
    assert sink.propose_pkm_fact("work", CLAIM) == refused
    assert sink.remember("The owner works with Giri.")["status"] == "queued"


def _long_chat():
    chatter = [
        event
        for index in range(40)
        for event in (
            said(f"c{index}", "user", f"question {index}"),
            said(f"c{index}", "one", f"answer {index}"),
        )
    ]
    return [*MANGO, *chatter]


def test_the_chat_summary_reads_each_draft_with_its_stage():
    session = Session(id="s", app_name="one", user_id="owner", events=_long_chat(), state={})
    messages = [m["content"] for m in summary_snapshot(session)["messages"]]
    draft = stage_note("draft_prepared", "calendar")
    assert f"{draft} Project Mango is ready for 5 PM." in messages
    assert "meet giri jhumma ankit at 5" in messages  # The owner's words are not changed.


def test_the_rolling_digest_never_calls_a_reply_an_outcome():
    digest, _ = compile_rolling_thread_digest(_long_chat(), {})
    assert "Outcome:" not in digest
    line = next(one for one in digest.splitlines() if "Project Mango is ready" in one)
    assert "not booked, sent, shared or connected here" in line


def test_every_reader_of_saved_memory_is_told_it_is_no_proof():
    assert PAST_ACTIONS_RULE in agent_memory_instruction(True, "The owner likes tea.")
    assert agent_memory_instruction(False, "") == ""


@pytest.mark.parametrize(
    ("agent", "words"),
    [
        ("chat_memory_manager", ["[Verified receipt]", "[Unfinished request]"]),
        ("chat_stm", ["done, with a receipt", "asked for or"]),
    ],
)
def test_the_memory_writers_know_a_request_is_not_an_event(agent, words):
    import hushh_mcp.agents as agents

    manifest = ManifestLoader.load(f"{agents.__path__[0]}/{agent}/agent.yaml")
    assert all(word in manifest.system_instruction for word in words)


PEANUTS = "I am allergic to peanuts. Email Dana that I will be late"
EMAIL_TURN = ("open_gmail_email_draft", "gmail_mailbox", {"action": "send_draft"})
CALENDAR_TURN = ("propose_calendar_event", "calendar", {"action": "create", "plan": {}})


@pytest.fixture
def proposals(monkeypatch, tmp_path):
    """The pod's own sealed log of prepared changes and how each one ended."""
    from hushh_mcp.services.pod_action_proposals import (
        PodActionProposalStore,
        bind_pod_action_proposals,
    )
    from hushh_mcp.services.pod_commit_log import LocalObjectStore, PodCommitLog

    monkeypatch.setenv("HUSSH_ID", "one")
    log = PodCommitLog(LocalObjectStore(str(tmp_path / "s")), b"\x21" * 32, owner_id="one")
    with bind_pod_action_proposals(PodActionProposalStore(log_resolver=lambda: log)) as store:
        yield store


async def _drafted(proposals, turn, text, tool, kind, payload, owner="owner"):
    """One turn that ends with a card on screen, as the saved chat keeps it."""
    from hushh_mcp.one_adk.external_read_projection import durable_external_read_projection

    issued = await proposals.issue(kind=kind, owner_id=owner, payload=payload)
    result = {
        "status": "draft_opened" if kind == "gmail_mailbox" else "confirmation_required",
        "proposal_id": issued["proposal_id"],
        "draft": {"to": "dana@example.com"},
    }
    events = [
        said(turn, "user", text),
        *used(turn, tool, result),
        said(turn, "one", "Your note to Dana is ready to review."),
    ]
    saved = durable_external_read_projection(_chat(events)).events
    assert "dana@example.com" not in repr(saved)
    return issued["proposal_id"], saved


async def _tapped(proposals, draft_id, kind, status="executed"):
    """The app's button. It sends an email under a new proposal that names the draft."""
    if kind == "gmail_mailbox":
        payload = {"action": "send_email", "draft_key": draft_id}
        sent = await proposals.issue(kind=kind, owner_id="owner", payload=payload)
        draft_id = sent["proposal_id"]
    await proposals.settle(proposal_id=draft_id, status=status)


LATER = [
    said("t2", "user", "what's the capital of Peru?"),
    said("t2", "one", "The capital is Lima."),
    said("t3", "user", "and how is Dana doing?"),
    said("t3", "one", "Dana got your note."),
]


@pytest.mark.parametrize("turn", [EMAIL_TURN, CALENDAR_TURN], ids=["Send", "Add to Calendar"])
async def test_a_card_tapped_in_the_app_settles_the_action(proposals, turn):
    draft_id, drafted = await _drafted(proposals, "t1", PEANUTS, *turn)
    await _tapped(proposals, draft_id, turn[1])
    service = _pod()
    await _commit(service, [*drafted, *LATER], earlier=drafted)
    recalled = await _fresh_chat_recall(service, "capital Peru Lima Dana note")
    assert "The capital is Lima." in recalled and "Dana got your note." in recalled


@pytest.mark.parametrize("status", [None, "failed", "uncertain", "expired"])
async def test_only_a_receipt_from_the_pods_own_log_settles_a_tap(proposals, status):
    draft_id, drafted = await _drafted(proposals, "t1", PEANUTS, *EMAIL_TURN)
    if status:
        await _tapped(proposals, draft_id, "gmail_mailbox", status)
    service = _pod()
    await _commit(service, [*drafted, *LATER], earlier=drafted)
    recalled = await _fresh_chat_recall(service, "capital Peru Lima Dana note")
    # An unrelated answer is kept either way. One about the open draft is not.
    assert "The capital is Lima." in recalled and "Dana got your note." not in recalled


async def test_someone_elses_receipt_settles_nothing(proposals):
    draft_id, _ = await _drafted(proposals, "t1", PEANUTS, *CALENDAR_TURN, owner="other")
    await proposals.settle(proposal_id=draft_id, status="executed")
    assert await proposals.carried_out(owner_id="owner", proposal_ids={draft_id}) == frozenset()
    assert await proposals.carried_out(owner_id="other", proposal_ids={draft_id}) == {draft_id}


async def test_an_unreadable_log_leaves_the_draft_unfinished():
    from hushh_mcp.one_adk.action_lifecycle import with_app_receipts

    class Unreadable:
        async def carried_out(self, **_kwargs):
            raise RuntimeError("storage is down")

    from hushh_mcp.services.pod_action_proposals import bind_pod_action_proposals

    events = used("t", "propose_calendar_event", {**READY, "proposal_id": "gcal_x"})
    with bind_pod_action_proposals(Unreadable()):
        assert receipt_turns(await with_app_receipts(events, owner="owner")) == frozenset()


async def test_a_fact_told_beside_an_unsent_email_is_kept_and_labelled(proposals):
    _, drafted = await _drafted(proposals, "t1", PEANUTS, *EMAIL_TURN)
    drafted.append(said("t1", "one", "The email to Dana was sent."))
    service = _pod()
    await _commit(service, drafted)
    recalled = await _fresh_chat_recall(service, "allergic peanuts email Dana late")
    assert "[Unfinished request] I am allergic to peanuts." in recalled
    assert "Dana" not in recalled and "sent" not in recalled


@pytest.mark.parametrize(
    ("text", "kept"),
    [
        ("Book 30 min with Giri. My manager is Dana!", ["My manager is Dana!"]),
        ("i'm allergic to nuts\nemail dana", ["i'm allergic to nuts"]),
        ("remember that I hate mornings. meet giri at 5", ["remember that I hate mornings."]),
        ("meet giri at 5", []),
        ("Is my manager free at 5? Email Dana", []),
        ("giri ko hata do", []),
        ("Project Mango is scheduled for 5 PM. Add Giri", []),
    ],
)
def test_only_facts_about_the_owner_outlive_an_unfinished_turn(text, kept):
    events = [said("t", "user", text), *used("t", "propose_calendar_event", READY)]
    assert texts(lasting_events(events)) == [f"[Unfinished request] {fact}" for fact in kept]
    assert events[0].content.parts[0].text == text


def test_a_finished_email_does_not_free_words_about_an_open_meeting():
    done = {**READY, "status": "confirmed"}
    events = [
        *MANGO[:4],
        said("t4", "user", "email Dana hello"),
        *used("t4", "open_gmail_email_draft", READY),
        *used("t5", "confirm_prepared_calendar_proposal", done),
        said("t6", "one", "Mango is all arranged."),
        said("t7", "one", "Dana is all set."),
        said("t8", "one", "Santiago is the capital."),
    ]
    assert texts(lasting_events(events)) == ["Mango is all arranged.", "Santiago is the capital."]
