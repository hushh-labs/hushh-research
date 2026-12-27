"""Who the owner asked to have in a Calendar event, read from the owner's own words.

A name cannot be told from a title, an app or a time by its spelling, so no word
list here tries. The Calendar manifest's intake gene reads the authenticated
owner's messages and quotes each person it finds, each person the owner leaves out
and each offered choice the owner takes. This module only checks the answer:

- every field is present, so a missing one is a failed reading and never "nobody";
- every quote is the owner's own words in the message it cites;
- every word of a message is accounted for, so a name it skipped is noticed;
- a word that matches someone the owner knows is never just another word. The reading must
  say it is a guest, someone left out, or knowingly not a guest, quoting the words around it;
- a name set aside that way where a guest would stand is still raised (``left_unsure``).

One's tool arguments are never an input, so a guest One forgot is still found.
Provider content, tool results and One's replies are never sent. If the reading
fails its checks there is no answer, and Calendar prepares no review.
"""

from __future__ import annotations

import asyncio
import calendar
import json
import logging
import re
import time
import unicodedata
from pathlib import Path
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict

from hushh_mcp.hushh_adk.manifest import ManifestLoader
from hushh_mcp.hushh_adk.single_turn import build_single_turn_agent, run_single_turn
from hushh_mcp.one_adk.request_secrets import resolve_request_secret
from hushh_mcp.services.spoken_name_resolver import normalize_spoken_name

logger = logging.getLogger(__name__)

_GENE = "agent_calendar_participant_intake"
STATE_UNREAD = "temp:hussh:calendar_intake_unread_turn"
# At most two readings and one wait. The second starts when the first is slow or wrong,
# and the first good answer wins. After that the turn has no more, whatever One calls.
_READINGS = 2
_SECOND_AFTER_SECONDS = 5.0
_TOTAL_SECONDS = 14.0
# A longer message is a pasted text: repeating all of it back would only time out. The
# people the owner knows are still looked for in all of it.
_MAX_ACCOUNTED_WORDS = 250
# A short form must be this long to point at a longer name: "roop" for "Roopman".
_MIN_SHORT_FORM = 4

# Sizes are checked in ``_problem``: the provider refuses a schema with this many limits.
_MAX_ENTRIES = 50
_MAX_PHRASE = 320


class Participant(BaseModel):
    model_config = ConfigDict(extra="forbid")

    phrase: str
    message_index: int
    meeting: int
    instead_of: str


class Removed(BaseModel):
    """The owner's words for leaving someone out, and who on the list they mean."""

    model_config = ConfigDict(extra="forbid")

    phrase: str
    message_index: int
    names: list[str]


class Restored(BaseModel):
    """The owner's words that take a removal back, and who left out earlier they mean."""

    model_config = ConfigDict(extra="forbid")

    phrase: str
    message_index: int
    names: list[str]


class Chosen(BaseModel):
    """The owner's words that take one offered choice, such as "2" or "the work one"."""

    model_config = ConfigDict(extra="forbid")

    phrase: str
    message_index: int


class NotGuest(BaseModel):
    """A word that matches someone the owner knows and is no guest here, with its context."""

    model_config = ConfigDict(extra="forbid")

    word: str
    quote: str
    message_index: int


class ParticipantIntake(BaseModel):
    """One reading. No field has a default: an incomplete answer is not an answer."""

    model_config = ConfigDict(extra="forbid")

    attendance: Literal["named", "only_owner", "not_said", "unclear"]
    operation: Literal["add", "replace", "correct", "none"]
    participants: list[Participant]
    removed: list[Removed]
    restored: list[Restored]
    chosen: list[Chosen]
    not_guests: list[NotGuest]
    other_words: list[str]


def nobody_said() -> ParticipantIntake:
    """The reading for no new words at all."""
    return ParticipantIntake(
        attendance="not_said",
        operation="none",
        participants=[],
        removed=[],
        restored=[],
        chosen=[],
        not_guests=[],
        other_words=[],
    )


async def _ask(context: Any, request: dict[str, Any], *, seconds: float) -> ParticipantIntake:
    """One reading by the gene, on the owner's own admitted model."""
    model = await context._invocation_context.agent.canonical_model_async(context)
    manifest = ManifestLoader.load(str(Path(__file__).with_name("agent.yaml")))
    gene = next(item for item in manifest.subagents if item.id == _GENE)
    result = await run_single_turn(
        build_single_turn_agent(gene, output_schema=ParticipantIntake, model=model),
        prompt_parts=json.dumps(request, ensure_ascii=False),
        user_id=context.state["hussh:user_id"],
        consent_token=resolve_request_secret(context.state.get("hussh:consent_token")),
        timeout_seconds=seconds,
    )
    return ParticipantIntake.model_validate(result)


def _quoted(phrase: str, text: str) -> bool:
    """Whether these are whole words, or one whole address, the owner typed."""
    if "@" in phrase:
        return phrase.casefold() in typed_addresses(text)
    wanted = normalize_spoken_name(phrase)
    return bool(wanted) and f" {wanted} " in f" {normalize_spoken_name(text)} "


def typed_addresses(text: str) -> set[str]:
    """Every whole mailbox in ``text``, casefolded. Part of an address is never one."""
    found = re.findall(r"[^\s<>()\[\]{},;:\"'“”‘’|]+@[^\s<>()\[\]{},;:\"'“”‘’|@]+", text)
    return {address.strip(".!?*_`").casefold() for address in found}


def _words(text: str) -> list[str]:
    """Words that hold a letter. A bare number or symbol can never be a person."""
    folded = unicodedata.normalize("NFKC", text).casefold()
    kept = "".join(c if unicodedata.category(c)[0] in "LNM" else " " for c in folded)
    return [word for word in kept.split() if any(c.isalpha() for c in word)]


def _quotes(intake: ParticipantIntake) -> list[Participant | Removed | Restored | Chosen]:
    return [*intake.participants, *intake.removed, *intake.restored, *intake.chosen]


def _known_words(messages: list[str], known: list[str], on_list: list[str]) -> list[str]:
    """The owner's words that match someone they know and who is not already on the list."""
    names = {word for name in known for word in normalize_spoken_name(name).split()}
    listed = {word for name in on_list for word in normalize_spoken_name(name).split()}

    def matches(word: str) -> bool:
        said = normalize_spoken_name(word)
        return said not in listed and (
            said in names
            or len(said) >= _MIN_SHORT_FORM
            and any(name.startswith(said) and len(name) - len(said) > 1 for name in names)
        )

    spoken = dict.fromkeys(word for text in messages for word in _words(text))
    return [word for word in spoken if matches(word)]


def _placed_words(intake: ParticipantIntake) -> set[str]:
    """The words the reading gave a meaning, not the ones it only listed as the rest."""
    pieces = [
        *(one.phrase for one in _quotes(intake)),
        *(one.word for one in intake.not_guests),
    ]
    return {word for piece in pieces for word in _words(piece)}


def _unread_words(intake: ParticipantIntake, messages: list[str]) -> list[str]:
    """The owner's words this reading says nothing about."""
    covered = _placed_words(intake) | {w for piece in intake.other_words for w in _words(piece)}
    spoken = [words for text in messages if len(words := _words(text)) <= _MAX_ACCOUNTED_WORDS]
    return list(dict.fromkeys(w for words in spoken for w in words if w not in covered))


def _in_context(one: NotGuest, messages: list[str]) -> bool:
    """Whether the quote is the owner's own words, holds this word and shows what is around it."""
    if not 0 <= one.message_index < len(messages) or len(one.quote) > _MAX_PHRASE:
        return False
    text, quote = messages[one.message_index], one.quote.strip()
    word, around = _words(one.word), _words(quote)
    return (
        len(word) == 1
        and word[0] in around
        and quote in text
        and (len(around) > 1 or len(_words(text)) == 1)
    )


# Where a guest stands in a request. These never find a guest and never decide that someone is
# one. They only stop a person the owner knows from being set aside in such a place unasked.
_INVITING = frozenset({"invite", "add", "include"})
_MEETING = frozenset({"with", "w", "meet", "call"})
_REFUSING = frozenset({"not", "no", "dont", "never", "without"})
_JOINING = frozenset({",", "&", "+", "/", "and", "aur", "n", "plus", "or", "और"})
_AFTER = (("ke", "saath"), ("ke", "sath"), ("ko",), ("के", "साथ"), ("को",))
_DATE_WORDS = frozenset(
    name.casefold()
    for names in (calendar.month_name, calendar.month_abbr, calendar.day_name, calendar.day_abbr)
    for name in names
    if name
)


def _stands_as_guest(tokens: list[str], at: int, people: set[str], cues: frozenset[str]) -> bool:
    """Whether the word at ``at`` is in the place of a guest: "with giri, jhumma", "call roop"."""
    here = tokens[at]
    beside = tokens[max(at - 1, 0) : at] + tokens[at + 1 : at + 2]
    if here in _DATE_WORDS and any(one[:1].isdigit() for one in beside):
        return False
    if any(tuple(tokens[at + 1 : at + 1 + len(after)]) == after for after in _AFTER):
        return True
    left = at - 1
    joined = False
    while left >= 0 and tokens[left] not in cues:
        if tokens[left] not in _JOINING and tokens[left] not in people:
            break
        joined = joined or (tokens[left] in people and tokens[left + 1] in _JOINING)
        left -= 1
    else:
        return left >= 0 and tokens[max(left - 1, 0)] not in _REFUSING
    right = at + 1
    while right < len(tokens) and tokens[right] in _JOINING:
        right += 1
    return joined or (at + 1 < right < len(tokens) and tokens[right] in people)


def _tokens(text: str) -> list[str]:
    """Words and joining marks in order. A possessive keeps its mark, so it is not the person."""
    plain = unicodedata.normalize("NFKC", text).casefold().replace("’", "'").replace("n't", "nt")
    return [
        one if len(one) == 1 or "'" in one.strip("'") else one.strip("'\"“”*_")
        for one in re.findall(r"[^\s,;&+/.!?:()]+|[,;&+/.!?:()]", plain)
    ]


def left_unsure(
    intake: ParticipantIntake,
    messages: list[str],
    *,
    known: list[str],
    on_list: list[str],
    change: Literal["create", "edit"],
) -> list[str]:
    """People the owner knows whom the reading set aside although they stand as a guest.

    Every place the word appears counts, whatever part the reading quoted. An older message
    counts only when this event's people come from it, or when nobody was found at all. In an
    edit "my sync with Ari" says which event it is, so only words that add someone count.
    """
    quoted = {word for one in _quotes(intake) for word in _words(one.phrase)}
    aside = {word for one in intake.not_guests for word in _words(one.word)} - quoted
    guests = {word for one in intake.participants for word in _words(one.phrase)}
    cues = _INVITING if change == "edit" else _INVITING | _MEETING
    mine = {one.message_index for one in intake.participants} | {len(messages) - 1}
    nobody = not intake.participants and intake.attendance != "only_owner"
    found = []
    for index, text in enumerate(messages):
        if index not in mine and not nobody:
            continue
        tokens = _tokens(text)
        known_here = set(_known_words([text], known, on_list))
        people = guests | known_here
        found += [
            word
            for at, word in enumerate(tokens)
            if word in aside & known_here and _stands_as_guest(tokens, at, people, cues)
        ]
    return list(dict.fromkeys(found))


def _problem(
    intake: ParticipantIntake,
    messages: list[str],
    on_list: list[str],
    known_words: list[str],
    left_out: list[str] | None = None,
) -> str:
    """Why this reading can't be used, in words the retry can act on, or nothing."""
    quotes = _quotes(intake)
    if (
        max(len(one) for one in (intake.participants, intake.removed, intake.restored))
        > _MAX_ENTRIES
        or len(intake.chosen) > _MAX_ENTRIES
    ):
        return "Too many entries."
    if any(
        not 0 <= one.message_index < len(messages)
        or not one.phrase.strip()
        or len(one.phrase) > _MAX_PHRASE
        or not _quoted(one.phrase, messages[one.message_index])
        for one in quotes
    ):
        return "A phrase was not copied exactly from the message it cites."
    if any(one.meeting < 1 for one in intake.participants):
        return "meeting starts at 1."
    known = {normalize_spoken_name(name) for name in on_list}
    if any(
        normalize_spoken_name(name) not in known for one in intake.removed for name in one.names
    ):
        return "removed.names may only hold names from already_on_list."
    earlier = {normalize_spoken_name(name) for name in left_out or ()}
    if any(
        normalize_spoken_name(name) not in earlier for one in intake.restored for name in one.names
    ):
        return "restored.names may only hold names from left_out_earlier."
    if (intake.attendance == "named") != bool(intake.participants):
        return "attendance must be named exactly when participants lists someone."
    if not all(_in_context(one, messages) for one in intake.not_guests):
        return (
            "Each not_guests entry needs one word and, in quote, that word with the words next "
            "to it, copied exactly from the message it cites."
        )
    placed = _placed_words(intake)
    if unplaced := [word for word in known_words if word not in placed]:
        return (
            f"These words match people the owner knows: {', '.join(unplaced[:40])}. "
            "Put each one in participants, removed or not_guests."
        )
    if missing := _unread_words(intake, messages):
        return f"These words were not accounted for: {', '.join(missing[:40])}."
    return ""


async def _first_good_reading(
    context: Any,
    request: dict[str, Any],
    messages: list[str],
    names: list[str],
    known_words: list[str],
    left_out: list[str],
) -> ParticipantIntake | None:
    ends = time.monotonic() + _TOTAL_SECONDS
    running: set[asyncio.Task[ParticipantIntake]] = set()
    started = 0
    try:
        while (left := ends - time.monotonic()) > 0 and (running or started < _READINGS):
            if started < _READINGS:
                running.add(asyncio.create_task(_ask(context, dict(request), seconds=left)))
                started += 1
            wait = left if started == _READINGS else min(left, _SECOND_AFTER_SECONDS)
            done, running = await asyncio.wait(
                running, timeout=wait, return_when=asyncio.FIRST_COMPLETED
            )
            for task in done:
                if (error := task.exception()) is not None:
                    outcome = type(error).__name__
                    request["fix"] = "The answer did not match the schema."
                elif problem := _problem(task.result(), messages, names, known_words, left_out):
                    outcome, request["fix"] = "rejected", problem
                else:
                    return task.result()
                logger.info("calendar.participant_intake outcome=failed reason=%s", outcome)
    finally:
        for task in running:
            task.cancel()
        await asyncio.gather(*running, return_exceptions=True)
    return None


async def read_participants(
    context: Any,
    *,
    change: Literal["create", "edit"],
    messages: list[str],
    on_list: list[dict[str, Any]],
    known: list[str] | None = None,
    left_out: list[str] | None = None,
) -> ParticipantIntake | None:
    """The people these messages ask for, or None when they could not be read.

    ``on_list`` holds each kept guest's ``name`` and whether they are ``settled``, and
    ``known`` the names of people the owner knows. Only the owner's own words that match
    one are passed on, so no name from a contact list reaches the reading. ``left_out`` holds
    who the owner took off this list earlier, so the owner can take that back. A failure is
    final for the turn, so a slow model costs the owner one bounded wait and never one wait
    for each call One makes.
    """
    turn = str(getattr(context, "invocation_id", "") or "")
    if turn and context.state.get(STATE_UNREAD) == turn:
        return None
    request: dict[str, Any] = {
        "change": change,
        "messages": [{"index": index, "text": text} for index, text in enumerate(messages)],
        "already_on_list": on_list,
    }
    if left_out:
        request["left_out_earlier"] = left_out
    names = [str(one["name"]) for one in on_list]
    known_words = _known_words(messages, known or [], [*names, *(left_out or ())])
    if known_words:
        request["maybe_people"] = known_words
    from hushh_mcp.one_adk.agui_turn_timing import turn_stage

    with turn_stage("people_reading"):
        intake = await _first_good_reading(
            context, request, messages, names, known_words, left_out or []
        )
    if intake is None:
        context.state[STATE_UNREAD] = turn
        logger.info("calendar.participant_intake outcome=unread")
    else:
        logger.info("calendar.participant_intake outcome=read people=%d", len(intake.participants))
    return intake


__all__ = [
    "Chosen",
    "NotGuest",
    "Participant",
    "ParticipantIntake",
    "Removed",
    "Restored",
    "left_unsure",
    "nobody_said",
    "read_participants",
    "typed_addresses",
]
