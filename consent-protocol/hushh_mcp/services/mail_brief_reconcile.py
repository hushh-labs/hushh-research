"""Turn-local proof for reusing an assessment of a Gmail conversation.

A saved judgement (including evidence from Sent) belongs to one exact membership
of a thread. A later message invalidates it. It does not prove completion.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
from typing import Any

from hushh_mcp.services import mail_roles
from hushh_mcp.services.mail_meeting_settlement import meeting_day, proposed_slot
from hushh_mcp.services.mail_source_identity import open_source_id
from hushh_mcp.services.pod_mail_sync_state import MailboxLedger, thread_marks, thread_signature

# A single metadata page. Other candidates remain available in Mail.
MAX_THREADS = 25


@dataclass(frozen=True)
class Target:
    thread: str
    message: str
    assigned: bool
    # A source can contain several requests, each for a different recipient.
    assigned_quotes: frozenset[str] = frozenset()

    def covers(self, item: dict[str, Any]) -> bool:
        return self.assigned or _quote(item) in self.assigned_quotes


def _quote(item: dict[str, Any]) -> str:
    proof = (item.get("evidence") or [{}])[0]
    return str(proof.get("quote") or "") if proof.get("source_id") == source_of(item) else ""


def source_of(item: dict[str, Any]) -> str:
    proof = (item.get("evidence") or [{}])[0]
    return str((item.get("action") or {}).get("source_id") or proof.get("source_id") or "")


def elapsed(ask: dict[str, Any], now: datetime) -> bool:
    """Only a dated scheduling request expires. An overdue invoice still needs attention."""
    if ask.get("request_type") != "meeting_request" or ask.get("reschedule_missed"):
        return False
    if slot := proposed_slot(ask):
        return slot[1] <= now
    if ask.get("unverified_interval"):
        return False
    day = meeting_day(ask)
    return day is not None and day < now.date()


def _assigned(member: dict[str, Any], address: str, quote: str) -> bool:
    """An owner-only To line, or that owner unambiguously named in the cited request.

    The analyst decides whether the quote is a request. The envelope establishes
    who could owe it. A group or shared first name alone is not evidence.
    """
    envelope = member.get("envelope") or {}
    owner = address.strip().casefold()
    sender = mail_roles.person(envelope.get("from"))
    if not owner or member.get("sent") or not sender or sender.address == owner:
        return False
    to = mail_roles.people(envelope.get("to"))
    cc = mail_roles.people(envelope.get("cc"))
    if envelope.get("list-id"):
        return False
    if len(to) == 1 and to[0].address == owner and not cc:
        return True
    # A mention in someone else's request is not an assignment. In shared
    # mail require an explicit, unique addressee in the verified quotation.
    addressee, _, request = quote.partition(",")
    if not request.strip():
        return False
    label = " ".join(addressee.split()).casefold()
    listed = [*to, *cc]
    named = {
        person.address
        for person in listed
        if person.name and label in {person.name.casefold(), person.first.casefold()}
    }
    return named == {owner} and not any(
        mail_roles.owner_name_in(quote, person.address, [person])
        for person in listed
        if person.address != owner
    )


def _sources(card: dict[str, Any]) -> list[dict[str, Any]]:
    return [card, *(card.get("obligations") or ())]


def index_sources(ledger: MailboxLedger) -> dict[str, str]:
    """Private index only. Raw thread IDs never enter the public Mail picture."""
    return {
        source: thread
        for thread, entry in ledger.threads.items()
        for card in (*entry[2], *entry[3])
        for item in _sources(card)
        if (source := source_of(item))
    }


async def verified_targets(
    *,
    reader: Any,
    ledger: MailboxLedger,
    picture: dict[str, Any],
    address: str,
    owner: str,
    key: bytes,
) -> tuple[dict[str, Target], bool]:
    """Bind each reusable card to a live thread, exact login and verified addressee."""
    index = index_sources(ledger)
    sources: dict[str, set[str]] = {}
    for card in (*picture["attention"], *picture["updates"]):
        for item in _sources(card):
            if source := source_of(item):
                quotes = sources.setdefault(source, set())
                if (quote := _quote(item)) or item is not card or not card.get("obligations"):
                    quotes.add(quote)
    threads = list(dict.fromkeys(index[source] for source in sources if source in index))
    live = await reader.thread_states(threads[:MAX_THREADS], recipients=True) if threads else {}
    members: dict[tuple[str, str], dict[str, Any]] = {}
    for thread, rows in live.items():
        if not rows or thread not in ledger.threads or thread in ledger.waiting:
            continue
        entry = ledger.threads[thread]
        if entry[4] or entry[1] < ledger.invalidated_at:
            continue
        signature = thread_signature(thread, [row["id"] for row in rows], thread_marks(rows))
        if signature == entry[0]:
            members.update({(thread, row["id"]): row for row in rows})
    targets: dict[str, Target] = {}
    for source, quotes in sources.items():
        thread = index.get(source)
        if not thread:
            continue
        try:
            ref = open_source_id(source, key=key, owner_user_id=owner)
        except ValueError:
            continue
        member = members.get((thread, ref.message_id))
        if member and ref.account == ledger.credential:
            cited = quotes or {""}
            assigned = frozenset(q for q in cited if _assigned(member, address, q))
            targets[source] = Target(thread, ref.message_id, assigned == cited, assigned)
    return targets, len(targets) != len(sources)
