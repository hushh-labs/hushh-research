"""The last line of an answer that becomes the buttons or Connect cards under it.

One closes an answer with ``[[next: ...]]`` when it leaves a choice, or ``[[connect: ...]]``
when an account is missing. This step takes that line out of the words the person sees and
makes the matching tool call, so the same checks, cards and saving follow as when the model
makes the call itself.

Why a line: both chat models write an answer and stop. Asked to call a tool after their
words, they gave next steps in 0 of 14 first replies and one of them showed a Connect card
in 1 of 3. The line costs no second model call.
"""

from __future__ import annotations

import re
from typing import Any

from google.adk.utils.content_utils import SKIP_THOUGHT_SIGNATURE_VALIDATOR
from google.genai import types

from hushh_mcp.one_adk.account_status import missing_accounts
from hushh_mcp.one_adk.drive_offer import may_offer, show_steps_beside
from hushh_mcp.one_adk.external_read_boundary import STATE_EXECUTION_SURFACE
from hushh_mcp.one_adk.follow_up_suggestions import normalize_next_steps, shown_next_steps
from hushh_mcp.one_adk.people_reply import project_answer
from hushh_mcp.one_adk.reply_card_reconciler import (
    collect_turn_emitted_actions,
    extract_follow_up_labels,
    has_blocking_review_card_in_turn,
    reconcile_reply_text,
)

_NEXT_CALL = "suggest_follow_ups"
_CONNECT_CALL = "manage_connector"
# Presentation beside an answer. Any other call means One is still working, not finished.
_BESIDE = frozenset(
    {
        _NEXT_CALL,
        _CONNECT_CALL,
        "react_to_message",
        "offer_file_download",
        "send_a2ui_json_to_client",
    }
)
_OPENS = ("[[next:", "[[connect:")
# An answer cut off mid-line has no closing brackets; its half line is removed too.
_LINE = re.compile(r"\s*\[\[(next|connect):(.*?)(?:\]\]|\Z)", re.IGNORECASE | re.DOTALL)
# Text held back while it may still turn out to be a line, by invocation. The bound only
# guards streams that stopped before their final response.
_HELD: dict[str, str] = {}
_MAX_HELD = 256


def _line_start(text: str) -> int:
    """Where a line starts, or could be starting at the very end of ``text``."""
    lowered = text.lower()
    found = [at for opening in _OPENS if (at := lowered.find(opening)) >= 0]
    if found:
        return min(found)
    for size in range(min(max(map(len, _OPENS)) - 1, len(text)), 0, -1):
        if any(opening.startswith(lowered[-size:]) for opening in _OPENS):
            return len(text) - size
    return len(text)


def _hold_back(invocation: str, content: Any) -> None:
    """Keep the line out of the words that stream to the person."""
    for part in content.parts or []:
        if part.thought or not isinstance(part.text, str):
            continue
        text = _HELD.pop(invocation, "") + part.text
        start = _line_start(text)
        part.text = text[:start]
        if start < len(text):
            if len(_HELD) >= _MAX_HELD:
                _HELD.pop(next(iter(_HELD)))
            _HELD[invocation] = text[start:]


def _take_lines(content: Any) -> dict[str, list[str]]:
    """Remove every closing line and return what each kind asked for."""
    asked: dict[str, list[str]] = {}
    for part in content.parts or []:
        if part.thought or not isinstance(part.text, str):
            continue
        for match in _LINE.finditer(part.text):
            named = [item.strip() for item in match.group(2).split("|") if item.strip()]
            asked[match.group(1).lower()] = named
        part.text = _LINE.sub("", part.text)
    return asked


def closing_line_after_model(callback_context: Any, llm_response: Any) -> None:
    """Take the closing line out of a model response and reconcile reply text against cards."""
    content = getattr(llm_response, "content", None)
    invocation = str(getattr(callback_context, "invocation_id", "") or "")
    if getattr(llm_response, "partial", False):
        if content is not None:
            _hold_back(invocation, content)
            project_answer(callback_context, llm_response)
        return
    _HELD.pop(invocation, None)
    if content is None:
        return
    asked = _take_lines(content)
    # Projection owns the text. The same card and closing-call rules still apply.
    projected = project_answer(callback_context, llm_response)
    made = {part.function_call.name for part in content.parts or [] if part.function_call}
    if not made <= _BESIDE or callback_context.state.get(STATE_EXECUTION_SURFACE) != "typed_chat":
        return

    blocking_card = has_blocking_review_card_in_turn(callback_context)

    if blocking_card and _NEXT_CALL in made:
        # Suppress competing follow-up chips when a blocking approval/review card owns the turn.
        content.parts = [
            part
            for part in content.parts or []
            if not (part.function_call and part.function_call.name == _NEXT_CALL)
        ]
        made.discard(_NEXT_CALL)

    calls: list[types.FunctionCall] = []
    if asked:
        # Only an account this turn checked and found missing. The card still needs the owner's tap.
        missing = missing_accounts(callback_context.state)
        wanted = {name.lower() for name in asked.get("connect", [])}
        # An email read this turn settles whether its answer may bring up a Drive card.
        offer = may_offer(callback_context) if "drive" in wanted else None
        if offer is False:
            wanted.discard("drive")
        if _CONNECT_CALL not in made:
            calls = [
                types.FunctionCall(name=_CONNECT_CALL, args={"provider": name})
                for name in missing
                if name in wanted
            ]
        # A Connect card is the next step, so nothing competes with it. An offer to open a file an
        # email linked to is only one of the choices: the email is answered, so its steps stay.
        beside = offer is True and [call.args for call in calls] == [{"provider": "drive"}]
        if (
            not blocking_card
            and (beside or not calls)
            and _CONNECT_CALL not in made
            and _NEXT_CALL not in made
            and asked.get("next")
        ):
            if beside:
                show_steps_beside(callback_context)
            calls.append(types.FunctionCall(name=_NEXT_CALL, args={"suggestions": asked["next"]}))

    shown_follow_up_labels: tuple[str, ...] = ()
    if not blocking_card and not projected:
        raw_follow_up_args: Any = None
        if _NEXT_CALL in made:
            for part in content.parts or []:
                if part.function_call and part.function_call.name == _NEXT_CALL:
                    raw_follow_up_args = (part.function_call.args or {}).get("suggestions")
                    break
        else:
            for call in calls:
                if call.name == _NEXT_CALL:
                    raw_follow_up_args = (call.args or {}).get("suggestions")
                    break
        if raw_follow_up_args is not None:
            shown = shown_next_steps(
                {"status": "shown", "nextActions": normalize_next_steps(raw_follow_up_args)}
            )
            if shown is not None:
                shown_follow_up_labels = extract_follow_up_labels(shown)

    if not projected:
        emitted_actions = collect_turn_emitted_actions(callback_context)
        for part in content.parts or []:
            if part.thought or not isinstance(part.text, str) or not part.text:
                continue
            part.text = reconcile_reply_text(
                part.text,
                emitted_actions=emitted_actions,
                has_follow_ups=bool(shown_follow_up_labels),
                follow_up_labels=shown_follow_up_labels,
            )

    if calls:
        # The app wrote these calls, so they carry no signature of the model's. When the card cannot
        # be shown One is asked again in this turn, and that request is refused without the marker.
        content.parts.extend(
            types.Part(function_call=call, thought_signature=SKIP_THOUGHT_SIGNATURE_VALIDATOR)
            for call in calls
        )


__all__ = ["closing_line_after_model"]
