# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Card-grounded reply reconciliation for Agent One.

Enforces two deterministic output invariants across closing_line and
native_chat_output without relying on English intent heuristics:

1. No duplicate Next Steps or competing follow-up chips:
   - When a blocking approval or review card owns the turn, suppress
     ``suggest_follow_ups`` chips.
   - Never strip a checklist that has no explicit ``Next Steps`` heading.
   - Under an explicit trailing ``Next Steps`` heading, drop an item ONLY when
     it repeats an actual follow-up chip shown on this turn; keep every unique
     item and drop the heading itself ONLY when zero items remain.
2. Zero ghost button instructions (without damaging ordinary prose):
   - Enforce strict word boundaries on every action label.
   - Leave fenced code blocks, Markdown tables, and numbered/bulleted list
     items completely untouched, and never collapse double spaces globally.
   - Count still-waiting cards and proposals from earlier turns as present.
   - Restrict generic words (``send``, ``undo``, ``confirm``, ``save``,
     ``schedule``) strictly to explicit in-app button or card mentions, while
     matching Hussh-specific affordance names (``Review address``,
     ``Send request``, ``Create public link``) on explicit tap/click cues.
"""

from __future__ import annotations

import re
import unicodedata
from collections.abc import Collection, Mapping, Sequence
from typing import Any

from hushh_mcp.one_adk.capability_contract import CardAffordances
from hushh_mcp.one_adk.state_keys import STATE_PENDING_DIRECTIVE

_STATE_PENDING_EMAIL_DRAFT = "temp:hussh:pending_email_draft"
_STATE_PREPARED_DRAFT_PROPOSALS = "hussh:mail_prepared_draft_proposals"
_STATE_PENDING_CALENDAR_PROPOSAL = "hussh:pending_calendar_proposal"

_NEXT_STEPS_TITLE_BODY = (
    r"(?:next\s+steps|suggested\s+(?:actions|next\s+steps|follow[- ]?ups)"
    r"|recommended\s+next\s+steps)"
)
_TRAILING_NEXT_STEPS_BLOCK_RE = re.compile(
    r"(?P<sep>\A|\n[ \t]*(?:\n[ \t]*)*)"
    r"(?P<heading>(?:"
    rf"(?:#{{1,6}}[ \t]+{_NEXT_STEPS_TITLE_BODY}[ \t]*:?[ \t]*)"
    rf"|(?:(?:\*{{2}}|__)[ \t]*{_NEXT_STEPS_TITLE_BODY}[ \t]*:?[ \t]*(?:\*{{2}}|__)[ \t]*:?[ \t]*)"
    rf"|(?:{_NEXT_STEPS_TITLE_BODY}[ \t]*:[ \t]*)"
    r"))"
    r"(?P<after_heading>\n+)"
    r"(?P<items>(?:[ \t]*(?:[-*+](?:[ \t]+\[[ xX]\])?|\d+[.)])[ \t]+[^\n]+(?:\n|$))+)"
    r"[ \t\n]*\Z",
    re.IGNORECASE,
)
_LIST_ITEM_LINE_RE = re.compile(
    r"^(?P<indent>[ \t]*)"
    r"(?P<marker>(?:[-*+](?:[ \t]+\[[ xX]\])?)|(?P<num>\d+)(?P<delim>[.)]))"
    r"[ \t]+(?P<body>.+)$"
)
_PROTECTED_LINE_RE = re.compile(r"^[ \t]*(?:\||[-*+][ \t]+|\d+[.)][ \t]+)")
_FENCE_RE = re.compile(r"^[ \t]*(?P<fence>`{3,}|~{3,})")
_PRECEDING_NUMBERED_STEP_RE = re.compile(r"(?:\A|\s)\d+[.)][ \t]*$")
_MARKDOWN_WRAP_RE = re.compile(r"[*_`]+")
_WORD_TOKEN_RE = re.compile(r"[^\W_]+", re.UNICODE)
_LIGHT_FILLER_TOKENS = frozenset({"a", "an", "the", "please"})

# Explicit button/card target phrase required for generic action words.
_CARD_OR_BUTTON_QUALIFIER = (
    r"(?:"
    r"\s+button\b(?:\s+(?:on\s+(?:the|this|that)\s+(?:[a-z]+\s+)?card\b(?:\s+(?:below|above)\b)?|(?:below|above)\b))?"
    r"|\s+on\s+(?:the|this|that)\s+(?:[a-z]+\s+)?card\b(?:\s+(?:below|above)\b)?"
    r"|\s+card\b(?:\s+(?:below|above)\b)?"
    r")"
)


def _specific_affordance_pattern(label_re: str) -> re.Pattern[str]:
    return re.compile(
        r"(?:(?<=[.!?\n])[ \t]*|\A)"
        r"(?:(?:please|you\s+can)\s+)?"
        r"\b(?:tap|click|press|hit)\s+"
        r"(?:the\s+)?"
        rf"(?:\*{{1,2}}|[\"'`])?\b{label_re}\b(?:\*{{1,2}}|[\"'`])?"
        r"(?:\s+(?:button\b|card\b|below\b|above\b"
        r"|on\s+(?:the|this|that)\s+(?:[a-z]+\s+)?card\b(?:\s+(?:below|above)\b)?))?"
        r"(?:\s+(?:to|if)\s+[^.!?\n]+)?[.!]?",
        re.IGNORECASE,
    )


def _generic_button_pattern(label_re: str) -> re.Pattern[str]:
    return re.compile(
        r"(?:(?<=[.!?\n])[ \t]*|\A)"
        r"(?:(?:please|you\s+can)\s+)?"
        r"\b(?:tap|click|press|hit)\s+"
        r"(?:the\s+)?"
        rf"(?:\*{{1,2}}|[\"'`])?\b{label_re}\b(?:\*{{1,2}}|[\"'`])?"
        rf"{_CARD_OR_BUTTON_QUALIFIER}"
        r"(?:\s+(?:to|if)\s+[^.!?\n]+)?[.!]?",
        re.IGNORECASE,
    )


# Canonical UI tap-instruction patterns mapped to the rendered action keys that authorize them.
_ACTION_BUTTON_PATTERNS: tuple[tuple[str, tuple[str, ...], re.Pattern[str]], ...] = (
    # Hussh-specific affordance names: safe to match on explicit tap/click cues.
    ("review_address", ("review_address",), _specific_affordance_pattern(r"review\s+address")),
    ("send_request", ("send_request",), _specific_affordance_pattern(r"send\s+request")),
    (
        "create_public_link",
        ("create_public_link",),
        _specific_affordance_pattern(r"create\s+public\s+link"),
    ),
    # Generic action words: strictly require an explicit in-app button or card mention.
    ("send", ("send",), _generic_button_pattern(r"send(?:\s+(?:email|message|now))?")),
    ("undo", ("undo",), _generic_button_pattern(r"undo")),
    ("save_draft", ("save_draft",), _generic_button_pattern(r"save(?:\s+draft)?")),
    ("schedule", ("schedule",), _generic_button_pattern(r"schedule(?:\s+(?:send|email))?")),
    (
        "confirm",
        ("confirm", "send", "add_to_calendar", "move_event"),
        _generic_button_pattern(r"(?:confirm|add\s+to\s+calendar|move\s+event)"),
    ),
)

_MAIL_DRAFT_TOOLS = frozenset(
    {
        "open_gmail_email_draft",
        "open_gmail_reply_draft",
        "open_gmail_forward_draft",
        "open_gmail_information_request_reply",
    }
)
_CALENDAR_PROPOSAL_TOOLS = frozenset(
    {
        "propose_calendar_event",
        "propose_calendar_reschedule",
        "propose_calendar_cancellation",
        "propose_calendar_booking_link",
    }
)
_STRUCTURED_REVIEW_TOOLS = frozenset(
    {
        "propose_document_request",
        "propose_information_request",
        "propose_drive_share",
        "propose_drive_bulk_share",
        "propose_send_message",
        "propose_send_circle_message",
        "propose_core_file_edit",
    }
)
_GMAIL_DRAFT_DIRECTIVE_KINDS = frozenset(
    {
        "gmail_email_draft",
        "gmail_reply_draft",
        "gmail_information_request_reply",
    }
)


def _unwrap_response(raw: Any) -> dict[str, Any] | None:
    if isinstance(raw, Mapping):
        inner = raw.get("result")
        if isinstance(inner, Mapping) and "status" in inner and "status" not in raw:
            return dict(inner)
        return dict(raw)
    return None


def _state_as_mapping(state: Any) -> Mapping[str, Any]:
    if state is None:
        return {}
    to_dict = getattr(state, "to_dict", None)
    if callable(to_dict):
        raw_state = to_dict()
        return raw_state if isinstance(raw_state, Mapping) else {}
    if isinstance(state, Mapping):
        return state
    return {}


def _actions_from_directive_payload(payload: Mapping[str, Any]) -> set[str]:
    actions: set[str] = set()
    action_id = str(payload.get("actionId") or payload.get("type") or "").strip()
    kind = str(payload.get("kind") or "").strip()
    if action_id == "connect.review_address":
        from hushh_mcp.one_adk.address_review import valid

        if payload.get("needsConfirmation") is True and valid(payload.get("slots")):
            actions.add("review_address")
    elif action_id == "connect.send_request":
        from hushh_mcp.one_adk.people_offers import is_card

        if is_card(payload.get("slots")):
            actions.add("send_request")
    elif action_id == "calendar.execute_proposal":
        actions.update({"confirm", "add_to_calendar", "move_event"})
    elif action_id == "location.create_public_link":
        actions.update({"confirm", "create_public_link"})
    elif kind in _GMAIL_DRAFT_DIRECTIVE_KINDS:
        primary = str(payload.get("primary_action") or "").strip().lower()
        if payload.get("draft_only") is True or payload.get("allow_send") is False:
            actions.add("save_draft")
        elif primary == "schedule" or payload.get("scheduled_send_at"):
            actions.update({"schedule", "send", "save_draft"})
        elif primary == "save_draft":
            actions.update({"save_draft", "send"})
        else:
            actions.update({"send", "save_draft"})
    elif payload.get("needsConfirmation") is True and action_id:
        actions.add("confirm")
    return actions


def _is_blocking_directive_payload(payload: Mapping[str, Any]) -> bool:
    if payload.get("autoExecute") is True or payload.get("alwaysAllowed") is True:
        return False
    if payload.get("needsConfirmation") is not True:
        return False
    action_id = str(payload.get("actionId") or payload.get("type") or "").strip()
    if not action_id:
        return False
    if action_id == "connect.review_address":
        from hushh_mcp.one_adk.address_review import valid

        return valid(payload.get("slots"))
    if action_id == "connect.send_request":
        from hushh_mcp.one_adk.people_offers import is_card

        return is_card(payload.get("slots"))
    return True


def _actions_and_blocking_from_tool_response(
    tool_name: str, raw_response: Any
) -> tuple[set[str], bool]:
    payload = _unwrap_response(raw_response)
    if payload is None:
        return set(), False

    actions: set[str] = set()
    blocking = False
    status = str(payload.get("status") or "").strip().lower()

    raw_aff = payload.get("card_affordances")
    if isinstance(raw_aff, CardAffordances):
        actions.update(raw_aff.rendered_actions)
        if raw_aff.requires_confirmation and raw_aff.rendered_actions:
            blocking = True
        return actions, blocking
    if isinstance(raw_aff, Mapping):
        rendered = raw_aff.get("rendered_actions")
        if isinstance(rendered, (list, tuple)):
            actions.update(str(a) for a in rendered if isinstance(a, str))
        if raw_aff.get("requires_confirmation") is True and actions:
            blocking = True
        return actions, blocking

    if tool_name == "adk_request_confirmation":
        return {"confirm"}, True

    if tool_name in _MAIL_DRAFT_TOOLS and status == "draft_opened":
        blocking = True
        primary = str(payload.get("primary_action") or "").strip().lower()
        if (
            primary == "save_draft"
            or payload.get("draft_only_requested") is True
            or payload.get("draft_only") is True
            or payload.get("allow_send") is False
        ):
            actions.add("save_draft")
        elif primary == "schedule" or payload.get("scheduled_send_at"):
            actions.update({"schedule", "send", "save_draft"})
        else:
            actions.update({"send", "save_draft"})
    elif tool_name in _CALENDAR_PROPOSAL_TOOLS and status == "confirmation_required":
        blocking = True
        if tool_name == "propose_calendar_booking_link":
            actions.update({"confirm", "create_public_link"})
        else:
            actions.update({"confirm", "add_to_calendar", "move_event"})
    elif tool_name == "propose_location_action" and status == "proposal_ready":
        blocking = True
        actions.add("confirm")
        if str(payload.get("action") or "").strip().lower() == "share_public":
            actions.add("create_public_link")
    elif tool_name in _STRUCTURED_REVIEW_TOOLS and status in {
        "confirmation_required",
        "proposal_ready",
    }:
        blocking = True
        actions.add("confirm")

    if (
        payload.get("executed") is True
        and payload.get("undoable") is True
        and str(payload.get("dispatch_state") or "").strip().lower() == "held"
    ):
        actions.add("undo")

    directive = payload.get("directive")
    if isinstance(directive, Mapping) and isinstance(directive.get("payload"), Mapping):
        actions.update(_actions_from_directive_payload(directive["payload"]))
        if _is_blocking_directive_payload(directive["payload"]):
            blocking = True

    return actions, blocking


def _current_invocation_tool_responses(callback_context: Any) -> list[tuple[str, Any]]:
    session = getattr(callback_context, "session", None)
    events = getattr(session, "events", None) or []
    invocation = str(getattr(callback_context, "invocation_id", "") or "")
    if not invocation:
        return []
    out: list[tuple[str, Any]] = []
    for event in events:
        if getattr(event, "invocation_id", None) != invocation:
            continue
        content = getattr(event, "content", None)
        for part in getattr(content, "parts", None) or []:
            if getattr(part, "thought", False):
                continue
            resp = getattr(part, "function_response", None)
            if resp is not None and getattr(resp, "name", None):
                out.append((str(resp.name), getattr(resp, "response", None)))
    return out


def _state_directives(state: Any) -> list[Mapping[str, Any]]:
    state_map = _state_as_mapping(state)
    if not state_map:
        return []
    found: list[Mapping[str, Any]] = []
    for key, val in state_map.items():
        if not isinstance(key, str):
            continue
        if key != STATE_PENDING_DIRECTIVE and not key.startswith(f"{STATE_PENDING_DIRECTIVE}:"):
            continue
        if isinstance(val, Mapping) and isinstance(val.get("payload"), Mapping):
            found.append(val["payload"])
    return found


def collect_waiting_state_actions(state: Any) -> frozenset[str]:
    """Collect actions backed by cards/proposals still waiting from this or earlier turns."""
    state_map = _state_as_mapping(state)
    if not state_map:
        return frozenset()
    actions: set[str] = set()
    for payload in _state_directives(state_map):
        actions.update(_actions_from_directive_payload(payload))

    pending_draft_ref = state_map.get(_STATE_PENDING_EMAIL_DRAFT)
    if isinstance(pending_draft_ref, str) and pending_draft_ref.strip():
        actions.update({"send", "save_draft", "schedule"})

    prepared_drafts = state_map.get(_STATE_PREPARED_DRAFT_PROPOSALS)
    if isinstance(prepared_drafts, Mapping) and prepared_drafts:
        actions.update({"send", "save_draft"})

    pending_calendar = state_map.get(_STATE_PENDING_CALENDAR_PROPOSAL)
    if (
        isinstance(pending_calendar, Mapping)
        and str(pending_calendar.get("proposal_id") or "").strip()
    ):
        actions.update({"confirm", "add_to_calendar", "move_event"})
        if str(pending_calendar.get("action") or "").strip().lower() == "booking_link":
            actions.add("create_public_link")

    try:
        from hushh_mcp.one_adk.chat_task_state import get_held_task

        task = get_held_task(state_map.get)
    except Exception:  # noqa: BLE001
        task = None
    if task is not None and task.pending_prerequisite:
        prereq = task.pending_prerequisite
        prereq_connector = str(prereq.get("connector") or "").strip().lower()
        prereq_tool = str(prereq.get("tool") or "").strip()
        if prereq_connector == "calendar" or prereq_tool in _CALENDAR_PROPOSAL_TOOLS:
            actions.update({"confirm", "add_to_calendar", "move_event"})
            if prereq_tool == "propose_calendar_booking_link":
                actions.add("create_public_link")
        elif prereq_connector == "gmail" or prereq_tool in _MAIL_DRAFT_TOOLS:
            actions.update({"send", "save_draft"})
        elif prereq_connector == "location" or prereq_tool == "propose_location_action":
            actions.update({"confirm", "create_public_link"})
        else:
            actions.add("confirm")

    return frozenset(actions)


def has_blocking_review_card_in_turn(callback_context: Any) -> bool:
    """Whether a blocking approval or review card owns the current turn."""
    state = getattr(callback_context, "state", None)
    for payload in _state_directives(state):
        if _is_blocking_directive_payload(payload):
            return True
    for tool_name, raw_resp in _current_invocation_tool_responses(callback_context):
        _, blocking = _actions_and_blocking_from_tool_response(tool_name, raw_resp)
        if blocking:
            return True
    return False


def collect_turn_emitted_actions(callback_context: Any) -> frozenset[str]:
    """Collect ground-truth actions rendered this turn or still waiting from earlier turns."""
    state = getattr(callback_context, "state", None)
    actions: set[str] = set(collect_waiting_state_actions(state))
    for tool_name, raw_resp in _current_invocation_tool_responses(callback_context):
        tool_actions, _ = _actions_and_blocking_from_tool_response(tool_name, raw_resp)
        actions.update(tool_actions)
    return frozenset(actions)


def has_blocking_review_card_in_event(
    event: Any, directives: Sequence[Mapping[str, Any]] = ()
) -> bool:
    """Whether this event itself emits a blocking approval or review card."""
    for directive in directives:
        payload = directive.get("payload") if isinstance(directive, Mapping) else None
        if isinstance(payload, Mapping) and _is_blocking_directive_payload(payload):
            return True
    content = getattr(event, "content", None)
    for part in getattr(content, "parts", None) or []:
        if getattr(part, "thought", False):
            continue
        resp = getattr(part, "function_response", None)
        if resp is not None and getattr(resp, "name", None):
            _, blocking = _actions_and_blocking_from_tool_response(
                str(resp.name), getattr(resp, "response", None)
            )
            if blocking:
                return True
    return False


def collect_event_emitted_actions(
    event: Any,
    directives: Sequence[Mapping[str, Any]] = (),
    affordances: Sequence[CardAffordances] = (),
    *,
    state: Any = None,
) -> frozenset[str]:
    """Collect ground-truth actions emitted on this event plus any waiting earlier-turn cards."""
    actions: set[str] = set(collect_waiting_state_actions(state)) if state is not None else set()
    for aff in affordances:
        if isinstance(aff, CardAffordances):
            actions.update(aff.rendered_actions)
    for directive in directives:
        payload = directive.get("payload") if isinstance(directive, Mapping) else None
        if isinstance(payload, Mapping):
            actions.update(_actions_from_directive_payload(payload))
    content = getattr(event, "content", None)
    for part in getattr(content, "parts", None) or []:
        if getattr(part, "thought", False):
            continue
        resp = getattr(part, "function_response", None)
        if resp is not None and getattr(resp, "name", None):
            tool_actions, _ = _actions_and_blocking_from_tool_response(
                str(resp.name), getattr(resp, "response", None)
            )
            actions.update(tool_actions)
    return frozenset(actions)


def extract_follow_up_labels(raw: Any) -> tuple[str, ...]:
    """Extract the rendered chip labels (and distinct prompts) from shown follow-ups."""
    if raw is None:
        return ()
    labels: list[str] = []
    seen: set[str] = set()

    def _add(val: Any) -> None:
        if isinstance(val, str):
            clean = val.strip()
            if clean and clean not in seen:
                seen.add(clean)
                labels.append(clean)

    if isinstance(raw, Mapping):
        for item in raw.get("suggestions") or ():
            _add(item)
        for key in ("nextActions", "moreActions"):
            for entry in raw.get(key) or ():
                if isinstance(entry, Mapping):
                    _add(entry.get("label"))
                    _add(entry.get("prompt"))
                    _add(entry.get("message"))
        return tuple(labels)
    if isinstance(raw, Sequence) and not isinstance(raw, (str, bytes)):
        for item in raw:
            if isinstance(item, str):
                _add(item)
            elif isinstance(item, Mapping):
                _add(item.get("label"))
                _add(item.get("prompt"))
                _add(item.get("message"))
            else:
                _add(getattr(item, "label", None))
                _add(getattr(item, "message", None))
    return tuple(labels)


def _normalize_step_tokens(raw: str) -> tuple[str, ...]:
    cleaned = _MARKDOWN_WRAP_RE.sub("", unicodedata.normalize("NFKC", str(raw or "")))
    return tuple(tok.casefold() for tok in _WORD_TOKEN_RE.findall(cleaned))


def _content_tokens(tokens: tuple[str, ...]) -> tuple[str, ...]:
    return tuple(tok for tok in tokens if tok not in _LIGHT_FILLER_TOKENS)


def _is_inside_fenced_code(text: str, pos: int) -> bool:
    open_char = ""
    open_len = 0
    for line in text[:pos].splitlines():
        m = _FENCE_RE.match(line)
        if not m:
            continue
        fence = m.group("fence")
        if not open_char:
            open_char = fence[0]
            open_len = len(fence)
        elif fence[0] == open_char and len(fence) >= open_len and not line[m.end() :].strip():
            open_char = ""
            open_len = 0
    return bool(open_char)


def _item_matches_shown_chip(
    item_body: str,
    chip_signatures: Sequence[tuple[tuple[str, ...], tuple[str, ...]]],
) -> bool:
    tokens = _normalize_step_tokens(item_body)
    if not tokens:
        return False
    content = _content_tokens(tokens)
    for chip_tokens, chip_content in chip_signatures:
        if tokens == chip_tokens:
            return True
        if len(content) >= 2 and content == chip_content:
            return True
    return False


def strip_redundant_trailing_next_steps(
    text: str,
    follow_up_labels: Collection[str] | None = None,
) -> str:
    """Drop items under an explicit trailing Next Steps heading that repeat shown chips.

    Never strips checklists without an explicit Next Steps heading, and keeps
    every item (plus the heading) that does not repeat a really shown chip.
    """
    if not text or not text.strip() or not follow_up_labels:
        return text
    chip_signatures: list[tuple[tuple[str, ...], tuple[str, ...]]] = []
    for raw_label in follow_up_labels:
        tokens = _normalize_step_tokens(str(raw_label or ""))
        if tokens:
            chip_signatures.append((tokens, _content_tokens(tokens)))
    if not chip_signatures:
        return text

    match = _TRAILING_NEXT_STEPS_BLOCK_RE.search(text)
    if match is None:
        return text
    if _is_inside_fenced_code(text, match.start("heading")):
        return text

    raw_items_block = match.group("items")
    raw_lines = raw_items_block.splitlines()
    kept_entries: list[tuple[str, re.Match[str] | None]] = []
    dropped_any = False
    for line in raw_lines:
        item_match = _LIST_ITEM_LINE_RE.match(line)
        if item_match is None:
            if line.strip():
                kept_entries.append((line, None))
            continue
        if _item_matches_shown_chip(item_match.group("body"), chip_signatures):
            dropped_any = True
        else:
            kept_entries.append((line, item_match))

    if not dropped_any:
        return text

    prefix = text[: match.start()]
    if not kept_entries:
        trimmed = prefix.rstrip()
        return trimmed if trimmed else text

    rebuilt_lines: list[str] = []
    number_counter = 1
    for line, item_match in kept_entries:
        if item_match is not None and item_match.group("num") is not None:
            indent = item_match.group("indent")
            delim = item_match.group("delim")
            body = item_match.group("body")
            rebuilt_lines.append(f"{indent}{number_counter}{delim} {body}")
            number_counter += 1
        else:
            rebuilt_lines.append(line)

    rebuilt = (
        prefix
        + match.group("sep")
        + match.group("heading")
        + match.group("after_heading")
        + "\n".join(rebuilt_lines)
    )
    return rebuilt


def _split_protected_segments(text: str) -> list[tuple[bool, str]]:
    """Split text into ``(is_protected, chunk)`` preserving exact characters and newlines.

    Protected chunks: fenced code blocks (```` ``` ```` / ``~~~``), Markdown
    table lines, and numbered/bulleted list lines.
    """
    segments: list[tuple[bool, str]] = []
    buf: list[str] = []
    buf_protected: bool | None = None

    def _flush() -> None:
        nonlocal buf, buf_protected
        if buf and buf_protected is not None:
            segments.append((buf_protected, "".join(buf)))
            buf = []
            buf_protected = None

    open_char = ""
    open_len = 0
    for line in text.splitlines(keepends=True):
        stripped_nl = line.rstrip("\r\n")
        if open_char:
            is_protected = True
            m = _FENCE_RE.match(stripped_nl)
            if (
                m
                and m.group("fence")[0] == open_char
                and len(m.group("fence")) >= open_len
                and not stripped_nl[m.end() :].strip()
            ):
                open_char = ""
                open_len = 0
        else:
            m = _FENCE_RE.match(stripped_nl)
            if m:
                open_char = m.group("fence")[0]
                open_len = len(m.group("fence"))
                is_protected = True
            elif _PROTECTED_LINE_RE.match(stripped_nl):
                is_protected = True
            else:
                is_protected = False

        if buf_protected is not None and buf_protected != is_protected:
            _flush()
        buf_protected = is_protected
        buf.append(line)

    _flush()
    return segments


def _strip_pattern_in_prose(segment: str, pattern: re.Pattern[str]) -> tuple[str, bool]:
    """Remove unbacked matches inside a single editable prose segment without collapsing spaces."""
    matches = [
        m
        for m in pattern.finditer(segment)
        if not _PRECEDING_NUMBERED_STEP_RE.search(segment[: m.start()])
    ]
    if not matches:
        return segment, False

    pieces: list[str] = []
    cursor = 0
    for m in matches:
        start, end = m.start(), m.end()
        if start < cursor:
            continue
        pieces.append(segment[cursor:start])
        # If the stripped clause began at start-of-segment or start-of-line, trim only
        # horizontal whitespace immediately following the removed clause so the next
        # sentence starts cleanly without touching double spaces elsewhere.
        if start == 0 or segment[start - 1] == "\n":
            while end < len(segment) and segment[end] in (" ", "\t"):
                end += 1
        cursor = end
    pieces.append(segment[cursor:])
    updated = "".join(pieces)
    # Trim trailing horizontal whitespace left before a newline only on lines that changed.
    updated = re.sub(r"[ \t]+\n", "\n", updated)
    updated = re.sub(r"\n{3,}", "\n\n", updated)
    return updated, updated != segment


def reconcile_unbacked_action_references(text: str, emitted_actions: Collection[str]) -> str:
    """Strip unbacked in-app button/card references while preserving prose, code, tables, and lists."""
    if not text or not text.strip():
        return text
    present = {str(a).strip().lower() for a in emitted_actions if str(a or "").strip()}
    active_patterns = [
        pattern
        for _name, required_any, pattern in _ACTION_BUTTON_PATTERNS
        if not any(key in present for key in required_any)
    ]
    if not active_patterns:
        return text

    segments = _split_protected_segments(text)
    changed = False
    out_segments: list[tuple[bool, str]] = []
    for is_protected, chunk in segments:
        if is_protected:
            out_segments.append((True, chunk))
            continue
        updated_chunk = chunk
        chunk_changed = False
        for pattern in active_patterns:
            updated_chunk, did_change = _strip_pattern_in_prose(updated_chunk, pattern)
            if did_change:
                chunk_changed = True
                changed = True
        if chunk_changed and not updated_chunk.strip():
            # Drop editable prose chunk that became empty after removing a ghost instruction.
            out_segments.append((False, ""))
        else:
            if chunk_changed:
                updated_chunk = updated_chunk.rstrip(" \t")
            out_segments.append((False, updated_chunk))

    if not changed:
        return text

    # Trim orphan blank lines at the outer boundary caused by removing a leading/trailing
    # editable chunk, without touching indentation inside any protected code block.
    while out_segments and not out_segments[0][0] and not out_segments[0][1].strip():
        out_segments.pop(0)
    while out_segments and not out_segments[-1][0] and not out_segments[-1][1].strip():
        out_segments.pop()
    if out_segments and not out_segments[0][0]:
        out_segments[0] = (False, out_segments[0][1].lstrip("\r\n"))
    if out_segments and not out_segments[-1][0]:
        out_segments[-1] = (False, out_segments[-1][1].rstrip())

    updated = "".join(chunk for _, chunk in out_segments)
    if not updated.strip():
        return "That action card is not available right now."
    return updated


def reconcile_reply_text(
    text: str,
    *,
    emitted_actions: Collection[str] | None = None,
    has_follow_ups: bool = False,
    follow_up_labels: Collection[str] | None = None,
) -> str:
    """Apply chip-grounded Next Steps deduplication and card-grounded button reconciliation."""
    if not text:
        return text
    out = text
    if follow_up_labels:
        out = strip_redundant_trailing_next_steps(out, follow_up_labels)
    elif has_follow_ups:
        # Without concrete shown chip labels we never blindly delete prose items.
        pass
    if emitted_actions is not None:
        out = reconcile_unbacked_action_references(out, emitted_actions)
    return out


__all__ = [
    "collect_event_emitted_actions",
    "collect_turn_emitted_actions",
    "collect_waiting_state_actions",
    "extract_follow_up_labels",
    "has_blocking_review_card_in_event",
    "has_blocking_review_card_in_turn",
    "reconcile_reply_text",
    "reconcile_unbacked_action_references",
    "strip_redundant_trailing_next_steps",
]
