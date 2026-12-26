"""Offering to connect Drive when an email just read links to a Google file.

The offer is the ordinary Connect card, asked for with the ordinary ``[[connect: drive]]``
line. This module decides only whether it may appear, and remembers which file it was for:

- It needs a checked file link in an email read this turn, and a Drive this turn found
  missing. When the owner asked only about mail, an email with no such link cannot bring
  the card up, whatever it says.
- Once a chat has shown a Drive card, however it came up and whatever the owner did with
  it, no later email brings up another. Asking for Drive still opens one.
- After the owner connects from that card, the same chat goes on to read that file, once.

Only file ids are kept, in the chat's private state, for one owner and one chat.
A file's title is someone else's words, so it is never written into a note to the model.
"""

from __future__ import annotations

import json
import time
from collections.abc import Mapping
from typing import Any

from hushh_mcp.one_adk.connector_continuation import STATE_CONNECTOR_CONTINUATION
from hushh_mcp.one_adk.external_read_boundary import STATE_EXECUTION_SURFACE
from hushh_mcp.one_adk.private_chat_state import read_private, write_private
from hushh_mcp.one_adk.workspace_toolsets import (
    STATE_CONNECTED_WORKSPACE_PROVIDERS,
    STATE_MISSING_WORKSPACE_PROVIDERS,
)
from hushh_mcp.runtime_settings import pod_mode
from hushh_mcp.services.drive_links import MAX_LINKS

# This turn only: the files its emails link to, and whether the closing line may open the card.
STATE_DRIVE_TURN = "temp:hussh:drive_offer"
_HELD = "drive_offer"
_DRIVE = "drive"
# Long enough to finish Google's sign-in, short enough that an old offer is not acted on.
_RESUME_SECONDS = 3_600
_MAX_LINKED = 20


def email_guidance(topic: str) -> str:
    """Use the cached Drive skill's reference for this result only."""
    from hushh_mcp.one_adk.skill_toolset import load_one_domain_skills

    for skill in load_one_domain_skills():
        if skill.name == "drive-and-files":
            note = skill.resources.get_reference(f"email-{topic}.md")
            if isinstance(note, str) and note.strip():
                return note.strip()
    raise RuntimeError(f"Missing Drive skill reference: {topic}")


def _turn(context: Any) -> dict[str, Any]:
    held = context.state.get(STATE_DRIVE_TURN)
    invocation = str(getattr(context, "invocation_id", "") or "")
    if isinstance(held, Mapping) and invocation and held.get("invocation") == invocation:
        return dict(held)
    return {"invocation": invocation}


def _binding(context: Any) -> list[str]:
    state = context.state
    return [str(state.get(key) or "") for key in ("hussh:user_id", "hussh:conversation_id")]


def _held(context: Any) -> dict[str, Any]:
    held = read_private(context.state.get, _HELD)
    if isinstance(held, dict) and held.get("binding") == _binding(context):
        return held
    return {"binding": _binding(context), "shown": False, "linked": [], "offered": [], "until": 0}


def _has(state: Any, key: str) -> bool:
    listed = state.get(key)
    return isinstance(listed, (list, tuple, set, frozenset)) and _DRIVE in listed


def note_mail_links(
    context: Any, payload: dict[str, Any], files: list[dict[str, str]], *, mail_only: bool = False
) -> bool:
    """Tell One about the files an email links to. True when One has something to add.

    ``mail_only`` says the owner's whole request was about mail, judged before any email
    was read. Without a file link, such a turn has no reason to show a Drive card.
    A Drive that could not be checked is neither connected nor missing, so nothing is said.
    """
    state = context.state
    connected = _has(state, STATE_CONNECTED_WORKSPACE_PROVIDERS)
    missing = not connected and _has(state, STATE_MISSING_WORKSPACE_PROVIDERS)
    if (
        not pod_mode()
        or state.get(STATE_EXECUTION_SURFACE) != "typed_chat"
        or not (connected or missing)
    ):
        return False
    turn = _turn(context)
    if not files or payload.get("status") != "ok" or payload.get("next_step"):
        if missing and mail_only:
            state[STATE_DRIVE_TURN] = {**turn, "may_offer": bool(turn.get("may_offer"))}
        return False
    held = _held(context)
    ids = [one["file_id"] for one in files]
    turn["files"] = list(dict.fromkeys([*turn.get("files", ()), *ids]))[:MAX_LINKS]
    payload["drive_links_detected"] = files
    payload["drive_connected"] = connected
    if len(turn["files"]) != 1:
        turn["may_offer"] = False
        payload["next_step"] = email_guidance("multiple")
    elif connected:
        from hushh_mcp.one_adk.tool_scoping import join_tool_families

        join_tool_families(state, ["drive_read"])
        payload["next_step"] = email_guidance("connected")
    else:
        turn["may_offer"] = not held["shown"]
        payload["next_step"] = (
            email_guidance("offer") if turn["may_offer"] else email_guidance("offered-before")
        )
    state[STATE_DRIVE_TURN] = turn
    linked = list(dict.fromkeys([*ids, *held["linked"]]))[:_MAX_LINKED]
    write_private(state, _HELD, {**held, "linked": linked})
    return True


def note_direct_mail_read(context: Any, response: Any) -> None:
    """The same note when One read the emails itself, with no Email specialist between."""
    from hushh_mcp.services.drive_links import drive_links

    if isinstance(response, dict) and isinstance(
        rows := response.get("untrusted_external_content"), list
    ):
        note_mail_links(context, response, drive_links(rows))


def may_offer(context: Any) -> bool | None:
    """Whether a Drive card may follow this answer. None when no email read has a say."""
    allowed = _turn(context).get("may_offer")
    return allowed if isinstance(allowed, bool) else None


def show_steps_beside(context: Any) -> None:
    """The next steps go under the answer too, because the offer replaces none of them."""
    context.state[STATE_DRIVE_TURN] = {**_turn(context), "steps": True}


def steps_go_beside(context: Any) -> bool:
    return _turn(context).get("steps") is True


def note_card_shown(context: Any, *, connecting: bool) -> None:
    """A Drive card is on screen in this chat, so no later email brings up another.

    Only the closing line paired with the file offer's next steps can schedule a read.
    A standalone account operation never carries an email file along with it.
    """
    turn = _turn(context)
    files = turn.get("files", [])
    offered = connecting and may_offer(context) is True and steps_go_beside(context)
    context.state[STATE_DRIVE_TURN] = {**turn, "may_offer": False}
    write_private(
        context.state,
        _HELD,
        {
            **_held(context),
            "shown": True,
            "offered": files if offered and len(files) == 1 and all(_binding(context)) else [],
            "until": int(time.time()) + _RESUME_SECONDS,
        },
    )


def linked_in_mail(context: Any, file_id: Any) -> bool:
    """Whether this file came from an email in this chat, not from the owner's own search."""
    return file_id in _held(context)["linked"] or file_id in _turn(context).get("resume", [])


def admit_resumed_read(context: Any, tool_name: str, arguments: dict[str, Any]) -> bool:
    """A file offer permits one attempt at that file only during the automatic continuation."""
    turn = _turn(context)
    files = turn.get("resume")
    if not files:
        return True
    if (
        turn.get("attempted")
        or tool_name != "read_file_content"
        or arguments.get("fileId") != files[0]
    ):
        return False
    context.state[STATE_DRIVE_TURN] = {**turn, "attempted": True}
    return True


def resume_after_connect(callback_context: Any) -> None:
    """Before a turn that follows connecting Drive: take up the offered file, once."""
    state = callback_context.state
    marker = state.get(STATE_CONNECTOR_CONTINUATION)
    if (
        not pod_mode()
        or state.get(STATE_EXECUTION_SURFACE) != "typed_chat"
        or not all(_binding(callback_context))
        or not isinstance(marker, Mapping)
        or marker.get("hidden") is not True
        or marker.get("provider") != _DRIVE
        or not _has(state, STATE_CONNECTED_WORKSPACE_PROVIDERS)
    ):
        return
    held = _held(callback_context)
    if len(held["offered"]) == 1 and time.time() < held["until"]:
        state[STATE_DRIVE_TURN] = {**_turn(callback_context), "resume": held["offered"]}
        write_private(state, _HELD, {**held, "offered": []})


def resume_before_model(callback_context: Any, llm_request: Any) -> None:
    """Name the offered file by id: the chat's saved history keeps no part of the email."""
    turn = _turn(callback_context)
    files = turn.get("resume")
    if not files or turn.get("prompted"):
        return
    from hushh_mcp.one_adk.external_read_boundary import append_tail_user_note

    callback_context.state[STATE_DRIVE_TURN] = {**turn, "prompted": True}
    arguments = json.dumps({"fileId": files[0]})
    append_tail_user_note(llm_request, email_guidance("resume").replace("{{arguments}}", arguments))


__all__ = [
    "admit_resumed_read",
    "linked_in_mail",
    "may_offer",
    "note_card_shown",
    "note_direct_mail_read",
    "note_mail_links",
    "resume_after_connect",
    "resume_before_model",
    "show_steps_beside",
    "steps_go_beside",
]
