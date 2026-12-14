# hushh_mcp/consent/subscriptions.py
"""
The Information Subscription object.

Until now the consent backend had exactly one flow primitive: a single-scope,
HMAC-signed, expiring, revocable token recorded in the append-only
consent_audit ledger. Product language called that a subscription, but no
subscription object existed: nothing bound a piece of information, a scope, a
term with a cadence, and a price into one owner-granted, renewable, revocable
whole.

This module is that object, as pure domain logic with no database or
transport imports. The service layer (hushh_mcp.services.
information_subscription_service) persists it, backs it with the existing
token primitive, and writes every lifecycle transition to consent_audit.

Doctrine carried by this module:

  - A connection carries no scopes. Nothing here reads or writes the
    connection layer; a subscription is a separate, per-piece grant.
  - Every grant has four parts: the piece of information, the scope of use,
    the term, and the price. All four are required, and changing any one of
    them is a new grant, never an edit. ``ensure_same_grant`` enforces that.
  - Ownership never transfers. The owner is set at creation and there is no
    transition that changes it.
  - Revocation is the owner's, takes effect on the flow immediately, and is
    final: a revoked subscription cannot be renewed, only replaced by a new
    subscription under a new grant.
"""

from __future__ import annotations

import enum
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Optional


class SubscriptionError(RuntimeError):
    """Base class for subscription domain failures."""


class GrantIncompleteError(SubscriptionError):
    """One or more of the four grant parts (piece, scope, term, price) is missing."""


class GrantChangedError(SubscriptionError):
    """A renewal tried to change one of the four grant parts.

    Changing the piece, the scope, the term's cadence, or the price is a new
    grant. The owner makes a new subscription instead of editing this one.
    """


class SubscriptionNotLiveError(SubscriptionError):
    """A flow was attempted under a subscription that is not live right now."""


class InvalidTransitionError(SubscriptionError):
    """A lifecycle transition that the current status does not allow."""


class Cadence(str, enum.Enum):
    """How the price of a subscription is charged, and how renewal extends it.

    The cadence is part of the grant. ``period`` is the length one renewal
    adds to the term. A monthly period is a nominal 30 days; the stored term
    boundaries, not the cadence, are what gate the flow.
    """

    ONCE = "once"
    PER_SECOND = "per_second"
    HOURLY = "hourly"
    DAILY = "daily"
    WEEKLY = "weekly"
    MONTHLY = "monthly"

    @property
    def period(self) -> Optional[timedelta]:
        return {
            Cadence.ONCE: None,
            Cadence.PER_SECOND: timedelta(seconds=1),
            Cadence.HOURLY: timedelta(hours=1),
            Cadence.DAILY: timedelta(days=1),
            Cadence.WEEKLY: timedelta(weeks=1),
            Cadence.MONTHLY: timedelta(days=30),
        }[self]


class SubscriptionStatus(str, enum.Enum):
    ACTIVE = "active"
    REVOKED = "revoked"
    EXPIRED = "expired"


@dataclass(frozen=True)
class SubscriptionGrant:
    """The four parts of one grant. Frozen: a grant is never edited in place."""

    piece_ref: str
    scope: str
    cadence: Cadence
    price_amount_cents: int
    price_currency: str = "USD"

    def validate(self) -> None:
        if not str(self.piece_ref or "").strip():
            raise GrantIncompleteError("A subscription grant requires a piece of information.")
        if not str(self.scope or "").strip():
            raise GrantIncompleteError("A subscription grant requires a scope.")
        if self.cadence is None:
            raise GrantIncompleteError("A subscription grant requires a term cadence.")
        if self.price_amount_cents is None:
            raise GrantIncompleteError("A subscription grant requires a price.")
        if int(self.price_amount_cents) < 0:
            raise GrantIncompleteError("A subscription price cannot be negative.")
        currency = str(self.price_currency or "").strip()
        if len(currency) != 3 or not currency.isalpha():
            raise GrantIncompleteError("A subscription price requires a 3 letter currency code.")


@dataclass
class InformationSubscription:
    """One piece of information, flowing to one subscriber, under one grant."""

    subscription_id: str
    owner_user_id: str
    subscriber_id: str
    grant: SubscriptionGrant
    consent_request_id: str
    term_starts_at: datetime
    term_ends_at: datetime
    status: SubscriptionStatus = SubscriptionStatus.ACTIVE
    consent_token: Optional[str] = None
    created_at: datetime = field(default_factory=lambda: datetime.now(tz=timezone.utc))
    updated_at: datetime = field(default_factory=lambda: datetime.now(tz=timezone.utc))
    revoked_at: Optional[datetime] = None
    expired_at: Optional[datetime] = None

    def validate(self) -> None:
        self.grant.validate()
        if not str(self.owner_user_id or "").strip():
            raise GrantIncompleteError("A subscription requires an owner.")
        if not str(self.subscriber_id or "").strip():
            raise GrantIncompleteError("A subscription requires a subscriber.")
        if self.owner_user_id == self.subscriber_id:
            raise GrantIncompleteError("An owner cannot subscribe to their own information.")
        if not str(self.consent_request_id or "").strip():
            raise GrantIncompleteError("A subscription must be issued under an existing consent grant.")
        if self.term_starts_at is None or self.term_ends_at is None:
            raise GrantIncompleteError("A subscription grant requires a term.")
        if self.term_ends_at <= self.term_starts_at:
            raise GrantIncompleteError("A subscription term must end after it starts.")

    # ------------------------------------------------------------------
    # Flow gate
    # ------------------------------------------------------------------

    def is_live(self, now: datetime) -> bool:
        """True only while the grant stands and the term is running."""
        return (
            self.status is SubscriptionStatus.ACTIVE
            and self.term_starts_at <= now < self.term_ends_at
        )

    def ensure_flow_allowed(self, now: datetime) -> None:
        """Raise unless a flow may happen under this subscription right now."""
        if self.status is SubscriptionStatus.REVOKED:
            raise SubscriptionNotLiveError("This subscription has been revoked by its owner.")
        if self.status is SubscriptionStatus.EXPIRED:
            raise SubscriptionNotLiveError("This subscription has expired.")
        if now < self.term_starts_at:
            raise SubscriptionNotLiveError("This subscription term has not started yet.")
        if now >= self.term_ends_at:
            raise SubscriptionNotLiveError("This subscription term has ended.")

    # ------------------------------------------------------------------
    # Lifecycle transitions. The service layer persists each one and writes
    # it to consent_audit; these methods only guard and mutate state.
    # ------------------------------------------------------------------

    def ensure_same_grant(self, candidate: SubscriptionGrant) -> None:
        """Renewal keeps the grant. Any changed part is a new grant."""
        current = self.grant
        changed = []
        if candidate.piece_ref != current.piece_ref:
            changed.append("piece")
        if candidate.scope != current.scope:
            changed.append("scope")
        if candidate.cadence is not current.cadence:
            changed.append("term cadence")
        if int(candidate.price_amount_cents) != int(current.price_amount_cents) or (
            str(candidate.price_currency).upper() != str(current.price_currency).upper()
        ):
            changed.append("price")
        if changed:
            raise GrantChangedError(
                "Renewal cannot change the grant ("
                + ", ".join(changed)
                + "). A changed grant is a new subscription."
            )

    def renew(self, now: datetime) -> None:
        """Extend the term by one cadence period, under the same grant.

        Allowed from active (extends the running term) and from expired (the
        owner grants the same subscription again, starting now). Never from
        revoked: revocation is final.
        """
        if self.status is SubscriptionStatus.REVOKED:
            raise InvalidTransitionError(
                "A revoked subscription cannot be renewed. The owner grants a new subscription instead."
            )
        period = self.grant.cadence.period
        if period is None:
            raise InvalidTransitionError("A once subscription has no renewal. It is granted again as a new subscription.")
        if self.status is SubscriptionStatus.EXPIRED or now >= self.term_ends_at:
            self.term_starts_at = now
            self.term_ends_at = now + period
            self.expired_at = None
        else:
            self.term_ends_at = self.term_ends_at + period
        self.status = SubscriptionStatus.ACTIVE
        self.updated_at = now

    def revoke(self, now: datetime) -> None:
        """The owner's stop. Takes effect on the flow immediately and is final."""
        if self.status is SubscriptionStatus.REVOKED:
            raise InvalidTransitionError("This subscription is already revoked.")
        self.status = SubscriptionStatus.REVOKED
        self.revoked_at = now
        self.updated_at = now

    def expire(self, now: datetime) -> None:
        """End the subscription because its term has run out."""
        if self.status is not SubscriptionStatus.ACTIVE:
            raise InvalidTransitionError(
                f"Only an active subscription can expire (current status: {self.status.value})."
            )
        if now < self.term_ends_at:
            raise InvalidTransitionError("This subscription term has not ended yet.")
        self.status = SubscriptionStatus.EXPIRED
        self.expired_at = now
        self.updated_at = now
