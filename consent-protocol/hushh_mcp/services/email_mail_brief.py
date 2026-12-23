"""What an analyzed page of the owner's mail asks of them, counted and laid out.

The analyzer gene and the personal-information classifier decide what each
message asks of the owner. This module decides nothing about meaning: it counts
their findings per category, lays them out as the answer One relays, and builds
a bounded brief a surface can render as cards. No keyword, phrase or pattern
here chooses a category.

The brief carries no message body and no email address. A sender label that is
an address is not a name, and an address inside a subject or a finding is
replaced before the brief leaves this module.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from datetime import date, datetime, timedelta
from datetime import timezone as datetime_timezone
from html import unescape
from typing import Any, Literal
from zoneinfo import ZoneInfo

from pydantic import BaseModel, ConfigDict, Field

AnalysisCategory = Literal[
    "personal_info", "action_items", "meetings", "payments_due", "security_alerts"
]
ANALYSIS_CATEGORIES: tuple[AnalysisCategory, ...] = (
    "personal_info",
    "action_items",
    "meetings",
    "payments_due",
    "security_alerts",
)
FindingState = Literal["active", "completed", "cancelled", "rescheduled", "unclear"]
_SOURCE_REF = r"^mail:(?:[1-9]|[1-4][0-9]|50)$"
_TIME_LIMIT = 40

# How each category reads: "No {none} found", "1 {one} found:", "2 {many} found:"
# and "I couldn't complete the {failed} analysis".
CATEGORY_LABELS: dict[str, tuple[str, str, str, str]] = {
    "personal_info": (
        "personal-information requests",
        "personal-information request",
        "personal-information requests",
        "personal-information request",
    ),
    "action_items": ("action items", "action item", "action items", "action item"),
    "meetings": ("meetings", "meeting finding in Mail", "meeting findings in Mail", "meeting"),
    "payments_due": ("payments due", "payment due", "payments due", "payment"),
    "security_alerts": ("security alerts", "security alert", "security alerts", "security alert"),
}
# Any unbroken run with an @ inside it. Replacing it is privacy normalization,
# never a judgement about what the message means.
_ADDRESS = re.compile(r"\S+@\S+")
_ADDRESS_STAND_IN = "an email address"
_ENCLOSED_ADDRESS = re.compile(r"\(\s*[^()]*@[^()]*\)|<\s*[^<>]*@[^<>]*>|\[\s*[^\[\]]*@[^\[\]]*\]")
_UNCLOSED_TRAILING_PAREN_ADDRESS = re.compile(
    r"\(\s*(?:[^()@]*\b(?:organizer|host|owner|attendee|invitee|from|to|cc|bcc|via|email)\b\s*[:,-]?\s*)?"
    r"[^\s()]+@[^\s()]+(?:\s*[,;:/-]?\s*(?:organizer|host|owner|attendee|invitee))?\s*$",
    re.IGNORECASE,
)
_EMAIL_TOKEN = re.compile(r"[^\s()<>[\],;:\"'`]+@[^\s()<>[\],;:\"'`]+")
_ADDRESS_ROLE_WORDS = frozenset(
    {"organizer", "host", "owner", "attendee", "invitee", "from", "to", "cc", "bcc", "via", "email"}
)
_SPACE_BEFORE_PUNCT = re.compile(r"\s+([.,;:!?])")
_SENDERS_IN_TEXT = 6


class MailAnalysisWireFinding(BaseModel):
    """Flat structured-output wire shape (avoids nested bounded arrays on Vertex)."""

    model_config = ConfigDict(extra="forbid", strict=True)
    category: Literal["action_items", "meetings", "payments_due", "security_alerts"]
    source_ref: str = Field(pattern=_SOURCE_REF)
    # Comma-separated source_refs of later messages in the same thread (e.g. "mail:2,mail:5").
    update_refs_csv: str = Field(default="", max_length=120)
    detail: str = Field(min_length=1, max_length=280)
    state: FindingState
    impact: Literal["critical", "normal", "routine"] = "normal"
    actor: Literal["owner", "participant", "neither"] = "owner"
    due_at: str | None = Field(default=None, max_length=_TIME_LIMIT)
    event_at: str | None = Field(default=None, max_length=_TIME_LIMIT)


class MailAnalysisWireAnswer(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    findings: list[MailAnalysisWireFinding]


class MailAnalysisFinding(BaseModel):
    """One analyzer finding. personal_info comes from the classifier, never here."""

    model_config = ConfigDict(extra="forbid", strict=True)
    category: Literal["action_items", "meetings", "payments_due", "security_alerts"]
    source_ref: str = Field(pattern=_SOURCE_REF)
    # A later message in the same retrieved thread can resolve or cancel an
    # earlier one. The analyzer cites every message it used for that conclusion.
    update_refs: list[str] = Field(default_factory=list, max_length=12)
    detail: str = Field(min_length=1, max_length=280)
    state: FindingState
    impact: Literal["critical", "normal", "routine"] = "normal"
    actor: Literal["owner", "participant", "neither"] = "owner"
    due_at: str | None = Field(default=None, max_length=_TIME_LIMIT)
    event_at: str | None = Field(default=None, max_length=_TIME_LIMIT)


class MailAnalysisAnswer(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    findings: list[MailAnalysisFinding] = Field(default_factory=list, max_length=60)


def normalize_mail_analysis_answer(raw: Any) -> MailAnalysisAnswer:
    """Validate either the flat wire schema or the legacy nested update_refs shape."""
    if isinstance(raw, MailAnalysisAnswer):
        return raw
    if isinstance(raw, MailAnalysisWireAnswer):
        raw = raw.model_dump()
    if isinstance(raw, dict) and isinstance(raw.get("findings"), list):
        converted_findings: list[Any] = []
        for entry in raw["findings"]:
            if (
                isinstance(entry, dict)
                and "update_refs_csv" in entry
                and "update_refs" not in entry
            ):
                item = dict(entry)
                csv_val = item.pop("update_refs_csv")
                if isinstance(csv_val, str):
                    item["update_refs"] = [
                        part.strip() for part in csv_val.split(",") if part.strip()
                    ]
                else:
                    item["update_refs"] = []
                converted_findings.append(item)
            else:
                converted_findings.append(entry)
        raw = {**raw, "findings": converted_findings}
    return MailAnalysisAnswer.model_validate(raw)


class MailBriefItem(BaseModel):
    """One finding as a card: who, what and when. Never a body or an address."""

    model_config = ConfigDict(extra="forbid", strict=True)
    source_ref: str = Field(pattern=_SOURCE_REF)
    category: AnalysisCategory
    sender_name: str | None = Field(default=None, max_length=160)
    subject: str | None = Field(default=None, max_length=320)
    detail: str | None = Field(default=None, max_length=280)
    state: FindingState
    received_at: str | None = Field(default=None, max_length=_TIME_LIMIT)
    due_at: str | None = Field(default=None, max_length=_TIME_LIMIT)
    event_at: str | None = Field(default=None, max_length=_TIME_LIMIT)


class MailBriefSender(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    name: str = Field(min_length=1, max_length=160)
    messages: int = Field(ge=1, le=50)
    unread: int = Field(ge=0, le=50)


class MailBriefCoverage(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    checked: int = Field(ge=0, le=50)
    analyzed: int = Field(ge=0, le=50)
    unreadable: int = Field(ge=0, le=50)
    unnamed_sender_messages: int = Field(ge=0, le=50)
    more_mail_outside_page: bool
    text_shortened: bool


class MailBrief(BaseModel):
    """The owner's mail brief. A failed category is listed, never counted as zero."""

    model_config = ConfigDict(extra="forbid", strict=True)
    schema_version: Literal["mail_brief.v1"] = "mail_brief.v1"
    checked_at: str = Field(min_length=1, max_length=_TIME_LIMIT)
    requested: list[AnalysisCategory] = Field(min_length=1, max_length=5)
    failed: list[AnalysisCategory] = Field(default_factory=list, max_length=5)
    counts_by_category: dict[AnalysisCategory, int]
    items: list[MailBriefItem] = Field(default_factory=list, max_length=60)
    senders: list[MailBriefSender] = Field(default_factory=list, max_length=50)
    coverage: MailBriefCoverage


@dataclass(frozen=True)
class MailAnalysisOutcome:
    """Everything a successful analysis hands back, computed here by code."""

    text: str
    coverage: dict[str, Any]
    items: list[dict[str, Any]]
    cited: list[str]
    brief: dict[str, Any]
    # Where each row now shown came from in the read, so the offer can follow the same order.
    order: list[int]


def _display_name(value: Any) -> str | None:
    """A sender's display name. An address, or a label holding one, is no name."""
    if not isinstance(value, str):
        return None
    name = _plain(value)[:160]
    return None if not name or _LINK.search(name) or _ADDRESS.search(name) else name


def _replace_bare_address(match: re.Match[str]) -> str:
    token = match.group(0)
    stripped = token.rstrip(".,;:!?")
    trailing = token[len(stripped) :]
    if "@" not in stripped or stripped.startswith("@") or stripped.endswith("@"):
        return token
    return f"{_ADDRESS_STAND_IN}{trailing}"


def _scrub_enclosed_address(match: re.Match[str]) -> str:
    raw = match.group(0)
    open_ch, inner, close_ch = raw[0], raw[1:-1], raw[-1]
    if not _EMAIL_TOKEN.search(inner):
        return raw
    remainder = _EMAIL_TOKEN.sub(" ", inner)
    words = re.findall(r"[A-Za-z0-9]+", remainder.lower())
    if not words or all(word in _ADDRESS_ROLE_WORDS for word in words):
        return ""
    scrubbed_inner = " ".join(_EMAIL_TOKEN.sub(_replace_bare_address, inner).split())
    return f"{open_ch}{scrubbed_inner}{close_ch}"


def _without_addresses(value: Any, limit: int) -> str | None:
    if not isinstance(value, str):
        return None
    cleaned = _ENCLOSED_ADDRESS.sub(_scrub_enclosed_address, value)
    cleaned = _UNCLOSED_TRAILING_PAREN_ADDRESS.sub("", cleaned)
    cleaned = _EMAIL_TOKEN.sub(_replace_bare_address, cleaned)
    cleaned = _ADDRESS.sub(_ADDRESS_STAND_IN, cleaned)
    cleaned = _SPACE_BEFORE_PUNCT.sub(r"\1", cleaned)
    cleaned = " ".join(cleaned.split())
    return cleaned[:limit] or None


def _senders(rows: list[dict[str, Any]]) -> tuple[list[dict[str, Any]], int]:
    """Who mailed, newest first, with counts. Rows without a name are counted apart."""
    named: dict[str, dict[str, Any]] = {}
    unnamed = 0
    for row in rows:
        name = _display_name(row.get("sender"))
        if name is None:
            unnamed += 1
            continue
        entry = named.setdefault(name, {"name": name, "messages": 0, "unread": 0})
        entry["messages"] += 1
        entry["unread"] += int(row.get("unread") is True)
    return list(named.values()), unnamed


def _sender_line(senders: list[dict[str, Any]], unnamed: int) -> str | None:
    if not senders:
        return None
    names = [
        sender["name"] + (f" ({sender['messages']})" if sender["messages"] > 1 else "")
        for sender in senders[:_SENDERS_IN_TEXT]
    ]
    if unnamed or len(senders) > _SENDERS_IN_TEXT:
        names.append("others")
    listing = names[0] if len(names) == 1 else ", ".join(names[:-1]) + " and " + names[-1]
    return f"Mail in this page came from {listing}."


_LINK = re.compile(r"(?:[a-z][a-z0-9+.-]*://|www\.)\S+", re.IGNORECASE)
# With the word before it, so "Pay at https://x by Friday" reads "Pay by Friday".
_LINK_PHRASE = re.compile(
    rf"(?:\s+(?:at|via|using|through|on|to|from))?\s*\(?{_LINK.pattern}", re.I
)
_CODE = re.compile(r"&(?=#?\w+;)")
_MARKDOWN = str.maketrans({"[": "(", "]": ")", "<": "", ">": "", "*": "", "`": "", "\\": ""})


def _plain(text: str) -> str:
    """Mail text without Markdown. The app decodes codes like "&colon;", so decode them here first."""
    text = text[:2_000]
    while (decoded := unescape(text).translate(_MARKDOWN)) != text:
        text = decoded
    return " ".join(text.split())


def _mail_text(value: Any, limit: int) -> str | None:
    """Mail text as words only: a sender must not be able to put a link into One's own answer.

    The link is left out; the email it came in is one tap away. Links are looked for last,
    because removing an address or a space can join one up.
    """
    if not isinstance(value, str):
        return None
    words = _without_addresses(_plain(value), 2_000) or ""
    return _CODE.sub("& ", _LINK_PHRASE.sub("", words))[:limit].strip().rstrip(" :-") or None


_ITEM_LABELS: dict[AnalysisCategory, str] = {
    "action_items": "Action item",
    "personal_info": "Request for your details",
    "payments_due": "Payment due",
    "security_alerts": "Security notice",
    "meetings": "Meeting in Mail",
}
_CLOSED_STATES = frozenset({"completed", "cancelled"})
_NO_DATE = datetime.max.replace(tzinfo=datetime_timezone.utc)


def _finding_line(finding: dict[str, Any], row: dict[str, Any]) -> str:
    ordinal = finding["source_ref"].split(":")[1]
    sender = _display_name(row.get("sender"))
    subject = _mail_text(row.get("subject"), 120)
    detail = _mail_text(finding.get("detail"), 280) or subject or "Needs attention"
    link = f"[{subject or sender or 'Open email'}](#one-mail-read-{ordinal})"
    source = f"**{sender}** · {link}" if sender else link
    state = finding.get("state")
    state_tag = f" [{state}]" if state in {"completed", "cancelled", "rescheduled"} else ""
    return f"**{_ITEM_LABELS[finding['category']]}** · {source}{state_tag}: {detail}"


_QUERY_DATE_TERM = re.compile(
    r"(?<![\w:])(after|before|newer|older):(\d{4})[/-](\d{1,2})[/-](\d{1,2})(?![\w/-])",
    re.IGNORECASE,
)
_QUERY_NEWER_THAN = re.compile(r"(?<![\w:])newer_than:(\d{1,3})([dwmy])(?![\w])", re.IGNORECASE)
_COMPACT_SENDERS_IN_TEXT = 3


def _format_calendar_date(value: date) -> str:
    return f"{value.strftime('%b')} {value.day}, {value.year}"


def _format_date_span(start: date, end: date) -> str:
    if end <= start:
        return _format_calendar_date(start)
    if start.year == end.year:
        return f"{start.strftime('%b')} {start.day} to {_format_calendar_date(end)}"
    return f"{_format_calendar_date(start)} to {_format_calendar_date(end)}"


def checked_window_label(
    *,
    query: str = "",
    rows: list[dict[str, Any]] | None = None,
    zone: ZoneInfo | None = None,
) -> str | None:
    """Derive a plain, bounded time-window label from the query or inspected rows."""
    cleaned = str(query or "").strip()
    after_date: date | None = None
    before_date: date | None = None
    for match in _QUERY_DATE_TERM.finditer(cleaned):
        op, year, month, day = match.groups()
        try:
            parsed_date = date(int(year), int(month), int(day))
        except ValueError:
            continue
        if op.lower() in {"after", "newer"}:
            after_date = parsed_date
        else:
            before_date = parsed_date
    if after_date and before_date:
        inclusive_end = before_date - timedelta(days=1)
        return _format_date_span(after_date, inclusive_end)
    if after_date:
        return f"since {_format_calendar_date(after_date)}"
    if before_date:
        return f"through {_format_calendar_date(before_date - timedelta(days=1))}"

    rel_match = _QUERY_NEWER_THAN.search(cleaned)
    if rel_match:
        amount = int(rel_match.group(1))
        unit = rel_match.group(2).lower()
        if amount == 1 and unit == "d":
            return "last 24 hours"
        unit_names = {
            "d": ("day", "days"),
            "w": ("week", "weeks"),
            "m": ("month", "months"),
            "y": ("year", "years"),
        }
        singular, plural = unit_names[unit]
        return f"last {amount} {singular if amount == 1 else plural}"

    row_dates: list[date] = []
    for row in rows or ():
        raw_ts = row.get("received_at")
        if not isinstance(raw_ts, str):
            continue
        try:
            moment = datetime.fromisoformat(raw_ts.replace("Z", "+00:00"))
        except ValueError:
            continue
        if moment.tzinfo is not None and zone is not None:
            moment = moment.astimezone(zone)
        row_dates.append(moment.date())
    if row_dates:
        return _format_date_span(min(row_dates), max(row_dates))
    return None


def _compact_quiet_senders(senders: list[dict[str, Any]], unnamed: int) -> str | None:
    if not senders:
        return None
    names = [
        sender["name"] + (f" ({sender['messages']})" if sender["messages"] > 1 else "")
        for sender in senders[:_COMPACT_SENDERS_IN_TEXT]
    ]
    if unnamed or len(senders) > _COMPACT_SENDERS_IN_TEXT:
        names.append("others")
    listing = names[0] if len(names) == 1 else ", ".join(names[:-1]) + " and " + names[-1]
    return f"Checked mail was routine updates or informational messages from {listing}."


def _next_step(findings: list[dict[str, Any]], row: dict[str, Any]) -> str:
    ordinal = findings[0]["source_ref"].split(":")[1]
    label = _display_name(row.get("sender")) or _mail_text(row.get("subject"), 120) or "Email"
    actions = [f"[Draft reply](#one-mail-reply-{ordinal})"]
    if any(finding["category"] in {"action_items", "payments_due"} for finding in findings):
        actions.append(f"[Add to tasks](#one-mail-todo-{ordinal})")
    prefix = f"{ordinal}. **Start first** · " if ordinal == "1" else f"{ordinal}. "
    return f"{prefix}{label}: {' · '.join(actions)}"


def _when(finding: dict[str, Any]) -> datetime:
    value = finding.get("due_at") or (
        finding.get("event_at") if finding["category"] == "meetings" else None
    )
    try:
        moment = datetime.fromisoformat(value) if isinstance(value, str) else _NO_DATE
    except ValueError:
        return _NO_DATE
    return moment if moment.tzinfo else moment.replace(tzinfo=datetime_timezone.utc)


def _priority(item: dict[str, Any]) -> tuple:
    return (
        item["state"] in _CLOSED_STATES,
        _when(item),
        ("critical", "normal", "routine").index(item.get("impact", "normal")),
        ("owner", "participant", "neither").index(item.get("actor", "owner")),
    )


def _answer_text(
    *,
    requested: list[AnalysisCategory],
    failed: list[AnalysisCategory],
    findings: list[dict[str, Any]],
    coverage: dict[str, Any],
    senders: list[dict[str, Any]],
    unnamed: int,
    by_ref: dict[str, dict[str, Any]],
    checked_window: str | None = None,
) -> str:
    """Brief order: Window-scoped lead, Priorities (ranked), Next steps (1st-action framed), quiet compression, then coverage."""
    open_items = sorted(
        (item for item in findings if item.get("state") not in _CLOSED_STATES),
        key=_priority,
    )
    closed = [item for item in findings if item.get("state") in _CLOSED_STATES]
    assessed = int(coverage.get("assessed") or 0)
    scope_phrase = (
        f"across {assessed} emails ({checked_window})"
        if checked_window
        else f"across {assessed} recent emails"
    )
    checked_phrase = (
        f"Checked {assessed} emails ({checked_window})"
        if checked_window
        else f"Checked {assessed} recent emails"
    )
    if open_items:
        noun = "item needs" if len(open_items) == 1 else "items need"
        lead = f"{len(open_items)} {noun} your attention {scope_phrase}."
        if closed:
            closed_noun = "item is" if len(closed) == 1 else "items are"
            lead = f"{lead} {len(closed)} other {closed_noun} already handled."
    elif coverage.get("may_be_partial"):
        lead = f"{checked_phrase}. The check is incomplete."
    else:
        lead = f"Nothing urgent needs your attention {scope_phrase}."
    sections: list[str] = [lead]
    if open_items:
        # One number per email, the same number its links and the saved offer use, so
        # "do the first thing" can only mean the first email shown.
        by_mail: dict[str, list[dict[str, Any]]] = {}
        for item in open_items:
            by_mail.setdefault(item["source_ref"], []).append(item)
        ranked = (
            f"{ref.split(':')[1]}. "
            + "\n   - ".join(_finding_line(item, by_ref.get(ref, {})) for item in items)
            for ref, items in by_mail.items()
        )
        steps = (_next_step(items, by_ref.get(ref, {})) for ref, items in by_mail.items())
        sections.append("\n".join(["**Priorities**", *ranked]))
        sections.append("\n".join(["**Next steps**", *steps]))
    rest: list[str] = []
    if closed:
        rest.append(
            "\n".join(
                [
                    "**Already handled**",
                    *(
                        f"- {_finding_line(item, by_ref.get(item['source_ref'], {}))}"
                        for item in closed
                    ),
                ]
            )
        )
    rest.extend(
        f"Couldn't finish checking {CATEGORY_LABELS[category][3]}."
        for category in requested
        if category in failed
    )
    if findings:
        cited_refs = {
            ref for item in findings for ref in (item["source_ref"], *item.get("update_refs", ()))
        }
        quiet_count = max(0, assessed - len(cited_refs))
        if quiet_count > 0:
            quiet_noun = "email" if quiet_count == 1 else "emails"
            rest.append(
                f"The other {quiet_count} checked {quiet_noun} had no reported findings in these checks."
            )
    else:
        quiet_line = _compact_quiet_senders(senders, unnamed)
        if quiet_line is not None:
            rest.append(quiet_line)
    sections.extend(rest)
    notes: list[str] = []
    if coverage.get("matches_beyond_page") or coverage.get("items_omitted"):
        notes.append(
            "Older mail exists beyond this recent sweep. [Check older mail](#one-mail-older)"
        )
    if coverage.get("may_be_partial") and open_items:
        notes.append("The check is incomplete. Other requests may be missing.")
    if coverage["analysis_unassessable"]:
        notes.append("Some messages had no readable text.")
    if notes:
        sections.append(" ".join(notes))
    return "\n\n".join(sections)


def read_sender_summary(rows: list[dict[str, Any]]) -> str | None:
    """Who wrote the mail read, by display name only, for a partial answer."""
    senders, unnamed = _senders(rows)
    return _sender_line(senders, unnamed)


def _brief_item(finding: dict[str, Any], row: dict[str, Any]) -> MailBriefItem:
    received = row.get("received_at")
    if not isinstance(received, str) or len(received) > _TIME_LIMIT:
        received = None
    return MailBriefItem(
        source_ref=finding["source_ref"],
        category=finding["category"],
        sender_name=_display_name(row.get("sender")),
        subject=_mail_text(row.get("subject"), 320),
        detail=_mail_text(finding["detail"], 280),
        state=finding["state"],
        received_at=received,
        due_at=finding.get("due_at"),
        event_at=finding.get("event_at"),
    )


def _brief(
    *,
    rows: list[dict[str, Any]],
    findings: list[dict[str, Any]],
    requested: list[AnalysisCategory],
    failed: list[AnalysisCategory],
    counts: dict[AnalysisCategory, int],
    senders: list[dict[str, Any]],
    unnamed: int,
    coverage: dict[str, Any],
    checked_at: datetime,
) -> dict[str, Any]:
    by_ref = {row["source_ref"]: row for row in rows}
    brief = MailBrief(
        checked_at=checked_at.astimezone(datetime_timezone.utc).isoformat(),
        requested=list(requested),
        failed=list(failed),
        counts_by_category=counts,
        items=[_brief_item(finding, by_ref.get(finding["source_ref"], {})) for finding in findings],
        senders=[MailBriefSender(**sender) for sender in senders],
        coverage=MailBriefCoverage(
            checked=len(rows),
            analyzed=coverage["assessed"],
            unreadable=coverage["analysis_unassessable"],
            unnamed_sender_messages=unnamed,
            more_mail_outside_page=bool(
                coverage.get("matches_beyond_page") or coverage.get("items_omitted")
            ),
            text_shortened=bool(coverage.get("content_shortened")),
        ),
    )
    return brief.model_dump(mode="json")


def mail_analysis_outcome(
    *,
    rows: list[dict[str, Any]],
    analyzed: int,
    findings: list[dict[str, Any]],
    failed: list[AnalysisCategory],
    requested: list[AnalysisCategory],
    reader_coverage: dict[str, Any] | None,
    plan_source: str,
    checked_at: datetime,
    checked_query: str = "",
    zone: ZoneInfo | None = None,
) -> MailAnalysisOutcome:
    """Count validated findings per category; lay out the answer, rows and brief."""
    counts: dict[AnalysisCategory, int] = {
        category: sum(finding["category"] == category for finding in findings)
        for category in ANALYSIS_CATEGORIES
        if category in requested and category not in failed
    }
    findings = sorted(findings, key=_priority)
    senders, unnamed = _senders(rows)
    # The most urgent email becomes number 1, then the rest as they were read.
    urgent = list(dict.fromkeys(item["source_ref"] for item in findings))
    order = sorted(
        range(len(rows)),
        key=lambda i: urgent.index(ref) if (ref := rows[i]["source_ref"]) in urgent else len(rows),
    )
    renumbered = {rows[index]["source_ref"]: f"mail:{n}" for n, index in enumerate(order, 1)}
    rows = [{**rows[index], "source_ref": f"mail:{n}"} for n, index in enumerate(order, 1)]
    findings = [
        {
            **finding,
            "source_ref": renumbered[finding["source_ref"]],
            "update_refs": [renumbered[ref] for ref in finding["update_refs"]],
        }
        for finding in findings
    ]
    cited = list(
        dict.fromkeys(
            ref for finding in findings for ref in [finding["source_ref"], *finding["update_refs"]]
        )
    )
    coverage = dict(reader_coverage or {})
    # The search window was only covered when nothing was left out. Otherwise name the days read.
    left_out = coverage.get("matches_beyond_page") or coverage.get("items_omitted")
    window_label = checked_window_label(
        query="" if left_out else checked_query, rows=rows, zone=zone
    )
    coverage.update(
        assessed=analyzed,
        analysis_unassessable=len(rows) - analyzed,
        plan_source=plan_source,
        analysis_requested=list(requested),
        analysis_failed=list(failed),
        cited=len(cited),
    )
    reasons = [
        key
        for key in (
            "matches_beyond_page",
            "items_omitted",
            "content_shortened",
            "analysis_unassessable",
            "truncated",
            "may_be_partial",
            "invalid_findings",
            "analysis_timeout",
            "analysis_invalid_output",
            "analysis_denied",
            "analysis_unavailable",
        )
        if coverage.get(key)
    ]
    if failed:
        reasons.append("analysis_failed")
    coverage.update(may_be_partial=bool(reasons), partial_reasons=reasons)
    if window_label:
        coverage["checked_window"] = window_label
    coverage.update({f"findings_{category}": count for category, count in counts.items()})
    by_ref: dict[str, list[dict[str, Any]]] = {}
    for finding in findings:
        by_ref.setdefault(finding["source_ref"], []).append(finding)
    rows_by_ref = {row["source_ref"]: row for row in rows}
    text = _answer_text(
        requested=requested,
        failed=failed,
        findings=findings,
        coverage=coverage,
        senders=senders,
        unnamed=unnamed,
        by_ref=rows_by_ref,
        checked_window=window_label,
    )
    brief = _brief(
        rows=rows,
        findings=findings,
        requested=requested,
        failed=failed,
        counts=counts,
        senders=senders,
        unnamed=unnamed,
        coverage=coverage,
        checked_at=checked_at,
    )
    return MailAnalysisOutcome(
        text=text,
        coverage=coverage,
        items=[{**row, "analysis": by_ref.get(row["source_ref"], [])} for row in rows],
        cited=cited,
        brief=brief,
        order=order,
    )


__all__ = [
    "ANALYSIS_CATEGORIES",
    "AnalysisCategory",
    "CATEGORY_LABELS",
    "MailAnalysisAnswer",
    "MailAnalysisFinding",
    "MailAnalysisOutcome",
    "MailAnalysisWireAnswer",
    "MailAnalysisWireFinding",
    "MailBrief",
    "MailBriefCoverage",
    "MailBriefItem",
    "MailBriefSender",
    "checked_window_label",
    "mail_analysis_outcome",
    "normalize_mail_analysis_answer",
    "read_sender_summary",
]
