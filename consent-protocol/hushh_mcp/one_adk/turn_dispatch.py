"""Owner-requested steps, their dependencies and the authority to offer a review.

The reader has no tools and sees only the authenticated owner's words. It may narrow a
review, never grant access, report success, or execute anything. Existing consent,
read barriers, provider checks, sealed proposals and tap handlers keep those decisions.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import re
import time
from pathlib import Path
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field

from hushh_mcp.one_adk.private_chat_state import read_private, write_private

logger = logging.getLogger(__name__)
Kind = Literal[
    "mail",
    "calendar",
    "create",
    "reschedule",
    "cancel",
    "message",
    "reply",
    "reminder",
    "archive",
    "share",
    "respond",
]


class Step(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    kind: Kind
    needs: list[int] = Field(max_length=8)
    announces_prior_change: bool = False
    channel: Literal["mail", "direct", "circle", "unspecified"] = "unspecified"
    owner_quote: str = Field(default="", max_length=512)


class Request(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    steps: list[Step] = Field(max_length=8)
    # Quotes are evidence only for this invocation and are never saved.
    public_link_quote: str = Field(max_length=512)
    archive_scope_quote: str = Field(max_length=512)
    archive_ordinals: list[int] = Field(default_factory=list, max_length=25)
    draft_only: bool
    from_shown_mail: bool
    reply_ordinal: int = Field(ge=0, le=50)
    continues_pending_message: bool


_SLOT = "turn_plan"
STATE_TASKS_SAVED = "temp:one_tasks_saved"
_READS = {"mail", "calendar"}
_CALENDAR = {"create", "reschedule", "cancel"}
_MESSAGE = {"reply", "message"}
_KINDS = {
    "propose_calendar_event": "create",
    "propose_calendar_reschedule": "reschedule",
    "propose_calendar_cancellation": "cancel",
    "open_calendar_invitation": "respond",
    "calendar_invitations": "calendar",
    "calendar_events": "calendar",
    "calendar_summary": "calendar",
    "calendar_changes": "calendar",
    "calendar_insights": "calendar",
    "calendar_availability": "calendar",
    "calendar_free_slots": "calendar",
    "calendar_event_detail": "calendar",
    "ask_email_agent": "mail",
    "gmail_search_mail": "mail",
    "gmail_list_needs_reply": "mail",
    "gmail_read_thread": "mail",
    "open_gmail_email_draft": "message",
    "open_gmail_forward_draft": "message",
    "open_gmail_reply_draft": "reply",
    "open_gmail_information_request_reply": "reply",
    "propose_send_message": "message",
    "propose_send_circle_message": "message",
    "propose_pod_schedule": "reminder",
    "propose_chat_task": "reminder",
    "propose_location_action": "share",
    "propose_gmail_mailbox_change": "archive",
}
_LABELS = {
    "mail": "Check mail",
    "calendar": "Check Calendar",
    "create": "Schedule",
    "reschedule": "Move meeting",
    "cancel": "Cancel meeting",
    "message": "Message",
    "reply": "Reply",
    "reminder": "Reminder",
    "archive": "Archive",
    "share": "Share",
    "respond": "RSVP",
}
_READINGS: dict[tuple[str, ...], asyncio.Task[Request]] = {}


def _binding(context: Any) -> list[str]:
    return [str(context.state.get(k) or "") for k in ("hussh:user_id", "hussh:conversation_id")]


def current_plan(context: Any, *, prior: bool = False) -> dict[str, Any] | None:
    if getattr(context, "state", None) is None:
        return None
    raw = read_private(context.state.get, _SLOT)
    if (
        not isinstance(raw, dict)
        or raw.get("binding") != _binding(context)
        or not isinstance(raw.get("expires_at"), (int, float))
        or raw["expires_at"] <= time.time()
        or not isinstance(raw.get("steps"), list)
        or len(raw["steps"]) > 8
        or not all(
            isinstance(s, dict)
            and isinstance(s.get("kind"), str)
            and s["kind"] in _LABELS
            and s.get("status") in ("pending", "review", "done")
            and isinstance(s.get("needs"), list)
            and all(type(n) is int and 1 <= n <= len(raw["steps"]) for n in s["needs"])
            for s in raw["steps"]
        )
    ):
        return None
    return raw if prior or raw.get("turn") == getattr(context, "invocation_id", None) else None


def mail_source(offer: Any, ordinal: int) -> str:
    """Compare only the chosen row across reads. No address or provider id in the plan."""
    if not offer or not offer.message_id_at(ordinal):
        return ""
    login = getattr(offer, "connection_id_at", None)
    fields = [
        offer.account,
        offer.account_id_at(ordinal),
        offer.message_id_at(ordinal),
        offer.thread_id_at(ordinal),
        login(ordinal) if callable(login) else offer.pod_credential_id,
    ]
    return hashlib.sha256(json.dumps(fields).encode()).hexdigest()


async def _read(context: Any, text: str) -> Request:
    from hushh_mcp.hushh_adk.manifest import ManifestLoader
    from hushh_mcp.hushh_adk.single_turn import build_single_turn_agent, run_single_turn
    from hushh_mcp.one_adk.request_secrets import resolve_request_secret
    from hushh_mcp.services.email_delegated_read import current_mail_read_offer

    model = await context._invocation_context.agent.canonical_model_async(context)
    manifest = ManifestLoader.load(
        str(Path(__file__).resolve().parents[1] / "agents/one/agent.yaml")
    )
    gene = next(item for item in manifest.subagents if item.id == "one_dispatch_intent")
    pending = _pending_changes(context)
    owner, chat = _binding(context)
    offer = current_mail_read_offer(
        context.state.get("hussh:mail_read_offer"), owner_id=owner, conversation_id=chat
    )
    value = await run_single_turn(
        build_single_turn_agent(gene, output_schema=Request, model=model),
        prompt_parts=json.dumps(
            {
                "owner": text,
                "prior_calendar_requests": pending,
                "shown_mail_count": len(offer.message_ids) if offer else 0,
            },
            ensure_ascii=False,
        ),
        user_id=owner,
        consent_token=resolve_request_secret(context.state.get("hussh:consent_token")),
        timeout_seconds=5,
    )
    return Request.model_validate(value)


async def _reading(context: Any, text: str) -> Request:
    async with asyncio.timeout(6):
        return await _read(context, text)


def _distinct_quotes(request: Request, text: str, kinds: set[str]) -> bool:
    """One ambiguous phrase cannot substantiate two separate requests."""
    spans: list[tuple[int, int]] = []
    for step in request.steps:
        if step.kind not in kinds:
            continue
        quote = step.owner_quote.strip()
        start = text.find(quote)
        end = start + len(quote)
        if not quote or start < 0 or any(start < b and end > a for a, b in spans):
            return False
        spans.append((start, end))
    return True


def _reminder_span(request: Request, step: Step, text: str) -> list[int] | None:
    """Where in the owner's message this reminder is, when no other request shares its words."""
    quote = step.owner_quote.strip()
    start = text.find(quote)
    end = start + len(quote)
    if not quote or start < 0:
        return None
    for other in request.steps:
        words = other.owner_quote.strip()
        at = text.find(words)
        if other is not step and words and at >= 0 and start < at + len(words) and end > at:
            return None
    return [start, end]


def _words(text: Any) -> set[str]:
    return set(re.findall(r"\w+", str(text or "").casefold()))


def _is_reminder_for(step: dict[str, Any], title: str, text: str) -> bool:
    start, end = step.get("span") or (0, 0)
    return bool(_words(title)) and _words(title) <= _words(text[start:end])


def _settle_reminder(plan: dict[str, Any], title: str, text: str) -> bool:
    asked = _unfinished(plan, "reminder")
    if asked:
        match = next((step for step in asked if _is_reminder_for(step, title, text)), asked[0])
        match["status"] = "done"
    return bool(asked)


async def _prepare(context: Any, text: str) -> dict[str, Any]:
    from hushh_mcp.agents.calendar.request_scope import current_user_messages
    from hushh_mcp.services.email_delegated_read import current_mail_read_offer

    owner, chat = _binding(context)
    turn = context.invocation_id
    fingerprint = hashlib.sha256(text.encode()).hexdigest()
    key = (owner, chat, turn, fingerprint)
    prior = current_plan(context, prior=True)
    if prior and prior.get("turn") == turn and prior.get("request") == fingerprint:
        return prior
    offer = current_mail_read_offer(
        context.state.get("hussh:mail_read_offer"), owner_id=owner, conversation_id=chat
    )
    read = _READINGS.get(key)
    try:
        if not read:
            if not text or len(text) > 6000 or len(_READINGS) >= 128:
                raise ValueError("unavailable")
            read = asyncio.create_task(_reading(context, text))
            _READINGS[key] = read
            read.add_done_callback(lambda _: _READINGS.pop(key, None))
        request = await asyncio.shield(read)
        grounded = _distinct_quotes(request, text, _READS)
        # Calendar already sends the invitation. Only project an additional
        # announcement when a separate phrase requests one. No quotes persist.
        invitation = any(item.kind == "create" for item in request.steps)
        separate = _distinct_quotes(request, text, {"create", "message"})
        steps: list[dict[str, Any]] = []
        for i, step in enumerate(request.steps, 1):
            if any(ref < 1 or ref >= i for ref in step.needs):
                raise ValueError("invalid dependency")
            steps.append(
                {"kind": step.kind, "needs": list(dict.fromkeys(step.needs)), "status": "pending"}
            )
            if step.kind in _MESSAGE and step.announces_prior_change:
                steps[-1]["announces_prior_change"] = True
            if step.kind == "message":
                steps[-1]["channel"] = step.channel
            if step.kind == "reminder" and (span := _reminder_span(request, step, text)):
                # A place in the message and not its words, so none of them are kept.
                steps[-1]["span"] = span
            if (step.kind in _READS and not grounded) or (
                step.kind == "message" and invitation and not separate
            ):
                steps[-1]["implicit"] = True
        # Earlier indices only. Independent actions have no implied ordering.
        plan: dict[str, Any] = {
            "steps": steps,
            "constraints": {"draft_only": request.draft_only},
            "public": bool(request.public_link_quote.strip()) and request.public_link_quote in text,
            "scoped": bool(request.archive_scope_quote.strip())
            and request.archive_scope_quote in text,
            "ordinal": request.reply_ordinal,
        }
        if request.archive_ordinals:
            if any(i < 1 or i > 50 for i in request.archive_ordinals):
                raise ValueError("invalid mail selection")
            plan["archive_ordinals"] = request.archive_ordinals
        # A reminder may be saved before anything asked for this reading.
        for title in _saved_titles(context):
            _settle_reminder(plan, title, text)
        if request.from_shown_mail or request.reply_ordinal or request.archive_ordinals:
            plan["shown"] = (
                [mail_source(offer, i) for i in range(1, len(offer.message_ids) + 1)]
                if offer
                else []
            )
        if (
            prior
            and not prior.get("unavailable")
            and (request.continues_pending_message or prior.get("turn") == turn)
        ):
            source = prior
            if (source.get("constraints") or {}).get("draft_only"):
                plan["constraints"]["draft_only"] = True
            if "shown" in source:
                plan["shown"] = source["shown"]
                plan["ordinal"] = source.get("ordinal", 0)
    except Exception as exc:
        logger.info("one.turn_plan outcome=unavailable reason=%s", type(exc).__name__)
        # No reading means no inferred intent. Keep only the evidence needed
        # to check an archive against the list shown before the request. A new
        # search can still supply a verified reply or meeting sender this turn.
        plan = {
            "steps": [],
            "unavailable": True,
            "archive_shown": [mail_source(offer, i) for i in range(1, len(offer.message_ids) + 1)]
            if offer
            else [],
        }
    if (
        [owner, chat] != _binding(context)
        or turn != context.invocation_id
        or text != "\n".join(current_user_messages(context))
    ):
        return {"stale": True}
    # Parallel calls can share a reading. Do not replace a sibling's receipts.
    existing = current_plan(context)
    if existing and existing.get("request") == fingerprint:
        return existing
    plan.update(
        binding=[owner, chat], turn=turn, expires_at=int(time.time()) + 900, request=fingerprint
    )
    write_private(context.state, _SLOT, plan)
    return plan


def _saved_titles(context: Any) -> list[str]:
    raw = context.state.get(STATE_TASKS_SAVED)
    if not isinstance(raw, dict) or raw.get("turn") != context.invocation_id:
        return []
    return list(raw.get("titles") or ())


def tasks_saved(context: Any) -> int:
    """How many personal tasks this answer saved."""
    return len(_saved_titles(context))


def asked_for_more_than_mail(context: Any) -> bool:
    """Whether another thing the owner asked for is still to do, so a mail answer is not the end."""
    plan = current_plan(context)
    return plan is not None and any(
        step["kind"] != "mail" and step["status"] == "pending" and not step.get("implicit")
        for step in plan["steps"]
    )


def asked_beside_mail(context: Any) -> bool:
    """Whether the owner asked for another thing too, done by now or not."""
    plan = current_plan(context)
    return plan is not None and any(
        step["kind"] != "mail" and not step.get("implicit") for step in plan["steps"]
    )


async def owner_asked_for_task(args: dict, context: Any) -> bool:
    """Whether a task saved after a read is a reminder the owner asked for in this message.

    What was read is untrusted, so it can neither ask for a task nor word one: every word of the
    title is from where the owner asked for that reminder, it has no notes, and each request they
    made saves one. A name from another request in the message does not count.
    """
    from hushh_mcp.agents.calendar.request_scope import current_user_messages

    if context.state.get("temp:one_execution_surface") != "typed_chat" or not all(
        _binding(context)
    ):
        return False
    text = "\n".join(current_user_messages(context))
    title = str(args.get("title") or "")
    if (
        not _words(title)
        or str(args.get("notes") or "").strip()
        or not _words(title) <= _words(text)
    ):
        return False
    plan = await _prepare(context, text)
    return any(
        not step["needs"] and _is_reminder_for(step, title, text)
        for step in _unfinished(plan, "reminder")
    )


def _pending_changes(context: Any) -> list[str]:
    """Only the active task owns live reviews and their settlement."""
    from hushh_mcp.one_adk.chat_task_state import get_held_task, list_pending_prerequisites

    return [
        _KINDS[item["tool"]]
        for item in list_pending_prerequisites(get_held_task(context.state.get))
        if _KINDS.get(item.get("tool", "")) in _CALENDAR
    ]


def _referenced_proposals(
    context: Any, plan: dict[str, Any], candidates: list[dict[str, Any]]
) -> frozenset[str]:
    """Resolve explicit step references against live task facts at admission."""
    from hushh_mcp.one_adk.chat_task_state import get_held_task, list_pending_prerequisites

    if not candidates:
        return frozenset()
    steps = plan["steps"]
    needs = {steps[n - 1]["kind"] for candidate in candidates for n in candidate["needs"]}
    prior = any(candidate.get("announces_prior_change") for candidate in candidates)
    return frozenset(
        item["proposal_id"]
        for item in list_pending_prerequisites(get_held_task(context.state.get))
        if (
            _KINDS.get(item.get("tool", "")) in needs
            if item.get("invocation_id") == context.invocation_id
            else prior
        )
    )


def _unfinished(plan: dict[str, Any], kind: str) -> list[dict[str, Any]]:
    return [s for s in plan.get("steps", ()) if s["kind"] == kind and s["status"] == "pending"]


def _candidates(plan: dict[str, Any], kind: str, name: str) -> list[dict[str, Any]]:
    pending = _unfinished(plan, kind)
    if kind != "message" or len(pending) < 2:
        return pending
    # Parallel calls need not arrive in the order the owner requested them.
    channel = {
        "propose_send_circle_message": "circle",
        "propose_send_message": "direct",
    }.get(name, "mail")
    return [
        s for s in pending if s.get("channel", "unspecified") in (channel, "unspecified")
    ] or pending


async def before_dispatch(tool: Any, args: dict, tool_context: Any) -> dict | None:
    """Run after the existing read barrier. Never enable a tool it refused."""
    if tool_context.state.get("temp:one_execution_surface") != "typed_chat":
        return None
    name = getattr(tool, "name", "")
    if not isinstance(name, str):
        return None
    if (
        name == "gmail_manage_drafts"
        and str(args.get("action") or "").strip().lower() == "send_prepared"
    ):
        # A typed confirmation, message, or tool argument is not the app's tap.
        return {
            "status": "confirmation_required",
            "message": "Sending requires the owner's review in the app. Nothing was sent.",
        }
    kind = _KINDS.get(name)
    if name in {
        "list_recent_messages",
        "list_circle_messages",
        "list_circle_members",
        "list_my_connections",
        "list_my_circles",
    }:
        if not _pending_changes(tool_context):
            return None
        kind = "context"
    if name == "gmail_manage_drafts" and str(args.get("action") or "").strip().lower() in (
        "create",
        "update",
    ):
        kind = "message"
    if (
        not kind
        or not getattr(tool_context, "invocation_id", None)
        or not all(_binding(tool_context))
    ):
        return None
    if kind == "share" and args.get("action") not in {
        "share_public",
        "share_options",
        "share_private",
        "share_live",
    }:
        return None
    if kind == "archive":
        action = str(args.get("action") or "").strip().lower()
        if action != "archive" and not (
            action == "remove_label" and str(args.get("label") or "").strip().upper() == "INBOX"
        ):
            return None
    from hushh_mcp.agents.calendar.request_scope import current_user_messages
    from hushh_mcp.one_adk.chat_task_state import check_prerequisite_gate, get_held_task

    text = "\n".join(current_user_messages(tool_context))
    held = get_held_task(tool_context.state.get) if kind in _MESSAGE else None
    plan = await _prepare(tool_context, text)
    if plan.get("stale"):
        return {
            "status": "input_required",
            "message": "The request changed. Review the latest message.",
        }
    # The shared reading can yield to a Calendar proposal from a parallel call.
    # Revalidate against the same authority on change, without copying reviews.
    candidates = _candidates(plan, kind, name)
    if kind in _MESSAGE:
        references = _referenced_proposals(tool_context, plan, candidates)
        if references or held != get_held_task(tool_context.state.get):
            if barrier := check_prerequisite_gate(
                tool, args, tool_context, referenced_proposals=references
            ):
                return barrier
    if kind == "create" and not any(s["kind"] == "create" for s in plan["steps"]):
        # A guest choice can be misread as a message about a prior booking.
        # The observed invitation alone supplies no evidence of a second task.
        inferred = _unfinished(plan, "message")
        if inferred:
            for step in inferred:
                step["implicit"] = True
            write_private(tool_context.state, _SLOT, plan)
    if kind == "create" and args.get("mail_reply_body") is not None:
        if (
            plan.get("unavailable")
            or draft_only(tool_context, "send")
            or not _unfinished(plan, "reply")
            or type(args.get("mail_sender_ordinal")) is not int
        ):
            return {
                "status": "input_required",
                "message": "Do not attach a reply. Keep the email separate from the Calendar review.",
            }
    if kind == "respond" and not candidates and any(s["kind"] == "respond" for s in plan["steps"]):
        return {
            "status": "input_required",
            "message": "This invitation already has a review. Ask before opening another response.",
        }
    for candidate in candidates if kind in _MESSAGE else candidates[:1]:
        for n in candidate["needs"]:
            dependency = plan["steps"][n - 1]
            # Pre-proposal dependencies cover reverse tool order and missing
            # inputs. Once staged, the scoped HeldTask gate owns the review.
            if (
                dependency["status"] == "review"
                and dependency["kind"] in _CALENDAR
                and kind in _MESSAGE
            ):
                continue
            if dependency["status"] != "done":
                return _wait()
    if kind in _MESSAGE:
        if any(s.get("implicit") for s in candidates):
            return {
                "status": "input_required",
                "message": "An invitation is not a separate message request.",
            }
        if name in {
            "propose_send_message",
            "propose_send_circle_message",
            "open_gmail_information_request_reply",
        } and draft_only(tool_context, "send"):
            return {
                "status": "draft_only",
                "message": "Keep the draft as editable text without a send action.",
            }
        if kind == "message" and _unfinished(plan, "reply"):
            return {
                "status": "input_required",
                "message": "Use the exact Mail reply tool for the selected thread.",
            }
    return None


def _wait() -> dict[str, str]:
    return {
        "status": "waiting_for_confirmation",
        "message": "The earlier step is still open. Do not draft or announce a change until it is confirmed.",
    }


def record_step(tool: Any, context: Any, result: Any, args: dict | None = None) -> None:
    name = getattr(tool, "name", "")
    if not isinstance(name, str):
        return
    kind = _KINDS.get(name)
    if name == "gmail_manage_drafts" and str((args or {}).get("action") or "").strip().lower() in (
        "create",
        "update",
    ):
        kind = "message"
    if name == "create_task" and isinstance(result, dict) and result.get("status") == "ok":
        from hushh_mcp.agents.calendar.request_scope import current_user_messages

        title = str((args or {}).get("title") or "")
        context.state[STATE_TASKS_SAVED] = {
            "turn": context.invocation_id,
            "titles": [*_saved_titles(context), title],
        }
        text = "\n".join(current_user_messages(context))
        if (plan := current_plan(context)) and _settle_reminder(plan, title, text):
            write_private(context.state, _SLOT, plan)
        return
    if not kind or not isinstance(result, dict):
        return
    plan = current_plan(context)
    if not plan:
        return
    if (
        name == "calendar_invitations"
        and type(result.get("replies_on_card")) is int
        and result["replies_on_card"] > 0
    ):
        for row in _unfinished(plan, "respond")[: result["replies_on_card"]]:
            row["status"] = "review"
        write_private(context.state, _SLOT, plan)
    candidates = _candidates(plan, kind, name)
    if not candidates:
        return
    step = candidates[0]
    status = result.get("status")
    if kind in _CALENDAR and status == "confirmation_required" and result.get("proposal_id"):
        step["status"] = "review"
        if result.get("linked_review") and (replies := _unfinished(plan, "reply")):
            replies[0]["status"] = "review"
    elif kind in _READS and status in {"ok", "completed", "no_match"}:
        step["status"] = "done"
    elif (
        kind == "message"
        and name == "gmail_manage_drafts"
        and status in {"draft_saved", "saved", "updated", "created"}
    ):
        step["status"] = "done"
    elif status in {"confirmation_required", "review_required", "proposal_ready", "draft_opened"}:
        step["status"] = "review"
    elif kind not in _READS or not step.get("implicit"):
        return
    # Even a failed lookup is a real attempt. Keep independent work visible.
    step.pop("implicit", None)
    write_private(context.state, _SLOT, plan)


def _visible_message_wait(plan: dict[str, Any]) -> bool:
    return any(
        s["kind"] in _MESSAGE
        and s["status"] == "pending"
        and not s.get("implicit")
        and any(
            plan["steps"][n - 1]["kind"] in _CALENDAR and plan["steps"][n - 1]["status"] != "done"
            for n in s["needs"]
        )
        for s in plan["steps"]
    )


def _worklist(plan: dict[str, Any]) -> list[dict[str, Any]]:
    """Expose only substantiated steps. Keep the private dependency graph intact."""
    visible = {i: step for i, step in enumerate(plan["steps"], 1) if not step.get("implicit")}
    if len(visible) < 2 and not _visible_message_wait(plan):
        return []
    positions = {ref: pos for pos, ref in enumerate(visible, 1)}
    steps = []
    for step in visible.values():
        needs = [positions[n] for n in step["needs"] if n in positions]
        status = step["status"]
        if status == "pending" and len(needs) < len(step["needs"]):
            status = "blocked"
        steps.append({"kind": step["kind"], "status": status, "needs": needs})
    return steps


def steps_before_model(callback_context: Any, llm_request: Any) -> None:
    from google.genai import types

    plan = current_plan(callback_context)
    if not plan or not (steps := _worklist(plan)):
        return
    llm_request.contents = [
        *llm_request.contents,
        types.Content(
            role="user",
            parts=[
                types.Part.from_text(
                    text=json.dumps(
                        {
                            "owner_requested_steps": steps,
                            "message_waits_for_calendar_confirmation": _visible_message_wait(plan),
                            "use": "Finish independent pending steps, including reminders. Needs lists prerequisite step numbers. Review is not completion. Never announce or draft a dependent change before confirmation. The app will append the remaining statuses once. Do not repeat that list. If message_waits_for_calendar_confirmation is true, explain the dependency before offering any message.",
                        }
                    )
                )
            ],
        ),
    ]


def unfinished_steps(callback_context: Any) -> Any:
    """A missing secondary step must still surface when the model stops early."""
    from google.genai import types

    plan = current_plan(callback_context)
    if not plan or not (steps := _worklist(plan)):
        return None
    lines = []
    for step in steps:
        if step["status"] not in ("pending", "blocked"):
            continue
        waiting = step["status"] == "blocked" or any(
            steps[n - 1]["status"] != "done" for n in step["needs"]
        )
        lines.append(
            f"{_LABELS[step['kind']]} · "
            + ("Waiting for confirmation" if waiting else "Still open")
        )
    if lines:
        return types.Content(
            role="model",
            parts=[types.Part.from_text(text="\n\n" + "\n".join(dict.fromkeys(lines)))],
        )
    return None


def draft_only(context: Any, primary_action: str) -> bool:
    plan = current_plan(context)
    return str(primary_action or "").strip().lower() == "save_draft" or bool(
        plan and plan.get("constraints", {}).get("draft_only")
    )


def archive_matches(
    plan: dict[str, Any], offer: Any, ordinals: list[int] | None, query: str
) -> bool:
    """An exact selection cannot turn into a search, another page or another account."""
    selected = plan.get("archive_ordinals", [])
    if not selected and not ordinals:
        return "shown" not in plan
    shown = plan.get("shown", [])
    return (
        not query.strip()
        and bool(selected)
        and selected == ordinals
        and all(
            type(i) is int
            and 1 <= i <= len(shown)
            and bool(shown[i - 1])
            and shown[i - 1] == mail_source(offer, i)
            for i in selected
        )
    )


def reply_limit(context: Any) -> int:
    """Multiple decisions require multiple owner-requested outcomes in this turn."""
    plan = current_plan(context)
    if not plan:
        return 50
    return max(1, sum(1 for s in plan["steps"] if s["kind"] == "respond"))


def asked_ordinal(context: Any) -> int:
    """The position the owner named for this reply, or 0."""
    return int((current_plan(context) or {}).get("ordinal") or 0)


def reply_matches(context: Any, offer: Any, ordinal: int) -> bool:
    plan = current_plan(context) or {}
    if plan.get("ordinal") and plan["ordinal"] != ordinal:
        return False
    shown = plan.get("shown")
    return shown is None or (
        1 <= ordinal <= len(shown)
        and bool(shown[ordinal - 1])
        and shown[ordinal - 1] == mail_source(offer, ordinal)
    )
