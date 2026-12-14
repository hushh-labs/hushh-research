# hushh_mcp/services/information_subscription_service.py
"""
Information Subscription service.

Persists the Information Subscription object (hushh_mcp.consent.
subscriptions), backs it with the existing consent token primitive, and
writes every lifecycle transition and every authorized flow to the
append-only consent_audit ledger through ConsentDBService.insert_event, the
same audit path every other consent action uses.

A subscription is issued only under an existing consent grant: the store is
asked to prove a live grant for the consent request (a grant event for the
owner and scope with no later revocation) before anything is created. The
connection layer is never touched: a connection carries no scopes, and this
service adds none.

Constructor injection mirrors ConsentLifecycleService: the route hands in
its own store, audit writer, and token callables so its test doubles keep
applying; other callers take the defaults, which are wired lazily so
importing this module never requires a database or a signing key.
"""

from __future__ import annotations

import logging
import uuid
from datetime import datetime, timedelta, timezone
from typing import Any, Awaitable, Callable, Optional, Protocol

from hushh_mcp.consent.subscriptions import (
    Cadence,
    InformationSubscription,
    SubscriptionGrant,
    SubscriptionNotLiveError,
    SubscriptionStatus,
)

logger = logging.getLogger(__name__)

ACTION_CREATED = "SUBSCRIPTION_CREATED"
ACTION_RENEWED = "SUBSCRIPTION_RENEWED"
ACTION_REVOKED = "SUBSCRIPTION_REVOKED"
ACTION_EXPIRED = "SUBSCRIPTION_EXPIRED"
ACTION_FLOW = "SUBSCRIPTION_FLOW"

# A once subscription is a single release. Its term is the release window:
# long enough for one delivery, short enough that a forgotten grant does not
# linger. Callers may pass an explicit term end instead.
ONCE_RELEASE_WINDOW = timedelta(hours=24)


class SubscriptionAccessError(RuntimeError):
    """The caller is not the owner of the subscription they tried to touch."""


class GrantNotLiveError(RuntimeError):
    """No live consent grant backs the requested subscription."""


class SubscriptionStore(Protocol):
    """Persistence port. The default implementation is SQL; tests use a fake."""

    async def has_live_grant(self, *, owner_user_id: str, scope: str, consent_request_id: str) -> bool: ...

    async def insert(self, subscription: InformationSubscription) -> None: ...

    async def get(self, subscription_id: str) -> Optional[InformationSubscription]: ...

    async def update(self, subscription: InformationSubscription) -> None: ...

    async def list_for_owner(self, owner_user_id: str) -> list[InformationSubscription]: ...

    async def list_due_for_expiry(self, now: datetime) -> list[InformationSubscription]: ...

    async def list_audit_events(self, owner_user_id: str) -> list[dict[str, Any]]: ...


class AuditWriter(Protocol):
    """Writes one row to the consent_audit ledger."""

    async def write(
        self,
        *,
        user_id: str,
        agent_id: str,
        scope: str,
        action: str,
        request_id: Optional[str] = None,
        token_id: Optional[str] = None,
        expires_at_ms: Optional[int] = None,
        metadata: Optional[dict[str, Any]] = None,
    ) -> int: ...


TokenIssuer = Callable[..., str]
TokenValidator = Callable[..., Awaitable[tuple[bool, Optional[str], Any]]]
TokenRevoker = Callable[[str], None]


def _now() -> datetime:
    return datetime.now(tz=timezone.utc)


def _ms(moment: datetime) -> int:
    return int(moment.timestamp() * 1000)


class InformationSubscriptionService:
    def __init__(
        self,
        store: Optional[SubscriptionStore] = None,
        audit: Optional[AuditWriter] = None,
        token_issuer: Optional[TokenIssuer] = None,
        token_validator: Optional[TokenValidator] = None,
        token_revoker: Optional[TokenRevoker] = None,
    ) -> None:
        self._store = store
        self._audit = audit
        self._token_issuer = token_issuer
        self._token_validator = token_validator
        self._token_revoker = token_revoker

    # ------------------------------------------------------------------
    # Lazy defaults (real wiring; importing this module stays side-effect free)
    # ------------------------------------------------------------------

    def _store_or_default(self) -> SubscriptionStore:
        if self._store is None:
            self._store = SqlSubscriptionStore()
        return self._store

    def _audit_or_default(self) -> AuditWriter:
        if self._audit is None:
            self._audit = ConsentAuditWriter()
        return self._audit

    def _issue_token(self, *, owner: str, subscriber: str, scope: str, expires_at_ms: int, commercial: bool) -> str:
        if self._token_issuer is not None:
            return self._token_issuer(
                owner=owner,
                subscriber=subscriber,
                scope=scope,
                expires_at_ms=expires_at_ms,
                commercial=commercial,
            )
        from hushh_mcp.consent.token import issue_token
        from hushh_mcp.types import AgentID, UserID

        token = issue_token(
            UserID(owner),
            AgentID(subscriber),
            scope,
            expires_at_ms=expires_at_ms,
            commercial=commercial,
        )
        return token.token

    async def _validate_token(self, token_str: str, scope: str) -> tuple[bool, Optional[str], Any]:
        if self._token_validator is not None:
            return await self._token_validator(token_str, scope)
        from hushh_mcp.consent.token import validate_token_with_db

        return await validate_token_with_db(token_str, expected_scope=scope)

    def _revoke_token(self, token_str: Optional[str]) -> None:
        if not token_str:
            return
        if self._token_revoker is not None:
            self._token_revoker(token_str)
            return
        from hushh_mcp.consent.token import revoke_token

        revoke_token(token_str)

    # ------------------------------------------------------------------
    # Lifecycle
    # ------------------------------------------------------------------

    async def create_subscription(
        self,
        *,
        owner_user_id: str,
        subscriber_id: str,
        grant: SubscriptionGrant,
        consent_request_id: str,
        term_starts_at: Optional[datetime] = None,
        term_ends_at: Optional[datetime] = None,
        now: Optional[datetime] = None,
    ) -> InformationSubscription:
        """Create a subscription under an existing, live consent grant.

        The four-part grant is validated first; then the grant lineage is
        checked in the ledger; only then is a token issued and the row
        written. The creation itself lands in consent_audit.
        """
        now = now or _now()
        grant.validate()
        store = self._store_or_default()
        if not await store.has_live_grant(
            owner_user_id=owner_user_id, scope=grant.scope, consent_request_id=consent_request_id
        ):
            raise GrantNotLiveError(
                "No live consent grant backs this subscription. A subscription is issued only under an existing grant."
            )

        starts = term_starts_at or now
        if term_ends_at is not None:
            ends = term_ends_at
        elif grant.cadence is Cadence.ONCE:
            ends = starts + ONCE_RELEASE_WINDOW
        else:
            ends = starts + grant.cadence.period

        subscription = InformationSubscription(
            subscription_id=str(uuid.uuid4()),
            owner_user_id=owner_user_id,
            subscriber_id=subscriber_id,
            grant=grant,
            consent_request_id=consent_request_id,
            term_starts_at=starts,
            term_ends_at=ends,
            created_at=now,
            updated_at=now,
        )
        subscription.validate()

        subscription.consent_token = self._issue_token(
            owner=owner_user_id,
            subscriber=subscriber_id,
            scope=grant.scope,
            expires_at_ms=_ms(ends),
            commercial=grant.price_amount_cents > 0,
        )
        await store.insert(subscription)
        await self._write_audit(subscription, ACTION_CREATED, now)
        return subscription

    async def renew_subscription(
        self,
        *,
        owner_user_id: str,
        subscription_id: str,
        grant: Optional[SubscriptionGrant] = None,
        now: Optional[datetime] = None,
    ) -> InformationSubscription:
        """Renew under the same four-part grant. A changed grant is refused."""
        now = now or _now()
        subscription = await self._load_owned(owner_user_id, subscription_id)
        if grant is not None:
            subscription.ensure_same_grant(grant)
        old_token = subscription.consent_token
        subscription.renew(now)
        self._revoke_token(old_token)
        subscription.consent_token = self._issue_token(
            owner=subscription.owner_user_id,
            subscriber=subscription.subscriber_id,
            scope=subscription.grant.scope,
            expires_at_ms=_ms(subscription.term_ends_at),
            commercial=subscription.grant.price_amount_cents > 0,
        )
        await self._store_or_default().update(subscription)
        await self._write_audit(subscription, ACTION_RENEWED, now)
        return subscription

    async def revoke_subscription(
        self,
        *,
        owner_user_id: str,
        subscription_id: str,
        now: Optional[datetime] = None,
    ) -> InformationSubscription:
        """The owner's stop. The token is revoked in the same operation."""
        now = now or _now()
        subscription = await self._load_owned(owner_user_id, subscription_id)
        subscription.revoke(now)
        self._revoke_token(subscription.consent_token)
        await self._store_or_default().update(subscription)
        await self._write_audit(subscription, ACTION_REVOKED, now)
        return subscription

    async def expire_due_subscriptions(self, *, now: Optional[datetime] = None) -> int:
        """Sweep: every active subscription whose term has ended expires.

        Each expiry is its own ledger transition. Returns the count expired.
        """
        now = now or _now()
        store = self._store_or_default()
        expired = 0
        for subscription in await store.list_due_for_expiry(now):
            subscription.expire(now)
            await store.update(subscription)
            await self._write_audit(subscription, ACTION_EXPIRED, now)
            expired += 1
        return expired

    # ------------------------------------------------------------------
    # The flow gate
    # ------------------------------------------------------------------

    async def authorize_flow(
        self,
        *,
        subscription_id: str,
        consent_token: str,
        now: Optional[datetime] = None,
    ) -> InformationSubscription:
        """Authorize one flow of the subscribed piece to the subscriber.

        No live subscription, no flow: revoked, expired, not yet started, and
        out-of-term subscriptions all refuse, and a subscription whose term
        has silently run out is expired on the ledger first. The token must
        be the subscription's own backing token lineage: valid for the
        subscription's scope, issued to the owner, addressed to the
        subscriber. Each authorized flow is written to consent_audit, which
        is what the owner's transparency report reads.
        """
        now = now or _now()
        store = self._store_or_default()
        subscription = await store.get(subscription_id)
        if subscription is None:
            raise SubscriptionNotLiveError("No such subscription. No flow without a live subscription.")

        if subscription.status is SubscriptionStatus.ACTIVE and now >= subscription.term_ends_at:
            subscription.expire(now)
            await store.update(subscription)
            await self._write_audit(subscription, ACTION_EXPIRED, now)

        subscription.ensure_flow_allowed(now)

        valid, reason, token_obj = await self._validate_token(consent_token, subscription.grant.scope)
        if not valid or token_obj is None:
            raise SubscriptionNotLiveError(f"Consent token does not authorize this flow: {reason}")
        if str(token_obj.user_id) != subscription.owner_user_id or str(token_obj.agent_id) != subscription.subscriber_id:
            raise SubscriptionNotLiveError("Consent token was not issued for this subscription.")

        await self._write_audit(subscription, ACTION_FLOW, now)
        return subscription

    # ------------------------------------------------------------------
    # Owner transparency
    # ------------------------------------------------------------------

    async def list_owner_subscriptions(self, owner_user_id: str) -> list[InformationSubscription]:
        return await self._store_or_default().list_for_owner(owner_user_id)

    async def owner_transparency(self, owner_user_id: str) -> list[dict[str, Any]]:
        """The owner's report: my subscriptions, and what flowed under each.

        For every subscription the owner holds: the four-part grant, the
        subscriber it flows to, the grant it was issued under, its status,
        and the ledger record of its flows (what, to whom, when, under what
        grant), read from consent_audit.
        """
        store = self._store_or_default()
        subscriptions = await store.list_for_owner(owner_user_id)
        events = await store.list_audit_events(owner_user_id)
        report: list[dict[str, Any]] = []
        for subscription in subscriptions:
            own = [
                event
                for event in events
                if (event.get("metadata") or {}).get("subscription_id") == subscription.subscription_id
            ]
            report.append(
                {
                    "subscription_id": subscription.subscription_id,
                    "piece_ref": subscription.grant.piece_ref,
                    "scope": subscription.grant.scope,
                    "subscriber_id": subscription.subscriber_id,
                    "cadence": subscription.grant.cadence.value,
                    "price_amount_cents": subscription.grant.price_amount_cents,
                    "price_currency": subscription.grant.price_currency,
                    "consent_request_id": subscription.consent_request_id,
                    "status": subscription.status.value,
                    "term_starts_at": subscription.term_starts_at.isoformat(),
                    "term_ends_at": subscription.term_ends_at.isoformat(),
                    "flows": [
                        {
                            "flowed_at": event.get("issued_at"),
                            "scope": event.get("scope"),
                            "to": event.get("agent_id"),
                            "under_request": event.get("request_id"),
                        }
                        for event in own
                        if event.get("action") == ACTION_FLOW
                    ],
                    "events": [
                        {"action": event.get("action"), "at": event.get("issued_at")} for event in own
                    ],
                }
            )
        return report

    # ------------------------------------------------------------------
    # Internals
    # ------------------------------------------------------------------

    async def _load_owned(self, owner_user_id: str, subscription_id: str) -> InformationSubscription:
        subscription = await self._store_or_default().get(subscription_id)
        if subscription is None:
            raise SubscriptionNotLiveError("No such subscription.")
        if subscription.owner_user_id != owner_user_id:
            raise SubscriptionAccessError("Only the owner can change this subscription.")
        return subscription

    async def _write_audit(self, subscription: InformationSubscription, action: str, now: datetime) -> int:
        return await self._audit_or_default().write(
            user_id=subscription.owner_user_id,
            agent_id=subscription.subscriber_id,
            scope=subscription.grant.scope,
            action=action,
            request_id=subscription.consent_request_id,
            token_id=None,
            expires_at_ms=_ms(subscription.term_ends_at),
            metadata={
                "subscription_id": subscription.subscription_id,
                "piece_ref": subscription.grant.piece_ref,
                "cadence": subscription.grant.cadence.value,
                "price_amount_cents": subscription.grant.price_amount_cents,
                "price_currency": subscription.grant.price_currency,
                "status": subscription.status.value,
                "at_ms": _ms(now),
            },
        )


class ConsentAuditWriter:
    """Default audit writer: ConsentDBService.insert_event, the canonical path."""

    async def write(self, **kwargs: Any) -> int:
        from hushh_mcp.services.consent_db import ConsentDBService

        return await ConsentDBService().insert_event(
            user_id=kwargs["user_id"],
            agent_id=kwargs["agent_id"],
            scope=kwargs["scope"],
            action=kwargs["action"],
            token_id=kwargs.get("token_id"),
            request_id=kwargs.get("request_id"),
            expires_at=kwargs.get("expires_at_ms"),
            metadata=kwargs.get("metadata"),
        )


class SqlSubscriptionStore:
    """Postgres store for information_subscriptions, via the shared db handle.

    Uses the same engine pattern as ConsentDBService (db.engine.begin() with
    SQLAlchemy text), so the subscription rows and the consent_audit rows the
    audit writer appends live in one database.
    """

    def _db(self) -> Any:
        from db.db_client import get_db

        return get_db()

    async def _run(self, fn: Callable[[Any], Any]) -> Any:
        import asyncio

        return await asyncio.to_thread(fn, self._db())

    async def has_live_grant(self, *, owner_user_id: str, scope: str, consent_request_id: str) -> bool:
        def work(db: Any) -> bool:
            from sqlalchemy import text

            with db.engine.begin() as connection:
                rows = connection.execute(
                    text(
                        "SELECT action FROM consent_audit "
                        "WHERE user_id = :user_id AND request_id = :request_id "
                        "ORDER BY issued_at DESC, id DESC"
                    ),
                    {"user_id": owner_user_id, "request_id": consent_request_id},
                ).fetchall()
            if not rows:
                return False
            actions = [str(row[0]) for row in rows]
            if actions[0] in {"REVOKED", "CONSENT_DENIED", "CANCELLED"}:
                return False
            return any(action in {"CONSENT_GRANTED", "CONSENT_PAID_APPROVED"} for action in actions)

        return await self._run(work)

    async def insert(self, subscription: InformationSubscription) -> None:
        def work(db: Any) -> None:
            from sqlalchemy import text

            with db.engine.begin() as connection:
                connection.execute(
                    text(
                        "INSERT INTO information_subscriptions "
                        "(subscription_id, owner_user_id, subscriber_id, piece_ref, scope, cadence, "
                        "term_starts_at, term_ends_at, price_amount_cents, price_currency, "
                        "consent_request_id, consent_token, status, created_at, updated_at, revoked_at, expired_at) "
                        "VALUES (:subscription_id, :owner_user_id, :subscriber_id, :piece_ref, :scope, :cadence, "
                        ":term_starts_at, :term_ends_at, :price_amount_cents, :price_currency, "
                        ":consent_request_id, :consent_token, :status, :created_at, :updated_at, :revoked_at, :expired_at)"
                    ),
                    _row_params(subscription),
                )

        await self._run(work)

    async def get(self, subscription_id: str) -> Optional[InformationSubscription]:
        def work(db: Any) -> Optional[InformationSubscription]:
            from sqlalchemy import text

            with db.engine.begin() as connection:
                row = connection.execute(
                    text("SELECT * FROM information_subscriptions WHERE subscription_id = :id"),
                    {"id": subscription_id},
                ).mappings().first()
            return _from_row(dict(row)) if row else None

        return await self._run(work)

    async def update(self, subscription: InformationSubscription) -> None:
        def work(db: Any) -> None:
            from sqlalchemy import text

            with db.engine.begin() as connection:
                connection.execute(
                    text(
                        "UPDATE information_subscriptions SET status = :status, consent_token = :consent_token, "
                        "term_starts_at = :term_starts_at, term_ends_at = :term_ends_at, "
                        "updated_at = :updated_at, revoked_at = :revoked_at, expired_at = :expired_at "
                        "WHERE subscription_id = :subscription_id"
                    ),
                    _row_params(subscription),
                )

        await self._run(work)

    async def list_for_owner(self, owner_user_id: str) -> list[InformationSubscription]:
        def work(db: Any) -> list[InformationSubscription]:
            from sqlalchemy import text

            with db.engine.begin() as connection:
                rows = connection.execute(
                    text(
                        "SELECT * FROM information_subscriptions "
                        "WHERE owner_user_id = :owner ORDER BY created_at DESC"
                    ),
                    {"owner": owner_user_id},
                ).mappings().fetchall()
            return [_from_row(dict(row)) for row in rows]

        return await self._run(work)

    async def list_due_for_expiry(self, now: datetime) -> list[InformationSubscription]:
        def work(db: Any) -> list[InformationSubscription]:
            from sqlalchemy import text

            with db.engine.begin() as connection:
                rows = connection.execute(
                    text(
                        "SELECT * FROM information_subscriptions "
                        "WHERE status = 'active' AND term_ends_at <= :now ORDER BY term_ends_at ASC"
                    ),
                    {"now": now},
                ).mappings().fetchall()
            return [_from_row(dict(row)) for row in rows]

        return await self._run(work)

    async def list_audit_events(self, owner_user_id: str) -> list[dict[str, Any]]:
        def work(db: Any) -> list[dict[str, Any]]:
            from sqlalchemy import text

            with db.engine.begin() as connection:
                rows = connection.execute(
                    text(
                        "SELECT action, scope, agent_id, request_id, issued_at, metadata "
                        "FROM consent_audit WHERE user_id = :owner "
                        "AND metadata ->> 'subscription_id' IS NOT NULL "
                        "ORDER BY issued_at ASC, id ASC"
                    ),
                    {"owner": owner_user_id},
                ).mappings().fetchall()
            events: list[dict[str, Any]] = []
            for row in rows:
                event = dict(row)
                metadata = event.get("metadata")
                if isinstance(metadata, str):
                    import json

                    event["metadata"] = json.loads(metadata)
                events.append(event)
            return events

        return await self._run(work)


def _row_params(subscription: InformationSubscription) -> dict[str, Any]:
    return {
        "subscription_id": subscription.subscription_id,
        "owner_user_id": subscription.owner_user_id,
        "subscriber_id": subscription.subscriber_id,
        "piece_ref": subscription.grant.piece_ref,
        "scope": subscription.grant.scope,
        "cadence": subscription.grant.cadence.value,
        "term_starts_at": subscription.term_starts_at,
        "term_ends_at": subscription.term_ends_at,
        "price_amount_cents": subscription.grant.price_amount_cents,
        "price_currency": subscription.grant.price_currency,
        "consent_request_id": subscription.consent_request_id,
        "consent_token": subscription.consent_token,
        "status": subscription.status.value,
        "created_at": subscription.created_at,
        "updated_at": subscription.updated_at,
        "revoked_at": subscription.revoked_at,
        "expired_at": subscription.expired_at,
    }


def _from_row(row: dict[str, Any]) -> InformationSubscription:
    return InformationSubscription(
        subscription_id=str(row["subscription_id"]),
        owner_user_id=str(row["owner_user_id"]),
        subscriber_id=str(row["subscriber_id"]),
        grant=SubscriptionGrant(
            piece_ref=str(row["piece_ref"]),
            scope=str(row["scope"]),
            cadence=Cadence(str(row["cadence"])),
            price_amount_cents=int(row["price_amount_cents"]),
            price_currency=str(row["price_currency"]),
        ),
        consent_request_id=str(row["consent_request_id"]),
        term_starts_at=row["term_starts_at"],
        term_ends_at=row["term_ends_at"],
        status=SubscriptionStatus(str(row["status"])),
        consent_token=row.get("consent_token"),
        created_at=row["created_at"],
        updated_at=row["updated_at"],
        revoked_at=row.get("revoked_at"),
        expired_at=row.get("expired_at"),
    )
