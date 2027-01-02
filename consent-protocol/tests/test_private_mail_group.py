"""New mail and Follow-ups read in groups: when a group may run, how many requests it makes.

The clock is controlled and the model is a stand-in; mail is synthetic. Tests marked `joined` need
the one-request read in `private_mail_brief_batches` and are skipped without it.
"""

import asyncio
import json
from datetime import datetime, timezone

import pytest

from hushh_mcp.services import mail_group_policy as policy
from hushh_mcp.services import mail_group_read
from hushh_mcp.services import pod_mail_followups as mail
from hushh_mcp.services import pod_mail_sync_state as state
from hushh_mcp.services import private_mail_brief_batches as batches
from hushh_mcp.services.mail_overview import MailOverviewError
from hushh_mcp.services.mail_overview_brief import GROUP_TIMEOUT_SECONDS
from hushh_mcp.services.pod_mail_sync_state import LEDGER_KEY, SealedStore
from tests.test_pod_mail_followups import Elsewhere, elsewhere_row
from tests.test_private_mail_sync import NOW as _NOW
from tests.test_private_mail_sync import Mailbox, Model, pod, questions, sync

joined = pytest.mark.skipif(
    not hasattr(batches._Run, "read_together"), reason="needs the one-request read"
)

# Noon UTC on the simulated clock's day, so a few hours either way stays inside
# one day and stays ahead of questions(box, ...) placed 1 day before _NOW.
_NOON_DT = datetime.fromtimestamp(_NOW, tz=timezone.utc).replace(
    hour=12, minute=0, second=0, microsecond=0
)
NOON = _NOON_DT.timestamp()
DAY = _NOON_DT.strftime("%Y-%m-%d")
GAP = policy.GROUP_GAP_SECONDS


@pytest.fixture(autouse=True)
def _clean(monkeypatch):
    batches.forget_assessments()
    state._volatile._ledgers.clear()
    mail._CHECKED.clear()
    mail._SEARCHED.clear()
    mail._SAVED_FINDINGS.clear()
    yield
    batches.forget_assessments()
    state._volatile._ledgers.clear()
    mail._CHECKED.clear()
    mail._SEARCHED.clear()


@pytest.fixture
def switch(monkeypatch):
    monkeypatch.setenv("MAIL_ONE_REQUEST_ENABLED", "true")
    monkeypatch.setenv("MAIL_OVERVIEW_AI_REQUESTS", "1")


# -- the policy ----------------------------------------------------------------------------------


def _may(**over):
    values = dict(
        waiting={"a": [0, 5.0], "b": [2, 9.0], "c": [0, 1.0], "d": [1, 9.0]},
        record={},
        others=[],
        read_after=0.0,
        now=NOON,
        read_now=False,
        mail_open=True,
    )
    return policy.may_read_group(**{**values, **over})


def test_starred_then_important_then_the_longest_waiting_are_read_first():
    decision = _may()
    assert decision.run and decision.requests == 1 and decision.threads == ("b", "d", "c", "a")


@pytest.mark.parametrize(
    "over, reason, next_at",
    [
        (dict(waiting={}), "nothing_waiting", None),
        (dict(mail_open=False), "mail_closed", None),
        (dict(record={"busy": NOON + 1}), "already_reading", None),
        (dict(record={"busy": NOON + 1}, read_now=True), "already_reading", None),
        (dict(record={"last": NOON - 60}), "too_soon", NOON - 60 + GAP),
        (dict(read_after=NOON + 9), "too_soon", NOON + 9),
        (dict(record={"failed": NOON - 60}), "after_failure", NOON - 60 + 3600),
    ],
)
def test_an_automatic_read_waits(over, reason, next_at):
    decision = _may(**over)
    assert (decision.run, decision.reason, decision.next_at) == (False, reason, next_at)


def test_five_a_utc_day_across_mailboxes_and_read_now_is_outside_the_count():
    midnight = (NOON // 86400 + 1) * 86400
    full = dict(record={"day": DAY, "auto": 3}, others=[{"day": DAY, "auto": 2}])
    decision = _may(**full)
    assert (decision.reason, decision.next_at) == ("daily_limit", midnight)
    assert _may(**full, read_now=True).run
    assert _may(**full, now=midnight).run  # A new day.
    record = policy.claimed({"day": DAY, "auto": 5}, now=NOON, read_now=True)
    assert record["auto"] == 5 and record["busy"] > NOON


def test_the_lock_outlasts_the_slowest_read():
    assert policy.READ_LEASE_SECONDS > GROUP_TIMEOUT_SECONDS + 60


def test_a_read_that_asked_nothing_costs_nothing():
    before = {"day": DAY, "auto": 1, "last": NOON - GAP}
    claimed = policy.claimed(before, now=NOON, read_now=False)
    assert policy.released(claimed, before, now=NOON, asked=False, failed=False) == before
    failed = policy.released(claimed, before, now=NOON, asked=True, failed=True)
    assert failed["auto"] == 2 and failed["failed"] == NOON and "busy" not in failed


@pytest.mark.asyncio
async def test_two_devices_claiming_at_once_get_one_read():
    log, store = pod()
    other = SealedStore(log, owner="owner", hushh_id="hid")
    real = log._store.put_if_generation

    async def raced(key, blob, generation):
        await asyncio.sleep(0)  # Both have read before either writes.
        return await real(key, blob, generation)

    log._store.put_if_generation = raced

    def claim(record, others):
        decision = _may(record=record, others=others)
        if not decision.run:
            return None, False
        return policy.claimed(record, now=NOON, read_now=False), True

    got = await asyncio.gather(
        store.update_group("box", "subject", claim), other.update_group("box", "subject", claim)
    )
    assert sorted(got) == [False, True]


@pytest.mark.asyncio
async def test_saving_findings_keeps_the_group_record(switch):
    log, store = pod()
    await store.update_group("box", "subject", lambda record, others: ({"auto": 2}, None))
    ledger = await store.load("box", "subject", "rules", NOON)
    ledger.dirty = True
    assert await store.save(ledger)
    assert json.loads(log._store.data[LEDGER_KEY])["mailboxes"]["box"]["group"] == {"auto": 2}


# -- follow-ups ----------------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_a_file_from_the_right_person_is_shown_to_confirm_with_no_model(monkeypatch, switch):
    world = Elsewhere(monkeypatch, [elsewhere_row()])
    result = await world.check()
    assert result["source"] is None and result["arrived"]["filename"] == "agreement.pdf"
    world.gene.assert_not_awaited()
    mail._SEARCHED.clear()
    own_thread = Elsewhere(monkeypatch, [elsewhere_row()], thread="cafe")
    result = await own_thread.check()
    assert result["source"] is None
    own_thread.gene.assert_not_awaited()


@pytest.mark.asyncio
async def test_an_automatic_check_never_asks_and_check_now_asks_right_away(monkeypatch, switch):
    world = Elsewhere(monkeypatch, [elsewhere_row()])
    await world.check()
    assert world.gene.await_count == 0
    mail._SEARCHED.clear()
    assert (await world.check(now=True))["arrived"]
    assert world.gene.await_count == 2  # As today: the question, then the document.


@pytest.mark.asyncio
async def test_with_the_switch_off_an_automatic_check_asks_as_today(monkeypatch):
    world = Elsewhere(monkeypatch, [elsewhere_row()])
    assert (await world.check())["arrived"]
    assert world.gene.await_count == 2


@pytest.mark.asyncio
async def test_a_group_answer_is_used_only_where_its_quote_is_proven():
    candidates = {
        "r1": ("m1", {"body": "I will send it on Friday."}),
        "r2": ("m2", {"body": "Thanks!"}),
    }
    placed = mail_group_read.placed({"match": {"quote": "send it on Friday"}}, candidates)
    assert placed == {"match": {"quote": "send it on Friday", "ref": "r1"}}
    assert mail_group_read.placed({"match": {"quote": "Signed."}}, candidates) == {"match": None}


# -- the group read in a scan --------------------------------------------------------------------


class Group:
    """Counts the big requests and answers them with the usual stand-in."""

    def __init__(self, monkeypatch):
        self.model = Model(monkeypatch)
        self.requests, self.singles, self.failing, self.slow = [], 0, False, 0.0
        self.followups = None
        monkeypatch.setattr(batches.brief, "run_group_gene", self)

    async def __call__(self, prompt, user_id, consent_token, *, model, usage):
        self.requests.append(json.loads(prompt))
        await asyncio.sleep(self.slow)
        if self.failing:
            raise MailOverviewError("BRIEF_UNAVAILABLE", "No.", 503)
        answer = await self.model(prompt)
        if self.followups:
            answer["followups"] = self.followups(self.requests[-1])
        return answer


def look(box, store, at, **options):
    return sync(box, store, wall=lambda: at, **options)


async def _ready(monkeypatch, count=1):
    group = Group(monkeypatch)
    box, (log, store) = Mailbox(), pod()
    # Dated from NOON, not from today, or a later run puts them after the owner's reply.
    questions(box, count, days=1 + (_NOW - NOON) / 86400)
    await look(box, store, NOON)
    group.requests.clear()
    group.model.prompts.clear()
    return group, box, log, store


def arrive(box, name, at=NOON, **options):
    box.add(name, f"t-{name}", days=(_NOW - at) / 86400, text="Synthetic question", **options)


@joined
@pytest.mark.asyncio
async def test_the_minute_check_asks_nothing_and_one_request_reads_the_whole_group(
    monkeypatch, switch
):
    group, box, _log, store = await _ready(monkeypatch)
    for n in range(40):
        arrive(box, f"n{n}")
    for minute in range(1, 29):
        frames = await look(box, store, NOON + 60 * minute)
    assert not group.requests and frames[-1]["pending"]["count"] == 40
    frames = await look(box, store, NOON + GAP + 1)
    assert len(group.requests) == 1 and frames[-1]["pending"]["count"] == 0
    assert len({message["thread"] for message in group.requests[0]["messages"]}) == 40


@joined
@pytest.mark.asyncio
async def test_nothing_is_read_for_a_screen_that_is_not_showing_mail(monkeypatch, switch):
    group, box, _log, store = await _ready(monkeypatch)
    arrive(box, "a")
    frames = await look(box, store, NOON + GAP + 1, background=True)
    assert not group.requests and frames[-1]["pending"]["count"] == 1


@joined
@pytest.mark.asyncio
async def test_five_automatic_reads_a_day_then_only_read_now(monkeypatch, switch):
    group, box, log, _store = await _ready(monkeypatch)
    for n in range(1, 8):
        arrive(box, f"d{n}")
        # A new store object each time: the count is what was saved, as after a restart.
        store = SealedStore(log, owner="owner", hushh_id="hid")
        frames = await look(box, store, NOON + n * (GAP + 1))
    assert len(group.requests) == policy.AUTOMATIC_READS_PER_DAY
    assert frames[-1]["pending"]["count"] == 2 and frames[-1]["pending"]["next_at"]
    await look(box, store, NOON + 7 * (GAP + 1) + 1, read_now=True)
    assert len(group.requests) == 6


@joined
@pytest.mark.asyncio
async def test_two_devices_at_once_pay_once(monkeypatch, switch):
    group, box, log, _store = await _ready(monkeypatch)
    arrive(box, "a")
    # Two processes, so no lock between them: only the saved claim keeps the second from asking.
    monkeypatch.setattr(batches, "_lock", lambda owner, credential: asyncio.Lock())
    group.slow = 0.05
    await asyncio.gather(
        *(
            look(box, SealedStore(log, owner="owner", hushh_id="hid"), NOON + GAP + 1)
            for _ in range(2)
        )
    )
    assert len(group.requests) == 1


@joined
@pytest.mark.asyncio
async def test_an_email_no_answer_settles_is_asked_about_twice_then_shown_as_not_sure(
    monkeypatch, switch
):
    group, box, log, store = await _ready(monkeypatch)
    arrive(box, "a")
    answer = group.model

    async def undecided(prompt):
        said = await answer(prompt)
        mail = {row["thread"] for row in json.loads(prompt)["messages"]}
        return {**said, "attention": [], "threads": [t for t in said["threads"] if t["thread"] not in mail]}  # fmt: skip

    group.model = undecided
    frames = await look(box, store, NOON + 60, read_now=True)
    assert frames[-1]["pending"]["count"] == 1 and not frames[-1]["verification"]["threads"]
    # As after a restart: that it was asked already is saved.
    store = SealedStore(log, owner="owner", hushh_id="hid")
    frames = await look(box, store, NOON + 200, read_now=True)
    assert frames[-1]["pending"]["count"] == 0 and frames[-1]["verification"]["threads"] == 1
    await look(box, store, NOON + 400, read_now=True)
    assert len(group.requests) == 2
    # New mail in it is read like any other.
    box.add("a2", "t-a", days=(_NOW - NOON - 500) / 86400, text="Synthetic question")
    group.model = answer
    frames = await look(box, store, NOON + 600, read_now=True)
    assert len(group.requests) == 3
    assert not frames[-1]["pending"]["count"] and not frames[-1]["verification"]["threads"]


@joined
@pytest.mark.asyncio
async def test_after_a_failure_nothing_repeats_for_an_hour_and_the_count_stays(monkeypatch, switch):
    group, box, _log, store = await _ready(monkeypatch)
    arrive(box, "a")
    group.failing = True
    failed_at = NOON + GAP + 1
    frames = await look(box, store, failed_at)
    for later in (60, 1800, 3500):
        frames = await look(box, store, failed_at + later)
    assert len(group.requests) == 1 and frames[-1]["pending"]["count"] == 1
    group.failing = False
    frames = await look(box, store, failed_at + 3601)
    assert len(group.requests) == 2 and frames[-1]["pending"]["count"] == 0


@joined
@pytest.mark.asyncio
async def test_a_reply_the_owner_wrote_clears_the_card_with_no_model(monkeypatch, switch):
    group, box, _log, store = await _ready(monkeypatch)
    before = await look(box, store, NOON + 30)
    assert len(before[-1]["attention"]) == 1
    box.add("mine", "t00000", days=(_NOW - NOON - 3600) / 86400, text="Done", sent=True)
    frames = await look(box, store, NOON + GAP * 3)
    assert frames[-1]["attention"] == [] and frames[-1]["pending"]["count"] == 0
    assert not group.requests and not group.model.prompts


@joined
@pytest.mark.asyncio
@pytest.mark.parametrize("seen", [True, False], ids=["it was waiting", "both came at once"])
async def test_a_request_the_owner_answered_before_it_was_read_is_still_read(
    monkeypatch, switch, seen
):
    group, box, _log, store = await _ready(monkeypatch)
    at = (_NOW - NOON) / 86400
    box.add("more", "t00000", days=at - 60 / 86400, text="Synthetic question")
    if seen:
        frames = await look(box, store, NOON + 90)
        assert frames[-1]["pending"]["count"] == 1
    box.add("mine", "t00000", days=at - 120 / 86400, text="Yes, on Friday", sent=True)
    frames = await look(box, store, NOON + 180)
    assert frames[-1]["attention"] == [] and frames[-1]["pending"]["count"] >= 1
    await look(box, store, NOON + GAP + 1)
    assert len(group.requests) == 1
    texts = " ".join(message["text"] for message in group.requests[0]["messages"])
    assert "Yes, on Friday" in texts


@joined
@pytest.mark.asyncio
async def test_mail_that_waited_is_read_after_the_switch_is_turned_off(monkeypatch, switch):
    group, box, _log, store = await _ready(monkeypatch)
    arrive(box, "a")
    await look(box, store, NOON + 60)
    assert not group.model.prompts
    monkeypatch.setenv("MAIL_ONE_REQUEST_ENABLED", "false")
    frames = await look(box, store, NOON + 120)
    assert group.model.prompts and not group.requests
    assert len(frames[-1]["attention"]) == 2
    asked = len(group.model.prompts)
    await look(box, store, NOON + 180)
    assert len(group.model.prompts) == asked


@joined
@pytest.mark.asyncio
async def test_a_first_read_that_keeps_failing_stops_at_the_daily_limit(monkeypatch, switch):
    group = Group(monkeypatch)
    group.failing = True
    box, (_log, store) = Mailbox(), pod()
    questions(box, 1)
    start = NOON - 11 * 3600
    for hour in range(20):
        await look(box, store, start + hour * 3700)
    # The first try, then the five automatic ones a day.
    assert len(group.requests) == 1 + policy.AUTOMATIC_READS_PER_DAY
    group.failing = False
    frames = await look(box, store, start + 20 * 3700, read_now=True)
    assert len(group.requests) == 7 and frames[-1]["pending"]["count"] == 0


@joined
@pytest.mark.asyncio
async def test_several_follow_ups_cost_one_request(monkeypatch, switch):
    group, box, _log, store = await _ready(monkeypatch, count=3)
    threads = ["t00000", "t00001", "t00002"]

    async def ask(thread):
        return await mail_group_read.followup_answer(
            store,
            "grant",
            "subject",
            key=thread,
            thread=thread,
            quote="Synthetic question",
            fulfilment="An answer",
            replies=[thread],
            now=NOON,
        )

    for thread in threads:
        assert await ask(thread) is None
    group.followups = lambda prompt: [
        {"id": item["id"], "match": {"quote": "Synthetic question"}}
        for item in prompt["open_requests"]
    ]
    await look(box, store, NOON + GAP + 1)
    assert len(group.requests) == 1 and len(group.requests[0]["open_requests"]) == 3
    assert [await ask(t) for t in threads] == [{"match": {"quote": "Synthetic question"}}] * 3
    # Each reply is asked about once.
    await look(box, store, NOON + GAP * 3)
    assert len(group.requests) == 1


@joined
@pytest.mark.asyncio
async def test_with_the_switch_off_new_mail_is_read_at_once(monkeypatch):
    monkeypatch.setenv("MAIL_ONE_REQUEST_ENABLED", "false")
    model = Model(monkeypatch)
    box, (_log, store) = Mailbox(), pod()
    questions(box, 1)
    await look(box, store, NOON)
    arrive(box, "a")
    frames = await look(box, store, NOON + 60)
    assert len(model.prompts) == 2 and "pending" not in frames[-1]
