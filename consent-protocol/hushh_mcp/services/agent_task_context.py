"""Freshest published browser context for an in-flight agent task.

This module owns session-local state for typed agent actions. Legacy Live-named
imports remain available through a compatibility wrapper; no Live transport calls it. A task's
initial snapshot can become stale after navigation, while browser context
updates are delivered separately from the invocation that is already running.

The observable failure: after a navigation the browser has the new screen while
the goal tools keep reporting the prior screen. A cross-screen journey could
therefore never continue, and each retry re-read the same frozen value instead
of converging on the truth.

This module is the freshness seam for that read. It is deliberately NOT an
authority: execution stays gated by the browser-declared action inventory and
the generated manifest, exactly as before. It only stops the tools reasoning
about a screen the person left several turns ago.

It lives in ``hushh_mcp.services`` because the dependency runs one way:
``api`` may import ``hushh_mcp``, never the reverse. The browser-context
publisher (writer) and action tools (reader) can reach it here.

Scale plane (AGENTS.md, "Postgres now, Redis later"): process-local is correct
today because an in-flight task is pinned to one instance, so there is no
cross-instance reader. If task state later migrates between instances, swap the
dict for the shared session tier behind these same three functions and no caller
changes.
"""

from __future__ import annotations

from collections import OrderedDict
from typing import Any, TypeVar

_V = TypeVar("_V")

# Every per-session store below is bounded. A session that never closes (a
# dropped socket, a crashed tab) used to keep its entries for the life of the
# process. 512 sessions is far above what one owner's private agent runs at
# once; past it the least recently used session (reading or writing a guard
# both count as use) has its guard state forgotten,
# which at worst lets that idle session repeat one action after it resumes.
MAX_TRACKED_SESSIONS = 512


class _SessionLru(OrderedDict[str, _V]):
    """A per-session dict that drops the least recently used session past its limit."""

    def __init__(self, limit: int = MAX_TRACKED_SESSIONS) -> None:
        super().__init__()
        self._limit = limit

    def __setitem__(self, key: str, value: _V) -> None:
        super().__setitem__(key, value)
        self.move_to_end(key)
        while len(self) > self._limit:
            self.popitem(last=False)

    def touch(self, key: str) -> _V | None:
        """Read a session's entry and mark the session as recently used."""
        if key not in self:
            return None
        self.move_to_end(key)
        return super().__getitem__(key)

    def setdefault(self, key: str, default: _V) -> _V:
        if key in self:
            self.move_to_end(key)
            return super().__getitem__(key)
        self[key] = default
        return default


_TASK_CONTEXT_BY_SESSION: _SessionLru[dict[str, Any]] = _SessionLru()


def publish_agent_task_context(session_id: str | None, context: dict[str, Any]) -> None:
    """Record the newest sanitized context for a task."""
    clean_id = str(session_id or "").strip()
    if clean_id and isinstance(context, dict):
        _TASK_CONTEXT_BY_SESSION[clean_id] = context


def read_agent_task_context(session_id: str | None) -> dict[str, Any] | None:
    """Return the newest sanitized context for a task, if published."""
    clean_id = str(session_id or "").strip()
    if not clean_id:
        return None
    return _TASK_CONTEXT_BY_SESSION.touch(clean_id)


def clear_agent_task_context(session_id: str | None) -> None:
    """Drop a task's context when it closes."""
    clean_id = str(session_id or "").strip()
    if clean_id:
        _TASK_CONTEXT_BY_SESSION.pop(clean_id, None)
        _COMPLETED_ACTIONS_BY_SESSION.pop(clean_id, None)
        _FAILED_ACTIONS_BY_SESSION.pop(clean_id, None)
        _UNKNOWN_ACTION_ATTEMPTS_BY_SESSION.pop(clean_id, None)
        _PENDING_SPECIALIST_DIRECTIVES_BY_SESSION.pop(clean_id, None)


# Actions that have already SUCCEEDED in this session, and are therefore not
# worth doing again until the person says something new.
#
# Same freshness problem as the context above, for the same reason: a tool
# reading `tool_context.state` cannot see a settlement that arrived after the
# streaming invocation opened, so `run_app_action` had no way to know the thing
# it was about to park a directive for had just been done.
#
# What that cost, observed live: One shared a location successfully, the
# composer cleared its selection the way it always does after a send, and One
# -- never having learned it succeeded -- tried again. Every retry then found
# an empty composer, settled "nobody is selected yet", and it tried again. A
# hard loop, on an action that had already worked. Removing confirmation is
# what exposed it: the card used to end One's turn, so a repeat was seconds
# apart instead of immediate.
_COMPLETED_ACTIONS_BY_SESSION: _SessionLru[dict[str, str]] = _SessionLru()


def record_completed_action(session_id: str | None, action_id: str, fingerprint: str) -> None:
    """Remember that ``action_id`` succeeded, so an immediate repeat can be refused."""
    clean_id = str(session_id or "").strip()
    clean_action = str(action_id or "").strip()
    if not clean_id or not clean_action:
        return
    _COMPLETED_ACTIONS_BY_SESSION.setdefault(clean_id, {})[clean_action] = str(fingerprint or "")


def read_completed_action(session_id: str | None, action_id: str) -> str | None:
    """Return the fingerprint ``action_id`` last succeeded with, if any."""
    clean_id = str(session_id or "").strip()
    clean_action = str(action_id or "").strip()
    if not clean_id or not clean_action:
        return None
    return (_COMPLETED_ACTIONS_BY_SESSION.touch(clean_id) or {}).get(clean_action)


def clear_completed_actions(session_id: str | None) -> None:
    """Forget what has been done, because the person has asked for something new.

    Called on fresh speech. Saying "share with Sarah" twice on purpose must
    work the second time -- this only ever suppresses One repeating itself
    inside one uninterrupted turn, never a person repeating themselves.
    """
    clean_id = str(session_id or "").strip()
    if clean_id:
        _COMPLETED_ACTIONS_BY_SESSION.pop(clean_id, None)
        _FAILED_ACTIONS_BY_SESSION.pop(clean_id, None)
        _UNKNOWN_ACTION_ATTEMPTS_BY_SESSION.pop(clean_id, None)
        _PENDING_SPECIALIST_DIRECTIVES_BY_SESSION.pop(clean_id, None)


# Actions that have already FAILED in this session, with the reason they gave.
#
# The success store above is only half the guard, and the missing half is the
# one that actually spins. A settlement is recorded only when it succeeds, so a
# failed action leaves no trace at all: `read_completed_action` returns None,
# the already-completed refusal cannot fire, and the relay admits the identical
# call again. Nothing anywhere says "this was just tried and did not work".
#
# Observed live on UAT: sharing with someone whose account has no encryption
# keys settled `failed`, and `location.share_selected` was then re-issued 24
# times in 15 seconds -- roughly twice a second -- against a backend that could
# only ever refuse it. Failure is the case that loops hardest precisely because
# it leaves the person's request unsatisfied, so the model keeps trying to
# satisfy it.
#
# The reason text is kept, not just the fingerprint, so the refusal can hand
# One the actual failure to report instead of a bare "stop". Telling a model to
# stop without giving it anything to say is what makes it try again.
_FAILED_ACTIONS_BY_SESSION: _SessionLru[dict[str, tuple[str, str]]] = _SessionLru()


def record_failed_action(
    session_id: str | None,
    action_id: str,
    fingerprint: str,
    reason: str = "",
) -> None:
    """Remember that ``action_id`` failed, so an immediate identical retry can be refused."""
    clean_id = str(session_id or "").strip()
    clean_action = str(action_id or "").strip()
    if not clean_id or not clean_action:
        return
    _FAILED_ACTIONS_BY_SESSION.setdefault(clean_id, {})[clean_action] = (
        str(fingerprint or ""),
        str(reason or ""),
    )


def read_failed_action(session_id: str | None, action_id: str) -> tuple[str, str] | None:
    """Return ``(fingerprint, reason)`` for ``action_id``'s last failure, if any."""
    clean_id = str(session_id or "").strip()
    clean_action = str(action_id or "").strip()
    if not clean_id or not clean_action:
        return None
    return (_FAILED_ACTIONS_BY_SESSION.touch(clean_id) or {}).get(clean_action)


def clear_failed_action(session_id: str | None, action_id: str) -> None:
    """Drop one action's failure record.

    Called when the same action later succeeds. Without this a success would sit
    behind a stale failure for the rest of the turn: the person fixes whatever
    was wrong, the action works, and the next legitimate call is still refused
    by a record describing a problem that no longer exists.
    """
    clean_id = str(session_id or "").strip()
    clean_action = str(action_id or "").strip()
    if not clean_id or not clean_action:
        return
    session_failures = _FAILED_ACTIONS_BY_SESSION.touch(clean_id)
    if session_failures is not None:
        session_failures.pop(clean_action, None)


# Unknown action ids are a repair-loop guard, not durable analytics. Keep only
# a per-live-session count and clear it as soon as the person starts a new
# request or the socket closes. A repeated unknown id can therefore never
# become a standing refusal for a later, legitimate request.
_UNKNOWN_ACTION_ATTEMPTS_BY_SESSION: _SessionLru[dict[str, int]] = _SessionLru()


def record_unknown_action_attempt(session_id: str | None, action_id: str) -> int:
    """Record one unknown action attempt and return its bounded count."""
    clean_session = str(session_id or "").strip()
    clean_action = str(action_id or "").strip()[:128]
    if not clean_session or not clean_action:
        return 0
    attempts = _UNKNOWN_ACTION_ATTEMPTS_BY_SESSION.setdefault(clean_session, {})
    next_count = min(attempts.get(clean_action, 0) + 1, 2)
    attempts[clean_action] = next_count
    return next_count


def read_unknown_action_attempts(session_id: str | None, action_id: str) -> int:
    """Return the current-session count for an unknown action id."""
    clean_session = str(session_id or "").strip()
    clean_action = str(action_id or "").strip()[:128]
    if not clean_session or not clean_action:
        return 0
    return (_UNKNOWN_ACTION_ATTEMPTS_BY_SESSION.touch(clean_session) or {}).get(clean_action, 0)


# Specialist directives already in front of the person and still unanswered.
#
# Every other guard in this file is keyed on a gateway action id, and that is
# precisely the problem. `payload.actionId` is the admission gate for ALL
# directive governance on both sides -- the relay's issue/dedupe/ledger/GC block
# and the browser's directive lease each sit behind it. A specialist directive
# (`publish_share` and friends) carries `payload.type` and no `actionId`, so it
# passes through both untouched: never issued, never leased, never recorded, and
# unable to settle, because the settlement validator refuses any directive id
# the relay did not issue.
#
# So nothing was escaping a guard here. There was no guard on this path at all,
# and the five that exist could not have caught it however they were tuned.
#
# What it looked like: the specialist proposes a share card, the browser shows
# it and moves the person into chat, One is told "the specialist needs a reply"
# and never learns anything landed. The next utterance runs the same specialist,
# which re-proposes the same grant -- parked under the same fixed state key,
# carrying a freshly random payload id -- and the relay forwards it again. The
# person sees the same sentence twice, in the transcript and in the audio, from
# one cause.
#
# Fingerprinted deliberately WITHOUT the payload's own id: that is regenerated
# per call, so including it would make every repeat look new.
_PENDING_SPECIALIST_DIRECTIVES_BY_SESSION: _SessionLru[set[str]] = _SessionLru()


def specialist_directive_fingerprint(agent_id: str, kind: str, directive_type: str) -> str:
    """Identity of a specialist proposal, stable across repeats."""
    return "|".join(
        (
            str(agent_id or "").strip(),
            str(kind or "").strip(),
            str(directive_type or "").strip(),
        )
    )


def record_pending_specialist_directive(session_id: str | None, fingerprint: str) -> None:
    """Remember that this proposal is already on screen and unanswered."""
    clean_id = str(session_id or "").strip()
    clean_fingerprint = str(fingerprint or "").strip()
    if not clean_id or not clean_fingerprint:
        return
    _PENDING_SPECIALIST_DIRECTIVES_BY_SESSION.setdefault(clean_id, set()).add(clean_fingerprint)


def read_pending_specialist_directive(session_id: str | None, fingerprint: str) -> bool:
    """Whether this exact proposal is already in front of the person."""
    clean_id = str(session_id or "").strip()
    clean_fingerprint = str(fingerprint or "").strip()
    if not clean_id or not clean_fingerprint:
        return False
    return clean_fingerprint in (_PENDING_SPECIALIST_DIRECTIVES_BY_SESSION.touch(clean_id) or set())


def clear_pending_specialist_directives(session_id: str | None) -> None:
    """Forget outstanding proposals, because the person has spoken again.

    A specialist directive can never settle -- the validator refuses any
    directive id the relay did not issue, and these are never issued -- so fresh
    speech is the only signal available that the moment has moved on. It is also
    the right one: someone deliberately asking twice must still get through.
    """
    clean_id = str(session_id or "").strip()
    if clean_id:
        _PENDING_SPECIALIST_DIRECTIVES_BY_SESSION.pop(clean_id, None)


# Stable aliases for callers that have not yet moved to the command-neutral
# task-context API. Active runtime imports use the names above.
publish_live_voice_context = publish_agent_task_context
read_live_voice_context = read_agent_task_context
clear_live_voice_context = clear_agent_task_context
