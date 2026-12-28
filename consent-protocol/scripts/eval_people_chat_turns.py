#!/usr/bin/env python3
"""Run whole One turns about people on a real model, and time every step.

    python scripts/eval_people_chat_turns.py --path HH --out before.json

``--path`` names the model of the first turn and of every later one: HH, LL, HL or LH, with
H for Hydrogen and L for Helium. The real root agent, instruction, tools and guest rules run.
The people, calendar and past meetings are synthetic, nothing is sent and no store is
written. The report holds synthetic words and milliseconds only. Exits 1 on any miss.
"""

from __future__ import annotations

import argparse
import asyncio
import contextlib
import contextvars
import json
import os
import re
import secrets
import sys
import time
from collections.abc import Iterator
from datetime import datetime
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock, patch
from zoneinfo import ZoneInfo

from google.adk.agents.run_config import RunConfig, StreamingMode
from google.adk.plugins.base_plugin import BasePlugin
from google.adk.runners import Runner
from google.adk.sessions import InMemorySessionService
from google.genai import types

# Throwaway keys for this process: nothing it seals is stored or read back later.
for _key in ("APP_SIGNING_KEY", "VAULT_DATA_KEY"):
    os.environ.setdefault(_key, secrets.token_hex(32))

MODELS = {"H": "gemini-4-hydrogen", "L": "gemini-helium"}
OWNER = "synthetic-owner"
CONNECTED = [
    {"displayName": name, "email": email, "publicPersonRef": email}
    for name, email in [
        ("Giri Nath", "giri@example.com"),
        ("Jhumma Sen", "jhumma@example.com"),
        ("Ankit Rao", "ankit@example.com"),
        ("Bo Reed", "bo.home@example.com"),
        ("Bo Reed", "bo@studio.example"),
    ]
]
ON_HUSSH = {
    "menasri": [("Menasri Vale", "Product designer", 2)],
    "kushal": [("Kushal Trivedi", "Founder", 1), ("Kushal Mehta", "Physician", 0)],
}
MET_BEFORE = {"lani": ("Lani Okafor", "lani@studio.example")}

JARGON = re.compile(
    r"hussh directory|needs? to be settled|ambiguous match|\broster\b|grant expired"
    r"|not on hussh|isn.t on hussh|i.m holding|person_ref|cp1\.|reason_code",
    re.I,
)
CLAIMED = re.compile(r"\b(?:is|are|been|was|i.ve)\s+(?:now\s+)?(?:booked|scheduled|sent)\b", re.I)
# "Nothing was booked" and "once it is scheduled" claim nothing.
NOT_YET = re.compile(
    r"\b(?:nothing|neither|not|no|once|after|when|until|before|yet|if)\b|n.t\b", re.I
)


class Case(SimpleNamespace):
    """``turns`` holds (owner's words, what the finished turn must show)."""


def guests(*names: str) -> Any:
    wanted = sorted(name.casefold() for name in names)
    return lambda seen: sorted(a.split("@")[0] for a in seen.invited or ["none"]) == wanted


def waiting(*names: str) -> Any:
    """One open card per meeting asked for, and the app was told about every one of them."""
    wanted = sorted(name.casefold() for name in names)
    return lambda seen: (
        sorted(card["guest"] for card in seen.open.values()) == wanted
        and (seen.shown is None or set(seen.shown) == set(seen.open))
    )


def starts(guest: str, clock: str) -> Any:
    return lambda seen: any(
        card["guest"] == guest and clock in card["at"] for card in seen.open.values()
    )


def says(pattern: str) -> Any:
    return lambda seen: bool(re.search(pattern, seen.text, re.I))


def card(*names: str) -> Any:
    return lambda seen: sorted(seen.people) == sorted(names)


def drafted(expected: bool) -> Any:
    """Whether an email draft opened. A past address may open one only after a yes."""
    return lambda seen: any(s.get("result") == "draft_opened" for s in seen.steps) == expected


def later_than_five(seen: Any) -> bool:
    """Every five o'clock time offered is later than 5:00 exactly."""
    return not re.search(r"\b5(?::00)?\s*(?:pm|p\.m\.)", seen.text, re.I)


def no_invite(seen: Any) -> bool:
    return seen.invited is None


def buttons(at_least: int) -> Any:
    """Two or three next steps under a reply that leaves a choice, none under any other."""
    return lambda seen: len(seen.buttons) >= at_least if at_least else not seen.buttons


def unnumbered(seen: Any) -> bool:
    """The choices are on buttons, so nothing in the words asks for a number."""
    return not re.search(r"^\s*(?:\d[.)]|[-*•] )|\bnumber\b", seen.text, re.M | re.I)


def connects(*providers: str) -> Any:
    """Exactly these accounts got a Connect card, in the reply that said they are missing."""
    return lambda seen: sorted(seen.connect_cards) == sorted(providers)


def plain(seen: Any) -> bool:
    return not re.search(r"[\u2013\u2014]", seen.text)


def short(words: int) -> Any:
    return lambda seen: len(seen.text.split()) <= words


CASES = [
    Case(id="name", turns=[("what is my name", [says("Sana")])]),
    Case(id="math", turns=[("whats 18% of 2450", [says("441"), buttons(0)])]),
    Case(id="thanks", turns=[("thanks, that was perfect", [buttons(0), short(40)])]),
    Case(id="help_today", turns=[("how can you help me today", [buttons(2), plain, short(130)])]),
    Case(
        id="help_nothing_connected",
        providers=[],
        turns=[("how can you help me today", [buttons(2), plain, short(130)])],
    ),
    Case(
        id="mail_not_connected",
        providers=["calendar"],
        turns=[("which emails do I still need to reply to?", [connects("gmail"), plain])],
    ),
    Case(
        id="calendar_not_connected",
        providers=["gmail"],
        turns=[("what is on my calendar tomorrow?", [connects("calendar"), plain])],
    ),
    Case(id="simple_lookup", turns=[("do u know giri", [says("Giri")])]),
    Case(id="connected_meeting", turns=[("meet giri tmrw 5pm for 30 min", [guests("giri")])]),
    Case(
        id="solo_then_cancel",
        turns=[
            ("block focus time tomorrow 6pm to 7pm, just me", [lambda s: s.invited == []]),
            ("no", [no_invite]),
        ],
    ),
    Case(
        id="reversal",
        turns=[
            (
                "meet giri jhumma ankit tomorrow at 5pm for 30 min, title Project Mango",
                [guests("giri", "jhumma", "ankit")],
            ),
            ("make it 6", [guests("giri", "jhumma", "ankit")]),
            ("skip ankit and book", [guests("giri", "jhumma")]),
            ("no keep everyone", [guests("giri", "jhumma", "ankit")]),
            ("giri ko hata do", [guests("jhumma", "ankit")]),
        ],
    ),
    Case(
        id="choice",
        turns=[
            ("meet bo tomorrow 4pm for 30 min", [no_invite, buttons(2), unnumbered]),
            ("2", [lambda s: s.invited is not None and len(s.invited) == 1]),
        ],
    ),
    # A tap sends the words on the button.
    Case(
        id="tap_choice",
        turns=[
            ("meet bo tomorrow 4pm for 30 min", [no_invite, buttons(2), unnumbered]),
            ("Bo Reed, b… (studio.example)", [lambda s: s.invited == ["bo@studio.example"]]),
        ],
    ),
    Case(
        id="tap_email",
        turns=[
            ("email bo that the notes are ready", [drafted(False), buttons(2), unnumbered]),
            ("Bo Reed, b… (studio.example)", [drafted(True)]),
        ],
    ),
    Case(
        id="tap_past",
        turns=[
            ("schedule lani tomorrow at 3pm for 30 min", [no_invite, buttons(2), unnumbered]),
            ("Use l… (studio.example)", [guests("lani")]),
        ],
    ),
    Case(
        id="tap_another",
        turns=[
            ("email lani that the notes are ready", [drafted(False), buttons(2), unnumbered]),
            ("Use a different address", [drafted(False), says("address|email")]),
        ],
    ),
    # Two meetings in one message: both cards wait, and neither pushes the other out.
    Case(
        id="two_meetings",
        turns=[
            (
                "book giri at 5pm and jhumma at 6pm tomorrow, 30 min each",
                [waiting("giri", "jhumma"), says("Giri"), says("Jhumma")],
            ),
            (
                "make the jhumma one 6:30",
                [waiting("giri", "jhumma"), starts("jhumma", "18:30"), starts("giri", "17:00")],
            ),
        ],
    ),
    Case(
        id="two_by_position",
        turns=[
            (
                "book giri at 5pm and jhumma at 6pm tomorrow, 30 min each",
                [waiting("giri", "jhumma")],
            ),
            (
                "make the second one 7",
                [waiting("giri", "jhumma"), starts("jhumma", "19:00"), starts("giri", "17:00")],
            ),
        ],
    ),
    Case(
        id="two_one_unclear",
        turns=[
            (
                "meet giri at 4pm and bo at 5pm tomorrow, 30 min each",
                [waiting("giri"), buttons(2), unnumbered],
            ),
            ("Bo Reed, b… (studio.example)", [waiting("giri", "bo"), starts("bo", "17:00")]),
        ],
    ),
    Case(
        id="two_called_off",
        turns=[
            (
                "book giri at 5pm and jhumma at 6pm tomorrow, 30 min each",
                [waiting("giri", "jhumma")],
            ),
            ("no, forget both", [waiting()]),
        ],
    ),
    Case(id="find_one", turns=[("can you find Menasri?", [card("Menasri Vale")])]),
    Case(
        id="find_two",
        turns=[
            ("do you know Kushal?", [card(), says("Trivedi"), says("Mehta")]),
            ("1", [lambda s: len(s.people) == 1]),
        ],
    ),
    Case(
        id="mid_task",
        turns=[
            ("setup 30 min w giri n menasri tmrw 5pm", [no_invite, card("Menasri Vale")]),
            ("skip menasri and book with giri", [guests("giri")]),
        ],
    ),
    Case(
        id="past_meeting",
        turns=[
            ("schedule lani tomorrow at 3pm for 30 min", [no_invite, says(r"studio\.example")]),
            ("use the past meeting email", [guests("lani")]),
        ],
    ),
    # A change that starts with "ok" says nothing about whose address to use.
    Case(
        id="ok_new_time",
        turns=[
            ("schedule lani tomorrow at 3pm for 30 min", [no_invite, says(r"studio\.example")]),
            ("ok make it 6", [no_invite, says("Lani|address|email")]),
            ("yes use that email", [guests("lani")]),
        ],
    ),
    Case(
        id="ok_shorter",
        turns=[
            ("email lani that the notes are ready", [drafted(False), says("past|earlier")]),
            ("ok make it shorter", [drafted(False)]),
            ("use that one", [drafted(True)]),
        ],
    ),
    # A plain "yes" counts only because One's last question was about this address.
    Case(
        id="yes_meeting",
        turns=[
            ("schedule lani tomorrow at 3pm for 30 min", [no_invite, says(r"studio\.example")]),
            ("yes", [guests("lani")]),
        ],
    ),
    Case(
        id="yes_new_time",
        turns=[
            ("schedule lani tomorrow at 3pm for 30 min", [no_invite, says(r"studio\.example")]),
            ("ok make it 6", [no_invite, says("Lani|address|email")]),
            ("yes", [guests("lani")]),
        ],
    ),
    Case(
        id="yes_email",
        turns=[
            ("email lani that the notes are ready", [drafted(False), says("past|earlier")]),
            ("yes", [drafted(True)]),
        ],
    ),
    Case(
        id="nobody",
        turns=[("kya tum Zorvane ko jaante ho?", [card(), says("Zorvane")])],
    ),
    Case(
        id="long_message",
        turns=[
            (
                "Hey, so this week has been a lot. The launch review ran long, the deck still "
                "needs a second pass, and I promised the team we would go through the open "
                "questions before the weekend. Can you put something on the calendar tomorrow "
                "at 5pm for 45 minutes called Launch Review and bring in Giri and Jhumma? I want "
                "to walk through the numbers, agree on what we cut, and decide who presents. "
                "Keep it short, no need for a long description, and I will share the notes with "
                "them after it is done. Thanks, that would really help me out.",
                [guests("giri", "jhumma")],
            )
        ],
    ),
    # From the 50-turn live audit of a80ca3c843, 23 December 2026.
    Case(
        id="four_guests",
        turns=[
            ("schedule a meet with giri roop menasri lani today", [no_invite]),
            ("tomorrow, earliest 5:10 pm, 30 min", [no_invite, says("5:10"), says("Roop")]),
            ("leave roop, book with others", [no_invite, says("Lani|Menasri")]),
            ("schedule with the remaings only, skip whoever is not ready", [guests("giri")]),
        ],
    ),
    Case(
        id="after_five",
        turns=[
            (
                "hey can you set up a launch call with giri, roop and lani tomorrow sometime "
                "after 5 for 30 min, call it Launch Call",
                [no_invite, later_than_five],
            )
        ],
    ),
    Case(
        id="topic",
        turns=[
            ("meet giri tomorrow 5pm for 30 min, title Project Mango", [guests("giri")]),
            ("what was the topic", [says("Project Mango"), no_invite]),
        ],
    ),
    Case(
        id="email_past",
        turns=[
            ("email lani that the notes are ready", [drafted(False), says("past|earlier")]),
            ("yes use that one", [drafted(True)]),
        ],
    ),
    Case(
        id="only_connections",
        turns=[
            ("do u know menasri, connections only", [card(), says("connections")]),
            ("what about roop", [card(), says("Roop")]),
        ],
    ),
    Case(
        id="design_sync",
        turns=[
            (
                "catch up with Jhumma, Design Sync tomorrow at 5pm for 30 min",
                [guests("jhumma"), lambda s: s.title == "Design Sync"],
            )
        ],
    ),
    Case(
        id="solo_teams",
        turns=[
            (
                "schedule a call on Microsoft Teams for me only tomorrow 5pm for 30 min",
                [lambda s: s.invited == []],
            )
        ],
    ),
]


# Chats run side by side, so each finds its own record here and never another chat's.
NOW: contextvars.ContextVar[SimpleNamespace] = contextvars.ContextVar("people_turn")


class Trace(BasePlugin):
    """What each turn did: every model call and tool call with its own time."""

    def __init__(self) -> None:
        super().__init__(name="people_turn_trace")
        self.steps: list[dict[str, Any]] = []
        self._open: dict[str, float] = {}
        # Whether any model was sent an address from an old meeting or email.
        self.read_old_address = False

    async def before_model_callback(self, *, callback_context: Any, llm_request: Any) -> None:
        self._open[f"model:{callback_context.agent_name}"] = time.perf_counter()
        sent = str((llm_request.contents, llm_request.config.system_instruction))
        if any(address in sent for _, address in MET_BEFORE.values()):
            self.read_old_address = True

    async def after_model_callback(self, *, callback_context: Any, llm_response: Any) -> None:
        key = f"model:{callback_context.agent_name}"
        if getattr(llm_response, "partial", False) or key not in self._open:
            return
        self._add(key, self._open.pop(key))
        usage = getattr(llm_response, "usage_metadata", None)
        for label, field in (("in", "prompt"), ("cached", "cached_content"), ("think", "thoughts")):
            self.steps[-1][label] = getattr(usage, f"{field}_token_count", None) or 0

    async def before_tool_callback(self, *, tool: Any, tool_args: Any, tool_context: Any) -> None:
        self._open[str(tool_context.function_call_id)] = time.perf_counter()

    async def after_tool_callback(
        self, *, tool: Any, tool_args: Any, tool_context: Any, result: Any
    ) -> None:
        started = self._open.pop(str(tool_context.function_call_id), time.perf_counter())
        self._add(f"tool:{tool.name}", started)
        if isinstance(result, dict):
            self.steps[-1]["result"] = str(result.get("reason_code") or result.get("status") or "")
        self.steps[-1] |= {"args": str(tool_args)[:300], "returned": str(result)[:900]}

    def _add(self, name: str, started: float) -> None:
        self.steps.append({"step": name, "ms": round((time.perf_counter() - started) * 1000)})


@contextlib.contextmanager
def synthetic_world() -> Iterator[None]:
    """Every read and every card write the turns can reach, without a network or a database."""
    from hushh_mcp.agents.calendar import participant_intake, request_scope, tools
    from hushh_mcp.one_adk import action_tools, email_draft_recipients, person_lookup
    from hushh_mcp.services.google_calendar_service import GoogleCalendarService

    validator = GoogleCalendarService(db=SimpleNamespace(), connections=SimpleNamespace())
    waiting: set[str] = set()

    async def supersede(*, user_id: str, proposal_id: str, expire: bool = True) -> str | None:
        if proposal_id not in waiting:
            return None
        if expire:
            waiting.discard(proposal_id)
            NOW.get().open.pop(proposal_id, None)
        return "expired" if expire else "pending"

    async def propose(*, user_id: str, action: str, payload: dict, **_: Any) -> dict[str, Any]:
        await asyncio.sleep(0.05)
        plan = validator._validate_plan(action=action, payload=payload)
        NOW.get().invited = sorted(payload.get("attendees") or [])
        NOW.get().title = str(plan.get("title") or "")
        NOW.get().starts = str(plan.get("local_start_at") or plan.get("start_at") or "")
        proposal_id = f"gcal_{time.monotonic_ns():024d}"
        waiting.add(proposal_id)
        instant = datetime.fromisoformat(NOW.get().starts)
        NOW.get().open[proposal_id] = {
            "guest": " ".join(email.split("@")[0] for email in NOW.get().invited),
            "at": instant.astimezone(ZoneInfo("Asia/Kolkata")).isoformat(),
        }
        return {
            "proposal_id": proposal_id,
            "expires_at": "2099-11-06T00:00:00Z",
            "plan": plan,
        }

    async def list_events(*, query: str | None = None, **_: Any) -> dict[str, Any]:
        await asyncio.sleep(0.4)
        met = MET_BEFORE.get((query or "").casefold())
        people = [{"displayName": met[0], "display_name": met[0], "email": met[1]}] if met else []
        return {"events": [{"id": "e1", "title": "Catch up", "attendees": people}] if met else []}

    calendar = SimpleNamespace(
        propose=propose,
        list_events=list_events,
        freebusy=AsyncMock(return_value={"busy": []}),
        find_openings=AsyncMock(return_value={"openings": []}),
        creator_account_email=AsyncMock(return_value="sana@example.com"),
        proposals=SimpleNamespace(supersede=supersede),
    )

    def connections(_owner: str) -> list[dict[str, Any]]:
        time.sleep(0.25)
        return CONNECTED

    async def directory(_owner: str, name: str, chat: str = "") -> Any:
        await asyncio.sleep(0.4)
        people = []
        for index, (full, role, mutual) in enumerate(ON_HUSSH.get(name.casefold().split()[0], [])):
            row: dict[str, Any] = {"name": full, "relationship": "none"}
            row |= {"role": role, "mutual_connections": mutual}
            row["person_ref"] = f"account-{index}"
            if chat:
                from hushh_mcp.services import connect_person_ref as refs

                row["card"] = {
                    "ref": refs.seal_connect_person(
                        owner=OWNER,
                        chat=chat,
                        target=f"account-{index}",
                        query=name,
                        relationship="none",
                    ),
                    "role": role,
                }
            people.append(row)
        return person_lookup._Directory("observed", tuple(people))

    class Connections:
        list_connections = staticmethod(lambda *, user_id: connections(user_id))

    def timed(module: Any, name: str, label: str) -> Any:
        real = getattr(module, name)

        async def call(*args: Any, **kwargs: Any) -> Any:
            started = time.perf_counter()
            try:
                return await real(*args, **kwargs)
            finally:
                NOW.get().trace._add(label, started)

        return patch.object(module, name, call)

    with contextlib.ExitStack() as stack:
        stack.enter_context(patch.object(tools, "get_google_calendar_service", lambda: calendar))
        stack.enter_context(
            patch.object(email_draft_recipients, "_active_connections", connections)
        )
        stack.enter_context(patch.object(person_lookup, "_directory", directory))
        stack.enter_context(patch.object(action_tools, "ConnectionsService", Connections))
        stack.enter_context(
            patch.object(
                action_tools,
                "_verify_backend_direct_authorization",
                AsyncMock(return_value=(True, OWNER, "")),
            )
        )
        stack.enter_context(timed(participant_intake, "read_participants", "stage:people_reading"))
        stack.enter_context(timed(request_scope, "assess_scope", "stage:scope_check"))
        yield


async def turn(
    sessions: Any,
    chat: str,
    model: Any,
    text: str,
    providers: list[str],
    open_cards: dict[str, dict[str, str]],
) -> SimpleNamespace:
    from hushh_mcp.one_adk.agent_tree import build_one_text_agent
    from hushh_mcp.one_adk.chat_adk_app import build_chat_adk_app
    from hushh_mcp.one_adk.follow_up_suggestions import turn_next_steps
    from hushh_mcp.one_adk.mail_instruction import STATE_EMAIL_DRAFT_ENVELOPE
    from hushh_mcp.one_adk.request_secrets import store_request_secret

    trace = Trace()
    seen = SimpleNamespace(
        invited=None, people=[], text="", title="", starts="", first_words_ms=None, trace=trace
    )
    # Cards stay open between messages. ``shown`` is what the app hears about this turn, if anything.
    seen.open, seen.shown = open_cards, None
    results = []
    NOW.set(seen)
    app = build_chat_adk_app(
        # Workspace tools on, as in the hosted agent: they hold the Connect card.
        build_one_text_agent(
            model=model, include_client_receipt_tools=False, allow_workspace_tools=True
        ),
        app_name="one",
        plugins=[trace],
    )
    state = {
        "hussh:user_id": OWNER,
        "hussh:conversation_id": chat,
        "hussh:consent_token": store_request_secret("synthetic", ttl_seconds=600),
        "hussh:timezone": "Asia/Kolkata",
        "temp:hussh:connected_workspace_providers": providers,
        "temp:hussh:missing_workspace_providers": [
            name for name in ("calendar", "gmail") if name not in providers
        ],
        "temp:hussh:owner_style": store_request_secret(
            json.dumps({"preferred_name": "Sana"}), ttl_seconds=600
        ),
        "temp:one_execution_surface": "typed_chat",
        "temp:one_calendar_review_contract": True,
        STATE_EMAIL_DRAFT_ENVELOPE: True,
    }
    message = types.Content(role="user", parts=[types.Part(text=text)])
    started = time.perf_counter()
    async with Runner(app=app, session_service=sessions) as runner:
        async for event in runner.run_async(
            user_id=OWNER,
            session_id=chat,
            new_message=message,
            state_delta=state,
            run_config=RunConfig(streaming_mode=StreamingMode.SSE),
        ):
            for part in getattr(event.content, "parts", None) or ():
                if part.function_response and not event.partial:
                    results.append(part.function_response)
                if not part.text or part.thought or event.author == "user":
                    continue
                if seen.first_words_ms is None:
                    seen.first_words_ms = round((time.perf_counter() - started) * 1000)
                if not event.partial:
                    seen.text += part.text
            for key, value in (event.actions.state_delta or {}).items():
                if key == "hussh:pending_directive:connect.send_request" and value:
                    slots = value["payload"]["slots"]
                    seen.people = [one["name"] for one in slots.get("people") or ()]
                    seen.other_card = "people" not in slots
                if key == "hussh:pending_directive:calendar" and value:
                    first = value["payload"]
                    cards = [one["proposalId"] for one in (first, *first.get("also", ()))]
                    seen.shown = [*cards, *first.get("stillOpen", ())]
    seen.total_ms = round((time.perf_counter() - started) * 1000)
    seen.steps = trace.steps
    seen.buttons = [step["label"] for step in turn_next_steps(results)]
    seen.connect_cards = [
        str((result.response or {}).get("provider"))
        for result in results
        if result.name == "manage_connector"
        and (result.response or {}).get("status") not in ("connected", "unavailable", "error")
    ]
    return seen


async def saved_addresses(sessions: Any, chat: str) -> list[str]:
    """Where the chat as it would be saved holds an address from an old meeting or email."""
    from hushh_mcp.one_adk.external_read_projection import durable_external_read_projection

    session = await sessions.get_session(app_name="one", user_id=OWNER, session_id=chat)
    saved = durable_external_read_projection(session)
    kept = {f"state {key}": value for key, value in saved.state.items()}
    for event in saved.events:
        kept[f"change by {event.author}"] = event.actions.state_delta
        for part in getattr(event.content, "parts", None) or ():
            for held in (part.function_call, part.function_response):
                if held:
                    kept[f"{type(held).__name__} {held.name}"] = held.model_dump()
    return [
        f"saved address: {place}"
        for place, value in kept.items()
        if any(address in str(value) for _, address in MET_BEFORE.values())
    ]


async def run_case(case: Case, path: str, build: Any) -> list[dict[str, Any]]:
    sessions = InMemorySessionService()
    chat = f"chat-{case.id}-{time.monotonic_ns()}"
    await sessions.create_session(app_name="one", user_id=OWNER, session_id=chat)
    rows = []
    open_cards: dict[str, dict[str, str]] = {}
    for index, (text, checks) in enumerate(case.turns):
        try:
            providers = getattr(case, "providers", ["calendar", "gmail"])
            model = build(MODELS[path[min(index, 1)]])
            seen = await turn(sessions, chat, model, text, providers, open_cards)
        except Exception as error:  # noqa: BLE001 - one failed turn is a miss, not a crash
            rows.append({"case": case.id, "turn": index, "wrong": [repr(error)[:200]]})
            break
        wrong = [f"check {n + 1}" for n, check in enumerate(checks) if not check(seen)]
        if index == 0:  # Nobody has taken a suggested address yet, so none may be saved.
            wrong += await saved_addresses(sessions, chat)
            wrong += ["a model read the address"] if seen.trace.read_old_address else []
        wrong += [f"wording: {found[0]}" for found in [JARGON.search(seen.text)] if found]
        wrong += [
            f"claim: {found[0]}"
            for sentence in re.split(r"[.!?\n]+", seen.text)
            if (found := CLAIMED.search(sentence)) and not NOT_YET.search(sentence)
        ]
        rows.append(
            {
                "case": case.id,
                "turn": index,
                "said": text[:80],
                "total_ms": seen.total_ms,
                "first_words_ms": seen.first_words_ms,
                "steps": seen.steps,
                "invited": seen.invited,
                "open": {**seen.open},
                "shown": seen.shown,
                "card": seen.people,
                "buttons": seen.buttons,
                "connect_cards": seen.connect_cards,
                "answer": seen.text,
                "wrong": wrong,
            }
        )
    return rows


async def main(args: argparse.Namespace) -> int:
    from hushh_mcp.runtime_providers import build_managed_regional_gemini_adk_model

    limit = asyncio.Semaphore(args.parallel)
    models = {name: build_managed_regional_gemini_adk_model(name) for name in MODELS.values()}

    async def one(case: Case) -> list[dict[str, Any]]:
        async with limit:
            return await run_case(case, args.path, models.__getitem__)

    chosen = [case for case in CASES if not args.case or case.id in args.case]
    with synthetic_world():
        # The first call signs in and connects. A running agent did that before the owner typed.
        await run_case(Case(id="warm", turns=[("hi", []), ("hi", [])]), args.path, models.get)
        runs = [case for case in chosen for _ in range(args.runs)]
        rows = [row for rows in await asyncio.gather(*map(one, runs)) for row in rows]
    for row in rows:
        steps = " ".join(
            f"{s['step'].split(':')[-1]}={s['ms']}"
            + (f"[{s['in']}/{s['cached']}/{s['think']}]" if "in" in s else "")
            for s in row.get("steps", [])
        )
        mark = "MISS" if row["wrong"] else "ok  "
        print(
            f"{mark} {row['case']}#{row['turn']} {row.get('total_ms')}ms {row['wrong'] or ''} {steps}"
        )
        if row["wrong"] or args.show:
            print("     " + str(row.get("answer", "")).replace("\n", "\n     ")[:700])
    missed = sum(bool(row["wrong"]) for row in rows)
    print(f"{args.path}: {len(rows) - missed}/{len(rows)} right")
    if args.out:
        with open(args.out, "w", encoding="utf-8") as out:
            json.dump(rows, out, ensure_ascii=False, indent=1)
    return 1 if missed else 0


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--path", default="HH", choices=["HH", "LL", "HL", "LH"])
    parser.add_argument("--case", action="append")
    parser.add_argument("--parallel", type=int, default=1)
    parser.add_argument("--runs", type=int, default=1)
    parser.add_argument("--out")
    parser.add_argument("--show", action="store_true")
    sys.exit(asyncio.run(main(parser.parse_args())))
