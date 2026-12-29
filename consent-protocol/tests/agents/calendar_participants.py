"""A deterministic stand-in for the model that reads who the owner asked to invite."""

from __future__ import annotations

import re
import sys
from types import SimpleNamespace

from hushh_mcp.agents.calendar import participant_intake
from hushh_mcp.agents.calendar.participant_intake import (
    Chosen,
    NotGuest,
    Participant,
    ParticipantIntake,
    Removed,
    Restored,
    typed_addresses,
)

# Every synthetic person who may be asked for in these chats.
CAST = (
    "Ari Bo Cy Drew Ros Kit Dev Cleo Juno Quinn Mark Nali Robin Alex Taylor Jhumma Giri Kushal"
).split()


def use_contacts_grant(monkeypatch, binding):
    """Stand in for the Contacts reader, which loads only inside an owner's own cloud agent.

    The real one may already be loaded by another test, so both ways of importing it change.
    """
    import hushh_mcp.pod_connectors as package

    reader = SimpleNamespace(contacts_grant_binding=binding, ContactsUnavailable=OSError)
    monkeypatch.setitem(sys.modules, "hushh_mcp.pod_connectors.google_people", reader)
    monkeypatch.setattr(package, "google_people", reader, raising=False)


def intake(people=(), *, messages=(), **fields):
    """One complete reading. Only a test about an incomplete one leaves a field out."""
    listed = [
        one
        if isinstance(one, Participant)
        else Participant(
            **{
                "message_index": 0,
                "meeting": 1,
                "instead_of": "",
                **(one if isinstance(one, dict) else {"phrase": one}),
            }
        )
        for one in people
    ]
    return ParticipantIntake(
        **{
            "attendance": "named" if listed else "not_said",
            "operation": "none",
            "removed": [],
            "restored": [],
            "chosen": [],
            "not_guests": [],
            "other_words": list(messages),
            **fields,
            "participants": listed,
        }
    )


class Reader:
    """Stands in for the intake model: finds the test's own cast in the owner's messages.

    ``scripts/eval_calendar_participants.py`` runs the real gene on both models. Here a
    message's reading can also be given exactly, for wording this stand-in can't judge.
    """

    def __init__(self):
        self.people: dict[str, list] = {}
        # What a message takes, leaves out (phrase to names) or says about who comes.
        self.chosen: dict[str, list[str]] = {}
        self.removed: dict[str, dict[str, list[str]]] = {}
        self.restored: dict[str, dict[str, list[str]]] = {}
        self.attendance: dict[str, str] = {}
        self.operation = "none"
        self.requests: list[dict] = []

    async def __call__(self, _context, request, *, seconds=0):
        self.requests.append(request)
        found, chosen, removed, restored, attendance = {}, [], [], [], None
        known = [one["name"] for one in request["already_on_list"]]
        for message in request["messages"]:
            text, index = message["text"], message["index"]
            words = re.findall(r"\w+", re.sub(r"\S+@\S+", " ", text.casefold()))
            out = self.removed.get(text, {})
            asked = self.people.get(text)
            if asked is None:
                asked = [name for name in CAST if name.casefold() in words]
                asked.sort(key=lambda name: words.index(name.casefold()))
                asked = [name for name in asked if name not in known and name not in out]
                if not known:
                    asked += sorted(typed_addresses(text))
            for one in asked:
                one = {"meeting": 1, "instead_of": "", **self._entry(one)}
                found.setdefault(one["phrase"].casefold(), Participant(message_index=index, **one))
            chosen += [Chosen(phrase=p, message_index=index) for p in self.chosen.get(text, ())]
            removed += [
                Removed(phrase=phrase, message_index=index, names=names)
                for phrase, names in out.items()
            ]
            restored += [
                Restored(phrase=phrase, message_index=index, names=names)
                for phrase, names in self.restored.get(text, {}).items()
            ]
            attendance = self.attendance.get(text, attendance)
            if attendance is None and "just me" in text:
                attendance = "only_owner"
        phrases = [one.phrase for one in (*found.values(), *chosen, *removed, *restored)]
        placed = set(re.findall(r"\w+", " ".join(phrases).casefold()))
        return intake(
            found.values(),
            # A right answer says so when a word that matches someone known is no guest.
            not_guests=[
                NotGuest(word=w, quote=message["text"], message_index=message["index"])
                for w in request.get("maybe_people", ())
                if w not in placed
                for message in request["messages"]
                if w in participant_intake._words(message["text"])
            ],
            messages=[message["text"] for message in request["messages"]],
            operation=self.operation,
            chosen=chosen,
            removed=removed,
            restored=restored,
            attendance="named" if found else attendance or "not_said",
        )

    @staticmethod
    def _entry(one):
        return one if isinstance(one, dict) else {"phrase": one}


async def agrees(_context, request):
    """A second look that finds no guest among the names set aside."""
    names = [{"name": name, "role": "no_guest"} for name in request["names"]]
    return participant_intake.SecondLook(names=names)


def ones_question(result):
    """What One says when it does as a refused call asks: each open person, by hint."""
    result = result if isinstance(result, dict) else {}
    guest = result.get("guest") or {}
    people = [*(result.get("people") or ()), *([guest] if guest else ())]
    asked = []
    for person in people:
        rows = person.get("past_addresses") or person.get("choices") or person.get("suggestions")
        for row in rows or ([person] if person.get("mailbox_hint") else ()):
            shown = row.get("mailbox_hint") or row.get("email") or ""
            asked.append(f"Use {row.get('name') or person['name']} ({shown}) for {person['name']}?")
    code = result.get("reason_code")
    if code == "calendar_guest_removal_unconfirmed":
        asked.append(f"Should I leave out {', '.join(result['waiting'])}?")
    if code == "calendar_guests_not_requested":
        asked.append(f"Should I invite {', '.join(result['not_requested'])}?")
    return " ".join(asked)


def spoken(text, turn):
    """One's visible reply, as a session keeps it."""
    content = SimpleNamespace(parts=[SimpleNamespace(text=text, thought=False)])
    return SimpleNamespace(author="one", content=content, invocation_id=turn, partial=False)
