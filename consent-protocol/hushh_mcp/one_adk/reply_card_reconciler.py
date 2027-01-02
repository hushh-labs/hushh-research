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

import unicodedata
from collections.abc import Collection, Mapping, Sequence
from types import SimpleNamespace
from typing import Any

from hushh_mcp.one_adk.capability_contract import CardAffordances
from hushh_mcp.one_adk.state_keys import STATE_PENDING_DIRECTIVE

_STATE_PENDING_EMAIL_DRAFT = "temp:hussh:pending_email_draft"
_STATE_PREPARED_DRAFT_PROPOSALS = "hussh:mail_prepared_draft_proposals"
_STATE_PENDING_CALENDAR_PROPOSAL = "hussh:pending_calendar_proposal"

_NEXT_STEPS_HEADING_TITLES = frozenset(
    {
        "next steps",
        "suggested actions",
        "suggested next steps",
        "suggested follow ups",
        "suggested followups",
        "recommended next steps",
    }
)
_LIGHT_FILLER_TOKENS = frozenset({"a", "an", "the", "please"})
_TAP_CUE_VERBS = frozenset({"tap", "click", "press", "hit"})
_CARD_DETERMINERS = frozenset({"the", "this", "that"})
_POSITION_WORDS = frozenset({"below", "above"})
_TAIL_CONJUNCTIONS = frozenset({"to", "if"})

# Canonical UI tap-instruction specs mapped to the rendered action keys that authorize them.
# (name, required_any, is_specific_affordance, label_token_tuples)
_ACTION_BUTTON_SPECS: tuple[tuple[str, tuple[str, ...], bool, tuple[tuple[str, ...], ...]], ...] = (
    # Hussh-specific affordance names: safe to match on explicit tap/click cues.
    ("review_address", ("review_address",), True, (("review", "address"),)),
    ("send_request", ("send_request",), True, (("send", "request"),)),
    ("create_public_link", ("create_public_link",), True, (("create", "public", "link"),)),
    # Generic action words: strictly require an explicit in-app button or card mention.
    (
        "send",
        ("send",),
        False,
        (("send", "email"), ("send", "message"), ("send", "now"), ("send",)),
    ),
    ("undo", ("undo",), False, (("undo",),)),
    ("save_draft", ("save_draft",), False, (("save", "draft"), ("save",))),
    (
        "schedule",
        ("schedule",),
        False,
        (("schedule", "send"), ("schedule", "email"), ("schedule",)),
    ),
    (
        "confirm",
        ("confirm", "send", "add_to_calendar", "move_event"),
        False,
        (("add", "to", "calendar"), ("move", "event"), ("confirm",)),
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


def _mail_draft_limit(payload: Mapping[str, Any]) -> set[str] | None:
    """A waiting draft has no card. A restricted draft can only offer Save."""
    draft = payload.get("draft")
    rows = (payload, draft) if isinstance(draft, Mapping) else (payload,)
    if any(row.get("pending_confirmation") or row.get("depends_on") for row in rows):
        return set()
    if any(
        row.get("draft_only_requested") is True
        or row.get("draft_only") is True
        or row.get("allow_send") is False
        or str(row.get("primary_action") or "").strip().lower() == "save_draft"
        for row in rows
    ):
        affordances = payload.get("card_affordances") or payload.get("affordances")
        if isinstance(affordances, CardAffordances) and not affordances.allow_save_draft:
            return set()
        if isinstance(affordances, Mapping) and affordances.get("allow_save_draft") is False:
            return set()
        return {"save_draft"}
    return None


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
        if (limit := _mail_draft_limit(payload)) is not None:
            return limit
        if primary == "schedule" or payload.get("scheduled_send_at"):
            actions.update({"schedule", "send", "save_draft"})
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

    mail_draft = tool_name in _MAIL_DRAFT_TOOLS and status == "draft_opened"
    if mail_draft and (limit := _mail_draft_limit(payload)) is not None:
        return limit, bool(limit)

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

    if mail_draft:
        blocking = True
        primary = str(payload.get("primary_action") or "").strip().lower()
        if primary == "schedule" or payload.get("scheduled_send_at"):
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
        from hushh_mcp.agents.email.workspace_tools import (
            _is_screen_draft_restricted,
            _screen_reply,
        )
        from hushh_mcp.one_adk.pending_email_draft import open_drafts, screen_draft_digest

        # A carried card is still subject to its own compose or reply restriction.
        # Another eligible card can independently contribute its actions below.
        context: Any = SimpleNamespace(state=state_map)
        actions.add("save_draft")
        cards = open_drafts(state_map.get, None) or []
        every_card_kept = bool(cards) and all(card.unsent for card in cards)
        if not every_card_kept and not _is_screen_draft_restricted(
            context,
            screen_reply=_screen_reply(context),
            screen_digest=screen_draft_digest(state_map.get),
        ):
            actions.update({"send", "schedule"})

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
        from hushh_mcp.one_adk.chat_task_state import get_held_task, list_pending_prerequisites

        task = get_held_task(state_map.get)
        prereqs = list_pending_prerequisites(task)
    except Exception:  # noqa: BLE001
        prereqs = []
    for prereq in prereqs:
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
    cleaned = unicodedata.normalize("NFKC", str(raw or ""))
    cleaned = cleaned.replace("*", "").replace("_", "").replace("`", "")
    tokens: list[str] = []
    buf: list[str] = []
    for ch in cleaned:
        if ch.isalnum():
            buf.append(ch.casefold())
        elif buf:
            tokens.append("".join(buf))
            buf.clear()
    if buf:
        tokens.append("".join(buf))
    return tuple(tokens)


def _content_tokens(tokens: tuple[str, ...]) -> tuple[str, ...]:
    return tuple(tok for tok in tokens if tok not in _LIGHT_FILLER_TOKENS)


def _parse_fence_line(line: str) -> tuple[str, int, str] | None:
    stripped = line.lstrip(" \t")
    if not stripped or stripped[0] not in ("`", "~"):
        return None
    ch = stripped[0]
    idx = 0
    while idx < len(stripped) and stripped[idx] == ch:
        idx += 1
    if idx < 3:
        return None
    return ch, idx, stripped[idx:]


def _parse_list_item_line(line: str) -> tuple[str, str, str | None, str, str] | None:
    """Parse a Markdown bullet/task/numbered list line -> (indent, marker, num, delim, body)."""
    idx = 0
    while idx < len(line) and line[idx] in (" ", "\t"):
        idx += 1
    indent = line[:idx]
    rest = line[idx:]
    if not rest:
        return None
    if rest[0] in ("-", "*", "+") and len(rest) >= 2 and rest[1] in (" ", "\t"):
        after_bullet = rest[1:].lstrip(" \t")
        if (
            len(after_bullet) >= 4
            and after_bullet[0] == "["
            and after_bullet[1] in (" ", "x", "X")
            and after_bullet[2] == "]"
            and after_bullet[3] in (" ", "\t")
        ):
            body = after_bullet[3:].lstrip(" \t")
            if body:
                marker = rest[: len(rest) - len(body)].rstrip(" \t")
                return indent, marker, None, "", body
        if after_bullet:
            return indent, rest[0], None, "", after_bullet
        return None
    num_end = 0
    while num_end < len(rest) and rest[num_end].isdigit():
        num_end += 1
    if (
        num_end > 0
        and num_end + 1 < len(rest)
        and rest[num_end] in (".", ")")
        and rest[num_end + 1] in (" ", "\t")
    ):
        body = rest[num_end + 1 :].lstrip(" \t")
        if body:
            num_str = rest[:num_end]
            delim = rest[num_end]
            return indent, f"{num_str}{delim}", num_str, delim, body
    return None


def _is_protected_line(line: str) -> bool:
    stripped = line.lstrip(" \t")
    if stripped.startswith("|"):
        return True
    return _parse_list_item_line(line) is not None


def _is_next_steps_heading_line(line: str) -> bool:
    """Return True only for an explicit standalone Next Steps / Suggested Actions heading."""
    raw = line.strip(" \t")
    if not raw:
        return False

    def _norm_title(candidate: str) -> str:
        t = candidate.strip(" \t:").casefold().replace("-", " ")
        return " ".join(t.split())

    # 1. ATX Markdown heading: #..###### Title[:]
    if raw.startswith("#"):
        hashes = 0
        while hashes < len(raw) and raw[hashes] == "#":
            hashes += 1
        if 1 <= hashes <= 6 and hashes < len(raw) and raw[hashes] in (" ", "\t"):
            return _norm_title(raw[hashes:]) in _NEXT_STEPS_HEADING_TITLES
        return False

    # 2. Bold heading: **Title[:]**[:] or __Title[:]__[:]
    for marker in ("**", "__"):
        if raw.startswith(marker):
            body = raw[2:]
            trimmed_end = body.rstrip(" \t:")
            if trimmed_end.endswith(marker):
                inner = trimmed_end[:-2]
                return _norm_title(inner) in _NEXT_STEPS_HEADING_TITLES

    # 3. Plain colon heading: Next steps:
    if raw.endswith(":"):
        return _norm_title(raw[:-1]) in _NEXT_STEPS_HEADING_TITLES
    return False


def _is_inside_fenced_code(text: str, pos: int) -> bool:
    open_char = ""
    open_len = 0
    for line in text[:pos].splitlines():
        parsed = _parse_fence_line(line)
        if not parsed:
            continue
        ch, length, trailing = parsed
        if not open_char:
            open_char = ch
            open_len = length
        elif ch == open_char and length >= open_len and not trailing.strip():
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

    lines = text.splitlines(keepends=True)
    end_idx = len(lines)
    while end_idx > 0 and not lines[end_idx - 1].strip():
        end_idx -= 1
    if end_idx == 0:
        return text

    # Collect contiguous trailing list-item lines from the bottom up.
    items_start = end_idx
    while items_start > 0:
        candidate = lines[items_start - 1].rstrip("\r\n")
        if _parse_list_item_line(candidate) is None:
            break
        items_start -= 1
    if items_start == end_idx:
        return text

    # Skip blank lines separating the heading from its list items.
    heading_idx = items_start - 1
    while heading_idx >= 0 and not lines[heading_idx].strip():
        heading_idx -= 1
    if heading_idx < 0:
        return text
    heading_line = lines[heading_idx].rstrip("\r\n")
    if not _is_next_steps_heading_line(heading_line):
        return text

    heading_offset = sum(len(line) for line in lines[:heading_idx])
    if _is_inside_fenced_code(text, heading_offset):
        return text

    kept_entries: list[tuple[str, tuple[str, str, str | None, str, str] | None]] = []
    dropped_any = False
    for raw_line in lines[items_start:end_idx]:
        clean_line = raw_line.rstrip("\r\n")
        parsed = _parse_list_item_line(clean_line)
        if parsed is None:
            if clean_line.strip():
                kept_entries.append((clean_line, None))
            continue
        if _item_matches_shown_chip(parsed[4], chip_signatures):
            dropped_any = True
        else:
            kept_entries.append((clean_line, parsed))

    if not dropped_any:
        return text

    # Locate the separator before the heading (blank lines separating body from heading).
    sep_start = heading_idx
    while sep_start > 0 and not lines[sep_start - 1].strip():
        sep_start -= 1
    prefix = "".join(lines[:sep_start])
    if not kept_entries:
        trimmed = prefix.rstrip()
        return trimmed if trimmed else text

    rebuilt_lines: list[str] = []
    number_counter = 1
    for clean_line, parsed in kept_entries:
        if parsed is not None and parsed[2] is not None:
            indent, _marker, _num, delim, body = parsed
            rebuilt_lines.append(f"{indent}{number_counter}{delim} {body}")
            number_counter += 1
        else:
            rebuilt_lines.append(clean_line)

    sep_and_heading = "".join(lines[sep_start:items_start])
    return prefix + sep_and_heading + "\n".join(rebuilt_lines)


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
            parsed = _parse_fence_line(stripped_nl)
            if (
                parsed
                and parsed[0] == open_char
                and parsed[1] >= open_len
                and not parsed[2].strip()
            ):
                open_char = ""
                open_len = 0
        else:
            parsed = _parse_fence_line(stripped_nl)
            if parsed:
                open_char = parsed[0]
                open_len = parsed[1]
                is_protected = True
            elif _is_protected_line(stripped_nl):
                is_protected = True
            else:
                is_protected = False

        if buf_protected is not None and buf_protected != is_protected:
            _flush()
        buf_protected = is_protected
        buf.append(line)

    _flush()
    return segments


def _ends_with_numbered_step(prefix: str) -> bool:
    """Return True when ``prefix`` ends with an inline numbered step such as ``2. `` or ``1) ``."""
    trimmed = prefix.rstrip(" \t")
    if len(trimmed) < 2 or trimmed[-1] not in (".", ")"):
        return False
    idx = len(trimmed) - 2
    digits = 0
    while idx >= 0 and trimmed[idx].isdigit():
        digits += 1
        idx -= 1
    if digits == 0:
        return False
    return idx < 0 or trimmed[idx].isspace()


def _tokenize_sentence_words(sentence: str) -> list[str]:
    """Tokenize a single sentence for action-reference matching while stripping Markdown wrappers."""
    clean = sentence.strip()
    while clean and clean[-1] in ".!":
        clean = clean[:-1]
    tokens: list[str] = []
    for raw in clean.split():
        stripped = raw.strip("*\"'`").casefold()
        if stripped:
            tokens.append(stripped)
    return tokens


def _consume_card_phrase(tokens: Sequence[str], pos: int) -> int | None:
    """Match ``on (the|this|that) [<alpha-word>] card [below|above]`` at ``pos``."""
    n = len(tokens)
    if pos + 2 >= n or tokens[pos] != "on" or tokens[pos + 1] not in _CARD_DETERMINERS:
        return None
    idx = pos + 2
    if idx < n and tokens[idx] == "card":
        idx += 1
    elif idx + 1 < n and tokens[idx].isalpha() and tokens[idx + 1] == "card":
        idx += 2
    else:
        return None
    if idx < n and tokens[idx] in _POSITION_WORDS:
        idx += 1
    return idx


def _sentence_matches_unbacked_action(
    sentence: str,
    active_specs: Sequence[tuple[str, tuple[str, ...], bool, tuple[tuple[str, ...], ...]]],
) -> bool:
    """Return True when ``sentence`` is an explicit unbacked in-app button/card instruction."""
    tokens = _tokenize_sentence_words(sentence)
    if len(tokens) < 2:
        return False
    pos = 0
    if tokens[0] == "please":
        pos = 1
    elif len(tokens) >= 3 and tokens[0] == "you" and tokens[1] == "can":
        pos = 2
    if pos >= len(tokens) or tokens[pos] not in _TAP_CUE_VERBS:
        return False
    pos += 1
    if pos < len(tokens) and tokens[pos] == "the":
        pos += 1
    if pos >= len(tokens):
        return False

    n = len(tokens)
    for _name, _required_any, is_specific, label_tuples in active_specs:
        for label in label_tuples:
            end_label = pos + len(label)
            if end_label > n or tuple(tokens[pos:end_label]) != label:
                continue
            after = end_label
            if is_specific:
                # Optional qualifier: button | card | below | above | on (the|this|that) [<word>] card [below|above]
                card_end = _consume_card_phrase(tokens, after)
                if card_end is not None:
                    after = card_end
                elif after < n and tokens[after] in {"button", "card", "below", "above"}:
                    after += 1
                if after == n or (tokens[after] in _TAIL_CONJUNCTIONS and after + 1 < n):
                    return True
            else:
                # Generic word strictly requires an explicit button or card qualifier.
                qual_end: int | None = None
                if after < n and tokens[after] == "button":
                    qual_end = after + 1
                    card_end = _consume_card_phrase(tokens, qual_end)
                    if card_end is not None:
                        qual_end = card_end
                    elif qual_end < n and tokens[qual_end] in _POSITION_WORDS:
                        qual_end += 1
                elif after < n and tokens[after] == "card":
                    qual_end = after + 1
                    if qual_end < n and tokens[qual_end] in _POSITION_WORDS:
                        qual_end += 1
                else:
                    qual_end = _consume_card_phrase(tokens, after)
                if qual_end is not None and (
                    qual_end == n or (tokens[qual_end] in _TAIL_CONJUNCTIONS and qual_end + 1 < n)
                ):
                    return True
    return False


def _strip_unbacked_clauses_in_prose(
    segment: str,
    active_specs: Sequence[tuple[str, tuple[str, ...], bool, tuple[tuple[str, ...], ...]]],
) -> tuple[str, bool]:
    """Remove unbacked sentence clauses inside an editable prose segment without collapsing spaces."""
    # Split segment into candidate sentences bounded by '.', '!', '?', or '\n'.
    spans: list[tuple[int, int]] = []
    n = len(segment)
    idx = 0
    while idx < n:
        if segment[idx] == "\n":
            idx += 1
            continue
        start = idx
        while idx < n and segment[idx] not in ".!?\n":
            idx += 1
        if idx < n and segment[idx] in ".!?":
            idx += 1
        spans.append((start, idx))

    removals: list[tuple[int, int]] = []
    for raw_start, raw_end in spans:
        content_start = raw_start
        while content_start < raw_end and segment[content_start] in (" ", "\t"):
            content_start += 1
        if content_start >= raw_end:
            continue
        if _ends_with_numbered_step(segment[:content_start]):
            continue
        clause = segment[content_start:raw_end]
        if _sentence_matches_unbacked_action(clause, active_specs):
            del_start = raw_start
            del_end = raw_end
            if del_start == 0 or segment[del_start - 1] == "\n":
                while del_end < n and segment[del_end] in (" ", "\t"):
                    del_end += 1
            removals.append((del_start, del_end))

    if not removals:
        return segment, False

    pieces: list[str] = []
    cursor = 0
    for del_start, del_end in removals:
        if del_start < cursor:
            continue
        pieces.append(segment[cursor:del_start])
        cursor = del_end
    pieces.append(segment[cursor:])
    updated = "".join(pieces)
    # Trim trailing horizontal whitespace left before a newline only on lines that changed.
    updated = "\n".join(line.rstrip(" \t") for line in updated.split("\n"))
    while "\n\n\n" in updated:
        updated = updated.replace("\n\n\n", "\n\n")
    return updated, updated != segment


def reconcile_unbacked_action_references(text: str, emitted_actions: Collection[str]) -> str:
    """Strip unbacked in-app button/card references while preserving prose, code, tables, and lists."""
    if not text or not text.strip():
        return text
    present = {str(a).strip().lower() for a in emitted_actions if str(a or "").strip()}
    active_specs = [
        spec for spec in _ACTION_BUTTON_SPECS if not any(key in present for key in spec[1])
    ]
    if not active_specs:
        return text

    segments = _split_protected_segments(text)
    changed = False
    out_segments: list[tuple[bool, str]] = []
    for is_protected, chunk in segments:
        if is_protected:
            out_segments.append((True, chunk))
            continue
        updated_chunk, chunk_changed = _strip_unbacked_clauses_in_prose(chunk, active_specs)
        if chunk_changed:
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
