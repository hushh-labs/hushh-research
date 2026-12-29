"""Two-way connection graph: request -> accept/reject handshake.

Requests are directional (requester -> addressee). Accepting creates a mutual
`connections` row (canonicalized user_a_id < user_b_id) and keeps the legacy
directional `trusted_connections` relationship mirror for older readers. That
mirror is not Circle membership: no connection path may create a Circle member.
Identity name-resolution reuses the broad discovery directory
`list_directory_candidates`, read-only.
"""

from __future__ import annotations

import asyncio
import hashlib
import inspect
import json
import logging
from collections import Counter
from collections.abc import Mapping
from contextlib import contextmanager
from datetime import datetime, timezone
from typing import Any, Callable, Literal, cast
from uuid import UUID, uuid4

from sqlalchemy import text

from db.db_client import get_db
from hushh_mcp.consent.internal_path_keys import is_internal_manifest_path
from hushh_mcp.consent.requestable_scope_policy import is_scope_requestable_by_others
from hushh_mcp.consent.scope_labels import human_scope_label
from hushh_mcp.consent.scope_sensitivity import covers, scope_sensitivity
from hushh_mcp.constants import ConsentScope
from hushh_mcp.services.connection_graph_service import (
    ORIGIN_DIRECT_REQUEST,
    activate_contact_sync_connections_bulk,
    ensure_connection_origin,
    lock_connection_graph_users,
)
from hushh_mcp.services.connection_mutuals import MUTUAL_CONNECTIONS_SQL
from hushh_mcp.services.connection_row_metadata import ConnectionRowMetadata
from hushh_mcp.services.contact_sync_contract import (
    CONTACT_SYNC_MATCH_POLICY_VERSION,
    CONTACT_SYNC_PREFERENCE_DEFAULT,
    CONTACT_SYNC_PREFERENCE_ENABLED,
    contact_sync_preference_state,
    resolve_revoked_contact_match,
)
from hushh_mcp.services.directory_candidate_statement import (
    DIRECTORY_VIEWER_SELF_EXCLUSION_SQL,
    SEARCH_DIRECTORY_CAP,
    SUGGESTED_DIRECTORY_CAP,
    TWO_CHAR_STRANGER_PREFIX_CAP,
    compact_search_alnum,
    dedupe_person_entries,
    directory_candidate_rotation_digest,
    directory_query_specificity_score,
    is_exact_directory_name_or_word,
    is_viewer_self_identity,
    resolve_directory_rotation_seed,
)
from hushh_mcp.services.directory_identity_service import (
    DirectoryIdentityUnavailableError,
    active_directory_user_ids,
)
from hushh_mcp.services.people_search_sql import (
    directory_search_rank,
    mask_directory_phone,
    normalize_directory_name,
    people_query_match_params,
)
from hushh_mcp.services.requester_identity import label_from_identity_row
from hushh_mcp.services.ria_status import RIA_VERIFIED_STATUS_SQL

logger = logging.getLogger(__name__)

_RIA_ACTIVE_PICKS_CAPABILITY = "ria_active_picks_feed_v1"
_CONNECTION_FEED_EVENT_TYPES = frozenset(
    {"connection_accepted", "connection_rejected", "connection_revoked", "connection_withdrawn"}
)


def _iso(value: Any) -> str | None:
    """Stringify a DB-driver datetime before it leaves this service.

    FastAPI's response encoder happily serializes a raw datetime for the REST
    routes, but the voice tool layer hands this same dict straight to
    Gemini Live's plain json.dumps, which does not -- a raw datetime there
    crashes the whole live session with no result ever reaching the user.
    """
    if value is None:
        return None
    if isinstance(value, datetime):
        if value.tzinfo is None:
            value = value.replace(tzinfo=timezone.utc)
        return str(value.astimezone(timezone.utc).isoformat())
    return str(value)


# The SQL predicate for "this RIA profile is real enough to carry a capability".
#
# One string, interpolated into every statement that asks the question, because
# THREE things now have to agree on it: the capability catalog, the directory's
# advisor/people split, and the `isRia` annotation on each directory row. If the
# Connect advisor tab used a looser rule than the catalog, that tab would list
# people whose only possible outcome is an empty capability sheet -- an advisor
# directory whose rows cannot advise.
#
# Must track ria_iam_service._RIA_VERIFIED_STATUSES; the test suite asserts each
# of those statuses appears literally in the emitted SQL. The verification
# success path writes 'verified' (migration 028 retired 'finra_verified' and
# 'active' is never written), so omitting 'verified' hands a genuinely verified
# RIA an empty catalog and silently blocks RIA Picks.
#
# Static text under our control, never user input -- it is interpolated, not
# bound, because a bound array would erase those literals from the SQL text.
_RIA_VERIFIED_STATUS_SQL = RIA_VERIFIED_STATUS_SQL

# Who a directory search is asking about.
#
# The split is server-side and not a client-side filter on purpose: filtering a
# page after LIMIT can only subtract from a page that was already chosen wrongly,
# so "page 2 of advisors" would be page 2 of everyone with the non-advisors
# removed -- pages of varying size, and advisors past the first page unreachable.
DIRECTORY_AUDIENCE_ALL = "all"
DIRECTORY_AUDIENCE_PEOPLE = "people"
DIRECTORY_AUDIENCE_RIA = "ria"
DIRECTORY_AUDIENCES = (
    DIRECTORY_AUDIENCE_ALL,
    DIRECTORY_AUDIENCE_PEOPLE,
    DIRECTORY_AUDIENCE_RIA,
)

CONTACT_SYNC_MAX_LOOKUPS = 1000
CONTACT_SYNC_MINUTE_LOOKUP_LIMIT = 12_000
CONTACT_SYNC_DAY_LOOKUP_LIMIT = 20_000

# Single source of truth for connection-capability display metadata. Both the
# offer catalog and the receiver-facing proposal list read from here so the two
# surfaces can never disagree on what a handle means. Keyed by capability_key.
_CAPABILITY_METADATA: dict[str, dict[str, str]] = {
    _RIA_ACTIVE_PICKS_CAPABILITY: {
        "label": "RIA Picks",
        "description": "Use this RIA's published investment picks in Market and Kai debates.",
    },
}


def _capability_label(capability_key: str | None) -> str:
    meta = _CAPABILITY_METADATA.get((capability_key or "").strip())
    if meta:
        return meta["label"]
    # Unknown/future capability: derive a distinct, human-readable label from the
    # key itself so two different capabilities can never collapse into one row.
    slug = (capability_key or "").strip()
    if not slug:
        return "Connection capability"
    return slug.replace("_", " ").replace(".", " ").strip().title()


def _capability_description(capability_key: str | None) -> str:
    meta = _CAPABILITY_METADATA.get((capability_key or "").strip())
    if meta:
        return meta["description"]
    return "A connection capability selected by the other person."


# Why a person reported a connection request. A closed enum, never free text:
# the request's own message is already stored and is what the team reviews.
CONNECTION_REPORT_REASONS = ("spam", "harassment", "inappropriate", "impersonation", "other")


class ConnectionsError(RuntimeError):
    def __init__(self, code: str, message: str, *, status_code: int = 400) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.status_code = status_code


class IdentityUnresolvedError(ConnectionsError):
    def __init__(self, message: str, *, candidates: list[dict[str, Any]]) -> None:
        super().__init__("CONNECTION_IDENTITY_UNRESOLVED", message, status_code=409)
        self.candidates = candidates


def _default_directory_lookup(owner_user_id: str) -> list[dict[str, Any]]:
    from hushh_mcp.services.one_location_agent_service import OneLocationAgentService

    return OneLocationAgentService().list_directory_candidates(owner_user_id=owner_user_id)


def _default_directory_search(
    owner_user_id: str,
    *,
    query: str,
    page: int,
    limit: int,
    audience: str = DIRECTORY_AUDIENCE_ALL,
    name_only: bool = False,
    mail_only: bool = False,
    typed_search: bool = False,
    exclude_network_user_ids: list[str] | None = None,
    rotation_seed: str | None = None,
) -> dict[str, Any]:
    from hushh_mcp.services.one_location_agent_service import OneLocationAgentService

    return OneLocationAgentService().search_directory_candidates(
        owner_user_id=owner_user_id,
        query=query,
        page=page,
        limit=limit,
        audience=audience,
        name_only=name_only,
        mail_only=mail_only,
        typed_search=typed_search,
        allow_phone_search=False,
        exclude_network_user_ids=exclude_network_user_ids,
        rotation_seed=rotation_seed,
        include_recommendations=False,
    )


def _default_directory_profiles(owner_user_id: str, user_ids: list[str]) -> list[dict[str, Any]]:
    """Resolve a bounded preview through the same live directory eligibility gate."""
    from hushh_mcp.services.one_location_agent_service import OneLocationAgentService

    if not user_ids:
        return []
    result = OneLocationAgentService().search_directory_candidates(
        owner_user_id=owner_user_id,
        candidate_user_ids=user_ids,
        limit=len(user_ids),
        include_recommendations=False,
    )
    return cast(list[dict[str, Any]], result["items"])


def _default_directory_visible(owner_user_id: str, candidate_user_id: str) -> bool:
    from hushh_mcp.services.one_location_agent_service import OneLocationAgentService

    return OneLocationAgentService().is_directory_candidate(
        owner_user_id=owner_user_id,
        candidate_user_id=candidate_user_id,
    )


def _default_notifier(
    *,
    addressee_user_id: str,
    requester_user_id: str,
    connection_request_id: str | None = None,
) -> None:
    """Best-effort real push (deferred import keeps Firebase off the import path).

    ``connection_request_id`` is forwarded so the notification can deep-link
    straight to the review sheet; without it a tap can only open the list.
    """
    from hushh_mcp.services.push_notifications import send_connection_request_push

    send_connection_request_push(
        addressee_user_id,
        requester_user_id,
        connection_request_id=connection_request_id,
    )


def _default_cancel_notifier(
    *,
    addressee_user_id: str,
    requester_user_id: str,
    connection_request_id: str | None = None,
) -> None:
    from hushh_mcp.services.push_notifications import send_connection_request_cancelled_push

    send_connection_request_cancelled_push(
        addressee_user_id,
        requester_user_id,
        connection_request_id=connection_request_id,
    )


def _default_resolution_notifier(
    *,
    requester_user_id: str,
    resolver_user_id: str,
    accepted: bool,
    connection_request_id: str | None = None,
) -> None:
    """Best-effort push telling the requester their request was resolved.

    `accept_request`/`reject_request` had no notifier call at all before this
    -- the requester's only signal was an unpushed Feed row, so they learned
    the outcome from the Feed's foreground poll (45s) or their next app open.
    """
    from hushh_mcp.services.push_notifications import send_connection_request_resolved_push

    send_connection_request_resolved_push(
        requester_user_id,
        resolver_user_id,
        accepted=accepted,
        connection_request_id=connection_request_id,
    )


def _default_disconnect_notifier(
    *,
    recipient_user_id: str,
    counterpart_user_id: str,
    actor_user_id: str,
    connection_id: str,
    revocation_id: str,
) -> None:
    from hushh_mcp.services.push_notifications import send_connection_removed_push

    send_connection_removed_push(
        recipient_user_id,
        counterpart_user_id,
        actor_user_id=actor_user_id,
        connection_id=connection_id,
        revocation_id=revocation_id,
    )


def _notify_connection_graph_changed(
    *,
    user_ids: set[str],
    connection_id: str = "",
    publish_live: bool = True,
) -> None:
    """Post-commit, silent graph reconciliation for remote devices."""

    try:
        from hushh_mcp.services.push_notifications import send_connection_graph_changed_push
    except Exception:  # noqa: BLE001 - notifications cannot undo a committed mutation
        logger.warning("connection.graph_sync_unavailable", exc_info=True)
        return

    transition_id = str(uuid4())
    for user_id in sorted(user_ids - {""}):
        try:
            send_connection_graph_changed_push(
                user_id,
                transition_id=transition_id,
                connection_id=connection_id,
                publish_live=publish_live,
            )
        except Exception:  # noqa: BLE001 - one failed device must not fail the mutation
            logger.warning("connection.graph_sync_failed", exc_info=True)


def _default_scope_entries_lookup(owner_user_id: str) -> list[dict[str, Any]]:
    """Read discoverable scope metadata only; never materialized information."""
    from hushh_mcp.consent.scope_generator import (
        DynamicScopeGenerator,
        ScopeCatalogUnavailableError,
    )

    try:
        return asyncio.run(DynamicScopeGenerator().get_available_scope_entries(owner_user_id))
    except ScopeCatalogUnavailableError as exc:
        raise ConnectionsError(
            "INFORMATION_CATALOG_UNAVAILABLE",
            "Available information could not be checked. Please try again.",
            status_code=503,
        ) from exc


class ConnectionsService:
    def __init__(
        self,
        *,
        directory_lookup: Callable[[str], list[dict[str, Any]]] | None = None,
        directory_search: Callable[..., dict[str, Any]] | None = None,
        directory_visible: Callable[[str, str], bool] | None = None,
        directory_profiles: Callable[[str, list[str]], list[dict[str, Any]]] | None = None,
        scope_entries_lookup: Callable[[str], list[dict[str, Any]]] | None = None,
        notifier: Callable[..., Any] | None = None,
        cancel_notifier: Callable[..., Any] | None = None,
        resolution_notifier: Callable[..., Any] | None = None,
        disconnect_notifier: Callable[..., Any] | None = None,
    ) -> None:
        self._directory_lookup = directory_lookup or _default_directory_lookup
        self._directory_search = directory_search or _default_directory_search
        self._directory_visible = directory_visible or _default_directory_visible
        self._directory_profiles = directory_profiles or _default_directory_profiles
        self._scope_entries_lookup = scope_entries_lookup or _default_scope_entries_lookup
        self._notifier = notifier if notifier is not None else _default_notifier
        self._cancel_notifier = (
            cancel_notifier if cancel_notifier is not None else _default_cancel_notifier
        )
        self._resolution_notifier = (
            resolution_notifier if resolution_notifier is not None else _default_resolution_notifier
        )
        self._disconnect_notifier = (
            disconnect_notifier if disconnect_notifier is not None else _default_disconnect_notifier
        )

    # ---- DB seam ----
    def admit_request(self, owner: str, *, chat: str = "", write: bool = False) -> None:
        from time import monotonic

        from hushh_mcp.services.connection_budget import admit, deadline

        self._deadline = deadline.get() or monotonic() + 7
        self._remaining()
        admit(get_db(), owner, chat, "write" if write else "read")
        self._remaining()

    def _remaining(self) -> int:
        from time import monotonic

        remaining = int((self._deadline - monotonic()) * 1000)
        if remaining <= 0:
            raise ConnectionsError("CONNECTION_TIMEOUT", "Please try again.", status_code=504)
        return remaining

    def _execute_one(self, sql: str, params: dict[str, Any] | None = None) -> dict[str, Any] | None:
        active_connection = getattr(self, "_transaction_connection", None)
        if active_connection is not None:
            result = active_connection.execute(text(sql), params or {})
            if not getattr(result, "returns_rows", True):
                return None
            rows = result.fetchall()
            return self._row_mapping(rows[0]) if rows else None
        result = get_db().execute_raw(sql, params or {})
        return result.data[0] if result.data else None

    def _execute_many(self, sql: str, params: dict[str, Any] | None = None) -> list[dict[str, Any]]:
        active_connection = getattr(self, "_transaction_connection", None)
        if active_connection is not None:
            result = active_connection.execute(text(sql), params or {})
            if not getattr(result, "returns_rows", True):
                return []
            return [self._row_mapping(row) for row in result.fetchall()]
        result = get_db().execute_raw(sql, params or {})
        return result.data or []

    def _display_name_for(self, user_id: str) -> str | None:
        """Best-effort canonical relationship-safe label for Feed copy.

        The cache can contain the raw Firebase uid in ``display_name`` for a
        user who has not synced an identity yet. Reuse the same canonical
        display-name/email-handle ladder as push notifications so a technical
        identifier never becomes human-facing Feed copy.
        """
        uid = (user_id or "").strip()
        if not uid:
            return None
        try:
            row = self._execute_one(
                """
                SELECT user_id, display_name, email
                FROM actor_identity_cache
                WHERE user_id = :uid
                LIMIT 1
                """,
                {"uid": uid},
            )
        except Exception:  # noqa: BLE001 - name is cosmetic; never break the action
            logger.exception("connections.feed_display_name_lookup_failed")
            return None
        label = label_from_identity_row(row, allow_email_handle=True)
        return label or None

    def _viewer_self_identity(self, user_id: str) -> tuple[str | None, str | None, str | None]:
        """Best-effort verified viewer email/phone and display name for self-exclusion.

        Only verified email (`email_verified = TRUE`) and verified phone
        (`phone_verified = TRUE`) are returned so an unverified address on one
        account can never suppress another user's real account. Degrades
        cleanly to `(None, None, None)` when DB lookup is unavailable.
        """
        uid = (user_id or "").strip()
        if not uid:
            return None, None, None
        try:
            rows = self._execute_many(
                """
                SELECT email, email_verified, phone_number, phone_verified, display_name
                FROM actor_identity_cache
                WHERE BTRIM(user_id) = BTRIM(:user_id)
                LIMIT 1
                """,
                {"user_id": uid},
            )
        except Exception:  # noqa: BLE001 - best-effort self-exclusion; never break DB-less callers
            return None, None, None
        row = rows[0] if rows else None
        if not isinstance(row, dict):
            return None, None, None
        viewer_email = (
            str(row.get("email") or "").strip() or None
            if row.get("email_verified") is True
            else None
        )
        viewer_phone = (
            str(row.get("phone_number") or "").strip() or None
            if row.get("phone_verified") is True
            else None
        )
        viewer_display_name = str(row.get("display_name") or "").strip() or None
        return viewer_email, viewer_phone, viewer_display_name

    def _record_connection_feed_transition(
        self,
        *,
        owner_user_id: str,
        counterpart_user_id: str,
        actor_user_id: str,
        event_type: str,
        source_row_id: str,
    ) -> None:
        """Persist relationship history on the owning mutation transaction.

        ``_execute_one`` automatically reuses ``_transaction_connection`` in
        production. Unlike the best-effort Feed helper, failures here must
        propagate so an accepted/rejected/revoked relationship can never
        commit without the two corresponding, source-idempotent Feed rows.
        """

        owner = (owner_user_id or "").strip()
        counterpart = (counterpart_user_id or "").strip()
        actor = (actor_user_id or "").strip()
        source_id = (source_row_id or "").strip()
        if not owner or not counterpart or not actor or not source_id:
            raise ValueError("Connection Feed transitions require complete identities.")
        if event_type not in _CONNECTION_FEED_EVENT_TYPES:
            raise ValueError(f"Unsupported connection Feed event type: {event_type}")

        counterpart_label = self._display_name_for(counterpart)
        self._execute_one(
            """
            INSERT INTO feed_events (
              user_id, source_domain, event_type, metadata, source_row_id
            )
            SELECT
              :owner_user_id,
              'connections',
              :event_type,
              jsonb_strip_nulls(jsonb_build_object(
                'actor_is_self', :actor_is_self,
                'counterpart_label',
                  NULLIF(LEFT(BTRIM(:counterpart_label), 160), '')
              )),
              :source_row_id
            WHERE NOT EXISTS (
              SELECT 1 FROM account_deletion_tombstones deletion
              WHERE deletion.user_id_hash = 'sha256:' || encode(sha256(convert_to(:owner_user_id, 'UTF8')), 'hex')
            )
            ON CONFLICT DO NOTHING
            RETURNING id
            """,
            {
                "owner_user_id": owner,
                "event_type": event_type,
                "actor_is_self": owner == actor,
                "counterpart_label": counterpart_label,
                "source_row_id": source_id,
            },
        )

    @staticmethod
    def _row_mapping(row: Any) -> dict[str, Any]:
        """Normalize SQLAlchemy and lightweight-test rows at one boundary."""
        return dict(getattr(row, "_mapping", row))

    @contextmanager
    def _transaction(self):
        """Keep each relationship state transition on one database connection.

        ``execute_raw`` commits every statement by design. Connection proposals
        need stronger semantics: their request, proposal state, RIA grant, and
        artifact must either all commit or all roll back. The fallback keeps
        lightweight unit doubles usable; real runtime databases always expose
        ``engine.begin``.
        """
        if getattr(self, "_transaction_connection", None) is not None:
            yield
            return
        database = get_db()
        engine = getattr(database, "engine", None)
        if engine is None:
            yield
            return
        with engine.begin() as connection:
            bounded = hasattr(self, "_deadline")
            if bounded:
                connection.execute(text(f"SET LOCAL statement_timeout = {self._remaining()}"))
                connection.execute(text("SET LOCAL lock_timeout = 1500"))
            self._transaction_connection = connection
            try:
                yield
                if bounded:
                    self._remaining()
            finally:
                self._transaction_connection = None

    @contextmanager
    def _scope_activation_savepoint(self):
        """Contain one optional capability activation inside a request transition.

        A connection can still be accepted when one selected capability cannot
        be materialized, but partial relationship/grant rows must never escape
        that failed capability. Runtime SQLAlchemy connections support nested
        transactions; lightweight unit doubles keep the same no-op boundary.
        """
        connection = getattr(self, "_transaction_connection", None)
        if connection is None or not hasattr(connection, "begin_nested"):
            yield
            return
        with connection.begin_nested():
            yield

    def _has_established_verified_contact_email(
        self, user_id: str, verified_requester_email: str | None
    ) -> bool:
        """Recheck fresh server-issued email evidence against current account state."""
        email = str(verified_requester_email or "").strip().lower()
        if not email:
            return False
        return bool(
            self._execute_one(
                """
                SELECT identity.user_id
                FROM actor_identity_cache identity
                JOIN vault_keys account_state ON account_state.user_id = identity.user_id
                WHERE identity.user_id = :user_id
                  AND identity.email_verified = TRUE
                  AND LOWER(BTRIM(identity.email)) = :verified_requester_email
                  AND (
                    account_state.vault_status = 'active'
                    OR account_state.setup_completed = TRUE
                  )
                LIMIT 1
                """,
                {"user_id": user_id, "verified_requester_email": email},
            )
        )

    def reserve_contact_sync_lookup_budget(
        self,
        user_id: str,
        lookup_count: int,
        *,
        verified_requester_email: str | None = None,
    ) -> None:
        """Atomically consume the cross-instance contact-sync abuse budget.

        SlowAPI remains an inexpensive outer request-count guard. This budget
        is lookup-weighted and Postgres-authoritative, so splitting a large
        address book across requests or Cloud Run instances cannot multiply
        the allowance. The table/service seam can move to Redis/Memorystore
        later without changing the route contract.
        """

        requester_id = str(user_id or "").strip()
        count = int(lookup_count)
        if not requester_id:
            raise ConnectionsError(
                "CONTACT_SYNC_AUTH_REQUIRED", "Sign in before syncing contacts.", status_code=401
            )
        if count < 1 or count > CONTACT_SYNC_MAX_LOOKUPS:
            raise ConnectionsError(
                "CONTACT_SYNC_LOOKUP_COUNT_INVALID",
                f"Sync between 1 and {CONTACT_SYNC_MAX_LOOKUPS} contacts at a time.",
                status_code=422,
            )

        with self._transaction():
            if getattr(self, "_transaction_connection", None) is None:
                raise ConnectionsError(
                    "CONTACT_SYNC_TRANSACTION_UNAVAILABLE",
                    "Contact sync is temporarily unavailable.",
                    status_code=503,
                )
            requester = self._execute_one(
                """
                SELECT user_id
                FROM actor_identity_cache
                WHERE user_id = :user_id
                  AND phone_verified = TRUE
                  AND phone_number IS NOT NULL
                LIMIT 1
                """,
                {"user_id": requester_id},
            )
            if not requester and not self._has_established_verified_contact_email(
                requester_id, verified_requester_email
            ):
                raise ConnectionsError(
                    "CONTACT_SYNC_REQUESTER_PHONE_VERIFICATION_REQUIRED",
                    "We couldn't confirm your account verification. Please try again or contact support.",
                    status_code=403,
                )
            # Bound per-user retention while charging. Fixed UTC buckets are
            # sufficient for abuse control and keep the write path index-only.
            self._execute_many(
                """
                DELETE FROM contact_sync_lookup_budgets
                WHERE user_id = :user_id
                  AND bucket_start < date_trunc('day', NOW()) - INTERVAL '2 days'
                RETURNING user_id
                """,
                {"user_id": requester_id},
            )
            charged = self._execute_many(
                """
                INSERT INTO contact_sync_lookup_budgets (
                  user_id, bucket_kind, bucket_start, lookup_count, updated_at
                )
                VALUES
                  (
                    :user_id, 'minute', date_trunc('minute', NOW()),
                    :lookup_count, NOW()
                  ),
                  (
                    :user_id, 'day', date_trunc('day', NOW()),
                    :lookup_count, NOW()
                  )
                ON CONFLICT (user_id, bucket_kind, bucket_start) DO UPDATE SET
                  lookup_count = contact_sync_lookup_budgets.lookup_count
                    + EXCLUDED.lookup_count,
                  updated_at = NOW()
                WHERE contact_sync_lookup_budgets.lookup_count + EXCLUDED.lookup_count
                  <= CASE EXCLUDED.bucket_kind
                    WHEN 'minute' THEN :minute_limit
                    ELSE :day_limit
                  END
                RETURNING bucket_kind
                """,
                {
                    "user_id": requester_id,
                    "lookup_count": count,
                    "minute_limit": CONTACT_SYNC_MINUTE_LOOKUP_LIMIT,
                    "day_limit": CONTACT_SYNC_DAY_LOOKUP_LIMIT,
                },
            )
            if {str(row.get("bucket_kind") or "") for row in charged} != {"minute", "day"}:
                # Raising inside engine.begin() rolls both bucket charges back.
                raise ConnectionsError(
                    "CONTACT_SYNC_LOOKUP_BUDGET_EXCEEDED",
                    "You have checked many contacts recently. Try again later.",
                    status_code=429,
                )

    # ---- Resolution ----
    def _resolve_query(self, owner_user_id: str, query: str) -> str:
        # The directory implementation and the in-memory fallback both fold
        # supported name separators before matching. Keep the query identical
        # when this service delegates to either path; otherwise punctuation or
        # repeated whitespace changes which person is discoverable.
        needle = normalize_directory_name(query or "")
        if not needle:
            raise ConnectionsError(
                "CONNECTION_QUERY_EMPTY", "No name given to look up.", status_code=422
            )
        # Ask the directory for THIS name. Filtering the unqualified first page
        # (the 50 alphabetically-first people) could only ever find someone who
        # happened to sort into it, so a name past that page never resolved.
        result = self.search_directory(
            owner_user_id, query=needle, page=1, limit=20, name_only=True
        )
        matches = result["items"]
        if len(matches) == 1 and not result["hasMore"]:
            return str(matches[0].get("userId") or "")
        raise IdentityUnresolvedError(
            f"Could not uniquely resolve '{query}' in your directory.",
            candidates=matches,
        )

    # ---- Scope proposal catalog -------------------------------------------------
    # Handles are deliberately opaque and carry no user information.  The server
    # recomputes the catalog before every write; a browser cannot nominate a raw
    # scope key or turn a relationship into an export authority.
    @staticmethod
    def _scope_handle(owner_user_id: str, capability_key: str) -> str:
        material = f"connection-scope-v1|{owner_user_id}|{capability_key}".encode()
        return f"scp_{hashlib.sha256(material).hexdigest()[:32]}"

    def _scope_catalog_for_owner(self, owner_user_id: str) -> list[dict[str, str]]:
        # Gate text lives in _RIA_VERIFIED_STATUS_SQL so this, the directory
        # audience split, and the row-level `isRia` annotation cannot drift.
        ria = self._execute_one(
            f"""
            SELECT id
            FROM ria_profiles
            WHERE user_id = :user_id
              AND {_RIA_VERIFIED_STATUS_SQL}
            LIMIT 1
            """,  # nosec B608 # _RIA_VERIFIED_STATUS_SQL is a module constant of
            # static text; the only caller-supplied value here is bound.
            {"user_id": owner_user_id},
        )
        if not ria:
            return []
        return [
            {
                "handle": self._scope_handle(owner_user_id, _RIA_ACTIVE_PICKS_CAPABILITY),
                "capabilityKey": _RIA_ACTIVE_PICKS_CAPABILITY,
                "label": _capability_label(_RIA_ACTIVE_PICKS_CAPABILITY),
                "description": _capability_description(_RIA_ACTIVE_PICKS_CAPABILITY),
            }
        ]

    def get_scope_catalog(self, viewer_user_id: str, counterpart_user_id: str) -> dict[str, Any]:
        viewer = (viewer_user_id or "").strip()
        counterpart = (counterpart_user_id or "").strip()
        if not viewer or not counterpart or viewer == counterpart:
            raise ConnectionsError(
                "CONNECTION_SCOPE_TARGET_INVALID", "Invalid connection target.", status_code=422
            )
        # Scope metadata is intentionally the only disclosure at this point. Do
        # not turn this endpoint into a user or capability enumeration oracle:
        # the counterpart must first be visible through the same server-owned
        # directory used to create a connection request.
        self._assert_directory_visible(viewer, counterpart)
        return {
            "counterpartUserId": counterpart,
            "items": self._scope_catalog_for_owner(counterpart),
            "offerableItems": self._scope_catalog_for_owner(viewer),
        }

    def get_person_context(self, viewer_user_id: str, counterpart_user_id: str) -> dict[str, Any]:
        """Directory-bounded identity and participant-only connection state.

        A resolved request is historical information, never present eligibility.
        Location must independently re-read its own relationship/key rules.
        """
        viewer, counterpart = viewer_user_id.strip(), counterpart_user_id.strip()
        if not viewer or not counterpart or viewer == counterpart:
            raise ConnectionsError(
                "CONNECTION_SCOPE_TARGET_INVALID", "Invalid connection target.", status_code=422
            )
        person = next(
            (
                profile
                for profile in self._directory_profiles(viewer, [counterpart])
                if profile.get("userId") == counterpart
            ),
            None,
        )
        if not person:
            raise ConnectionsError(
                "CONNECTION_SCOPE_TARGET_FORBIDDEN",
                "That connection target is not available.",
                status_code=404,
            )
        params = {"viewer": viewer, "counterpart": counterpart}
        row = self._execute_one(
            """SELECT EXISTS(SELECT 1 FROM connections c WHERE c.status='active'
                AND ((c.user_a_id=:viewer AND c.user_b_id=:counterpart)
                  OR (c.user_b_id=:viewer AND c.user_a_id=:counterpart))) AS connected""",
            params,
        )
        if not row:
            raise ConnectionsError(
                "CONNECTION_SCOPE_TARGET_FORBIDDEN",
                "That connection target is not available.",
                status_code=404,
            )
        request = self._execute_one(
            """SELECT id,requester_user_id,addressee_user_id,status FROM connection_requests
            WHERE (requester_user_id=:viewer AND addressee_user_id=:counterpart)
               OR (requester_user_id=:counterpart AND addressee_user_id=:viewer)
            ORDER BY (status='pending') DESC,created_at DESC,id DESC LIMIT 1""",
            params,
        )
        direction = "outgoing" if request and request["requester_user_id"] == viewer else "incoming"
        relationship = (
            "connected"
            if row["connected"]
            else f"pending_{direction}"
            if request and request["status"] == "pending"
            else "none"
        )
        return {
            "person": {
                "userId": counterpart,
                "publicPersonRef": person.get("publicPersonRef"),
                "displayName": person.get("displayName"),
                "photoUrl": person.get("photoUrl"),
                "email": None,
                "relationship": relationship,
            },
            "request": {
                "id": str(request["id"]),
                "direction": direction,
                "status": request["status"],
            }
            if request
            else None,
        }

    def get_information_scope_catalog(
        self,
        viewer_user_id: str,
        counterpart_user_id: str,
        *,
        query: str = "",
        domain: str = "",
        page: int = 1,
        limit: int = 20,
        catalog_revision: str = "",
    ) -> dict[str, Any]:
        """Search a person's dynamically discoverable ``attr.*`` scopes.

        Scope metadata is discoverable independently from the social graph.
        A relationship never grants access to values: callers must make a
        separate, consented request bound to a requester-owned connector key
        before an encrypted export can exist.
        """
        viewer = (viewer_user_id or "").strip()
        counterpart = (counterpart_user_id or "").strip()
        if not viewer or not counterpart or viewer == counterpart:
            raise ConnectionsError(
                "CONNECTION_SCOPE_TARGET_INVALID", "Invalid connection target.", status_code=422
            )
        safe_entries = self._safe_information_scope_entries(counterpart)
        return {
            "counterpartUserId": counterpart,
            **self.page_information_scope_entries(
                safe_entries,
                query=query,
                domain=domain,
                page=page,
                limit=limit,
                catalog_revision=catalog_revision,
            ),
        }

    @staticmethod
    def page_information_scope_entries(
        safe_entries: list[dict[str, Any]],
        *,
        query: str = "",
        domain: str = "",
        page: int = 1,
        limit: int = 100,
        catalog_revision: str = "",
        ranker: Callable[[list[dict[str, Any]]], list[dict[str, Any]]] | None = None,
    ) -> dict[str, Any]:
        """Page already-authorized metadata; this helper grants no read authority.

        ``ranker`` replaces the default ranking (the person-facing catalog
        search passes its synonym-aware one). It must only filter and order
        the entries it is given; the revision always digests the full catalog.
        """
        from hushh_mcp.consent.scope_generator import rank_scope_matches

        try:
            normalized_page = max(1, int(page or 1))
        except (TypeError, ValueError):
            normalized_page = 1
        try:
            normalized_limit = max(1, min(int(limit or 20), 100))
        except (TypeError, ValueError):
            normalized_limit = 20
        revision = hashlib.sha256(
            json.dumps(
                sorted(safe_entries, key=lambda entry: entry["scope"]),
                sort_keys=True,
                separators=(",", ":"),
            ).encode()
        ).hexdigest()
        reset = bool(catalog_revision and catalog_revision != revision)
        if reset:
            normalized_page = 1
        offset = (normalized_page - 1) * normalized_limit
        ranked = (
            ranker(safe_entries)
            if ranker is not None
            else rank_scope_matches(
                safe_entries,
                query=query,
                domain=domain,
                # Rank the bounded catalog before slicing it. Ranking only the
                # requested page makes `hasMore` false on page one and can move a
                # valid exact scope behind a different page boundary.
                limit=None,
            )
        )
        page_items = ranked[offset : offset + normalized_limit]
        domain_counts = Counter(str(entry.get("domain") or "") for entry in ranked)
        return {
            "items": [
                {key: value for key, value in entry.items() if key != "registry_handle"}
                for entry in page_items
            ],
            "page": normalized_page,
            "limit": normalized_limit,
            "hasMore": offset + len(page_items) < len(ranked),
            "totalCount": len(ranked),
            "catalogTruncated": False,
            "catalogRevision": revision,
            "paginationReset": reset,
            "nextPage": normalized_page + 1 if offset + len(page_items) < len(ranked) else None,
            "domains": [
                {"domain": name, "count": count} for name, count in sorted(domain_counts.items())
            ],
        }

    def _safe_information_scope_entries(self, counterpart_user_id: str) -> list[dict[str, Any]]:
        """Return the current safe catalog before ranking or pagination.

        Enumeration is separate from presentation ranking so a valid opaque
        scope cannot become unrequestable because it fell beyond a suggestion
        page. The caller still receives only public metadata; raw PKM values
        never enter this projection.
        """
        safe_entries: list[dict[str, Any]] = []
        raw_entries = [
            entry
            for entry in self._scope_entries_lookup(counterpart_user_id)
            if isinstance(entry, dict)
        ]
        # C7: every PKM sensitivity tag in the owner's catalog, by scope. A
        # wildcard inherits the tags of every branch it covers, because a grant
        # on it shares those branches too.
        tagged = [
            (str(entry.get("scope") or "").strip(), tag)
            for entry in raw_entries
            for tag in (entry.get("sensitivity_label"), entry.get("sensitivity"))
            if tag
        ]
        for entry in raw_entries:
            scope = str(entry.get("scope") or "").strip()
            if not self._is_requestable_dynamic_scope(scope):
                # Manifest metadata can contain collection markers, but only
                # the authored placement accepted by internal-path policy is
                # eligible for an external selector or token issuer.
                continue
            if not is_scope_requestable_by_others(scope):
                # Contract C4: runtime secrets, credentials, keys and tokens
                # are never requestable by another person. Every catalog page
                # and every request validation passes through here, so this
                # one check covers both listing and request creation.
                continue
            if (
                entry.get("exposure_eligibility") is False
                or entry.get("consumer_visible") is False
                or entry.get("internal_only") is True
                or entry.get("visibility_posture") == "private"
            ):
                continue
            safe_entries.append(
                {
                    "scope": scope,
                    "registry_handle": str(entry.get("registry_handle") or "").strip() or None,
                    "label": human_scope_label(scope, str(entry.get("label") or "")),
                    "description": str(entry.get("description") or "") or None,
                    "domain": str(entry.get("domain") or "") or None,
                    "path": str(entry.get("path") or "") or None,
                    "wildcard": bool(entry.get("wildcard")),
                    "sensitivity": scope_sensitivity(
                        scope,
                        [tag for tagged_scope, tag in tagged if covers(scope, tagged_scope)],
                    ),
                }
            )
        return safe_entries

    @staticmethod
    def _is_requestable_dynamic_scope(scope: str) -> bool:
        """Keep discovery and token issuance on the same dynamic-scope grammar.

        The manifest catalog also contains structural paths used to describe
        PKM collections. Those paths are useful to the owner but are not
        consent selectors. Checking the active token contract here prevents a
        profile or chat card from offering a value that approval would reject.
        """
        if not scope.startswith("attr.") or not ConsentScope.is_dynamic_scope(scope):
            return False
        scope_path = scope.split(".", 2)[-1]
        if is_internal_manifest_path(scope_path):
            return False
        return bool(ConsentScope.validate(scope))

    def get_exact_requestable_scope_entries(
        self, viewer_user_id: str, counterpart_user_id: str
    ) -> list[dict[str, Any]]:
        """Return the full current requestable catalog for server validation.

        This intentionally does not call the ranked/paged presentation path.
        The relationship and consent mutation layer uses this method to
        validate opaque references against current authority, independent of
        which page the user happened to load. Public profile visibility remains
        the owning profile/connection contract; this method only applies the
        safe, requestable scope policy and never broadens discovery.
        """
        viewer = (viewer_user_id or "").strip()
        counterpart = (counterpart_user_id or "").strip()
        if not viewer or not counterpart or viewer == counterpart:
            raise ConnectionsError(
                "CONNECTION_SCOPE_TARGET_INVALID", "Invalid connection target.", status_code=422
            )
        return self._safe_information_scope_entries(counterpart)

    def _assert_directory_visible(self, viewer_user_id: str, counterpart_user_id: str) -> None:
        directory_visible = getattr(self, "_directory_visible", None)
        if directory_visible is not None:
            if directory_visible(viewer_user_id, counterpart_user_id):
                return
            raise ConnectionsError(
                "CONNECTION_SCOPE_TARGET_FORBIDDEN",
                "That connection target is not available.",
                status_code=404,
            )
        visible_user_ids = {
            str(person.get("userId") or "").strip()
            for person in self._directory_lookup(viewer_user_id)
        }
        if counterpart_user_id not in visible_user_ids:
            raise ConnectionsError(
                "CONNECTION_SCOPE_TARGET_FORBIDDEN",
                "That connection target is not available.",
                status_code=404,
            )

    def _resolve_scope_handles(
        self, owner_user_id: str, handles: list[str] | None
    ) -> list[dict[str, str]]:
        requested = {
            str(handle or "").strip() for handle in (handles or []) if str(handle or "").strip()
        }
        if len(requested) > 25:
            raise ConnectionsError(
                "CONNECTION_SCOPE_LIMIT", "Too many connection scopes.", status_code=422
            )
        # Preserve the established no-scope connection path. It has no reason to
        # inspect a counterpart's capability catalog.
        if not requested:
            return []
        available = {item["handle"]: item for item in self._scope_catalog_for_owner(owner_user_id)}
        invalid = requested.difference(available)
        if invalid:
            logger.warning(
                "connections.resolve_scope_handles_warning owner_user_id=%s invalid_handles=%s",
                owner_user_id,
                invalid,
            )
            requested = requested.intersection(available)
        return [available[handle] for handle in sorted(requested)]

    def _record_scope_event(
        self,
        proposal_id: str,
        *,
        event_type: str,
        actor_user_id: str | None,
        reason: str | None = None,
    ) -> None:
        self._execute_one(
            """
            INSERT INTO connection_scope_proposal_events (
              connection_scope_proposal_id, event_type, actor_user_id, reason
            ) VALUES (
              CAST(:proposal_id AS UUID), :event_type, :actor_user_id, :reason
            ) RETURNING id
            """,
            {
                "proposal_id": proposal_id,
                "event_type": event_type,
                "actor_user_id": actor_user_id,
                "reason": reason,
            },
        )

    def _proposal_items(self, request_id: str) -> list[dict[str, Any]]:
        rows = self._execute_many(
            """
            SELECT id, scope_handle, capability_key, direction, owner_user_id,
                   receiver_user_id, status, created_at, expires_at, resolved_at
            FROM connection_scope_proposals
            WHERE connection_request_id = :request_id
            ORDER BY direction ASC, created_at ASC, id ASC
            """,
            {"request_id": request_id},
        )
        return self._scope_items(rows)

    @staticmethod
    def _scope_items(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
        return [
            {
                "id": str(row.get("id") or ""),
                "scopeHandle": str(row.get("scope_handle") or ""),
                "direction": str(row.get("direction") or ""),
                "label": _capability_label(row.get("capability_key")),
                "description": _capability_description(row.get("capability_key")),
                "status": str(row.get("status") or "pending"),
                "createdAt": _iso(row.get("created_at")),
                "expiresAt": _iso(row.get("expires_at")),
                "resolvedAt": _iso(row.get("resolved_at")),
            }
            for row in rows
        ]

    def _expire_pending_scope_proposals(self, request_id: str) -> int:
        """Settle review choices whose consent window elapsed.

        Acceptance owns the parent request lock. This compare-and-transition
        still makes a concurrent maintenance sweep harmless: only the winner
        receives rows and therefore only the winner writes EXPIRED events.
        """
        rows = self._execute_many(
            """
            UPDATE connection_scope_proposals
            SET status = 'expired', resolved_at = COALESCE(resolved_at, NOW())
            WHERE connection_request_id = :request_id
              AND status = 'pending'
              AND expires_at <= NOW()
            RETURNING id
            """,
            {"request_id": request_id},
        )
        for row in rows:
            self._record_scope_event(
                str(row.get("id") or ""),
                event_type="EXPIRED",
                actor_user_id=None,
                reason="scope_review_window_expired",
            )
        return len(rows)

    def _reviewable_scope_proposals(self, request_id: str) -> list[dict[str, Any]]:
        """Lock and return only still-current bilateral scope choices."""
        return self._execute_many(
            """
            SELECT id, scope_handle, capability_key, direction,
                   owner_user_id, receiver_user_id, status, expires_at
            FROM connection_scope_proposals
            WHERE connection_request_id = :request_id
              AND status = 'pending'
              AND expires_at > NOW()
            ORDER BY created_at ASC, id ASC
            FOR UPDATE
            """,
            {"request_id": request_id},
        )

    def _scope_proposal_history_exists(self, request_id: str) -> bool:
        """Return whether a request ever carried a bilateral scope choice.

        Expiry maintenance may settle a proposal before a caller retries the
        request. The immutable proposal row is therefore the durable signal
        that a now-empty pending request was a scope-review envelope, rather
        than an ordinary connection request.
        """
        return bool(
            self._execute_one(
                """
                SELECT id
                FROM connection_scope_proposals
                WHERE connection_request_id = :request_id
                ORDER BY created_at ASC, id ASC
                LIMIT 1
                """,
                {"request_id": request_id},
            )
        )

    def expire_due_capabilities(self) -> int:
        """Expire proposal-bound capability projections atomically.

        Every read path also tests ``expires_at`` directly, so authorization
        fails closed even before this maintenance projection runs. This method
        turns that temporal boundary into durable proposal/share history for
        the worker and for any explicit maintenance invocation.
        """
        with self._transaction():
            proposals = self._execute_many(
                """
                UPDATE connection_scope_proposals
                SET status = 'expired', resolved_at = COALESCE(resolved_at, NOW())
                WHERE status IN ('pending', 'active') AND expires_at <= NOW()
                RETURNING id
                """
            )
            if not proposals:
                return 0

            proposal_ids = [str(row.get("id") or "") for row in proposals]
            for proposal_id in proposal_ids:
                self._record_scope_event(
                    proposal_id,
                    event_type="EXPIRED",
                    actor_user_id=None,
                    reason="capability_expired",
                )

            grants = self._execute_many(
                """
                UPDATE relationship_share_grants grant_row
                SET status = 'expired', revoked_at = NOW(), updated_at = NOW(),
                    metadata = COALESCE(grant_row.metadata, '{}'::jsonb)
                      || jsonb_build_object('expired_reason', 'capability_expired')
                WHERE grant_row.status = 'active'
                  AND grant_row.connection_scope_proposal_id = ANY(
                    CAST(:proposal_ids AS uuid[])
                  )
                RETURNING grant_row.id, grant_row.relationship_id, grant_row.grant_key,
                          grant_row.provider_user_id, grant_row.receiver_user_id,
                          grant_row.connection_request_id,
                          grant_row.connection_scope_proposal_id
                """,
                {"proposal_ids": proposal_ids},
            )
            for grant in grants:
                params = {
                    "grant_id": str(grant.get("id") or ""),
                    "relationship_id": str(grant.get("relationship_id") or ""),
                    "grant_key": str(grant.get("grant_key") or ""),
                    "provider_user_id": str(grant.get("provider_user_id") or ""),
                    "receiver_user_id": str(grant.get("receiver_user_id") or ""),
                    "request_id": str(grant.get("connection_request_id") or ""),
                    "proposal_id": str(grant.get("connection_scope_proposal_id") or ""),
                }
                self._execute_one(
                    """
                    INSERT INTO relationship_share_events (
                      share_grant_id, relationship_id, grant_key, event_type,
                      provider_user_id, receiver_user_id, connection_request_id,
                      connection_scope_proposal_id, metadata, created_at
                    ) VALUES (
                      CAST(:grant_id AS UUID), CAST(:relationship_id AS UUID), :grant_key, 'EXPIRED',
                      :provider_user_id, :receiver_user_id,
                      CAST(:request_id AS UUID), CAST(:proposal_id AS UUID),
                      jsonb_build_object('reason', 'capability_expired'), NOW()
                    ) RETURNING id
                    """,
                    params,
                )
                self._execute_one(
                    """
                    UPDATE ria_pick_share_artifacts
                    SET status = 'expired', updated_at = NOW()
                    WHERE relationship_id = CAST(:relationship_id AS UUID)
                      AND grant_key = :grant_key AND status = 'active'
                    RETURNING id
                    """,
                    params,
                )

            self._execute_many(
                """
                UPDATE advisor_investor_relationships relationship
                SET status = 'revoked', revoked_at = NOW(), updated_at = NOW()
                WHERE relationship.id = ANY(
                  CAST(:relationship_ids AS uuid[])
                )
                  AND NOT EXISTS (
                    SELECT 1
                    FROM relationship_share_grants active_grant
                    JOIN connection_scope_proposals active_proposal
                      ON active_proposal.id = active_grant.connection_scope_proposal_id
                     AND active_proposal.status = 'active'
                     AND active_proposal.expires_at > NOW()
                    WHERE active_grant.relationship_id = relationship.id
                      AND active_grant.status = 'active'
                      AND active_grant.connection_scope_proposal_id IS NOT NULL
                  )
                RETURNING relationship.id
                """,
                {"relationship_ids": [str(grant.get("relationship_id") or "") for grant in grants]},
            )
        return len(proposals)

    def get_scope_proposal_history(self, user_id: str, request_id: str) -> dict[str, Any]:
        """Return public proposal status/history to one request participant.

        Capability keys and counterpart-only identifiers stay server-side. The
        immutable event trail exists for a recipient to understand the decision
        lifecycle, not as a directory or relationship discovery API.
        """
        request = self._load_request(request_id)
        viewer = (user_id or "").strip()
        if viewer not in {
            str(request.get("requester_user_id") or ""),
            str(request.get("addressee_user_id") or ""),
        }:
            raise ConnectionsError(
                "CONNECTION_SCOPE_HISTORY_FORBIDDEN",
                "You cannot view this connection proposal.",
                status_code=403,
            )
        items = self._proposal_items(str(request.get("id") or ""))
        event_rows = self._execute_many(
            """
            SELECT connection_scope_proposal_id, event_type, reason, created_at
            FROM connection_scope_proposal_events
            WHERE connection_scope_proposal_id IN (
              SELECT id
              FROM connection_scope_proposals
              WHERE connection_request_id = :request_id
            )
            ORDER BY created_at ASC, id ASC
            """,
            {"request_id": str(request.get("id") or "")},
        )
        events_by_proposal: dict[str, list[dict[str, Any]]] = {}
        for row in event_rows:
            proposal_id = str(row.get("connection_scope_proposal_id") or "")
            events_by_proposal.setdefault(proposal_id, []).append(
                {
                    "type": str(row.get("event_type") or ""),
                    "reason": row.get("reason"),
                    "createdAt": _iso(row.get("created_at")),
                }
            )
        return {
            "requestId": str(request.get("id") or ""),
            "items": [
                {
                    **{key: value for key, value in item.items() if key != "id"},
                    "history": events_by_proposal.get(str(item.get("id") or ""), []),
                }
                for item in items
            ],
        }

    def _request_payload(self, row: dict[str, Any]) -> dict[str, Any]:
        request_id = str(row.get("id") or "")
        return {
            "id": request_id,
            "requesterUserId": str(row.get("requester_user_id") or ""),
            "addresseeUserId": str(row.get("addressee_user_id") or ""),
            "status": str(row.get("status") or "pending"),
            "message": row.get("message"),
            "scopes": self._proposal_items(request_id) if request_id else [],
        }

    def pending_from_ref(self, owner: str, person_ref: str, chat: str) -> dict[str, Any]:
        """Bind an existing request to the participant and the time this card was issued."""
        from hushh_mcp.services.connect_person_ref import (
            ConnectRefError,
            chat_digest,
            open_connect_person,
        )

        try:
            person = open_connect_person(person_ref, owner=owner, chat=chat_digest(chat))
        except ConnectRefError:
            raise ConnectionsError(
                "CONNECTION_CARD_EXPIRED", "Ask again.", status_code=410
            ) from None
        incoming = person.relationship == "pending_incoming"
        if not incoming and person.relationship != "pending_outgoing":
            raise ConnectionsError("CONNECTION_NOT_PENDING", "No pending request.", status_code=409)
        row = self._execute_one(
            """
            SELECT id, EXISTS (
                SELECT 1 FROM connection_scope_proposals p
                WHERE p.connection_request_id = cr.id AND p.status = 'pending'
            ) AS scopes
            FROM connection_requests cr
            WHERE cr.requester_user_id = :sender AND cr.addressee_user_id = :receiver
              AND cr.status = 'pending' AND cr.created_at <= to_timestamp(:issued / 1000.0)
            LIMIT 1
            """,
            {
                "sender": person.target if incoming else owner,
                "receiver": owner if incoming else person.target,
                "issued": person.issued_at_ms,
            },
        )
        if not row:
            raise ConnectionsError("CONNECTION_CHANGED", "This request changed.", status_code=409)
        return {"id": str(row["id"]), "incoming": incoming, "scopes": bool(row["scopes"])}

    # ---- Writes ----
    def request_from_ref(
        self, requester_user_id: str, *, person_ref: str, conversation_id: str
    ) -> dict[str, Any]:
        """Send the request behind a chat profile card, checking everything again.

        The reference only names a person. Whether they can still be found, the relationship
        and earlier requests are read now, the last two under the same lock as the send.
        """
        from hushh_mcp.services.connect_person_ref import (
            ConnectRefError,
            chat_digest,
            open_connect_person,
        )

        try:
            person = open_connect_person(
                person_ref, owner=requester_user_id, chat=chat_digest(conversation_id)
            )
        except ConnectRefError:
            raise ConnectionsError(
                "CONNECTION_CARD_EXPIRED",
                "This card has expired. Ask One to find them again.",
                status_code=410,
            ) from None
        if person.relationship != "none":
            raise ConnectionsError("CONNECTION_CHANGED", "This request changed.", status_code=409)
        self._assert_directory_visible(requester_user_id, person.target)
        return self.create_request(
            requester_user_id,
            addressee_user_id=person.target,
            card_issued_at_ms=person.issued_at_ms,
        )

    def _assert_card_unused(
        self,
        requester_user_id: str,
        target: str,
        *,
        issued_at_ms: int,
        pending: dict[str, Any] | None,
    ) -> None:
        """Refuse a card tap that would answer their request, or send a second one.

        Runs inside ``create_request``'s transaction, after its lock and its wait for a
        request someone is answering, so two taps can't both pass. A second tap still
        returns the request already waiting.
        """
        if pending:
            if str(pending.get("requester_user_id") or "") != requester_user_id:
                raise ConnectionsError(
                    "CONNECTION_REQUEST_INCOMING",
                    "They already sent you a request. You can accept it in Connect.",
                    status_code=409,
                )
            return
        used = self._execute_one(
            """
            SELECT id
            FROM connection_requests
            WHERE requester_user_id = :a
              AND addressee_user_id = :b
              AND created_at >= to_timestamp(CAST(:card_issued_at_ms AS DOUBLE PRECISION) / 1000)
            LIMIT 1
            """,
            {"a": requester_user_id, "b": target, "card_issued_at_ms": issued_at_ms},
        )
        if used:
            raise ConnectionsError(
                "CONNECTION_CARD_USED",
                "This card was already used. Ask One to find them again.",
                status_code=409,
            )

    def create_request(
        self,
        requester_user_id: str,
        *,
        addressee_user_id: str | None = None,
        query: str | None = None,
        message: str | None = None,
        requested_scope_handles: list[str] | None = None,
        offered_scope_handles: list[str] | None = None,
        card_issued_at_ms: int | None = None,
    ) -> dict[str, Any]:
        requester_user_id = (requester_user_id or "").strip()
        if not requester_user_id:
            raise ConnectionsError(
                "CONNECTION_REQUESTER_MISSING", "Missing requester id.", status_code=422
            )

        if addressee_user_id:
            target = addressee_user_id.strip()
        elif query:
            target = self._resolve_query(requester_user_id, query)
        else:
            raise ConnectionsError(
                "CONNECTION_IDENTIFIER_MISSING",
                "Provide an addressee_user_id or a name query.",
                status_code=422,
            )

        if not target:
            raise ConnectionsError(
                "CONNECTION_TARGET_MISSING", "Resolved an empty user id.", status_code=422
            )
        if target == requester_user_id:
            raise ConnectionsError(
                "CONNECTION_NO_SELF", "You cannot connect with yourself.", status_code=422
            )
        # Direct identifiers are selectors, not authority. A scope-bearing
        # request must pass the same owner-controlled directory boundary as
        # discovery, otherwise a caller who knows an RIA user id could
        # manufacture a deterministic opaque handle and probe a capability
        # relationship. Preserve the established generic compatibility path.
        if requested_scope_handles or offered_scope_handles:
            self._assert_directory_visible(requester_user_id, target)

        with self._transaction():
            transaction_connection = getattr(self, "_transaction_connection", None)
            # Contact sync, disconnect, and request creation share this sorted
            # per-user gate. Whichever action wins is fully visible to the next
            # one, so a stale client cannot leave a redundant pending request
            # immediately after an automatic connection is created.
            active_connection = None
            if transaction_connection is not None:
                lock_connection_graph_users(
                    transaction_connection,
                    user_ids={requester_user_id, target},
                )
                active_connection = self._execute_one(
                    """
                    SELECT id
                    FROM connections
                    WHERE user_a_id = LEAST(:a, :b)
                      AND user_b_id = GREATEST(:a, :b)
                      AND status = 'active'
                    LIMIT 1
                    """,
                    {"a": requester_user_id, "b": target},
                )
            requested_scopes = self._resolve_scope_handles(target, requested_scope_handles)
            offered_scopes = self._resolve_scope_handles(requester_user_id, offered_scope_handles)
            if active_connection and not requested_scopes and not offered_scopes:
                raise ConnectionsError(
                    "CONNECTION_ALREADY_CONNECTED",
                    "You are already connected with this person.",
                    status_code=409,
                )

            # Idempotent: if a pending request already exists (either direction), return it.
            existing = self._execute_one(
                """
                SELECT id, requester_user_id, addressee_user_id, status, message
                FROM connection_requests
                WHERE status = 'pending'
                  AND (
                    (requester_user_id = :a AND addressee_user_id = :b)
                    OR (requester_user_id = :b AND addressee_user_id = :a)
                  )
                ORDER BY created_at ASC, id ASC
                LIMIT 1
                FOR UPDATE
                """,
                {"a": requester_user_id, "b": target},
            )
            if card_issued_at_ms is not None:
                self._assert_card_unused(
                    requester_user_id,
                    target,
                    issued_at_ms=card_issued_at_ms,
                    pending=existing,
                )
            if existing:
                # A pending request is idempotent only when it represents the
                # same bilateral scope envelope. Returning an older request
                # for a newly selected scope is a false success: the new scope
                # was never proposed. Runtime transactions settle expired
                # choices, lock the remaining proposal set, and compare it in
                # the existing request's direction before returning it.
                if transaction_connection is not None:
                    existing_request_id = str(existing.get("id") or "")
                    proposals = self._reviewable_scope_proposals(existing_request_id)
                    expired_count = self._expire_pending_scope_proposals(existing_request_id)
                    caller_requested = {scope["handle"] for scope in requested_scopes}
                    caller_offered = {scope["handle"] for scope in offered_scopes}
                    stale_scope_envelope = bool(expired_count)
                    if (
                        not proposals
                        and not stale_scope_envelope
                        and active_connection
                        and (caller_requested or caller_offered)
                    ):
                        stale_scope_envelope = self._scope_proposal_history_exists(
                            existing_request_id
                        )
                    if not proposals and stale_scope_envelope:
                        cancelled = self._execute_one(
                            """
                            UPDATE connection_requests
                            SET status = 'cancelled',
                                responded_at = COALESCE(responded_at, NOW()),
                                updated_at = NOW(),
                                metadata = COALESCE(metadata, '{}'::jsonb)
                                  || jsonb_build_object(
                                    'supersededReason', 'scope_review_expired'
                                  )
                            WHERE id = CAST(:request_id AS UUID)
                              AND status = 'pending'
                            RETURNING id
                            """,
                            {"request_id": existing_request_id},
                        )
                        if not cancelled:
                            raise ConnectionsError(
                                "CONNECTION_SCOPE_REVIEW_STALE",
                                "A connection scope changed or expired. Review the request again.",
                                status_code=409,
                            )
                        # Continue below and create a fresh request envelope in
                        # this same transaction. The expired proposal audit and
                        # parent cancellation therefore commit with its replacement.
                        existing = None
                    else:
                        existing_requested = {
                            str(proposal.get("scope_handle") or "")
                            for proposal in proposals
                            if str(proposal.get("direction") or "") == "requested"
                        }
                        existing_offered = {
                            str(proposal.get("scope_handle") or "")
                            for proposal in proposals
                            if str(proposal.get("direction") or "") == "offered"
                        }
                        same_direction = str(existing.get("requester_user_id") or "") == (
                            requester_user_id
                        )
                        has_scopes = bool(
                            existing_requested
                            or existing_offered
                            or caller_requested
                            or caller_offered
                        )
                        if has_scopes and (
                            not same_direction
                            or existing_requested != caller_requested
                            or existing_offered != caller_offered
                        ):
                            raise ConnectionsError(
                                "CONNECTION_SCOPE_REVIEW_ALREADY_PENDING",
                                "A different connection scope review is already pending.",
                                status_code=409,
                            )
                if existing:
                    return self._request_payload(existing)

            # `accept_request` owns the pending-request row rather than this
            # graph gate. If it was already accepting the row when our first
            # connection read ran, the pending SELECT above waits for that
            # transaction and then sees no pending row. Re-read the canonical
            # graph after that wait so its newly committed connection cannot
            # be followed by a redundant unscoped request.
            if transaction_connection is not None and active_connection is None:
                active_connection = self._execute_one(
                    """
                    SELECT id
                    FROM connections
                    WHERE user_a_id = LEAST(:a, :b)
                      AND user_b_id = GREATEST(:a, :b)
                      AND status = 'active'
                    LIMIT 1
                    """,
                    {"a": requester_user_id, "b": target},
                )
                if active_connection and not requested_scopes and not offered_scopes:
                    raise ConnectionsError(
                        "CONNECTION_ALREADY_CONNECTED",
                        "You are already connected with this person.",
                        status_code=409,
                    )

            # The insert is also the block check: a person who declined-and-
            # blocked this requester (Google Play user-generated content
            # policy) gets no new request, and no extra round trip is added.
            # A direct ID bypasses search. Apply the same verified identity
            # exclusion atomically, without revealing which contact matched.
            exclusion = DIRECTORY_VIEWER_SELF_EXCLUSION_SQL.replace(":owner_user_id", ":requester")
            row = self._execute_one(
                f"""
                INSERT INTO connection_requests (
                  requester_user_id, addressee_user_id, status, message, created_at, updated_at
                )
                SELECT :requester, :addressee, 'pending', :message, NOW(), NOW()
                WHERE NOT EXISTS (
                  SELECT 1 FROM connection_requests blocked
                  WHERE blocked.requester_user_id = :requester
                    AND blocked.addressee_user_id = :addressee
                    AND blocked.status = 'rejected'
                    AND blocked.metadata ->> 'blocked_by' = :addressee
                )
                AND NOT EXISTS (
                  SELECT 1 FROM actor_identity_cache identity
                  WHERE identity.user_id = :addressee AND NOT ({exclusion})
                )
                RETURNING id
                """,  # nosec B608 -- static directory predicate, bound parameters
                {"requester": requester_user_id, "addressee": target, "message": message},
            )
            if not row:
                # Neutral wording: a blocked person is not told they were blocked.
                raise ConnectionsError(
                    "CONNECTION_UNAVAILABLE",
                    "You can't send a request to this person.",
                    status_code=403,
                )
            # All child proposals and their immutable events commit with the
            # parent request. The nudge stays outside this transaction.
            request_id = str((row or {}).get("id") or "")
            for scope in requested_scopes:
                proposal = self._execute_one(
                    """
                    INSERT INTO connection_scope_proposals (
                      connection_request_id, scope_handle, capability_key, direction,
                      owner_user_id, receiver_user_id, status, metadata
                    ) VALUES (
                      :request_id, :scope_handle, :capability_key, 'requested',
                      :owner_user_id, :receiver_user_id, 'pending', '{}'::jsonb
                    ) RETURNING id
                    """,
                    {
                        "request_id": request_id,
                        "scope_handle": scope["handle"],
                        "capability_key": scope["capabilityKey"],
                        "owner_user_id": target,
                        "receiver_user_id": requester_user_id,
                    },
                )
                if proposal:
                    self._record_scope_event(
                        str(proposal.get("id") or ""),
                        event_type="PROPOSED",
                        actor_user_id=requester_user_id,
                    )
            for scope in offered_scopes:
                proposal = self._execute_one(
                    """
                    INSERT INTO connection_scope_proposals (
                      connection_request_id, scope_handle, capability_key, direction,
                      owner_user_id, receiver_user_id, status, metadata
                    ) VALUES (
                      :request_id, :scope_handle, :capability_key, 'offered',
                      :owner_user_id, :receiver_user_id, 'pending', '{}'::jsonb
                    ) RETURNING id
                    """,
                    {
                        "request_id": request_id,
                        "scope_handle": scope["handle"],
                        "capability_key": scope["capabilityKey"],
                        "owner_user_id": requester_user_id,
                        "receiver_user_id": target,
                    },
                )
                if proposal:
                    self._record_scope_event(
                        str(proposal.get("id") or ""),
                        event_type="PROPOSED",
                        actor_user_id=requester_user_id,
                    )
        self._notify_new_request(target, requester_user_id, request_id)
        # Avoid a redundant post-insert read for ordinary connections. Scoped
        # requests are hydrated from the canonical child rows on the next
        # request/list read; authority never comes from this response.
        return {
            "id": request_id,
            "requesterUserId": requester_user_id,
            "addresseeUserId": target,
            "status": "pending",
            "message": message,
            "scopes": [],
        }

    def create_request_from_nearby_alias(
        self,
        requester_user_id: str,
        *,
        participant_alias: str,
        requester_presence_version: int,
        target_presence_version: int,
    ) -> dict[str, str] | None:
        """Atomically revalidate nearby aliases and create the canonical request.

        Exact radius was checked against encrypted anchors immediately before
        this call. The presence versions bind that assessment to this transaction:
        if either owner checks out, expires, or checks in elsewhere first, no
        request is written. The alias is resolved without a row lock, then the
        same sorted graph gate as contact sync is acquired before both presence
        rows are locked and revalidated. Opposite-direction and contact-sync
        writes therefore cannot race past one another. The nearby source is
        deliberately not copied into durable request metadata.
        """

        requester = (requester_user_id or "").strip()
        alias = (participant_alias or "").strip()
        if (
            not requester
            or not alias
            or int(requester_presence_version) <= 0
            or int(target_presence_version) <= 0
        ):
            return None

        params = {
            "requester_user_id": requester,
            "participant_alias": alias,
            "requester_presence_version": int(requester_presence_version),
            "target_presence_version": int(target_presence_version),
        }
        db = get_db()
        with db.engine.begin() as conn:
            # Resolve the opaque alias before the shared graph gate without
            # holding a presence row. Taking a presence lock first would invert
            # account-reset's graph-gate -> presence order and create a deadlock.
            candidate_rows = conn.execute(
                text(
                    """
                    SELECT p.owner_user_id
                    FROM one_location_nearby_presences p
                    JOIN actor_identity_cache profile
                      ON profile.user_id = p.owner_user_id
                     AND profile.phone_verified = TRUE
                    WHERE (
                        p.owner_user_id = :requester_user_id
                        OR p.participant_alias = CAST(:participant_alias AS UUID)
                      )
                      AND p.status = 'active'
                      AND p.expires_at > NOW()
                    ORDER BY p.owner_user_id
                    """
                ),
                params,
            ).fetchall()
            candidate_owner_ids = {
                str(self._row_mapping(row).get("owner_user_id") or "").strip()
                for row in candidate_rows
            }
            candidate_targets = sorted(candidate_owner_ids - {requester})
            if requester not in candidate_owner_ids or len(candidate_targets) != 1:
                return None
            target_user_id = candidate_targets[0]
            lock_connection_graph_users(
                conn,
                user_ids={requester, target_user_id},
            )
            params = {**params, "target_user_id": target_user_id}

            exclusion = DIRECTORY_VIEWER_SELF_EXCLUSION_SQL.replace(
                ":owner_user_id", ":requester_user_id"
            )
            result = conn.execute(
                text(
                    f"""
                    WITH locked AS MATERIALIZED (
                      SELECT
                        p.owner_user_id,
                        p.participant_alias,
                        p.allow_connection_requests,
                        p.version
                      FROM one_location_nearby_presences p
                      JOIN actor_identity_cache identity
                        ON identity.user_id = p.owner_user_id
                       AND identity.phone_verified = TRUE
                      WHERE (
                          p.owner_user_id = :requester_user_id
                          OR p.participant_alias = CAST(:participant_alias AS UUID)
                        )
                        AND p.status = 'active'
                        AND p.expires_at > NOW()
                        AND (p.owner_user_id = :requester_user_id OR ({exclusion}))
                      ORDER BY p.owner_user_id
                      FOR UPDATE OF p
                    ),
                    eligible AS MATERIALIZED (
                      SELECT
                        viewer.owner_user_id AS requester_user_id,
                        target.owner_user_id AS addressee_user_id,
                        target.allow_connection_requests
                      FROM locked viewer
                      JOIN locked target
                        ON target.participant_alias = CAST(:participant_alias AS UUID)
                       AND target.owner_user_id <> viewer.owner_user_id
                       AND target.owner_user_id = :target_user_id
                      WHERE viewer.owner_user_id = :requester_user_id
                        AND viewer.version = :requester_presence_version
                        AND target.version = :target_presence_version
                    ),
                    connected AS MATERIALIZED (
                      SELECT 1
                      FROM connections c
                      JOIN eligible e
                        ON c.user_a_id = LEAST(
                             e.requester_user_id,
                             e.addressee_user_id
                           )
                       AND c.user_b_id = GREATEST(
                             e.requester_user_id,
                             e.addressee_user_id
                           )
                      WHERE c.status = 'active'
                      LIMIT 1
                    ),
                    existing AS MATERIALIZED (
                      SELECT cr.requester_user_id, cr.addressee_user_id
                      FROM connection_requests cr
                      JOIN eligible e
                        ON (
                          (
                            cr.requester_user_id = e.requester_user_id
                            AND cr.addressee_user_id = e.addressee_user_id
                          )
                          OR
                          (
                            cr.requester_user_id = e.addressee_user_id
                            AND cr.addressee_user_id = e.requester_user_id
                          )
                        )
                      WHERE cr.status = 'pending'
                      LIMIT 1
                    ),
                    inserted AS (
                      INSERT INTO connection_requests (
                        requester_user_id,
                        addressee_user_id,
                        status,
                        message,
                        created_at,
                        updated_at
                      )
                      SELECT
                        e.requester_user_id,
                        e.addressee_user_id,
                        'pending',
                        NULL,
                        NOW(),
                        NOW()
                      FROM eligible e
                      WHERE e.allow_connection_requests = TRUE
                        AND NOT EXISTS (SELECT 1 FROM connected)
                        AND NOT EXISTS (SELECT 1 FROM existing)
                      ON CONFLICT DO NOTHING
                      RETURNING id, requester_user_id, addressee_user_id
                    )
                    SELECT
                      e.addressee_user_id AS target_user_id,
                      CASE
                        WHEN EXISTS (SELECT 1 FROM connected) THEN 'connected'
                        WHEN EXISTS (
                          SELECT 1
                          FROM existing
                          WHERE requester_user_id = e.requester_user_id
                        ) THEN 'pending_outgoing'
                        WHEN EXISTS (SELECT 1 FROM existing) THEN 'pending_incoming'
                        ELSE 'pending_outgoing'
                      END AS relationship,
                      EXISTS (SELECT 1 FROM inserted) AS created,
                      -- The new row's id, so the nudge can deep-link to the
                      -- review sheet. Without it this path could only ever send
                      -- the unscoped Connections-list link.
                      (SELECT i.id FROM inserted i LIMIT 1) AS created_request_id
                    FROM eligible e
                    WHERE EXISTS (SELECT 1 FROM connected)
                       OR EXISTS (SELECT 1 FROM existing)
                       OR e.allow_connection_requests = TRUE
                    LIMIT 1
                    """  # nosec B608 -- static directory predicate, bound parameters
                ),
                params,
            )
            mapped = result.mappings().first()
            row = dict(mapped) if mapped is not None else None

        if not row:
            return None
        if bool(row.get("created")):
            self._notify_new_request(
                str(row.get("target_user_id") or ""),
                requester,
                str(row.get("created_request_id") or ""),
            )
        return {"relationship": str(row.get("relationship") or "")}

    @staticmethod
    def _canonical_pair(x: str, y: str) -> tuple[str, str]:
        """Order a pair the way `connections_canonical_order` will judge it.

        The table declares `CHECK (user_a_id < user_b_id)`, and that `<` is
        evaluated by Postgres under the database collation -- `en_US.UTF8`,
        which compares case-insensitively at the primary level. Python's `<` is
        bytewise, so every uppercase letter sorts before every lowercase one.
        The two disagree, and they disagreed silently:

            'RPNmQAmVdlNz84GVfXxta50wnYx1' < 'oGltkj09rMcRnru7sBvfziC94px1'
            Python   -> True          Postgres -> False

        A pair ordered by Python and then inserted was rejected outright with
        CheckViolation, so accepting a connection failed whenever two Firebase
        UIDs differed in case at the first distinguishing character -- roughly
        half of all pairs, forever. It read as intermittent because the other
        half worked, and the route logged nothing, so the only symptom was
        "That didn't go through. Try again." Measured on UAT: 88 of 390 pending
        requests could never have been accepted.

        Note the survivorship trap in the data. Every row in `connections`
        agrees with Python's ordering, which looks like proof the code is fine.
        It is the opposite: the disagreeing pairs were refused at INSERT, so
        they were never written.

        Ordering is therefore delegated to the database, which owns the
        constraint. Reproducing a collation in Python would only recreate the
        same drift the moment the database's collation changed.
        """
        return (x, y) if x < y else (y, x)

    def _notify_new_request(
        self,
        addressee_user_id: str,
        requester_user_id: str,
        connection_request_id: str | None = None,
    ) -> None:
        """Fire the (best-effort) addressee nudge. Never raises.

        ``connection_request_id`` is what lets the notification deep-link to the
        review sheet rather than the Connections list -- the Consent Center opens
        that sheet purely from ``?requestId``. It is threaded through here rather
        than re-queried in the notifier because both call sites already hold it.
        The requester's display name is deliberately NOT looked up here: this
        runs immediately after a write, and the notifier resolves it lazily so a
        cosmetic read never sits on the request path.
        """
        notifier = getattr(self, "_notifier", None)
        if notifier is None:
            return
        try:
            notifier(
                addressee_user_id=addressee_user_id,
                requester_user_id=requester_user_id,
                connection_request_id=str(connection_request_id or "").strip() or None,
            )
        except Exception as exc:  # noqa: BLE001
            logger.warning("connections.notify_failed error=%s", exc)

    def _notify_request_cancelled(
        self,
        addressee_user_id: str,
        requester_user_id: str,
        connection_request_id: str | None = None,
    ) -> None:
        """Fire the (best-effort) addressee nudge when a request is withdrawn.

        Never raises, and always called after the transaction commits -- a
        broken notifier must never unwind the cancellation itself.
        """
        notifier = getattr(self, "_cancel_notifier", None)
        if notifier is None:
            return
        try:
            notifier(
                addressee_user_id=addressee_user_id,
                requester_user_id=requester_user_id,
                connection_request_id=str(connection_request_id or "").strip() or None,
            )
        except Exception as exc:  # noqa: BLE001
            logger.warning("connections.notify_cancelled_failed error=%s", exc)

    def _notify_request_resolved(
        self,
        requester_user_id: str,
        resolver_user_id: str,
        *,
        accepted: bool,
        connection_request_id: str | None = None,
    ) -> None:
        """Fire the (best-effort) requester nudge once accept/reject commits.

        Same shape as `_notify_new_request`: called AFTER the transaction
        commits (never inside it -- push is best-effort and must not become a
        reason the mutation itself can fail or roll back), never raises, and
        resolves the resolver's display name lazily inside the notifier so
        this stays a cheap call on the response path.
        """
        notifier = getattr(self, "_resolution_notifier", None)
        if notifier is None:
            return
        try:
            notifier(
                requester_user_id=requester_user_id,
                resolver_user_id=resolver_user_id,
                accepted=accepted,
                connection_request_id=str(connection_request_id or "").strip() or None,
            )
        except Exception as exc:  # noqa: BLE001
            logger.warning("connections.notify_resolved_failed error=%s", exc)

    def _notify_connection_removed(
        self,
        recipient_user_id: str,
        counterpart_user_id: str,
        *,
        actor_user_id: str,
        connection_id: str,
        revocation_id: str,
    ) -> None:
        """Wake one side after disconnect commits; notifier failures are inert."""
        notifier = getattr(self, "_disconnect_notifier", None)
        if notifier is None:
            return
        try:
            notifier(
                recipient_user_id=recipient_user_id,
                counterpart_user_id=counterpart_user_id,
                actor_user_id=actor_user_id,
                connection_id=connection_id,
                revocation_id=revocation_id,
            )
        except Exception as exc:  # noqa: BLE001
            logger.warning("connections.notify_removed_failed error=%s", exc)

    def _load_request(self, request_id: str, *, for_update: bool = False) -> dict[str, Any]:
        lock_clause = " FOR UPDATE" if for_update else ""
        row = self._execute_one(
            f"""
            SELECT id, requester_user_id, addressee_user_id, status
            FROM connection_requests
            WHERE id = :id
            LIMIT 1
            {lock_clause}
            """,  # nosec B608 # lock_clause is a fixed internal literal
            {"id": (request_id or "").strip()},
        )
        if not row:
            raise ConnectionsError(
                "CONNECTION_REQUEST_NOT_FOUND", "Request not found.", status_code=404
            )
        return row

    def _mirror_trusted_edge(self, owner: str, trusted: str) -> None:
        self._execute_one(
            """
            INSERT INTO trusted_connections (
              owner_user_id, trusted_user_id, status, source, created_at, updated_at
            )
            VALUES (:owner, :trusted, 'active', 'connection', NOW(), NOW())
            ON CONFLICT (owner_user_id, trusted_user_id) DO UPDATE SET
              status = 'active', revoked_at = NULL, updated_at = NOW(), source = 'connection'
            RETURNING id
            """,
            {"owner": owner, "trusted": trusted},
        )

    def _activate_ria_picks_scope(self, proposal: dict[str, Any], request_id: str) -> bool:
        """Materialize the sole active RIA Picks capability from an explicit proposal.

        This intentionally does not issue an ``attr.*`` token or read a package.
        The artifact is an RIA-authored projection and the grant itself is the
        authorization boundary.
        """
        provider_user_id = str(proposal.get("owner_user_id") or "").strip()
        investor_user_id = str(proposal.get("receiver_user_id") or "").strip()
        # Same verified-status set as _scope_catalog_for_owner: activation must not
        # fail closed for a 'verified' RIA whose catalog we just offered.
        ria = self._execute_one(
            """
            SELECT id FROM ria_profiles
            WHERE user_id = :user_id
              AND verification_status IN ('active', 'verified', 'finra_verified')
            LIMIT 1
            """,
            {"user_id": provider_user_id},
        )
        if not ria:
            return False
        relationship = self._execute_one(
            """
            SELECT id FROM advisor_investor_relationships
            WHERE investor_user_id = :investor_user_id
              AND ria_profile_id = CAST(:ria_profile_id AS UUID)
              AND firm_id IS NULL
            LIMIT 1
            """,
            {"investor_user_id": investor_user_id, "ria_profile_id": str(ria["id"])},
        )
        if relationship is None:
            relationship = self._execute_one(
                """
                INSERT INTO advisor_investor_relationships (
                  investor_user_id, ria_profile_id, status, last_request_id,
                  granted_scope, consent_granted_at, revoked_at, created_at, updated_at
                ) VALUES (
                  :investor_user_id, CAST(:ria_profile_id AS UUID), 'approved', :request_id,
                  :grant_key, NOW(), NULL, NOW(), NOW()
                ) RETURNING id
                """,
                {
                    "investor_user_id": investor_user_id,
                    "ria_profile_id": str(ria["id"]),
                    "request_id": request_id,
                    "grant_key": _RIA_ACTIVE_PICKS_CAPABILITY,
                },
            )
        else:
            self._execute_one(
                """
                UPDATE advisor_investor_relationships
                SET status = 'approved', last_request_id = :request_id,
                    granted_scope = :grant_key, consent_granted_at = NOW(),
                    revoked_at = NULL, updated_at = NOW()
                WHERE id = CAST(:relationship_id AS UUID)
                RETURNING id
                """,
                {
                    "relationship_id": str(relationship["id"]),
                    "request_id": request_id,
                    "grant_key": _RIA_ACTIVE_PICKS_CAPABILITY,
                },
            )
        relationship_id = str((relationship or {}).get("id") or "")
        if not relationship_id:
            return False
        grant = self._execute_one(
            """
            INSERT INTO relationship_share_grants (
              relationship_id, grant_key, provider_user_id, receiver_user_id,
              status, granted_at, revoked_at, connection_request_id,
              connection_scope_proposal_id, metadata, created_at, updated_at
            ) VALUES (
              CAST(:relationship_id AS UUID), :grant_key, :provider_user_id, :receiver_user_id,
              'active', NOW(), NULL, CAST(:request_id AS UUID), CAST(:proposal_id AS UUID),
              :metadata::jsonb, NOW(), NOW()
            )
            ON CONFLICT (relationship_id, grant_key) DO UPDATE SET
              provider_user_id = EXCLUDED.provider_user_id,
              receiver_user_id = EXCLUDED.receiver_user_id,
              status = 'active', granted_at = NOW(), revoked_at = NULL,
              connection_request_id = EXCLUDED.connection_request_id,
              connection_scope_proposal_id = EXCLUDED.connection_scope_proposal_id,
              metadata = EXCLUDED.metadata, updated_at = NOW()
            RETURNING id
            """,
            {
                "relationship_id": relationship_id,
                "grant_key": _RIA_ACTIVE_PICKS_CAPABILITY,
                "provider_user_id": provider_user_id,
                "receiver_user_id": investor_user_id,
                "request_id": request_id,
                "proposal_id": str(proposal.get("id") or ""),
                "metadata": '{"share_origin":"connection_scope_proposal"}',
            },
        )
        if not grant:
            return False
        self._execute_one(
            """
            INSERT INTO relationship_share_events (
              share_grant_id, relationship_id, grant_key, event_type,
              provider_user_id, receiver_user_id, connection_request_id,
              connection_scope_proposal_id, metadata, created_at
            ) VALUES (
              CAST(:grant_id AS UUID), CAST(:relationship_id AS UUID), :grant_key, 'GRANTED',
              :provider_user_id, :receiver_user_id,
              CAST(:request_id AS UUID), CAST(:proposal_id AS UUID),
              :metadata::jsonb, NOW()
            ) RETURNING id
            """,
            {
                "grant_id": str(grant["id"]),
                "relationship_id": relationship_id,
                "grant_key": _RIA_ACTIVE_PICKS_CAPABILITY,
                "provider_user_id": provider_user_id,
                "receiver_user_id": investor_user_id,
                "request_id": request_id,
                "proposal_id": str(proposal.get("id") or ""),
                "metadata": '{"reason":"explicit_connection_scope"}',
            },
        )
        # Reuse the most recent projection for this verified RIA.  No legacy
        # upload table is read; an absent projection simply renders the source
        # pending until the RIA's next encrypted Picks sync.
        self._execute_one(
            """
            INSERT INTO ria_pick_share_artifacts (
              relationship_id, ria_profile_id, provider_user_id, receiver_user_id,
              grant_key, status, source_domain, source_path, source_data_version,
              source_manifest_revision, artifact_projection, artifact_metadata,
              created_at, updated_at
            )
            SELECT
              CAST(:relationship_id AS UUID), CAST(:ria_profile_id AS UUID), :provider_user_id, :receiver_user_id,
              grant_key, 'active', source_domain, source_path, source_data_version,
              source_manifest_revision, artifact_projection, artifact_metadata, NOW(), NOW()
            FROM ria_pick_share_artifacts
            WHERE ria_profile_id = CAST(:ria_profile_id AS UUID)
              AND grant_key = :grant_key
            ORDER BY updated_at DESC
            LIMIT 1
            ON CONFLICT (relationship_id, grant_key) DO UPDATE SET
              status = 'active', artifact_projection = EXCLUDED.artifact_projection,
              artifact_metadata = EXCLUDED.artifact_metadata,
              source_data_version = EXCLUDED.source_data_version,
              source_manifest_revision = EXCLUDED.source_manifest_revision,
              updated_at = NOW()
            RETURNING id
            """,
            {
                "relationship_id": relationship_id,
                "ria_profile_id": str(ria["id"]),
                "provider_user_id": provider_user_id,
                "receiver_user_id": investor_user_id,
                "grant_key": _RIA_ACTIVE_PICKS_CAPABILITY,
            },
        )
        return True

    def _resolve_scope_proposals(
        self,
        *,
        request_id: str,
        actor_user_id: str,
        selected_requested_scope_handles: list[str] | None,
        selected_offered_scope_handles: list[str] | None,
        proposals: list[dict[str, Any]] | None = None,
    ) -> list[dict[str, Any]]:
        selected_requested = {
            str(handle or "").strip() for handle in (selected_requested_scope_handles or [])
        }
        selected_offered = {
            str(handle or "").strip() for handle in (selected_offered_scope_handles or [])
        }
        reviewable_proposals = (
            self._reviewable_scope_proposals(request_id) if proposals is None else proposals
        )
        known_requested = {
            str(proposal.get("scope_handle") or "")
            for proposal in reviewable_proposals
            if str(proposal.get("direction") or "") == "requested"
        }
        known_offered = {
            str(proposal.get("scope_handle") or "")
            for proposal in reviewable_proposals
            if str(proposal.get("direction") or "") == "offered"
        }
        if not selected_requested.issubset(known_requested) or not selected_offered.issubset(
            known_offered
        ):
            raise ConnectionsError(
                "CONNECTION_SCOPE_SELECTION_INVALID",
                "A selected scope is not part of this connection request.",
                status_code=409,
            )
        results: list[dict[str, Any]] = []
        for proposal in reviewable_proposals:
            direction = str(proposal.get("direction") or "")
            scope_handle = str(proposal.get("scope_handle") or "")
            selected = scope_handle in (
                selected_requested if direction == "requested" else selected_offered
            )
            activated = False
            next_status = "declined"
            if selected:
                if str(proposal.get("capability_key") or "") == _RIA_ACTIVE_PICKS_CAPABILITY:
                    try:
                        with self._scope_activation_savepoint():
                            activated = self._activate_ria_picks_scope(proposal, request_id)
                    except Exception:  # noqa: BLE001 - fail closed at the authority boundary
                        logger.exception(
                            "connections.scope_activation_failed request_id=%s proposal_id=%s",
                            request_id,
                            proposal.get("id"),
                        )
                        activated = False
                else:
                    # Future metadata-only capabilities still require this
                    # bilateral selection. Their owning service is responsible
                    # for any separate materialization contract.
                    activated = True
                next_status = "active" if activated else "declined"
            transitioned = self._execute_one(
                """
                UPDATE connection_scope_proposals
                SET status = :status, resolved_at = NOW()
                WHERE id = CAST(:proposal_id AS UUID)
                  AND status = 'pending'
                  AND expires_at > NOW()
                RETURNING id
                """,
                {"status": next_status, "proposal_id": str(proposal.get("id") or "")},
            )
            if not transitioned:
                raise ConnectionsError(
                    "CONNECTION_SCOPE_REVIEW_STALE",
                    "A connection scope changed or expired. Review the request again.",
                    status_code=409,
                )
            self._record_scope_event(
                str(proposal.get("id") or ""),
                event_type="ACTIVATED" if next_status == "active" else "DECLINED",
                actor_user_id=actor_user_id,
                reason=None
                if next_status == "active" or not selected
                else "capability_activation_failed",
            )
            results.append(
                {
                    "scopeHandle": scope_handle,
                    "direction": direction,
                    "status": next_status,
                    "activated": activated,
                }
            )
        return results

    def _resolve_pending_scope_proposals(
        self,
        request_id: str,
        *,
        status: str,
        actor_user_id: str,
        reason: str,
    ) -> None:
        rows = self._execute_many(
            """
            UPDATE connection_scope_proposals
            SET status = :status, resolved_at = NOW()
            WHERE connection_request_id = :request_id AND status = 'pending'
            RETURNING id
            """,
            {"status": status, "request_id": request_id},
        )
        event_type = "DECLINED" if status == "declined" else "REVOKED"
        for row in rows:
            self._record_scope_event(
                str(row.get("id") or ""),
                event_type=event_type,
                actor_user_id=actor_user_id,
                reason=reason,
            )

    def _end_one_location_circle_memberships(
        self,
        *,
        user_a_id: str,
        user_b_id: str,
    ) -> None:
        """Take a disconnected pair out of each other's Circles.

        Revoking the connection is not enough on its own. One Location decides
        whether a location may be delivered by asking for an active non-Circle
        connection origin OR a shared active Circle -- so a membership that
        outlives the connection keeps the second arm of that OR true, and the
        person who disconnected keeps receiving live location and, through the
        system Circle's roster, an address in an emergency SMS.

        Runs on this transaction's connection so it commits with the
        disconnect, and AFTER the connection row is revoked: the grant
        reconciliation inside asks whether an independent relationship still
        supports each share, and would answer yes to a connection this
        statement is in the middle of ending.
        """

        connection = getattr(self, "_transaction_connection", None)
        if connection is None:
            # Only reachable behind the lightweight doubles `_transaction`
            # falls back to; a real runtime database always exposes
            # `engine.begin`. Loud, because silently skipping this leaves a
            # live location path open.
            logger.warning(
                "connections.disconnect_circle_cleanup_skipped_no_transaction",
            )
            return
        from hushh_mcp.services.one_location_circle_service import (
            OneLocationCircleService,
        )

        OneLocationCircleService.end_memberships_for_disconnected_pair(
            connection,
            user_a_id=user_a_id,
            user_b_id=user_b_id,
        )

    def _end_drive_owner_allows(self, *, user_a_id: str, user_b_id: str) -> None:
        """End each owner Allow on a document request between the pair.

        An Allow lets a request from outside the owner's Trusted circle run
        automatic Drive search and sharing while the two stay connected. Like
        revoked scope grants and named Circles, it never comes back with a
        reconnection, so it ends in this disconnect transaction.
        """

        connection = getattr(self, "_transaction_connection", None)
        if connection is None:
            # Only the lightweight unit doubles; see the Circle cleanup above.
            return
        from hushh_mcp.services.drive_owner_allowed import (
            end_owner_allows_for_disconnected_pair,
        )

        end_owner_allows_for_disconnected_pair(
            connection,
            user_a_id=user_a_id,
            user_b_id=user_b_id,
        )

    def _revoke_pair_capabilities(
        self,
        *,
        user_a_id: str,
        user_b_id: str,
        actor_user_id: str,
        reason: str,
    ) -> None:
        """Revoke all active proposal-bound capabilities for a disconnected pair.

        Generic connections deliberately remain independent of grants.  On a
        disconnect we revoke only grants that can prove their exact proposal
        lineage; historical relationship rows survive for audit and recovery.
        """
        proposals = self._execute_many(
            """
            UPDATE connection_scope_proposals proposal
            SET status = 'revoked', resolved_at = NOW()
            FROM connection_requests request
            WHERE proposal.connection_request_id = request.id
              AND proposal.status = 'active'
              AND request.status = 'accepted'
              AND (
                (request.requester_user_id = :user_a AND request.addressee_user_id = :user_b)
                OR (request.requester_user_id = :user_b AND request.addressee_user_id = :user_a)
              )
            RETURNING proposal.id
            """,
            {"user_a": user_a_id, "user_b": user_b_id},
        )
        for proposal in proposals:
            self._record_scope_event(
                str(proposal.get("id") or ""),
                event_type="REVOKED",
                actor_user_id=actor_user_id,
                reason=reason,
            )

        grants = self._execute_many(
            """
            UPDATE relationship_share_grants grant_row
            SET status = 'revoked', revoked_at = NOW(), updated_at = NOW(),
                metadata = COALESCE(grant_row.metadata, '{}'::jsonb)
                  || jsonb_build_object('revoked_reason', :reason)
            WHERE grant_row.status = 'active'
              AND grant_row.connection_scope_proposal_id IN (
                SELECT proposal.id
                FROM connection_scope_proposals proposal
                JOIN connection_requests request
                  ON request.id = proposal.connection_request_id
                WHERE (
                  (request.requester_user_id = :user_a AND request.addressee_user_id = :user_b)
                  OR (request.requester_user_id = :user_b AND request.addressee_user_id = :user_a)
                )
              )
            RETURNING grant_row.id, grant_row.relationship_id, grant_row.grant_key,
                      grant_row.provider_user_id, grant_row.receiver_user_id,
                      grant_row.connection_request_id, grant_row.connection_scope_proposal_id
            """,
            {"user_a": user_a_id, "user_b": user_b_id, "reason": reason},
        )
        for grant in grants:
            self._execute_one(
                """
                INSERT INTO relationship_share_events (
                  share_grant_id, relationship_id, grant_key, event_type,
                  provider_user_id, receiver_user_id, connection_request_id,
                  connection_scope_proposal_id, metadata, created_at
                ) VALUES (
                  CAST(:grant_id AS UUID), CAST(:relationship_id AS UUID), :grant_key, 'REVOKED',
                  :provider_user_id, :receiver_user_id,
                  CAST(:request_id AS UUID), CAST(:proposal_id AS UUID),
                  jsonb_build_object('reason', :reason), NOW()
                ) RETURNING id
                """,
                {
                    "grant_id": str(grant.get("id") or ""),
                    "relationship_id": str(grant.get("relationship_id") or ""),
                    "grant_key": str(grant.get("grant_key") or ""),
                    "provider_user_id": str(grant.get("provider_user_id") or ""),
                    "receiver_user_id": str(grant.get("receiver_user_id") or ""),
                    "request_id": str(grant.get("connection_request_id") or ""),
                    "proposal_id": str(grant.get("connection_scope_proposal_id") or ""),
                    "reason": reason,
                },
            )
            self._execute_one(
                """
                UPDATE ria_pick_share_artifacts
                SET status = 'revoked', updated_at = NOW()
                WHERE relationship_id = CAST(:relationship_id AS UUID)
                  AND grant_key = :grant_key AND status = 'active'
                RETURNING id
                """,
                {
                    "relationship_id": str(grant.get("relationship_id") or ""),
                    "grant_key": str(grant.get("grant_key") or ""),
                },
            )

        # ``advisor_investor_relationships.status`` is an explicit RIA
        # capability projection, not a generic-consent shortcut. A relation
        # remains active only while it has another current proposal-bound RIA
        # capability; historical generic consent rows stay in ``consent_audit``.
        self._execute_many(
            """
            UPDATE advisor_investor_relationships relationship
            SET status = 'revoked', revoked_at = NOW(), updated_at = NOW()
            WHERE relationship.id IN (
              SELECT DISTINCT grant_row.relationship_id
              FROM relationship_share_grants grant_row
              JOIN connection_scope_proposals proposal
                ON proposal.id = grant_row.connection_scope_proposal_id
              JOIN connection_requests request
                ON request.id = proposal.connection_request_id
              WHERE (
                (request.requester_user_id = :user_a AND request.addressee_user_id = :user_b)
                OR (request.requester_user_id = :user_b AND request.addressee_user_id = :user_a)
              )
            )
              AND NOT EXISTS (
                SELECT 1
                FROM relationship_share_grants active_grant
                JOIN connection_scope_proposals active_proposal
                  ON active_proposal.id = active_grant.connection_scope_proposal_id
                 AND active_proposal.status = 'active'
                 AND active_proposal.expires_at > NOW()
                WHERE active_grant.relationship_id = relationship.id
                  AND active_grant.status = 'active'
                  AND active_grant.connection_scope_proposal_id IS NOT NULL
              )
            RETURNING relationship.id
            """,
            {"user_a": user_a_id, "user_b": user_b_id},
        )

    def _cancel_pending_pair_requests(
        self,
        *,
        user_a_id: str,
        user_b_id: str,
        actor_user_id: str,
    ) -> int:
        """Settle every still-reviewable envelope when a pair disconnects.

        The graph advisory gate is already held by the caller. Expired choices
        retain expiry semantics; current choices are declined by the explicit
        disconnect. Cancelling the parent in the same statement prevents a
        later acceptance from silently recreating the relationship or a grant.
        """
        rows = self._execute_many(
            """
            WITH pending_requests AS MATERIALIZED (
              SELECT request.id
              FROM connection_requests request
              WHERE request.status = 'pending'
                AND (
                  (request.requester_user_id = :user_a
                   AND request.addressee_user_id = :user_b)
                  OR
                  (request.requester_user_id = :user_b
                   AND request.addressee_user_id = :user_a)
                )
              ORDER BY request.created_at ASC, request.id ASC
              FOR UPDATE
            ),
            expired_proposals AS (
              UPDATE connection_scope_proposals proposal
              SET status = 'expired',
                  resolved_at = COALESCE(proposal.resolved_at, NOW())
              FROM pending_requests request
              WHERE proposal.connection_request_id = request.id
                AND proposal.status = 'pending'
                AND proposal.expires_at <= NOW()
              RETURNING proposal.id
            ),
            expired_events AS (
              INSERT INTO connection_scope_proposal_events (
                connection_scope_proposal_id, event_type,
                actor_user_id, reason
              )
              SELECT id, 'EXPIRED', NULL, 'scope_review_window_expired'
              FROM expired_proposals
              RETURNING id
            ),
            declined_proposals AS (
              UPDATE connection_scope_proposals proposal
              SET status = 'declined',
                  resolved_at = COALESCE(proposal.resolved_at, NOW())
              FROM pending_requests request
              WHERE proposal.connection_request_id = request.id
                AND proposal.status = 'pending'
                AND (proposal.expires_at IS NULL OR proposal.expires_at > NOW())
              RETURNING proposal.id
            ),
            declined_events AS (
              INSERT INTO connection_scope_proposal_events (
                connection_scope_proposal_id, event_type,
                actor_user_id, reason
              )
              SELECT id, 'DECLINED', :actor_user_id, 'connection_disconnected'
              FROM declined_proposals
              RETURNING id
            )
            UPDATE connection_requests request
            SET status = 'cancelled',
                responded_at = COALESCE(request.responded_at, NOW()),
                updated_at = NOW(),
                metadata = COALESCE(request.metadata, '{}'::jsonb)
                  || jsonb_build_object(
                    'supersededReason', 'connection_disconnected'
                  )
            FROM pending_requests pending
            WHERE request.id = pending.id
              AND request.status = 'pending'
            RETURNING request.id
            """,
            {
                "user_a": user_a_id,
                "user_b": user_b_id,
                "actor_user_id": actor_user_id,
            },
        )
        return len(rows)

    def accept_request(
        self,
        user_id: str,
        request_id: str,
        *,
        selected_requested_scope_handles: list[str] | None = None,
        selected_offered_scope_handles: list[str] | None = None,
    ) -> dict[str, Any]:
        user_id = (user_id or "").strip()
        retired_deleted_requester = False
        with self._transaction():
            transaction_connection = getattr(self, "_transaction_connection", None)
            if transaction_connection is not None:
                # Read the immutable participants before taking any row lock so
                # every graph writer can acquire the same sorted advisory gate
                # first. Locking the request before the connection row creates
                # the inverse of contact-sync/disconnect ordering and can
                # deadlock accept against either path.
                candidate = self._load_request(request_id, for_update=False)
                if str(candidate.get("addressee_user_id")) != user_id:
                    raise ConnectionsError(
                        "CONNECTION_NOT_ADDRESSEE",
                        "Only the addressee can accept.",
                        status_code=403,
                    )
                candidate_requester = str(candidate.get("requester_user_id") or "")
                candidate_addressee = str(candidate.get("addressee_user_id") or "")
                lock_connection_graph_users(
                    transaction_connection,
                    user_ids={candidate_requester, candidate_addressee},
                )
                req = self._load_request(request_id, for_update=True)
                if (
                    str(req.get("requester_user_id") or "") != candidate_requester
                    or str(req.get("addressee_user_id") or "") != candidate_addressee
                ):
                    raise ConnectionsError(
                        "CONNECTION_REQUEST_CHANGED",
                        "The connection request changed while it was being reviewed.",
                        status_code=409,
                    )
            else:
                # Lightweight unit doubles do not expose a transaction
                # connection. Preserve their single-read behavior; every real
                # runtime database goes through the gated path above.
                req = self._load_request(request_id, for_update=True)
            if str(req.get("addressee_user_id")) != user_id:
                raise ConnectionsError(
                    "CONNECTION_NOT_ADDRESSEE", "Only the addressee can accept.", status_code=403
                )
            if str(req.get("status")) == "accepted":
                return {
                    "status": "accepted",
                    "requestId": req.get("id"),
                    "connectionId": None,
                    "scopes": self._proposal_items(str(req.get("id") or "")),
                }
            if str(req.get("status")) != "pending":
                raise ConnectionsError(
                    "CONNECTION_NOT_PENDING", "Request is no longer pending.", status_code=409
                )

            canonical_request_id = str(req.get("id") or "")
            self._expire_pending_scope_proposals(canonical_request_id)
            pending_proposals = self._reviewable_scope_proposals(canonical_request_id)
            if pending_proposals and (
                selected_requested_scope_handles is None or selected_offered_scope_handles is None
            ):
                raise ConnectionsError(
                    "CONNECTION_SCOPE_SELECTION_REQUIRED",
                    "Review the requested and offered scopes before accepting this connection.",
                    status_code=409,
                )

            requester = str(req.get("requester_user_id"))
            requester_active = True
            try:
                requester_active = requester in active_directory_user_ids(
                    [requester], use_cache=False
                )
            except DirectoryIdentityUnavailableError:
                requester_active = True
            if not requester_active:
                self._execute_one(
                    """
                    UPDATE connection_requests
                    SET status = 'cancelled', responded_at = NOW(), updated_at = NOW()
                    WHERE id = :id AND status = 'pending'
                    RETURNING id
                    """,
                    {"id": req.get("id")},
                )
                self._resolve_pending_scope_proposals(
                    canonical_request_id,
                    status="declined",
                    actor_user_id=user_id,
                    reason="requester_account_deleted",
                )
                retired_deleted_requester = True
            if not retired_deleted_requester:
                # The statement that must satisfy `connections_canonical_order`
                # decides the order itself, and reports back what it chose.
                #
                # Ordering the pair in Python and inserting the result is what
                # broke: `CHECK (user_a_id < user_b_id)` is evaluated by Postgres
                # under en_US.UTF8, which compares case-insensitively, while
                # Python's `<` is bytewise and puts every uppercase letter first.
                # For 'RPNmQ...' and 'oGltkj...' they disagree, the insert was
                # rejected with CheckViolation, and accepting a connection failed
                # for roughly half of all real UID pairs -- 88 of 390 pending
                # requests on UAT, silently, because this route logged nothing.
                #
                # LEAST/GREATEST is the same comparison the constraint uses, in the
                # same statement, so the two cannot drift apart again. RETURNING
                # the columns means the canonical values used downstream are the
                # ones actually stored rather than a second guess at them.
                connection = self._execute_one(
                    """
                    INSERT INTO connections (user_a_id, user_b_id, status, source, created_at, updated_at)
                    SELECT LEAST(:a, :b), GREATEST(:a, :b), 'active', 'request', NOW(), NOW()
                    WHERE NOT EXISTS (
                      SELECT 1 FROM account_deletion_tombstones deletion
                      WHERE deletion.user_id_hash = 'sha256:' || encode(sha256(convert_to(:a, 'UTF8')), 'hex')
                    )
                    ON CONFLICT (user_a_id, user_b_id) DO UPDATE SET
                      status = 'active', revoked_at = NULL, updated_at = NOW()
                    RETURNING id, user_a_id, user_b_id
                    """,
                    {"a": requester, "b": user_id},
                )
                if (
                    connection is None
                    and getattr(transaction_connection, "engine", None) is not None
                ):
                    self._execute_one(
                        """
                        UPDATE connection_requests
                        SET status = 'cancelled', responded_at = NOW(), updated_at = NOW()
                        WHERE id = :id AND status = 'pending'
                        RETURNING id
                        """,
                        {"id": req.get("id")},
                    )
                    self._resolve_pending_scope_proposals(
                        canonical_request_id,
                        status="declined",
                        actor_user_id=user_id,
                        reason="requester_account_deleted",
                    )
                    retired_deleted_requester = True
            if not retired_deleted_requester:
                # Prefer what the row actually stores, and fall back to the raw
                # pair if RETURNING gave nothing. The fallback is safe because
                # `ensure_connection_origin` canonicalises again on its own, so the
                # worst case is passing the pair the other way round -- never a
                # mis-ordered origin, and never the empty strings that a bare
                # `.get()` would hand it.
                user_a = str((connection or {}).get("user_a_id") or "") or requester
                user_b = str((connection or {}).get("user_b_id") or "") or user_id
                # Location eligibility needs BOTH an active `connections` row and
                # an active non-circle origin. Acceptance wrote only the first, so
                # a person could be connected in Connect and simply absent from
                # Location's recipient list -- surfacing as "nobody in your
                # connections matches that name" about someone plainly there, and
                # leaving "connect with X, then share my location with X" broken at
                # a step that looked like it had succeeded.
                #
                # Recorded through the graph service that owns origins rather than
                # by writing the table here, and inside the same transaction that
                # activates the connection, so the two can never disagree. The
                # helper is idempotent, which matters because acceptance is
                # retryable.
                graph_connection = getattr(self, "_transaction_connection", None)
                if graph_connection is not None:
                    ensure_connection_origin(
                        graph_connection,
                        user_a_id=user_a,
                        user_b_id=user_b,
                        kind=ORIGIN_DIRECT_REQUEST,
                        source_ref=str(req.get("id") or "") or None,
                    )
                # Mirror both directional trusted edges so location/SOS readers keep working.
                self._mirror_trusted_edge(requester, user_id)
                self._mirror_trusted_edge(user_id, requester)
                # A connection is intentionally only a connection. Circle
                # membership is an explicit, owner-driven action and must never be
                # inferred from this acceptance transaction.
                scope_results = self._resolve_scope_proposals(
                    request_id=canonical_request_id,
                    actor_user_id=user_id,
                    selected_requested_scope_handles=selected_requested_scope_handles,
                    selected_offered_scope_handles=selected_offered_scope_handles,
                    proposals=pending_proposals,
                )
                self._execute_one(
                    """
                    UPDATE connection_requests
                    SET status = 'accepted', responded_at = NOW(), updated_at = NOW()
                    WHERE id = :id AND status = 'pending'
                    RETURNING id
                    """,
                    {"id": req.get("id")},
                )
                connection_id = (connection or {}).get("id")
                source_request_id = str(req.get("id") or "")
                for owner, counterpart in ((user_id, requester), (requester, user_id)):
                    self._record_connection_feed_transition(
                        owner_user_id=owner,
                        counterpart_user_id=counterpart,
                        actor_user_id=user_id,
                        event_type="connection_accepted",
                        source_row_id=source_request_id,
                    )

        if retired_deleted_requester:
            raise ConnectionsError(
                "CONNECTION_REQUESTER_DELETED",
                "That account is no longer active.",
                status_code=410,
            )

        # After commit, not inside the transaction: push is best-effort and
        # must never be why an accept can fail or roll back. The requester
        # (not `user_id`, who is the addressee doing the accepting) is who
        # gets nudged -- this was missing entirely; see _notify_request_resolved.
        self._notify_request_resolved(
            requester,
            user_id,
            accepted=True,
            connection_request_id=source_request_id,
        )
        # The requester receives the accepted alert above. The accepting
        # person's other devices need a silent graph wake-up as well.
        _notify_connection_graph_changed(
            user_ids={user_id},
            connection_id=str(connection_id or ""),
        )

        # Accepting a connection grants nothing on its own. Location sharing is
        # opt-in and one-directional: it starts only when a person explicitly
        # requests the other's location and that request is approved (see
        # OneLocationAgentService.request_access / approve_request). A prior
        # "auto-share on connect" hook lived here and silently granted both
        # people mutual live location on every accepted connection with no
        # request involved -- removed; see OneLocationAgentService.approve_request
        # for the only path that may create a share grant.
        return {
            "status": "accepted",
            "requestId": req.get("id"),
            "connectionId": connection_id,
            "scopeResults": scope_results,
        }

    def link_circle_invite(self, user_id: str, *, peer_user_id: str) -> dict[str, Any]:
        """Materialize a connection from a claimed circle invite.

        Dormant capability: only invoked by an explicit frontend call after a
        successful `claim_circle_invite`. Authorization relies on the
        server-written proof that the caller claimed the peer's invite -- the
        active `circle_invite`-sourced trusted edge (owner=caller, trusted=peer)
        that `claim_circle_invite` inserts. No invite token is needed.
        """
        user_id = (user_id or "").strip()
        peer_user_id = (peer_user_id or "").strip()
        if not peer_user_id or peer_user_id == user_id:
            raise ConnectionsError(
                "CONNECTION_INVALID_PEER", "Invalid connection peer.", status_code=422
            )
        proof = self._execute_one(
            """
            SELECT 1
            FROM trusted_connections
            WHERE owner_user_id = :owner
              AND trusted_user_id = :trusted
              AND status = 'active'
              AND source = 'circle_invite'
            LIMIT 1
            """,
            {"owner": user_id, "trusted": peer_user_id},
        )
        if not proof:
            raise ConnectionsError(
                "CONNECTION_CIRCLE_INVITE_REQUIRED",
                "No claimed circle invite for this peer.",
                status_code=403,
            )
        # Same ordering hazard as `accept_request`, same fix: the statement that
        # the CHECK judges is the statement that picks the order.
        conn = self._execute_one(
            """
            INSERT INTO connections (user_a_id, user_b_id, status, source, created_at, updated_at)
            VALUES (LEAST(:a, :b), GREATEST(:a, :b), 'active', 'circle_invite', NOW(), NOW())
            ON CONFLICT (user_a_id, user_b_id) DO UPDATE SET
              status = 'active', revoked_at = NULL, updated_at = NOW()
            RETURNING id
            """,
            {"a": user_id, "b": peer_user_id},
        )
        # Mirror both directional trusted edges (parity with accept_request) so
        # location/SOS readers treat this as a full mutual connection.
        self._mirror_trusted_edge(user_id, peer_user_id)
        self._mirror_trusted_edge(peer_user_id, user_id)
        _notify_connection_graph_changed(
            user_ids={user_id, peer_user_id},
            connection_id=str((conn or {}).get("id") or ""),
        )
        return {"status": "connected", "connectionId": (conn or {}).get("id")}

    def _log_request_report(
        self, *, reason: str | None, reporter: str, reported: Any, request_id: Any
    ) -> None:
        if reason is None:
            return
        # The team's review queue: query Cloud Logging for this event, then read
        # the request row (and its message) it points to.
        logger.warning(
            "one_connection_request_reported reason=%s reporter=%s reported=%s request=%s",
            reason,
            reporter,
            reported,
            request_id,
        )

    def reject_request(
        self,
        user_id: str,
        request_id: str,
        *,
        block: bool = False,
        report_reason: str | None = None,
    ) -> dict[str, Any]:
        """Decline a request. ``block`` also stops that person from sending this
        user another request (recorded on the request's metadata).

        ``report_reason`` is the recipient's in-app "Report" (Google Play
        user-generated content policy): it always blocks, and logs a
        reviewable ``one_connection_request_reported`` record.
        """
        user_id = (user_id or "").strip()
        reason = str(report_reason or "").strip().lower() or None
        if reason is not None:
            if reason not in CONNECTION_REPORT_REASONS:
                raise ConnectionsError(
                    "CONNECTION_REPORT_REASON_INVALID",
                    "Choose a reason for the report.",
                    status_code=422,
                )
            block = True
        if block:
            existing = self._load_request(request_id)
            if (
                str(existing.get("addressee_user_id")) == user_id
                and str(existing.get("status") or "") == "rejected"
            ):
                # Blocking after an earlier plain decline.
                with self._transaction():
                    self._execute_one(
                        """
                        UPDATE connection_requests
                        SET metadata = COALESCE(metadata, '{}'::jsonb)
                              || jsonb_build_object('blocked_by', :blocker, 'blocked_at', NOW()),
                            updated_at = NOW()
                        WHERE id = :id AND addressee_user_id = :blocker
                        RETURNING id
                        """,
                        {"id": existing.get("id"), "blocker": user_id},
                    )
                logger.warning(
                    "one_connection_blocked blocker=%s blocked=%s request=%s",
                    user_id,
                    existing.get("requester_user_id"),
                    existing.get("id"),
                )
                self._log_request_report(
                    reason=reason,
                    reporter=user_id,
                    reported=existing.get("requester_user_id"),
                    request_id=existing.get("id"),
                )
                return {"status": "rejected", "requestId": existing.get("id"), "blocked": True}
        with self._transaction():
            req = self._load_request(request_id, for_update=True)
            if str(req.get("addressee_user_id")) != user_id:
                raise ConnectionsError(
                    "CONNECTION_NOT_ADDRESSEE", "Only the addressee can reject.", status_code=403
                )
            request_status = str(req.get("status") or "")
            if request_status == "rejected":
                return {"status": "rejected", "requestId": req.get("id")}
            if request_status != "pending":
                raise ConnectionsError(
                    "CONNECTION_NOT_PENDING",
                    "Request is no longer pending.",
                    status_code=409,
                )
            updated_request = self._execute_one(
                """
                UPDATE connection_requests
                SET status = 'rejected', responded_at = NOW(), updated_at = NOW(),
                    metadata = CASE WHEN :block
                      THEN COALESCE(metadata, '{}'::jsonb)
                           || jsonb_build_object('blocked_by', :blocker, 'blocked_at', NOW())
                      ELSE metadata END
                WHERE id = :id AND status = 'pending'
                RETURNING id
                """,
                {"id": req.get("id"), "block": bool(block), "blocker": user_id},
            )
            if not updated_request:
                raise ConnectionsError(
                    "CONNECTION_NOT_PENDING",
                    "Request is no longer pending.",
                    status_code=409,
                )
            self._resolve_pending_scope_proposals(
                str(req.get("id") or ""),
                status="declined",
                actor_user_id=user_id,
                reason="connection_rejected",
            )
            requester = str(req.get("requester_user_id"))
            source_request_id = str(req.get("id") or "")
            for owner, counterpart in ((requester, user_id), (user_id, requester)):
                self._record_connection_feed_transition(
                    owner_user_id=owner,
                    counterpart_user_id=counterpart,
                    actor_user_id=user_id,
                    event_type="connection_rejected",
                    source_row_id=source_request_id,
                )
        # After commit, not inside the transaction -- see accept_request's
        # identical placement and rationale.
        self._notify_request_resolved(
            requester,
            user_id,
            accepted=False,
            connection_request_id=source_request_id,
        )
        if block:
            logger.warning(
                "one_connection_blocked blocker=%s blocked=%s request=%s",
                user_id,
                requester,
                source_request_id,
            )
            self._log_request_report(
                reason=reason, reporter=user_id, reported=requester, request_id=source_request_id
            )
            return {"status": "rejected", "requestId": req.get("id"), "blocked": True}
        return {"status": "rejected", "requestId": req.get("id")}

    def cancel_request(self, user_id: str, request_id: str) -> dict[str, Any]:
        user_id = (user_id or "").strip()
        request_id = (request_id or "").strip()
        with self._transaction():
            req = None
            # The fallback below has always been intended, and was unreachable.
            #
            # Callers that hold only the other person's user id -- a Circle
            # roster row, a directory row whose outgoing-request map has not
            # loaded yet -- pass that instead of a request id, and this method
            # was written to accept it. But `_load_request` casts the string to
            # a UUID primary key, so a Firebase uid raised a driver error, not
            # the `ConnectionsError` the `except` was waiting for: the person
            # got "Request failed (500)" and the request stayed pending.
            #
            # Asking whether it parses first is what makes the fallback real.
            looks_like_request_id = True
            try:
                UUID(request_id)
            except (TypeError, ValueError):
                looks_like_request_id = False
            try:
                if not looks_like_request_id:
                    raise ConnectionsError(
                        "CONNECTION_REQUEST_NOT_FOUND",
                        "Request not found.",
                        status_code=404,
                    )
                req = self._load_request(request_id, for_update=True)
            except ConnectionsError as err:
                if err.code == "CONNECTION_REQUEST_NOT_FOUND":
                    # Fallback lookup: find pending request sent by user_id to counterpart request_id
                    req = self._execute_one(
                        """
                        SELECT id, requester_user_id, addressee_user_id, status
                        FROM connection_requests
                        WHERE status = 'pending'
                          AND requester_user_id = :requester
                          AND addressee_user_id = :addressee
                        LIMIT 1
                        FOR UPDATE
                        """,
                        {"requester": user_id, "addressee": request_id},
                    )
            if not req:
                raise ConnectionsError(
                    "CONNECTION_REQUEST_NOT_FOUND", "Request not found.", status_code=404
                )
            if str(req.get("requester_user_id")) != user_id:
                raise ConnectionsError(
                    "CONNECTION_NOT_REQUESTER", "Only the requester can cancel.", status_code=403
                )
            receipt = {"status": "cancelled", "requestId": str(req["id"])}
            if req["status"] == "cancelled":
                return receipt
            cancelled_row = self._execute_one(
                """
                UPDATE connection_requests
                SET status = 'cancelled', responded_at = NOW(), updated_at = NOW()
                WHERE id = :id AND status = 'pending'
                RETURNING id
                """,
                {"id": req.get("id")},
            )
            if not cancelled_row:
                raise ConnectionsError(
                    "CONNECTION_REQUEST_RESOLVED", "This request already changed.", status_code=409
                )
            self._resolve_pending_scope_proposals(
                str(req.get("id") or ""),
                status="declined",
                actor_user_id=user_id,
                reason="connection_cancelled",
            )
            requester = str(req.get("requester_user_id") or "")
            addressee = str(req.get("addressee_user_id") or "")
            for owner, counterpart in ((requester, addressee), (addressee, requester)):
                self._record_connection_feed_transition(
                    owner_user_id=owner,
                    counterpart_user_id=counterpart,
                    actor_user_id=requester,
                    event_type="connection_withdrawn",
                    source_row_id=str(req["id"]),
                )
        self._notify_request_cancelled(
            str(req.get("addressee_user_id") or ""),
            user_id,
            connection_request_id=str(req.get("id") or ""),
        )
        return receipt

    # ---- Reads ----
    def list_requests(
        self,
        user_id: str,
        *,
        direction: str,
        include_resolved: bool = False,
        limit: int | None = None,
        offset: int = 0,
    ) -> list[dict[str, Any]]:
        """List one participant's requests without exposing capability values.

        Consent Center needs the full history, including pending requests
        older than any resolved page. PostgreSQL LIMIT NULL keeps that read
        complete. Chat and paged routes pass an explicit bound.
        """
        user_id = (user_id or "").strip()
        if direction == "incoming":
            where = "cr.addressee_user_id = :user_id"
            counterpart_col = "cr.requester_user_id"
            pending_clause = (
                "AND cr.status = 'pending' "
                "AND NOT EXISTS ("
                "SELECT 1 FROM account_deletion_tombstones deletion "
                "WHERE deletion.user_id_hash = 'sha256:' || encode(sha256(convert_to(cr.requester_user_id, 'UTF8')), 'hex')"
                ")"
            )
        else:
            where = "cr.requester_user_id = :user_id"
            counterpart_col = "cr.addressee_user_id"
            pending_clause = (
                "AND cr.status = 'pending' "
                "AND NOT EXISTS ("
                "SELECT 1 FROM account_deletion_tombstones deletion "
                "WHERE deletion.user_id_hash = 'sha256:' || encode(sha256(convert_to(cr.addressee_user_id, 'UTF8')), 'hex')"
                ")"
            )
        # nosec B608 # counterpart_col/where/pending_clause are hardcoded literals
        # selected by `direction` above (never user input); user_id is parameterized.
        status_clause = "" if include_resolved else pending_clause
        rows = self._execute_many(
            f"""
            SELECT cr.id, cr.requester_user_id, cr.addressee_user_id, cr.status,
                   cr.message, cr.created_at, cr.metadata,
                   {counterpart_col} AS counterpart_user_id,
                   a.display_name AS counterpart_display_name,
                   COALESCE(NULLIF(BTRIM(a.custom_photo_url), ''), NULLIF(BTRIM(a.photo_url), '')) AS counterpart_photo_url
            FROM connection_requests cr
            LEFT JOIN actor_identity_cache a ON a.user_id = {counterpart_col}
            WHERE {where} {status_clause}
            ORDER BY cr.created_at DESC, cr.id DESC
            LIMIT :limit OFFSET :offset
            """,  # nosec B608
            {
                "user_id": user_id,
                "limit": None if limit is None else max(1, min(201, limit)),
                "offset": max(0, offset),
            },
        )
        scopes: dict[str, list[dict[str, Any]]] = {}
        if rows:
            proposals = self._execute_many(
                """
                SELECT connection_request_id, id, scope_handle, capability_key, direction,
                       status, created_at, expires_at, resolved_at
                FROM connection_scope_proposals
                WHERE connection_request_id = ANY(CAST(:ids AS uuid[]))
                ORDER BY connection_request_id, direction, created_at, id
                """,
                {"ids": [str(row["id"]) for row in rows]},
            )
            for proposal in proposals:
                scopes.setdefault(str(proposal["connection_request_id"]), []).append(proposal)
        return [
            {
                "id": str(r.get("id") or ""),
                "requesterUserId": str(r.get("requester_user_id") or ""),
                "addresseeUserId": str(r.get("addressee_user_id") or ""),
                "status": str(r.get("status") or ""),
                "message": r.get("message"),
                "createdAt": _iso(r.get("created_at")),
                "counterpartUserId": str(r.get("counterpart_user_id") or ""),
                "counterpartDisplayName": r.get("counterpart_display_name"),
                "counterpartPhotoUrl": r.get("counterpart_photo_url"),
                "scopes": self._scope_items(scopes.get(str(r["id"]), [])),
            }
            for r in rows
        ]

    @staticmethod
    def _call_directory_search(
        directory_search: Callable[..., dict[str, Any]],
        owner_user_id: str,
        *,
        query: str,
        page: int,
        limit: int,
        audience: str,
        name_only: bool = False,
        mail_only: bool = False,
        typed_search: bool = False,
        exclude_network_user_ids: list[str] | None = None,
        rotation_seed: str | None = None,
    ) -> tuple[dict[str, Any], bool, bool]:
        """Call the injected directory search with the options it supports.

        Returns the page, whether the audience split was applied at the source,
        and whether connected-peer exclusion was applied at the source.
        """
        parameters: Mapping[str, inspect.Parameter]
        try:
            parameters = inspect.signature(directory_search).parameters
        except (TypeError, ValueError):  # builtins / C callables expose no signature
            parameters = {}
        accepts_audience = "audience" in parameters
        options: dict[str, Any] = {"query": query, "page": page, "limit": limit}
        if accepts_audience:
            options["audience"] = audience
        accepts_options = any(
            parameter.kind == inspect.Parameter.VAR_KEYWORD for parameter in parameters.values()
        )
        for option, enabled in (
            ("name_only", name_only),
            ("mail_only", mail_only),
            ("typed_search", typed_search),
        ):
            if enabled and (option in parameters or accepts_options):
                options[option] = True
        accepts_exclude = "exclude_network_user_ids" in parameters or accepts_options
        if exclude_network_user_ids and accepts_exclude:
            options["exclude_network_user_ids"] = exclude_network_user_ids
        if rotation_seed is not None and ("rotation_seed" in parameters or accepts_options):
            options["rotation_seed"] = rotation_seed
        return (
            directory_search(owner_user_id, **options),
            accepts_audience,
            bool(exclude_network_user_ids and accepts_exclude),
        )

    def _filter_people_by_audience(
        self, people: list[dict[str, Any]], audience: str
    ) -> list[dict[str, Any]]:
        """Keep only the advisors, or only the people who are not advisors.

        The two audiences partition the directory: everyone appears in exactly
        one of them, so separating advisors never makes a person unreachable.
        """
        if audience == DIRECTORY_AUDIENCE_ALL:
            return people
        ria_user_ids = self._verified_ria_user_ids([str(p.get("userId") or "") for p in people])
        want_ria = audience == DIRECTORY_AUDIENCE_RIA
        return [p for p in people if (str(p.get("userId") or "") in ria_user_ids) is want_ria]

    def _verified_ria_user_ids(self, user_ids: list[str]) -> set[str]:
        """Which of these people hold a capability-bearing RIA profile.

        One statement for the whole page rather than one per row: the caller is
        annotating up to 50 rows, and a per-row lookup would put 50 round trips
        behind a single directory read.
        """
        candidates = [uid for uid in {*user_ids} if uid]
        if not candidates:
            return set()
        rows = self._execute_many(
            f"""
            SELECT user_id
            FROM ria_profiles
            WHERE user_id = ANY(:user_ids)
              AND {_RIA_VERIFIED_STATUS_SQL}
            """,  # nosec B608 # _RIA_VERIFIED_STATUS_SQL is a module constant of
            # static text; the user ids are bound as an array parameter.
            {"user_ids": candidates},
        )
        return {str(row.get("user_id") or "") for row in rows}

    def _public_person_refs(self, user_ids: list[str]) -> dict[str, str]:
        """Resolve public route addresses for one bounded page of people."""
        candidates = [uid for uid in {*user_ids} if uid]
        if not candidates:
            return {}
        rows = self._execute_many(
            """
            SELECT user_id, public_person_ref
            FROM actor_profiles
            WHERE user_id = ANY(CAST(:user_ids AS TEXT[]))
            """,
            {"user_ids": candidates},
        )
        return {
            str(row.get("user_id") or ""): str(row.get("public_person_ref") or "")
            for row in rows
            if row.get("user_id") and row.get("public_person_ref")
        }

    def _active_connected_user_ids(self, user_id: str) -> list[str]:
        """Active accepted connection peer IDs for ``user_id`` (excluding pending invites)."""
        if not user_id:
            return []
        try:
            rows = self._execute_many(
                """
                SELECT CASE WHEN user_a_id = :user_id THEN user_b_id ELSE user_a_id END AS peer_id
                FROM connections
                WHERE status = 'active'
                  AND (user_a_id = :user_id OR user_b_id = :user_id)
                LIMIT 4000
                """,
                {"user_id": user_id},
            )
        except Exception:  # noqa: BLE001 - lightweight unit doubles without DB still settle metadata below
            return []
        return sorted(
            {
                str(row.get("peer_id") or "").strip()
                for row in rows
                if row.get("peer_id") and str(row.get("peer_id") or "").strip() != user_id
            }
        )

    def search_directory(
        self,
        user_id: str,
        *,
        query: str | None = None,
        page: int = 1,
        limit: int = 20,
        audience: str = DIRECTORY_AUDIENCE_ALL,
        name_only: bool = False,
        mail_only: bool = False,
        typed_search: bool = False,
        exclude_connected: bool = False,
        require_unique_identity: bool = False,
        rotation_seed: str | None = None,
    ) -> dict[str, Any]:
        """Search visible people by name or mail; name resolvers exclude mail."""
        user_id = (user_id or "").strip()
        page = max(1, int(page or 1))
        limit = max(1, min(int(limit or 20), 50))
        needle = " ".join((query or "").strip().lower().split())
        # An unknown audience widens rather than narrows: a typo in a caller
        # must not silently hide people who are really there.
        audience = (audience or DIRECTORY_AUDIENCE_ALL).strip().lower()
        if audience not in DIRECTORY_AUDIENCES:
            audience = DIRECTORY_AUDIENCE_ALL

        excluded_connected_ids = (
            self._active_connected_user_ids(user_id) if exclude_connected else []
        )
        excluded_connected_set = set(excluded_connected_ids)

        # Reuse the One Location "Ready people" directory (list_verified_recipients)
        # as the source of people, so display names resolve exactly as they do on
        # the Location screen (never a raw user id). The connection-graph
        # relationship is annotated on top.
        # Set when the page was cut without knowing the audience, so the split
        # still has to happen in Python below.
        audience_pending = audience != DIRECTORY_AUDIENCE_ALL
        exclude_pending = bool(excluded_connected_set)
        viewer_email, viewer_phone, viewer_display_name = self._viewer_self_identity(user_id)
        pre_settled_metadata: dict[str, dict[str, Any]] | None = None
        pre_resolved_refs: dict[str, str] | None = None
        directory_search = getattr(self, "_directory_search", None)
        if directory_search is not None:
            directory_page, audience_applied, exclude_applied = self._call_directory_search(
                directory_search,
                user_id,
                query=needle,
                page=page,
                limit=limit,
                audience=audience,
                name_only=name_only,
                mail_only=mail_only,
                typed_search=typed_search,
                exclude_network_user_ids=excluded_connected_ids or None,
                rotation_seed=rotation_seed,
            )
            people = directory_page.get("items") or []
            more = directory_page.get("hasMore")
            has_more = more is not False if require_unique_identity or name_only else bool(more)
            if audience_applied:
                audience_pending = False
            if exclude_applied:
                exclude_pending = False
        else:
            # The in-memory fallback mirrors the SQL directory's social-graph
            # discovery and anti-enumeration contract before cutting the page.
            people = self._directory_lookup(user_id) or []
            if excluded_connected_set:
                people = [
                    p for p in people if str(p.get("userId") or "") not in excluded_connected_set
                ]
                exclude_pending = False
            if audience_pending:
                people = self._filter_people_by_audience(people, audience)
                audience_pending = False

            compact_alnum = compact_search_alnum(needle)
            seed_digest = resolve_directory_rotation_seed(user_id, rotation_seed)
            candidate_tiers: dict[str, int] = {}
            if needle:

                def _tier(person: dict[str, Any]) -> int | None:
                    return directory_search_rank(
                        str(person.get("displayName") or ""),
                        needle,
                        email=person.get("email"),
                        name_only=name_only,
                        mail_only=mail_only,
                        typed_search=typed_search,
                        allow_phone_search=False,
                    )

                matched_people: list[dict[str, Any]] = []
                for candidate in people:
                    tier = _tier(candidate)
                    if tier is not None:
                        candidate_tiers[str(candidate.get("userId") or "")] = tier
                        matched_people.append(candidate)
                people = matched_people

            pre_resolved_refs = self._public_person_refs(
                [str(p.get("userId") or "") for p in people]
            )
            pre_settled_metadata = {}
            for chunk_start in range(0, len(people), 50):
                chunk = people[chunk_start : chunk_start + 50]
                pre_settled_metadata.update(
                    ConnectionRowMetadata(
                        self,
                        user_id,
                        [
                            {
                                **p,
                                "publicPersonRef": pre_resolved_refs.get(
                                    str(p.get("userId") or "")
                                ),
                            }
                            for p in chunk
                        ],
                        self._directory_profiles,
                    ).settle()
                )

            def _fallback_social_rank(person: dict[str, Any]) -> tuple[int, int]:
                uid = str(person.get("userId") or "")
                meta = (pre_settled_metadata or {}).get(uid, {})
                rel = meta.get("relationship") or person.get("relationship")
                rel_status = rel.get("status") if isinstance(rel, dict) else rel
                has_direct = bool(
                    person.get("hasDirectRelationship") or (rel_status and rel_status != "none")
                )
                mutual_cnt = max(
                    0,
                    int(
                        meta.get("mutualConnectionCount")
                        or person.get("mutualConnectionCount")
                        or 0
                    ),
                )
                social_tier = 0 if has_direct else 1 if mutual_cnt > 0 else 2
                return (social_tier, -mutual_cnt)

            offset = (page - 1) * limit
            if not needle:
                people = sorted(
                    people,
                    key=lambda p: (
                        *_fallback_social_rank(p),
                        directory_candidate_rotation_digest(
                            str(p.get("userId") or ""), seed_digest
                        ),
                        str(p.get("userId") or ""),
                    ),
                )[:SUGGESTED_DIRECTORY_CAP]
                has_more = offset + limit < len(people)
                people = people[offset : offset + limit]
            elif len(compact_alnum) < 2:
                people = [p for p in people if _fallback_social_rank(p)[0] < 2]
                people.sort(
                    key=lambda p: (
                        candidate_tiers.get(str(p.get("userId") or ""), 4),
                        *_fallback_social_rank(p),
                        -directory_query_specificity_score(p.get("displayName"), compact_alnum),
                        directory_candidate_rotation_digest(
                            str(p.get("userId") or ""), seed_digest
                        ),
                        str(p.get("userId") or ""),
                    )
                )
                people = people[: min(limit, SEARCH_DIRECTORY_CAP)] if page == 1 else []
                has_more = False
            elif len(compact_alnum) == 2:
                people.sort(
                    key=lambda p: (
                        candidate_tiers.get(str(p.get("userId") or ""), 4),
                        *_fallback_social_rank(p),
                        0 if is_exact_directory_name_or_word(p.get("displayName"), needle) else 1,
                        -directory_query_specificity_score(p.get("displayName"), compact_alnum),
                        directory_candidate_rotation_digest(
                            str(p.get("userId") or ""), seed_digest
                        ),
                        str(p.get("userId") or ""),
                    )
                )
                admitted_people: list[dict[str, Any]] = []
                stranger_count = 0
                for candidate in people:
                    has_social = _fallback_social_rank(candidate)[0] < 2
                    is_exact = is_exact_directory_name_or_word(candidate.get("displayName"), needle)
                    if has_social or is_exact:
                        admitted_people.append(candidate)
                    elif stranger_count < TWO_CHAR_STRANGER_PREFIX_CAP:
                        stranger_count += 1
                        admitted_people.append(candidate)
                people = admitted_people[: min(limit, SEARCH_DIRECTORY_CAP)] if page == 1 else []
                has_more = False
            else:
                people.sort(
                    key=lambda p: (
                        candidate_tiers.get(str(p.get("userId") or ""), 4),
                        *_fallback_social_rank(p),
                        -directory_query_specificity_score(p.get("displayName"), compact_alnum),
                        directory_candidate_rotation_digest(
                            str(p.get("userId") or ""), seed_digest
                        ),
                        str(p.get("userId") or ""),
                    )
                )
                people = people[:SEARCH_DIRECTORY_CAP]
                has_more = offset + limit < len(people)
                people = people[offset : offset + limit]

        if audience_pending:
            people = self._filter_people_by_audience(people, audience)
        if exclude_pending and excluded_connected_set:
            people = [p for p in people if str(p.get("userId") or "") not in excluded_connected_set]

        # Keep display grouping for suggestions. Searches and request resolution
        # need separate accounts even when two people have the same name.
        group_suggestions = not (needle or typed_search or name_only or require_unique_identity)
        accounts: dict[str, dict[str, Any]] = {}
        for person in people:
            uid = str(person.get("userId") or "").strip()
            if not uid or is_viewer_self_identity(
                person,
                viewer_user_id=user_id,
                viewer_email=viewer_email,
                viewer_phone=viewer_phone,
                viewer_display_name=viewer_display_name,
            ):
                continue
            accounts.setdefault(uid, {**person, "userId": uid})
        people = list(accounts.values())

        if require_unique_identity and (page != 1 or has_more or len(people) != 1):
            return {"items": [], "page": page, "hasMore": has_more, "audience": audience}

        # Annotate only the returned page. Reading the caller's entire pending
        # and connected graph here made a 20-row directory page scale with all
        # 5,000 relationships instead of with the page the caller can see.
        # Annotated on the row, not inferred from which tab asked: voice name
        # resolution searches everyone, and a row that only knew its kind from
        # its tab would go back to being unlabelled there. Same for roleLabel.
        ria_user_ids = self._verified_ria_user_ids([str(p.get("userId") or "") for p in people])
        public_person_refs = (
            pre_resolved_refs
            if pre_resolved_refs is not None
            else self._public_person_refs([str(p.get("userId") or "") for p in people])
        )

        metadata = (
            pre_settled_metadata
            if pre_settled_metadata is not None
            else ConnectionRowMetadata(
                self,
                user_id,
                [
                    {**p, "publicPersonRef": public_person_refs.get(str(p.get("userId") or ""))}
                    for p in people
                ],
                self._directory_profiles,
            ).settle()
        )

        items = [
            {
                "userId": str(p.get("userId") or ""),
                "publicPersonRef": public_person_refs.get(str(p.get("userId") or "")),
                "displayName": p.get("displayName"),
                "photoUrl": p.get("photoUrl"),
                "email": p.get("email"),
                "maskedEmail": p.get("maskedEmail"),
                "maskedPhone": mask_directory_phone(
                    (p.get("phoneNumber") if p.get("phoneVerified") else None)
                    or p.get("maskedPhone")
                ),
                **metadata[str(p.get("userId") or "")],
                "isRia": str(p.get("userId") or "") in ria_user_ids,
                **({"roleLabel": p.get("roleLabel")} if "roleLabel" in p else {}),
                **(
                    {"_dedupe_phone": p.get("phoneNumber"), "_dedupe_phone_verified": True}
                    if group_suggestions and p.get("phoneVerified")
                    else {}
                ),
            }
            for p in people
        ]
        if group_suggestions:
            items = dedupe_person_entries(items)
        if exclude_connected:
            items = [
                item
                for item in items
                if (
                    item.get("relationship", {}).get("status")
                    if isinstance(item.get("relationship"), dict)
                    else item.get("relationship")
                )
                != "connected"
            ]

        return {
            "items": items,
            "page": page,
            "hasMore": has_more,
            "audience": audience,
        }

    def list_mutual_connections_page(
        self, user_id: str, *, person_ref: str, page: int = 1, limit: int = 20
    ) -> dict[str, Any]:
        """Read shared identities through the same live directory eligibility gate."""
        from hushh_mcp.services.one_location_agent_service import OneLocationAgentService

        target = self._execute_one(
            """SELECT user_id FROM actor_profiles
               WHERE public_person_ref = CAST(:person_ref AS UUID)
                 AND public_profile_status = 'active' LIMIT 1""",
            {"person_ref": person_ref},
        )
        target_id = str((target or {}).get("user_id") or "")
        profiles = (
            self._directory_profiles(user_id, [target_id])
            if target_id and target_id != user_id
            else []
        )
        if not profiles:
            raise ConnectionsError(
                "MUTUAL_CONNECTIONS_UNAVAILABLE",
                "This person's connections are unavailable.",
                status_code=404,
            )
        result = OneLocationAgentService().search_directory_candidates(
            owner_user_id=user_id,
            mutual_target_user_id=target_id,
            page=page,
            limit=limit,
        )
        metadata = ConnectionRowMetadata(self, user_id, result["items"], self._directory_profiles)
        from hushh_mcp.services.connection_mutuals import MUTUAL_DIRECTORY_FILTER_SQL
        from hushh_mcp.services.directory_candidate_statement import (
            DIRECTORY_PROFILE_ELIGIBILITY_SQL,
        )

        context_sql = f"""WITH mutual AS ({MUTUAL_CONNECTIONS_SQL})
            SELECT EXISTS (SELECT 1 FROM actor_profiles profile
              WHERE profile.user_id = :target AND profile.public_person_ref::TEXT = :person_ref
                AND ({DIRECTORY_PROFILE_ELIGIBILITY_SQL})) AS target_available,
              COALESCE((SELECT mutual_count FROM mutual WHERE candidate_id = :target), 0) AS total_count
            """.replace(":page_user_ids", ":count_target_ids")  # nosec B608 -- static fragments
        payloads = metadata.settle(
            f"""SELECT profile.user_id, 1 AS degree, FALSE AS overflow
            FROM actor_profiles profile JOIN actor_profiles target ON target.user_id = :mutual_target_user_id
            WHERE target.public_profile_status = 'active'
              AND target.public_person_ref::TEXT = :person_ref
              AND profile.user_id = ANY(CAST(:candidates AS TEXT[]))
              AND ({MUTUAL_DIRECTORY_FILTER_SQL})""",  # nosec B608 -- static fragment
            {
                "mutual_target_user_id": target_id,
                "person_ref": person_ref,
                "target": target_id,
                "count_target_ids": [target_id],
                "candidates": [str(p["userId"]) for p in result["items"]],
            },
            context_sql=context_sql,
        )
        return {
            "person": {
                "publicPersonRef": person_ref,
                "displayName": profiles[0].get("displayName"),
            },
            "items": [
                {
                    "publicPersonRef": person.get("publicPersonRef"),
                    "displayName": person.get("displayName"),
                    "photoUrl": person.get("photoUrl"),
                    **payloads[str(person["userId"])],
                }
                for person in result["items"]
                if person.get("publicPersonRef")
            ],
            "page": result["page"],
            "hasMore": result["hasMore"],
            "totalCount": metadata.total_count or 0,
        }

    @staticmethod
    def _voice_preferences_payload(row: dict[str, Any] | None) -> dict[str, Any]:
        updated_at = (row or {}).get("updated_at")
        return {
            "shareScopesFromLastRequest": bool(
                (row or {}).get("share_scopes_from_last_request", False)
            ),
            "updatedAt": updated_at.isoformat() if isinstance(updated_at, datetime) else None,
        }

    def get_last_request_scope_handles(
        self, *, requester_user_id: str, addressee_user_id: str
    ) -> dict[str, list[str]]:
        """Scope handles from this requester's most recent request to this
        exact recipient, split by direction. Empty for a first-time
        recipient -- there is deliberately no wider "usual scopes" fallback,
        so a repeat request can only ever offer what this specific person was
        already asked before, never a guess extrapolated from someone else.
        """
        latest_request = self._execute_one(
            """
            SELECT id
            FROM connection_requests
            WHERE requester_user_id = :requester_user_id
              AND addressee_user_id = :addressee_user_id
            ORDER BY created_at DESC
            LIMIT 1
            """,
            {
                "requester_user_id": requester_user_id,
                "addressee_user_id": addressee_user_id,
            },
        )
        if not latest_request:
            return {"requestedScopeHandles": [], "offeredScopeHandles": []}
        proposals = self._execute_many(
            """
            SELECT scope_handle, direction
            FROM connection_scope_proposals
            WHERE connection_request_id = CAST(:request_id AS UUID)
            """,
            {"request_id": str(latest_request.get("id") or "")},
        )
        return {
            "requestedScopeHandles": [
                str(row.get("scope_handle") or "")
                for row in proposals
                if row.get("direction") == "requested" and row.get("scope_handle")
            ],
            "offeredScopeHandles": [
                str(row.get("scope_handle") or "")
                for row in proposals
                if row.get("direction") == "offered" and row.get("scope_handle")
            ],
        }

    def get_voice_preferences(self, *, user_id: str) -> dict[str, Any]:
        """Return the standing default for voice-initiated connection requests.

        A missing row means the person has never set a preference: reusing
        scopes from a recipient's last request defaults off, matching
        `connect.send_request`'s own current always-empty behavior. It never
        grants access by itself -- the recipient still approves every
        request -- so no lock or audit event is needed here.
        """
        row = self._execute_one(
            """
            SELECT share_scopes_from_last_request, updated_at
            FROM connection_voice_preferences
            WHERE user_id = :user_id
            LIMIT 1
            """,
            {"user_id": user_id},
        )
        return self._voice_preferences_payload(row)

    def update_voice_preferences(
        self, *, user_id: str, share_scopes_from_last_request: bool
    ) -> dict[str, Any]:
        """Write the person's standing voice-request scope-sharing default."""
        row = self._execute_one(
            """
            INSERT INTO connection_voice_preferences (
              user_id, share_scopes_from_last_request, created_at, updated_at
            ) VALUES (
              :user_id, :share_scopes_from_last_request, NOW(), NOW()
            )
            ON CONFLICT (user_id) DO UPDATE SET
              share_scopes_from_last_request = EXCLUDED.share_scopes_from_last_request,
              updated_at = NOW()
            RETURNING share_scopes_from_last_request, updated_at
            """,
            {
                "user_id": user_id,
                "share_scopes_from_last_request": share_scopes_from_last_request,
            },
        )
        if not row:
            raise ConnectionsError(
                "CONNECTION_VOICE_PREFERENCES_UPDATE_FAILED",
                "Could not update voice preferences.",
                status_code=500,
            )
        return self._voice_preferences_payload(row)

    def list_connections(self, user_id: str) -> list[dict[str, Any]]:
        user_id = (user_id or "").strip()
        candidates_sql = """
            WITH candidates AS (
              SELECT c.id, c.created_at,
                     CASE WHEN c.user_a_id = :user_id THEN c.user_b_id ELSE c.user_a_id END AS user_id
              FROM connections c
              WHERE c.status = 'active'
                AND (c.user_a_id = :user_id OR c.user_b_id = :user_id)
                AND (CASE WHEN c.user_a_id = :user_id THEN c.user_b_id ELSE c.user_a_id END) <> :user_id
                AND NOT EXISTS (
                  SELECT 1 FROM account_deletion_tombstones deletion
                  WHERE deletion.user_id_hash = 'sha256:' || encode(sha256(convert_to(
                    CASE WHEN c.user_a_id = :user_id THEN c.user_b_id ELSE c.user_a_id END,
                    'UTF8'
                  )), 'hex')
                )
                AND NOT EXISTS (
                  SELECT 1
                  FROM actor_identity_cache viewer_identity
                  JOIN actor_identity_cache peer_identity
                    ON peer_identity.user_id = CASE WHEN c.user_a_id = :user_id THEN c.user_b_id ELSE c.user_a_id END
                  WHERE viewer_identity.user_id = :user_id
                    AND (
                      (
                        viewer_identity.email_verified = TRUE
                        AND peer_identity.email_verified = TRUE
                        AND NULLIF(LOWER(BTRIM(viewer_identity.email)), '') IS NOT NULL
                        AND LOWER(BTRIM(viewer_identity.email)) = LOWER(BTRIM(peer_identity.email))
                      )
                      OR (
                        viewer_identity.phone_verified = TRUE
                        AND peer_identity.phone_verified = TRUE
                        AND NULLIF(REGEXP_REPLACE(COALESCE(viewer_identity.phone_number, ''), '[^0-9]', '', 'g'), '') IS NOT NULL
                        AND (
                          REGEXP_REPLACE(COALESCE(viewer_identity.phone_number, ''), '[^0-9]', '', 'g')
                            = REGEXP_REPLACE(COALESCE(peer_identity.phone_number, ''), '[^0-9]', '', 'g')
                          OR (
                            LENGTH(REGEXP_REPLACE(COALESCE(viewer_identity.phone_number, ''), '[^0-9]', '', 'g')) >= 10
                            AND LENGTH(REGEXP_REPLACE(COALESCE(peer_identity.phone_number, ''), '[^0-9]', '', 'g')) >= 10
                            AND RIGHT(REGEXP_REPLACE(COALESCE(viewer_identity.phone_number, ''), '[^0-9]', '', 'g'), 10)
                              = RIGHT(REGEXP_REPLACE(COALESCE(peer_identity.phone_number, ''), '[^0-9]', '', 'g'), 10)
                          )
                        )
                      )
                    )
                )
            )
        """
        candidates = self._execute_many(
            f"{candidates_sql} SELECT user_id FROM candidates",  # nosec B608
            {"user_id": user_id},
        )
        active_ids = active_directory_user_ids([str(row["user_id"]) for row in candidates])
        if not active_ids:
            return []

        rows = self._execute_many(
            f"""
            {candidates_sql}
            SELECT c.id AS connection_id, c.user_id,
                   a.display_name, COALESCE(NULLIF(BTRIM(a.custom_photo_url), ''), NULLIF(BTRIM(a.photo_url), '')) AS photo_url, a.email, a.email_verified, a.phone_number, a.phone_verified, c.created_at,
                   viewer_self.display_name AS viewer_display_name,
                   CASE WHEN viewer_self.email_verified = TRUE THEN viewer_self.email ELSE NULL END AS viewer_email,
                   CASE WHEN viewer_self.phone_verified = TRUE THEN viewer_self.phone_number ELSE NULL END AS viewer_phone,
                   EXISTS (
                     SELECT 1
                     FROM connection_origins contact_origin
                     WHERE contact_origin.connection_id = c.id
                       AND contact_origin.status = 'active'
                       AND contact_origin.origin_kind = 'contact_sync'
                       AND contact_origin.source_ref = :user_id
                   ) AS connected_from_contacts
            FROM candidates c
            LEFT JOIN actor_identity_cache a ON a.user_id = c.user_id
            LEFT JOIN actor_identity_cache viewer_self ON viewer_self.user_id = :user_id
            WHERE c.user_id = ANY(CAST(:active_user_ids AS TEXT[]))
            ORDER BY c.created_at DESC
            """,  # nosec B608
            {"user_id": user_id, "active_user_ids": sorted(active_ids)},
        )
        # Match search_directory's RIA annotation with one batched lookup for
        # existing connections; an empty list does not need a lookup.
        ria_user_ids = self._verified_ria_user_ids([str(r.get("user_id") or "") for r in rows])
        public_person_refs = self._public_person_refs([str(r.get("user_id") or "") for r in rows])
        raw_items = [
            {
                "connectionId": str(r.get("connection_id") or ""),
                "userId": str(r.get("user_id") or ""),
                "publicPersonRef": public_person_refs.get(str(r.get("user_id") or "")),
                "displayName": label_from_identity_row(r, allow_email_handle=True) or None,
                "photoUrl": r.get("photo_url"),
                "email": r.get("email"),
                "emailVerified": r.get("email_verified") is True,
                "createdAt": _iso(r.get("created_at")),
                "isRia": str(r.get("user_id") or "") in ria_user_ids,
                "connectedFromContacts": bool(r.get("connected_from_contacts")),
                "_dedupe_phone": r.get("phone_number") if r.get("phone_verified") is True else None,
                "_dedupe_phone_verified": r.get("phone_verified") is True,
            }
            for r in rows
        ]
        viewer_row = rows[0] if rows else {}
        return list(
            dedupe_person_entries(
                raw_items,
                viewer_user_id=user_id,
                viewer_email=viewer_row.get("viewer_email"),
                viewer_phone=viewer_row.get("viewer_phone"),
                viewer_display_name=viewer_row.get("viewer_display_name"),
            )
        )

    def list_connections_page(
        self,
        user_id: str,
        *,
        query: str = "",
        page: int = 1,
        limit: int = 50,
        audience: str = DIRECTORY_AUDIENCE_ALL,
        account_check: Literal["observe", "reconcile"] | None = None,
    ) -> dict[str, Any]:
        """Return a stable bounded connection page without truncating legacy reads."""

        viewer_id = str(user_id or "").strip()
        normalized_page = max(1, int(page or 1))
        normalized_limit = max(1, min(int(limit or 50), 100))
        normalized_query = str(query or "").strip().lower()
        normalized_audience = str(audience or DIRECTORY_AUDIENCE_ALL).strip().lower()
        if normalized_audience not in {DIRECTORY_AUDIENCE_ALL, DIRECTORY_AUDIENCE_RIA}:
            normalized_audience = DIRECTORY_AUDIENCE_ALL
        offset = (normalized_page - 1) * normalized_limit

        candidates_sql = f"""
            WITH base_connections AS (
              SELECT
                connection.id AS connection_id,
                CASE
                  WHEN connection.user_a_id = :user_id THEN connection.user_b_id
                  ELSE connection.user_a_id
                END AS user_id,
                identity.display_name, COALESCE(NULLIF(BTRIM(identity.custom_photo_url), ''), NULLIF(BTRIM(identity.photo_url), '')) AS photo_url, identity.email, identity.email_verified, identity.phone_number, identity.phone_verified, connection.created_at,
                LOWER(CASE
                  WHEN NULLIF(BTRIM(identity.display_name), '') IS NOT NULL
                   AND BTRIM(identity.display_name) <> CASE
                     WHEN connection.user_a_id = :user_id THEN connection.user_b_id
                     ELSE connection.user_a_id
                   END
                   AND LOWER(BTRIM(identity.display_name)) NOT LIKE 'ria:%'
                   AND BTRIM(identity.display_name) !~* '^[0-9a-f]{{8}}-[0-9a-f]{{4}}-[0-9a-f]{{4}}-[0-9a-f]{{4}}-[0-9a-f]{{12}}$'
                   AND NOT (
                     POSITION(' ' IN BTRIM(identity.display_name)) = 0
                     AND LENGTH(BTRIM(identity.display_name)) >= 20
                     AND POSITION('@' IN BTRIM(identity.display_name)) = 0
                   ) THEN BTRIM(identity.display_name)
                  WHEN NULLIF(BTRIM(SPLIT_PART(COALESCE(identity.email, ''), '@', 1)), '') IS NOT NULL
                   AND NOT (
                     POSITION(' ' IN BTRIM(SPLIT_PART(identity.email, '@', 1))) = 0
                     AND LENGTH(BTRIM(SPLIT_PART(identity.email, '@', 1))) >= 20
                   ) THEN BTRIM(SPLIT_PART(identity.email, '@', 1))
                  ELSE CASE
                    WHEN connection.user_a_id = :user_id THEN connection.user_b_id
                    ELSE connection.user_a_id
                  END
                END) AS normalized_name
              FROM connections connection
              LEFT JOIN actor_identity_cache identity
                ON identity.user_id = CASE
                  WHEN connection.user_a_id = :user_id THEN connection.user_b_id
                  ELSE connection.user_a_id
                END
              WHERE connection.status = 'active'
                AND (
                  connection.user_a_id = :user_id
                  OR connection.user_b_id = :user_id
                )
                AND (
                  CASE
                    WHEN connection.user_a_id = :user_id THEN connection.user_b_id
                    ELSE connection.user_a_id
                  END
                ) <> :user_id
                AND NOT EXISTS (
                  SELECT 1
                  FROM actor_identity_cache viewer_identity
                  WHERE viewer_identity.user_id = :user_id
                    AND (
                      (
                        viewer_identity.email_verified = TRUE
                        AND identity.email_verified = TRUE
                        AND NULLIF(LOWER(BTRIM(viewer_identity.email)), '') IS NOT NULL
                        AND LOWER(BTRIM(viewer_identity.email)) = LOWER(BTRIM(identity.email))
                      )
                      OR (
                        viewer_identity.phone_verified = TRUE
                        AND identity.phone_verified = TRUE
                        AND NULLIF(REGEXP_REPLACE(COALESCE(viewer_identity.phone_number, ''), '[^0-9]', '', 'g'), '') IS NOT NULL
                        AND (
                          REGEXP_REPLACE(COALESCE(viewer_identity.phone_number, ''), '[^0-9]', '', 'g')
                            = REGEXP_REPLACE(COALESCE(identity.phone_number, ''), '[^0-9]', '', 'g')
                          OR (
                            LENGTH(REGEXP_REPLACE(COALESCE(viewer_identity.phone_number, ''), '[^0-9]', '', 'g')) >= 10
                            AND LENGTH(REGEXP_REPLACE(COALESCE(identity.phone_number, ''), '[^0-9]', '', 'g')) >= 10
                            AND RIGHT(REGEXP_REPLACE(COALESCE(viewer_identity.phone_number, ''), '[^0-9]', '', 'g'), 10)
                              = RIGHT(REGEXP_REPLACE(COALESCE(identity.phone_number, ''), '[^0-9]', '', 'g'), 10)
                          )
                        )
                      )
                    )
                )
                AND NOT EXISTS (
                  SELECT 1 FROM account_deletion_tombstones deletion
                  WHERE deletion.user_id_hash = 'sha256:' || encode(sha256(convert_to(
                    CASE WHEN connection.user_a_id = :user_id
                         THEN connection.user_b_id ELSE connection.user_a_id END,
                    'UTF8'
                  )), 'hex')
                )
                AND (
                  :audience = 'all'
                  OR EXISTS (
                    SELECT 1
                    FROM ria_profiles ria_filter
                    WHERE ria_filter.user_id = CASE
                      WHEN connection.user_a_id = :user_id
                      THEN connection.user_b_id
                      ELSE connection.user_a_id
                    END
                      AND {_RIA_VERIFIED_STATUS_SQL}
                  )
                )
            ),
            filtered AS (
              SELECT * FROM base_connections
              WHERE (
                :query = ''
                OR POSITION(:query IN normalized_name) > 0
                OR POSITION(:query IN LOWER(BTRIM(COALESCE(email, '')))) > 0
              )
            )
        """  # nosec B608 # the RIA predicate is a static module constant.
        candidate_params = {
            "user_id": viewer_id,
            "query": normalized_query,
            "audience": normalized_audience,
        }
        candidates = self._execute_many(
            f"{candidates_sql} SELECT user_id FROM filtered",  # nosec B608
            candidate_params,
        )
        # Verify the matched owner IDs in provider batches before ranking or
        # counting, so retired rows cannot shift the visible page boundary.
        # A reader responding to a live hint must not emit the same hint again.
        active_ids = active_directory_user_ids(
            [str(row["user_id"]) for row in candidates],
            use_cache=account_check is None,
            notify_connections=account_check != "reconcile",
        )
        rows = self._execute_many(
            f"""
            {candidates_sql},
            matched AS (
              -- One rule for every people search; see people_search_sql.py.
              SELECT *,
                CASE
                  WHEN :query = '' THEN 0
                  WHEN normalized_name ~ :query_prefix_re THEN 0
                  WHEN normalized_name ~ :query_word_re THEN 1
                  ELSE 2
                END AS match_rank
              FROM filtered
              WHERE user_id = ANY(CAST(:active_user_ids AS TEXT[]))
            ),
            narrowed AS (
              SELECT * FROM matched
              WHERE NOT :query_is_single_char
                 OR match_rank < 2
                 OR NOT EXISTS (
                      SELECT 1 FROM matched narrow WHERE narrow.match_rank < 2
                    )
            ),
            total AS (
              SELECT COUNT(*)::BIGINT AS total_count FROM narrowed
            ),
            page_rows AS (
              SELECT *
              FROM narrowed
              ORDER BY match_rank, normalized_name, user_id, connection_id
              OFFSET :offset
              LIMIT :limit
            )
            SELECT
              page_rows.connection_id, page_rows.user_id,
              page_rows.display_name, page_rows.photo_url, page_rows.email,
              page_rows.email_verified, page_rows.phone_number, page_rows.phone_verified,
              page_rows.created_at, page_rows.normalized_name,
              viewer_self.display_name AS viewer_display_name,
              CASE WHEN viewer_self.email_verified = TRUE THEN viewer_self.email ELSE NULL END AS viewer_email,
              CASE WHEN viewer_self.phone_verified = TRUE THEN viewer_self.phone_number ELSE NULL END AS viewer_phone,
              total.total_count,
              CASE WHEN page_rows.connection_id IS NULL THEN FALSE ELSE EXISTS (
                SELECT 1
                FROM connection_origins contact_origin
                WHERE contact_origin.connection_id = page_rows.connection_id
                  AND contact_origin.status = 'active'
                  AND contact_origin.origin_kind = 'contact_sync'
                  AND contact_origin.source_ref = :user_id
              ) END AS connected_from_contacts,
              CASE WHEN page_rows.user_id IS NULL THEN FALSE ELSE EXISTS (
                SELECT 1
                FROM ria_profiles ria_annotation
                WHERE ria_annotation.user_id = page_rows.user_id
                  AND {_RIA_VERIFIED_STATUS_SQL}
              ) END AS is_ria
            FROM total
            LEFT JOIN page_rows ON TRUE
            LEFT JOIN actor_identity_cache viewer_self ON viewer_self.user_id = :user_id
            ORDER BY page_rows.match_rank, page_rows.normalized_name,
                     page_rows.user_id, page_rows.connection_id
            """,  # nosec B608 # the RIA predicate is a static module constant.
            {
                **candidate_params,
                **people_query_match_params(normalized_query),
                "active_user_ids": sorted(active_ids),
                "offset": offset,
                "limit": normalized_limit,
            },
        )
        total_count = int((rows[0] if rows else {}).get("total_count") or 0)
        page_rows = [row for row in rows if row.get("connection_id")]
        public_person_refs = self._public_person_refs(
            [str(row.get("user_id") or "") for row in page_rows]
        )
        raw_page_items = [
            {
                "connectionId": str(row.get("connection_id") or ""),
                "userId": str(row.get("user_id") or ""),
                "publicPersonRef": public_person_refs.get(str(row.get("user_id") or "")),
                "displayName": label_from_identity_row(row, allow_email_handle=True) or None,
                "photoUrl": row.get("photo_url"),
                "email": row.get("email"),
                "emailVerified": row.get("email_verified") is True,
                "createdAt": row.get("created_at"),
                "isRia": bool(row.get("is_ria")),
                "connectedFromContacts": bool(row.get("connected_from_contacts")),
                "_dedupe_phone": row.get("phone_number")
                if row.get("phone_verified") is True
                else None,
                "_dedupe_phone_verified": row.get("phone_verified") is True,
            }
            for row in page_rows
        ]
        viewer_row = page_rows[0] if page_rows else {}
        items = dedupe_person_entries(
            raw_page_items,
            viewer_user_id=viewer_id,
            viewer_email=viewer_row.get("viewer_email"),
            viewer_phone=viewer_row.get("viewer_phone"),
            viewer_display_name=viewer_row.get("viewer_display_name"),
        )
        collapsed = len(raw_page_items) - len(items)
        adjusted_total = max(len(items), total_count - collapsed)
        return {
            "items": items,
            "page": normalized_page,
            "hasMore": offset + len(items) < adjusted_total,
            "totalCount": adjusted_total,
            "audience": normalized_audience,
        }

    def begin_contact_sync(self) -> datetime:
        """Use the database clock before asynchronous matching or graph waits."""
        row = self._execute_one("SELECT clock_timestamp() AS started_at")
        started_at = (row or {}).get("started_at")
        if not isinstance(started_at, datetime) or started_at.tzinfo is None:
            raise ConnectionsError(
                "CONTACT_SYNC_TRANSACTION_UNAVAILABLE",
                "Contact sync is temporarily unavailable.",
                status_code=503,
            )
        return started_at

    def sync_contact_matches(
        self,
        user_id: str,
        *,
        phone_lookups: list[dict[str, Any]],
        matches: list[dict[str, Any]],
        sync_started_at: datetime | None = None,
        verified_requester_email: str | None = None,
        allow_reconnect: bool = True,
    ) -> dict[str, Any]:
        """Materialize eligible contact matches without broadening consent.

        Matching remains read-only and happens before this method. This method
        re-derives every digest from the current verified server phone, locks
        relationship state, and writes all canonical graph projections inside
        one transaction. It never creates a location/information grant.
        """

        requester_id = str(user_id or "").strip()
        if not requester_id:
            raise ConnectionsError(
                "CONTACT_SYNC_AUTH_REQUIRED", "Sign in before syncing contacts.", status_code=401
            )
        if len(phone_lookups) > CONTACT_SYNC_MAX_LOOKUPS or len(matches) > CONTACT_SYNC_MAX_LOOKUPS:
            raise ConnectionsError(
                "CONTACT_SYNC_LOOKUP_COUNT_INVALID",
                f"Sync at most {CONTACT_SYNC_MAX_LOOKUPS} contacts at a time.",
                status_code=422,
            )

        proofs: dict[str, tuple[str, str]] = {}
        for lookup in phone_lookups:
            lookup_id = str(lookup.get("lookup_id") or "").strip()
            digest = str(lookup.get("hash") or "").strip().lower()
            last4 = str(lookup.get("last4") or "").strip()
            proof_valid = (
                bool(lookup_id)
                and len(digest) == 64
                and all(ch in "0123456789abcdef" for ch in digest)
                and len(last4) == 4
                and all(ch in "0123456789" for ch in last4)
            )
            if not proof_valid:
                raise ConnectionsError(
                    "CONTACT_SYNC_LOOKUP_PROOF_INVALID",
                    "Each contact-sync proof must include a SHA-256 digest and exactly four trailing digits.",
                    status_code=422,
                )
            proofs[lookup_id] = (digest, last4)

        normalized_matches: list[dict[str, Any]] = []
        seen_lookup_ids: set[str] = set()
        for match in matches:
            lookup_id = str(match.get("lookup_id") or "").strip()
            target_user_id = str(match.get("user_id") or "").strip()
            if (
                not lookup_id
                or lookup_id in seen_lookup_ids
                or lookup_id not in proofs
                or not target_user_id
                or target_user_id == requester_id
            ):
                continue
            seen_lookup_ids.add(lookup_id)
            normalized_matches.append({**match, "lookup_id": lookup_id, "user_id": target_user_id})

        # Contact proof binds a phone to the cached row. It does not prove
        # the account still exists. Check matched owners before graph locks;
        # the transaction below still fences concurrent app-side deletion.
        if normalized_matches:
            active_ids = active_directory_user_ids(
                sorted({str(match["user_id"]) for match in normalized_matches}),
                use_cache=False,
            )
            normalized_matches = [
                match for match in normalized_matches if match["user_id"] in active_ids
            ]

        if not normalized_matches:
            return {
                "checkedLookupCount": len(phone_lookups),
                "matchedCount": 0,
                "autoConnectedCount": 0,
                "alreadyConnectedCount": 0,
                "requestRequiredCount": 0,
                "suppressedCount": 0,
                "indeterminateLookupIds": [],
                "items": [],
            }

        candidate_user_ids = sorted({str(item["user_id"]) for item in normalized_matches})
        proof_items = sorted(
            (
                str(item["lookup_id"]),
                proofs[str(item["lookup_id"])][0],
                proofs[str(item["lookup_id"])][1],
            )
            for item in normalized_matches
        )
        outcomes: list[dict[str, Any]] = []
        activated_target_ids: set[str] = set()
        with self._transaction():
            transaction_connection = getattr(self, "_transaction_connection", None)
            if transaction_connection is None:
                raise ConnectionsError(
                    "CONTACT_SYNC_TRANSACTION_UNAVAILABLE",
                    "Contact sync is temporarily unavailable.",
                    status_code=503,
                )
            # Reset/deletion takes this same gate before touching Circles or
            # connections. Acquire it before every graph row lock so cleanup
            # cannot finish a DELETE and then be followed by a late edge
            # recreation for either side of the pair.
            lock_connection_graph_users(
                transaction_connection,
                user_ids={requester_id, *candidate_user_ids},
            )
            # Connections precede identity in the global lock order used by
            # full account deletion. Existing rows are locked first so contact
            # sync never holds the identity SHARE lock while waiting for a
            # transaction that already owns the same connection row.
            existing_rows = self._execute_many(
                """
                SELECT
                  connection.id, connection.user_a_id, connection.user_b_id,
                  connection.status, connection.revoked_at,
                  CASE connection.revoked_by_side
                    WHEN 'a' THEN connection.user_a_id
                    WHEN 'b' THEN connection.user_b_id
                  END AS revoked_by_user_id, connection.revoked_by_at,
                  CASE
                    WHEN connection.user_a_id = :requester_id THEN connection.user_b_id
                    ELSE connection.user_a_id
                  END AS target_user_id
                FROM connections connection
                WHERE (
                    connection.user_a_id = :requester_id
                    AND connection.user_b_id = ANY(CAST(:candidate_user_ids AS TEXT[]))
                  ) OR (
                    connection.user_b_id = :requester_id
                    AND connection.user_a_id = ANY(CAST(:candidate_user_ids AS TEXT[]))
                  )
                ORDER BY connection.user_a_id, connection.user_b_id
                FOR UPDATE
                """,
                {"requester_id": requester_id, "candidate_user_ids": candidate_user_ids},
            )
            existing_by_target: dict[str, dict[str, Any]] = {}
            for row in existing_rows:
                target = str(row.get("target_user_id") or "")
                if target in candidate_user_ids and {
                    str(row.get("user_a_id") or ""),
                    str(row.get("user_b_id") or ""),
                } == {requester_id, target}:
                    existing_by_target[target] = row

            # Exact proof uniqueness is an identity-cache invariant at the
            # mutation boundary, not merely a property of the earlier async
            # lookup. SHARE is compatible across concurrent syncs while it
            # blocks every INSERT/UPDATE/DELETE writer's ROW EXCLUSIVE lock.
            # The recount below and all graph writes therefore observe one
            # stable set of verified phone bindings. This avoids selecting an
            # arbitrary account if a stale duplicate arrives between the
            # initial match and this mutation; migration 198 also prevents new
            # duplicate verified owners at the database boundary.
            self._execute_many("LOCK TABLE actor_identity_cache IN SHARE MODE")
            # Read requester and candidate identities in canonical order. The
            # table SHARE lock already keeps those rows stable through commit,
            # so row locks would add contention without strengthening safety.
            locked_identity_rows = self._execute_many(
                """
                SELECT user_id, phone_number, phone_verified, display_name,
                       photo_url, custom_photo_url
                FROM actor_identity_cache
                WHERE user_id = ANY(CAST(:identity_user_ids AS TEXT[]))
                  AND NOT EXISTS (
                    SELECT 1 FROM account_deletion_tombstones deletion
                    WHERE deletion.user_id_hash = 'sha256:' || encode(sha256(convert_to(
                        actor_identity_cache.user_id, 'UTF8'
                    )), 'hex')
                  )
                ORDER BY user_id
                """,
                {"identity_user_ids": sorted({requester_id, *candidate_user_ids})},
            )
            locked_identities = {str(row.get("user_id") or ""): row for row in locked_identity_rows}
            requester = locked_identities.get(requester_id) or {}
            requester_phone_verified = bool(requester.get("phone_verified")) and bool(
                str(requester.get("phone_number") or "").strip()
            )
            if not requester_phone_verified and not self._has_established_verified_contact_email(
                requester_id, verified_requester_email
            ):
                raise ConnectionsError(
                    "CONTACT_SYNC_REQUESTER_PHONE_VERIFICATION_REQUIRED",
                    "We couldn't confirm your account verification. Please try again or contact support.",
                    status_code=403,
                )
            proof_match_rows = self._execute_many(
                """
                WITH submitted_lookup AS (
                  SELECT lookup_id, digest_hex, last4
                  FROM UNNEST(
                    CAST(:lookup_ids AS TEXT[]),
                    CAST(:digest_hexes AS TEXT[]),
                    CAST(:last4_values AS TEXT[])
                  ) AS submitted(lookup_id, digest_hex, last4)
                ),
                correlated_identity AS (
                  SELECT
                    submitted.lookup_id,
                    identity.user_id,
                    COUNT(*) OVER (
                      PARTITION BY submitted.lookup_id
                    ) AS match_count
                  FROM submitted_lookup submitted
                  JOIN actor_identity_cache identity
                    ON RIGHT(
                      regexp_replace(identity.phone_number, '[^0-9]', '', 'g'), 4
                    ) = submitted.last4
                   AND encode(
                     digest(
                       convert_to(
                         '+' || regexp_replace(
                           identity.phone_number, '[^0-9]', '', 'g'
                         ),
                         'UTF8'
                       ),
                       'sha256'
                     ),
                     'hex'
                   ) = submitted.digest_hex
                  WHERE identity.phone_verified = TRUE
                    AND identity.phone_number IS NOT NULL
                )
                SELECT lookup_id, user_id, match_count
                FROM correlated_identity
                ORDER BY lookup_id, user_id
                """,
                {
                    "lookup_ids": [item[0] for item in proof_items],
                    "digest_hexes": [item[1] for item in proof_items],
                    "last4_values": [item[2] for item in proof_items],
                },
            )
            unambiguous_target_by_lookup = {
                str(row.get("lookup_id") or ""): str(row.get("user_id") or "")
                for row in proof_match_rows
                if int(row.get("match_count") or 0) == 1
                and str(row.get("user_id") or "") != requester_id
            }
            identity_rows: list[dict[str, Any]] = []
            for match in normalized_matches:
                lookup_id = str(match["lookup_id"])
                target_user_id = str(match["user_id"])
                identity = locked_identities.get(target_user_id) or {}
                digits = "".join(
                    ch for ch in str(identity.get("phone_number") or "") if ch in "0123456789"
                )
                expected_digest, expected_last4 = proofs[lookup_id]
                current_digest = (
                    hashlib.sha256(f"+{digits}".encode("utf-8")).hexdigest() if digits else ""
                )
                if (
                    bool(identity.get("phone_verified"))
                    and digits[-4:] == expected_last4
                    and current_digest == expected_digest
                    and unambiguous_target_by_lookup.get(lookup_id) == target_user_id
                ):
                    identity_rows.append({**identity, "lookup_id": lookup_id})
            revalidated_user_ids = sorted({str(row.get("user_id") or "") for row in identity_rows})
            profile_rows = self._execute_many(
                """
                SELECT actor.user_id, actor.contact_discoverable,
                       actor.contact_sync_consent_enabled_at,
                       actor.contact_sync_consent_rule_version,
                       actor.contact_sync_consent_contract_version,
                       marketplace.is_discoverable AS marketplace_is_discoverable,
                       marketplace.display_name AS marketplace_display_name
                FROM actor_profiles actor
                LEFT JOIN marketplace_public_profiles marketplace
                  ON marketplace.user_id = actor.user_id
                WHERE actor.user_id = ANY(CAST(:candidate_user_ids AS TEXT[]))
                ORDER BY actor.user_id
                """,
                {"candidate_user_ids": revalidated_user_ids},
            )
            profiles = {str(row.get("user_id") or ""): row for row in profile_rows}
            revalidated_rows_by_lookup: dict[str, list[dict[str, Any]]] = {}
            for row in identity_rows:
                target_user_id = str(row.get("user_id") or "")
                profile = profiles.get(target_user_id) or {}
                preference_state = contact_sync_preference_state(
                    discoverable=profile.get("contact_discoverable"),
                    enabled_at=profile.get("contact_sync_consent_enabled_at"),
                    rule_version=profile.get("contact_sync_consent_rule_version"),
                    contract_version=profile.get("contact_sync_consent_contract_version"),
                )
                enriched = {
                    **row,
                    "contact_sync_preference_state": preference_state,
                    "contact_sync_directory_visible": (
                        profile.get("marketplace_is_discoverable") is not False
                    ),
                    "marketplace_display_name": profile.get("marketplace_display_name"),
                }
                revalidated_rows_by_lookup.setdefault(str(row.get("lookup_id") or ""), []).append(
                    enriched
                )
            activations: list[dict[str, Any]] = []
            activation_required_target_ids: set[str] = set()
            for match in sorted(
                normalized_matches,
                key=lambda item: (str(item["user_id"]), str(item["lookup_id"])),
            ):
                lookup_id = str(match["lookup_id"])
                target_user_id = str(match["user_id"])
                revalidated_rows = revalidated_rows_by_lookup.get(lookup_id) or []
                identity = revalidated_rows[0] if len(revalidated_rows) == 1 else {}
                proof_valid = bool(
                    identity and str(identity.get("user_id") or "") == target_user_id
                )
                if not proof_valid:
                    # The async match is only a candidate. A preference or
                    # verified phone can change before this transaction; stale
                    # candidates become checked-unmatched and write nothing.
                    continue
                existing = existing_by_target.get(target_user_id)
                existing_status = str((existing or {}).get("status") or "")
                has_directory_match_authority = bool(
                    identity["contact_sync_directory_visible"]
                    and identity["contact_sync_preference_state"]
                    in {CONTACT_SYNC_PREFERENCE_DEFAULT, CONTACT_SYNC_PREFERENCE_ENABLED}
                )

                directory_activation = {
                    "target_user_id": target_user_id,
                    "origin_metadata": {
                        "authorization": "verified_phone_directory_match",
                        "matchPolicyVersion": CONTACT_SYNC_MATCH_POLICY_VERSION,
                        "targetPreferenceState": identity["contact_sync_preference_state"],
                    },
                }

                outcome = "auto_connected"
                if existing_status == "active":
                    # The canonical graph already discloses this person to the
                    # requester. Recognizing their exact verified-phone proof
                    # does not create a relationship or widen target consent.
                    # Add durable contact provenance only when the target is
                    # currently eligible under the directory match policy.
                    if has_directory_match_authority:
                        activations.append(directory_activation)
                        activation_required_target_ids.add(target_user_id)
                    outcome = "already_connected"
                elif not has_directory_match_authority:
                    # A directory-hidden, explicitly disabled, or malformed
                    # target may be recognized only through an already-active
                    # edge. New and revoked pairs remain undisclosed.
                    continue
                elif existing_status == "revoked" and existing is not None:
                    outcome, revoked_at = resolve_revoked_contact_match(
                        existing,
                        requester_id=requester_id,
                        sync_started_at=sync_started_at,
                        allow_reconnect=allow_reconnect,
                    )
                    if outcome == "auto_connected":
                        activations.append(
                            {**directory_activation, "reconnect_revoked_at": revoked_at}
                        )
                        activation_required_target_ids.add(target_user_id)
                else:
                    # Matching materializes the social relationship only. It
                    # does not activate a pending scope proposal or create a
                    # location/information grant.
                    activations.append(directory_activation)
                    activation_required_target_ids.add(target_user_id)

                outcomes.append(
                    {
                        "lookupId": lookup_id,
                        "userId": target_user_id,
                        "displayName": identity.get("display_name")
                        or identity.get("marketplace_display_name"),
                        "photoUrl": identity.get("custom_photo_url") or identity.get("photo_url"),
                        "outcome": outcome,
                    }
                )

            if activations:
                activated_target_ids = set(
                    activate_contact_sync_connections_bulk(
                        transaction_connection,
                        requester_user_id=requester_id,
                        activations=activations,
                        sync_started_at=sync_started_at,
                    )
                )
                # A canonical row can become a disconnect tombstone after the
                # earlier FOR UPDATE scan only when it did not exist yet. The
                # conditional bulk upsert refuses that conflict; report it as
                # suppressed and never create its connection origin or legacy
                # relationship-mirror rows.
                for item in outcomes:
                    if (
                        str(item["userId"]) in activation_required_target_ids
                        and str(item["userId"]) not in activated_target_ids
                    ):
                        item["outcome"] = "suppressed"

        newly_connected_user_ids = {
            str(item["userId"])
            for item in outcomes
            if item["outcome"] == "auto_connected" and str(item["userId"]) in activated_target_ids
        }
        if newly_connected_user_ids:
            _notify_connection_graph_changed(
                user_ids={requester_id, *newly_connected_user_ids},
            )
        counts = {
            "auto_connected": sum(item["outcome"] == "auto_connected" for item in outcomes),
            "already_connected": sum(item["outcome"] == "already_connected" for item in outcomes),
            "request_required": sum(item["outcome"] == "request_required" for item in outcomes),
            "suppressed": sum(item["outcome"] == "suppressed" for item in outcomes),
        }
        outcome_lookup_ids = {str(item["lookupId"]) for item in outcomes}
        indeterminate_lookup_ids = sorted(
            {
                str(item["lookup_id"])
                for item in normalized_matches
                if str(item["lookup_id"]) not in outcome_lookup_ids
            }
        )
        return {
            "checkedLookupCount": len(phone_lookups),
            "matchedCount": len(outcomes),
            "autoConnectedCount": counts["auto_connected"],
            "alreadyConnectedCount": counts["already_connected"],
            "requestRequiredCount": counts["request_required"],
            "suppressedCount": counts["suppressed"],
            # These opaque lookups matched during the initial read but could
            # not be revalidated under the mutation transaction (for example,
            # a concurrent consent change or busy profile lock). The client
            # must keep them out of both match results and invitation targets.
            "indeterminateLookupIds": indeterminate_lookup_ids,
            "items": outcomes,
        }

    def remove_connection(self, user_id: str, connection_id: str) -> dict[str, Any]:
        user_id = (user_id or "").strip()
        removed_pair: tuple[str, str, str, str] | None = None
        with self._transaction():
            # Resolve the immutable pair without taking a row lock, then share
            # the same deterministic per-user graph gate as contact sync,
            # reset and deletion. Acquiring this gate before ``connections FOR
            # UPDATE`` preserves the global lock order and keeps Circle cleanup
            # in the same disconnect transaction.
            candidate = self._execute_one(
                """
                SELECT id, user_a_id, user_b_id, status
                FROM connections
                WHERE id = :id
                  AND (user_a_id = :user_id OR user_b_id = :user_id)
                LIMIT 1
                """,
                {"id": (connection_id or "").strip(), "user_id": user_id},
            )
            if not candidate:
                return {"removed": 0}
            transaction_connection = getattr(self, "_transaction_connection", None)
            if transaction_connection is not None:
                lock_connection_graph_users(
                    transaction_connection,
                    user_ids={
                        str(candidate.get("user_a_id") or ""),
                        str(candidate.get("user_b_id") or ""),
                    },
                )
                # Revalidate membership and pair identity after waiting for the
                # advisory gate; the row may have changed while we waited.
                row = self._execute_one(
                    """
                    SELECT id, user_a_id, user_b_id, status
                    FROM connections
                    WHERE id = :id
                      AND (user_a_id = :user_id OR user_b_id = :user_id)
                    LIMIT 1
                    FOR UPDATE
                    """,
                    {"id": (connection_id or "").strip(), "user_id": user_id},
                )
                if not row:
                    return {"removed": 0}
            else:
                # Lightweight unit doubles have no transaction connection;
                # production databases always take the gated revalidation.
                row = candidate
            user_a = row.get("user_a_id")
            user_b = row.get("user_b_id")
            if transaction_connection is not None:
                self._cancel_pending_pair_requests(
                    user_a_id=str(user_a or ""),
                    user_b_id=str(user_b or ""),
                    actor_user_id=user_id,
                )
            self._revoke_pair_capabilities(
                user_a_id=str(user_a or ""),
                user_b_id=str(user_b or ""),
                actor_user_id=user_id,
                reason="connection_disconnected",
            )
            self._execute_many(
                """
                UPDATE trusted_connections
                SET status = 'revoked', revoked_at = NOW(), updated_at = NOW()
                WHERE status = 'active'
                  AND ((owner_user_id = :a AND trusted_user_id = :b)
                       OR (owner_user_id = :b AND trusted_user_id = :a))
                RETURNING id
                """,
                {"a": user_a, "b": user_b},
            )
            # Revoke provenance independently of the new explicit-sync choice.
            # Reconnecting never restores revoked scope grants or named Circles.
            self._execute_many(
                """
                UPDATE connection_origins
                SET status = 'revoked', revoked_at = NOW(), updated_at = NOW()
                WHERE connection_id = CAST(:connection_id AS UUID)
                  AND status = 'active'
                  AND origin_kind IN (
                    'direct_request', 'circle_member', 'legacy_invite',
                    'import', 'contact_sync'
                  )
                RETURNING id
                """,
                {"connection_id": (connection_id or "").strip()},
            )
            conn = self._execute_one(
                """
                WITH episode AS MATERIALIZED (SELECT clock_timestamp() AS revoked_at)
                UPDATE connections
                SET status = 'revoked', revoked_at = episode.revoked_at, updated_at = NOW(),
                    revoked_by_side = CASE WHEN user_a_id = :actor_user_id THEN 'a'
                      WHEN user_b_id = :actor_user_id THEN 'b' END,
                    revoked_by_at = episode.revoked_at
                FROM episode
                WHERE id = :id AND status = 'active'
                RETURNING id, connections.revoked_at
                """,
                {"id": (connection_id or "").strip(), "actor_user_id": user_id},
            )
            if conn:
                self._end_one_location_circle_memberships(
                    user_a_id=str(user_a or ""),
                    user_b_id=str(user_b or ""),
                )
                self._end_drive_owner_allows(
                    user_a_id=str(user_a or ""),
                    user_b_id=str(user_b or ""),
                )
                # Each named-Circle origin removal recomputes the aggregate.
                # Multiple origins can temporarily reactivate it and replace
                # revoked_at. The explicit disconnect owns the final state and
                # its original actor episode, within this same graph gate.
                self._execute_one(
                    """
                    UPDATE connections
                    SET status = 'revoked', revoked_at = :episode,
                        revoked_by_at = :episode,
                        revoked_by_side = CASE WHEN user_a_id = :actor THEN 'a'
                          WHEN user_b_id = :actor THEN 'b' END,
                        updated_at = NOW()
                    WHERE id = :id
                    RETURNING id
                    """,
                    {"id": conn["id"], "episode": conn["revoked_at"], "actor": user_id},
                )
                user_a_id = str(user_a or "")
                user_b_id = str(user_b or "")
                connection_source_id = str(conn.get("id") or connection_id)
                revoked_at = conn.get("revoked_at")
                if revoked_at:
                    connection_source_id = f"{connection_source_id}:{revoked_at}"
                for owner, counterpart in (
                    (user_a_id, user_b_id),
                    (user_b_id, user_a_id),
                ):
                    self._record_connection_feed_transition(
                        owner_user_id=owner,
                        counterpart_user_id=counterpart,
                        actor_user_id=user_id,
                        event_type="connection_revoked",
                        source_row_id=connection_source_id,
                    )
                removed_pair = (
                    user_a_id,
                    user_b_id,
                    str(conn.get("id") or connection_id),
                    str(conn.get("revoked_at") or ""),
                )
        if removed_pair:
            user_a_id, user_b_id, removed_connection_id, revocation_id = removed_pair
            for recipient, counterpart in (
                (user_a_id, user_b_id),
                (user_b_id, user_a_id),
            ):
                self._notify_connection_removed(
                    recipient,
                    counterpart,
                    actor_user_id=user_id,
                    connection_id=removed_connection_id,
                    revocation_id=revocation_id,
                )
        return {"removed": 1 if conn else 0}
