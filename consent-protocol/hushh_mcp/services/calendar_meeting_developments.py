"""What one meeting occurrence's notes decided, what moved since the last one, and what is the viewer's to do.

The Calendar agent's ``agent_calendar_meeting_developments`` gene reads the exact occurrence's
authorized notes (and at most two earlier occurrences of the same series) as passages with stable
ids. It proposes a lead decision, cited changes, and follow-ups for the signed-in viewer. Code then
refuses anything that is not really in the notes, using the same evidence rules as the Calendar
agent's ``calendar_evidence_check`` tool: a verbatim quote from the cited passage, the named owner,
the deadline wording and every number must appear in it.

A follow-up is the viewer's only when its passage names them. The viewer's names are verified
facts the caller supplies (the provider's own display name and address for the signed-in account,
and a given name only when no other guest shares it); attendance or a similar name is never enough.
A finding that cannot be cited is omitted, never repaired. The result carries each finding's exact
occurrence, file revision and source passage so it can be traced back.
"""

from __future__ import annotations

import hashlib
import json
import re
import time
from collections import OrderedDict
from collections.abc import Awaitable, Callable
from functools import lru_cache
from pathlib import Path
from typing import Any

from pydantic import BaseModel, ConfigDict, Field

from hushh_mcp.hushh_adk.manifest import ManifestLoader
from hushh_mcp.services.calendar_meeting_evidence import check_items, normalize_text

GENE_ID = "agent_calendar_meeting_developments"
MAX_EARLIER = 2
MAX_KNOWN = 20
# The lead and each change are shown as a one or two line summary.
SUMMARY_MAX_CHARS = 180
# An unchanged occurrence is not read by the model again. Answers live in this process only, are keyed
# by owner and by the exact prompt (names, note passages, tracked obligations), and expire.
_ANSWER_TTL_SECONDS = 30 * 60
_ANSWER_MAX_ENTRIES = 128
_ANSWERS: OrderedDict[str, tuple[float, dict[str, Any]]] = OrderedDict()


class DevelopmentsUnavailable(RuntimeError):
    """The notes could not be read into findings; the files themselves are unaffected."""


class Cited(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    # Parsed leniently: a wordy answer is shortened to its leading sentences by ``concise`` rather than
    # rejected whole, so one long sentence cannot take the other findings with it.
    text: str = Field(min_length=1, max_length=600)
    passage_id: str = Field(min_length=1, max_length=80)
    quote: str = Field(min_length=1, max_length=400)


class ChangeOut(Cited):
    previous_passage_id: str | None = Field(default=None, max_length=80)
    previous_quote: str | None = Field(default=None, max_length=400)


class FollowupOut(Cited):
    owner_quote: str = Field(min_length=1, max_length=200)
    due_quote: str | None = Field(default=None, max_length=200)
    known_ref: str | None = Field(default=None, max_length=120)


class DevelopmentsOut(BaseModel):
    model_config = ConfigDict(extra="forbid")
    lead: Cited | None = None
    changes: list[ChangeOut] = Field(default_factory=list, max_length=5)
    followups: list[FollowupOut] = Field(default_factory=list, max_length=5)


class Occurrence(BaseModel):
    """One occurrence's notes as the server read them, with the exact file they came from."""

    model_config = ConfigDict(extra="forbid")
    date: str
    occurrence_ref: str
    artifact_ref: str
    revision: str | None = None
    passages: list[dict[str, Any]]


Runner = Callable[[str], Awaitable[dict[str, Any]]]


@lru_cache(maxsize=1)
def _gene() -> Any:
    manifest = ManifestLoader.load(str(Path(__file__).parents[1] / "agents/calendar/agent.yaml"))
    return next(child for child in manifest.subagents if child.id == GENE_ID)


def concise(text: str, limit: int = SUMMARY_MAX_CHARS) -> str | None:
    """The text if it fits a short summary, else its leading whole sentences that do; never a cut word.

    A sentence is never trimmed mid-way, so what is shown is still exactly what the model wrote and
    what the evidence check saw. ``None`` when not even the first sentence fits.
    """
    flat = " ".join(text.split())
    if len(flat) <= limit:
        return flat or None
    kept = ""
    for sentence in re.split(r"(?<=[.!?])\s+", flat):
        candidate = f"{kept} {sentence}".strip()
        if len(candidate) > limit:
            break
        kept = candidate
    return kept or None


def viewer_names(
    account_email: str | None, display_name: str | None, other_guests: list[str]
) -> list[str]:
    """The names a note may use for the signed-in viewer, from verified provider facts only.

    The full display name and the account address are the viewer's. A given name alone is
    accepted only when no other guest of the meeting has the same one, so "Sam" never claims
    work for a different Sam.
    """
    names: list[str] = []
    full = " ".join((display_name or "").split())
    if len(full) >= 3:
        names.append(full)
        given = full.split(" ")[0]
        taken = {
            " ".join(other.split()).split(" ")[0].casefold() for other in other_guests if other
        }
        if len(given) >= 3 and given.casefold() not in taken:
            names.append(given)
    if account_email and "@" in account_email:
        names.append(account_email.strip())
    return list(dict.fromkeys(names))


def names_viewer(owner_quote: str, names: list[str]) -> bool:
    """True when a verified name of the viewer stands as a whole word in the quoted words."""
    folded = owner_quote.casefold()
    return any(
        re.search(rf"(?<![\w@.]){re.escape(name.casefold())}(?![\w@])", folded) for name in names
    )


def obligation_ref(owner_id: str, series_ref: str, occurrence_ref: str, passage_id: str) -> str:
    """A stable, owner and series bound name for a follow-up first seen in one passage."""
    raw = "\x1f".join(("obligation", owner_id, series_ref, occurrence_ref, passage_id))
    return hashlib.sha256(raw.encode()).hexdigest()[:24]


def prompt_for(
    names: list[str],
    current: Occurrence,
    earlier: list[Occurrence],
    known: list[dict[str, str]],
) -> str:
    def view(item: Occurrence) -> dict[str, Any]:
        return {
            "date": item.date,
            "passages": [{"passage_id": p["passage_id"], "text": p["text"]} for p in item.passages],
        }

    return json.dumps(
        {
            "viewer": {"names": names},
            "current": view(current),
            "earlier": [view(item) for item in earlier[:MAX_EARLIER]],
            "known_obligations": [
                {"ref": item["ref"], "text": item["text"]} for item in known[:MAX_KNOWN]
            ],
        },
        ensure_ascii=False,
        separators=(",", ":"),
    )


def _reference(item: Occurrence, passage: dict[str, Any]) -> dict[str, Any]:
    return {
        "occurrence_ref": item.occurrence_ref,
        "artifact_ref": item.artifact_ref,
        "revision": item.revision,
        "passage_id": passage["passage_id"],
        "start": passage["start"],
        "end": passage["end"],
        "date": item.date,
    }


def verify(
    out: DevelopmentsOut,
    *,
    owner_id: str,
    series_ref: str,
    names: list[str],
    current: Occurrence,
    earlier: list[Occurrence],
    known: list[dict[str, str]],
) -> dict[str, Any]:
    """Keep only findings the notes support. Each keeps its occurrence, file revision and passage."""
    here = {p["passage_id"]: p for p in current.passages}
    before = {p["passage_id"]: (item, p) for item in earlier for p in item.passages}
    known_refs = {item["ref"] for item in known}

    def checked(kind: str, item: Cited, **extra: Any) -> dict[str, Any] | None:
        result = check_items(
            [
                {
                    "kind": kind,
                    "text": item.text,
                    "passage_id": item.passage_id,
                    "quote": item.quote,
                    **extra,
                }
            ],
            here,
            occurrence=current.occurrence_ref,
        )
        return result["accepted"][0] if result["accepted"] else None

    def shortened(item: Cited) -> Cited | None:
        """The finding with its text cut to leading whole sentences, checked as shown."""
        short = concise(item.text)
        return item.model_copy(update={"text": short}) if short else None

    lead = None
    short_lead = shortened(out.lead) if out.lead else None
    if short_lead and (found := checked("decision", short_lead)):
        lead = {
            "text": found["text"],
            "quote": found["quote"],
            "source": _reference(current, here[short_lead.passage_id]),
        }

    changes = []
    for change in out.changes:
        short_change = shortened(change)
        found = checked("decision", short_change) if short_change else None
        prior = before.get(change.previous_passage_id or "")
        if (
            not found
            or prior is None
            or not change.previous_quote
            or normalize_text(change.previous_quote) not in normalize_text(prior[1]["text"])
        ):
            continue
        changes.append(
            {
                "text": found["text"],
                "quote": found["quote"],
                "source": _reference(current, here[change.passage_id]),
                "earlier": {
                    "quote": change.previous_quote.strip(),
                    "source": _reference(prior[0], prior[1]),
                },
            }
        )

    followups = []
    seen: set[str] = set()
    for item in out.followups:
        found = checked("action_item", item, owner=item.owner_quote, due=item.due_quote)
        if not found or not names_viewer(item.owner_quote, names):
            continue
        if item.known_ref and item.known_ref not in known_refs:
            continue
        ref = item.known_ref or obligation_ref(
            owner_id, series_ref, current.occurrence_ref, item.passage_id
        )
        if ref in seen:
            continue
        seen.add(ref)
        followups.append(
            {
                "ref": ref,
                "known": bool(item.known_ref),
                "text": found["text"],
                "quote": found["quote"],
                "due_wording": found["due"],
                "owner_quote": item.owner_quote.strip(),
                "source": _reference(current, here[item.passage_id]),
            }
        )
    return {"lead": lead, "changes": changes, "followups": followups}


async def _run_gene(prompt: str, *, owner_id: str, operation_id: str) -> dict[str, Any]:
    from hushh_mcp.hushh_adk.cached_single_turn import run_cached_single_turn

    result = await run_cached_single_turn(
        _gene(),
        output_schema=DevelopmentsOut,
        prompt=prompt,
        user_id=owner_id,
        consent_token=f"calendar-developments:{operation_id}",
        timeout_seconds=35.0,
    )
    return result.model_dump() if isinstance(result, BaseModel) else dict(result)


def _answer_key(owner_id: str, prompt: str) -> str:
    return hashlib.sha256(f"{owner_id}\x1f{prompt}".encode()).hexdigest()


def _remembered(owner_id: str, prompt: str) -> DevelopmentsOut | None:
    key = _answer_key(owner_id, prompt)
    held = _ANSWERS.get(key)
    if held is None:
        return None
    stored_at, payload = held
    if time.monotonic() - stored_at > _ANSWER_TTL_SECONDS:
        _ANSWERS.pop(key, None)
        return None
    _ANSWERS.move_to_end(key)
    return DevelopmentsOut.model_validate(payload)


def _remember(owner_id: str, prompt: str, out: DevelopmentsOut) -> None:
    while len(_ANSWERS) >= _ANSWER_MAX_ENTRIES:
        _ANSWERS.popitem(last=False)
    _ANSWERS[_answer_key(owner_id, prompt)] = (time.monotonic(), out.model_dump())


def reset_developments_answers() -> None:
    """Forget every remembered answer, for tests and for a model or manifest change."""
    _ANSWERS.clear()


async def compose_developments(
    *,
    owner_id: str,
    operation_id: str,
    series_ref: str,
    names: list[str],
    current: Occurrence,
    earlier: list[Occurrence],
    known: list[dict[str, str]],
    runner: Runner | None = None,
) -> dict[str, Any]:
    """The verified findings for one occurrence, or ``DevelopmentsUnavailable``."""
    if not current.passages:
        return {"lead": None, "changes": [], "followups": [], "model_ran": False}
    prompt = prompt_for(names, current, earlier, known)
    remembered = _remembered(owner_id, prompt)
    try:
        if remembered is not None:
            out = remembered
        else:
            raw = (
                await runner(prompt)
                if runner
                else await _run_gene(prompt, owner_id=owner_id, operation_id=operation_id)
            )
            out = DevelopmentsOut.model_validate(raw)
            _remember(owner_id, prompt, out)
    except Exception as exc:
        raise DevelopmentsUnavailable("The notes could not be read into findings") from exc
    return {
        **verify(
            out,
            owner_id=owner_id,
            series_ref=series_ref,
            names=names,
            current=current,
            earlier=earlier[:MAX_EARLIER],
            known=known[:MAX_KNOWN],
        ),
        "model_ran": remembered is None,
    }


__all__ = [
    "DevelopmentsUnavailable",
    "concise",
    "reset_developments_answers",
    "Occurrence",
    "compose_developments",
    "names_viewer",
    "obligation_ref",
    "verify",
    "viewer_names",
]
