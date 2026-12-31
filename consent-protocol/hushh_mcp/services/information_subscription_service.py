# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Information Subscription lifecycle: create, renew, revoke, expire, flow, transparency.

A subscription is issued under an existing, live consent grant and backed by
the existing consent token primitive. Every transition and every authorized
flow is appended to consent_audit in the same database transaction as the
subscription row change, so the owner's ledger and the subscription never
disagree.

Two deliberate choices, both about not disturbing existing consent state:

- Ledger rows written here carry the grant id in ``metadata.consent_request_id``
  and leave the ``request_id`` column empty. Several existing readers decide a
  grant's state from the latest ledger row for a request id, so a
  SUBSCRIPTION_FLOW row there would make a live grant read as not granted.
- A flow validates the presented token with ``validate_token`` (signature,
  expiry, scope, process revocation) and then binds it to the subscription
  row. ``validate_token_with_db`` is not used: it admits only a token that is
  itself the latest CONSENT_GRANTED row for its scope, which a subscription
  token never is. The subscription row is the durable, cross-instance
  authority: revoking or renewing it replaces what a flow must match.

Construct with explicit collaborators in tests. Defaults are wired lazily, so
importing this module needs no database.
"""

from __future__ import annotations

import contextlib
import hmac
import logging
import uuid
from contextlib import AbstractAsyncContextManager, asynccontextmanager
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, AsyncIterator, Callable, Protocol

from hushh_mcp.consent.subscriptions import (
    InformationSubscription,
    SubscriptionError,
    SubscriptionGrant,
    SubscriptionStatus,
)

logger = logging.getLogger(__name__)

SUBSCRIPTION_CREATED = "SUBSCRIPTION_CREATED"
SUBSCRIPTION_RENEWED = "SUBSCRIPTION_RENEWED"
SUBSCRIPTION_REVOKED = "SUBSCRIPTION_REVOKED"
SUBSCRIPTION_EXPIRED = "SUBSCRIPTION_EXPIRED"
SUBSCRIPTION_FLOW = "SUBSCRIPTION_FLOW"

_SHOPPING_READ_TIMEOUT_MS = 1500
_SHOPPING_AUDIT_WINDOW = 256


def _subscription_cursor(value: str | None) -> tuple[datetime, uuid.UUID] | None:
    if value is None:
        return None
    try:
        clock, key = value.split("|")
        stamp = datetime.fromisoformat(clock)
        if stamp.tzinfo is None:
            raise ValueError("timezone required")
        return stamp.astimezone(timezone.utc), uuid.UUID(key)
    except (ValueError, OverflowError) as exc:
        raise SubscriptionError(
            "INVALID_CURSOR", "Invalid shopping cursor.", status_code=422
        ) from exc


# Actions that decide whether a consent grant (one request id) is live.
_GRANT_STATE_ACTIONS = ("CONSENT_GRANTED", "REVOKED", "CONSENT_DENIED", "CANCELLED")


def _ms(moment: datetime) -> int:
    return int(moment.timestamp() * 1000)


def _utc_now() -> datetime:
    return datetime.now(tz=timezone.utc)


@dataclass(frozen=True)
class LedgerEntry:
    event_id: int
    issued_at: int


class SubscriptionStore(Protocol):
    def transaction(self) -> AbstractAsyncContextManager[Any]: ...

    async def insert(self, conn: Any, subscription: InformationSubscription) -> None: ...

    async def compare_and_set(
        self, conn: Any, current: InformationSubscription, updated: InformationSubscription
    ) -> bool:
        """Write ``updated`` only if the row still matches ``current``."""
        ...

    async def get(self, subscription_id: str) -> InformationSubscription | None: ...

    async def lock_for_flow(
        self, conn: Any, subscription_id: str
    ) -> InformationSubscription | None: ...

    async def list_for_owner(self, owner_user_id: str) -> list[InformationSubscription]: ...

    async def has_shopping_subscription(self, owner: str, subscription_id: uuid.UUID) -> bool: ...

    async def shopping_page(
        self, owner: str, cursor: tuple[datetime, uuid.UUID] | None, limit: int
    ) -> tuple[list[InformationSubscription], str | None]: ...

    async def flow_page(
        self, owner: str, ids: list[str], cursor: int | None, per_subscription: int
    ) -> tuple[list[dict[str, Any]], int | None]: ...

    async def list_due_for_expiry(
        self, now: datetime, limit: int
    ) -> list[InformationSubscription]: ...

    async def latest_grant_event(
        self, owner_user_id: str, consent_request_id: str
    ) -> dict[str, Any] | None: ...

    async def flow_events(self, owner_user_id: str) -> list[dict[str, Any]]: ...


class LedgerWriter(Protocol):
    async def append(self, event: dict[str, Any], connection: Any) -> LedgerEntry: ...

    async def mirror(self, event: dict[str, Any], entry: LedgerEntry) -> None:
        """Post-commit receipt mirror (flag-gated and fail-safe by default)."""
        ...


IssueToken = Callable[[str, str, str, int], str]
ValidateToken = Callable[[str, str], tuple[bool, str | None, Any]]
RevokeToken = Callable[[str], None]


class InformationSubscriptionService:
    def __init__(
        self,
        store: SubscriptionStore | None = None,
        ledger: LedgerWriter | None = None,
        *,
        issue_token: IssueToken | None = None,
        validate_token: ValidateToken | None = None,
        revoke_token: RevokeToken | None = None,
        clock: Callable[[], datetime] = _utc_now,
    ) -> None:
        self._store = store
        self._ledger = ledger
        self._issue = issue_token or _default_issue_token
        self._validate = validate_token or _default_validate_token
        self._revoke = revoke_token or _default_revoke_token
        self._clock = clock

    @property
    def store(self) -> SubscriptionStore:
        if self._store is None:
            self._store = PostgresSubscriptionStore()
        return self._store

    @property
    def ledger(self) -> LedgerWriter:
        if self._ledger is None:
            self._ledger = ConsentAuditLedgerWriter()
        return self._ledger

    # ---- create -------------------------------------------------------

    async def create(
        self,
        owner_user_id: str,
        *,
        subscriber_id: str | None,
        piece_ref: str | None,
        scope: str | None,
        cadence: str | None,
        price_amount_cents: int | None,
        price_currency: str | None,
        consent_request_id: str | None,
        term_ends_at: datetime | None,
        term_starts_at: datetime | None = None,
    ) -> InformationSubscription:
        now = self._clock()
        grant = SubscriptionGrant.build(
            piece_ref=piece_ref,
            scope=scope,
            cadence=cadence,
            price_amount_cents=price_amount_cents,
            price_currency=price_currency,
        )
        owner, subscriber, request_id, starts, ends = InformationSubscription.validate_issue(
            owner_user_id=owner_user_id,
            subscriber_id=subscriber_id,
            consent_request_id=consent_request_id,
            cadence=grant.cadence,
            term_starts_at=term_starts_at,
            term_ends_at=term_ends_at,
            now=now,
        )
        _refuse_internal_subscriber(subscriber, grant.scope)
        await self._require_live_grant(owner, subscriber, grant.scope, request_id, now)
        token = self._issue_backing_token(owner, subscriber, grant.scope, ends)
        subscription = InformationSubscription(
            subscription_id=str(uuid.uuid4()),
            owner_user_id=owner,
            subscriber_id=subscriber,
            grant=grant,
            consent_request_id=request_id,
            consent_token=token,
            term_starts_at=starts,
            term_ends_at=ends,
            status=SubscriptionStatus.ACTIVE,
            created_at=now,
            updated_at=now,
        )
        event = _ledger_event(subscription, SUBSCRIPTION_CREATED)
        # No token cleanup on failure: a token that never reached a row cannot
        # pass a flow, and tokens carry no nonce, so the same string could
        # already back another subscription (the UNIQUE conflict case).
        async with self.store.transaction() as conn:
            await self.store.insert(conn, subscription)
            entry = await self.ledger.append(event, conn)
        await self.ledger.mirror(event, entry)
        logger.info("subscription.created subscription_id=%s", subscription.subscription_id)
        return subscription

    # ---- renew --------------------------------------------------------

    async def renew(
        self,
        owner_user_id: str,
        subscription_id: str,
        *,
        piece_ref: str | None,
        scope: str | None,
        cadence: str | None,
        price_amount_cents: int | None,
        price_currency: str | None,
    ) -> InformationSubscription:
        """Renew under the same grant, restated by the owner. A changed part is refused."""
        presented = SubscriptionGrant.build(
            piece_ref=piece_ref,
            scope=scope,
            cadence=cadence,
            price_amount_cents=price_amount_cents,
            price_currency=price_currency,
        )
        current = await self._load_owned(owner_user_id, subscription_id)
        now = self._clock()
        if current.status is SubscriptionStatus.ACTIVE and current.term_has_ended(now):
            current = await self._expire_one(current, now)
        term = current.next_term(presented, now)
        await self._require_live_grant(
            current.owner_user_id,
            current.subscriber_id,
            current.grant.scope,
            current.consent_request_id,
            now,
        )
        token = self._issue_backing_token(
            current.owner_user_id, current.subscriber_id, current.grant.scope, term[1]
        )
        renewed = current.renewed(term, token, now)
        event = _ledger_event(
            renewed,
            SUBSCRIPTION_RENEWED,
            prior_term_ends_at=current.term_ends_at.isoformat(),
            renewed_from=current.status.value,
        )
        entry = await self._commit_transition(current, renewed, event)
        self._revoke(current.consent_token)
        await self.ledger.mirror(event, entry)
        return renewed

    # ---- revoke -------------------------------------------------------

    async def revoke(self, owner_user_id: str, subscription_id: str) -> InformationSubscription:
        """The owner's stop: immediate, final, and the backing token goes with it."""
        current = await self._load_owned(owner_user_id, subscription_id)
        now = self._clock()
        if current.status is SubscriptionStatus.ACTIVE and current.term_has_ended(now):
            current = await self._expire_one(current, now)
        revoked = current.revoked(now)
        backing_active = await self._grant_is_live(
            current.owner_user_id,
            current.subscriber_id,
            current.grant.scope,
            current.consent_request_id,
            now,
        )
        # Fail closed: the token stops in this process before the commit.
        self._revoke(current.consent_token)
        event = _ledger_event(revoked, SUBSCRIPTION_REVOKED, backing_grant_active=backing_active)
        entry = await self._commit_transition(current, revoked, event)
        await self.ledger.mirror(event, entry)
        return revoked

    # ---- expire -------------------------------------------------------

    async def expire_due(self, *, limit: int = 500) -> int:
        """Expire every active subscription whose term has ended. Returns how many."""
        now = self._clock()
        expired = 0
        for subscription in await self.store.list_due_for_expiry(now, limit):
            try:
                await self._expire_one(subscription, now)
            except SubscriptionError as exc:
                # Another worker or the owner moved it first; nothing to do.
                logger.info(
                    "subscription.expire_skipped subscription_id=%s code=%s",
                    subscription.subscription_id,
                    exc.code,
                )
                continue
            expired += 1
        return expired

    async def _expire_one(
        self, current: InformationSubscription, now: datetime
    ) -> InformationSubscription:
        expired = current.expired(now)
        event = _ledger_event(expired, SUBSCRIPTION_EXPIRED)
        entry = await self._commit_transition(current, expired, event)
        self._revoke(current.consent_token)
        await self.ledger.mirror(event, entry)
        return expired

    # ---- flow ---------------------------------------------------------

    async def authorize_flow(self, subscription_id: str, consent_token: str) -> LedgerEntry:
        """No live subscription, no flow. Each authorized flow is written to the ledger."""
        subscription = await self.store.get(str(subscription_id or "").strip())
        if subscription is None:
            raise _refused("SUBSCRIPTION_NOT_FOUND")
        now = self._clock()
        if subscription.status is SubscriptionStatus.ACTIVE and subscription.term_has_ended(now):
            # A concurrent writer may have moved it first; the flow is refused either way.
            with contextlib.suppress(SubscriptionError):
                await self._expire_one(subscription, now)
            raise _refused("SUBSCRIPTION_EXPIRED")
        refusal = subscription.flow_refusal(now)
        if refusal:
            raise _refused(refusal)
        presented = str(consent_token or "")
        if not hmac.compare_digest(presented.encode(), subscription.consent_token.encode()):
            raise _refused("SUBSCRIPTION_TOKEN_INVALID")
        valid, _reason, token = self._validate(presented, subscription.grant.scope)
        if (
            not valid
            or token is None
            or str(token.user_id) != subscription.owner_user_id
            or str(token.agent_id) != subscription.subscriber_id
        ):
            raise _refused("SUBSCRIPTION_TOKEN_INVALID")
        await self._require_live_grant(
            subscription.owner_user_id,
            subscription.subscriber_id,
            subscription.grant.scope,
            subscription.consent_request_id,
            now,
            status_code=403,
        )
        event = _ledger_event(
            subscription, SUBSCRIPTION_FLOW, piece_ref=subscription.grant.piece_ref
        )
        async with self.store.transaction() as conn:
            # Read the row again, share-locked, in the transaction that records
            # the flow. A revoke, renewal or expiry that committed after the
            # checks above is seen here; one that starts now waits for this
            # commit, so no flow is recorded after the owner's stop.
            locked = await self.store.lock_for_flow(conn, subscription.subscription_id)
            if locked is None:
                raise _refused("SUBSCRIPTION_NOT_FOUND")
            refusal = locked.flow_refusal(self._clock())
            if refusal:
                raise _refused(refusal)
            if locked.consent_token != subscription.consent_token:
                raise _refused("SUBSCRIPTION_TOKEN_INVALID")
            entry = await self.ledger.append(event, conn)
        await self.ledger.mirror(event, entry)
        return entry

    # ---- owner transparency -------------------------------------------

    async def list_for_owner(self, owner_user_id: str) -> list[InformationSubscription]:
        now = self._clock()
        return [item.as_of(now) for item in await self.store.list_for_owner(_owner(owner_user_id))]

    async def transparency_report(self, owner_user_id: str) -> list[dict[str, Any]]:
        """Per subscription: what flowed, to whom, when, and under what grant, from the ledger."""
        owner = _owner(owner_user_id)
        subscriptions = await self.list_for_owner(owner)
        flows: dict[str, list[dict[str, Any]]] = {}
        for row in await self.store.flow_events(owner):
            metadata = row.get("metadata") or {}
            flows.setdefault(str(metadata.get("subscription_id") or ""), []).append(
                {
                    "event_id": row.get("id"),
                    "what": {"scope": row.get("scope"), "piece_ref": metadata.get("piece_ref")},
                    "to_whom": row.get("agent_id"),
                    "when": datetime.fromtimestamp(
                        int(row["issued_at"]) / 1000, tz=timezone.utc
                    ).isoformat(),
                    "under_grant": metadata.get("consent_request_id"),
                }
            )
        return [
            {
                "subscription": subscription.owner_view(),
                "flows": flows.get(subscription.subscription_id, []),
            }
            for subscription in subscriptions
        ]

    async def shopping_report_page(
        self, owner_user_id: str, cursor: str | None, limit: int
    ) -> dict[str, Any]:
        owner = _owner(owner_user_id)
        limit = max(1, min(limit, 40))
        page, next_cursor = await self.store.shopping_page(
            owner, _subscription_cursor(cursor), limit
        )
        # Three visible events per subscription. The fourth is a continuation marker.
        ids = [sub.subscription_id for sub in page]
        grouped: dict[str, list[dict[str, Any]]] = {key: [] for key in ids}
        window_cursor = None
        if ids:
            events, window_cursor = await self.store.flow_page(owner, ids, None, 4)
            for event in events:
                grouped[event["subscription_id"]].append(_flow_view(event))
        now = self._clock()
        report = []
        for sub in page:
            flows = grouped[sub.subscription_id]
            report.append(
                {
                    "subscription": sub.as_of(now).owner_view(),
                    "flows": flows[:3],
                    "next_flow_cursor": flows[2]["event_id"] if len(flows) > 3 else window_cursor,
                }
            )
        return {
            "report": report,
            "next_cursor": next_cursor,
        }

    async def shopping_flow_page(
        self, owner_user_id: str, subscription_id: uuid.UUID, cursor: int | None, limit: int
    ) -> dict[str, Any]:
        owner = _owner(owner_user_id)
        if not await self.store.has_shopping_subscription(owner, subscription_id):
            raise SubscriptionError(
                "SUBSCRIPTION_NOT_FOUND", "No such subscription.", status_code=404
            )
        limit = max(1, min(limit, 40))
        rows, window_cursor = await self.store.flow_page(
            owner, [str(subscription_id)], cursor, limit + 1
        )
        return {
            "flows": [_flow_view(row) for row in rows[:limit]],
            "next_cursor": rows[limit - 1]["id"] if len(rows) > limit else window_cursor,
        }

    # ---- internals ----------------------------------------------------

    async def _load_owned(
        self, owner_user_id: str, subscription_id: str
    ) -> InformationSubscription:
        owner = _owner(owner_user_id)
        subscription = await self.store.get(str(subscription_id or "").strip())
        # Someone else's subscription reads as missing: no existence oracle.
        if subscription is None or subscription.owner_user_id != owner:
            raise SubscriptionError(
                "SUBSCRIPTION_NOT_FOUND", "No such subscription.", status_code=404
            )
        return subscription

    async def _commit_transition(
        self,
        current: InformationSubscription,
        updated: InformationSubscription,
        event: dict[str, Any],
    ) -> LedgerEntry:
        async with self.store.transaction() as conn:
            if not await self.store.compare_and_set(conn, current, updated):
                raise SubscriptionError(
                    "SUBSCRIPTION_CONFLICT",
                    "This subscription changed at the same time. Reload and try again.",
                    status_code=409,
                )
            return await self.ledger.append(event, conn)

    async def backing_grant(self, subscription: InformationSubscription) -> dict[str, Any]:
        """Whether the consent grant behind a subscription is still live.

        Revoking a subscription stops its own token, not the grant it was
        issued under: that grant may back other subscriptions and direct
        access the owner gave separately. The owner is told plainly when it is
        still live, and ends it through the consent revoke flow.
        """
        active = await self._grant_is_live(
            subscription.owner_user_id,
            subscription.subscriber_id,
            subscription.grant.scope,
            subscription.consent_request_id,
            self._clock(),
        )
        return {
            "consent_request_id": subscription.consent_request_id,
            "active": active,
            "message": (
                "The consent grant this subscription was issued under is still active. "
                "Revoke that consent to stop the subscriber's access under it."
                if active
                else "The consent grant this subscription was issued under is no longer active."
            ),
        }

    async def _grant_is_live(
        self, owner: str, subscriber: str, scope: str, consent_request_id: str, now: datetime
    ) -> bool:
        from hushh_mcp.consent.scope_helpers import scope_matches

        row = await self.store.latest_grant_event(owner, consent_request_id)
        expires_at = (row or {}).get("expires_at")
        return (
            row is not None
            and row.get("action") == "CONSENT_GRANTED"
            and str(row.get("agent_id") or "") == subscriber
            and scope_matches(str(row.get("scope") or ""), scope)
            and (expires_at is None or int(expires_at) > _ms(now))
        )

    async def _require_live_grant(
        self,
        owner: str,
        subscriber: str,
        scope: str,
        consent_request_id: str,
        now: datetime,
        *,
        status_code: int = 409,
    ) -> None:
        if not await self._grant_is_live(owner, subscriber, scope, consent_request_id, now):
            raise SubscriptionError(
                "SUBSCRIPTION_GRANT_NOT_LIVE",
                "No live consent grant from this owner to this subscriber covers this scope.",
                status_code=status_code,
            )

    def _issue_backing_token(self, owner: str, subscriber: str, scope: str, ends: datetime) -> str:
        try:
            return self._issue(owner, subscriber, scope, _ms(ends))
        except ValueError:
            raise SubscriptionError(
                "SUBSCRIPTION_SCOPE_INVALID", "That scope cannot back a subscription."
            ) from None


def _owner(owner_user_id: str) -> str:
    owner = str(owner_user_id or "").strip()
    if not owner:
        raise SubscriptionError("SUBSCRIPTION_NOT_FOUND", "No such subscription.", status_code=404)
    return owner


def _refused(code: str) -> SubscriptionError:
    return SubscriptionError(code, "No live subscription allows this flow.", status_code=403)


def _refuse_internal_subscriber(subscriber: str, scope: str) -> None:
    """Self, Kai and vault-owner rows go to the internal ledger, out of the owner's view."""
    from hushh_mcp.services.consent_db import ConsentDBService

    if (
        ConsentDBService._is_internal_event(
            agent_id=subscriber, action=SUBSCRIPTION_CREATED, scope=scope
        )
        or scope.strip().lower() == "vault.owner"
    ):
        raise SubscriptionError(
            "SUBSCRIPTION_SUBSCRIBER_INVALID", "That subscriber cannot hold a subscription."
        )


def _flow_view(event: dict[str, Any]) -> dict[str, Any]:
    return {
        "event_id": event["id"],
        "what": {"scope": event["scope"], "piece_ref": event["piece_ref"]},
        "to_whom": event["agent_id"],
        "when": datetime.fromtimestamp(int(event["issued_at"]) / 1000, tz=timezone.utc).isoformat(),
        "under_grant": event["consent_request_id"],
    }


def _ledger_event(
    subscription: InformationSubscription, action: str, **extra: Any
) -> dict[str, Any]:
    return {
        "user_id": subscription.owner_user_id,
        "agent_id": subscription.subscriber_id,
        "scope": subscription.grant.scope,
        "action": action,
        # A unique, non-secret row id. The bearer token never enters the ledger.
        "token_id": f"subscription_event_{uuid.uuid4().hex}",
        "request_id": None,
        "scope_description": None,
        "expires_at": _ms(subscription.term_ends_at),
        "poll_timeout_at": None,
        "metadata": {
            "subscription_id": subscription.subscription_id,
            "consent_request_id": subscription.consent_request_id,
            "status": subscription.status.value,
            "term_starts_at": subscription.term_starts_at.isoformat(),
            "term_ends_at": subscription.term_ends_at.isoformat(),
            **extra,
        },
    }


# ---- default token wiring (the existing primitive) -----------------------


def _default_issue_token(owner: str, subscriber: str, scope: str, expires_at_ms: int) -> str:
    from hushh_mcp.consent.token import issue_token
    from hushh_mcp.types import AgentID, UserID

    return issue_token(UserID(owner), AgentID(subscriber), scope, expires_at_ms=expires_at_ms).token


def _default_validate_token(token: str, scope: str) -> tuple[bool, str | None, Any]:
    from hushh_mcp.consent.token import validate_token

    return validate_token(token, scope)


def _default_revoke_token(token: str) -> None:
    from hushh_mcp.consent.token import revoke_token

    revoke_token(token)


# ---- default adapters ----------------------------------------------------


class ConsentAuditLedgerWriter:
    """Appends through ``ConsentDBService.insert_event`` inside the caller's transaction."""

    async def append(self, event: dict[str, Any], connection: Any) -> LedgerEntry:
        from hushh_mcp.services.consent_db import ConsentDBService

        event_id = await ConsentDBService().insert_event(**event, connection=connection)
        issued_at = await connection.fetchval(
            "SELECT issued_at FROM consent_audit WHERE id = $1", event_id
        )
        return LedgerEntry(event_id=int(event_id), issued_at=int(issued_at))

    async def mirror(self, event: dict[str, Any], entry: LedgerEntry) -> None:
        import json

        from hushh_mcp.services.consent_event_authority import append_event_receipt

        await append_event_receipt(
            {**event, "metadata": json.dumps(event["metadata"])},
            issued_at=entry.issued_at,
            event_id=entry.event_id,
        )


_COLUMNS = (
    "subscription_id, owner_user_id, subscriber_id, piece_ref, scope, cadence, "
    "term_starts_at, term_ends_at, price_amount_cents, price_currency, consent_request_id, "
    "consent_token, status, created_at, updated_at, revoked_at, expired_at"
)
# Both statements are assembled once from the fixed column list above; every
# value is bound as a numbered parameter, never interpolated.
_TABLE = "public.information_subscriptions"
_PLACEHOLDERS = ", ".join(f"${index}" for index in range(1, 18))
_INSERT_SQL = f"INSERT INTO {_TABLE} ({_COLUMNS}) VALUES ({_PLACEHOLDERS})"  # nosec B608
_SELECT_SQL = f"SELECT {_COLUMNS} FROM {_TABLE}"  # nosec B608


def _row_values(subscription: InformationSubscription) -> tuple[Any, ...]:
    return (
        uuid.UUID(subscription.subscription_id),
        subscription.owner_user_id,
        subscription.subscriber_id,
        subscription.grant.piece_ref,
        subscription.grant.scope,
        subscription.grant.cadence.value,
        subscription.term_starts_at,
        subscription.term_ends_at,
        subscription.grant.price_amount_cents,
        subscription.grant.price_currency,
        subscription.consent_request_id,
        subscription.consent_token,
        subscription.status.value,
        subscription.created_at,
        subscription.updated_at,
        subscription.revoked_at,
        subscription.expired_at,
    )


def _from_row(row: Any) -> InformationSubscription:
    from hushh_mcp.consent.subscriptions import Cadence

    return InformationSubscription(
        subscription_id=str(row["subscription_id"]),
        owner_user_id=row["owner_user_id"],
        subscriber_id=row["subscriber_id"],
        grant=SubscriptionGrant(
            piece_ref=row["piece_ref"],
            scope=row["scope"],
            cadence=Cadence(row["cadence"]),
            price_amount_cents=int(row["price_amount_cents"]),
            price_currency=row["price_currency"],
        ),
        consent_request_id=row["consent_request_id"],
        consent_token=row["consent_token"],
        term_starts_at=row["term_starts_at"],
        term_ends_at=row["term_ends_at"],
        status=SubscriptionStatus(row["status"]),
        created_at=row["created_at"],
        updated_at=row["updated_at"],
        revoked_at=row["revoked_at"],
        expired_at=row["expired_at"],
    )


@asynccontextmanager
async def _token_collision_guard() -> AsyncIterator[None]:
    """Two grants issued in the same millisecond for the same subscriber, scope
    and term end get the same token string. The UNIQUE column refuses the
    second; surface that as a retryable conflict, not a server error."""
    import asyncpg

    try:
        yield
    except asyncpg.UniqueViolationError:
        raise SubscriptionError(
            "SUBSCRIPTION_CONFLICT",
            "A matching subscription was issued at the same moment. Try again.",
            status_code=409,
        ) from None


class PostgresSubscriptionStore:
    """asyncpg adapter over public.information_subscriptions and consent_audit reads."""

    async def _pool(self) -> Any:
        from db.connection import get_pool

        return await get_pool()

    @asynccontextmanager
    async def transaction(self) -> AsyncIterator[Any]:
        pool = await self._pool()
        async with pool.acquire() as conn, conn.transaction():
            yield conn

    async def insert(self, conn: Any, subscription: InformationSubscription) -> None:
        async with _token_collision_guard():
            await conn.execute(
                _INSERT_SQL,
                *_row_values(subscription),
            )

    async def compare_and_set(
        self, conn: Any, current: InformationSubscription, updated: InformationSubscription
    ) -> bool:
        # Only the term, token and lifecycle columns move. Owner, subscriber
        # and the four grant parts are never in an UPDATE.
        async with _token_collision_guard():
            status: str = await conn.execute(
                """
            UPDATE public.information_subscriptions
               SET term_starts_at = $3, term_ends_at = $4, consent_token = $5, status = $6,
                   updated_at = $7, revoked_at = $8, expired_at = $9
             WHERE subscription_id = $1 AND owner_user_id = $2
               AND status = $10 AND updated_at = $11
            """,
                uuid.UUID(current.subscription_id),
                current.owner_user_id,
                updated.term_starts_at,
                updated.term_ends_at,
                updated.consent_token,
                updated.status.value,
                updated.updated_at,
                updated.revoked_at,
                updated.expired_at,
                current.status.value,
                current.updated_at,
            )
        return status == "UPDATE 1"

    async def get(self, subscription_id: str) -> InformationSubscription | None:
        try:
            key = uuid.UUID(subscription_id)
        except ValueError:
            return None
        pool = await self._pool()
        async with pool.acquire() as conn:
            row = await conn.fetchrow(
                _SELECT_SQL + " WHERE subscription_id = $1",
                key,
            )
        return _from_row(row) if row else None

    async def lock_for_flow(
        self, conn: Any, subscription_id: str
    ) -> InformationSubscription | None:
        # FOR SHARE: concurrent flows proceed together; the UPDATE of a revoke,
        # renewal or expiry waits for them, and they wait for it.
        row = await conn.fetchrow(
            _SELECT_SQL + " WHERE subscription_id = $1 FOR SHARE",
            uuid.UUID(subscription_id),
        )
        return _from_row(row) if row else None

    async def list_for_owner(self, owner_user_id: str) -> list[InformationSubscription]:
        pool = await self._pool()
        async with pool.acquire() as conn:
            rows = await conn.fetch(
                _SELECT_SQL + " WHERE owner_user_id = $1 ORDER BY created_at DESC",
                owner_user_id,
            )
        return [_from_row(row) for row in rows]

    @asynccontextmanager
    async def _shopping_read(self) -> AsyncIterator[Any]:
        from asyncpg.exceptions import QueryCanceledError

        pool = await self._pool()
        try:
            async with pool.acquire(timeout=2) as conn, conn.transaction(readonly=True):
                await conn.execute(
                    "SELECT set_config('statement_timeout', $1, true)",
                    f"{_SHOPPING_READ_TIMEOUT_MS}ms",
                )
                yield conn
        except (QueryCanceledError, TimeoutError) as exc:
            raise SubscriptionError(
                "SHOPPING_HISTORY_BUSY", "Shopping activity is busy. Try again.", status_code=503
            ) from exc

    async def has_shopping_subscription(self, owner: str, subscription_id: uuid.UUID) -> bool:
        async with self._shopping_read() as conn:
            present: bool = await conn.fetchval(
                "SELECT EXISTS (SELECT 1 FROM public.information_subscriptions "
                "WHERE subscription_id=$1 AND owner_user_id=$2 "
                "AND scope LIKE 'attr.shopping.preferences.%')",
                subscription_id,
                owner,
            )
        return present

    async def shopping_page(
        self, owner: str, cursor: tuple[datetime, uuid.UUID] | None, limit: int
    ) -> tuple[list[InformationSubscription], str | None]:
        # Use the release owner/created index. UUID breaks ties when a transaction
        # creates multiple subscriptions at the same time. Filter scopes after the window.
        boundary_at, boundary_id = cursor or (None, None)
        async with self._shopping_read() as conn:
            rows = await conn.fetch(
                """
                WITH candidates AS MATERIALIZED (
                    SELECT created_at, subscription_id, scope FROM public.information_subscriptions
                    WHERE owner_user_id = $1
                      AND (created_at, subscription_id) <= (
                          COALESCE($3::timestamptz, 'infinity'::timestamptz),
                          COALESCE($4::uuid, 'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid))
                      AND subscription_id IS DISTINCT FROM $4
                    ORDER BY created_at DESC, subscription_id DESC LIMIT $2
                )
                SELECT c.created_at AS boundary_at, c.subscription_id AS boundary_id, s.*
                FROM candidates c LEFT JOIN public.information_subscriptions s
                  ON s.subscription_id = c.subscription_id AND c.scope LIKE 'attr.shopping.preferences.%'
                ORDER BY c.created_at DESC, c.subscription_id DESC
                """,
                owner,
                limit + 1,
                boundary_at,
                boundary_id,
            )
        next_cursor = None
        if len(rows) > limit:
            last = rows[limit - 1]
            next_cursor = f"{last['boundary_at'].isoformat()}|{last['boundary_id']}"
        return [_from_row(r) for r in rows[:limit] if r["subscription_id"]], next_cursor

    async def flow_page(
        self, owner: str, ids: list[str], cursor: int | None, per_subscription: int
    ) -> tuple[list[dict[str, Any]], int | None]:
        # A partial rollout or an interrupted concurrent build must not fall back
        # to sorting the owner's entire ledger. This catalog lookup is by index OID.
        async with self._shopping_read() as conn:
            index_ready = await conn.fetchval(
                """
                SELECT indisvalid AND indisready AND indislive
                    AND pg_get_indexdef(indexrelid) =
                        'CREATE INDEX idx_consent_audit_owner_issued_id ON public.consent_audit '
                        'USING btree (user_id, issued_at DESC, id DESC)'
                FROM pg_catalog.pg_index
                WHERE indexrelid = to_regclass('public.idx_consent_audit_owner_issued_id')
                  AND indrelid = 'public.consent_audit'::regclass
                """
            )
            if not index_ready:
                raise SubscriptionError(
                    "SHOPPING_HISTORY_UNAVAILABLE",
                    "Shopping activity is temporarily unavailable. Try again later.",
                    status_code=503,
                )
            stamp: int | None = None
            if cursor is not None:
                stamp = await conn.fetchval(
                    "SELECT issued_at FROM public.consent_audit WHERE id=$1::bigint AND user_id=$2",
                    cursor,
                    owner,
                )
                if stamp is None:
                    raise SubscriptionError(
                        "INVALID_CURSOR", "Invalid activity cursor.", status_code=422
                    )
            rows = await conn.fetch(
                """
                WITH candidates AS MATERIALIZED (
                    SELECT id, action, agent_id, scope, issued_at, metadata
                    FROM public.consent_audit
                    -- Keep the owner as the leading sort key and plan the cursor
                    -- once, even on deep pages or when owner activity is sparse.
                    WHERE user_id >= $1 AND user_id <= $1
                      AND (issued_at, id) <= (
                          SELECT COALESCE($6::bigint, 9223372036854775807),
                                 COALESCE($7::bigint - 1, 9223372036854775807) OFFSET 0)
                    ORDER BY user_id, issued_at DESC, id DESC LIMIT $4
                ), scanned AS MATERIALIZED (
                    SELECT * FROM candidates ORDER BY issued_at DESC, id DESC LIMIT $5
                ), ranked AS (
                    SELECT metadata->>'subscription_id' AS subscription_id,
                           id, agent_id, scope, issued_at, metadata->>'piece_ref' AS piece_ref,
                           metadata->>'consent_request_id' AS consent_request_id,
                           row_number() OVER (PARTITION BY metadata->>'subscription_id'
                                              ORDER BY issued_at DESC, id DESC) AS position
                    FROM scanned WHERE action = 'SUBSCRIPTION_FLOW'
                      AND metadata->>'subscription_id' = ANY($2::text[])
                ), boundary AS (
                    SELECT CASE WHEN count(*) > $5 THEN
                        (SELECT id FROM scanned ORDER BY issued_at, id LIMIT 1) END AS frontier
                    FROM candidates
                )
                SELECT boundary.frontier, ranked.* FROM boundary
                LEFT JOIN ranked ON ranked.position <= $3
                ORDER BY ranked.subscription_id, ranked.issued_at DESC, ranked.id DESC
                """,
                owner,
                ids[:40],
                min(per_subscription, 41),
                _SHOPPING_AUDIT_WINDOW + 1,
                _SHOPPING_AUDIT_WINDOW,
                stamp,
                cursor,
            )
        return [dict(row) for row in rows if row["id"] is not None], rows[0]["frontier"]

    async def list_due_for_expiry(self, now: datetime, limit: int) -> list[InformationSubscription]:
        pool = await self._pool()
        async with pool.acquire() as conn:
            rows = await conn.fetch(
                _SELECT_SQL
                + " WHERE status = 'active' AND term_ends_at <= $1 ORDER BY term_ends_at LIMIT $2",
                now,
                limit,
            )
        return [_from_row(row) for row in rows]

    async def latest_grant_event(
        self, owner_user_id: str, consent_request_id: str
    ) -> dict[str, Any] | None:
        pool = await self._pool()
        async with pool.acquire() as conn:
            row = await conn.fetchrow(
                "SELECT action, agent_id, scope, expires_at FROM consent_audit "
                "WHERE user_id = $1 AND request_id = $2 AND action = ANY($3::text[]) "
                "ORDER BY issued_at DESC, id DESC LIMIT 1",
                owner_user_id,
                consent_request_id,
                list(_GRANT_STATE_ACTIONS),
            )
        return dict(row) if row else None

    async def flow_events(self, owner_user_id: str) -> list[dict[str, Any]]:
        import json

        pool = await self._pool()
        async with pool.acquire() as conn:
            rows = await conn.fetch(
                "SELECT id, agent_id, scope, issued_at, metadata FROM consent_audit "
                "WHERE user_id = $1 AND action = $2 ORDER BY issued_at DESC, id DESC",
                owner_user_id,
                SUBSCRIPTION_FLOW,
            )
        events: list[dict[str, Any]] = []
        for row in rows:
            event = dict(row)
            metadata = event.get("metadata")
            event["metadata"] = json.loads(metadata) if isinstance(metadata, str) else metadata
            events.append(event)
        return events


__all__ = [
    "SUBSCRIPTION_CREATED",
    "SUBSCRIPTION_EXPIRED",
    "SUBSCRIPTION_FLOW",
    "SUBSCRIPTION_RENEWED",
    "SUBSCRIPTION_REVOKED",
    "ConsentAuditLedgerWriter",
    "InformationSubscriptionService",
    "LedgerEntry",
    "LedgerWriter",
    "PostgresSubscriptionStore",
    "SubscriptionStore",
]
