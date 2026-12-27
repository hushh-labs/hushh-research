"""The default Overview read: the whole window is listed, then three requests, one for each section.

The mailbox, store and stand-in model are those of test_private_mail_sync. Messages are synthetic.
"""

import json

import pytest

from hushh_mcp.services import mail_ai_policy, mail_rules
from hushh_mcp.services import mail_overview_brief as brief
from hushh_mcp.services import private_mail_brief_batches as batches
from hushh_mcp.services.mail_overview import MailOverviewError
from tests.test_private_mail_sync import DAY, NOW, Mailbox, Model, pod, questions, sync

SECTIONS = {"attention", "reminders", "updates"}


@pytest.fixture(autouse=True)
def _defaults(monkeypatch):
    # Nothing is set: this is what a private agent does without any configuration.
    monkeypatch.delenv("MAIL_ONE_REQUEST_ENABLED", raising=False)
    monkeypatch.delenv("MAIL_OVERVIEW_AI_REQUESTS", raising=False)
    batches.forget_assessments()
    yield
    batches.forget_assessments()


class Sections:
    def __init__(self, monkeypatch):
        self.model = Model(monkeypatch)
        self.requests, self.failing = [], set()
        self.code = "BRIEF_UNAVAILABLE"
        monkeypatch.setattr(batches.brief, "run_group_gene", self)

    async def __call__(self, prompt, user_id, consent_token, *, model, usage, section):
        self.requests.append((section, json.loads(prompt)))
        if section in self.failing:
            raise MailOverviewError(self.code, "No.", 503)
        answer = await self.model(prompt)
        return {
            key: value
            for key, value in answer.items()
            if key in (*brief.SECTION_TASKS[section][0], "threads")
        }


def read(box, store, *, at=NOW, **options):
    return sync(box, store, wall=lambda: at, **options)


@pytest.mark.asyncio
async def test_all_mail_is_listed_then_each_section_is_asked_once(monkeypatch):
    asked, listed = Sections(monkeypatch), []
    box, (_log, store) = Mailbox(page=5), pod()
    questions(box, 23)
    reader = box.reader

    def watched():
        inner = reader()
        scan = inner.scan_page

        async def scan_page(**kwargs):
            listed.append(len(asked.requests))
            return await scan(**kwargs)

        inner.scan_page = scan_page
        return inner

    box.reader = watched
    frames = await read(box, store)

    assert len(listed) > 1 and set(listed) == {0}
    assert len(asked.requests) == 3 and {name for name, _ in asked.requests} == SECTIONS
    # The same mail, all of it, went to each.
    assert all(prompt == asked.requests[0][1] for _, prompt in asked.requests)
    assert len({m["thread"] for m in asked.requests[0][1]["messages"]}) == 23
    assert {len(frame["attention"]) for frame in frames} == {0, 23}
    assert frames[-1]["pending"]["count"] == 0

    batches.forget_assessments()
    await read(box, store, at=NOW + 3 * DAY)
    assert len(asked.requests) == 3


@pytest.mark.asyncio
async def test_a_longer_period_is_listed_in_full_before_it_is_read(monkeypatch):
    asked = Sections(monkeypatch)
    box, (_log, store) = Mailbox(page=2), pod()
    questions(box, 2)
    for index in range(6):
        box.add(f"old{index}", f"t-old{index}", text="Synthetic question", days=10 + index)
    await read(box, store)
    assert len(asked.requests) == 3

    counts = []
    for turn in range(12):
        last = (await read(box, store, at=NOW + 10 + turn, history_days=30))[-1]
        counts.append(len(asked.requests))
        if len(last["attention"]) == 8:
            break
    assert len(last["attention"]) == 8 and last["pending"]["count"] == 0
    assert set(counts) == {3, 6} and counts.count(3) > 1
    assert len({m["thread"] for m in asked.requests[-1][1]["messages"]}) == 6


@pytest.mark.asyncio
@pytest.mark.parametrize("section", sorted(SECTIONS))
async def test_one_failed_section_saves_nothing_and_waits_for_try_again(monkeypatch, section):
    asked = Sections(monkeypatch)
    asked.failing = {section}
    box, (_log, store) = Mailbox(), pod()
    questions(box, 4)
    first = (await read(box, store))[-1]
    assert len(asked.requests) == 3 and not first["attention"]
    assert first["pending"]["count"] == 4 and first["pending"]["failed"]
    await read(box, store, at=NOW + 600)
    assert len(asked.requests) == 3

    asked.failing = set()
    last = (await read(box, store, at=NOW + 610, read_now=True))[-1]
    assert len(asked.requests) == 6 and len(last["attention"]) == 4


@pytest.mark.asyncio
async def test_no_credit_in_one_section_is_said(monkeypatch):
    asked = Sections(monkeypatch)
    asked.failing, asked.code = {"updates"}, batches.AI_CREDIT_EXHAUSTED
    box, (_log, store) = Mailbox(), pod()
    questions(box, 2)
    with pytest.raises(MailOverviewError) as raised:
        await read(box, store)
    assert raised.value.code == batches.AI_CREDIT_EXHAUSTED


@pytest.mark.asyncio
async def test_rules_never_answer_in_place_of_the_ai(monkeypatch):
    asked = Sections(monkeypatch)
    monkeypatch.setattr(mail_rules, "settle", lambda packet: pytest.fail("a rule answered"))
    box, (_log, store) = Mailbox(), pod()
    questions(box, 3)
    await read(box, store)
    box.add("new", "t-new", text="Synthetic question", days=-0.0001)
    await read(box, store, at=NOW + 7200)
    assert len(asked.requests) == 6


def test_a_reply_to_a_tracked_follow_up_keeps_its_own_check(monkeypatch):
    assert mail_ai_policy.mail_one_request_enabled()
    assert not mail_ai_policy.followups_wait_for_group_read()
    monkeypatch.setenv("MAIL_OVERVIEW_AI_REQUESTS", "1")
    assert mail_ai_policy.followups_wait_for_group_read()


def test_merged_answer_takes_each_part_from_the_request_asked_for_it():
    def said(*verdicts):
        return [{"thread": f"t{i + 1}", "verdict": v} for i, v in enumerate(verdicts)]

    merged = brief.merge_sections(
        {
            "attention": {
                "attention": ["a"],
                "updates": ["wrong"],
                "links": [{"target": "a0"}, {"target": "f1"}, {"target": "r0"}],
                "settled": ["s"],
                "threads": said("needs_owner", "nothing", "nothing", "nothing"),
            },
            "reminders": {
                "reminders": ["r"],
                "links": [{"target": "r0", "own": True}, {"target": "a0"}, {"target": "f1"}],
                "threads": said("nothing", "nothing", "need_earlier_messages"),
            },
            "updates": {
                "updates": ["u"],
                "threads": said("nothing", "update", "nothing", "nothing"),
            },
        }
    )
    assert (merged["attention"], merged["updates"], merged["reminders"]) == (["a"], ["u"], ["r"])
    assert merged["links"] == [{"target": "a0"}, {"target": "f1"}, {"target": "r0", "own": True}]
    # t4 was not read by the reminders request, so it does not count as read.
    assert merged["threads"] == said("needs_owner", "update", "need_earlier_messages")


@pytest.mark.asyncio
@pytest.mark.parametrize("section", sorted(SECTIONS))
async def test_a_section_request_can_only_answer_its_section(monkeypatch, section):
    seen = {}

    def build(gene, *, output_schema, **_):
        seen.update(schema=output_schema, instruction=gene.system_instruction)
        return type("Agent", (), {})()

    async def run(agent, **_):
        return {section: [], "threads": []}

    monkeypatch.setattr(brief, "build_single_turn_agent", build)
    monkeypatch.setattr(brief, "run_single_turn", run)
    assert await brief.run_group_gene("{}", "owner", "consent", section=section)
    keys = set(seen["schema"]["properties"])
    assert keys & SECTIONS == {section} and set(seen["schema"]["required"]) <= keys
    assert f"Answer only {section}" in seen["instruction"]
