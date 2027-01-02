"""Short-lived action proposals kept in the owner's own sealed log.

The hub keeps a Calendar or Gmail change it prepared in a database table until the
owner confirms it. An agent in the owner's own cloud has no hub table and must not
borrow one, so it keeps the same hand-off in its own commit log (the log
``pod_memory_service._resolve_log`` returns, sealed under the owner's key):

* ``pod_action_proposal_v1`` records one prepared change: who it belongs to, what
  kind it is (``calendar``, ``gmail_mailbox``, ``drive``), its payload and its expiry;
* ``pod_action_proposal_settled_v1`` records each later status: ``executing`` when the
  owner's confirmation claims it, then ``executed``, ``failed`` (which includes an
  outcome nobody can know) or ``expired`` (claimed, then never sent to the provider).

A claim is a compare-and-set against the log head it read, so two confirmations of
one proposal cannot both run: the second sees ``executing`` and gets nothing. An
expired, settled, foreign or unknown proposal is simply unavailable. Nothing here
calls a provider and nothing here logs a payload.
"""

from __future__ import annotations

import copy
import hashlib
import logging
import os
import secrets
import time
from collections.abc import Awaitable, Iterable
from contextlib import contextmanager
from contextvars import ContextVar
from typing import Any, Callable, Iterator, Literal, NotRequired, Optional, TypedDict

from hushh_mcp.services import pod_fold_checkpoint
from hushh_mcp.services.pod_log_fold import FoldStillRunning, fold_kinds

logger = logging.getLogger(__name__)

RECORD_KIND = "pod_action_proposal_v1"
SETTLED_KIND = "pod_action_proposal_settled_v1"
KINDS = frozenset({"calendar", "gmail_mailbox", "drive", "sandbox_note", "chat_task"})
PREFIXES = {
    "calendar": "gcal_",
    "gmail_mailbox": "gmod_",
    "drive": "gdrv_",
    "sandbox_note": "gsbx_",
    "chat_task": "gchat_",
}
STATUS_PENDING = "pending"
STATUS_EXECUTING = "executing"
STATUS_EXPIRED = "expired"
STATUS_UNCERTAIN = "uncertain"
TERMINAL = frozenset({"executed", "failed", STATUS_EXPIRED, STATUS_UNCERTAIN})


def _open_send(state: dict[str, dict[str, Any]], owner: str, binding: str) -> dict | None:
    """Find unresolved dispatch even when browser storage is gone."""
    for entry in reversed(state.values()):
        if entry["status"] not in (STATUS_EXECUTING, STATUS_UNCERTAIN):
            continue
        saved: dict[str, Any] = entry["proposal"]
        payload = saved.get("payload") or {}
        if (
            saved.get("ownerId") == owner
            and saved.get("kind") == "gmail_mailbox"
            and payload.get("action") == "send_email"
            and payload.get("review_hash") == binding
        ):
            return saved
    return None


def _draft_key(proposal: dict[str, Any]) -> str:
    """The one draft a send belongs to. The card and a typed confirmation share it."""
    return str((proposal.get("payload") or {}).get("draft_key") or proposal["proposalId"])


def draft_message_id(draft_key: str) -> str:
    """One Message-ID for every copy of a draft, so a lost answer can be checked in Sent."""
    return f"<{hashlib.sha256(draft_key.encode()).hexdigest()[:32]}@mail.hussh.si>"


DraftOutcome = Literal["sent", "outcome_unknown", "scheduled"]


def _draft_outcome(
    state: dict[str, dict[str, Any]], owner: str, key: str, now_ms: int
) -> DraftOutcome | None:
    """Whether any send of this draft reached Gmail, may have, or waits for its chosen time.

    Failed, expired and cancelled ones did not, so they leave the draft free.
    """
    found: DraftOutcome | None = None
    for entry in state.values():
        saved: dict[str, Any] = entry["proposal"]
        if (
            saved.get("ownerId") != owner
            or saved.get("kind") != "gmail_mailbox"
            or (saved.get("payload") or {}).get("action") not in {"send_email", "send_draft"}
            or _draft_key(saved) != key
        ):
            continue
        if entry["status"] == "executed":
            return "sent"
        if entry["status"] in (STATUS_EXECUTING, STATUS_UNCERTAIN):
            found = "outcome_unknown"
        elif (
            found is None
            and entry["status"] == STATUS_PENDING
            and saved["payload"].get("scheduled_for")
            and int(saved.get("expiresAtMs") or 0) > now_ms
        ):
            found = "scheduled"
    return found


def _copy_is_scheduled(
    state: dict[str, dict[str, Any]], owner: str, payload: dict[str, Any], now_ms: int
) -> bool:
    """Whether the very same email already waits for its time, written in another window or again."""

    def same(saved: dict[str, Any]) -> bool:
        # The review hash covers mailbox, conversation and contents. The default mailbox has none.
        keys = ("review_hash",) if payload.get("review_hash") else ("draft", "google_sub", "source")
        return all(saved.get(key) == payload.get(key) for key in keys)

    return any(
        entry["status"] == STATUS_PENDING
        and entry["proposal"].get("ownerId") == owner
        and entry["proposal"].get("kind") == "gmail_mailbox"
        and int(entry["proposal"].get("expiresAtMs") or 0) > now_ms
        and entry["proposal"]["payload"].get("scheduled_for")
        and same(entry["proposal"]["payload"])
        for entry in state.values()
    )


DEFAULT_TTL_S = 600
_ATTEMPTS = 3
_RECEIPT_WAIT_SECONDS = 4.0
_CHECKPOINT_MAX_BYTES = 8 * 1024 * 1024


class EmailSendStatus(TypedDict):
    proposalId: str
    kind: Literal["gmail_mailbox"]
    source: NotRequired[str]
    review_hash: NotRequired[str]
    state: Literal["prepared", "sent", "expired", "outcome_unknown", "scheduled"]


_PROPOSAL_RECORD_KINDS = frozenset({RECORD_KIND, SETTLED_KIND})


def _fold_proposals(
    hushh_id: str,
) -> Callable[[dict[str, dict[str, Any]], Any], dict[str, dict[str, Any]]]:
    """Reducer: fold proposal and settlement records, oldest first, into state.

    Returns a new mapping and never mutates ``base`` or its entries, because a
    folded value is shared by every later reader (``pod_log_fold`` contract).
    """

    def reduce(base: dict[str, dict[str, Any]], records: Any) -> dict[str, dict[str, Any]]:
        state = dict(base)
        for record in records:
            kind = str((record or {}).get("kind") or "")
            payload = (record or {}).get("payload") or {}
            if kind not in _PROPOSAL_RECORD_KINDS or not isinstance(payload, dict):
                continue
            if str(payload.get("hushh_id") or "") != hushh_id:
                continue
            proposal_id = str(payload.get("proposalId") or "")
            if kind == RECORD_KIND:
                if proposal_id and proposal_id not in state:
                    state[proposal_id] = {"proposal": payload, "status": STATUS_PENDING}
                continue
            if proposal_id not in state:
                continue
            entry = dict(state[proposal_id])
            # A later transport failure cannot overwrite a reconciled provider receipt.
            if (
                entry.get("status") == "executed"
                and proposal_id.startswith("gmod_")
                and entry.get("receipt")
            ):
                continue
            entry["status"] = str(payload.get("status") or "")
            if payload.get("status") == "executed" and payload.get("checkpoint_occurrence"):
                entry["checkpoint_occurrence"] = payload["checkpoint_occurrence"]
            if isinstance(payload.get("calendar_reply"), dict):
                entry["calendar_reply"] = payload["calendar_reply"]
            if payload.get("status") == "executed" and isinstance(
                payload.get("calendar_event_id"), str
            ):
                entry["calendar_booking"] = {
                    "event_id": payload["calendar_event_id"],
                    "at_ms": payload.get("atMs"),
                    "sequence": record["seq"],
                }
            if payload.get("status") == "executed" and isinstance(payload.get("receipt"), dict):
                entry["receipt"] = payload["receipt"]
            if isinstance(payload.get("changed_threads"), list):
                entry["changed_threads"] = payload["changed_threads"]
            state[proposal_id] = entry
        return state

    return reduce


def _encode_checkpoint(state: dict[str, dict[str, Any]]) -> list[dict[str, Any]]:
    # A list, because sealing sorts object keys and the newest cancellation wins by order.
    return list(state.values())


def _decode_checkpoint(saved: Any, hushh_id: str) -> dict[str, dict[str, Any]]:
    if not isinstance(saved, list):
        raise ValueError("state")
    state: dict[str, dict[str, Any]] = {}
    for entry in saved:
        proposal = entry.get("proposal") if isinstance(entry, dict) else None
        proposal_id = proposal.get("proposalId") if isinstance(proposal, dict) else None
        if (
            not isinstance(proposal_id, str)
            or not proposal_id
            or proposal_id in state
            or not isinstance(proposal, dict)
            or proposal.get("hushh_id") != hushh_id
            or not isinstance(entry.get("status"), str)
        ):
            raise ValueError("state")
        state[proposal_id] = entry
    return state


class DraftAlreadyHandled(RuntimeError):
    """This draft went out, may have, or is scheduled, under another proposal."""

    def __init__(self, outcome: DraftOutcome) -> None:
        super().__init__(outcome)
        self.outcome = outcome


class ProposalStoreUnavailable(RuntimeError):
    """This agent has no durable log to keep a proposal in."""


def kind_of(proposal_id: str) -> Optional[str]:
    """The proposal kind its id names, or None for an id this store never minted."""
    for kind, prefix in PREFIXES.items():
        if isinstance(proposal_id, str) and proposal_id.startswith(prefix):
            return kind
    return None


class PodActionProposalStore:
    """Issue, claim and settle proposals in the owner's own log."""

    def __init__(
        self,
        *,
        log_resolver: Optional[Callable[[], Any]] = None,
        clock: Callable[[], float] = time.time,
        hushh_id: Optional[str] = None,
        verified_history: Callable[[], Awaitable[tuple[list[dict], int]]] | None = None,
    ) -> None:
        self._verified_history = verified_history
        self._log_resolver = log_resolver
        self._clock = clock
        self._explicit_hushh_id = (hushh_id or "").strip() or None

    def _log(self) -> Any:
        if self._log_resolver is not None:
            log = self._log_resolver()
        else:
            from hushh_mcp.services.pod_memory_service import _resolve_log  # noqa: PLC0415

            log = _resolve_log()
        if log is None:
            raise ProposalStoreUnavailable("this agent has no durable log for proposals")
        return log

    def _hushh_id(self) -> str:
        return self._explicit_hushh_id or (os.environ.get("HUSSH_ID") or "").strip()

    async def prepare(self) -> None:
        """Save the starting point, so the first Send reads only newer records."""
        await self._snapshot(self._log())

    async def _snapshot(
        self, log: Any, *, wait_seconds: Optional[float] = None
    ) -> tuple[dict[str, dict[str, Any]], int]:
        """(proposal id -> {payload, status}, log head seq) for this agent's owner.

        The value is shared with later callers until a newer record changes it:
        treat it as read-only and copy anything handed out of this store.
        """
        hushh_id = self._hushh_id()
        if self._verified_history is not None:
            # The global head, not the last proposal, fences concurrent claims.
            records, last_seq = await self._verified_history()
            return _fold_proposals(hushh_id)({}, records or []), last_seq
        # Status polls and claims read only records added since the last call
        # instead of decrypting the whole history each time. The returned head
        # is the global log head, so append(expected_seq=...) still fences. Every
        # request opens its own log, so the sealed checkpoint is what makes that true.
        state: dict[str, dict[str, Any]]
        state, head_seq = await fold_kinds(
            log,
            kinds=_PROPOSAL_RECORD_KINDS,
            key=("pod_action_proposals", hushh_id),
            initial={},
            reducer=_fold_proposals(hushh_id),
            checkpoint=pod_fold_checkpoint.FoldCheckpoint(
                log,
                key=pod_fold_checkpoint.ACTION_PROPOSALS_KEY,
                owner=getattr(log, "_owner_id", "") or "",
                hushh_id=hushh_id,
                max_bytes=_CHECKPOINT_MAX_BYTES,
                decode=lambda saved, _cursor: _decode_checkpoint(saved, hushh_id),
            ),
            encode=_encode_checkpoint,
            wait_seconds=wait_seconds,
        )
        return state, head_seq

    async def issue(
        self, *, kind: str, owner_id: str, payload: dict[str, Any], ttl_s: int = DEFAULT_TTL_S
    ) -> dict[str, Any]:
        """Record one prepared change; returns its id and expiry (epoch milliseconds)."""
        if kind not in KINDS or not owner_id or not isinstance(payload, dict):
            raise ValueError("a proposal needs a known kind, an owner and a payload")
        log = self._log()
        if (
            kind == "gmail_mailbox"
            and payload.get("action") == "send_email"
            and payload.get("review_hash")
        ):
            state, _ = await self._snapshot(log)
            previous = _open_send(state, owner_id, payload["review_hash"])
            if previous:
                return {
                    "proposal_id": previous["proposalId"],
                    "expires_at_ms": previous["expiresAtMs"],
                    "unresolved": True,
                }
        proposal_id = f"{PREFIXES[kind]}{secrets.token_urlsafe(24)}"
        expires_at_ms = int(self._clock() * 1000) + max(1, int(ttl_s)) * 1000
        await log.append(
            RECORD_KIND,
            {
                "hushh_id": self._hushh_id(),
                "proposalId": proposal_id,
                "kind": kind,
                "ownerId": owner_id,
                "expiresAtMs": expires_at_ms,
                "payload": payload,
            },
        )
        return {"proposal_id": proposal_id, "expires_at_ms": expires_at_ms}

    async def draft_outcome(self, *, owner_id: str, draft_key: str) -> DraftOutcome | None:
        """What already happened to this draft, whichever path sent or scheduled it."""
        state, _ = await self._snapshot(self._log())
        return _draft_outcome(state, owner_id, draft_key, int(self._clock() * 1000))

    async def scheduled_draft(
        self, *, owner_id: str, google_sub: str, draft_id: str, message_id: str, digest: str
    ) -> tuple[str, int, bool] | None:
        """The approval and time under which this Gmail draft waits, and whether it changed since.

        A changed draft is refused at its time, so an approval of the draft as it is now comes first.
        """
        changed: tuple[str, int, bool] | None = None
        state, _ = await self._snapshot(self._log())
        now_ms = int(self._clock() * 1000)
        for entry in state.values():
            saved = entry["proposal"]
            payload = saved.get("payload") or {}
            if (
                entry["status"] == STATUS_PENDING
                and saved.get("ownerId") == owner_id
                and saved.get("kind") == "gmail_mailbox"
                and payload.get("scheduled_for")
                and payload.get("google_sub") == google_sub
                and (payload.get("saved") or {}).get("draft_id") == draft_id
                and int(saved.get("expiresAtMs") or 0) > now_ms
            ):
                key, due, bound = _draft_key(saved), int(payload["scheduled_for"]), payload["saved"]
                if bound.get("message_id") == message_id or digest in (bound.get("tried") or ()):
                    return key, due, False
                changed = key, due, True
        return changed

    async def carried_out(self, *, owner_id: str, proposal_ids: Iterable[str]) -> frozenset[str]:
        """Which of these prepared changes this owner went through with.

        The app sends an email under a new proposal that names the draft it came from, so a
        draft counts as sent when any send of it did. A reply names the email it answers.
        """
        from hushh_mcp.one_adk.action_lifecycle import reply_ref  # noqa: PLC0415

        state, _ = await self._snapshot(self._log())
        now_ms = int(self._clock() * 1000)
        replied = {
            reply_ref(str(source))
            for held in state.values()
            if owner_id
            and held["status"] == "executed"
            and held["proposal"].get("ownerId") == owner_id
            and (payload := held["proposal"].get("payload") or {}).get("action") == "send_email"
            and (source := payload.get("source_mail_ref"))
        }
        return frozenset(replied.intersection(proposal_ids)) | frozenset(
            proposal_id
            for proposal_id in proposal_ids
            if (held := state.get(proposal_id)) is not None
            and owner_id
            and held["proposal"].get("ownerId") == owner_id
            and (
                held["status"] == "executed"
                or _draft_outcome(state, owner_id, proposal_id, now_ms) == "sent"
            )
        )

    async def chat_draft_key(self, *, owner_id: str, envelope: str) -> str:
        """The live chat draft with exactly these contents, for an app that sends no key."""
        state, _ = await self._snapshot(self._log())
        now = int(self._clock() * 1000)
        for entry in reversed(state.values()):
            saved = entry["proposal"]
            if (
                saved.get("ownerId") == owner_id
                and saved.get("kind") == "gmail_mailbox"
                and (saved.get("payload") or {}).get("envelope_sha256") == envelope
                and int(saved.get("expiresAtMs") or 0) > now
            ):
                return _draft_key(saved)
        return ""

    async def email_send_status(
        self, *, proposal_id: str, owner_id: str
    ) -> Optional[EmailSendStatus]:
        """Read sealed settlement evidence without claiming or dispatching anything."""
        state, _ = await self._snapshot(self._log())
        held = state.get(proposal_id)
        if held is None:
            return None
        proposal = held["proposal"]
        if (
            not owner_id
            or proposal.get("ownerId") != owner_id
            or proposal.get("kind") != "gmail_mailbox"
            or (proposal.get("payload") or {}).get("action") != "send_email"
        ):
            return None
        observed = held["status"]
        now_ms = int(self._clock() * 1000)
        outcome: Literal["prepared", "sent", "expired", "outcome_unknown", "scheduled"]
        if observed == STATUS_PENDING:
            outcome = "expired" if int(proposal.get("expiresAtMs") or 0) <= now_ms else "prepared"
        elif observed == "executed":
            outcome = "sent"
        elif observed == STATUS_EXPIRED:
            outcome = "expired"
        else:
            # Executing may have lost its response; failed includes uncertain dispatch.
            outcome = "outcome_unknown"
        if (
            outcome in ("prepared", "expired")
            and _draft_key(proposal) == proposal_id
            and _draft_outcome(state, owner_id, proposal_id, now_ms) == "scheduled"
        ):
            # A card opened again has only the draft's id, and must not offer to send it twice.
            # One send of that draft keeps its own answer.
            outcome = "scheduled"
        result: EmailSendStatus = {
            "proposalId": proposal_id,
            "kind": "gmail_mailbox",
            "state": outcome,
        }
        binding = proposal["payload"].get("review_hash")
        if binding:
            result["review_hash"] = binding
            receipt = held.get("receipt") or {}
            if (
                outcome == "sent"
                and receipt.get("review_hash") == binding
                and receipt.get("source")
            ):
                result["source"] = receipt["source"]
        return result

    async def unresolved_mail(self, *, proposal_id: str, owner_id: str) -> dict | None:
        """For Sent reconciliation only. Never return a dispatchable claim or body."""
        state, _ = await self._snapshot(self._log())
        entry = state.get(proposal_id)
        if not entry or entry["status"] not in {STATUS_EXECUTING, STATUS_UNCERTAIN, "failed"}:
            return None
        proposal = entry["proposal"]
        payload = proposal.get("payload") or {}
        if (
            not owner_id
            or proposal.get("ownerId") != owner_id
            or proposal.get("kind") != "gmail_mailbox"
            or payload.get("action") != "send_email"
        ):
            return None
        bound = ("mailbox", "google_sub", "credential_id", "thread_id", "review_hash")
        return copy.deepcopy(
            {k: payload.get(k) for k in bound}
            | {"rfc_id": payload.get("rfc_id") or draft_message_id(_draft_key(proposal))}
        )

    async def calendar_reply_status(self, *, proposal_id: str, owner_id: str) -> dict | None:
        state, _ = await self._snapshot(self._log())
        held = state.get(proposal_id)
        if not held:
            return None
        proposal = held["proposal"]
        if (
            not owner_id
            or proposal.get("ownerId") != owner_id
            or proposal.get("kind") != "calendar"
            or not (proposal.get("payload") or {}).get("plan", {}).get("linked_gmail_reply")
        ):
            return None
        receipt = held.get("calendar_reply")
        if receipt is None:
            if held["status"] == STATUS_PENDING:
                state_name = (
                    "expired"
                    if proposal["expiresAtMs"] <= int(self._clock() * 1000)
                    else "prepared"
                )
                return {
                    "proposalId": proposal_id,
                    "kind": "calendar",
                    "calendar": state_name,
                    "gmail": "not_sent",
                }
            return {
                "proposalId": proposal_id,
                "kind": "calendar",
                "calendar": "created" if held["status"] == "executed" else "outcome_unknown",
                "gmail": "outcome_unknown" if held["status"] == STATUS_EXECUTING else "not_sent",
            }
        gmail = receipt["gmail"] if receipt["gmail"] != "dispatching" else "outcome_unknown"
        return {
            "proposalId": proposal_id,
            "kind": "calendar",
            "calendar": "created",
            "eventId": receipt["event_id"],
            "gmail": gmail,
        }

    async def peek(self, *, proposal_id: str, owner_id: str, kind: str) -> Optional[dict]:
        """Inspect a live pending proposal without claiming or mutating its status."""
        state, _ = await self._snapshot(self._log())
        held = state.get(proposal_id)
        if held is None or held["status"] != STATUS_PENDING:
            return None
        proposal = held["proposal"]
        if (
            proposal.get("ownerId") != owner_id
            or proposal.get("kind") != kind
            or int(proposal.get("expiresAtMs") or 0) <= int(self._clock() * 1000)
        ):
            return None
        peeked: dict[str, Any] = copy.deepcopy(proposal.get("payload") or {})
        return peeked

    async def supersede(
        self, *, proposal_id: str, owner_id: str, kind: str, expire: bool = True
    ) -> Optional[str]:
        """Expire a pending proposal the owner has replaced; returns its final status.

        Never touches a proposal that is executing or settled. With ``expire=False``
        it only reports the status.
        """
        from hushh_mcp.services.pod_commit_log import PodLogConflict  # noqa: PLC0415

        log = self._log()
        for _ in range(_ATTEMPTS):
            state, last_seq = await self._snapshot(log)
            held = state.get(proposal_id)
            if held is None:
                return None
            proposal = held["proposal"]
            if proposal.get("ownerId") != owner_id or proposal.get("kind") != kind:
                return None
            if held["status"] != STATUS_PENDING:
                return str(held["status"])
            if not expire:
                if int(proposal.get("expiresAtMs") or 0) <= int(self._clock() * 1000):
                    return STATUS_EXPIRED
                return STATUS_PENDING
            try:
                await log.append(
                    SETTLED_KIND,
                    self._settled(proposal_id, STATUS_EXPIRED),
                    expected_seq=last_seq,
                )
            except PodLogConflict:
                continue
            return STATUS_EXPIRED
        raise ProposalStoreUnavailable("the earlier proposal could not be replaced")

    async def claim(
        self,
        *,
        proposal_id: str,
        owner_id: str,
        kind: str,
        review_hash: str | None = None,
        status: str = STATUS_EXECUTING,
    ) -> Optional[dict]:
        """Move a live pending proposal to ``executing``; its payload, or None.

        ``expired`` instead retires an approval that will never run under this id, in one step.
        Raises ``DraftAlreadyHandled`` when another proposal already sent or scheduled the draft.
        """
        from hushh_mcp.services.pod_commit_log import PodLogConflict  # noqa: PLC0415

        log = self._log()
        for _ in range(_ATTEMPTS):
            state, last_seq = await self._snapshot(log)
            held = state.get(proposal_id)
            if held is None or held["status"] != STATUS_PENDING:
                return None
            proposal = held["proposal"]
            if (
                proposal.get("ownerId") != owner_id
                or proposal.get("kind") != kind
                or (proposal.get("payload") or {}).get("review_hash") != review_hash
                or (
                    review_hash
                    and proposal["payload"].get("action") == "send_email"
                    and _open_send(state, owner_id, review_hash) is not None
                )
                or int(proposal.get("expiresAtMs") or 0) <= int(self._clock() * 1000)
            ):
                return None
            outcome = _draft_outcome(
                state, owner_id, _draft_key(proposal), int(self._clock() * 1000)
            )
            # The scheduled send itself is the one that may still go out.
            if proposal["payload"].get("scheduled_for"):
                outcome = None if outcome == "scheduled" else outcome
            elif (
                outcome is None
                and proposal["payload"].get("action") in {"send_email", "send_draft"}
                and _copy_is_scheduled(
                    state, owner_id, proposal["payload"], int(self._clock() * 1000)
                )
            ):
                outcome = "scheduled"
            if outcome:
                raise DraftAlreadyHandled(outcome)
            try:
                await log.append(
                    SETTLED_KIND,
                    self._settled(proposal_id, status),
                    expected_seq=last_seq,
                )
            except PodLogConflict:
                continue
            claimed: dict[str, Any] = copy.deepcopy(proposal.get("payload") or {})
            return claimed
        return None

    async def save_checkpoint_note(
        self,
        *,
        proposal_id: str,
        owner_id: str,
        occurrence_id: str,
        kind: Literal["sandbox_note", "chat_task"] = "sandbox_note",
    ) -> dict | None:
        """The settlement itself commits the approved note in the owner's journal."""
        from hushh_mcp.services.pod_commit_log import PodLogConflict

        log = self._log()
        for _ in range(_ATTEMPTS):
            state, last_seq = await self._snapshot(log)
            held = state.get(proposal_id)
            if held is None or held["status"] != STATUS_PENDING:
                return None
            proposal = held["proposal"]
            if (
                proposal.get("ownerId") != owner_id
                or kind not in {"sandbox_note", "chat_task"}
                or proposal.get("kind") != kind
                or (
                    kind == "chat_task"
                    and (
                        proposal["payload"].get("binding") != occurrence_id
                        or proposal["payload"].get("scope") != "save_note"
                    )
                )
                or int(proposal.get("expiresAtMs") or 0) <= int(self._clock() * 1000)
            ):
                return None
            try:
                await log.append(
                    SETTLED_KIND,
                    {
                        **self._settled(proposal_id, "executed"),
                        "checkpoint_occurrence": occurrence_id,
                    },
                    expected_seq=last_seq,
                )
            except PodLogConflict:
                continue
            saved: dict[str, Any] = copy.deepcopy(proposal["payload"])
            return saved
        return None

    async def saved_chat_note(
        self, *, owner_id: str, binding: str, proposal_id: str
    ) -> dict | None:
        state, _ = await self._snapshot(self._log())
        entry = state.get(proposal_id)
        if (
            not entry
            or entry.get("checkpoint_occurrence") != binding
            or entry["status"] != "executed"
        ):
            return None
        proposal = entry["proposal"]
        if (
            proposal["kind"] == "chat_task"
            and proposal["ownerId"] == owner_id
            and proposal["payload"]["binding"] == binding
        ):
            # The payload belongs to a fold other readers share; hand out a copy.
            note: dict[str, Any] = copy.deepcopy(proposal["payload"])
            return note
        return None

    async def saved_checkpoint_notes(self, *, owner_id: str, occurrence_id: str) -> list[dict]:
        state, _ = await self._snapshot(self._log())
        return [
            {
                "id": proposal_id,
                "label": held["proposal"]["payload"]["label"],
                "note": held["proposal"]["payload"]["note"],
            }
            for proposal_id, held in state.items()
            if held.get("checkpoint_occurrence") == occurrence_id
            and held["status"] == "executed"
            and held["proposal"].get("kind") == "sandbox_note"
            and held["proposal"].get("ownerId") == owner_id
        ]

    async def last_change(
        self, *, owner_id: str, mailbox: str, action: str, undone_by: str
    ) -> dict[str, dict[str, Any]]:
        """What the latest ``action`` on each conversation changed, unless ``undone_by`` followed it.

        Doing it again to one that already changed moves nothing, so the first one counts. So does
        one Gmail refused. One it did not confirm adds only what may have to go back to the Inbox.
        """
        state, _ = await self._snapshot(self._log())
        latest: dict[str, dict[str, Any]] = {}
        for held in state.values():
            proposal = held["proposal"]
            payload = proposal.get("payload") or {}
            if (
                held["status"] == STATUS_PENDING
                or proposal.get("ownerId") != owner_id
                or proposal.get("kind") != "gmail_mailbox"
                or payload.get("action") not in (action, undone_by)
                or payload.get("mailbox_lineage") != mailbox
            ):
                continue
            # A change from before each conversation was noted only says how all of it ended.
            changed = held.get("changed_threads")
            unsure = held["status"] in (STATUS_EXECUTING, STATUS_UNCERTAIN)
            for item in payload["conversations"]:
                thread = item["thread_id"]
                made = held["status"] == "executed" if changed is None else thread in changed
                if payload["action"] != action:
                    # One that did not go through took nothing back, and may be tried again.
                    if made:
                        latest.pop(thread, None)
                    continue
                if not made and not unsure:
                    continue
                before = latest.get(thread)
                if before is None:
                    latest[thread] = item
                elif item.get("inbox") or item.get("moved"):
                    latest[thread] = item if made else before
                    if not made or isinstance(item.get("moved"), list):
                        # What the earlier one took away is still there, so it goes back as well.
                        inbox = [*(before.get("inbox") or []), *(item.get("inbox") or [])]
                        latest[thread] = {**latest[thread], "inbox": list(dict.fromkeys(inbox))}
        return latest

    async def calendar_cancellations(
        self, *, owner_id: str, account_id: str, account_subject: str
    ) -> list[dict[str, Any]]:
        """Read only the owner's cancellation receipts for the current Google identity.

        A page waits briefly for a first read; ``ProposalStoreUnavailable`` means
        the receipts are not ready and the meetings can be shown without them.
        """
        try:
            state, _ = await self._snapshot(self._log(), wait_seconds=_RECEIPT_WAIT_SECONDS)
        except FoldStillRunning:
            raise ProposalStoreUnavailable("cancellation receipts are still loading") from None
        receipts = {}
        for held in state.values():
            proposal = held["proposal"]
            payload = proposal.get("payload") or {}
            plan = payload.get("plan") or {}
            binding = plan.get("review_connection_binding") or plan.get("connection_binding") or []
            reason = plan.get("cancel_reason")
            if (
                proposal.get("kind") != "calendar"
                or proposal.get("ownerId") != owner_id
                or payload.get("action") != "cancel"
                or held["status"] not in {"executed", STATUS_EXECUTING}
                or plan.get("account_id") != account_id
                or len(binding) < 4
                or binding[3] != account_subject
                or not isinstance(reason, str)
                or not reason
            ):
                continue
            key = (plan["calendar_id"], plan["event_id"])
            receipts[key] = {
                **(plan.get("current_event") or {}),
                "id": key[1],
                "calendar_id": key[0],
                "status": "cancelled",
                "cancel_reason": reason,
                "executed": held["status"] == "executed",
            }
        return copy.deepcopy(list(receipts.values()))

    async def executed_receipt(
        self, *, proposal_id: str, owner_id: str, kind: str
    ) -> Optional[dict[str, Any]]:
        """Return the stored execution receipt for an already-executed proposal of this owner.

        Returns None for unknown, pending/expired, failed/cancelled, executing, wrong-kind,
        or wrong-owner proposals so only genuinely executed owner actions replay idempotently.
        """
        state, _ = await self._snapshot(self._log())
        held = state.get(proposal_id)
        if held is None or held["status"] != "executed":
            return None
        proposal = held["proposal"]
        if proposal.get("ownerId") != owner_id or proposal.get("kind") != kind:
            return None
        stored = held.get("receipt")
        if isinstance(stored, dict):
            return copy.deepcopy(stored)
        payload = proposal.get("payload") or {}
        plan = payload["plan"] if isinstance(payload.get("plan"), dict) else {}
        action = str(payload.get("action") or "create")
        booking_info = held.get("calendar_booking")
        event_id = (
            booking_info.get("event_id")
            if isinstance(booking_info, dict) and isinstance(booking_info.get("event_id"), str)
            else plan.get("event_id")
        )
        event: dict[str, Any] = {
            **({"id": event_id} if event_id else {}),
            **({"title": plan["title"]} if plan.get("title") else {}),
            **({"start": plan["start_at"]} if plan.get("start_at") else {}),
            **({"end": plan["end_at"]} if plan.get("end_at") else {}),
            "status": "cancelled" if action == "cancel" else "confirmed",
        }
        return {
            "action": action,
            "account_id": plan.get("account_id") or "default",
            "calendar_id": plan.get("calendar_id") or "primary",
            "event": event,
        }

    async def settle(
        self,
        *,
        proposal_id: str,
        status: str,
        calendar_event_id: str | None = None,
        receipt: dict[str, Any] | None = None,
        changed_threads: list[str] | None = None,
    ) -> None:
        """Record how it ended. Best effort: a claimed proposal never reruns."""
        if status not in TERMINAL:
            raise ValueError("unknown proposal settlement")
        try:
            settlement = self._settled(proposal_id, status)
            if status == "executed" and calendar_event_id:
                settlement["calendar_event_id"] = calendar_event_id
            if status == "executed" and isinstance(receipt, dict):
                settlement["receipt"] = copy.deepcopy(receipt)
            if changed_threads is not None:
                settlement["changed_threads"] = list(changed_threads)
            await self._log().append(SETTLED_KIND, settlement)
        except Exception as exc:  # noqa: BLE001 - the action's outcome already stands
            logger.warning("pod_action_proposals.settle_failed reason=%s", type(exc).__name__)

    async def recent_calendar_booking(self, *, owner_id: str, conversation_id: str) -> dict | None:
        if not owner_id or not conversation_id:
            return None
        state, _ = await self._snapshot(self._log())
        recent = None
        for held in state.values():
            receipt = held.get("calendar_booking")
            proposal = held["proposal"]
            payload = proposal.get("payload") or {}
            plan = payload.get("plan") or {}
            if (
                not receipt
                or held["status"] != "executed"
                or proposal.get("ownerId") != owner_id
                or proposal.get("kind") != "calendar"
                or payload.get("action") != "create"
                or plan.get("chat_conversation_id") != conversation_id
                or (recent is not None and receipt["sequence"] <= recent["sequence"])
            ):
                continue
            recent = {
                **receipt,
                "account_id": plan.get("account_id"),
                "calendar_id": plan.get("calendar_id"),
                "grant_binding": plan.get("connection_binding"),
            }
        if recent and isinstance(recent["at_ms"], int):
            if 0 <= int(self._clock() * 1000) - recent["at_ms"] <= 300_000:
                return copy.deepcopy(recent)
        return None

    async def record_calendar_reply(
        self,
        *,
        proposal_id: str,
        owner_id: str,
        event_id: str,
        gmail: str,
        message_id: str | None = None,
    ) -> bool:
        """Checkpoint Calendar's receipt before any linked Gmail dispatch."""
        from hushh_mcp.services.pod_commit_log import PodLogConflict

        log = self._log()
        for _ in range(_ATTEMPTS):
            state, last_seq = await self._snapshot(log)
            held = state.get(proposal_id)
            if not held or held["status"] != STATUS_EXECUTING:
                return False
            proposal = held["proposal"]
            previous = held.get("calendar_reply")
            if (
                proposal.get("ownerId") != owner_id
                or proposal.get("kind") != "calendar"
                or not (proposal.get("payload") or {}).get("plan", {}).get("linked_gmail_reply")
                or (gmail == "dispatching" and previous is not None)
                or (
                    gmail != "dispatching"
                    and (
                        gmail not in {"sent", "not_sent", "outcome_unknown"}
                        or not previous
                        or previous.get("gmail") != "dispatching"
                        or previous.get("event_id") != event_id
                    )
                )
            ):
                return False
            receipt = {"event_id": event_id, "gmail": gmail}
            if message_id:
                receipt["message_id"] = message_id
            try:
                await log.append(
                    SETTLED_KIND,
                    {**self._settled(proposal_id, STATUS_EXECUTING), "calendar_reply": receipt},
                    expected_seq=last_seq,
                )
            except PodLogConflict:
                continue
            return True
        return False

    def _settled(self, proposal_id: str, status: str) -> dict[str, Any]:
        return {
            "hushh_id": self._hushh_id(),
            "proposalId": proposal_id,
            "status": status,
            "atMs": int(self._clock() * 1000),
        }


_STORE: Optional[PodActionProposalStore] = None
_SCOPED_STORE: ContextVar[Optional[PodActionProposalStore]] = ContextVar(
    "scoped_pod_action_proposals", default=None
)


@contextmanager
def bind_pod_action_proposals(store: PodActionProposalStore) -> Iterator[PodActionProposalStore]:
    """Bind an explicit Pod commit-log proposal store for the current task/review scope."""
    token = _SCOPED_STORE.set(store)
    try:
        yield store
    finally:
        _SCOPED_STORE.reset(token)


def pod_action_proposals() -> PodActionProposalStore:
    """The active scoped store when bound, else the process-wide in-agent store."""
    scoped = _SCOPED_STORE.get()
    if scoped is not None:
        return scoped
    global _STORE
    if _STORE is None:
        _STORE = PodActionProposalStore()
    return _STORE


__all__ = [
    "KINDS",
    "RECORD_KIND",
    "SETTLED_KIND",
    "DraftAlreadyHandled",
    "PodActionProposalStore",
    "ProposalStoreUnavailable",
    "bind_pod_action_proposals",
    "draft_message_id",
    "kind_of",
    "pod_action_proposals",
]
