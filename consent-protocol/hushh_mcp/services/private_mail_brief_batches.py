"""Progressive assessment of a whole mailbox period, a few messages at a time.

The brief reads every message of the period, newest first, in batches of six, and shows what it
found after each batch. There is no count of messages or items after which the rest is left out.

What was already assessed is remembered, briefly and only in this runtime's memory, so a repeat
check reads the mail list again but sends only new or changed conversations to the model, and a
scan that was cut off carries on instead of starting over. A conversation is remembered by the exact
messages in it: a new reply, a deleted message or a different model choice makes it new again.
"""

import asyncio
import copy
import hashlib
import time
from collections import OrderedDict
from datetime import datetime, timezone
from functools import partial

from hushh_mcp.services import mail_overview_brief as brief
from hushh_mcp.services.gmail_metadata_reader import GmailMetadataError
from hushh_mcp.services.mail_overview import MailOverviewError
from hushh_mcp.services.mail_source_identity import seal_source_id
from hushh_mcp.services.pod_ai_selection import ai_selection_revision

# The period a check looks back over. It matches the first scan of Follow-ups; a mailbox is
# read over this period completely, not by a count of messages.
PRIVATE_BRIEF_DAYS = 30

# A model call that fails once is tried again before the scan gives up, so one dropped call
# never costs the owner the batches already read or the ones still to come.
_MODEL_ATTEMPTS = 3
_MODEL_RETRY_PAUSE_SECONDS = 0.6

# What was assessed is kept this long. It is memory only: a restart forgets it and the next check
# simply assesses everything again.
_MEMORY_TTL_SECONDS = 6 * 3600
_MEMORY_MAX_THREADS = 4000
_MEMORY_MAX_MAILBOXES = 16


class _Memory:
    def __init__(self, revision):
        self.revision = revision
        self.threads = OrderedDict()

    def recall(self, signature, now):
        entry = self.threads.get(signature)
        if entry is None:
            return None
        if now - entry[0] > _MEMORY_TTL_SECONDS:
            del self.threads[signature]
            return None
        self.threads.move_to_end(signature)
        return entry[1], entry[2]

    def keep(self, signature, now, attention, updates):
        self.threads[signature] = (now, attention, updates)
        self.threads.move_to_end(signature)
        while len(self.threads) > _MEMORY_MAX_THREADS:
            self.threads.popitem(last=False)


_memories = OrderedDict()


def _memory(owner, credential, revision):
    key = (owner, credential)
    memory = _memories.get(key)
    if memory is None or memory.revision != revision:
        memory = _memories[key] = _Memory(revision)
    _memories.move_to_end(key)
    while len(_memories) > _MEMORY_MAX_MAILBOXES:
        _memories.popitem(last=False)
    return memory


def forget_assessments():
    """Drop everything remembered. For a changed grant, sign-out and tests."""
    _memories.clear()


def _signature(thread, message_ids):
    body = thread + "|" + "|".join(sorted(message_ids))
    return hashlib.sha256(body.encode("utf-8")).hexdigest()[:32]


async def _assess(prompt, owner, consent, model):
    for attempt in range(1, _MODEL_ATTEMPTS + 1):
        try:
            return await brief._run_gene(prompt, owner, consent, model=model)
        except MailOverviewError as exc:
            if exc.code != "BRIEF_UNAVAILABLE" or attempt == _MODEL_ATTEMPTS:
                raise
            await asyncio.sleep(_MODEL_RETRY_PAUSE_SECONDS * attempt)


def _merged(fresh, recalled):
    """Attention in the order it needs the owner, then updates; no item is dropped for count."""
    remembered = copy.deepcopy(recalled)
    attention = [*fresh["attention"], *(item for items, _ in remembered for item in items)]
    updates = [*fresh["updates"], *(item for _, items in remembered for item in items)]
    attention.sort(key=lambda item: item["_sort"])
    for item in attention + updates:
        item.pop("_thread", None)
        item.pop("_sort", None)
    return attention, updates


async def brief_batches(new_reader, check, owner, account, credential, key, consent, model_factory):
    revision = ai_selection_revision()
    started = datetime.now(timezone.utc)
    listing = new_reader()
    every = await listing.brief_listing_all(PRIVATE_BRIEF_DAYS)
    members = {}
    for identity, thread in every.items():
        members.setdefault(thread, []).append(identity)
    signatures = {thread: _signature(thread, found) for thread, found in members.items()}

    memory = _memory(owner, credential, revision)
    clock = time.monotonic()
    recalled = {}
    for thread, signature in signatures.items():
        hit = memory.recall(signature, clock)
        if hit is not None:
            recalled[thread] = hit
    # Conversations seen before, with every message unchanged, are not read or assessed again.
    ids = [identity for identity, thread in every.items() if thread not in recalled]
    threads = {identity: every[identity] for identity in ids}
    reused = sum(len(members[thread]) for thread in recalled)
    recalled_items = list(recalled.values())

    positions = {identity: index for index, identity in enumerate(ids, 1)}
    aliases = {thread: f"t{i}" for i, thread in enumerate(dict.fromkeys(threads.values()), 1)}
    rows = []
    proposed = {"attention": [], "updates": []}
    assessed = set()
    model = model_factory() if ids else None
    if ids and model is None:
        raise MailOverviewError("PRIVATE_MAIL_MODEL_UNAVAILABLE", "Mail analysis unavailable.", 503)
    for start in range(0, max(1, len(ids)), 6):
        batch = ids[start : start + 6]
        if batch:
            try:
                incoming = await new_reader().brief_batch(batch)
            except GmailMetadataError as exc:
                if exc.code != "retryable":
                    raise
                await check()
                incoming = await new_reader().brief_batch(batch)
            if any(threads.get(row["message_id"]) != row["thread_id"] for row in incoming):
                raise GmailMetadataError("source_changed")
            rows.extend(incoming)
        end = start + len(batch)
        packet = brief.build_packet(rows, now=started, limit=None)
        for message in packet.messages:
            message.ref = f"m{positions[message.message_id]}"
            message.thread = aliases[message.thread_id]
        # Wait for every listed message in a thread, so a reply can settle an older request.
        ready = set(aliases).difference(assessed, (threads[i] for i in ids[end:]))
        messages = [m for m in packet.messages if m.thread_id in ready]
        await check()
        if ai_selection_revision() != revision:
            raise GmailMetadataError("source_changed")
        if messages:
            raw = await _assess(
                brief.model_prompt(brief.Packet(messages=messages, today=packet.today)),
                owner,
                consent,
                model,
            )
            allowed_threads = {message.thread for message in messages}
            for section in proposed:
                for item in raw[section]:
                    # Reject references to conversations outside this model call, even if
                    # a guessed alias happens to belong to an earlier six-message batch.
                    proposed[section].append(
                        item
                        if isinstance(item, dict)
                        and isinstance(item.get("thread"), str)
                        and item["thread"] in allowed_threads
                        else {}
                    )
        newly = set(ready).difference(assessed)
        assessed.update(ready)
        verified = brief.verify_items(
            proposed,
            packet,
            owner_user_id=owner,
            account=credential,
            seal=partial(seal_source_id, key=key),
        )
        await check()
        if ai_selection_revision() != revision:
            raise GmailMetadataError("source_changed")
        _remember(memory, newly, verified, aliases, signatures)
        attention, updates = _merged(
            {"attention": verified["attention"], "updates": verified["updates"]},
            recalled_items,
        )
        yield {
            "account": account,
            "generated_at": started.isoformat(),
            "coverage": {
                "messages": len(packet.messages) + reused,
                "window_days": PRIVATE_BRIEF_DAYS,
                "may_be_partial": end < len(ids) or listing.brief_has_more,
            },
            "scan": {"checked": reused + end, "total": len(every), "complete": end == len(ids)},
            "attention": attention,
            "updates": updates,
            "incomplete": verified["incomplete"],
        }


def _remember(memory, assessed_threads, verified, aliases, signatures):
    """Keep what was found for conversations assessed in full and verified without trouble.

    `assessed_threads` are Gmail conversation ids. The verified items and flags name the
    request-local aliases, which the caller's `aliases` maps from the conversation id.
    """
    if None in verified["flagged"]:
        # A rejection that names no conversation: nothing can be told apart, so keep nothing.
        return
    now = time.monotonic()
    found = {aliases[thread]: ([], []) for thread in assessed_threads}
    for slot, section in ((0, "attention"), (1, "updates")):
        for item in verified[section]:
            if item.get("_thread") in found:
                found[item["_thread"]][slot].append(item)
    for thread in assessed_threads:
        alias = aliases[thread]
        if alias in verified["flagged"]:
            continue
        attention, updates = found[alias]
        memory.keep(
            signatures[thread],
            now,
            [
                {k: v for k, v in item.items() if k != "_thread"}
                for item in copy.deepcopy(attention)
            ],
            [{k: v for k, v in item.items() if k != "_thread"} for item in copy.deepcopy(updates)],
        )
