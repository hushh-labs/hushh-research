"""One-request reading of a private mailbox: how many AI requests are made, and what waits.

The mailbox, store and stand-in model are those of test_private_mail_sync. Messages are synthetic.
"""

import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from hushh_mcp.services import mail_overview_brief as brief
from hushh_mcp.services import pod_mail_sync_state as state
from hushh_mcp.services import private_mail_brief_batches as batches
from hushh_mcp.services.mail_overview import MailOverviewError
from hushh_mcp.services.mail_source_identity import open_source_id
from hushh_mcp.services.pod_mail_sync_state import LEDGER_KEY
from tests.test_private_mail_sync import DAY, KEY, NOW, Mailbox, Model, pod, questions, sync


@pytest.fixture(autouse=True)
def _switch_on(monkeypatch):
    monkeypatch.setenv("MAIL_ONE_REQUEST_ENABLED", "true")
    monkeypatch.setenv("MAIL_OVERVIEW_AI_REQUESTS", "1")
    batches.forget_assessments()
    yield
    batches.forget_assessments()


class Group:
    """Counts the big requests and answers them with the usual stand-in."""

    def __init__(self, monkeypatch, *, failing=False, silent=False):
        self.model = Model(monkeypatch)
        self.requests, self.failing, self.silent = [], failing, silent
        monkeypatch.setattr(batches.brief, "run_group_gene", self)

    async def __call__(self, prompt, user_id, consent_token, *, model, usage):
        self.requests.append(json.loads(prompt))
        usage["in"] += 100
        usage["out"] += 10
        if self.failing:
            raise MailOverviewError("BRIEF_UNAVAILABLE", "No.", 503)
        answer = await self.model(prompt)
        if self.silent:
            answer.update(threads=[], attention=[], updates=[], reminders=[])
        return answer


def read(box, store, *, at=NOW, **options):
    return sync(box, store, wall=lambda: at, **options)


@pytest.mark.asyncio
async def test_nothing_is_asked_until_the_window_is_listed_then_one_request(monkeypatch, caplog):
    group = Group(monkeypatch)
    box, (_log, store) = Mailbox(page=5), pod()
    questions(box, 23)
    asked_while_listing = []
    reader = box.reader

    def watched():
        inner = reader()
        scan = inner.scan_page

        async def scan_page(**kwargs):
            asked_while_listing.append(len(group.requests))
            return await scan(**kwargs)

        inner.scan_page = scan_page
        return inner

    box.reader = watched
    caplog.set_level("INFO")
    ticks = iter(range(0, 10_000, 10))
    frames = []
    for _ in range(10):  # several short runs: the listing is paused and carried on
        frames += await read(box, store, clock=lambda: next(ticks))
        if frames[-1]["scan"]["complete"]:
            break

    assert len(asked_while_listing) == 5 and set(asked_while_listing) == {0}
    assert len(group.requests) == 1
    assert len({m["thread"] for m in group.requests[0]["messages"]}) == 23
    # Unchanging text first, mail last.
    keys = list(group.requests[0])
    assert keys[0] == "note" and keys[-1] == "messages"
    # Progress carries a count; the cards appear together.
    assert any(f["scan"]["checked"] and not f["attention"] for f in frames)
    assert {len(f["attention"]) for f in frames} == {0, 23}
    assert frames[-1]["pending"]["count"] == 0 and not frames[-1]["pending"]["failed"]
    assert "private_mail_one_request requests=1 tokens_in=100 tokens_out=10" in caplog.text


@pytest.mark.asyncio
async def test_reopening_with_nothing_new_asks_nothing(monkeypatch):
    group = Group(monkeypatch)
    box, (_log, store) = Mailbox(), pod()
    questions(box, 8)
    await read(box, store)
    for later in (5, 3600, 3 * DAY):
        batches.forget_assessments()
        last = (await read(box, store, at=NOW + later))[-1]
        assert len(last["attention"]) == 8 and last["pending"]["count"] == 0
    assert len(group.requests) == 1


@pytest.mark.asyncio
async def test_a_huge_mailbox_takes_at_most_three_requests_and_says_what_waits(monkeypatch):
    monkeypatch.setattr(batches, "GROUP_MESSAGES", 4)
    group = Group(monkeypatch)
    box, (_log, store) = Mailbox(), pod()
    questions(box, 30)
    box.label("m00029", add=("STARRED",))

    first = (await read(box, store))[-1]
    assert len(group.requests) == 3
    assert first["pending"]["count"] == 18 and len(first["attention"]) == 12
    # The starred one is read first although it is the oldest.
    assert any(m.get("starred") for request in group.requests for m in request["messages"])

    # What did not fit is waiting mail: after the pause one group request reads more of it.
    again = (await read(box, store, at=NOW + 7200))[-1]
    assert len(group.requests) == 4 and again["pending"]["count"] == 14

    more = (await read(box, store, at=NOW + 7300, read_now=True))[-1]
    assert len(group.requests) == 5 and more["pending"]["count"] == 10
    assert len(more["attention"]) == 20


@pytest.mark.asyncio
async def test_a_failure_keeps_what_was_saved_and_is_not_repeated_for_an_hour(monkeypatch):
    monkeypatch.setattr(batches, "GROUP_MESSAGES", 4)
    group = Group(monkeypatch, failing=True)
    box, (_log, store) = Mailbox(), pod()
    questions(box, 30)

    first = (await read(box, store))[-1]
    assert len(group.requests) == 3 and first["scan"]["complete"]
    assert first["pending"]["count"] == 30 and first["pending"]["failed"]
    # Mail nobody read is not "nothing needs you", while Gmail itself is up to date.
    assert first["coverage"]["may_be_partial"] and first["coverage"]["sync_complete"]
    assert first["pending"]["next_at"]

    box.add("new", "t-new", text="Synthetic question")
    for later in (5, 600, 3500):
        await read(box, store, at=NOW + later)
    assert len(group.requests) == 3 and not group.model.prompts

    group.failing = False
    after = (await read(box, store, at=NOW + 3700))[-1]
    assert len(group.requests) == 6 and len(after["attention"]) == 12
    assert after["pending"]["count"] == 19 and not after["pending"]["failed"]
    assert after["coverage"]["may_be_partial"]


@pytest.mark.asyncio
async def test_try_again_asks_at_once_after_a_failure(monkeypatch):
    group = Group(monkeypatch, failing=True)
    box, (_log, store) = Mailbox(), pod()
    questions(box, 5)
    await read(box, store)
    group.failing = False
    last = (await read(box, store, at=NOW + 5, read_now=True))[-1]
    assert len(group.requests) == 2 and len(last["attention"]) == 5


@pytest.mark.asyncio
async def test_an_answer_that_decides_nothing_is_not_asked_again_or_dropped(monkeypatch):
    group = Group(monkeypatch, silent=True)
    box, (_log, store) = Mailbox(), pod()
    questions(box, 7)
    last = (await read(box, store))[-1]
    assert len(group.requests) == 1
    assert last["pending"]["count"] == 7 and not last["attention"]
    # The owner can see which ones wait: a sealed name for each, never Gmail's own.
    named = last["pending"]["conversations"]
    opened = [open_source_id(row["source"], key=KEY, owner_user_id="owner") for row in named]
    assert {source.message_id for source in opened} == {f"t{n:05d}" for n in range(7)}
    assert {source.account for source in opened} == {"grant"}
    assert [row["emails"] for row in named] == [1] * 7 and "t0000" not in json.dumps(last)


@pytest.mark.asyncio
async def test_saved_results_stay_while_a_new_model_reads_the_window_again(monkeypatch):
    group = Group(monkeypatch)
    box, (_log, store) = Mailbox(), pod()
    questions(box, 5)
    await read(box, store)
    monkeypatch.setattr(batches, "model_identity", lambda: "another-model")
    group.failing = True
    failed = (await read(box, store, at=NOW + 2000))[-1]
    assert len(failed["attention"]) == 5 and failed["pending"]["count"] == 5
    group.failing = False
    done = (await read(box, store, at=NOW + 2010, read_now=True))[-1]
    assert len(group.requests) == 3 and len(done["attention"]) == 5
    assert done["pending"]["count"] == 0 and not done["coverage"]["may_be_partial"]


@pytest.mark.asyncio
async def test_no_credit_is_said_and_the_mail_still_waits(monkeypatch):
    async def broke(*args, **kwargs):
        raise MailOverviewError(batches.AI_CREDIT_EXHAUSTED, "No credit.", 402)

    Group(monkeypatch)
    monkeypatch.setattr(batches.brief, "run_group_gene", broke)
    box, (_log, store) = Mailbox(), pod()
    questions(box, 3)
    with pytest.raises(MailOverviewError):
        await read(box, store)
    ledger = await store.load("grant", "subject", "x", NOW)
    assert len(ledger.waiting) == 3 and ledger.read_after > NOW


@pytest.mark.asyncio
async def test_what_waits_is_stored_as_positions_never_message_text(monkeypatch):
    Group(monkeypatch, failing=True)
    box, (log, store) = Mailbox(), pod()
    box.add("m1", "t1", text="Synthetic question SECRET-BODY", subject="SECRET-SUBJECT")
    await read(box, store)
    saved = log._store.data[LEDGER_KEY].decode()
    assert "t1" in saved and "SECRET" not in saved


@pytest.mark.asyncio
async def test_with_the_switch_off_mail_is_read_in_batches_as_before(monkeypatch):
    monkeypatch.setenv("MAIL_ONE_REQUEST_ENABLED", "false")
    monkeypatch.setattr(state, "DEFAULT_WINDOW_DAYS", 21)
    group = Group(monkeypatch)
    box, (log, store) = Mailbox(), pod()
    questions(box, 40)
    last = (await read(box, store, read_now=True))[-1]
    assert not group.requests and len(group.model.prompts) > 1
    assert "pending" not in last
    saved = log._store.data[LEDGER_KEY].decode()
    assert not any(key in saved for key in ('"waiting"', '"readAfter"', '"firstRead"'))


@pytest.mark.asyncio
async def test_the_group_request_is_made_once_with_the_larger_cap(monkeypatch):
    calls = []

    async def run(agent, *, timeout_seconds, **_):
        calls.append((agent.generate_content_config.max_output_tokens, timeout_seconds))
        agent.after_model_callback(
            None,
            SimpleNamespace(
                partial=False,
                usage_metadata=SimpleNamespace(
                    prompt_token_count=7, candidates_token_count=2, thoughts_token_count=1
                ),
            ),
        )
        raise ValueError("cut off")

    monkeypatch.setattr(brief, "run_single_turn", run)
    usage = {"in": 0, "out": 0}
    with pytest.raises(MailOverviewError):
        await brief.run_group_gene("{}", "owner", "consent", usage=usage)
    assert calls == [(32_768, 240.0)] and usage == {"in": 7, "out": 3}


@pytest.mark.asyncio
async def test_a_screen_closed_during_the_read_does_not_ask_again_by_itself(monkeypatch):
    monkeypatch.setattr(batches, "_HEARTBEAT_SECONDS", 0.01)
    asked = []

    async def slow(*args, **kwargs):
        asked.append(1)
        await asyncio.sleep(60)

    Group(monkeypatch)
    monkeypatch.setattr(batches.brief, "run_group_gene", slow)
    box, (_log, store) = Mailbox(), pod()
    questions(box, 3)
    stream = batches.brief_batches(
        box.reader,
        AsyncMock(),
        "owner",
        "slot",
        "grant",
        KEY,
        "consent",
        object,
        subject="subject",
        store=store,
        wall=lambda: NOW,
    )
    async for frame in stream:
        # The stream keeps speaking while the answer is awaited; then the screen goes away.
        if asked and "pending" not in frame and frame["scan"]["checked"] == 3:
            break
    await stream.aclose()

    last = (await read(box, store, at=NOW + 60))[-1]
    assert len(asked) == 1
    assert last["pending"]["count"] == 3 and last["pending"]["failed"]
