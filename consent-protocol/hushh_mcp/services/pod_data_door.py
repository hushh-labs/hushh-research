"""The pod data door: how a keyless pod READS an owner's DB-backed specialist.

A per-person pod holds no database credential -- that is the whole point of the
zero-role pod identity, and it is grep-guarded elsewhere. So a DB-backed
specialist (location, first) cannot read the owner's state in-pod; it returns
``runtime_unavailable``. This module is the read half of the fix. The pod does
not gain a credential; it asks the HUB to run one specific read on the owner's
own project and hand back a projection.

Three invariants make the door safe, and each is enforced in code here rather
than asserted in prose:

* **Read-only by construction.** ``POD_DATA_DOOR_READS`` maps a name to a read
  method and no reader here mutates the owner's DOMAIN state -- their location
  shares, mailbox contents, calendar events, or financial records. There is no
  write registry, no write reader, no branch that takes a verb. A pod that wants
  to CHANGE state uses the directive transport instead (it PROPOSES; the browser
  EXECUTES on the owner's session), a different, separately-authorized path. This
  flag can therefore never widen a pod's authority to write.

  The one permitted side effect is INFRASTRUCTURE housekeeping, never domain: an
  OAuth-backed reader (email, calendar) may prompt the hub's connection service to
  refresh a near-expiry access token in its own token cache. That is the hub
  keeping its own credential fresh to perform the read the owner authorized; it
  writes no mailbox, calendar, or financial state, is invisible to the owner's
  data, and grants the pod nothing. Location suppresses even its expiry
  housekeeping via ``read_only=True`` because it can; OAuth token refresh has no
  such suppression and is accepted here as the hub's infra, not a domain write.

* **Fail-closed projection.** Each read is projected through an ALLOWLIST of
  fields to KEEP, never a denylist of fields to drop. A column added to the
  underlying service later -- a new wrapped key, a coordinate, a raw phone --
  is dropped by default because it is not on the keep-list. Security by omission
  is the failure mode an allowlist removes.

* **The wrapped private key never crosses.** ``myRecipientKey`` carries the
  owner's ``encryptedPrivateKeyJwk`` -- their wrapped private key. The pod holds
  no key to open it and no reason to carry it; letting it cross would break Zero
  Knowledge. The projection keeps only the public half.

The broker route authenticates the pod and re-validates the per-turn scope; the
projection is what it returns. Keeping the projection here -- pure, DB-free,
importable without the heavy location service -- is what lets it be tested for
what it drops without a database.
"""

from __future__ import annotations

import asyncio
import logging
import re
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from email.errors import HeaderParseError
from email.headerregistry import Address
from typing import Any, Awaitable, Callable, Literal, Optional
from urllib.parse import quote, unquote

from pydantic import AwareDatetime, BaseModel, ConfigDict, Field, model_validator

from hushh_mcp.services.pod_email_read import EmailReadOptions, read_email_metadata
from hushh_mcp.services.pod_marketplace_read import (
    MarketplaceReadOptions,
    project_marketplace_read,
    read_marketplace_metadata,
)

logger = logging.getLogger(__name__)


_MAX_FREEBUSY_ATTENDEES = 10


def normalize_freebusy_attendee_emails(emails: list[str] | None) -> list[str]:
    """Validate, deduplicate, and bound attendee emails for Google Calendar free/busy."""
    if emails is None:
        return []
    if not isinstance(emails, list):
        raise ValueError("attendee_emails must be a list of email addresses")
    cleaned: list[str] = []
    seen: set[str] = set()
    for item in emails:
        if not isinstance(item, str):
            raise ValueError("each attendee email must be a string")
        candidate = item.strip()
        if not candidate:
            continue
        if len(candidate) > 320 or any(ch.isspace() or not ch.isprintable() for ch in candidate):
            raise ValueError(f"invalid attendee email address: {candidate[:64]}")
        try:
            address = Address(addr_spec=candidate)
        except (ValueError, IndexError, HeaderParseError) as exc:
            raise ValueError(f"invalid attendee email address: {candidate[:64]}") from exc
        if (
            not address.username
            or not address.domain
            or "." not in address.domain
            or address.addr_spec != candidate
        ):
            raise ValueError(f"invalid attendee email address: {candidate[:64]}")
        key = candidate.casefold()
        if key in seen:
            continue
        seen.add(key)
        cleaned.append(candidate)
        if len(cleaned) > _MAX_FREEBUSY_ATTENDEES:
            raise ValueError(f"at most {_MAX_FREEBUSY_ATTENDEES} attendee emails may be checked")
    return cleaned


def _iso_utc(value: datetime) -> str:
    return value.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


async def read_attendee_freebusy(
    service: Any,
    *,
    user_id: str,
    start_at: str,
    end_at: str,
    emails: list[str],
    expected_binding: tuple[str, ...] | None = None,
) -> tuple[list[dict[str, Any]], list[tuple[datetime, datetime]]]:
    """Query free/busy for other attendees without letting private calendars crash the read."""
    from hushh_mcp.services.google_calendar_service import GoogleCalendarService
    from hushh_mcp.services.google_connection_service import GoogleConnectionError

    if not emails:
        return [], []
    binding_kw: dict[str, Any] = (
        {"expected_binding": expected_binding} if expected_binding is not None else {}
    )
    answers: dict[str, dict[str, Any]] = {}
    attendee_fn = getattr(service, "attendee_freebusy", None)
    try:
        if callable(attendee_fn):
            answers = dict(
                await attendee_fn(
                    user_id=user_id,
                    start_at=start_at,
                    end_at=end_at,
                    emails=emails,
                    **binding_kw,
                )
            )
        else:
            raw_fb = await service.freebusy(
                user_id=user_id,
                start_at=start_at,
                end_at=end_at,
                calendar_ids=emails,
                **binding_kw,
            )
            calendars = raw_fb.get("calendars") if isinstance(raw_fb, dict) else {}
            by_name = (
                {str(k).casefold(): v for k, v in calendars.items()}
                if isinstance(calendars, dict)
                else {}
            )
            range_start = datetime.fromisoformat(start_at.replace("Z", "+00:00"))
            range_end = datetime.fromisoformat(end_at.replace("Z", "+00:00"))
            for email in emails:
                entry = by_name.get(email.casefold())
                if not isinstance(entry, dict):
                    answers[email] = {"status": "unknown", "reason": "unavailable", "busy": []}
                    continue
                errors = entry.get("errors")
                if errors:
                    reasons = {
                        str(item.get("reason")) if isinstance(item, dict) else "unknown"
                        for item in (errors if isinstance(errors, list) else [errors])
                    }
                    answers[email] = {
                        "status": "unknown",
                        "reason": "not_shared"
                        if reasons <= {"notFound", "forbidden"}
                        else "unavailable",
                        "busy": [],
                    }
                    continue
                try:
                    busy = GoogleCalendarService._merged_busy_intervals(
                        calendars={email: entry}, range_start=range_start, range_end=range_end
                    )
                    answers[email] = {"status": "known", "reason": None, "busy": busy}
                except GoogleConnectionError:
                    answers[email] = {"status": "unknown", "reason": "unavailable", "busy": []}
    except GoogleConnectionError as exc:
        if exc.status_code in (401, 403, 422):
            raise
        answers = {
            email: {"status": "unknown", "reason": "unavailable", "busy": []} for email in emails
        }

    entries: list[dict[str, Any]] = []
    extra_busy: list[tuple[datetime, datetime]] = []
    for email in emails:
        answer = answers.get(email) or {"status": "unknown", "reason": "unavailable", "busy": []}
        if answer.get("status") == "known":
            busy_tuples = list(answer.get("busy") or [])
            extra_busy.extend(busy_tuples)
            entries.append(
                {
                    "email": email,
                    "status": "calendar_visible",
                    "reason": None,
                    "busy": [
                        {"start": _iso_utc(left), "end": _iso_utc(right)}
                        for left, right in busy_tuples
                    ],
                }
            )
        else:
            entries.append(
                {
                    "email": email,
                    "status": "calendar_private",
                    "reason": str(answer.get("reason") or "not_shared"),
                    "busy": [],
                }
            )
    return entries, extra_busy


class CalendarReadOptions(BaseModel):
    """Bounded calendar reads. No caller-specified account, owner or mutation."""

    model_config = ConfigDict(extra="forbid")
    operation: Literal["events", "availability", "openings"] = "events"
    start_at: AwareDatetime
    end_at: AwareDatetime
    duration_minutes: int | None = Field(default=None, ge=5, le=720)
    limit: int = Field(default=3, ge=1, le=20)
    event_limit: int = Field(default=100, ge=1, le=250)
    all_accounts: bool = False
    query: str | None = Field(default=None, max_length=512)
    attendee_emails: list[str] | None = Field(default=None, max_length=_MAX_FREEBUSY_ATTENDEES)

    @model_validator(mode="after")
    def bounded_window(self) -> "CalendarReadOptions":
        window = self.end_at - self.start_at
        if not timedelta(0) < window <= timedelta(days=31):
            raise ValueError("calendar window must be positive and at most 31 days")
        # A day brief covers today and tomorrow, including a possible DST fallback.
        if self.all_accounts and (
            self.operation != "events"
            or self.query is not None
            or self.event_limit > 100
            or window > timedelta(hours=49)
        ):
            raise ValueError("all-account reads require a bounded day brief")
        if self.operation == "openings" and self.duration_minutes is None:
            raise ValueError("opening duration required")
        if self.operation != "openings" and self.duration_minutes is not None:
            raise ValueError("duration only applies to openings")
        if self.operation != "events" and (self.query is not None or self.event_limit != 100):
            raise ValueError("query and event_limit only apply to events")
        if self.attendee_emails is not None:
            if self.operation == "events":
                raise ValueError("attendee_emails only applies to availability and openings")
            normalized = normalize_freebusy_attendee_emails(self.attendee_emails)
            self.attendee_emails = normalized or None
        return self


# --- Location egress allowlists -------------------------------------------------
# Only these fields may EVER reach a pod through the door. Everything else in the
# service payload -- present today or added tomorrow -- is dropped by omission.

#: A recipient the owner can share with. Masked email/phone are deliberately NOT
#: kept: a location answer never needs them, and a mask is still PII-adjacent.
#: ``publicKeyJwk`` is kept but its VALUE is re-projected (see ``_project_jwk``):
#: a keep-list guards which KEYS cross, not what rides inside a kept dict.
_LOCATION_RECIPIENT_KEEP = (
    "userId",
    "displayName",
    "phoneVerified",
    "keyId",
    "publicKeyJwk",
    "keyAlgorithm",
    "keyRegisteredAt",
    "canReceiveLocation",
)

#: An active or historical share grant. ``latestEnvelopeId`` is dropped: it names
#: ciphertext the pod cannot open and should not enumerate. Masked-phone joins
#: are dropped for the same reason as recipients.
_LOCATION_GRANT_KEEP = (
    "id",
    "ownerUserId",
    "recipientUserId",
    "ownerDisplayName",
    "recipientDisplayName",
    "recipientKeyId",
    "status",
    "consentScope",
    "capabilityScopes",
    "durationHours",
    "durationMode",
    "precision",
    "shareMode",
    "startsAt",
    "taskLabel",
    "expiresAt",
    "createdAt",
    "updatedAt",
    "revokedAt",
    "sourceCircleId",
    "shareKind",
)

#: The owner's own recipient key. ``encryptedPrivateKeyJwk`` -- the wrapped
#: private key -- is the one field whose crossing would break Zero Knowledge, and
#: it is dropped by never appearing here. ``publicKeyJwk`` is re-projected too.
_LOCATION_MY_KEY_KEEP = (
    "keyId",
    "publicKeyJwk",
    "keyAlgorithm",
    "keyRegisteredAt",
)

#: A named circle the owner shares with. Only the display summary is kept; a
#: future ``members`` list (get_circle already returns member keys and verified
#: flags) is dropped by omission rather than riding through a passthrough.
#: Keep this tuple wire-stable with published owner pods: ``open_feed`` checks
#: ``project_feed_projection("location", projection) == projection`` on the pod.
_LOCATION_CIRCLE_KEEP = (
    "id",
    "name",
    "kind",
    "role",
    "memberCount",
    "memberLimit",
    "createdAt",
    "updatedAt",
)

#: An outstanding public share invite the owner created. No key material.
_LOCATION_PUBLIC_INVITE_KEEP = (
    "id",
    "ownerUserId",
    "status",
    "durationHours",
    "expiresAt",
    "createdAt",
    "updatedAt",
    "revokedAt",
    "ownerLabel",
    "locationAvailable",
)

#: An outstanding one-time connection invite link. No bearer URL or secret token.
_LOCATION_CIRCLE_INVITE_KEEP = (
    "id",
    "ownerUserId",
    "status",
    "durationHours",
    "expiresAt",
    "createdAt",
    "updatedAt",
)

#: Someone asking the owner for access. ``requesterMaskedPhone`` is dropped like
#: every other masked-phone join; the display name and message are what the
#: specialist needs to answer "who is requesting access to my location".
_LOCATION_REQUEST_KEEP = (
    "id",
    "ownerUserId",
    "ownerDisplayName",
    "requesterUserId",
    "requesterDisplayName",
    "referredByUserId",
    "status",
    "message",
    "requestedDurationHours",
    "requestedDurationMode",
    "extendsGrantId",
    "requestedAt",
    "resolvedAt",
    "approvedGrantId",
)

#: The ONLY JWK members that may cross to a keyless pod: the public EC (``x``,
#: ``y``) and RSA (``e``, ``n``) parameters plus non-secret metadata. Every
#: private member -- ``d`` (EC/RSA private scalar), ``k`` (symmetric key), and the
#: RSA CRT secrets -- is dropped by never appearing here. A key keep-list is not
#: enough: ``publicKeyJwk`` is a KEPT key, so without this a JWK that ever carried
#: ``d`` (a registration bug, a JWK-confusion) would copy the owner's private
#: scalar straight through -- the exact Zero-Knowledge break the door exists to
#: prevent.
_PUBLIC_JWK_MEMBERS = (
    "kty",
    "crv",
    "x",
    "y",
    "alg",
    "kid",
    "use",
    "key_ops",
    "e",
    "n",
)


def _pick(row: Any, keep: tuple[str, ...]) -> dict[str, Any]:
    """A fresh dict holding only allow-listed keys of ``row`` (fail-closed)."""
    if not isinstance(row, dict):
        return {}
    return {key: row.get(key) for key in keep if key in row}


def _project_jwk(value: Any) -> dict[str, Any] | None:
    """A JWK holding only its public members, or None. Fail-closed at the VALUE
    level: a private member inside a kept ``publicKeyJwk`` is dropped by omission,
    so no key keep-list can accidentally admit a private scalar."""
    if not isinstance(value, dict):
        return None
    return {member: value.get(member) for member in _PUBLIC_JWK_MEMBERS if member in value}


def _project_key_bearing(row: Any, keep: tuple[str, ...]) -> dict[str, Any]:
    """``_pick`` plus a re-projected ``publicKeyJwk`` value, so the nested JWK
    cannot carry a private member through a kept key."""
    out = _pick(row, keep)
    if "publicKeyJwk" in out:
        out["publicKeyJwk"] = _project_jwk(out.get("publicKeyJwk"))
    return out


def project_location_state(raw: dict[str, Any]) -> dict[str, Any]:
    """Project the location specialist's ``list_state`` for pod egress.

    Rebuilds the payload from the keep-lists so no un-enumerated field -- above
    all the owner's wrapped private key -- can ride along. The shape the pod sees
    is a strict subset of what the owner sees, sufficient to answer the full range
    of location questions the hub answers (who can I share with, what is active,
    what circles, what public links, who is requesting access), and nothing more.

    Fail-closed at two levels: which KEYS cross (the keep-lists) and what rides
    inside a kept dict (``_project_jwk`` for key material, per-entry keep-lists for
    circles / invites / requests). A field added to the underlying service later,
    at either level, is dropped by omission.
    """
    empty: dict[str, Any] = {
        "recipients": [],
        "circles": [],
        "myRecipientKey": None,
        "ownerGrants": [],
        "receivedGrants": [],
        "publicInvites": [],
        "circleInvites": [],
        "requests": [],
        "capabilityScopes": [],
    }
    if not isinstance(raw, dict):
        return empty
    my_key = raw.get("myRecipientKey")
    return {
        "recipients": [
            _project_key_bearing(r, _LOCATION_RECIPIENT_KEEP) for r in (raw.get("recipients") or [])
        ],
        "circles": [_pick(c, _LOCATION_CIRCLE_KEEP) for c in (raw.get("circles") or [])],
        "myRecipientKey": _project_key_bearing(my_key, _LOCATION_MY_KEY_KEEP)
        if isinstance(my_key, dict)
        else None,
        "ownerGrants": [_pick(g, _LOCATION_GRANT_KEEP) for g in (raw.get("ownerGrants") or [])],
        "receivedGrants": [
            _pick(g, _LOCATION_GRANT_KEEP) for g in (raw.get("receivedGrants") or [])
        ],
        "publicInvites": [
            _pick(p, _LOCATION_PUBLIC_INVITE_KEEP) for p in (raw.get("publicInvites") or [])
        ],
        "circleInvites": [
            _pick(i, _LOCATION_CIRCLE_INVITE_KEEP) for i in (raw.get("circleInvites") or [])
        ],
        "requests": [_pick(q, _LOCATION_REQUEST_KEEP) for q in (raw.get("requests") or [])],
        # Coerced to plain strings so a future structured entry cannot ride through.
        "capabilityScopes": [
            str(s) for s in (raw.get("capabilityScopes") or []) if isinstance(s, (str, int))
        ],
    }


# --- Email egress allowlist -----------------------------------------------------
# The email door reads a NUDGE summary -- what needs the owner's attention now:
# upcoming meetings and important unread senders -- never message bodies. Only
# display-safe fields cross; every raw address, opaque Gmail resource handle, and
# live join link is dropped by omission, the same fail-closed rule location uses.

#: One inbox nudge (an upcoming meeting or an important unread). Sender DISPLAY
#: name only -- the raw ``sender_email`` is dropped like every masked PII join.
#: ``thread_id`` / ``message_id`` name Gmail resources a keyless pod cannot open
#: and must not enumerate; ``meeting_url`` is a live join CAPABILITY, not display
#: data. All are dropped by never appearing on this keep-list.
_EMAIL_NUDGE_KEEP = (
    "type",
    "title",
    "sender",
    "received_at",
    "starts_at",
)


def project_email_state(raw: dict[str, Any]) -> dict[str, Any]:
    """Project the Gmail nudge summary for pod egress (fail-closed).

    Keeps only ``connected`` (bool), an optional coded ``reason`` (why a read
    could not run: ``not_connected`` / ``needs_reauth``), and display-safe nudge
    fields. Drops the owner's account address, every raw sender address, every
    Gmail resource handle, and any live meeting link. A field added upstream is
    dropped by omission. No message body appears in this read's source, and none
    could cross even if it did: the keep-list admits only the enumerated fields.
    """
    if not isinstance(raw, dict):
        return {"connected": False, "reason": "unavailable", "nudges": []}
    # A successful nudge read carries no explicit flag; presence of the payload
    # means the connection served the read, so default connected=True. The reader
    # sets connected=False + a coded reason for the not-connected / reauth cases.
    reason = raw.get("reason")
    return {
        "connected": bool(raw.get("connected", True)),
        "reason": str(reason) if isinstance(reason, str) and reason else None,
        "nudges": [
            _pick(n, _EMAIL_NUDGE_KEEP) for n in (raw.get("nudges") or []) if isinstance(n, dict)
        ],
    }


def _project_calendar_time(value: Any) -> Optional[dict[str, str]]:
    """An event boundary as Google returns it: ``dateTime`` (timed) or ``date``
    (all-day). Only those two strings survive; the zone name and anything else
    added upstream are dropped by omission."""
    if not isinstance(value, dict):
        return None
    out: dict[str, str] = {}
    for key in ("dateTime", "date"):
        if isinstance(value.get(key), str) and value[key]:
            out[key] = value[key]
    return out or None


def project_calendar_state(raw: dict[str, Any]) -> dict[str, Any]:
    """Project the owner's upcoming events for pod egress (fail-closed).

    Keeps ``connected``, an optional coded ``reason`` (``not_connected`` /
    ``needs_reauth``), the calendar's ``time_zone``, and per event ONLY its title,
    start, end, status and an all-day flag. Drops the event id and etag (resource
    handles), the description (free text that routinely carries dial-ins and
    private notes), the location, every attendee (addresses), the HTML link and
    the updated stamp. A field added upstream is dropped by omission.
    """
    if not isinstance(raw, dict):
        return {"connected": False, "reason": "unavailable", "time_zone": None, "events": []}
    reason = raw.get("reason")
    events: list[dict[str, Any]] = []
    for event in raw.get("events") or []:
        if not isinstance(event, dict):
            continue
        start = _project_calendar_time(event.get("start"))
        end = _project_calendar_time(event.get("end"))
        status = event.get("status")
        events.append(
            {
                "title": str(event.get("title") or "Untitled event"),
                "start": start,
                "end": end,
                "status": str(status) if isinstance(status, str) and status else None,
                "all_day": bool(start and "date" in start and "dateTime" not in start),
            }
        )
    time_zone = raw.get("time_zone")
    return {
        "connected": bool(raw.get("connected", True)),
        "reason": str(reason) if isinstance(reason, str) and reason else None,
        "time_zone": time_zone if isinstance(time_zone, str) and time_zone else None,
        "events": events,
    }


def project_calendar_read(raw: dict[str, Any], options: CalendarReadOptions) -> dict[str, Any]:
    """Project only the selected read, with explicit query coverage."""
    if options.all_accounts:
        from hushh_mcp.services.calendar_event_facts import same_events_once

        # Use participant replies and occurrence keys only inside the hub. No
        # event handles, account labels or attendee details cross the door.
        events = same_events_once(raw.get("events") or [])
        raw = {**raw, "events": events[: options.event_limit]}
    result = project_calendar_state(raw)
    result.update(
        range_start=options.start_at.isoformat(),
        range_end=options.end_at.isoformat(),
        operation=options.operation,
    )
    if options.all_accounts:
        statuses = [
            {"status": account["status"]}
            for account in raw.get("accounts") or []
            if account.get("status") in {"checked", "partial", "unavailable"}
        ]
        truncated = len(events) > options.event_limit or any(
            item["status"] == "partial" for item in statuses
        )
        complete = result["connected"] and raw.get("complete") is True and not truncated
        result.update(
            accounts=statuses,
            complete=complete,
            coverage_complete=complete,
            returned_count=len(result["events"]),
            truncated=truncated,
        )
        return result
    if options.operation == "events":
        result["coverage_complete"] = bool(result["connected"] and raw.get("has_more") is False)
        result["returned_count"] = len(result["events"])
        result["truncated"] = raw.get("has_more") if isinstance(raw.get("has_more"), bool) else None
        return result
    if not result["connected"]:
        return result
    result.pop("events", None)
    if options.operation == "availability":
        calendars = raw.get("calendars")
        primary = calendars.get("primary") if isinstance(calendars, dict) else None
        if (
            not isinstance(primary, dict)
            or primary.get("errors")
            or not isinstance(primary.get("busy"), list)
        ):
            raise ValueError("primary calendar availability unavailable")
        result["busy"] = [
            {"start": item["start"], "end": item["end"]}
            for item in primary["busy"]
            if isinstance(item, dict)
            and isinstance(item.get("start"), str)
            and isinstance(item.get("end"), str)
        ]
        if len(result["busy"]) != len(primary["busy"]):
            raise ValueError("calendar availability malformed")
    else:
        openings = raw.get("openings")
        if not isinstance(openings, list):
            raise ValueError("calendar openings unavailable")
        result["duration_minutes"] = options.duration_minutes
        result["openings"] = [
            {key: item[key] for key in ("start_at", "end_at", "available_until")}
            for item in openings[: options.limit]
            if isinstance(item, dict)
            and all(
                isinstance(item.get(key), str) for key in ("start_at", "end_at", "available_until")
            )
        ]
        if len(result["openings"]) != len(openings[: options.limit]):
            raise ValueError("calendar openings malformed")
    if options.attendee_emails:
        allowed_emails = {email.casefold(): email for email in options.attendee_emails}
        raw_attendees = raw.get("attendee_availability")
        by_email: dict[str, dict[str, Any]] = {}
        if isinstance(raw_attendees, list):
            for entry in raw_attendees:
                if not isinstance(entry, dict) or not isinstance(entry.get("email"), str):
                    continue
                canonical = allowed_emails.get(entry["email"].casefold())
                if canonical is None:
                    continue
                raw_status = entry.get("status")
                status = (
                    "calendar_visible" if raw_status == "calendar_visible" else "calendar_private"
                )
                raw_reason = entry.get("reason")
                reason = (
                    raw_reason
                    if raw_reason in {"not_shared", "unavailable"}
                    else (None if status == "calendar_visible" else "unavailable")
                )
                raw_busy = entry.get("busy") if status == "calendar_visible" else []
                projected_busy = (
                    [
                        {"start": item["start"], "end": item["end"]}
                        for item in raw_busy
                        if isinstance(item, dict)
                        and isinstance(item.get("start"), str)
                        and isinstance(item.get("end"), str)
                    ]
                    if isinstance(raw_busy, list)
                    else []
                )
                by_email[canonical.casefold()] = {
                    "email": canonical,
                    "status": status,
                    "reason": reason,
                    "busy": projected_busy,
                }
        projected_attendees = [
            by_email.get(
                email.casefold(),
                {
                    "email": email,
                    "status": "calendar_private",
                    "reason": "unavailable",
                    "busy": [],
                },
            )
            for email in options.attendee_emails
        ]
        result["attendee_availability"] = projected_attendees
        result["readable_attendees"] = [
            item["email"] for item in projected_attendees if item["status"] == "calendar_visible"
        ]
        result["private_attendees"] = [
            item["email"] for item in projected_attendees if item["status"] != "calendar_visible"
        ]
    return result


@dataclass(frozen=True)
class PodDataDoorRead:
    """One read the door exposes: a name, and the projection its output passes
    through. The reader itself is resolved lazily (below) so this module imports
    without the heavy, DB-bound specialist service -- which is what lets the
    projection be tested for what it drops without a database."""

    name: str
    project: Callable[[dict[str, Any]], dict[str, Any]]


def project_nav_state(raw: dict[str, Any]) -> dict[str, Any]:
    """Consent display metadata only; never grant tokens or encrypted exports."""
    result = {}
    for surface in ("active", "previous"):
        page = raw.get(surface) if isinstance(raw, dict) else None
        if not isinstance(page, dict) or not isinstance(page.get("items"), list):
            raise ValueError("consent center projection unavailable")
        items = []
        for item in page["items"][:10]:
            if not isinstance(item, dict):
                raise ValueError("consent center item unavailable")
            projected = {
                key: item[key]
                for key in (
                    "scope",
                    "scope_description",
                    "counterpart_label",
                    "status",
                    "expires_at",
                    "revoked_at",
                    "resolved_at",
                    "updated_at",
                    "issued_at",
                )
                if isinstance(item.get(key), (str, int))
            }
            # Generic consent display ids can contain the bearer token itself.
            # Only Location's independently typed UUID may support an action card.
            metadata = item.get("metadata")
            if (
                isinstance(metadata, dict)
                and metadata.get("request_source") == "one_location_share_grant"
                and isinstance(metadata.get("grant_id"), str)
            ):
                from uuid import UUID

                try:
                    grant_id = str(UUID(metadata["grant_id"]))
                except ValueError:
                    pass
                else:
                    projected["id"] = f"one_location_grant:{grant_id}"
                    projected["metadata"] = {
                        "request_source": "one_location_share_grant",
                        "grant_id": grant_id,
                    }
            items.append(projected)
        total = page.get("total", len(items))
        if type(total) is not int or total < len(items):
            raise ValueError("consent center count unavailable")
        result[surface] = {"items": items, "total": total}
    return result


def _project_feed_timestamp(value: Any) -> str | None:
    if value is None:
        return None
    if isinstance(value, datetime):
        return value.isoformat()
    if isinstance(value, str):
        cleaned = value.strip()
        return cleaned[:64] if cleaned else None
    raise ValueError("feed timestamp invalid")


def project_feed_state(raw: dict[str, Any]) -> dict[str, Any]:
    """Project bounded Feed display metadata for pod egress (fail-closed)."""
    if not isinstance(raw, dict):
        raise ValueError("feed projection unavailable")
    raw_items = raw.get("items")
    if not isinstance(raw_items, list):
        raise ValueError("feed projection unavailable")
    raw_unread = raw.get("unread_count", 0)
    if type(raw_unread) is not int or raw_unread < 0:
        raise ValueError("feed unread_count unavailable")

    items: list[dict[str, Any]] = []
    for item in raw_items[:25]:
        if not isinstance(item, dict):
            raise ValueError("feed item unavailable")
        projected: dict[str, Any] = {}
        if "id" in item:
            raw_id = item["id"]
            if type(raw_id) is int:
                projected["id"] = raw_id
            elif isinstance(raw_id, str) and 0 < len(raw_id.strip()) <= 64:
                projected["id"] = raw_id.strip()
            else:
                raise ValueError("feed item id invalid")
        for key, limit in (
            ("source_domain", 64),
            ("event_type", 128),
            ("actor_label", 160),
        ):
            if key in item:
                val = item[key]
                if val is None:
                    projected[key] = None
                elif isinstance(val, str):
                    projected[key] = val.strip()[:limit]
                else:
                    raise ValueError(f"feed item {key} invalid")
        if "read" in item:
            if type(item["read"]) is not bool:
                raise ValueError("feed item read invalid")
            projected["read"] = item["read"]
        if "read_at" in item:
            projected["read_at"] = _project_feed_timestamp(item["read_at"])
        if "created_at" in item:
            projected["created_at"] = _project_feed_timestamp(item["created_at"])
        items.append(projected)

    return {"items": items, "unread_count": raw_unread}


def _bounded_str(value: Any, *, limit: int, field: str, allow_none: bool = True) -> str | None:
    if value is None:
        if allow_none:
            return None
        raise ValueError(f"{field} is required")
    if not isinstance(value, str):
        raise ValueError(f"{field} invalid")
    cleaned = " ".join(ch for ch in value.replace("\r", " ").replace("\n", " ").split()).strip()
    cleaned = "".join(ch for ch in cleaned if ch.isprintable())
    return cleaned[:limit]


def _bounded_text(value: Any, *, limit: int, field: str, allow_none: bool = True) -> str | None:
    if value is None:
        if allow_none:
            return None
        raise ValueError(f"{field} is required")
    if not isinstance(value, str):
        raise ValueError(f"{field} invalid")
    cleaned = "".join(ch for ch in value if ch.isprintable() or ch in ("\n", "\t")).strip()
    return cleaned[:limit]


def _bounded_int(
    value: Any, *, field: str, allow_none: bool = False, minimum: int = 0
) -> int | None:
    if value is None:
        if allow_none:
            return None
        raise ValueError(f"{field} is required")
    if type(value) is not int or value < minimum:
        raise ValueError(f"{field} invalid")
    return value


def _bounded_bool(value: Any, *, field: str, default: bool | None = None) -> bool:
    if value is None and default is not None:
        return default
    if type(value) is not bool:
        raise ValueError(f"{field} invalid")
    return value


def _bounded_float(
    value: Any, *, field: str, allow_none: bool = True, minimum: float | None = None
) -> float | None:
    if value is None:
        if allow_none:
            return None
        raise ValueError(f"{field} is required")
    if type(value) not in (int, float):
        raise ValueError(f"{field} invalid")
    num = float(value)
    if minimum is not None and num < minimum:
        raise ValueError(f"{field} invalid")
    return num


def _bounded_str_list(value: Any, *, field: str, max_items: int, item_limit: int) -> list[str]:
    if value is None:
        return []
    if not isinstance(value, list) or len(value) > max_items:
        raise ValueError(f"{field} invalid")
    out: list[str] = []
    for item in value:
        cleaned = _bounded_str(item, limit=item_limit, field=field, allow_none=False)
        if cleaned:
            out.append(cleaned)
    return out


def _safe_display_label(value: Any, *, fallback: str = "Connection", limit: int = 160) -> str:
    """Keep display names clean without leaking raw email addresses or phone numbers."""
    if value is None:
        return fallback
    if not isinstance(value, str):
        raise ValueError("display label invalid")
    cleaned = _bounded_str(value, limit=limit, field="display_label", allow_none=False) or ""
    if not cleaned:
        return fallback
    if "@" in cleaned:
        local = cleaned.split("@", 1)[0].strip()
        return local[:limit] if local else fallback
    return cleaned


def project_location_summary_state(raw: dict[str, Any]) -> dict[str, Any]:
    """Fail-closed allowlist projection for Location diagnostics and history reads.

    Covers all 7 pod Location read surfaces (eligible recipients, sharing history,
    check-in history, last SOS audit summary, active public links, setup status,
    and active/expired incoming shares) with zero coordinates, zero keys, zero
    raw phones or emails, and zero bearer URLs.
    """
    if not isinstance(raw, dict):
        raise ValueError("location summary projection unavailable")

    raw_eligible = raw.get("eligible")
    if raw_eligible is None:
        raw_eligible = {}
    if not isinstance(raw_eligible, dict):
        raise ValueError("location summary eligible invalid")
    raw_people = raw_eligible.get("people") or []
    if not isinstance(raw_people, list):
        raise ValueError("location summary people invalid")
    people: list[dict[str, Any]] = []
    for row in raw_people[:100]:
        if not isinstance(row, dict):
            raise ValueError("location summary person invalid")
        people.append(
            {
                "name": _safe_display_label(row.get("name"), fallback="Connection"),
                "readyToReceive": _bounded_bool(
                    row.get("readyToReceive"), field="readyToReceive", default=False
                ),
                "circles": _bounded_str_list(
                    row.get("circles"), field="circles", max_items=30, item_limit=80
                ),
                "isTrusted": _bounded_bool(row.get("isTrusted"), field="isTrusted", default=False),
            }
        )
    raw_circles = raw_eligible.get("circles") or []
    if not isinstance(raw_circles, list):
        raise ValueError("location summary circles invalid")
    circles: list[dict[str, Any]] = []
    for row in raw_circles[:50]:
        if not isinstance(row, dict):
            raise ValueError("location summary circle invalid")
        circles.append(
            {
                "name": _bounded_str(
                    row.get("name"), limit=80, field="circle.name", allow_none=False
                )
                or "Circle",
                "memberCount": _bounded_int(row.get("memberCount", 0), field="circle.memberCount"),
                "kind": _bounded_str(row.get("kind") or "custom", limit=40, field="circle.kind")
                or "custom",
            }
        )

    raw_history = raw.get("sharingHistory")
    if raw_history is None:
        raw_history = {}
    if not isinstance(raw_history, dict):
        raise ValueError("location summary sharingHistory invalid")
    raw_hist_entries = raw_history.get("entries") or []
    if not isinstance(raw_hist_entries, list):
        raise ValueError("location summary sharing entries invalid")
    sharing_entries: list[dict[str, Any]] = []
    for row in raw_hist_entries[:100]:
        if not isinstance(row, dict):
            raise ValueError("location summary sharing entry invalid")
        sharing_entries.append(
            {
                "recipientLabel": _safe_display_label(
                    row.get("recipientLabel"), fallback="Connection"
                ),
                "status": _bounded_str(
                    row.get("status") or "expired", limit=32, field="sharing.status"
                )
                or "expired",
                "shareMode": _bounded_str(
                    row.get("shareMode") or "live", limit=32, field="sharing.shareMode"
                )
                or "live",
                "precision": _bounded_str(
                    row.get("precision"), limit=32, field="sharing.precision"
                ),
                "createdAt": _project_feed_timestamp(row.get("createdAt")),
                "expiresAt": _project_feed_timestamp(row.get("expiresAt")),
                "revokedAt": _project_feed_timestamp(row.get("revokedAt")),
            }
        )

    raw_checkins = raw.get("checkinHistory")
    if raw_checkins is None:
        raw_checkins = {}
    if not isinstance(raw_checkins, dict):
        raise ValueError("location summary checkinHistory invalid")
    raw_checkin_entries = raw_checkins.get("entries") or []
    if not isinstance(raw_checkin_entries, list):
        raise ValueError("location summary checkin entries invalid")
    checkin_entries: list[dict[str, Any]] = []
    for row in raw_checkin_entries[:100]:
        if not isinstance(row, dict):
            raise ValueError("location summary checkin entry invalid")
        entry: dict[str, Any] = {
            "place": _bounded_str(row.get("place") or "Check-in", limit=120, field="checkin.place")
            or "Check-in",
            "recipientLabel": _safe_display_label(row.get("recipientLabel"), fallback="Connection"),
            "createdAt": _project_feed_timestamp(row.get("createdAt")),
        }
        kind_val = _bounded_str(row.get("kind"), limit=32, field="checkin.kind")
        if kind_val:
            entry["kind"] = kind_val
        status_val = _bounded_str(row.get("status"), limit=32, field="checkin.status")
        if status_val:
            entry["status"] = status_val
        checkin_entries.append(entry)
    raw_active_checkin = raw_checkins.get("activeCheckIn")
    active_checkin: dict[str, Any] | None = None
    if isinstance(raw_active_checkin, dict) and raw_active_checkin.get("active") is not False:
        place_val = _bounded_str(
            raw_active_checkin.get("place") or "Nearby venue",
            limit=120,
            field="checkin.active.place",
        )
        if place_val:
            rem_raw = raw_active_checkin.get("remainingMinutes")
            rem_val = (
                _bounded_int(rem_raw, field="checkin.active.remainingMinutes", minimum=0)
                if rem_raw is not None
                else None
            )
            active_checkin = {
                "active": True,
                "place": place_val,
                "checkedInAt": _project_feed_timestamp(raw_active_checkin.get("checkedInAt")),
                "expiresAt": _project_feed_timestamp(raw_active_checkin.get("expiresAt")),
                "remainingMinutes": rem_val,
                "kind": _bounded_str(
                    raw_active_checkin.get("kind") or "nearby",
                    limit=32,
                    field="checkin.active.kind",
                )
                or "nearby",
            }
    raw_by_place = raw_checkins.get("byPlace") or {}
    if not isinstance(raw_by_place, dict) or len(raw_by_place) > 100:
        raise ValueError("location summary byPlace invalid")
    by_place: dict[str, int] = {}
    for place_key, count_val in raw_by_place.items():
        clean_place = _bounded_str(place_key, limit=120, field="byPlace.key", allow_none=False)
        clean_count = _bounded_int(count_val, field="byPlace.value")
        if clean_place and clean_count is not None:
            by_place[clean_place] = clean_count

    raw_sos = raw.get("lastSos")
    if raw_sos is None:
        raw_sos = {}
    if not isinstance(raw_sos, dict):
        raise ValueError("location summary lastSos invalid")
    raw_sos_recipients = raw_sos.get("recipients") or []
    if not isinstance(raw_sos_recipients, list):
        raise ValueError("location summary sos recipients invalid")
    sos_recipients: list[dict[str, Any]] = []
    for row in raw_sos_recipients[:25]:
        if not isinstance(row, dict):
            raise ValueError("location summary sos recipient invalid")
        sos_recipients.append(
            {
                "recipientLabel": _safe_display_label(
                    row.get("recipientLabel"), fallback="Emergency contact"
                ),
                "status": _bounded_str(row.get("status") or "expired", limit=32, field="sos.status")
                or "expired",
            }
        )
    has_sos = _bounded_bool(raw_sos.get("hasSosHistory"), field="hasSosHistory", default=False)
    last_sos: dict[str, Any] = {
        "hasSosHistory": has_sos,
        "occurredAt": _project_feed_timestamp(raw_sos.get("occurredAt")),
        "durationHours": _bounded_float(
            raw_sos.get("durationHours"), field="sos.durationHours", allow_none=True, minimum=0.0
        ),
        "recipientCount": len(sos_recipients),
        "activeCount": sum(1 for r in sos_recipients if r["status"] == "active"),
        "allEnded": all(r["status"] != "active" for r in sos_recipients),
        "recipients": sos_recipients,
    }

    raw_links = raw.get("publicLinks")
    if raw_links is None:
        raw_links = {}
    if not isinstance(raw_links, dict):
        raise ValueError("location summary publicLinks invalid")
    raw_link_rows = raw_links.get("links") or []
    if not isinstance(raw_link_rows, list):
        raise ValueError("location summary public link rows invalid")
    links: list[dict[str, Any]] = []
    for row in raw_link_rows[:50]:
        if not isinstance(row, dict):
            raise ValueError("location summary public link invalid")
        link_row: dict[str, Any] = {
            "inviteId": _bounded_str(row.get("inviteId") or "", limit=64, field="link.inviteId")
            or "",
            "status": _bounded_str(row.get("status") or "active", limit=32, field="link.status")
            or "active",
            "remainingMinutes": _bounded_int(
                row.get("remainingMinutes"),
                field="link.remainingMinutes",
                allow_none=True,
                minimum=0,
            ),
            "remainingLabel": _bounded_str(
                row.get("remainingLabel") or "active", limit=64, field="link.remainingLabel"
            )
            or "active",
            "expiresAt": _project_feed_timestamp(row.get("expiresAt")),
        }
        link_label = _bounded_str(row.get("linkLabel"), limit=120, field="link.linkLabel")
        if link_label:
            link_row["linkLabel"] = link_label
        intended_audience = _bounded_str(
            row.get("intendedAudience"), limit=120, field="link.intendedAudience"
        )
        if intended_audience:
            link_row["intendedAudience"] = intended_audience
        links.append(link_row)

    raw_setup = raw.get("setupStatus")
    if raw_setup is None:
        raw_setup = {}
    if not isinstance(raw_setup, dict):
        raise ValueError("location summary setupStatus invalid")
    setup_status = {
        "sharingState": _bounded_str(
            raw_setup.get("sharingState") or "unset", limit=32, field="setup.sharingState"
        )
        or "unset",
        "precision": _bounded_str(
            raw_setup.get("precision") or "exact", limit=32, field="setup.precision"
        )
        or "exact",
        "consentAccepted": _bounded_bool(
            raw_setup.get("consentAccepted"), field="setup.consentAccepted", default=False
        ),
        "osPermissionReported": _bounded_str(
            raw_setup.get("osPermissionReported") or "unknown",
            limit=32,
            field="setup.osPermissionReported",
        )
        or "unknown",
        "isPaused": _bounded_bool(raw_setup.get("isPaused"), field="setup.isPaused", default=False),
        "pausedUntil": _project_feed_timestamp(raw_setup.get("pausedUntil")),
        "neverShareLocationHistory": _bounded_bool(
            raw_setup.get("neverShareLocationHistory"),
            field="setup.neverShareLocationHistory",
            default=False,
        ),
        "setupRequired": _bounded_bool(
            raw_setup.get("setupRequired"), field="setup.setupRequired", default=True
        ),
        "available": _bounded_bool(
            raw_setup.get("available"), field="setup.available", default=False
        ),
        "unavailableReason": _bounded_str(
            raw_setup.get("unavailableReason"), limit=64, field="setup.unavailableReason"
        ),
    }

    raw_incoming = raw.get("incomingShares")
    if raw_incoming is None:
        raw_incoming = {}
    if not isinstance(raw_incoming, dict):
        raise ValueError("location summary incomingShares invalid")
    raw_active_in = raw_incoming.get("activeShares") or []
    raw_expired_in = raw_incoming.get("expiredShares") or []
    if not isinstance(raw_active_in, list) or not isinstance(raw_expired_in, list):
        raise ValueError("location summary incoming lists invalid")
    active_shares: list[dict[str, Any]] = []
    for row in raw_active_in[:50]:
        if not isinstance(row, dict):
            raise ValueError("location summary active incoming invalid")
        active_shares.append(
            {
                "ownerDisplayName": _safe_display_label(
                    row.get("ownerDisplayName"), fallback="Connection"
                ),
                "expiresAt": _project_feed_timestamp(row.get("expiresAt")),
                "status": "active",
            }
        )
    expired_shares: list[dict[str, Any]] = []
    for row in raw_expired_in[:50]:
        if not isinstance(row, dict):
            raise ValueError("location summary expired incoming invalid")
        expired_shares.append(
            {
                "ownerDisplayName": _safe_display_label(
                    row.get("ownerDisplayName"), fallback="Connection"
                ),
                "status": _bounded_str(
                    row.get("status") or "expired", limit=32, field="incoming.status"
                )
                or "expired",
                "createdAt": _project_feed_timestamp(row.get("createdAt")),
                "expiresAt": _project_feed_timestamp(row.get("expiresAt")),
            }
        )

    return {
        "eligible": {
            "people": people,
            "peopleCount": len(people),
            "circles": circles,
            "circlesCount": len(circles),
        },
        "sharingHistory": {
            "days": _bounded_int(raw_history.get("days", 30), field="sharing.days", minimum=1),
            "totalCount": len(sharing_entries),
            "activeCount": sum(1 for row in sharing_entries if row["status"] == "active"),
            "entries": sharing_entries,
        },
        "checkinHistory": {
            "days": _bounded_int(raw_checkins.get("days", 90), field="checkin.days", minimum=1),
            "isCheckedIn": active_checkin is not None,
            "activeCheckIn": active_checkin,
            "totalCount": len(checkin_entries),
            "byPlace": by_place,
            "entries": checkin_entries,
        },
        "lastSos": last_sos,
        "publicLinks": {
            "activeCount": len(links),
            "links": links,
        },
        "setupStatus": setup_status,
        "incomingShares": {
            "activeCount": len(active_shares),
            "activeShares": active_shares,
            "expiredWindowDays": _bounded_int(
                raw_incoming.get("expiredWindowDays", 30),
                field="incoming.expiredWindowDays",
                minimum=1,
            ),
            "expiredCount": len(expired_shares),
            "expiredShares": expired_shares,
        },
    }


def project_messages_state(raw: dict[str, Any]) -> dict[str, Any]:
    """Fail-closed allowlist projection for Direct Messages conversations and threads.

    Drops raw user IDs, ciphertexts, IVs, attachment blobs, cursors, emails, and phones.
    """
    if not isinstance(raw, dict):
        raise ValueError("messages projection unavailable")
    unread_count = _bounded_int(raw.get("unreadCount", 0), field="messages.unreadCount")
    raw_convs = raw.get("conversations")
    if not isinstance(raw_convs, list):
        raise ValueError("messages conversations unavailable")

    conversations: list[dict[str, Any]] = []
    for conv in raw_convs[:25]:
        if not isinstance(conv, dict):
            raise ValueError("messages conversation invalid")
        conv_id = _bounded_str(
            conv.get("conversationId") or conv.get("id") or "",
            limit=64,
            field="conversationId",
            allow_none=False,
        )
        if not conv_id:
            raise ValueError("conversationId required")
        peer_name = _safe_display_label(
            conv.get("peerDisplayName"), fallback="Hussh member", limit=160
        )
        raw_latest = conv.get("latestMessage")
        latest_projected: dict[str, Any] | None = None
        if raw_latest is not None:
            if not isinstance(raw_latest, dict):
                raise ValueError("latestMessage invalid")
            sender_role = _bounded_str(
                raw_latest.get("senderRole"), limit=16, field="latestMessage.senderRole"
            )
            if sender_role not in ("me", "peer"):
                sender_role = "me" if raw_latest.get("senderIsViewer") is True else "peer"
            latest_projected = {
                "id": _bounded_str(raw_latest.get("id") or "", limit=64, field="latestMessage.id")
                or "",
                "senderRole": sender_role,
                "senderName": _safe_display_label(
                    raw_latest.get("senderName") or ("You" if sender_role == "me" else peer_name),
                    fallback=peer_name,
                ),
                "preview": _bounded_text(
                    raw_latest.get("preview")
                    if raw_latest.get("preview") is not None
                    else raw_latest.get("content") or "",
                    limit=500,
                    field="latestMessage.preview",
                    allow_none=False,
                )
                or "",
                "createdAt": _project_feed_timestamp(raw_latest.get("createdAt")),
                "isRead": _bounded_bool(
                    raw_latest.get("isRead"),
                    field="latestMessage.isRead",
                    default=bool(raw_latest.get("readAt") is not None or sender_role == "me"),
                ),
            }
        raw_recent = conv.get("recentMessages") or []
        if not isinstance(raw_recent, list):
            raise ValueError("recentMessages invalid")
        recent_projected: list[dict[str, Any]] = []
        for msg in raw_recent[:20]:
            if not isinstance(msg, dict):
                raise ValueError("recent message invalid")
            sender_role = _bounded_str(msg.get("senderRole"), limit=16, field="message.senderRole")
            if sender_role not in ("me", "peer"):
                sender_role = "me" if msg.get("senderIsViewer") is True else "peer"
            recent_projected.append(
                {
                    "id": _bounded_str(msg.get("id") or "", limit=64, field="message.id") or "",
                    "senderRole": sender_role,
                    "senderName": _safe_display_label(
                        msg.get("senderName") or ("You" if sender_role == "me" else peer_name),
                        fallback=peer_name,
                    ),
                    "content": _bounded_text(
                        msg.get("content") or "",
                        limit=1200,
                        field="message.content",
                        allow_none=False,
                    )
                    or "",
                    "createdAt": _project_feed_timestamp(msg.get("createdAt")),
                    "editedAt": _project_feed_timestamp(msg.get("editedAt")),
                    "isRead": _bounded_bool(
                        msg.get("isRead"),
                        field="message.isRead",
                        default=bool(msg.get("readAt") is not None or sender_role == "me"),
                    ),
                }
            )
        conversations.append(
            {
                "conversationId": conv_id,
                "peerPersonRef": _bounded_str(
                    conv.get("peerPersonRef"), limit=64, field="peerPersonRef"
                ),
                "peerDisplayName": peer_name,
                "canSend": _bounded_bool(conv.get("canSend"), field="canSend", default=True),
                "unreadCount": _bounded_int(
                    conv.get("unreadCount", 0), field="conversation.unreadCount"
                ),
                "lastMessageAt": _project_feed_timestamp(conv.get("lastMessageAt")),
                "latestMessage": latest_projected,
                "recentMessages": recent_projected,
            }
        )
    return {
        "unreadCount": unread_count,
        "conversations": conversations,
    }


_CIRCLE_ROSTER_LIMIT = 40
_CIRCLE_MEMBER_LIMIT = 100


def project_circle_chat_state(raw: dict[str, Any]) -> dict[str, Any]:
    """Fail-closed allowlist projection for Circles, full member display rosters, and chat metadata.

    Explicitly includes EVERY active member by display name (not just the owner) while
    dropping all key material, ciphertexts, IVs, envelopes, raw user IDs, phones, and emails.
    """
    if not isinstance(raw, dict):
        raise ValueError("circle chat projection unavailable")
    raw_circles = raw.get("circles")
    if not isinstance(raw_circles, list):
        raise ValueError("circle chat circles unavailable")
    circles: list[dict[str, Any]] = []
    # Preserve negative evidence across signed feed re-projection. Never
    # represent a bounded prefix as proof that a name is unique.
    incomplete = (
        raw.get("rosterIncomplete", False) is not False or len(raw_circles) > _CIRCLE_ROSTER_LIMIT
    )
    for circle in raw_circles[:_CIRCLE_ROSTER_LIMIT]:
        if not isinstance(circle, dict):
            raise ValueError("circle chat circle invalid")
        circle_id = _bounded_str(
            circle.get("circleId") or circle.get("id") or "",
            limit=64,
            field="circleId",
            allow_none=False,
        )
        if not circle_id:
            raise ValueError("circleId required")
        raw_members = circle.get("members") or []
        if not isinstance(raw_members, list):
            raise ValueError("circle members invalid")
        if not raw_members or len(raw_members) > _CIRCLE_MEMBER_LIMIT:
            incomplete = True
        members: list[dict[str, Any]] = []
        for member in raw_members[:_CIRCLE_MEMBER_LIMIT]:
            if not isinstance(member, dict):
                raise ValueError("circle member invalid")
            role = (
                _bounded_str(member.get("role") or "member", limit=32, field="member.role")
                or "member"
            )
            relationship = (
                _bounded_str(
                    member.get("relationship") or "none", limit=32, field="member.relationship"
                )
                or "none"
            )
            members.append(
                {
                    "displayName": _safe_display_label(
                        member.get("displayName") or member.get("name"),
                        fallback="Circle member",
                    ),
                    "personRef": _bounded_str(
                        member.get("personRef") or member.get("publicPersonRef"),
                        limit=64,
                        field="member.personRef",
                    ),
                    "role": role,
                    "relationship": relationship,
                    "isOwner": _bounded_bool(
                        member.get("isOwner"), field="member.isOwner", default=(role == "owner")
                    ),
                    "isSelf": _bounded_bool(
                        member.get("isSelf"),
                        field="member.isSelf",
                        default=(relationship == "self"),
                    ),
                    "isRia": _bounded_bool(
                        member.get("isRia"), field="member.isRia", default=False
                    ),
                }
            )
        raw_messages = circle.get("recentMessages") or []
        if not isinstance(raw_messages, list):
            raise ValueError("circle recentMessages invalid")
        recent_messages: list[dict[str, Any]] = []
        for msg in raw_messages[:25]:
            if not isinstance(msg, dict):
                raise ValueError("circle message invalid")
            recent_messages.append(
                {
                    "id": _bounded_str(msg.get("id") or "", limit=64, field="circleMessage.id")
                    or "",
                    "sequence": _bounded_int(
                        msg.get("sequence", 0), field="circleMessage.sequence"
                    ),
                    "senderName": _safe_display_label(
                        msg.get("senderName"), fallback="Circle member"
                    ),
                    "createdAt": _project_feed_timestamp(msg.get("createdAt")),
                    "editedAt": _project_feed_timestamp(msg.get("editedAt")),
                    "deleted": _bounded_bool(
                        msg.get("deleted"), field="circleMessage.deleted", default=False
                    ),
                    "encrypted": _bounded_bool(
                        msg.get("encrypted"), field="circleMessage.encrypted", default=True
                    ),
                    "content": _bounded_text(
                        msg.get("content"), limit=1000, field="circleMessage.content"
                    ),
                }
            )
        member_count = _bounded_int(
            circle.get("memberCount", len(members)), field="circle.memberCount"
        )
        if member_count != len(members):
            incomplete = True
        circles.append(
            {
                "circleId": circle_id,
                "name": _bounded_str(
                    circle.get("name") or "Circle", limit=80, field="circle.name", allow_none=False
                )
                or "Circle",
                "kind": _bounded_str(circle.get("kind") or "other", limit=32, field="circle.kind")
                or "other",
                "isSystem": _bounded_bool(
                    circle.get("isSystem"), field="circle.isSystem", default=False
                ),
                "systemKind": _bounded_str(
                    circle.get("systemKind"), limit=32, field="circle.systemKind"
                ),
                "role": _bounded_str(circle.get("role") or "member", limit=32, field="circle.role")
                or "member",
                "memberCount": max(member_count or 0, len(members)),
                "unreadCount": _bounded_int(
                    circle.get("unreadCount", 0), field="circle.unreadCount"
                ),
                "latestSequence": _bounded_int(
                    circle.get("latestSequence", 0), field="circle.latestSequence"
                ),
                "muted": _bounded_bool(circle.get("muted"), field="circle.muted", default=False),
                "members": members,
                "recentMessages": recent_messages,
            }
        )
    return {"circles": circles, **({"rosterIncomplete": True} if incomplete else {})}


def _normalize_fee_structure(
    value: Any,
    *,
    fallback: Any = None,
    limit: int = 200,
    default: str = "Disclosed in advisor plan prior to engagement",
) -> str:
    """Normalize advisor feeStructure, preferring numeric published feeSummary over bare tags."""
    if isinstance(fallback, str) and fallback.strip():
        fb = fallback.strip()
        if any(ch.isdigit() for ch in fb) and ("%" in fb or "$" in fb or "bps" in fb.lower()):
            return fb[:limit]
    if isinstance(value, (list, tuple)):
        parts = [str(item).strip() for item in value if isinstance(item, str) and item.strip()]
        if parts:
            return ", ".join(parts)[:limit]
    elif isinstance(value, str) and value.strip():
        return value.strip()[:limit]
    if isinstance(fallback, str) and fallback.strip():
        return fallback.strip()[:limit]
    return default[:limit]


_SAFE_ADVISOR_ID_RE = re.compile(r"^[A-Za-z0-9_.:-]{1,64}$")
_SAFE_ADVISOR_PROFILE_URL_RE = re.compile(
    r"^/(?:marketplace(?:/ria\?riaId=[A-Za-z0-9_.%:-]{1,128})?|people/[A-Za-z0-9_.%:-]{1,128})$"
)


def _safe_advisor_identifier(raw: Any) -> str | None:
    text = str(raw or "").strip()
    if not text or text in {".", ".."} or not _SAFE_ADVISOR_ID_RE.fullmatch(text):
        return None
    return text


def _safe_advisor_profile_url(
    raw_url: Any, *, ria_profile_id: str | None, person_ref: str | None
) -> str:
    candidate = str(raw_url or "").strip()
    if candidate and _SAFE_ADVISOR_PROFILE_URL_RE.fullmatch(candidate):
        if candidate == "/marketplace":
            return candidate
        if candidate.startswith("/marketplace/ria?riaId="):
            decoded = unquote(candidate[len("/marketplace/ria?riaId=") :])
            if _safe_advisor_identifier(decoded) is not None:
                return candidate
        elif candidate.startswith("/people/"):
            decoded = unquote(candidate[len("/people/") :])
            if _safe_advisor_identifier(decoded) is not None:
                return candidate
    if ria_profile_id:
        return f"/marketplace/ria?riaId={quote(ria_profile_id, safe='')}"
    if person_ref:
        return f"/people/{quote(person_ref, safe='')}"
    return "/marketplace"


def project_advisors_state(raw: dict[str, Any]) -> dict[str, Any]:
    """Fail-closed allowlist projection for verified financial advisors (RIAs) and review requests.

    Drops key material, encrypted envelopes, raw user IDs, emails, phones, and billing secrets.
    """
    if not isinstance(raw, dict):
        raise ValueError("advisors projection unavailable")
    raw_setup = raw.get("setupStatus")
    if raw_setup is None:
        raw_setup = {}
    if not isinstance(raw_setup, dict):
        raise ValueError("advisors setupStatus invalid")
    raw_advisors = raw.get("advisors")
    if not isinstance(raw_advisors, list):
        raise ValueError("advisors list unavailable")
    raw_requests = raw.get("activeRequests") or []
    if not isinstance(raw_requests, list):
        raise ValueError("advisors activeRequests invalid")

    advisors: list[dict[str, Any]] = []
    for adv in raw_advisors[:50]:
        if not isinstance(adv, dict):
            continue
        raw_specialties = adv.get("specialties")
        if isinstance(raw_specialties, list):
            safe_specialties = [
                str(item).strip()[:80]
                for item in raw_specialties[:20]
                if item is not None and str(item).strip()
            ]
        else:
            safe_specialties = []
        raw_certs = adv.get("certifications")
        if isinstance(raw_certs, list):
            safe_certs = [
                str(item).strip()[:40]
                for item in raw_certs[:12]
                if item is not None and str(item).strip()
            ]
        else:
            safe_certs = []
        raw_rating = adv.get("rating")
        safe_rating: float | None = None
        if isinstance(raw_rating, (int, float)) and not isinstance(raw_rating, bool):
            parsed_rating = float(raw_rating)
            if 0.0 <= parsed_rating <= 5.0:
                safe_rating = round(parsed_rating, 2)
        raw_review_count = adv.get("reviewCount") or adv.get("review_count") or 0
        try:
            safe_review_count = max(0, min(100000, int(raw_review_count)))
        except (TypeError, ValueError):
            safe_review_count = 0
        raw_person_ref = adv.get("personRef")
        raw_ria_profile_id = adv.get("riaProfileId") or adv.get("ria_profile_id")
        raw_profile_url_in = adv.get("profileUrl")
        safe_person_ref = _safe_advisor_identifier(
            _bounded_str(
                str(raw_person_ref) if raw_person_ref is not None else None,
                limit=64,
                field="advisor.personRef",
            )
        )
        safe_ria_profile_id = _safe_advisor_identifier(
            _bounded_str(
                str(raw_ria_profile_id) if raw_ria_profile_id is not None else None,
                limit=64,
                field="advisor.riaProfileId",
            )
        )
        raw_profile_url = _bounded_str(
            str(raw_profile_url_in) if raw_profile_url_in is not None else None,
            limit=256,
            field="advisor.profileUrl",
        )
        raw_firm = adv.get("firm")
        raw_crd = adv.get("crd")
        raw_sec = adv.get("secNumber")
        raw_locality = adv.get("locality")
        raw_commission = adv.get("commissionDisclosure")
        raw_bio = adv.get("bio")
        advisors.append(
            {
                "personRef": safe_person_ref,
                "riaProfileId": safe_ria_profile_id,
                "name": _safe_display_label(
                    str(adv.get("name")) if adv.get("name") is not None else None,
                    fallback="Verified advisor",
                ),
                "firm": _bounded_str(
                    str(raw_firm) if raw_firm is not None else None,
                    limit=160,
                    field="advisor.firm",
                ),
                "crd": _bounded_str(
                    str(raw_crd) if raw_crd is not None else None,
                    limit=32,
                    field="advisor.crd",
                ),
                "secNumber": _bounded_str(
                    str(raw_sec) if raw_sec is not None else None,
                    limit=32,
                    field="advisor.secNumber",
                ),
                "locality": _bounded_str(
                    str(raw_locality) if raw_locality is not None else None,
                    limit=120,
                    field="advisor.locality",
                ),
                "verified": _bounded_bool(
                    adv.get("verified"), field="advisor.verified", default=True
                ),
                "specialties": _bounded_str_list(
                    safe_specialties, field="advisor.specialties", max_items=20, item_limit=80
                ),
                "certifications": _bounded_str_list(
                    safe_certs, field="advisor.certifications", max_items=12, item_limit=40
                ),
                "rating": safe_rating,
                "reviewCount": safe_review_count,
                "feeStructure": _bounded_str(
                    _normalize_fee_structure(
                        adv.get("feeStructure"),
                        fallback=adv.get("feeSummary"),
                    ),
                    limit=200,
                    field="advisor.feeStructure",
                ),
                "commissionDisclosure": _bounded_str(
                    str(raw_commission) if raw_commission is not None else None,
                    limit=240,
                    field="advisor.commissionDisclosure",
                ),
                "bio": _bounded_str(
                    str(raw_bio) if raw_bio is not None else None,
                    limit=300,
                    field="advisor.bio",
                ),
                "profileUrl": _safe_advisor_profile_url(
                    raw_profile_url,
                    ria_profile_id=safe_ria_profile_id,
                    person_ref=safe_person_ref,
                ),
                "ready": _bounded_bool(adv.get("ready"), field="advisor.ready", default=True),
                "connected": _bounded_bool(
                    adv.get("connected"), field="advisor.connected", default=False
                ),
            }
        )

    active_requests: list[dict[str, Any]] = []
    for req in raw_requests[:30]:
        if not isinstance(req, dict):
            continue
        raw_req_id = req.get("requestId") or req.get("id") or ""
        raw_req_crd = req.get("advisorCrd")
        raw_req_pref = req.get("advisorPersonRef")
        raw_req_status = req.get("status") or "pending"
        raw_req_fee = req.get("feeSummary")
        raw_created = req.get("createdAt")
        raw_updated = req.get("updatedAt")
        created_ts = (
            _project_feed_timestamp(raw_created)
            if isinstance(raw_created, (datetime, str)) or raw_created is None
            else str(raw_created)[:64]
        )
        updated_ts = (
            _project_feed_timestamp(raw_updated)
            if isinstance(raw_updated, (datetime, str)) or raw_updated is None
            else str(raw_updated)[:64]
        )
        active_requests.append(
            {
                "requestId": _bounded_str(
                    str(raw_req_id),
                    limit=64,
                    field="advisorRequest.requestId",
                    allow_none=False,
                )
                or "",
                "advisorName": _safe_display_label(
                    str(req.get("advisorName")) if req.get("advisorName") is not None else None,
                    fallback="Verified advisor",
                ),
                "advisorCrd": _bounded_str(
                    str(raw_req_crd) if raw_req_crd is not None else None,
                    limit=32,
                    field="advisorRequest.advisorCrd",
                ),
                "advisorPersonRef": _bounded_str(
                    str(raw_req_pref) if raw_req_pref is not None else None,
                    limit=64,
                    field="advisorRequest.advisorPersonRef",
                ),
                "status": _bounded_str(str(raw_req_status), limit=32, field="advisorRequest.status")
                or "pending",
                "createdAt": created_ts,
                "updatedAt": updated_ts,
                "hasMeeting": _bounded_bool(
                    req.get("hasMeeting"), field="advisorRequest.hasMeeting", default=False
                ),
                "hasPlanOffer": _bounded_bool(
                    req.get("hasPlanOffer"), field="advisorRequest.hasPlanOffer", default=False
                ),
                "feeSummary": _bounded_str(
                    str(raw_req_fee) if raw_req_fee is not None else None,
                    limit=200,
                    field="advisorRequest.feeSummary",
                ),
            }
        )

    setup_status = {
        "hasActiveAdvisor": _bounded_bool(
            raw_setup.get("hasActiveAdvisor"),
            field="advisors.hasActiveAdvisor",
            default=any(r["status"] == "accepted" for r in active_requests),
        ),
        "activeReviewCount": _bounded_int(
            raw_setup.get(
                "activeReviewCount", sum(1 for r in active_requests if r["status"] == "accepted")
            ),
            field="advisors.activeReviewCount",
        ),
        "pendingReviewCount": _bounded_int(
            raw_setup.get(
                "pendingReviewCount", sum(1 for r in active_requests if r["status"] == "pending")
            ),
            field="advisors.pendingReviewCount",
        ),
        "connectedAdvisorCount": _bounded_int(
            raw_setup.get("connectedAdvisorCount", sum(1 for a in advisors if a["connected"])),
            field="advisors.connectedAdvisorCount",
        ),
        "isVerifiedRiaOwner": _bounded_bool(
            raw_setup.get("isVerifiedRiaOwner"),
            field="advisors.isVerifiedRiaOwner",
            default=False,
        ),
    }

    return {
        "setupStatus": setup_status,
        "advisors": advisors,
        "activeRequests": active_requests,
    }


def project_earnings_state(raw: dict[str, Any]) -> dict[str, Any]:
    """Fail-closed allowlist projection for owner earnings, request pricing rules, and payouts.

    Drops provider account IDs, bank details, consent tokens, ciphertexts, and raw user IDs.
    """
    if not isinstance(raw, dict):
        raise ValueError("earnings projection unavailable")
    raw_summary = raw.get("summary")
    if not isinstance(raw_summary, dict):
        raise ValueError("earnings summary unavailable")
    raw_pricing = raw.get("pricing") or []
    raw_payouts = raw.get("payoutHistory") or []
    if not isinstance(raw_pricing, list) or not isinstance(raw_payouts, list):
        raise ValueError("earnings lists invalid")

    raw_est = raw_summary.get("estimate")
    estimate: dict[str, Any] | None = None
    if raw_est is not None:
        if not isinstance(raw_est, dict):
            raise ValueError("earnings estimate invalid")
        estimate = {
            "sliceCount": _bounded_int(raw_est.get("sliceCount", 0), field="estimate.sliceCount"),
            "pricedSliceCount": _bounded_int(
                raw_est.get("pricedSliceCount", 0), field="estimate.pricedSliceCount"
            ),
            "totalPotentialMonthlyCents": _bounded_int(
                raw_est.get("totalPotentialMonthlyCents", 0),
                field="estimate.totalPotentialMonthlyCents",
            ),
            "pendingRequestCount": _bounded_int(
                raw_est.get("pendingRequestCount", 0), field="estimate.pendingRequestCount"
            ),
            "approvedBuyerCount": _bounded_int(
                raw_est.get("approvedBuyerCount", 0), field="estimate.approvedBuyerCount"
            ),
            "interestedBuyerCount": _bounded_int(
                raw_est.get("interestedBuyerCount", 0), field="estimate.interestedBuyerCount"
            ),
            "note": _bounded_str(raw_est.get("note"), limit=300, field="estimate.note"),
        }

    summary = {
        "pendingCents": _bounded_int(
            raw_summary.get("pendingCents", 0),
            field="summary.pendingCents",
            minimum=-10_000_000_000,
        ),
        "withdrawableCents": _bounded_int(
            raw_summary.get("withdrawableCents", 0), field="summary.withdrawableCents"
        ),
        "withdrawingCents": _bounded_int(
            raw_summary.get("withdrawingCents", 0), field="summary.withdrawingCents"
        ),
        "debtCents": _bounded_int(raw_summary.get("debtCents", 0), field="summary.debtCents"),
        "currency": (
            _bounded_str(raw_summary.get("currency") or "USD", limit=8, field="summary.currency")
            or "USD"
        ).upper(),
        "payoutsEnabled": _bounded_bool(
            raw_summary.get("payoutsEnabled"), field="summary.payoutsEnabled", default=False
        ),
        "sellerStatus": _bounded_str(
            raw_summary.get("sellerStatus") or "not_onboarded",
            limit=40,
            field="summary.sellerStatus",
        )
        or "not_onboarded",
        "platformStatus": _bounded_str(
            raw_summary.get("platformStatus") or "disabled",
            limit=40,
            field="summary.platformStatus",
        )
        or "disabled",
        "canSetPaidTariff": _bounded_bool(
            raw_summary.get("canSetPaidTariff"), field="summary.canSetPaidTariff", default=False
        ),
        "canSetFreeTariff": _bounded_bool(
            raw_summary.get("canSetFreeTariff"), field="summary.canSetFreeTariff", default=True
        ),
        "reviewHref": _bounded_str(
            raw_summary.get("reviewHref") or "/one/profile/account",
            limit=128,
            field="summary.reviewHref",
        )
        or "/one/profile/account",
        "estimate": estimate,
    }

    pricing: list[dict[str, Any]] = []
    for row in raw_pricing[:100]:
        if not isinstance(row, dict):
            raise ValueError("pricing rule invalid")
        pricing.append(
            {
                "scopeHandle": _bounded_str(
                    row.get("scopeHandle") or "", limit=256, field="pricing.scopeHandle"
                )
                or "",
                "machineScope": _bounded_str(
                    row.get("machineScope") or "", limit=256, field="pricing.machineScope"
                )
                or "",
                "label": _bounded_str(row.get("label"), limit=200, field="pricing.label"),
                "priceCents": _bounded_int(row.get("priceCents", 0), field="pricing.priceCents"),
                "currency": (
                    _bounded_str(row.get("currency") or "USD", limit=8, field="pricing.currency")
                    or "USD"
                ).upper(),
                "baseDurationSeconds": _bounded_int(
                    row.get("baseDurationSeconds", 86400), field="pricing.baseDurationSeconds"
                ),
                "tariffRevision": _bounded_int(
                    row.get("tariffRevision", 1), field="pricing.tariffRevision"
                ),
            }
        )

    payout_history: list[dict[str, Any]] = []
    for row in raw_payouts[:50]:
        if not isinstance(row, dict):
            raise ValueError("payout history item invalid")
        payout_history.append(
            {
                "id": _bounded_str(row.get("id") or "", limit=128, field="payout.id") or "",
                "kind": _bounded_str(row.get("kind") or "withdrawal", limit=32, field="payout.kind")
                or "withdrawal",
                "status": _bounded_str(
                    row.get("status") or "pending", limit=40, field="payout.status"
                )
                or "pending",
                "amountCents": _bounded_int(row.get("amountCents", 0), field="payout.amountCents"),
                "grossCents": _bounded_int(row.get("grossCents", 0), field="payout.grossCents"),
                "currency": (
                    _bounded_str(row.get("currency") or "USD", limit=8, field="payout.currency")
                    or "USD"
                ).upper(),
                "direction": _bounded_str(
                    row.get("direction") or "incoming", limit=16, field="payout.direction"
                )
                or "incoming",
                "createdAt": _project_feed_timestamp(row.get("createdAt")),
                "scopeLabel": _bounded_str(
                    row.get("scopeLabel"), limit=200, field="payout.scopeLabel"
                ),
                "counterpartLabel": _safe_display_label(
                    row.get("counterpartLabel"), fallback="Requester"
                )
                if row.get("counterpartLabel") is not None
                else None,
            }
        )

    return {
        "summary": summary,
        "pricing": pricing,
        "payoutHistory": payout_history,
    }


#: The registry. Keyed on the specialist NAME, not a scope: location reads and
#: writes share one scope (``cap.location.live.view``), so a scope predicate
#: could not tell a read from a write. The name maps to fixed read-only code, so
#: the read/write boundary is structural, not a runtime check that could be
#: fooled. Adding a specialist here is a deliberate, reviewable act.
POD_DATA_DOOR_READS: dict[str, PodDataDoorRead] = {
    "marketplace": PodDataDoorRead(
        name="marketplace",
        project=lambda raw: project_marketplace_read(raw["items"], MarketplaceReadOptions()),
    ),
    "nav": PodDataDoorRead(name="nav", project=project_nav_state),
    "feed": PodDataDoorRead(name="feed", project=project_feed_state),
    "location": PodDataDoorRead(name="location", project=project_location_state),
    "location_summary": PodDataDoorRead(
        name="location_summary", project=project_location_summary_state
    ),
    "messages": PodDataDoorRead(name="messages", project=project_messages_state),
    "circle_chat": PodDataDoorRead(name="circle_chat", project=project_circle_chat_state),
    "advisors": PodDataDoorRead(name="advisors", project=project_advisors_state),
    "earnings": PodDataDoorRead(name="earnings", project=project_earnings_state),
    "email": PodDataDoorRead(name="email", project=project_email_state),
    "calendar": PodDataDoorRead(name="calendar", project=project_calendar_state),
}


async def _read_location(owner_id: str) -> dict[str, Any]:
    # Imported at call time, never at module import: this keeps the door's
    # registry and projection free of a DB dependency, and keeps the heavy
    # service off the import path of anything that only needs to project.
    from hushh_mcp.services.one_location_agent_service import OneLocationAgentService

    # read_only=True is not optional here: list_state otherwise runs expiry
    # HOUSEKEEPING WRITES (expire_stale_grants, expire_public_invite) on the
    # owner's DB. A door documented "read-only by construction" must not mutate,
    # so the read forces read-only end to end rather than trusting an env var.
    # list_state is synchronous DB I/O; run it off the event loop so the async
    # door path never blocks the hub while the location read runs.
    return await asyncio.to_thread(
        lambda: OneLocationAgentService().list_state(user_id=owner_id, read_only=True)
    )


async def _read_email(owner_id: str) -> dict[str, Any]:
    """Read the owner's Gmail NUDGE summary through the hub (OAuth, read-only).

    Returns a coded not-connected / needs-reauth marker instead of raising for
    the two EXPECTED "no live read is possible" cases, so the door renders a
    helpful answer (connect Gmail / reconnect Gmail) rather than degrading to
    runtime_unavailable. Any other failure propagates -- the broker surfaces it
    and the pod falls through, exactly as an unmapped read would.

    The only DB write this can trigger is the connection service refreshing a
    near-expiry OAuth token in its own cache (see the module docstring); it never
    reads a body and never sends, labels, or deletes mail.
    """
    from hushh_mcp.services.gmail_receipts_service import (
        GmailApiError,
        get_gmail_receipts_service,
    )

    try:
        return await get_gmail_receipts_service().list_nudges(user_id=owner_id, limit=10)
    except GmailApiError as exc:
        status = getattr(exc, "status_code", None)
        if status == 404:
            return {"connected": False, "reason": "not_connected", "nudges": []}
        if status == 401:
            return {"connected": False, "reason": "needs_reauth", "nudges": []}
        raise


#: Name -> the read that fetches raw owner state. Every value is a READ; there is
#: no sibling write table by design. Async because an OAuth-backed reader (email,
#: and calendar next) does network I/O; the sync location read wraps in a thread.
#: How far ahead the calendar door looks. "Today and tomorrow" in every zone the
#: owner could be in, without the broker knowing their zone: 36 hours forward, and
#: one hour back so a meeting already in progress is not dropped.
_CALENDAR_LOOKBACK = timedelta(hours=1)
_CALENDAR_HORIZON = timedelta(hours=36)


async def _read_calendar(
    owner_id: str, options: CalendarReadOptions | None = None
) -> dict[str, Any]:
    """Read the owner's UPCOMING events through the hub (OAuth, read-only).

    Same contract as the email reader: the two EXPECTED "no live read" cases
    (not connected / needs reauth, which is also what an insufficient scope means
    to the person) come back as coded markers so the door renders a next step
    rather than degrading to runtime_unavailable. Configuration faults (503) and
    anything unexpected propagate. Read only: this never proposes, executes, or
    touches a proposal.
    """
    from hushh_mcp.services.google_calendar_service import get_google_calendar_service
    from hushh_mcp.services.google_connection_service import GoogleConnectionError

    now = datetime.now(timezone.utc)
    start_at = options.start_at.isoformat() if options else (now - _CALENDAR_LOOKBACK).isoformat()
    end_at = options.end_at.isoformat() if options else (now + _CALENDAR_HORIZON).isoformat()
    try:
        service = get_google_calendar_service()
        if options and options.all_accounts:
            from hushh_mcp.agents.calendar.tools import read_account_event_facts

            listed = await read_account_event_facts(
                owner_id,
                service,
                start_at=start_at,
                end_at=end_at,
                query=None,
                limit=options.event_limit,
            )
        elif options and options.operation == "availability":
            listed = await service.freebusy(user_id=owner_id, start_at=start_at, end_at=end_at)
            if options.attendee_emails:
                attendee_entries, _ = await read_attendee_freebusy(
                    service,
                    user_id=owner_id,
                    start_at=start_at,
                    end_at=end_at,
                    emails=list(options.attendee_emails),
                )
                listed = {**listed, "attendee_availability": attendee_entries}
        elif options and options.operation == "openings":
            attendee_entries: list[dict[str, Any]] = []
            extra_busy: list[tuple[datetime, datetime]] = []
            if options.attendee_emails:
                attendee_entries, extra_busy = await read_attendee_freebusy(
                    service,
                    user_id=owner_id,
                    start_at=start_at,
                    end_at=end_at,
                    emails=list(options.attendee_emails),
                )
            listed = await service.find_openings(
                user_id=owner_id,
                start_at=start_at,
                end_at=end_at,
                duration_minutes=int(options.duration_minutes or 0),
                limit=options.limit,
                **({"extra_busy_intervals": extra_busy} if extra_busy else {}),
            )
            if attendee_entries:
                listed = {**listed, "attendee_availability": attendee_entries}
        else:
            listed = await service.list_events(
                user_id=owner_id,
                start_at=start_at,
                end_at=end_at,
                max_results=options.event_limit if options else 20,
                **({"query": options.query} if options and options.query is not None else {}),
            )
    except GoogleConnectionError as exc:
        # The connection service says 403 for BOTH "never connected" ("Connect
        # Google Calendar first") and "connected without this permission"
        # ("Additional ... permission is required"). The person needs a different
        # next step for each, so the message decides which marker to return.
        status = getattr(exc, "status_code", None)
        message = str(exc)
        if status == 404 or (status == 403 and message.startswith("Connect ")):
            return {"connected": False, "reason": "not_connected", "events": []}
        if status in (401, 403):
            return {"connected": False, "reason": "needs_reauth", "events": []}
        raise
    return {
        "connected": True,
        **(listed if isinstance(listed, dict) else {}),
        "range_start": start_at,
        "range_end": end_at,
    }


async def _read_nav(owner_id: str) -> dict[str, Any]:
    from hushh_mcp.services.consent_center_service import ConsentCenterService

    service = ConsentCenterService(read_only=True)
    return {
        surface: await service.list_center(owner_id, actor="investor", surface=surface, top=10)
        for surface in ("active", "previous")
    }


async def _read_marketplace(owner_id: str) -> dict[str, Any]:
    return await read_marketplace_metadata(owner_id, MarketplaceReadOptions())


async def _read_feed(owner_id: str) -> dict[str, Any]:
    from hushh_mcp.services.feed_service import FeedService

    page = await asyncio.to_thread(lambda: FeedService().list_feed(owner_id, limit=25))
    if not isinstance(page, dict):
        return {"items": [], "unread_count": 0}
    return {
        "items": list(page.get("items") or ()),
        "unread_count": int(page.get("unread_count") or 0),
    }


def _compute_public_links_from_state(state: dict[str, Any]) -> dict[str, Any]:
    now = datetime.now(timezone.utc)
    links: list[dict[str, Any]] = []
    for invite in state.get("publicInvites") or []:
        if not isinstance(invite, dict) or invite.get("status") != "active":
            continue
        expires_raw = invite.get("expiresAt")
        remaining_minutes: int | None = None
        remaining_label = "active"
        if isinstance(expires_raw, str) and expires_raw.strip():
            try:
                exp_dt = datetime.fromisoformat(expires_raw.strip().replace("Z", "+00:00"))
                if exp_dt.tzinfo is None:
                    exp_dt = exp_dt.replace(tzinfo=timezone.utc)
                secs = int((exp_dt - now).total_seconds())
                if secs <= 0:
                    continue
                remaining_minutes = max(1, (secs + 59) // 60)
                if remaining_minutes < 60:
                    remaining_label = (
                        f"{remaining_minutes} minute{'s' if remaining_minutes != 1 else ''} left"
                    )
                else:
                    hrs = remaining_minutes // 60
                    mins = remaining_minutes % 60
                    remaining_label = (
                        f"{hrs}h {mins}m left"
                        if mins
                        else f"{hrs} hour{'s' if hrs != 1 else ''} left"
                    )
            except ValueError:
                remaining_label = "active"
        link_entry: dict[str, Any] = {
            "inviteId": str(invite.get("id") or ""),
            "status": "active",
            "remainingMinutes": remaining_minutes,
            "remainingLabel": remaining_label,
            "expiresAt": str(expires_raw) if expires_raw else None,
        }
        if invite.get("linkLabel"):
            link_entry["linkLabel"] = str(invite.get("linkLabel")).strip()
        if invite.get("intendedAudience"):
            link_entry["intendedAudience"] = str(invite.get("intendedAudience")).strip()
        links.append(link_entry)
    return {"activeCount": len(links), "links": links}


async def _read_location_summary(owner_id: str) -> dict[str, Any]:
    """Read all 7 Location diagnostic/history surfaces on the Hub (read-only, fault-isolated)."""
    from hushh_mcp.services.one_location_agent_service import OneLocationAgentService
    from hushh_mcp.services.one_location_circle_service import OneLocationCircleService

    def _collect() -> dict[str, Any]:
        svc = OneLocationAgentService()
        circle_svc = OneLocationCircleService()
        state: dict[str, Any] | None = None
        errors: dict[str, str] = {}
        try:
            state = svc.list_state(user_id=owner_id, read_only=True)
        except Exception as exc:  # noqa: BLE001
            logger.warning(
                "pod_data_door.location_summary.list_state_failed: %s", type(exc).__name__
            )
            errors["state"] = type(exc).__name__

        def _read_eligible() -> dict[str, Any]:
            eligible = svc.list_eligible_location_recipients(owner_user_id=owner_id)
            if not isinstance(eligible, dict):
                return {"people": [], "peopleCount": 0, "circles": [], "circlesCount": 0}
            people = eligible.get("people")
            needs_enrichment = (
                isinstance(people, list)
                and bool(people)
                and all(not (isinstance(p, dict) and p.get("circles")) for p in people)
                and bool(eligible.get("circles"))
            )
            if needs_enrichment:
                # Fallback for unit stubs where SQL batching is unavailable.
                member_circles: dict[str, list[str]] = {}
                try:
                    for circle in circle_svc.list_circles(user_id=owner_id) or []:
                        cid = str(circle.get("id") or "").strip()
                        cname = str(circle.get("name") or "").strip()
                        if not cid or not cname:
                            continue
                        try:
                            detail = circle_svc.get_circle(user_id=owner_id, circle_id=cid)
                        except Exception:  # noqa: BLE001
                            continue
                        for member in (detail or {}).get("members") or []:
                            mname = str(member.get("displayName") or "").strip().lower()
                            if mname:
                                member_circles.setdefault(mname, [])
                                if cname not in member_circles[mname]:
                                    member_circles[mname].append(cname)
                except Exception:  # noqa: BLE001
                    pass
                if member_circles:
                    enriched_people: list[dict[str, Any]] = []
                    for person in people:
                        if not isinstance(person, dict):
                            continue
                        pname = str(person.get("name") or "").strip()
                        circles_for_person = list(person.get("circles") or [])
                        if not circles_for_person and pname.lower() in member_circles:
                            circles_for_person = list(member_circles[pname.lower()])
                        enriched_people.append(
                            {
                                **person,
                                "circles": circles_for_person,
                                "isTrusted": bool(person.get("isTrusted"))
                                or bool(circles_for_person),
                            }
                        )
                    eligible = {
                        **eligible,
                        "people": enriched_people,
                        "peopleCount": len(enriched_people),
                    }
            return eligible

        sections: dict[str, Any] = {}
        readers = (
            ("eligible", _read_eligible),
            (
                "sharingHistory",
                lambda: svc.get_owner_sharing_history_summary(owner_user_id=owner_id, days=30),
            ),
            (
                "checkinHistory",
                lambda: svc.get_owner_checkin_history_summary(owner_user_id=owner_id, days=90),
            ),
            ("lastSos", lambda: svc.get_last_sos_summary(owner_user_id=owner_id)),
            (
                "publicLinks",
                lambda: (
                    _compute_public_links_from_state(state)
                    if isinstance(state, dict)
                    else svc.list_owner_public_links_summary(owner_user_id=owner_id)
                ),
            ),
            ("setupStatus", lambda: svc.get_location_setup_status(owner_user_id=owner_id)),
            (
                "incomingShares",
                lambda: svc.list_incoming_shares_summary(
                    recipient_user_id=owner_id,
                    include_expired=True,
                    days=30,
                    state=state,
                    read_only=True,
                ),
            ),
        )
        succeeded = 0
        last_exc: Exception | None = None
        for key, reader in readers:
            try:
                sections[key] = reader()
                succeeded += 1
            except Exception as exc:  # noqa: BLE001
                logger.warning(
                    "pod_data_door.location_summary.section_failed section=%s err=%s",
                    key,
                    type(exc).__name__,
                )
                errors[key] = type(exc).__name__
                last_exc = exc
        if succeeded == 0 and last_exc is not None:
            raise last_exc
        if errors:
            sections["degradedSections"] = sorted(errors.keys())
        return sections

    return await asyncio.to_thread(_collect)


async def _read_messages(owner_id: str) -> dict[str, Any]:
    """Read owner's Direct Messages threads on the Hub (read-only)."""
    from hushh_mcp.services.direct_messages_service import DirectMessagesService

    def _collect() -> dict[str, Any]:
        svc = DirectMessagesService()
        inbox = svc.list_conversations(owner_id, limit=20)
        conversations: list[dict[str, Any]] = []
        for idx, conv in enumerate(inbox.get("items") or []):
            if not isinstance(conv, dict):
                continue
            conv_id = str(conv.get("id") or "").strip()
            peer_name = str(conv.get("peerDisplayName") or "Hussh member")
            raw_latest = conv.get("latestMessage")
            latest_msg = None
            if isinstance(raw_latest, dict):
                sender_role = "me" if raw_latest.get("senderIsViewer") is True else "peer"
                latest_msg = {
                    "id": str(raw_latest.get("id") or ""),
                    "senderRole": sender_role,
                    "senderName": "You" if sender_role == "me" else peer_name,
                    "preview": str(raw_latest.get("content") or "")[:500],
                    "createdAt": raw_latest.get("createdAt"),
                    "isRead": bool(raw_latest.get("readAt") is not None or sender_role == "me"),
                }
            recent_messages: list[dict[str, Any]] = []
            if conv_id and idx < 15:
                try:
                    page = svc.list_messages(owner_id, conv_id, limit=20)
                    for msg in page.get("items") or []:
                        if not isinstance(msg, dict):
                            continue
                        sender_role = "me" if msg.get("senderIsViewer") is True else "peer"
                        recent_messages.append(
                            {
                                "id": str(msg.get("id") or ""),
                                "senderRole": sender_role,
                                "senderName": "You" if sender_role == "me" else peer_name,
                                "content": str(msg.get("content") or "")[:1200],
                                "createdAt": msg.get("createdAt"),
                                "editedAt": msg.get("editedAt"),
                                "isRead": bool(
                                    msg.get("readAt") is not None or sender_role == "me"
                                ),
                            }
                        )
                except Exception:  # noqa: BLE001
                    pass
            conversations.append(
                {
                    "conversationId": conv_id,
                    "peerPersonRef": conv.get("peerPersonRef"),
                    "peerDisplayName": peer_name,
                    "canSend": bool(conv.get("canSend", True)),
                    "unreadCount": int(conv.get("unreadCount") or 0),
                    "lastMessageAt": conv.get("lastMessageAt"),
                    "latestMessage": latest_msg,
                    "recentMessages": recent_messages,
                }
            )
        return {
            "unreadCount": int(inbox.get("unreadCount") or 0),
            "conversations": conversations,
        }

    return await asyncio.to_thread(_collect)


async def _read_circle_chat(owner_id: str) -> dict[str, Any]:
    """Read owner's Circles, full member display rosters, and recent circle chat metadata."""
    from hushh_mcp.services.circle_chat_service import CircleChatService
    from hushh_mcp.services.one_location_circle_service import OneLocationCircleService

    def _collect() -> dict[str, Any]:
        circle_svc = OneLocationCircleService()
        chat_svc = CircleChatService()
        circles_raw = circle_svc.list_circles(user_id=owner_id)
        if not isinstance(circles_raw, list):
            raise ValueError("circle roster unavailable")
        incomplete = len(circles_raw) > _CIRCLE_ROSTER_LIMIT
        projected_circles: list[dict[str, Any]] = []
        for circle in circles_raw[:_CIRCLE_ROSTER_LIMIT]:
            if not isinstance(circle, dict):
                incomplete = True
                continue
            cid = str(circle.get("id") or "").strip()
            if not cid:
                incomplete = True
                continue
            members: list[dict[str, Any]] = []
            try:
                detail = circle_svc.get_circle(user_id=owner_id, circle_id=cid)
                roster = detail.get("members")
                if not isinstance(roster, list) or not roster:
                    raise ValueError("circle roster unavailable")
                if detail.get("memberCount", len(roster)) != len(roster):
                    incomplete = True
                for member in roster:
                    if not isinstance(member, dict):
                        incomplete = True
                        continue
                    role = str(member.get("role") or "member")
                    relationship = str(member.get("relationship") or "none")
                    is_self = relationship == "self" or str(member.get("userId") or "") == owner_id
                    members.append(
                        {
                            "displayName": str(member.get("displayName") or "Circle member"),
                            "personRef": member.get("publicPersonRef"),
                            "role": role,
                            "relationship": relationship,
                            "isOwner": role == "owner",
                            "isSelf": is_self,
                            "isRia": bool(member.get("isRia")),
                        }
                    )
            except Exception:  # noqa: BLE001
                incomplete = True

            unread_count = 0
            latest_sequence = 0
            muted = False
            recent_messages: list[dict[str, Any]] = []
            # Trusted/SMS system circles exclude group chat; skip chat state reads for them.
            is_system_circle = bool(circle.get("isSystem") or circle.get("systemKind"))
            if not is_system_circle:
                try:
                    chat_state = chat_svc.state(owner_id, cid, include_messages=True)
                    unread_count = int(chat_state.get("unreadCount") or 0)
                    latest_sequence = int(chat_state.get("latestSequence") or 0)
                    muted = bool(chat_state.get("muted"))
                    latest = chat_state.get("latest")
                    if isinstance(latest, dict):
                        senders_raw = latest.get("senders") or {}
                        sender_names: dict[str, str] = {}
                        if isinstance(senders_raw, dict):
                            for uid, info in senders_raw.items():
                                if isinstance(info, dict):
                                    sender_names[str(uid)] = str(
                                        info.get("name") or "Circle member"
                                    )
                        elif isinstance(senders_raw, list):
                            for info in senders_raw:
                                if isinstance(info, dict) and info.get("userId"):
                                    sender_names[str(info["userId"])] = str(
                                        info.get("name") or "Circle member"
                                    )
                        for msg in (latest.get("items") or latest.get("messages") or [])[-25:]:
                            if not isinstance(msg, dict):
                                continue
                            sender_uid = str(
                                msg.get("senderUserId") or msg.get("sender_user_id") or ""
                            )
                            sender_name = str(
                                msg.get("senderName")
                                or sender_names.get(sender_uid)
                                or ("You" if sender_uid == owner_id else "Circle member")
                            )
                            recent_messages.append(
                                {
                                    "id": str(msg.get("id") or ""),
                                    "sequence": int(msg.get("sequence") or 0),
                                    "senderName": sender_name,
                                    "createdAt": msg.get("createdAt") or msg.get("created_at"),
                                    "editedAt": msg.get("editedAt") or msg.get("edited_at"),
                                    "deleted": bool(
                                        msg.get("deletedForEveryoneAt")
                                        or msg.get("deleted_for_everyone_at")
                                        or msg.get("deleted")
                                    ),
                                    "encrypted": True,
                                    "content": None,
                                }
                            )
                except Exception:  # noqa: BLE001
                    pass

            projected_circles.append(
                {
                    "circleId": cid,
                    "name": str(circle.get("name") or "Circle"),
                    "kind": str(circle.get("kind") or "other"),
                    "isSystem": bool(circle.get("isSystem")),
                    "systemKind": circle.get("systemKind"),
                    "role": str(circle.get("role") or "member"),
                    "memberCount": max(int(circle.get("memberCount") or 0), len(members)),
                    "unreadCount": unread_count,
                    "latestSequence": latest_sequence,
                    "muted": muted,
                    "members": members,
                    "recentMessages": recent_messages,
                }
            )
        return {"circles": projected_circles, **({"rosterIncomplete": True} if incomplete else {})}

    return await asyncio.to_thread(_collect)


async def _read_advisors(owner_id: str) -> dict[str, Any]:
    """Read verified Financial Advisor (RIA) directory entries and owner's review requests."""
    from hushh_mcp.services.advisor_review_directory import candidates as advisor_candidates
    from hushh_mcp.services.advisor_review_service import AdvisorReviewService

    def _collect() -> dict[str, Any]:
        try:
            connected_page = advisor_candidates(owner_id, connected=True, page=1) or {}
        except Exception as exc:  # noqa: BLE001 - connected lookup must never fail global directory
            logger.warning("pod_data_door.advisors_connected_failed err=%s", type(exc).__name__)
            connected_page = {}
        try:
            global_page = advisor_candidates(owner_id, connected=False, page=1) or {}
        except Exception as exc:  # noqa: BLE001
            logger.warning("pod_data_door.advisors_global_failed err=%s", type(exc).__name__)
            if not connected_page:
                raise
            global_page = {}
        connected_refs = {
            str(item.get("personRef") or "")
            for item in (connected_page.get("items") or [])
            if isinstance(item, dict) and item.get("personRef")
        }
        seen_keys: set[str] = set()
        advisors: list[dict[str, Any]] = []

        def _append_candidates(items: list[Any]) -> None:
            for item in items:
                if not isinstance(item, dict):
                    continue
                person_ref = _safe_advisor_identifier(item.get("personRef"))
                ria_profile_id = _safe_advisor_identifier(
                    item.get("riaProfileId") or item.get("ria_profile_id")
                )
                crd = str(item.get("crd") or "").strip()[:32] or None
                firm_val = item.get("firmName") or item.get("firm")
                clean_name = str(item.get("name") or "").strip()
                has_real_crd = bool(crd and any(ch.isdigit() for ch in crd))
                # Exclude dummy/placeholder test profiles with no numeric CRD, no firm, and a single-word lowercase name.
                if (
                    not has_real_crd
                    and not (firm_val and str(firm_val).strip())
                    and (not clean_name or (len(clean_name.split()) < 2 and clean_name.islower()))
                ):
                    continue
                dedupe_key = (crd or person_ref or clean_name).lower()
                if not dedupe_key or dedupe_key in seen_keys:
                    continue
                seen_keys.add(dedupe_key)
                profile_url = _safe_advisor_profile_url(
                    None,
                    ria_profile_id=ria_profile_id,
                    person_ref=person_ref,
                )
                raw_services = item.get("servicesOffered")
                clean_specialties = (
                    [
                        str(svc).strip()[:80]
                        for svc in raw_services[:20]
                        if svc is not None and str(svc).strip()
                    ]
                    if isinstance(raw_services, list)
                    else []
                )
                raw_certs_item = item.get("certifications")
                clean_certs = (
                    [
                        str(cert).strip()[:40]
                        for cert in raw_certs_item[:12]
                        if cert is not None and str(cert).strip()
                    ]
                    if isinstance(raw_certs_item, list)
                    else []
                )
                raw_item_rating = item.get("rating")
                clean_rating: float | None = None
                if isinstance(raw_item_rating, (int, float)) and not isinstance(
                    raw_item_rating, bool
                ):
                    parsed_r = float(raw_item_rating)
                    if 0.0 <= parsed_r <= 5.0:
                        clean_rating = round(parsed_r, 2)
                raw_item_reviews = item.get("reviewCount") or item.get("review_count") or 0
                try:
                    clean_review_count = max(0, min(100000, int(raw_item_reviews)))
                except (TypeError, ValueError):
                    clean_review_count = 0
                sec_val = item.get("secNumber")
                advisors.append(
                    {
                        "personRef": person_ref,
                        "riaProfileId": ria_profile_id,
                        "name": str(item.get("name") or "Verified advisor")[:160],
                        "firm": str(firm_val).strip()[:160]
                        if firm_val is not None and str(firm_val).strip()
                        else None,
                        "crd": crd,
                        "secNumber": str(sec_val).strip()[:32]
                        if sec_val is not None and str(sec_val).strip()
                        else None,
                        "locality": str(item.get("locality") or "").strip()[:120] or None,
                        "verified": bool(item.get("verified", True)),
                        "specialties": clean_specialties,
                        "certifications": clean_certs,
                        "rating": clean_rating,
                        "reviewCount": clean_review_count,
                        "feeStructure": _normalize_fee_structure(
                            item.get("feeStructure"),
                            fallback=item.get("feeSummary"),
                        ),
                        "commissionDisclosure": str(
                            item.get("commissionDisclosure")
                            or "Review Form ADV and FINRA BrokerCheck before engaging"
                        )[:240],
                        "bio": str(item.get("bio") or "")[:300] or None,
                        "profileUrl": profile_url,
                        "ready": bool(item.get("ready", True)),
                        "connected": bool(person_ref and person_ref in connected_refs),
                    }
                )
                if len(advisors) >= 50:
                    break

        for source_items in (connected_page.get("items") or [], global_page.get("items") or []):
            _append_candidates(source_items)
            if len(advisors) >= 50:
                break

        # If global empty-query discovery returned 0 real advisors (e.g. directory cap saturated
        # by test profiles), pull verified service-listed advisors so One Chat matches Finance
        # "Recommend advisor" parity.
        if not advisors:
            for svc in (
                "portfolio_management",
                "tax_planning",
                "retirement_planning",
                "estate_planning",
            ):
                try:
                    svc_page = advisor_candidates(owner_id, service=svc, page=1) or {}
                except Exception:  # noqa: BLE001
                    continue
                _append_candidates(svc_page.get("items") or [])
                if len(advisors) >= 50:
                    break

        active_requests: list[dict[str, Any]] = []
        try:
            hist = AdvisorReviewService().history(owner_id, current_ui=True) or {}
            for req in (hist.get("items") or [])[:30]:
                if not isinstance(req, dict):
                    continue
                raw_adv = req.get("advisor")
                adv_obj: dict[str, Any] = raw_adv if isinstance(raw_adv, dict) else {}
                raw_plan = req.get("plan")
                plan_obj: dict[str, Any] = raw_plan if isinstance(raw_plan, dict) else {}
                raw_meeting = req.get("meeting")
                meeting_obj: dict[str, Any] = raw_meeting if isinstance(raw_meeting, dict) else {}
                fee_summary = None
                if plan_obj:
                    amount_cents = plan_obj.get("amountCents") or plan_obj.get("priceCents")
                    if isinstance(amount_cents, int) and amount_cents >= 0:
                        fee_summary = f"${amount_cents / 100:,.2f} USD"
                active_requests.append(
                    {
                        "requestId": str(req.get("id") or req.get("requestId") or ""),
                        "advisorName": str(
                            adv_obj.get("name") or req.get("advisorName") or "Verified advisor"
                        ),
                        "advisorCrd": adv_obj.get("crd") or req.get("advisorCrd"),
                        "advisorPersonRef": adv_obj.get("personRef") or req.get("advisorPersonRef"),
                        "status": str(req.get("status") or "pending"),
                        "createdAt": req.get("createdAt"),
                        "updatedAt": req.get("updatedAt"),
                        "hasMeeting": bool(meeting_obj),
                        "hasPlanOffer": bool(plan_obj),
                        "feeSummary": fee_summary,
                    }
                )
        except Exception:  # noqa: BLE001
            pass

        return {
            "setupStatus": {
                "hasActiveAdvisor": any(r["status"] == "accepted" for r in active_requests),
                "activeReviewCount": sum(1 for r in active_requests if r["status"] == "accepted"),
                "pendingReviewCount": sum(1 for r in active_requests if r["status"] == "pending"),
                "connectedAdvisorCount": sum(1 for a in advisors if a["connected"]),
                "isVerifiedRiaOwner": False,
            },
            "advisors": advisors,
            "activeRequests": active_requests,
        }

    return await asyncio.to_thread(_collect)


async def _read_earnings(owner_id: str) -> dict[str, Any]:
    """Read owner's canonical earnings summary, request pricing tariffs, and payout history."""
    from hushh_mcp.services.scope_commerce import ScopeCommerceService

    service = ScopeCommerceService()
    earnings = await service.earnings(owner_user_id=owner_id)
    readiness = await service.readiness(viewer_user_id=owner_id)
    tariffs = await service.list_tariffs(owner_user_id=owner_id)
    activity_page = await service.activity(
        viewer_user_id=owner_id, view="transactions", cursor=None, limit=25
    )

    estimate_summary: dict[str, Any] | None = None
    try:
        from hushh_mcp.services.marketplace_information_service import MarketplaceInformationService

        est = await asyncio.wait_for(
            MarketplaceInformationService(strict_reads=False).earnings_summary(user_id=owner_id),
            timeout=5,
        )
        if isinstance(est, dict):
            estimate_summary = {
                "sliceCount": int(est.get("sliceCount") or 0),
                "pricedSliceCount": int(est.get("pricedSliceCount") or 0),
                "totalPotentialMonthlyCents": int(est.get("totalPotentialMonthlyCents") or 0),
                "pendingRequestCount": int(est.get("pendingRequestCount") or 0),
                "approvedBuyerCount": int(est.get("approvedBuyerCount") or 0),
                "interestedBuyerCount": int(est.get("interestedBuyerCount") or 0),
                "note": str(est.get("note") or "")[:300] or None,
            }
    except Exception:  # noqa: BLE001
        estimate_summary = None

    seller_block = readiness.get("seller") if isinstance(readiness, dict) else {}
    platform_block = readiness.get("platform") if isinstance(readiness, dict) else {}
    caps_block = readiness.get("capabilities") if isinstance(readiness, dict) else {}
    seller_status = str((seller_block or {}).get("status") or "not_onboarded")
    platform_status = str((platform_block or {}).get("status") or "disabled")

    payout_history: list[dict[str, Any]] = []
    for item in (activity_page or {}).get("items") or []:
        if not isinstance(item, dict):
            continue
        counterpart = item.get("counterpart")
        counterpart_label = (
            str(counterpart.get("label"))
            if isinstance(counterpart, dict) and counterpart.get("label")
            else None
        )
        payout_history.append(
            {
                "id": str(item.get("id") or ""),
                "kind": str(item.get("kind") or "withdrawal"),
                "status": str(item.get("status") or "pending"),
                "amountCents": int(item.get("amount_cents") or 0),
                "grossCents": int(item.get("gross_cents") or 0),
                "currency": str(item.get("currency") or "USD").upper(),
                "direction": str(item.get("direction") or "incoming"),
                "createdAt": item.get("created_at"),
                "scopeLabel": item.get("scope_label"),
                "counterpartLabel": counterpart_label,
            }
        )

    return {
        "summary": {
            "pendingCents": int((earnings or {}).get("pendingCents") or 0),
            "withdrawableCents": int((earnings or {}).get("withdrawableCents") or 0),
            "withdrawingCents": int((earnings or {}).get("withdrawingCents") or 0),
            "debtCents": int((earnings or {}).get("debtCents") or 0),
            "currency": str((earnings or {}).get("currency") or "USD").upper(),
            "payoutsEnabled": seller_status == "eligible" and platform_status == "ready",
            "sellerStatus": seller_status,
            "platformStatus": platform_status,
            "canSetPaidTariff": bool((caps_block or {}).get("set_paid_tariff")),
            "canSetFreeTariff": bool((caps_block or {}).get("set_free_tariff", True)),
            "reviewHref": "/one/profile/account",
            "estimate": estimate_summary,
        },
        "pricing": list(tariffs or []),
        "payoutHistory": payout_history,
    }


_READERS: dict[str, Callable[[str], Awaitable[dict[str, Any]]]] = {
    "marketplace": _read_marketplace,
    "nav": _read_nav,
    "feed": _read_feed,
    "location": _read_location,
    "location_summary": _read_location_summary,
    "messages": _read_messages,
    "circle_chat": _read_circle_chat,
    "advisors": _read_advisors,
    "earnings": _read_earnings,
    "email": _read_email,
    "calendar": _read_calendar,
}


async def run_pod_data_door_read(
    name: str,
    *,
    owner_id: str,
    calendar_read: CalendarReadOptions | None = None,
    marketplace_read: MarketplaceReadOptions | None = None,
    email_read: EmailReadOptions | None = None,
) -> dict[str, Any]:
    """Run an allow-listed read for ``owner_id`` and return its egress projection.

    Async so an OAuth-backed reader can await network I/O without blocking the
    hub. Raises ``KeyError`` for a name not in the registry -- the broker maps
    that to a refusal, never a fall-through that reads something adjacent.
    ``owner_id`` is the authenticated owner the broker resolved from the pod's
    identity and the per-turn scope; it is never a value the pod supplied for
    itself.
    """
    spec = POD_DATA_DOOR_READS.get(name)
    if spec is None:
        raise KeyError(name)
    if email_read is not None:
        if name != "email" or calendar_read is not None or marketplace_read is not None:
            raise ValueError("email options require email read")
        return await read_email_metadata(owner_id, email_read)
    if marketplace_read is not None:
        if name != "marketplace" or calendar_read is not None:
            raise ValueError("marketplace options require marketplace read")
        return await read_marketplace_metadata(owner_id, marketplace_read)
    if calendar_read is not None:
        if name != "calendar":
            raise ValueError("calendar options require calendar read")
        raw = await _read_calendar(owner_id, calendar_read)
        return project_calendar_read(raw, calendar_read)
    raw = await _READERS[name](owner_id)
    return spec.project(raw)


__all__ = [
    "PodDataDoorRead",
    "POD_DATA_DOOR_READS",
    "project_advisors_state",
    "project_circle_chat_state",
    "project_earnings_state",
    "project_feed_state",
    "project_location_state",
    "project_location_summary_state",
    "project_messages_state",
    "project_email_state",
    "run_pod_data_door_read",
]
