"""A deterministic stand-in for the model that reads who the owner asked to invite."""

from __future__ import annotations

import re

from hushh_mcp.agents.calendar.participant_intake import Participant, ParticipantIntake

# Every synthetic person who may be asked for in these chats.
CAST = "Ari Bo Cy Drew Ros Kit Dev Cleo Juno Quinn Mark Nali Robin Alex Taylor ankit giri".split()


class Reader:
    """Stands in for the intake model: finds the test's own cast in the owner's messages.

    ``scripts/eval_calendar_participants.py`` runs the real gene on both models. Here a
    message's people can also be given exactly, for wording this stand-in can't judge.
    """

    def __init__(self):
        self.people: dict[str, list] = {}
        self.operation = "none"
        self.requests: list[dict] = []

    async def __call__(self, _context, request):
        self.requests.append(request)
        found = {}
        for message in request["messages"]:
            text = message["text"]
            words = re.findall(r"\w+", text.casefold())
            asked = self.people.get(text)
            if asked is None:
                asked = [name for name in CAST if name.casefold() in words]
                asked.sort(key=lambda name: words.index(name.casefold()))
                asked = [name for name in asked if name not in request["already_on_list"]]
            for one in asked:
                one = one if isinstance(one, dict) else {"phrase": one}
                found.setdefault(
                    one["phrase"].casefold(), Participant(message_index=message["index"], **one)
                )
        return ParticipantIntake(operation=self.operation, participants=list(found.values()))
