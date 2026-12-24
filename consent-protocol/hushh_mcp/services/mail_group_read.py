"""New mail and Follow-ups under the one-request switch: what waits, and the group read of it.

`mail_group_policy` decides when; this connects that to a scan run and the sealed store. A run
whose `one_request` is off behaves exactly as before. Stored here: times, counts, and for a tracked
follow-up its short quoted request and the verified quotes of the answer. Never message text.
"""

from __future__ import annotations

import hashlib
import json
from typing import Any, AsyncIterator

from hushh_mcp.services import mail_group_policy as policy

_MAX_ASKS = 64


def _on(run: Any) -> bool:
    return bool(getattr(run, "one_request", False))


def owner_replied(entry: list | None, members: list[dict]) -> bool:
    """The conversation was read before, and the owner wrote last, after that read."""
    if entry is None or not members:
        return False
    newest = max(members, key=lambda member: member["at"])
    return bool(newest.get("sent")) and newest["at"] > entry[1]


async def arrived(run: Any, stale: list[tuple]) -> AsyncIterator[None]:
    """Changed conversations found after the first read.

    The owner's own reply clears what waited on them, rules settle what they are sure of, and the
    rest waits for a group read. No model call.
    """
    if not _on(run):
        async for _ in run._assess(stale):
            yield
        return
    ledger = run.ledger
    if not stale:
        return
    from hushh_mcp.services.private_mail_brief_batches import SIFT_MESSAGES, _entry

    rest = []
    for row in stale:
        thread, members, signature = row
        entry = ledger.threads.get(thread)
        if owner_replied(entry, members):
            waited = ledger.waiting.get(thread)
            unread = waited or any(
                member["at"] > entry[1] and not member.get("sent") for member in members
            )
            # What the owner answered is off their list either way. Mail that One has not read yet
            # still waits: with no signature kept, the conversation counts as changed.
            ledger.answered(thread, "" if unread else signature, run.wall())
            if not unread:
                continue
            if waited:
                ledger.waiting[thread] = waited
        rest.append(row)
    ruled: set[str] = set()
    for group in run._packed([_entry(row) for row in rest], SIFT_MESSAGES, SIFT_MESSAGES):
        settled, found = await run._settle(group)
        if settled:
            await run._keep(settled, (found, {}))
            ruled.update(found)
    run._bodies = {}
    run._hold([row for row in rest if row[0] not in ruled])
    yield


# -- the group read ---------------------------------------------------------------------------


async def first_read_again(run: Any) -> bool:
    """May a first read that did not finish be tried again now? It counts toward the daily limit."""
    ledger, now = run.ledger, run.wall()

    def claim(held: dict, others: list[dict]) -> tuple[dict | None, Any]:
        decision = policy.may_read_group(
            waiting=ledger.waiting or {"": [0, 0]},
            record=held,
            others=others,
            read_after=ledger.read_after,
            now=now,
            read_now=False,
            mail_open=not run.background,
        )
        if not decision.run:
            return None, decision
        record = policy.claimed(held, now=now, read_now=False)
        del record["busy"]  # `read_after` already keeps a second device out.
        return record, decision

    decision = await run.store.update_group(run.credential, run.subject, claim)
    if decision.next_at and decision.next_at > ledger.read_after:
        ledger.read_after, ledger.dirty = decision.next_at, True
    return bool(decision.run)


async def _read_left_over(run: Any) -> AsyncIterator[None]:
    """The switch was turned off while mail waited: read it the usual way, so none is left unread."""
    from hushh_mcp.services.private_mail_brief_batches import THREAD_STATE_CHUNK, _chunks

    ledger = run.ledger
    for chunk in _chunks(list(ledger.waiting), THREAD_STATE_CHUNK):
        states = await run._read(lambda reader, ids=chunk: reader.thread_states(ids))
        stale = run._stale(states)
        for thread in states.keys() - {row[0] for row in stale}:
            ledger.waiting.pop(thread, None)
            ledger.dirty = True
        async for _ in run._assess(stale):
            yield
        if run.paused:
            return
    ledger.first_read, ledger.read_after, ledger.dirty = False, 0.0, True


async def read_waiting(run: Any) -> AsyncIterator[None]:
    """Read what waits in one request, if the policy allows it now. Call after the history check."""
    ledger = getattr(run, "ledger", None)
    if ledger is None or ledger.scan["state"] != "ready":
        return
    if not _on(run):
        if ledger.waiting:
            async for _ in _read_left_over(run):
                yield
        return
    record = await run.store.update_group(
        run.credential, run.subject, lambda held, others: (None, held)
    )
    asks = {key: ask for key, ask in record.get("asks", {}).items() if ask["answer"] is None}
    for ask in asks.values():
        thread = ask["thread"]
        if thread in ledger.threads:
            # Read again even though nothing in it changed: a follow-up is asking about it.
            ledger.threads[thread][0] = ""
        if thread not in ledger.waiting:
            ledger.hold(thread, 0, run.wall())
    if not ledger.waiting:
        return
    now, read_now = run.wall(), run.read_now

    def claim(held: dict, others: list[dict]) -> tuple[dict | None, tuple]:
        decision = policy.may_read_group(
            waiting=ledger.waiting,
            record=held,
            others=others,
            read_after=ledger.read_after,
            now=now,
            read_now=read_now,
            mail_open=not run.background,
        )
        if not decision.run:
            return None, (decision, held)
        # Written before asking, so a second device or a restart does not pay for it again.
        return policy.claimed(held, now=now, read_now=read_now), (decision, held)

    decision, before = await run.store.update_group(run.credential, run.subject, claim)
    if not decision.run:
        if decision.next_at and decision.next_at > ledger.read_after:
            ledger.read_after, ledger.dirty = decision.next_at, True
        return
    run.read_now = False
    run.lease = (before, ledger.read_after, run.model_calls)
    run.followups, run.heard, run.open_asks = {}, {}, asks
    ledger.read_after, ledger.dirty = now + policy.GROUP_GAP_SECONDS, True
    try:
        async for _ in run._read_waiting(requests=decision.requests):
            yield
    finally:
        await finish(run)


async def finish(run: Any) -> None:
    """Give the lease back and keep what the answer said about follow-ups. Safe to call twice."""
    lease, run.lease = getattr(run, "lease", None), None
    if lease is None:
        return
    before, read_after, calls = lease
    now, ledger = run.wall(), run.ledger
    asked = run.model_calls > calls
    failed = asked and ledger.read_after - now > policy.GROUP_GAP_SECONDS
    if not asked:
        ledger.read_after, ledger.dirty = read_after, True

    def release(record: dict, others: list[dict]) -> tuple[dict, None]:
        kept = policy.released(record, before, now=now, asked=asked, failed=failed)
        for key, ask in run.open_asks.items():
            held = kept.get("asks", {}).get(key)
            # One whose conversation is no longer waiting was read: each reply is asked once.
            if held and held["digest"] == ask["digest"] and ask["thread"] not in ledger.waiting:
                held["answer"] = run.heard.get(key, {"match": None})
        return kept, None

    await run.store.update_group(run.credential, run.subject, release)


# -- follow-ups in the group request ----------------------------------------------------------


async def followup_answer(
    store: Any,
    credential: str,
    subject: str,
    *,
    key: str,
    thread: str,
    quote: str,
    fulfilment: str,
    replies: list[str],
    now: float,
) -> dict[str, Any] | None:
    """What a group read said about these replies to this request. None: it waits for the next one."""
    digest = hashlib.sha256(
        json.dumps([quote, fulfilment, sorted(replies)]).encode("utf-8")
    ).hexdigest()[:24]

    def change(record: dict, others: list[dict]) -> tuple[dict | None, dict | None]:
        asks = record.setdefault("asks", {})
        held = asks.get(key)
        if held and held["digest"] == digest:
            return None, held["answer"]
        asks[key] = {
            "thread": thread,
            "quote": quote,
            "fulfilment": fulfilment,
            "digest": digest,
            "answer": None,
            "at": now,
        }
        for old in sorted(asks, key=lambda k: asks[k]["at"])[:-_MAX_ASKS]:
            del asks[old]
        return record, None

    answer: dict[str, Any] | None = await store.update_group(credential, subject, change)
    return answer


def with_open_requests(run: Any, prompt: str, threads: set[str]) -> str:
    """Put each waiting follow-up's open request beside the mail of its conversation."""
    asks = {
        key: ask for key, ask in getattr(run, "open_asks", {}).items() if ask["thread"] in threads
    }
    if not asks:
        return prompt
    payload = json.loads(prompt)
    payload["open_requests"] = []
    for key, ask in asks.items():
        number = f"f{len(run.followups) + 1}"
        run.followups[number] = key
        payload["open_requests"].append(
            {"id": number, "request": ask["quote"], "required": ask["fulfilment"]}
        )
    return json.dumps(payload, ensure_ascii=False)


def hear(run: Any, prompt: str, answer: Any) -> Any:
    """Keep the follow-up answers whose quotes are really in the mail that was sent."""
    rows = answer.get("followups") if isinstance(answer, dict) else None
    if not getattr(run, "followups", None) or not isinstance(rows, list):
        return answer
    texts = [str(message.get("text") or "") for message in json.loads(prompt)["messages"]]

    def proven(item: Any, *fields: str) -> dict[str, Any] | None:
        quote = item.get("quote") if isinstance(item, dict) else None
        if not isinstance(quote, str) or not 3 <= len(quote) <= 500:
            return None
        if not any(quote in text for text in texts):
            return None
        return {name: item[name] for name in ("quote", *fields) if item.get(name) is not None}

    for row in rows:
        key = run.followups.get(str(row.get("id"))) if isinstance(row, dict) else None
        if key is None:
            continue
        heard: dict[str, Any] = {"match": proven(row.get("match"), "filename")}
        if next_step := proven(row.get("next"), "title", "waiting_on", "promised_wording"):
            heard["next"] = next_step
        asks = [proven(item, "title", "promised_wording") for item in row.get("asks") or []]
        if any(asks):
            heard["asks"] = [item for item in asks if item]
        run.heard[key] = heard
    return answer


def placed(stored: dict[str, Any], candidates: dict[str, tuple]) -> dict[str, Any]:
    """A stored answer with each quote placed on the one reply that holds it; unplaced ones drop."""

    def place(item: dict | None) -> dict | None:
        if not item:
            return None
        refs = [ref for ref, (_, row) in candidates.items() if item["quote"] in row["body"]]
        return {**item, "ref": refs[0]} if len(refs) == 1 else None

    out: dict[str, Any] = {"match": place(stored.get("match"))}
    if next_step := place(stored.get("next")):
        out["next"] = next_step
    if asks := [found for item in stored.get("asks", []) if (found := place(item))]:
        out["asks"] = asks
    return out


def file_from(candidates: dict[str, tuple]) -> tuple[str, str] | None:
    """The newest reply carrying a file, as (message id, file name). The owner confirms it."""
    filed = [
        (str(row.get("received_at") or ""), identity, str(file["filename"]))
        for identity, row in candidates.values()
        for file in row.get("attachment_details") or []
        if (file.get("size_bytes") or 0) > 0 and file.get("filename")
    ]
    if not filed:
        return None
    _, identity, filename = max(filed)
    return identity, filename[:255]
