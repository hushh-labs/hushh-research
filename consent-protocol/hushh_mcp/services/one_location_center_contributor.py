"""One Location -> Consent Center contributor.

Maps the coordinate-free DTO returned by
``OneLocationAgentService.list_state`` into the shared ``ConsentCenterEntry``
shape consumed by the ``/one/consent`` Consent Manager (Requests / Active Access /
History tabs) and the notification bell summary.

Design rules (see docs/roadmap/one-location-consent-center-integration-plan.md):

* Reuse the Location service projections -- do NOT issue raw SQL here.
  ``list_state`` already assembles every location surface and never returns
  coordinates (those live only inside encrypted envelopes via
  ``view_latest_envelope``).
* Every emitted entry is coordinate-free. ``_assert_coordinate_free`` re-checks
  each metadata dict against the location agent's own redaction guards and
  raises if any coordinate-like key leaks in.
* The frontend recognizes these rows via
  ``metadata.request_source`` starting with ``one_location`` (see
  ``hushh-webapp/lib/consent/location-consent.ts``).

This module is pure mapping logic and is safe to unit test in isolation.
"""

from __future__ import annotations

import logging
from datetime import datetime
from typing import Any

from hushh_mcp.services.consent_history_clear import drop_cleared_entries
from hushh_mcp.services.one_location_agent_service import (
    COORDINATE_METADATA_KEYS,
    OneLocationAgentService,
    _contains_plaintext_location_key,
)

logger = logging.getLogger(__name__)

# Capability scope family for live location viewing. Kept as a constant so the
# consent center, scope catalog, and tests agree on one string.
LOCATION_VIEW_SCOPE = "cap.location.live.view"

_ACTIVE_GRANT_STATUSES = {"active", "approved", "granted"}
_PENDING_REQUEST_STATUSES = {"pending", "request_pending", "sent"}

# Human-facing labels + scope descriptions per share kind so the Consent Manager
# can render an "SMS" / "Check-In" / "Share" tag and an accurate one-line
# description instead of the same generic copy for every location grant.
_SHARE_KIND_LABEL = {
    "sos": "SMS",
    "check_in": "Check-In",
    "share": "Share",
}
_SHARE_KIND_SCOPE_DESCRIPTION = {
    "sos": "SMS · Save my soul live location",
    "check_in": "Check-in live location",
    "share": "Live location sharing",
}


def _safe_str(value: Any) -> str:
    return str(value or "").strip()


def _ended_at(record: dict[str, Any]) -> Any:
    """When a finished share or link ended, or None when that is not known."""
    status = _safe_str(record.get("status"))
    if status == "expired":
        return record.get("expiresAt")
    if status in {"revoked", "denied", "cancelled"}:
        return record.get("revokedAt") or record.get("updatedAt")
    return None


def _coerce_metadata(metadata: dict[str, Any]) -> dict[str, Any]:
    """Assert a metadata dict is coordinate-free, then return it unchanged.

    Mirrors the location agent's outbound guard so the consent center can never
    surface latitude/longitude/address/map data even if an upstream payload
    regresses.
    """
    for key in metadata:
        normalized = str(key or "").strip().lower()
        if normalized in COORDINATE_METADATA_KEYS:
            raise ValueError(
                f"one_location consent entry metadata contains forbidden coordinate key: {key}"
            )
    for value in metadata.values():
        if isinstance(value, str) and _contains_plaintext_location_key(value):
            raise ValueError(
                "one_location consent entry metadata contains a plaintext location value"
            )
    return metadata


class OneLocationCenterContributor:
    """Maps ``OneLocationAgentService.list_state`` into ConsentCenterEntry dicts."""

    def __init__(
        self,
        location_service: OneLocationAgentService | None = None,
        *,
        read_only: bool = False,
        require_complete: bool = False,
    ) -> None:
        self._require_complete = require_complete
        self._location = location_service or OneLocationAgentService()
        self._read_only = read_only

    # ----- public API ----------------------------------------------------

    def collect(self, user_id: str) -> dict[str, list[dict[str, Any]]]:
        return self._collect(user_id, counts_only=False)

    def _collect(self, user_id: str, *, counts_only: bool) -> dict[str, list[dict[str, Any]]]:
        """Return location-derived consent entries grouped by surface bucket.

        Buckets match ConsentCenterResponse keys so the caller can concatenate
        directly: ``incoming_requests``, ``outgoing_requests``,
        ``active_grants``, ``history``, ``invites``.
        """
        normalized_user = _safe_str(user_id)
        if not normalized_user:
            return self._empty()
        try:
            if self._require_complete:
                state = self._location.list_state(
                    user_id=normalized_user,
                    require_complete=True,
                    **({"read_only": True} if self._read_only else {}),
                )
            elif counts_only:
                state = self._location.list_consent_state(user_id=normalized_user)
            else:
                state = self._location.list_state(
                    user_id=normalized_user,
                    **({"read_only": True} if self._read_only else {}),
                )
        except Exception as exc:  # never let location break the consent surface
            if self._require_complete:
                raise
            logger.warning(
                "one_location.consent_center.list_state_failed user=%s error=%s",
                normalized_user,
                exc,
            )
            return self._empty()

        return {
            "incoming_requests": self._incoming_requests(state, normalized_user),
            "outgoing_requests": self._outgoing_requests(state, normalized_user),
            "active_grants": self._active_grants(state, normalized_user),
            "history": self._history(state, normalized_user),
            "invites": self._invites(state, normalized_user),
        }

    def counts(self, user_id: str, cleared_at: datetime | None = None) -> dict[str, int]:
        """Surface counts for the consent summary endpoint."""
        buckets = self._collect(user_id, counts_only=True)
        return {
            "pending": len(buckets["incoming_requests"]),
            "active": len(buckets["active_grants"]),
            "previous": len(drop_cleared_entries(buckets["history"], cleared_at)),
        }

    # ----- mappers -------------------------------------------------------

    def _incoming_requests(self, state: dict[str, Any], user_id: str) -> list[dict[str, Any]]:
        entries: list[dict[str, Any]] = []
        for request in state.get("requests") or []:
            if _safe_str(request.get("ownerUserId")) != user_id:
                continue
            if _safe_str(request.get("status")) not in _PENDING_REQUEST_STATUSES:
                continue
            entries.append(
                self._request_entry(
                    request,
                    kind="incoming_request",
                    section="approvals",
                    counterpart_id=_safe_str(request.get("requesterUserId")),
                    counterpart_label=_safe_str(request.get("requesterDisplayName"))
                    or "Someone in your One Network",
                )
            )
        for invite in state.get("circleMemberInvites") or []:
            if _safe_str(invite.get("inviteeUserId")) != user_id:
                continue
            if _safe_str(invite.get("status")) != "pending":
                continue
            entries.append(self._circle_member_invite_entry(invite))
        return entries

    def _outgoing_requests(self, state: dict[str, Any], user_id: str) -> list[dict[str, Any]]:
        entries: list[dict[str, Any]] = []
        for request in state.get("requests") or []:
            if _safe_str(request.get("requesterUserId")) != user_id:
                continue
            if _safe_str(request.get("ownerUserId")) == user_id:
                continue
            status = _safe_str(request.get("status"))
            kind = "outgoing_request" if status in _PENDING_REQUEST_STATUSES else "history"
            entries.append(
                self._request_entry(
                    request,
                    kind=kind,
                    section="my_requests",
                    counterpart_id=_safe_str(request.get("ownerUserId")),
                    counterpart_label=_safe_str(request.get("ownerDisplayName"))
                    or "Location owner",
                )
            )
        return entries

    def _active_grants(self, state: dict[str, Any], user_id: str) -> list[dict[str, Any]]:
        entries: list[dict[str, Any]] = []
        # Owner side: people who can see me.
        for grant in state.get("ownerGrants") or []:
            if _safe_str(grant.get("status")) not in _ACTIVE_GRANT_STATUSES:
                continue
            entries.append(
                self._grant_entry(
                    grant,
                    section="people",
                    counterpart_id=_safe_str(grant.get("recipientUserId")),
                    counterpart_label=_safe_str(grant.get("recipientDisplayName"))
                    or "A trusted person",
                )
            )
        # Recipient side: shared with me.
        for grant in state.get("receivedGrants") or []:
            if _safe_str(grant.get("status")) not in _ACTIVE_GRANT_STATUSES:
                continue
            entries.append(
                self._grant_entry(
                    grant,
                    section="shared",
                    counterpart_id=_safe_str(grant.get("ownerUserId")),
                    counterpart_label=_safe_str(grant.get("ownerDisplayName"))
                    or "A trusted person",
                )
            )
        # Active public links.
        for invite in state.get("publicInvites") or []:
            if _safe_str(invite.get("status")) != "active":
                continue
            entries.append(self._public_invite_entry(invite, kind="active_grant"))
        return entries

    def _history(self, state: dict[str, Any], user_id: str) -> list[dict[str, Any]]:
        entries: list[dict[str, Any]] = []
        terminal = {"revoked", "expired", "denied", "cancelled"}
        for bucket in ("ownerGrants", "receivedGrants"):
            for grant in state.get(bucket) or []:
                if _safe_str(grant.get("status")) not in terminal:
                    continue
                is_owner = bucket == "ownerGrants"
                entries.append(
                    self._grant_entry(
                        grant,
                        section="shared" if not is_owner else "people",
                        counterpart_id=_safe_str(
                            grant.get("recipientUserId") if is_owner else grant.get("ownerUserId")
                        ),
                        counterpart_label=_safe_str(
                            grant.get("recipientDisplayName")
                            if is_owner
                            else grant.get("ownerDisplayName")
                        )
                        or "A trusted person",
                        kind="history",
                    )
                )
        for invite in state.get("publicInvites") or []:
            if _safe_str(invite.get("status")) in {"revoked", "expired"}:
                entries.append(self._public_invite_entry(invite, kind="history"))
        if self._require_complete:
            # Memory inventory retains durable requests and invitations after resolution.
            for request in state.get("requests") or []:
                if (
                    _safe_str(request.get("ownerUserId")) == user_id
                    and _safe_str(request.get("status")) not in _PENDING_REQUEST_STATUSES
                ):
                    entries.append(
                        self._request_entry(
                            request,
                            kind="history",
                            section="approvals",
                            counterpart_id=_safe_str(request.get("requesterUserId")),
                            counterpart_label="Location requester",
                        )
                    )
            entries.extend(self._invites(state, user_id))
            for invite in state.get("circleMemberInvites") or []:
                if (
                    _safe_str(invite.get("status")) != "pending"
                    or _safe_str(invite.get("inviteeUserId")) != user_id
                ):
                    entries.append(self._circle_member_invite_entry(invite))
        return entries

    def _invites(self, state: dict[str, Any], user_id: str) -> list[dict[str, Any]]:
        entries: list[dict[str, Any]] = []
        for invite in state.get("circleInvites") or []:
            status = _safe_str(invite.get("status"))
            entries.append(
                {
                    "id": f"one_location_circle:{_safe_str(invite.get('id'))}",
                    "kind": "invite",
                    "status": status or "active",
                    "action": "INVITE",
                    "scope": LOCATION_VIEW_SCOPE,
                    "scope_description": "Invite to One Location",
                    "counterpart_type": "investor",
                    "counterpart_id": None,
                    "counterpart_label": "Invite to One",
                    "issued_at": invite.get("createdAt"),
                    "expires_at": invite.get("expiresAt"),
                    "metadata": _coerce_metadata(
                        {
                            "request_source": "one_location_circle_invite",
                            "section": "people",
                        }
                    ),
                }
            )
        return entries

    # ----- entry builders ------------------------------------------------

    def _grant_entry(
        self,
        grant: dict[str, Any],
        *,
        section: str,
        counterpart_id: str,
        counterpart_label: str,
        kind: str = "active_grant",
    ) -> dict[str, Any]:
        grant_id = _safe_str(grant.get("id"))
        duration_hours = grant.get("durationHours")
        # Distinguish an emergency SOS share from a friendly Check-In from a plain
        # location share so the Consent Manager can tag + describe each row
        # accurately (instead of every location grant reading the same). The share
        # kind + optional human message are already coordinate-free on the grant
        # payload (see OneLocationAgentService._grant_payload).
        share_kind = _safe_str(grant.get("shareKind")) or "share"
        share_message = _safe_str(grant.get("shareMessage"))
        scope_description = _SHARE_KIND_SCOPE_DESCRIPTION.get(
            share_kind, _SHARE_KIND_SCOPE_DESCRIPTION["share"]
        )
        metadata = _coerce_metadata(
            {
                "request_source": "one_location_share_grant",
                "section": section,
                "grant_id": grant_id,
                "requester_label": counterpart_label,
                "share_kind": share_kind,
                "share_kind_label": _SHARE_KIND_LABEL.get(share_kind, _SHARE_KIND_LABEL["share"]),
                **({"share_message": share_message} if share_message else {}),
                **({"duration_label": _duration_label(duration_hours)} if duration_hours else {}),
            }
        )
        return {
            "id": f"one_location_grant:{grant_id}",
            "kind": kind,
            "status": _safe_str(grant.get("status")) or "active",
            "action": "CONSENT_GRANTED",
            "scope": LOCATION_VIEW_SCOPE,
            "scope_description": scope_description,
            "counterpart_type": "investor",
            "counterpart_id": counterpart_id or None,
            "counterpart_label": counterpart_label,
            "issued_at": grant.get("createdAt") or grant.get("updatedAt"),
            "expires_at": grant.get("expiresAt"),
            "ended_at": _ended_at(grant),
            "metadata": metadata,
        }

    def _request_entry(
        self,
        request: dict[str, Any],
        *,
        kind: str,
        section: str,
        counterpart_id: str,
        counterpart_label: str,
    ) -> dict[str, Any]:
        request_id = _safe_str(request.get("id"))
        # The amount asked for travels with the row, so the Consent Manager can
        # say "3 hours more" on the same request the popup and the feed are
        # already naming. An entry that omitted it left the owner approving a
        # duration only one of the three surfaces had ever mentioned.
        is_extension = bool(request.get("isExtension")) or bool(
            _safe_str(request.get("extendsGrantId"))
        )
        duration_label = _duration_label(request.get("requestedDurationHours"))
        until_stopped = _safe_str(request.get("requestedDurationMode")) == "until_stopped"
        amount = "for as long as they need" if until_stopped else duration_label
        metadata = _coerce_metadata(
            {
                "request_source": "one_location_access_request",
                "section": section,
                "request_id": request_id,
                "requester_label": counterpart_label,
                "is_extension": is_extension,
                **({"requested_duration_label": amount} if amount else {}),
                **(
                    {"requested_duration_hours": request.get("requestedDurationHours")}
                    if request.get("requestedDurationHours") is not None
                    else {}
                ),
                **(
                    {"requested_duration_mode": _safe_str(request.get("requestedDurationMode"))}
                    if request.get("requestedDurationMode")
                    else {}
                ),
            }
        )
        if is_extension:
            scope_description = (
                f"More live location time requested ({amount})"
                if amount
                else "More live location time requested"
            )
        else:
            scope_description = (
                f"Live location access request ({amount})"
                if amount
                else "Live location access request"
            )
        return {
            "id": f"one_location_request:{request_id}",
            "kind": kind,
            "status": _safe_str(request.get("status")) or "pending",
            "action": "REQUESTED",
            "scope": LOCATION_VIEW_SCOPE,
            "scope_description": scope_description,
            "counterpart_type": "investor",
            "counterpart_id": counterpart_id or None,
            "counterpart_label": counterpart_label,
            "request_id": request_id,
            "issued_at": request.get("requestedAt"),
            **({"expires_at": request.get("expiresAt")} if self._require_complete else {}),
            "reason": _safe_str(request.get("message")) or None,
            "metadata": metadata,
        }

    def _public_invite_entry(self, invite: dict[str, Any], *, kind: str) -> dict[str, Any]:
        invite_id = _safe_str(invite.get("id"))
        metadata = _coerce_metadata(
            {
                "request_source": "one_location_public_invite",
                "section": "public_responses",
            }
        )
        return {
            "id": f"one_location_public:{invite_id}",
            "kind": kind,
            "status": _safe_str(invite.get("status")) or "active",
            "action": "CONSENT_GRANTED",
            "scope": LOCATION_VIEW_SCOPE,
            "scope_description": "Public location link",
            "counterpart_type": "self",
            "counterpart_id": None,
            "counterpart_label": "Public location link",
            "issued_at": invite.get("createdAt") or invite.get("updatedAt"),
            "expires_at": invite.get("expiresAt"),
            "ended_at": _ended_at(invite),
            "metadata": metadata,
        }

    def _circle_member_invite_entry(self, invite: dict[str, Any]) -> dict[str, Any]:
        """Project membership consent without manufacturing location authority."""

        invite_id = _safe_str(invite.get("id"))
        circle_id = _safe_str(invite.get("circleId"))
        circle_name = _safe_str(invite.get("circleName")) or "a Circle"
        inviter_id = _safe_str(invite.get("inviterUserId"))
        inviter_label = _safe_str(invite.get("inviterDisplayName")) or "Someone in your One Network"
        request_url = f"/one/location?tab=people&circleInviteId={invite_id}"
        metadata = _coerce_metadata(
            {
                "request_source": "one_location_circle_member_invite",
                "workflow_kind": "circle_membership",
                "section": "people",
                "invite_id": invite_id,
                "circle_id": circle_id,
                "circle_name": circle_name,
                "circle_kind": _safe_str(invite.get("circleKind")),
                "requester_label": inviter_label,
            }
        )
        return {
            "id": f"one_location_circle_member_invite:{invite_id}",
            # This is intentionally an invite, not a location access request.
            # It belongs in the contributor's incoming/pending bucket so the
            # investor Consent Manager can discover it without exposing the
            # generic Allow/Don't allow location-grant controls.
            "kind": "invite",
            "status": (_safe_str(invite.get("status")) or "pending")
            if self._require_complete
            else "pending",
            "action": "CIRCLE_MEMBER_INVITED",
            "scope": None,
            "scope_description": f"Invitation to join {circle_name}",
            "counterpart_type": "investor",
            "counterpart_id": inviter_id or None,
            "counterpart_label": inviter_label,
            "request_id": invite_id,
            "request_url": request_url,
            "issued_at": invite.get("createdAt"),
            "expires_at": invite.get("expiresAt"),
            "reason": f"{inviter_label} invited you to join {circle_name}.",
            "metadata": metadata,
        }

    @staticmethod
    def _empty() -> dict[str, list[dict[str, Any]]]:
        return {
            "incoming_requests": [],
            "outgoing_requests": [],
            "active_grants": [],
            "history": [],
            "invites": [],
        }


def _duration_label(duration_hours: Any) -> str:
    try:
        hours = float(duration_hours)
    except (TypeError, ValueError):
        return ""
    if hours <= 0:
        return ""
    if hours < 1:
        minutes = int(round(hours * 60))
        return f"{minutes} min"
    if hours % 24 == 0:
        days = int(hours // 24)
        return f"{days} day" if days == 1 else f"{days} days"
    whole = int(hours) if hours.is_integer() else hours
    return f"{whole} hour" if whole == 1 else f"{whole} hours"
