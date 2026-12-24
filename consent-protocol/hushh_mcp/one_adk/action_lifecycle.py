"""Whether something One worked on really happened.

A meeting, email, connection request or location share goes through stages. It is talked
about, waits on a question, is drafted for review, is called off, or is done. Only a
receipt from the tool that carried it out makes it done. A draft that later looks like a
booking is how One once "remembered" a meeting nobody had confirmed.

The stage comes from tool calls and their results, never from what One said. Memory,
summaries and the owner's other chats ask here before they keep a turn:

- an unfinished action stays in its own chat. Other chats get only what the owner said about
  themselves beside it, labelled as an unfinished request;
- a card the owner tapped in the app is done once the pod's own log holds its receipt;
- inside its own chat it is summarised with its stage beside it;
- a done action keeps its receipt;
- a line saying an action happened needs a source, when memory is written and again when it is
  recalled (``judged``): a receipt, or the owner saying so themselves. The tool calls that
  would prove it unfinished may be gone by then, so having no source is enough to refuse.
  Words only decide which lines are asked for one, so "completed their MBA" is never lost.
"""

from __future__ import annotations

import hashlib
import logging
import re
from calendar import day_name, month_name
from collections.abc import Callable, Iterable
from typing import Any, Literal, NamedTuple

logger = logging.getLogger(__name__)

Stage = Literal["discussed", "pending_clarification", "draft_prepared", "cancelled", "completed"]

# Tools that prepare an outside action for the owner to confirm, and the area they act in.
_AREAS = {
    "propose_calendar_event": "calendar",
    "propose_calendar_reschedule": "calendar",
    "propose_calendar_cancellation": "calendar",
    "propose_calendar_schedule": "calendar",
    "propose_calendar_booking_link": "calendar",
    "confirm_prepared_calendar_proposal": "calendar",
    "open_calendar_invitation": "calendar",
    "open_gmail_email_draft": "email",
    "open_gmail_reply_draft": "email",
    "open_gmail_forward_draft": "email",
    "open_gmail_information_request_reply": "email",
    "propose_scheduled_gmail_send": "email",
    "propose_location_action": "location",
    "propose_send_message": "message",
    "propose_send_circle_message": "message",
    "propose_information_request": "information_request",
    "propose_document_request": "information_request",
    "propose_drive_share": "sharing",
    "propose_drive_file_share": "sharing",
    "propose_drive_bulk_share": "sharing",
}
# The app's governed actions share one tool, so the action's own id says the area.
_APP_ACTION_TOOL = "propose_app_action"
_APP_AREAS = {"connect": "connections", "location": "location"}
# Opening a screen or looking someone up changes nothing outside the app.
_LOOKING = ("open", "search", "explore", "find", "refresh", "review", "setup", "chat")
# A preparing tool can never report one of these. Only the tool that acted does.
_DONE = frozenset({"confirmed", "executed", "sent", "completed", "created", "shared"})
_CANCELLED = frozenset({"cancelled", "canceled", "withdrawn", "expired"})
_ASKING = re.compile(
    r"input_(?:required|needed)|.*clarification.*|.*choice_needed|.*selection.*|ambiguous"
    r"|disambiguation_required|recipient_\w+_required"
)
# Answers from a preparing tool that left something on screen to review. Any other answer,
# such as a failure or one this list doesn't know, prepared nothing.
_PREPARED = _DONE | {
    "confirmation_required", "review_required", "draft_opened", "proposal_ready", "ready",
    "confirm_pending", "pending", "already_pending", "ok",
}  # fmt: skip
_EXECUTORS = {
    "confirm_prepared_calendar_proposal": _DONE,
    "gmail_manage_drafts": frozenset({"sent", "already_sent"}),
}
# This one tool reads, saves and sends drafts. Only sending a prepared one is an action here.
_DRAFTS_TOOL, _SEND_DRAFT = "gmail_manage_drafts", "send_prepared"

# On a tool's saved result: the proposals the pod's own log says the owner's tap carried out.
APP_RECEIPTS = "app_receipts"
# The web app's label for the same thing (use-chat-memory.ts). The memory manager knows it.
UNFINISHED_REQUEST_PREFIX = "[Unfinished request]"

_STAGE_NOTES = {
    "discussed": "talked about only; nothing was prepared or done",
    "pending_clarification": "waiting on a question; nothing was prepared or done",
    "draft_prepared": "prepared for review only; not booked, sent, shared or connected here",
    "cancelled": "called off; nothing was done",
    "completed": "done, with a receipt",
}


# Words that say an outside action already happened, by the action they name. They decide only
# which lines need a source. A word too few is still covered by PAST_ACTIONS_RULE.
_DONE_VERB = r"(?: ho ga?y[aei]| ho gai| ho chuk[aei]| kar di(?:y[ae]|a)?)"
_HAPPENED = re.compile(
    rf"""(?<!\w)(?:
      (?P<schedule>(?:re)?scheduled|(?:re)?schedule{_DONE_VERB.replace(" ", "[ ]")}|शेड्यूल[ ](?:हो|कर))
    | (?P<book>(?:pre|re)?booked|book{_DONE_VERB.replace(" ", "[ ]")}|बुक[ ](?:हो|कर))
    | (?P<send>(?:re)?sent|send{_DONE_VERB.replace(" ", "[ ]")}|went[ ]out|bhej[ ]di(?:y[ae]|a)?|भेज[ ]दि?[यीए]ा?)
    | (?P<mail>e-?mailed)
    | (?P<invite>(?:re)?invited|invite{_DONE_VERB.replace(" ", "[ ]")})
    | (?P<calendar>(?:on|in|to)[ ](?:the|your|their|his|her|my|our)[ ]calendar)
    | (?P<set>set[ ](?:up[ ])?for)
    | (?P<complete>completed)
    | (?P<confirm>confirmed|confirm{_DONE_VERB.replace(" ", "[ ]")})
    | (?P<share>shared|share{_DONE_VERB.replace(" ", "[ ]")})
    | (?P<connect>connected)
    | (?P<cancel>cancell?ed|cancel{_DONE_VERB.replace(" ", "[ ]")})
    )(?!\w)""",
    re.IGNORECASE | re.VERBOSE,
)
# What One books, sends or shares. Beside one of these, any done word is about One's own work.
_ONES_THING = re.compile(
    r"\b(?:meetings?|events?|invit(?:e|es|ations?)|calendar|e-?mails?|mail|messages?|requests?"
    r"|drafts?|location|files?|documents?|\d{1,2}(?::\d\d)? ?[ap]m)\b|मीटिंग|मेल|मैसेज",
    re.IGNORECASE,
)
# The owner books these with someone else. One has no tool for any of them.
_BOOKED_ELSEWHERE = re.compile(
    r"\b(?:flights?|trains?|bus|cab|taxi|tickets?|trips?|holidays?|vacations?|honeymoon|cruise"
    r"|hotels?|rooms?|resort|villa|tables?|venue|surgery|tests?|exams?)\b",
    re.IGNORECASE,
)
_WAS_DONE_TO_THEM = re.compile(
    r"\b(?:owner|user|person|they|he|she|i) (?:\w+ )?(?:is|are|was|were|been|got|get|am)"
    r" (?:\w+ )?(?:sent|invited)\b",
    re.IGNORECASE,
)
# A sentence holding one of these asks, hopes or doubts. It doesn't say that something happened.
_NOT_A_STATEMENT = re.compile(
    r"\?|\b(?:please|pls|want|wants|need|needs|make sure|ensure|let['’]?s|let me|can|could|would"
    r"|should|if|once|when|until|unless|after|before|will|not|never|\w+n['’]t|get|have it|has to"
    r"|have to|hope|think|maybe|asked|chahiye|karo|kar do)\b",
    re.IGNORECASE,
)
_FILLER = frozenset(
    """the and for with that this from has have had been was were are you your his her its their
    they she our owner owners user person who one now all set also just very done already""".split()
)
_SENTENCE = re.compile(r"(?<=[.!?।])\s+|\n+")

# A saved line that may show where a claim came from: who wrote it, its text, its receipt.
Line = tuple[str | None, str, bool]
Verdict = Literal["plain", "sourced", "unproven"]


def _done_words(text: str) -> set[str]:
    return {str(match.lastgroup) for match in _HAPPENED.finditer(text)}


def _claims(text: str) -> list[str]:
    """The sentences here that say an outside action happened."""
    return [" ".join(one.split()) for one in _SENTENCE.split(str(text or "")) if _done_words(one)]


def claims_action_happened(text: str) -> bool:
    """Whether these words say a meeting, email, request or share was already carried out."""
    return bool(_claims(text))


def _subject(text: str) -> set[str]:
    words = re.findall(r"\w+", _HAPPENED.sub(" ", text).casefold())
    return {word for word in words if (len(word) > 2 or word.isdigit()) and word not in _FILLER}


def _same_claim(claim: str, sentence: str) -> bool:
    """Whether a sentence says the same thing happened to the same thing."""
    about = _subject(claim)
    return (
        bool(about)
        and _done_words(claim) <= _done_words(sentence)
        and len(about & _subject(sentence)) * 5 >= len(about) * 3
    )


def _about_ones_work(claim: str) -> bool:
    """Whether a claim is about something One itself does, not the owner's own life."""
    done = _done_words(claim)
    if _ONES_THING.search(claim) or done & {"schedule", "calendar", "mail"}:
        return True
    if done & {"send", "invite"}:
        return not _WAS_DONE_TO_THEM.search(claim)
    return "book" in done and not _BOOKED_ELSEWHERE.search(claim)


def _no_lines(_claim: str) -> Iterable[Line]:
    return ()


def judged(
    text: str,
    *,
    author: str | None,
    receipt: bool = False,
    curated: bool = False,
    lines: Callable[[str], Iterable[Line]] = _no_lines,
) -> Verdict:
    """Whether a line may be remembered or told to another chat, by where it came from.

    ``plain`` claims no action, ``sourced`` claims one that has a receipt or that the owner
    told themselves, ``unproven`` does neither and stays out. A line of unknown origin is
    treated as One's.

    ``curated`` is a fact written about the owner. It is kept without a source when it is about
    their life and no unproven line of One's says the same, so a degree or a flight survives and
    a meeting nobody confirmed does not. ``lines`` finds the saved lines to look in.
    """
    claims = [] if author == "user" else _claims(text)
    if not claims:
        return "plain"
    if receipt:
        return "sourced"
    verdict: Verdict = "sourced"
    for claim in claims:
        unproven = False
        for said_by, line, proven in lines(claim):
            mine = said_by == "user"
            if not any(
                _same_claim(claim, one) and not (mine and _NOT_A_STATEMENT.search(one))
                for one in _SENTENCE.split(line)
            ):
                continue
            if mine or proven:
                break
            unproven = True
        else:
            if unproven or not curated or _about_ones_work(claim):
                return "unproven"
            verdict = "plain"
    return verdict


def recallable(text: str, *, author: str | None, receipt: bool, **source: Any) -> bool:
    """Whether another chat may be told this (``judged``). The owner's own words always may."""
    return judged(text, author=author, receipt=receipt, **source) != "unproven"


def _parts(event: Any) -> Iterable[Any]:
    return getattr(getattr(event, "content", None), "parts", None) or ()


def _area(name: str, args: Any) -> str:
    args = args if isinstance(args, dict) else {}
    if name == _DRAFTS_TOOL:
        return "email" if args.get("action") == _SEND_DRAFT else ""
    if name != _APP_ACTION_TOOL:
        return _AREAS.get(name, "")
    group, _, verb = str(args.get("action_id") or "").partition(".")
    return "" if verb.startswith(_LOOKING) else _APP_AREAS.get(group, "")


def _stage(name: str, response: Any) -> Stage:
    response = response if isinstance(response, dict) else {}
    status = str(response.get("status") or "")
    if status in _EXECUTORS.get(name, ()):
        return "completed"
    if status in _CANCELLED:
        return "cancelled"
    if _ASKING.fullmatch(status):
        return "pending_clarification"
    # History saved before a draft kept its status still has the draft's id.
    prepared = status in _PREPARED or (not status and bool(draft_ref(response)))
    return "draft_prepared" if prepared else "discussed"


class _Step(NamedTuple):
    """One action in one turn: how far it got, and which draft it was about, if that is known."""

    turn: str
    area: str
    draft: str
    stage: Stage


def _steps(events: Iterable[Any]) -> list[_Step]:
    """Every action touched, in order. A draft confirmed in the same turn is one finished step."""
    calls: dict[tuple[str, str], tuple[str, str]] = {}
    steps: dict[tuple[str, str, str], _Step] = {}

    def add(step: _Step) -> None:
        # A bare call, or a draft with no id, is the same action as the answer that follows it.
        steps.pop((step.turn, step.area, ""), None)
        steps.pop((step.turn, step.area, step.draft), None)
        steps[(step.turn, step.area, step.draft)] = step

    for event in events:
        turn = str(getattr(event, "invocation_id", "") or "")
        if not turn:
            continue
        for part in _parts(event):
            if (call := getattr(part, "function_call", None)) is not None:
                name, args = str(getattr(call, "name", "") or ""), getattr(call, "args", None)
                if area := _area(name, args):
                    calls[(turn, name)] = (area, draft_ref(args))
                    if not any(key[:2] == (turn, area) for key in steps):
                        add(_Step(turn, area, "", "discussed"))
            elif (answer := getattr(part, "function_response", None)) is not None:
                name = str(getattr(answer, "name", "") or "")
                response = getattr(answer, "response", None)
                area, asked = calls.get((turn, name)) or (_AREAS.get(name, ""), "")
                if not area:
                    continue
                draft, stage = draft_ref(response) or asked, _stage(name, response)
                tapped = (getattr(event, "custom_metadata", None) or {}).get(APP_RECEIPTS) or ()
                if draft and draft in tapped:
                    stage = "completed"
                elif stage == "completed" and not draft:
                    # It finished the newest draft of this turn, or of an earlier one.
                    draft = next(
                        (s.draft for s in reversed(steps.values()) if s[:2] == (turn, area)), ""
                    )
                add(_Step(turn, area, draft, stage))
    return list(steps.values())


def draft_ref(response: Any) -> str:
    """The id a draft's receipt is filed under in the pod's log, or "" when it has none.

    A reply is sent under the sealed reference to the email it answers, so its id is a digest
    of that. A Drive review carries its id on its card.
    """
    if not isinstance(response, dict):
        return ""
    if source := response.get("source_mail_ref"):
        return reply_ref(str(source))
    directive = response.get("directive")
    payload = directive.get("payload") if isinstance(directive, dict) else None
    shown = payload.get("directiveId") if isinstance(payload, dict) else None
    return str(response.get("proposal_id") or shown or "")


def reply_ref(source_mail_ref: str) -> str:
    """A reply's id. It names the draft without holding anything that opens the email."""
    return f"reply_{hashlib.sha256(source_mail_ref.encode()).hexdigest()[:32]}"


async def with_app_receipts(events: list[Any], *, owner: str) -> list[Any]:
    """The same events, with the drafts the owner carried out by tapping their card marked done.

    A tap on Send or Add to Calendar never passes through the chat. Its receipt is in the pod's
    sealed log, and that is the only thing asked here, never the app or anything One said. When
    the log can't be read the draft stays unfinished.
    """
    prepared = {
        proposal
        for event in events
        for part in _parts(event)
        if (answer := getattr(part, "function_response", None)) is not None
        and getattr(answer, "name", None) in _AREAS
        and (proposal := draft_ref(getattr(answer, "response", None)))
    }
    if not prepared:
        return events
    from hushh_mcp.services.pod_action_proposals import pod_action_proposals  # noqa: PLC0415

    try:
        done = await pod_action_proposals().carried_out(owner_id=owner, proposal_ids=prepared)
    except Exception as exc:  # noqa: BLE001 - without its receipt a draft is only a draft
        logger.warning("action_lifecycle.app_receipts_unread kind=%s", type(exc).__name__)
        return events

    def marked(event: Any) -> Any:
        mine = sorted(
            done
            & {
                draft_ref(getattr(answer, "response", None))
                for part in _parts(event)
                if (answer := getattr(part, "function_response", None)) is not None
            }
        )
        if not mine:
            return event
        metadata = {**(event.custom_metadata or {}), APP_RECEIPTS: mine}
        return event.model_copy(update={"custom_metadata": metadata})

    return [marked(event) for event in events] if done else events


def turn_stages(events: Iterable[Any]) -> dict[str, tuple[str, Stage]]:
    """Each turn that touched an outside action, with its area and how far it got."""
    return {step.turn: (step.area, step.stage) for step in _steps(events)}


def receipt_turns(events: Iterable[Any]) -> frozenset[str]:
    """The turns whose every outside action was carried out, each with its tool's receipt."""
    steps = _steps(events)
    unfinished = {step.turn for step in steps if step.stage != "completed"}
    return frozenset(step.turn for step in steps) - unfinished


def _text(event: Any) -> str:
    return " ".join(str(text) for part in _parts(event) if (text := getattr(part, "text", None)))


def stage_note(stage: Stage, area: str) -> str:
    """The stage in words a summary can carry beside the turn."""
    return f"[{area.replace('_', ' ')} status: {_STAGE_NOTES[stage]}]"


# A plain statement by the owner about themselves, or an ask to remember. The web app has the
# same rules (ownerFacts in chat-memory-runtime.ts).
_ABOUT_OWNER = re.compile(
    r"\b(?:my|our) (?:[\w'’.-]+,? ){0,6}(?:is|are|was|were|has|had|will be|moved to|changed to"
    r"|lives?|works?|likes?|loves?|hates?)\b"
    r"|\b(?:birthday|anniversary) is\b|\bfavou?rite [\w'’-]+ is\b"
    r"|\bi(?:['’]ve)? (?:(?:also|really|still|now|usually|always|never|just|recently|do not|don['’]t"
    r"|can['’]?t|cannot) )*(?:have|had|live|work|moved to|prefer|love|like|hate|enjoy|speak|teach"
    r"|study|studied|graduated|completed|finished|grew up|was born|got married|eat|drink|drive|own"
    r"|play|suffer|avoid)\b(?! to\b)"
    r"|\bi(?:['’]?m| am) (?:(?:not|also|very|severely|really|quite) )*(?:(?:a|an) (?!bit|little|few)"
    r"|(?:\w+ )?(?:allergic|intolerant|vegetarian|vegan|diabetic|coeliac|celiac)\b"
    r"|(?:from|based|married|single|divorced|pregnant|retired|deaf|blind)\b)"
    r"|\b(?:meri|mera|mere) (?:[\w'’.-]+ ){0,4}(?:hai|hain)\b"
    r"|\b(?:please |pls )?remember (?:that|my|i)\b|\byaad rakh",
    re.IGNORECASE,
)
_ASK_VERBS = (
    r"(?:e-?mail|mail|message|text|write|reply|forward|send|draft|tell|ask|let|inform|remind|call"
    r"|ping|book|schedule|reschedule|meet|set|add|remove|drop|skip|invite|share|connect|cancel|move"
    r"|make|change|find|check|show|create|put|say)"
)
_LEAD = r"(?:(?:and|so|then|also|now|please|pls|can you|could you|just|hey|hi|ok|okay|one)[, ]+)*"
_QUESTION = re.compile(
    r"^(?:what|who|when|where|why|how|which|is|are|do|does|did|can|could|would|should)\b",
    re.IGNORECASE,
)
_ASKS = re.compile(
    rf"^{_LEAD}{_ASK_VERBS}\b|\b(?:batao|bata do|bhejo|bhej do|karo|kar do|bolo|bol do|likho|hata do)\b",
    re.IGNORECASE,
)
# Where a request starts inside a sentence that opened with a fact.
_THEN_ASKS = re.compile(
    rf"(?:\s*[,;:]\s*|\s+[-\u2013\u2014]\s+|\s+(?=(?:and|so|then|please|pls)\b)){_LEAD}{_ASK_VERBS}\b.*$",
    re.IGNORECASE | re.DOTALL,
)
# "My meeting with Giri is at 5" is the unfinished request again, not a fact about the owner.
_ABOUT_THE_TASK = re.compile(
    r"\b(?:my|our|a|an|the|another) (?:[\w'’.-]+ ){0,2}"
    r"(?:meetings?|events?|calls?|invit(?:e|ation)s?|e-?mails?|drafts?|appointments?)\b",
    re.IGNORECASE,
)

# Capitalised words that are nobody's name and no plan's title.
_NOT_NAMES = frozenset(
    """the and you your yours for with what which who when where how why can could would should
    that this these they their there here has have had will not yes sure okay done ready add added
    send sent book booked make set move change changed schedule scheduled meet meeting email mail
    invite share ask tell also please let want need got just still today tomorrow tonight morning
    afternoon evening noon calendar google gmail hussh one app tap draft review card all are was
    """.split()
) | {word.casefold() for word in (*day_name, *month_name) if word}


def _owner_facts(text: str) -> str:
    """What the owner said about themselves in a message that also asked for something."""
    facts = []
    for sentence in _SENTENCE.split(text):
        said = sentence.strip()
        if said.endswith("?") or _QUESTION.match(said) or _ASKS.search(said):
            continue
        fact = _THEN_ASKS.sub("", said)
        if _ABOUT_OWNER.search(fact) and not _ABOUT_THE_TASK.search(fact):
            facts.append(fact)
    return " ".join(facts)


def _names(text: str, *, openers: Iterable[str] | None = None) -> set[str]:
    """The capitalised words here, which is how a person or a plan is written.

    Any sentence opens with a capital, so its first word counts only when it is in ``openers``.
    """
    found: set[str] = set()
    for sentence in re.split(r"[.!?:;\n]+", re.sub(r"[*_\"“”()\[\]#>]+", " ", text)):
        for index, word in enumerate(re.findall(r"[^\W\d_]+", sentence)):
            name = word.casefold()
            if len(word) < 3 or not word[0].isupper() or name in _NOT_NAMES:
                continue
            if index or openers is None or name in openers:
                found.add(name)
    return found


def _drafted_names(turn: Iterable[Any]) -> set[str]:
    """Who and what an unfinished turn was about, from what the owner and One said in it."""
    lines = [(getattr(event, "author", None), _text(event)) for event in turn]
    owner = {
        word.casefold()
        for author, text in lines
        if author == "user"
        for word in re.findall(r"[^\W\d_]+", text)
    }
    return set().union(
        *(_names(text, openers=() if author == "user" else owner) for author, text in lines)
    )


def _unfinished_fact(event: Any) -> Any | None:
    """The owner's message cut down to its facts and labelled, or None when it holds none."""
    facts = _owner_facts(_text(event))
    if not facts:
        return None
    part = next(part for part in _parts(event) if getattr(part, "text", None))
    labelled = part.model_copy(update={"text": f"{UNFINISHED_REQUEST_PREFIX} {facts}"})
    content = event.content.model_copy(update={"parts": [labelled]})
    return event.model_copy(update={"content": content})


class _OpenDrafts:
    """Who and what each draft that nobody finished is about, draft by draft."""

    def __init__(self) -> None:
        self._names: dict[tuple[str, str], set[str]] = {}

    def take(self, step: _Step, names: set[str]) -> None:
        key = (step.area, step.draft)
        if step.stage != "completed":
            self._names[key] = self._names.pop(key, set()) | names
            return
        mine = [held for held in self._names if held[0] == step.area]
        if key not in self._names and not step.draft and mine:
            key = mine[-1]  # Which draft it finished isn't known: the newest one.
        done = self._names.pop(key, set()) | names
        # A draft without an id, or one about nobody else, is an earlier version of this one.
        for held in mine:
            if held in self._names and (not held[1] or self._names[held] <= done):
                del self._names[held]

    def names(self) -> set[str]:
        return set().union(*self._names.values())


def lasting_events(events: list[Any]) -> list[Any]:
    """The events other chats may remember: nothing about an action that never happened.

    From a turn with an unfinished action only the owner's facts about themselves are kept,
    labelled. One's later replies are kept unless they name who or what a draft that is still
    open is about. The owner's other messages are always kept.

    Give it the whole chat, never only the newest turns: an earlier draft is what shows that a
    later "it's scheduled" is not true. When that draft is gone, the claim itself is refused.
    """
    steps: dict[str, list[_Step]] = {}
    for step in _steps(events):
        steps.setdefault(step.turn, []).append(step)
    receipts = receipt_turns(events)
    turns: dict[str, list[Any]] = {}
    for event in events:
        turns.setdefault(str(getattr(event, "invocation_id", "") or ""), []).append(event)
    # The owner's side of an unfinished request asks for the action. It is no proof of it.
    told: list[Line] = [
        ("user", _text(event), False)
        for turn, group in turns.items()
        if turn not in steps
        for event in group
        if getattr(event, "author", None) == "user"
    ]
    kept: list[Any] = []
    touched: set[str] = set()
    drafts = _OpenDrafts()
    for event in events:
        turn = str(getattr(event, "invocation_id", "") or "")
        author = getattr(event, "author", None)
        for step in steps.pop(turn, ()):
            touched.add(turn)
            drafts.take(step, _drafted_names(turns[turn]))
        if turn in touched:
            if turn not in receipts:
                if author == "user" and (fact := _unfinished_fact(event)) is not None:
                    kept.append(fact)
                continue
        elif author != "user" and _names(_text(event)) & drafts.names():
            continue
        if recallable(
            _text(event), author=author, receipt=turn in receipts, lines=lambda _claim: told
        ):
            kept.append(event)
    return kept if len(kept) < len(events) else events


# Beside saved memory, on every turn that has some. Memory written before this rule may
# already hold a draft as if it were booked, so reading it is guarded as well as writing it.
PAST_ACTIONS_RULE = (
    "\nPAST ACTIONS: saved memory and other chats never prove that anything was booked, "
    "scheduled, sent, shared or connected. Say it happened only from a receipt in this chat or a "
    "live read made now. Never bring up an earlier plan, draft or guest list the owner did not "
    "ask about, and never carry its people, title or time into a different request."
)


__all__ = [
    "APP_RECEIPTS",
    "PAST_ACTIONS_RULE",
    "UNFINISHED_REQUEST_PREFIX",
    "Stage",
    "claims_action_happened",
    "draft_ref",
    "judged",
    "lasting_events",
    "recallable",
    "receipt_turns",
    "reply_ref",
    "stage_note",
    "turn_stages",
    "with_app_receipts",
]
