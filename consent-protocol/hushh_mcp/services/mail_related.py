"""Related mail: how what one conversation says reaches what another conversation asked.

A delivery date moves in a second email, a signed document arrives in another thread, a payment
request and its confirmation are different messages, a request is withdrawn by a later one. None of
these shares a subject line with the finding it changes, so the relation cannot be read from the
subject. This module keeps the relation honest without deciding it.

* The model decides whether a later message changes an earlier finding. It sees a short, bounded
  digest of the owner's other open findings (`others`) inside the batch it was already asked, so a
  conversation that is unchanged costs nothing and no call is made per pair of emails.
* Code decides whether the claim is allowed to change anything. A link needs a quote from a real
  message, a finding that really exists in the ledger, a later date than the finding it changes, and
  an exact phrase that both sides carry: an identifying reference, or a descriptive phrase between
  messages that share a correspondent. A date it changes must be written in the quote. Anything
  less is discarded and the finding it would have changed stays as it was: an unproved "done" never
  hides a request and an unproved new date never moves a reminder.
* A link is kept beside the findings in the sealed ledger, and the ledger applies it when it builds
  what the owner sees. The finding it changed keeps its identity, so a reminder the owner set for
  it is revised, not duplicated, and both the original and the later message stay as sources.

Pure and import-safe: no I/O, no model, nothing from mail beyond the rows and findings it is handed.
"""

from __future__ import annotations

import hashlib
import re
from collections import Counter
from dataclasses import dataclass, field
from datetime import date
from typing import Any

# Structural identity of a conversation, kept as short salted hashes so the ledger never holds a
# readable reference number or file name: enough to see that two conversations name the same thing.
MAX_ANCHORS = 12
# What one model call is shown of the owner's other findings, and how many of those may share
# nothing structural with the conversations being read (so a relation with no shared reference
# can still be found by meaning, within a fixed cost).
OTHERS_LIMIT = 8
FILLER_LIMIT = 4
_RAW_LINK_GUARD = 24
# What a conversation may keep of a message that says something was done or called off when nothing
# the owner holds open was there to settle yet (the closing mail was read before the request it
# closes), and for how long such a statement can still settle a request read later.
MAX_CLOSINGS = 2
CLOSING_RETENTION_DAYS = 120
_ABOUT_MIN, _ABOUT_MAX = 6, 140
_RAW_CLOSING_GUARD = 8
_TIE_MIN, _TIE_MAX = 4, 60
_QUOTE_FROM_FINDING = 320
_REMINDER_HORIZON_DAYS = 400

EFFECTS = frozenset({"closes", "revises"})
OUTCOMES = frozenset({"completed", "cancelled"})

_TOKEN = re.compile(r"[A-Za-z0-9#][A-Za-z0-9#_./\-]{3,31}")
_DATE_LIKE = re.compile(r"^\d{1,4}[-/.]\d{1,2}[-/.]\d{1,4}$")
_NOISE = re.compile(r"^\d{1,3}(?:st|nd|rd|th|am|pm|k|m|kb|mb|gb|kg)$", re.I)
_DUE_LABEL = {"promised": "Promised", "needed_by": "Needed by", "due": "Due"}


def _fold(text: Any) -> str:
    return " ".join(str(text or "").casefold().split())


def _hash(salt: str, key: str) -> str:
    return hashlib.sha256(f"{salt}|{key}".encode("utf-8")).hexdigest()[:10]


def is_reference(token: str) -> bool:
    """A token that names one thing: an invoice, order or case number, a mixed code, a long number.

    A year, a date, an ordinal, a time and a short number do not name anything.
    """
    text = token.strip(".-_/#")
    if not 4 <= len(text) <= 32 or not any(ch.isdigit() for ch in text):
        return False
    if _DATE_LIKE.match(text) or _NOISE.match(text):
        return False
    if text.isdigit():
        return not 1900 <= int(text) <= 2100
    return True


def has_reference(text: str) -> bool:
    return any(is_reference(token) for token in _TOKEN.findall(text or ""))


def anchors_of(rows: list[dict[str, Any]], salt: str) -> list[str]:
    """Salted hashes of what names the conversation: attachment names and reference-like tokens.

    Never the text itself. A reaction names nothing.
    """
    weight: Counter[str] = Counter()
    for row in rows:
        if row.get("reaction") is not None:
            continue
        for name in row.get("attachments") or []:
            key = _fold(name)
            if 3 <= len(key) <= 120:
                weight["f:" + key] += 3
                stem = key.rsplit(".", 1)[0]
                if stem != key and len(stem) >= 4:
                    weight["f:" + stem] += 2
        # A reference in the subject is what the conversation is about; one in the text is a mention.
        for token in _TOKEN.findall(str(row.get("subject") or "")):
            if is_reference(token):
                weight["r:" + _fold(token.strip(".-_/#"))] += 2
        for token in _TOKEN.findall(str(row.get("text") or "")):
            if is_reference(token):
                weight["r:" + _fold(token.strip(".-_/#"))] += 1
    best = sorted(weight.items(), key=lambda pair: (-pair[1], -len(pair[0]), pair[0]))[:MAX_ANCHORS]
    return sorted({_hash(salt, key) for key, _ in best})


def anchored(phrase: str, anchors: Any, salt: str) -> bool:
    """Whether a conversation, known only by its salted anchors, names this reference or file.

    A saved finding keeps a short quote, not the whole message, so the order number that ties two
    emails together is often not in the words it kept. The anchors hold what the conversation names
    (as hashes, so no reference number is stored readable), and a reference the model names is proved
    by hashing it the same way.
    """
    if not anchors:
        return False
    for token in _TOKEN.findall(phrase or ""):
        if is_reference(token) and _hash(salt, "r:" + _fold(token.strip(".-_/#"))) in anchors:
            return True
    key = _fold(phrase)
    return bool(key) and _hash(salt, "f:" + key) in anchors


@dataclass(frozen=True)
class Profile:
    """Who a conversation is with and what it names, for finding what it may relate to."""

    thread: str
    addresses: frozenset[str] = frozenset()
    anchors: frozenset[str] = frozenset()


def profiles_of(
    threads: list[str],
    contacts: dict[str, dict[str, list[Any]]],
    anchors: dict[str, list[str]],
) -> list[Profile]:
    return [
        Profile(
            thread=thread,
            addresses=frozenset(contacts.get(thread, {})),
            anchors=frozenset(anchors.get(thread, ())),
        )
        for thread in threads
    ]


# --- findings the model is shown --------------------------------------------------------------


def _first(evidence: Any) -> dict[str, Any]:
    return (
        evidence[0]
        if isinstance(evidence, list) and evidence and isinstance(evidence[0], dict)
        else {}
    )


def _newest(evidence: Any) -> dict[str, Any]:
    items = [item for item in evidence or [] if isinstance(item, dict)]
    return max(items, key=lambda item: str(item.get("on") or ""), default={})


def obligation_key(obligation: dict[str, Any]) -> str | None:
    """The identity of one request across re-reads: the message that made it. Not its wording."""
    key = _first(obligation.get("evidence")).get("source_id")
    return key if isinstance(key, str) else None


def request_finding(
    thread: str,
    card: dict[str, Any],
    obligation: dict[str, Any],
    addresses: frozenset[str],
    anchors: frozenset[str],
) -> dict[str, Any] | None:
    key, first = obligation_key(obligation), _first(obligation.get("evidence"))
    if key is None or not first.get("quote"):
        return None
    due = obligation.get("due") if isinstance(obligation.get("due"), dict) else None
    title, reason = str(obligation.get("title") or ""), str(obligation.get("reason") or "")
    return {
        "thread": thread,
        "kind": "request",
        "target_kind": "obligation",
        "key": key,
        "title": title,
        "person": card.get("person"),
        "date": due.get("date") if due else None,
        "on": str(first.get("on") or ""),
        "quote": str(first["quote"])[:_QUOTE_FROM_FINDING],
        "text": f"{title} {reason} {first['quote']}",
        "evidence": first,
        "addresses": addresses,
        "anchors": anchors,
    }


def reminder_finding(
    thread: str, reminder: dict[str, Any], addresses: frozenset[str], anchors: frozenset[str]
) -> dict[str, Any] | None:
    first = _first(reminder.get("evidence"))
    if not reminder.get("id") or not first.get("quote"):
        return None
    title, reason = str(reminder.get("title") or ""), str(reminder.get("reason") or "")
    return {
        "thread": thread,
        "kind": "reminder",
        "target_kind": "reminder",
        "key": str(reminder["id"]),
        "title": title,
        "person": reminder.get("person"),
        "date": reminder.get("event_date"),
        "on": str(first.get("on") or ""),
        "quote": str(first["quote"])[:_QUOTE_FROM_FINDING],
        "text": f"{title} {reason} {first['quote']}",
        "evidence": first,
        "addresses": addresses,
        "anchors": anchors,
        "reminder_kind": reminder.get("kind"),
    }


def update_finding(
    thread: str, update: dict[str, Any], addresses: frozenset[str], anchors: frozenset[str]
) -> dict[str, Any] | None:
    newest = _newest(update.get("evidence"))
    if not update.get("id") or not newest.get("quote"):
        return None
    title, line = str(update.get("title") or ""), str(update.get("line") or "")
    return {
        "thread": thread,
        "kind": "update",
        "target_kind": None,
        "key": str(update["id"]),
        "title": title,
        "person": update.get("person"),
        "date": None,
        "on": str(update.get("on") or newest.get("on") or ""),
        "quote": str(newest["quote"])[:_QUOTE_FROM_FINDING],
        "text": f"{title} {line} {newest['quote']}",
        "evidence": newest,
        "addresses": addresses,
        "anchors": anchors,
    }


def closing_finding(
    thread: str, closing: dict[str, Any], addresses: frozenset[str], anchors: frozenset[str]
) -> dict[str, Any] | None:
    """A saved statement that something was done or called off, offered like any other finding so a
    request read later can be linked to it. It is never shown to the owner and never a link target."""
    evidence = closing.get("evidence") if isinstance(closing.get("evidence"), dict) else {}
    quote = str(evidence.get("quote") or "")
    if not closing.get("id") or not quote or closing.get("outcome") not in OUTCOMES:
        return None
    about = str(closing.get("about") or "")
    return {
        "thread": thread,
        "kind": "closing",
        "target_kind": None,
        "key": str(closing["id"]),
        "title": about,
        "person": evidence.get("from"),
        "date": None,
        "on": str(closing.get("on") or evidence.get("on") or ""),
        "quote": quote[:_QUOTE_FROM_FINDING],
        "text": f"{about} {quote}",
        "evidence": evidence,
        "addresses": addresses,
        "anchors": anchors,
        "outcome": closing["outcome"],
    }


def select_others(
    findings: list[dict[str, Any]],
    profiles: list[Profile],
    *,
    limit: int = OTHERS_LIMIT,
    filler: int = FILLER_LIMIT,
) -> dict[str, dict[str, Any]]:
    """The few findings worth showing the model with these conversations, by handle (f1, f2, ...).

    Findings that share a reference, a file name or a correspondent with a conversation being read
    come first, the strongest sharing first. A few more are open requests and upcoming dates that
    share nothing structural, soonest first, so a relation that only meaning can see is not lost.
    Nothing is selected when there is nothing to relate to.
    """
    if not findings or not profiles:
        return {}
    # A conversation is never offered against itself, whatever the caller already filtered.
    reading = {profile.thread for profile in profiles}
    findings = [finding for finding in findings if finding["thread"] not in reading]
    if not findings:
        return {}

    def shared(finding: dict[str, Any]) -> int:
        best = 0
        for profile in profiles:
            if profile.thread == finding["thread"]:
                continue
            best = max(
                best,
                3 * len(profile.anchors & finding["anchors"])
                + 2 * len(profile.addresses & finding["addresses"]),
            )
        return best

    def soon(finding: dict[str, Any]) -> tuple[str, str]:
        return (finding["date"] or "9999-12-31", finding["on"] or "")

    scored = [(shared(finding), finding) for finding in findings]
    structural = sorted(
        (pair for pair in scored if pair[0] > 0), key=lambda pair: (-pair[0], soon(pair[1]))
    )
    chosen = [finding for _, finding in structural][:limit]
    room = min(filler, limit - len(chosen))
    if room > 0:
        taken = {id(finding) for finding in chosen}
        rest = sorted(
            (
                f
                for score, f in scored
                if score == 0 and f["kind"] not in ("update", "closing") and id(f) not in taken
            ),
            key=soon,
        )
        chosen.extend(rest[:room])
    return {f"f{index}": finding for index, finding in enumerate(chosen, start=1)}


def prompt_entries(others: dict[str, dict[str, Any]]) -> list[dict[str, Any]]:
    """What the model reads of each finding. No identifier of any kind: only words and dates."""
    out: list[dict[str, Any]] = []
    for handle, finding in others.items():
        entry: dict[str, Any] = {
            "item": handle,
            "kind": finding["kind"],
            "title": finding["title"],
            "on": finding["on"],
            "quote": finding["quote"],
        }
        if finding.get("person"):
            entry["from"] = finding["person"]
        if finding.get("date"):
            entry["date"] = finding["date"]
        if finding.get("outcome"):
            entry["outcome"] = finding["outcome"]
        out.append(entry)
    return out


# --- verification ----------------------------------------------------------------------------


def _addresses_of(packet: Any, thread_id: str) -> frozenset[str]:
    found: set[str] = set()
    for message in packet.messages:
        if message.thread_id != thread_id or message.is_reaction:
            continue
        if message.direction == "received" and message.from_address:
            found.add(message.from_address)
        found.update(message.to_addresses)
    return frozenset(found)


def own_target(
    packet: Any,
    *,
    thread_alias: str,
    kind: str,
    key: str,
    on: str,
    text: str,
    date_value: str | None,
) -> dict[str, Any]:
    """A request or reminder the model returned in this same answer, as a target for a link."""
    members = packet.thread(thread_alias)
    thread_id = members[0].thread_id
    return {
        "thread": thread_id,
        "target_kind": kind,
        "key": key,
        "on": on,
        "text": text + " " + " ".join(m.haystack for m in members),
        "date": date_value,
        "addresses": _addresses_of(packet, thread_id),
        "reminder_kind": None,
        "own": True,
    }


def verify_links(
    raw: Any,
    packet: Any,
    others: dict[str, dict[str, Any]],
    own: dict[str, dict[str, Any]],
    *,
    owner_user_id: str,
    account: str,
    seal: Any,
) -> tuple[list[dict[str, Any]], dict[str, int]]:
    """The links whose every claim is proved, and how many were discarded for each reason code.

    Never raises for a bad link: a link that fails costs only itself.
    """
    from hushh_mcp.services import mail_overview_brief as brief

    rejected: Counter[str] = Counter()
    accepted: dict[tuple[str, str, str, str], dict[str, Any]] = {}
    if not isinstance(raw, list):
        return [], {}
    held_threads = {message.thread_id for message in packet.messages}
    for item in raw[:_RAW_LINK_GUARD]:
        try:
            link = _verify_link(
                item,
                packet,
                others,
                own,
                held_threads,
                brief=brief,
                owner_user_id=owner_user_id,
                account=account,
                seal=seal,
            )
        except brief.Reject as exc:
            rejected[str(exc)] += 1
            continue
        target = link["target"]
        slot = (target["thread"], target["kind"], target["key"], link["effect"])
        held = accepted.get(slot)
        if held is None or (link["on"], link["id"]) > (held["on"], held["id"]):
            accepted[slot] = link
    return list(accepted.values()), dict(rejected)


def verify_closings(
    raw: Any,
    packet: Any,
    *,
    owner_user_id: str,
    account: str,
    seal: Any,
) -> tuple[list[dict[str, Any]], dict[str, int]]:
    """The statements the model found that something was done or called off, kept when proved.

    A statement is a real message, quoted exactly, written no later than today, in a conversation of
    the packet, with a short plain description of what it settles. It names no request: the request it
    settles may not have been read yet, and is linked later, by the same checks as any link. Never
    raises for a bad item: one that fails costs only itself.
    """
    from hushh_mcp.services import mail_overview_brief as brief

    rejected: Counter[str] = Counter()
    kept: dict[str, dict[str, Any]] = {}
    if not isinstance(raw, list):
        return [], {}
    aliases = {message.thread for message in packet.messages}
    for item in raw[:_RAW_CLOSING_GUARD]:
        try:
            if not isinstance(item, dict):
                raise brief.Reject("closing_shape")
            if item.get("outcome") not in OUTCOMES:
                raise brief.Reject("closing_outcome")
            alias = item.get("thread")
            if alias not in aliases:
                raise brief.Reject("closing_thread")
            about = " ".join(str(item.get("about") or "").split())
            if not _ABOUT_MIN <= len(about) <= _ABOUT_MAX:
                raise brief.Reject("closing_about_length")
            evidence_raw = item.get("evidence")
            if not isinstance(evidence_raw, list) or len(evidence_raw) != 1:
                raise brief.Reject("closing_evidence_count")
            message, quote = brief._quote(evidence_raw[0], packet, alias)
            if message.at.date() > packet.today:
                raise brief.Reject("closing_future")
            evidence = brief._evidence_out(
                [(message, quote)], owner_user_id=owner_user_id, account=account, seal=seal
            )[0]
        except brief.Reject as exc:
            rejected[str(exc)] += 1
            continue
        identity = str(evidence["source_id"])
        kept[identity] = {
            "id": "cls_"
            + hashlib.sha256(f"{owner_user_id}|{account}|{identity}".encode("utf-8")).hexdigest()[
                :20
            ],
            "outcome": item["outcome"],
            "about": about,
            "on": evidence["on"],
            "evidence": evidence,
            "_thread": message.thread_id,
        }
    newest = sorted(kept.values(), key=lambda closing: (closing["on"], closing["id"]), reverse=True)
    return newest, dict(rejected)


def _verify_link(
    raw: Any,
    packet: Any,
    others: dict[str, dict[str, Any]],
    own: dict[str, dict[str, Any]],
    held_threads: set[str],
    *,
    brief: Any,
    owner_user_id: str,
    account: str,
    seal: Any,
) -> dict[str, Any]:
    reject = brief.Reject
    if not isinstance(raw, dict):
        raise reject("link_shape")
    effect = raw.get("effect")
    if effect not in EFFECTS:
        raise reject("link_effect")
    outcome = raw.get("outcome") if effect == "closes" else None
    if effect == "closes" and outcome not in OUTCOMES:
        raise reject("link_outcome")
    handle = raw.get("target")
    target = others.get(handle) if isinstance(handle, str) else None
    if target is None and isinstance(handle, str):
        target = own.get(handle)
    if target is None or target.get("target_kind") not in {"obligation", "reminder"}:
        raise reject("link_target")
    evidence_raw = raw.get("evidence")
    if not isinstance(evidence_raw, list) or not 1 <= len(evidence_raw) <= 2:
        raise reject("link_evidence_count")

    sources: list[dict[str, Any]] = []
    for entry in evidence_raw:
        ref = entry.get("ref") if isinstance(entry, dict) else None
        if isinstance(ref, str) and ref in others:
            stored = others[ref]
            if _fold(entry.get("quote")) != _fold(stored["quote"]) or stored is target:
                raise reject("link_quote_not_in_finding")
            sources.append(
                {
                    "thread": stored["thread"],
                    "on": stored["on"],
                    "text": brief.norm(stored["text"]),
                    "quote": stored["quote"],
                    "evidence": dict(stored["evidence"]),
                    "addresses": stored["addresses"],
                    "anchors": stored.get("anchors"),
                }
            )
            continue
        message, quote = brief._quote(entry, packet, None)
        sources.append(
            {
                "thread": message.thread_id,
                "on": message.at.date().isoformat(),
                "text": message.haystack,
                "quote": quote,
                "evidence": brief._evidence_out(
                    [(message, quote)], owner_user_id=owner_user_id, account=account, seal=seal
                )[0],
                "addresses": _addresses_of(packet, message.thread_id),
                "anchors": None,
            }
        )
    primary = sources[0]
    if any(source["thread"] != primary["thread"] for source in sources):
        raise reject("link_sources_differ")
    if primary["thread"] == target["thread"]:
        raise reject("link_same_conversation")
    if not primary["on"] or not target["on"] or primary["on"] < target["on"]:
        raise reject("link_not_later")

    tie = " ".join(str(raw.get("tie") or "").split())
    if not _TIE_MIN <= len(tie) <= _TIE_MAX:
        raise reject("link_tie_length")
    folded = brief.norm(tie)
    if folded not in primary["text"] and not anchored(tie, primary.get("anchors"), account):
        raise reject("link_tie_not_in_message")
    if folded not in brief.norm(target["text"]) and not anchored(
        tie, target.get("anchors"), account
    ):
        raise reject("link_tie_not_in_target")
    # An identifying reference stands alone. A descriptive phrase ("the signed agreement") is only
    # shared by chance between strangers, so it needs the same correspondent on both sides.
    if not has_reference(tie) and not (primary["addresses"] & target["addresses"]):
        raise reject("link_tie_needs_correspondent")

    link: dict[str, Any] = {
        "effect": effect,
        "target": {"thread": target["thread"], "kind": target["target_kind"], "key": target["key"]},
        "evidence": primary["evidence"],
        "on": primary["on"],
        "tie": tie,
    }
    if outcome:
        link["outcome"] = outcome
    if effect == "revises":
        text = " ".join(str(raw.get("date_text") or "").split())
        if not text or brief.norm(text) not in brief.norm(primary["quote"]):
            raise reject("link_date_not_stated")
        stated = brief.parse_stated_date(text, date.fromisoformat(primary["on"]))
        try:
            claimed = date.fromisoformat(str(raw.get("date") or ""))
        except ValueError:
            claimed = None
        if stated is None or stated != claimed:
            raise reject("link_date_not_stated")
        if stated < packet.today:
            raise reject("link_date_past")
        if (stated - packet.today).days > _REMINDER_HORIZON_DAYS:
            raise reject("link_date_far")
        if target.get("date") == stated.isoformat():
            raise reject("link_same_date")
        link["date"], link["date_text"] = stated.isoformat(), text
    link["id"] = (
        "lnk_"
        + hashlib.sha256(
            f"{owner_user_id}|{account}|{effect}|{target['target_kind']}|{target['key']}|"
            f"{primary['evidence'].get('source_id')}".encode("utf-8")
        ).hexdigest()[:20]
    )
    # The conversation whose assessment this call is making holds the link: the one that carries the
    # message when it is in this call, otherwise the one the link changes.
    link["_store"] = primary["thread"] if primary["thread"] in held_threads else target["thread"]
    link["_source"] = primary["thread"]
    # Kept with the link: which conversation the changing message is in, so a reminder that very
    # message produced for the same date is not shown beside the one it revised.
    link["source"] = primary["thread"]
    link["_reminder_kind"] = target.get("reminder_kind")
    return link


def revalidate(
    links: list[dict[str, Any]], messages: dict[str, str], supported: Any
) -> list[dict[str, Any]]:
    """The links an earlier assessment of this conversation made that still stand.

    `messages` maps the sealed id of each message just read to its text. A link stands while the
    message it rests on still says what it quoted, or (for one resting on another conversation's
    finding) while `supported(source_id, quote)` says the ledger still holds that finding. Nothing is
    asked of a model: this is a string check.
    """
    kept: list[dict[str, Any]] = []
    for link in links:
        evidence = link.get("evidence") if isinstance(link, dict) else None
        if not isinstance(evidence, dict):
            continue
        source, quote = evidence.get("source_id"), _fold(evidence.get("quote"))
        text = messages.get(source) if isinstance(source, str) else None
        if (text is not None and quote and quote in _fold(text)) or (
            text is None and supported(source, quote)
        ):
            kept.append(link)
    return kept


# --- applying links to what the owner sees ---------------------------------------------------


def _label(role: str, day: str) -> str:
    try:
        when = date.fromisoformat(day)
    except ValueError:
        return _DUE_LABEL.get(role, "Due")
    return f"{_DUE_LABEL.get(role, 'Due')} {when.day} {when.strftime('%B')}"


def _roles(earlier: list[dict[str, Any]], later: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """The sources of one changed finding: what it said first, marked original, then what changed it,
    marked update. Both stay, so the owner can see where the old and the new statement came from."""
    return [
        *({**item, "role": "original"} for item in earlier if isinstance(item, dict)),
        *({**item, "role": "update"} for item in later if isinstance(item, dict)),
    ]


def _newest_link(links: list[dict[str, Any]], effect: str) -> dict[str, Any] | None:
    chosen = [link for link in links if link.get("effect") == effect]
    return max(
        chosen,
        key=lambda link: (str(link.get("on") or ""), str(link.get("id") or "")),
        default=None,
    )


def _obligation_with(obligation: dict[str, Any], links: list[dict[str, Any]]) -> dict[str, Any]:
    closes = _newest_link(links, "closes")
    if closes is not None:
        return {
            **obligation,
            "status": "resolved",
            "resolution": {**closes["evidence"], "role": "update"},
            "closed_by": {"outcome": closes.get("outcome") or "completed", "elsewhere": True},
        }
    revises = _newest_link(links, "revises")
    if revises is None:
        return obligation
    due = obligation.get("due") if isinstance(obligation.get("due"), dict) else {}
    role = due.get("role") if due.get("role") in _DUE_LABEL else "due"
    return {
        **obligation,
        "due": {
            "date": revises["date"],
            "role": role,
            "label": _label(role, revises["date"]),
            "revised_from": due.get("date"),
        },
        "evidence": _roles(obligation.get("evidence") or [], [revises["evidence"]]),
    }


def _card_with(
    card: dict[str, Any], by_target: dict[tuple[str, str, str], list[dict]], thread: str
) -> dict[str, Any] | None:
    obligations = card.get("obligations")
    if not isinstance(obligations, list) or not obligations:
        return card
    changed = False
    out: list[dict[str, Any]] = []
    for obligation in obligations:
        key = obligation_key(obligation)
        found = by_target.get((thread, "obligation", key)) if key else None
        if found:
            updated = _obligation_with(obligation, found)
            changed = changed or updated is not obligation
            obligation = updated
        out.append(obligation)
    if not changed:
        return card
    opened = [item for item in out if item.get("status") == "open"]
    if not opened:
        return None
    lead = opened[0]
    result = {**card, "obligations": out}
    if obligation_key(lead) != obligation_key(obligations[0]) or lead.get("due") != obligations[
        0
    ].get("due"):
        action = card.get("action") if isinstance(card.get("action"), dict) else {}
        result.update(
            kind=lead.get("kind", card.get("kind")),
            title=lead.get("title", card.get("title")),
            reason=lead.get("reason", card.get("reason")),
            due=lead.get("due"),
            term=lead.get("term"),
            evidence=lead.get("evidence", card.get("evidence")),
            action={
                **action,
                "kind": "draft_reply" if lead.get("kind") == "reply" else "draft_followup",
                "source_id": obligation_key(lead),
                "draft": None,
            },
        )
        tiers = {
            level: index for index, level in enumerate(("urgent", "important", "routine", "low"))
        }
        result["priority"] = min(
            (item.get("priority") for item in opened if isinstance(item.get("priority"), dict)),
            key=lambda priority: tiers.get(priority.get("level"), 2),
            default=card.get("priority"),
        )
    return result


def _reminder_with(
    reminder: dict[str, Any], links: list[dict[str, Any]], today: date
) -> tuple[dict[str, Any] | None, str | None]:
    """The reminder after its links, or None when one closed it (with how)."""
    closes = _newest_link(links, "closes")
    if closes is not None:
        return None, closes.get("outcome") or "completed"
    revises = _newest_link(links, "revises")
    if revises is None:
        return reminder, None
    own_on = str(_first(reminder.get("evidence")).get("on") or "")
    own = reminder.get("evidence") or []
    if str(revises.get("on") or "") < own_on:
        # The reminder's own message is the later one: its date stands, the other message is the original.
        return {**reminder, "evidence": _roles([revises["evidence"]], own)}, None
    from hushh_mcp.services.mail_overview_brief import suggested_reminder_day

    moved = date.fromisoformat(revises["date"])
    return (
        {
            **reminder,
            "event_date": moved.isoformat(),
            "date_text": revises.get("date_text") or reminder.get("date_text"),
            "remind_on": suggested_reminder_day(
                str(reminder.get("kind")), moved, today
            ).isoformat(),
            "evidence": _roles(own, [revises["evidence"]]),
            "revised": {"from": reminder.get("event_date"), "from_text": reminder.get("date_text")},
        },
        None,
    )


@dataclass
class Part:
    """What one conversation holds that a link can change or that can change another finding."""

    cards: list[dict[str, Any]] = field(default_factory=list)
    reminders: list[dict[str, Any]] = field(default_factory=list)
    links: list[dict[str, Any]] = field(default_factory=list)


def apply_links(
    parts: dict[str, Part], today: date
) -> tuple[dict[str, Part], list[dict[str, Any]]]:
    """Every conversation's cards and reminders after the links that still stand, and the reminders
    a link closed (id and how), so a reminder the owner set for one can be lifted.

    A link stands only while what it changes still exists, so a conversation that was read again and
    no longer holds the request or the reminder takes the link with it.
    """
    present: set[tuple[str, str, str]] = set()
    for thread, part in parts.items():
        for card in part.cards:
            for obligation in card.get("obligations") or []:
                key = obligation_key(obligation)
                if key:
                    present.add((thread, "obligation", key))
        for reminder in part.reminders:
            if reminder.get("id"):
                present.add((thread, "reminder", str(reminder["id"])))
    by_target: dict[tuple[str, str, str], list[dict[str, Any]]] = {}
    for part in parts.values():
        for link in part.links:
            target = link.get("target") if isinstance(link, dict) else None
            if not isinstance(target, dict):
                continue
            slot = (str(target.get("thread")), str(target.get("kind")), str(target.get("key")))
            if slot in present:
                by_target.setdefault(slot, []).append(link)
    if not by_target:
        return parts, []
    # A message that moved another conversation's date may also have produced a reminder of its own
    # for that date (a scan reads the newest mail first, so it is often read before the order it
    # revises). One event is one reminder: the revised one stays, the duplicate does not.
    superseded: dict[str, set[tuple[Any, str]]] = {}
    for (target_thread, kind, key), found in by_target.items():
        if kind != "reminder":
            continue
        held = (
            next((r for r in parts[target_thread].reminders if str(r.get("id")) == key), None)
            if target_thread in parts
            else None
        )
        for link in found:
            if held is not None and link.get("effect") == "revises" and link.get("source"):
                superseded.setdefault(str(link["source"]), set()).add(
                    (held.get("kind"), str(link.get("date")))
                )
    result: dict[str, Part] = {}
    closed: list[dict[str, Any]] = []
    for thread, part in parts.items():
        cards = [_card_with(card, by_target, thread) for card in part.cards]
        reminders: list[dict[str, Any]] = []
        for reminder in part.reminders:
            if (reminder.get("kind"), str(reminder.get("event_date"))) in superseded.get(
                thread, ()
            ) and not (by_target.get((thread, "reminder", str(reminder.get("id"))))):
                continue
            found = by_target.get((thread, "reminder", str(reminder.get("id"))))
            if not found:
                reminders.append(reminder)
                continue
            changed, outcome = _reminder_with(reminder, found, today)
            if changed is None:
                closed.append({"id": reminder.get("id"), "outcome": outcome})
            else:
                reminders.append(changed)
        result[thread] = Part([card for card in cards if card is not None], reminders, part.links)
    return result, closed
