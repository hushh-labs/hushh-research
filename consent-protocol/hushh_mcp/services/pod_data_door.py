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
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Any, Awaitable, Callable, Literal, Optional

from pydantic import AwareDatetime, BaseModel, ConfigDict, Field, model_validator

from hushh_mcp.services.pod_email_read import EmailReadOptions, read_email_metadata
from hushh_mcp.services.pod_marketplace_read import (
    MarketplaceReadOptions,
    project_marketplace_read,
    read_marketplace_metadata,
)


class CalendarReadOptions(BaseModel):
    """Bounded primary-calendar reads; never owner selection or mutations."""

    model_config = ConfigDict(extra="forbid")
    operation: Literal["events", "availability", "openings"] = "events"
    start_at: AwareDatetime
    end_at: AwareDatetime
    duration_minutes: int | None = Field(default=None, ge=5, le=720)
    limit: int = Field(default=3, ge=1, le=20)
    event_limit: int = Field(default=100, ge=1, le=250)
    query: str | None = Field(default=None, max_length=512)

    @model_validator(mode="after")
    def bounded_window(self) -> "CalendarReadOptions":
        window = self.end_at - self.start_at
        if not timedelta(0) < window <= timedelta(days=31):
            raise ValueError("calendar window must be positive and at most 31 days")
        if self.operation == "openings" and self.duration_minutes is None:
            raise ValueError("opening duration required")
        if self.operation != "openings" and self.duration_minutes is not None:
            raise ValueError("duration only applies to openings")
        if self.operation != "events" and (self.query is not None or self.event_limit != 100):
            raise ValueError("query and event_limit only apply to events")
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

#: Someone asking the owner for access. ``requesterMaskedPhone`` is dropped like
#: every other masked-phone join; the display name and message are what the
#: specialist needs to answer "who is requesting access to my location".
_LOCATION_REQUEST_KEEP = (
    "id",
    "ownerUserId",
    "requesterUserId",
    "requesterDisplayName",
    "referredByUserId",
    "status",
    "message",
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
    result = project_calendar_state(raw)
    result.update(
        range_start=options.start_at.isoformat(),
        range_end=options.end_at.isoformat(),
        operation=options.operation,
    )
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
        if options and options.operation == "availability":
            listed = await service.freebusy(user_id=owner_id, start_at=start_at, end_at=end_at)
        elif options and options.operation == "openings":
            listed = await service.find_openings(
                user_id=owner_id,
                start_at=start_at,
                end_at=end_at,
                duration_minutes=int(options.duration_minutes or 0),
                limit=options.limit,
            )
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


_READERS: dict[str, Callable[[str], Awaitable[dict[str, Any]]]] = {
    "marketplace": _read_marketplace,
    "nav": _read_nav,
    "feed": _read_feed,
    "location": _read_location,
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
    "project_feed_state",
    "project_location_state",
    "project_email_state",
    "run_pod_data_door_read",
]
