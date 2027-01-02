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

    model = await context._invocation_context.agent.canonical_model_async(context)
    manifest = ManifestLoader.load(
        str(Path(__file__).resolve().parents[1] / "agents/one/agent.yaml")
    )
    gene = next(item for item in manifest.subagents if item.id == "one_dispatch_intent")
    prior = current_plan(context, prior=True) or {}
    held = prior.get("held_message") or prior
    pending = [item["kind"] for item in held.get("waiting_on", [])][:8]
    value = await run_single_turn(
        build_single_turn_agent(gene, output_schema=Request, model=model),
        prompt_parts=json.dumps(
            {"owner": text, "prior_calendar_requests": pending}, ensure_ascii=False
        ),
        user_id=_binding(context)[0],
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


async def _prepare(context: Any, text: str) -> dict[str, Any]:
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
    # Preserve one unresolved announcement across unrelated reads, without
    # treating it as a dependency of a new task or extending its original TTL.
    held = (prior or {}).get("held_message")
    if prior and prior.get("waiting_on"):
        held = {
            k: prior[k]
            for k in ("waiting_on", "constraints", "shown", "ordinal", "expires_at")
            if k in prior
        }
    if held and held["expires_at"] <= time.time():
        held = None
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
            if (step.kind in _READS and not grounded) or (
                step.kind == "message" and invitation and not separate
            ):
                steps[-1]["implicit"] = True
        # Without proof of independence, an announcement waits for every requested
        # calendar change, even if the calls arrive in reverse order.
        changes = [i for i, s in enumerate(steps, 1) if s["kind"] in _CALENDAR]
        for action in steps:
            if action["kind"] in _MESSAGE and changes:
                action["needs"] = list(dict.fromkeys([*action["needs"], *changes]))
        # Verify the bounded graph again after adding safety edges. A cycle cannot
        # become a forever-waiting message or unlock an earlier provider change.
        remaining = {n: set(s["needs"]) for n, s in enumerate(steps, 1)}
        while remaining:
            ready = {n for n, needs in remaining.items() if not needs}
            if not ready:
                raise ValueError("circular dependency")
            remaining = {n: needs - ready for n, needs in remaining.items() if n not in ready}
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
        if request.from_shown_mail or request.reply_ordinal or request.archive_ordinals:
            plan["shown"] = (
                [mail_source(offer, i) for i in range(1, len(offer.message_ids) + 1)]
                if offer
                else []
            )
        if changes:
            # Even a failed/ambiguous change with no proposal is unresolved.
            plan["waiting_on"] = [{"kind": steps[n - 1]["kind"]} for n in changes]
        if prior and (request.continues_pending_message or prior.get("turn") == turn):
            source = held or prior
            if source.get("waiting_on"):
                # An old receipt cannot prove a newly requested correction. Keep
                # its own slot even if it fails before Calendar opens a card.
                refs = list(source["waiting_on"])
                unresolved = [r["kind"] for r in refs if not r.get("proposal")]
                for change in plan.get("waiting_on", []):
                    if change["kind"] in unresolved:
                        unresolved.remove(change["kind"])
                    else:
                        refs.append(change)
                plan["waiting_on"] = refs if len(refs) <= 8 else [{"kind": "overflow"}]
                held = None
            if (source.get("constraints") or {}).get("draft_only"):
                plan["constraints"]["draft_only"] = True
            if "shown" in source:
                plan["shown"] = source["shown"]
                plan["ordinal"] = source.get("ordinal", 0)
    except Exception as exc:
        logger.info("one.turn_plan outcome=unavailable reason=%s", type(exc).__name__)
        plan = {"steps": [], "constraints": {"draft_only": True}, "unavailable": True}
    if held and not plan.get("waiting_on"):
        plan["held_message"] = held
    # Parallel calls can share a reading. Do not replace a sibling's receipts.
    existing = current_plan(context)
    if existing and existing.get("request") == fingerprint:
        return existing
    plan.update(
        binding=[owner, chat], turn=turn, expires_at=int(time.time()) + 900, request=fingerprint
    )
    write_private(context.state, _SLOT, plan)
    return plan


async def _confirmed(owner: str, refs: list[dict[str, str]]) -> bool:
    from hushh_mcp.agents.calendar.tools import _calendar_service

    try:
        for ref in refs:
            if not ref.get("proposal") or not ref.get("account") or ref.get("replaced_by"):
                return False
            store = _calendar_service(ref["account"]).proposals
            receipt = await store.executed_receipt(user_id=owner, proposal_id=ref["proposal"])
            if (
                not isinstance(receipt, dict)
                or receipt.get("status") != "confirmed"
                or receipt.get("action") != ref["kind"]
                or str(receipt.get("account_id") or "default") != ref["account"]
            ):
                return False
        return bool(refs)
    except Exception:
        return False


def _review_source(plan: dict[str, Any]) -> dict[str, Any]:
    held = plan.get("held_message")
    return held if not plan.get("waiting_on") and isinstance(held, dict) else plan


async def _check_reviews(context: Any, plan: dict[str, Any]) -> tuple[dict[str, Any] | None, bool]:
    """Apply a receipt only to the exact plan and references checked before the await."""
    binding = list(plan["binding"])
    turn, request = plan["turn"], plan.get("request")
    active = bool(plan.get("waiting_on"))
    refs = [dict(ref) for ref in _review_source(plan)["waiting_on"]]
    confirmed = await _confirmed(binding[0], refs)
    latest = current_plan(context)
    if (
        not latest
        or latest["binding"] != binding
        or latest["turn"] != turn
        or latest.get("request") != request
        or bool(latest.get("waiting_on")) != active
        or _review_source(latest).get("waiting_on") != refs
        or _review_source(latest)["expires_at"] <= time.time()
    ):
        return None, False
    return latest, confirmed


def _unfinished(plan: dict[str, Any], kind: str) -> list[dict[str, Any]]:
    return [s for s in plan["steps"] if s["kind"] == kind and s["status"] == "pending"]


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
        prior = current_plan(tool_context, prior=True) or {}
        if not prior.get("waiting_on") and not prior.get("held_message"):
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

    text = "\n".join(current_user_messages(tool_context))
    plan = await _prepare(tool_context, text)
    if kind == "create" and not any(s["kind"] == "create" for s in plan["steps"]):
        # A guest choice can be misread as a message about a prior booking.
        # The observed invitation alone supplies no evidence of a second task.
        inferred = _unfinished(plan, "message")
        if inferred:
            for step in inferred:
                step["implicit"] = True
            # Keep even a failed guest lookup unresolved. A real proposal
            # receipt will replace this placeholder in record_step.
            refs = plan.get("waiting_on") or []
            if not any(ref["kind"] == kind and not ref.get("proposal") for ref in refs):
                if len(refs) >= 8:
                    return _wait()
                plan["waiting_on"] = [*refs, {"kind": kind}]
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
    if kind in _MESSAGE and plan.get("unavailable"):
        # An unavailable reader cannot clear a previous requirement. A lookup
        # alone never activates it. Check only the private receipt on an actual
        # draft/message attempt, without retrying the model or any provider.
        held = _review_source(plan)
        if held.get("waiting_on") and held["expires_at"] > time.time():
            latest, confirmed = await _check_reviews(tool_context, plan)
            if latest is None:
                return _wait()
            held = _review_source(latest)
            if held is not latest:
                latest.pop("held_message", None)
            latest["waiting_on"] = [] if confirmed else held["waiting_on"]
            if not confirmed:
                latest["expires_at"] = min(latest["expires_at"], held["expires_at"])
                if not _needs_message(latest) and len(latest["steps"]) < 8:
                    latest["steps"].append({"kind": kind, "status": "pending", "needs": []})
            write_private(tool_context.state, _SLOT, latest)
            if not confirmed:
                return _wait()
        return {
            "status": "input_required",
            "message": "I couldn't verify what this draft depends on. Please confirm which message to draft.",
        }
    if plan.get("waiting_on") and (
        kind in _MESSAGE or (kind == "context" and _needs_message(plan))
    ):
        latest, confirmed = await _check_reviews(tool_context, plan)
        if latest is None:
            return _wait() if kind in _MESSAGE else None
        plan = latest
        if confirmed:
            settled = {(r["kind"], r["account"], r["proposal"]) for r in plan["waiting_on"]}
            plan = {**plan, "waiting_on": []}
            for step in plan["steps"]:
                if (step["kind"], step.get("account"), step.get("proposal")) in settled:
                    step["status"] = "done"
            write_private(tool_context.state, _SLOT, plan)
        elif kind in _MESSAGE:
            return _wait()
    candidates = _unfinished(plan, kind)
    if kind == "respond" and not candidates and any(s["kind"] == "respond" for s in plan["steps"]):
        return {
            "status": "input_required",
            "message": "This invitation already has a review. Ask before opening another response.",
        }
    if candidates and any(plan["steps"][n - 1]["status"] != "done" for n in candidates[0]["needs"]):
        return _wait()
    if kind in _MESSAGE:
        if any(s["kind"] in _CALENDAR and s["status"] != "done" for s in plan["steps"]):
            return _wait()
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


def link_calendar_replacement(
    context: Any, kind: str, account: str, previous: str, successor: str
) -> None:
    """Only Calendar can attest to an exact same-event replacement in this call."""
    plan = current_plan(context)
    if not plan or not successor or previous == successor:
        return
    for ref in plan.get("waiting_on", []):
        if ref == {"kind": kind, "account": account, "proposal": previous}:
            # Keep the old requirement blocked until the matching review arrives.
            ref["replaced_by"] = successor
            write_private(context.state, _SLOT, plan)
            return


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
    if not kind or not isinstance(result, dict):
        return
    plan = current_plan(context)
    proposal = result.get("proposal_id")
    review = (
        kind in _CALENDAR
        and result.get("status") == "confirmation_required"
        and isinstance(proposal, str)
        and 0 < len(proposal) <= 160
    )
    if not plan:
        # A real Calendar review can arrive even if the step reader supplied
        # no plan. Retain only its opaque locator under the authenticated chat.
        turn = getattr(context, "invocation_id", None)
        if (
            not review
            or not turn
            or getattr(context, "state", {}).get("temp:one_execution_surface") != "typed_chat"
            or not all(binding := _binding(context))
        ):
            return
        plan = {
            "binding": binding,
            "turn": turn,
            "expires_at": int(time.time()) + 900,
            "steps": [],
            "constraints": {"draft_only": True},
            "unavailable": True,
        }
    if review:
        payload = (result.get("directive") or {}).get("payload") or {}
        account = (result.get("plan") or {}).get("account_id") or payload.get("accountId")
        ref = {
            "kind": kind,
            "proposal": result["proposal_id"],
            "account": str(account or "default"),
        }
        if ref in plan.get("waiting_on", []):
            return
    if (
        name == "calendar_invitations"
        and type(result.get("replies_on_card")) is int
        and result["replies_on_card"] > 0
    ):
        for row in _unfinished(plan, "respond")[: result["replies_on_card"]]:
            row["status"] = "review"
        write_private(context.state, _SLOT, plan)
    candidates = _unfinished(plan, kind)
    if not candidates and review:
        # A server-issued change is still a prerequisite if the reader omitted it.
        candidates = [{"kind": kind, "needs": [], "status": "pending"}]
        if len(plan["steps"]) < 8:
            plan["steps"].extend(candidates)
    if not candidates:
        return
    step = candidates[0]
    status = result.get("status")
    if review:
        step.update(ref, status="review")
        plan["waiting_on"] = [
            old
            for old in plan.get("waiting_on", [])
            if not (
                old.get("replaced_by") == proposal
                and old["kind"] == kind
                and old.get("account") == ref["account"]
            )
        ]
        for index, waiting in enumerate(plan.get("waiting_on", [])):
            if waiting["kind"] == kind and not waiting.get("proposal"):
                plan["waiting_on"][index] = ref
                break
        else:
            refs = plan.get("waiting_on", [])
            # Never let a verified prefix stand for a larger set of reviews.
            # Overflow keeps an unresolved dependency until a new request.
            plan["waiting_on"] = [*refs, ref] if len(refs) < 8 else [{"kind": "overflow"}]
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


def _needs_message(plan: dict[str, Any]) -> bool:
    return any(s["kind"] in _MESSAGE and s["status"] == "pending" for s in plan["steps"])


def _visible_message_wait(plan: dict[str, Any]) -> bool:
    return bool(plan.get("waiting_on")) and any(
        s["kind"] in _MESSAGE and s["status"] == "pending" and not s.get("implicit")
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
        waiting = (step["kind"] in _MESSAGE and plan.get("waiting_on")) or any(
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
