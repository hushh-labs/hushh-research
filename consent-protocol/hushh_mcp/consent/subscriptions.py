# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""The Information Subscription object: pure domain rules, no I/O.

A connection carries no scopes. Every flow of a person's information is a
separate subscription the owner grants for one piece of information, to one
subscriber, for a stated scope, term and price. The four parts (piece, scope,
term, price) are all required. Changing any part is a new grant, never an
edit, so every value here is frozen and every transition returns a new value.

The owner is fixed when the subscription is issued; no transition can change
it. Revocation belongs to the owner, takes effect immediately and is final.
Persistence, the backing consent token and the consent_audit ledger live in
``hushh_mcp.services.information_subscription_service``.
"""

from __future__ import annotations

import calendar
import re
from dataclasses import dataclass, replace
from datetime import datetime, timedelta
from enum import StrEnum
from typing import Any

_CURRENCY = re.compile(r"^[A-Z]{3}$")

# The most one grant can be priced at: 1,000,000.00 in its currency. The
# database enforces the same ceiling (migration 507).
MAX_PRICE_AMOUNT_CENTS = 100_000_000


class SubscriptionError(RuntimeError):
    """A consumer-safe failure: ``message`` may be shown to the owner verbatim."""

    def __init__(self, code: str, message: str, *, status_code: int = 400) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.status_code = status_code


class Cadence(StrEnum):
    """How often the term renews. Part of the term, and so part of the grant."""

    ONCE = "once"
    PER_SECOND = "per_second"
    HOURLY = "hourly"
    DAILY = "daily"
    WEEKLY = "weekly"
    MONTHLY = "monthly"

    @property
    def max_term(self) -> timedelta:
        """How far ahead of now a term of this cadence may end, at issue and on renewal."""
        return _MAX_TERM[self]

    def advance(self, moment: datetime) -> datetime | None:
        """``moment`` plus one period; ``None`` for ``once``, which never renews."""
        fixed = {
            Cadence.PER_SECOND: timedelta(seconds=1),
            Cadence.HOURLY: timedelta(hours=1),
            Cadence.DAILY: timedelta(days=1),
            Cadence.WEEKLY: timedelta(weeks=1),
        }
        if self is Cadence.ONCE:
            return None
        if self is Cadence.MONTHLY:
            # Calendar month, clamped: Jan 31 + 1 month is Feb 28 (or 29).
            year, month = divmod(moment.month, 12)
            year += moment.year
            month += 1
            day = min(moment.day, calendar.monthrange(year, month)[1])
            return moment.replace(year=year, month=month, day=day)
        return moment + fixed[self]


_MAX_TERM = {
    Cadence.ONCE: timedelta(days=366),
    Cadence.PER_SECOND: timedelta(days=1),
    Cadence.HOURLY: timedelta(days=31),
    Cadence.DAILY: timedelta(days=366),
    Cadence.WEEKLY: timedelta(days=366),
    Cadence.MONTHLY: timedelta(days=366),
}


def _within_max_term(cadence: Cadence, ends: datetime, now: datetime) -> None:
    if ends - now > cadence.max_term:
        raise SubscriptionError(
            "SUBSCRIPTION_TERM_TOO_LONG",
            f"A {cadence.value} subscription's term can end at most "
            f"{cadence.max_term.days} day(s) from now.",
        )


class SubscriptionStatus(StrEnum):
    ACTIVE = "active"
    REVOKED = "revoked"
    EXPIRED = "expired"


def _required_text(value: Any, part: str) -> str:
    text = str(value or "").strip()
    if not text:
        raise SubscriptionError("SUBSCRIPTION_GRANT_INCOMPLETE", f"The grant requires {part}.")
    return text


def _aware(value: datetime | None, part: str) -> datetime:
    if value is None:
        raise SubscriptionError("SUBSCRIPTION_GRANT_INCOMPLETE", f"The grant requires {part}.")
    if value.tzinfo is None or value.utcoffset() is None:
        raise SubscriptionError(
            "SUBSCRIPTION_TERM_INVALID", f"The {part} must carry a timezone offset."
        )
    return value


@dataclass(frozen=True)
class SubscriptionGrant:
    """The piece, the scope, the term cadence and the price of one grant."""

    piece_ref: str
    scope: str
    cadence: Cadence
    price_amount_cents: int
    price_currency: str

    @classmethod
    def build(
        cls,
        *,
        piece_ref: Any,
        scope: Any,
        cadence: Any,
        price_amount_cents: Any,
        price_currency: Any,
    ) -> SubscriptionGrant:
        piece = _required_text(piece_ref, "a piece of information")
        normalized_scope = _required_text(scope, "a scope")
        try:
            normalized_cadence = Cadence(_required_text(cadence, "a term cadence"))
        except ValueError:
            raise SubscriptionError(
                "SUBSCRIPTION_TERM_INVALID",
                "The cadence must be one of: " + ", ".join(c.value for c in Cadence) + ".",
            ) from None
        if price_amount_cents is None or isinstance(price_amount_cents, bool):
            raise SubscriptionError("SUBSCRIPTION_GRANT_INCOMPLETE", "The grant requires a price.")
        if not isinstance(price_amount_cents, int) or not (
            0 <= price_amount_cents <= MAX_PRICE_AMOUNT_CENTS
        ):
            raise SubscriptionError(
                "SUBSCRIPTION_PRICE_INVALID",
                f"The price must be a whole number of cents from 0 to {MAX_PRICE_AMOUNT_CENTS}.",
            )
        currency = _required_text(price_currency, "a price currency").upper()
        if not _CURRENCY.match(currency):
            raise SubscriptionError(
                "SUBSCRIPTION_PRICE_INVALID", "The price currency must be a 3 letter ISO code."
            )
        return cls(piece, normalized_scope, normalized_cadence, price_amount_cents, currency)

    def changed_parts(self, other: SubscriptionGrant) -> list[str]:
        """Which of the four parts differ. The term's dates move on renewal; its cadence does not."""
        changed: list[str] = []
        if other.piece_ref != self.piece_ref:
            changed.append("piece")
        if other.scope != self.scope:
            changed.append("scope")
        if other.cadence is not self.cadence:
            changed.append("term")
        if (other.price_amount_cents, other.price_currency) != (
            self.price_amount_cents,
            self.price_currency,
        ):
            changed.append("price")
        return changed


@dataclass(frozen=True)
class InformationSubscription:
    subscription_id: str
    owner_user_id: str
    subscriber_id: str
    grant: SubscriptionGrant
    consent_request_id: str
    consent_token: str
    term_starts_at: datetime
    term_ends_at: datetime
    status: SubscriptionStatus
    created_at: datetime
    updated_at: datetime
    revoked_at: datetime | None = None
    expired_at: datetime | None = None

    # ---- issuance -----------------------------------------------------

    @staticmethod
    def validate_issue(
        *,
        owner_user_id: Any,
        subscriber_id: Any,
        consent_request_id: Any,
        cadence: Cadence,
        term_starts_at: datetime | None,
        term_ends_at: datetime | None,
        now: datetime,
    ) -> tuple[str, str, str, datetime, datetime]:
        """Check everything except the grant parts; return the normalized values."""
        owner = _required_text(owner_user_id, "an owner")
        subscriber = _required_text(subscriber_id, "a subscriber")
        if owner == subscriber:
            raise SubscriptionError(
                "SUBSCRIPTION_SELF_SUBSCRIBE", "An owner cannot subscribe to their own information."
            )
        request_id = _required_text(consent_request_id, "the consent grant it is issued under")
        starts = _aware(term_starts_at, "term start") if term_starts_at is not None else now
        ends = _aware(term_ends_at, "term end")
        if ends <= starts:
            raise SubscriptionError(
                "SUBSCRIPTION_TERM_INVALID", "The term must end after it starts."
            )
        if ends <= now:
            raise SubscriptionError("SUBSCRIPTION_TERM_INVALID", "The term has already ended.")
        _within_max_term(cadence, ends, now)
        return owner, subscriber, request_id, starts, ends

    # ---- flow gate ----------------------------------------------------

    def term_has_ended(self, now: datetime) -> bool:
        return now >= self.term_ends_at

    def flow_refusal(self, now: datetime) -> str | None:
        """Why no flow may happen now, or ``None`` when one may."""
        if self.status is SubscriptionStatus.REVOKED:
            return "SUBSCRIPTION_REVOKED"
        if self.status is SubscriptionStatus.EXPIRED or self.term_has_ended(now):
            return "SUBSCRIPTION_EXPIRED"
        if now < self.term_starts_at:
            return "SUBSCRIPTION_NOT_STARTED"
        return None

    # ---- transitions (each returns a new value) -----------------------

    def next_term(self, presented: SubscriptionGrant, now: datetime) -> tuple[datetime, datetime]:
        """The term a renewal under ``presented`` would give, or refuse the renewal."""
        if self.status is SubscriptionStatus.REVOKED:
            raise SubscriptionError(
                "SUBSCRIPTION_REVOKED",
                "A revoked subscription cannot be renewed. Grant a new one instead.",
                status_code=409,
            )
        changed = self.grant.changed_parts(presented)
        if changed:
            raise SubscriptionError(
                "SUBSCRIPTION_GRANT_CHANGED",
                "Renewal cannot change the "
                + ", ".join(changed)
                + ". A changed grant is a new subscription.",
                status_code=409,
            )
        # From expired (or a term that silently ran out) the same grant starts
        # again now; from a running term it extends by one period.
        lapsed = self.status is SubscriptionStatus.EXPIRED or self.term_has_ended(now)
        starts = now if lapsed else self.term_starts_at
        ends = self.grant.cadence.advance(now if lapsed else self.term_ends_at)
        if ends is None:
            raise SubscriptionError(
                "SUBSCRIPTION_NOT_RENEWABLE",
                "A once subscription does not renew. Grant a new one instead.",
                status_code=409,
            )
        # Early renewals cannot stack a term past the cadence's limit.
        _within_max_term(self.grant.cadence, ends, now)
        return starts, ends

    def renewed(
        self, term: tuple[datetime, datetime], consent_token: str, now: datetime
    ) -> InformationSubscription:
        return replace(
            self,
            term_starts_at=term[0],
            term_ends_at=term[1],
            consent_token=consent_token,
            status=SubscriptionStatus.ACTIVE,
            expired_at=None,
            updated_at=now,
        )

    def revoked(self, now: datetime) -> InformationSubscription:
        if self.status is SubscriptionStatus.REVOKED:
            raise SubscriptionError(
                "SUBSCRIPTION_REVOKED", "This subscription is already revoked.", status_code=409
            )
        return replace(self, status=SubscriptionStatus.REVOKED, revoked_at=now, updated_at=now)

    def expired(self, now: datetime) -> InformationSubscription:
        if self.status is not SubscriptionStatus.ACTIVE or not self.term_has_ended(now):
            raise SubscriptionError(
                "SUBSCRIPTION_NOT_EXPIRABLE",
                "Only an active subscription whose term has ended can expire.",
                status_code=409,
            )
        return replace(
            self, status=SubscriptionStatus.EXPIRED, expired_at=self.term_ends_at, updated_at=now
        )

    def as_of(self, now: datetime) -> InformationSubscription:
        """This subscription as it stands now: an ended term reads as expired before it is recorded."""
        if self.status is SubscriptionStatus.ACTIVE and self.term_has_ended(now):
            return replace(self, status=SubscriptionStatus.EXPIRED, expired_at=self.term_ends_at)
        return self

    def owner_view(self) -> dict[str, Any]:
        """What the owner sees. Never carries the bearer token."""
        return {
            "subscription_id": self.subscription_id,
            "subscriber_id": self.subscriber_id,
            "piece_ref": self.grant.piece_ref,
            "scope": self.grant.scope,
            "cadence": self.grant.cadence.value,
            "price_amount_cents": self.grant.price_amount_cents,
            "price_currency": self.grant.price_currency,
            "consent_request_id": self.consent_request_id,
            "term_starts_at": self.term_starts_at.isoformat(),
            "term_ends_at": self.term_ends_at.isoformat(),
            "status": self.status.value,
            "created_at": self.created_at.isoformat(),
            "updated_at": self.updated_at.isoformat(),
            "revoked_at": self.revoked_at.isoformat() if self.revoked_at else None,
            "expired_at": self.expired_at.isoformat() if self.expired_at else None,
        }
