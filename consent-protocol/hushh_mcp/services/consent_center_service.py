from __future__ import annotations

import asyncio
import json
import logging
import os
import time
from datetime import datetime
from typing import Any, cast
from uuid import UUID

from starlette.concurrency import run_in_threadpool

from db.db_client import get_db
from hushh_mcp.consent.scope_helpers import get_scope_description
from hushh_mcp.consent.scope_labels import human_scope_label
from hushh_mcp.services.actor_identity_service import ActorIdentityService
from hushh_mcp.services.connections_service import ConnectionsService
from hushh_mcp.services.consent_db import ConsentDBService
from hushh_mcp.services.consent_history_clear import (
    drop_cleared_entries,
    drop_cleared_trails,
    load_cleared_at,
)
from hushh_mcp.services.drive_sharing_center_contributor import (
    BUCKETS as DRIVE_BUCKETS,
)
from hushh_mcp.services.drive_sharing_center_contributor import (
    SURFACES as DRIVE_SURFACES,
)
from hushh_mcp.services.drive_sharing_center_contributor import (
    DriveSharingCenterContributor,
)
from hushh_mcp.services.pod_access_audit import OWNER_RECEIPT_ACTIONS, OWNER_RECEIPT_KIND
from hushh_mcp.services.ria_iam_service import (
    IAMSchemaNotReadyError,
    RIAIAMPolicyError,
    RIAIAMService,
)

logger = logging.getLogger(__name__)

# The metadata keys the owner-facing history reads to name and picture the
# counterpart (``_counterpart``, ``_developer_label``, ``_normalize_history``).
# Every ledger row a requester's action produces after the REQUESTED row (a
# grant, a denial, a withdrawal, a read of the export) must carry them, or the
# newest row headlines the owner's history with the raw principal id.
REQUESTER_IDENTITY_METADATA_KEYS: tuple[str, ...] = (
    "requester_actor_type",
    "requester_label",
    "requester_entity_id",
    "requester_image_url",
    "requester_website_url",
    "developer_app_id",
    "developer_app_display_name",
)

# Audit rows that record something happening to a grant without changing its
# state. History keeps them as events but never lets one decide a group's
# status, label, or position.
NON_TRANSITION_CONSENT_ACTIONS: frozenset[str] = frozenset({"EXPORT_READ", *OWNER_RECEIPT_ACTIONS})


def requester_identity_metadata(metadata: Any) -> dict[str, Any]:
    """Return only the requester identity keys present in ``metadata``.

    Used by every follow-on ledger write so the identity travels with the row
    instead of being reconstructed from the raw principal id.
    """
    if not isinstance(metadata, dict):
        return {}
    return {
        key: metadata[key]
        for key in REQUESTER_IDENTITY_METADATA_KEYS
        if metadata.get(key) not in (None, "")
    }


def _marketplace_consent_center_enabled() -> bool:
    """Feature flag: union Information Marketplace access requests into the
    consent center so a seller approves/denies data-slice requests in the shared
    Consent Guardian instead of a redundant marketplace inbox.

    Defaults ON. The contributor only surfaces safe-summary metadata and the
    merge is wrapped in try/except, so a marketplace failure can never
    destabilize the consent surface. Set the env var to a falsey value
    ("0"/"false"/"off") to explicitly disable.
    """
    raw = os.getenv("MARKETPLACE_CONSENT_CENTER_ENABLED", "").strip().lower()
    if raw in {"0", "false", "no", "off"}:
        return False
    return True


def _one_location_consent_center_enabled() -> bool:
    """Feature flag: union One Location rows into the consent center.

    Defaults ON so location requests/approvals/active shares/history appear in
    the shared Access Manager (the canonical consent surface) instead of only
    the notification bell. The contributor is coordinate-free and the merge in
    ``_location_buckets`` is wrapped in try/except, so a location failure can
    never destabilize the consent surface. Set the env var to a falsey value
    ("0"/"false"/"off") to explicitly disable.
    See docs/roadmap/one-location-consent-center-integration-plan.md.
    """
    raw = os.getenv("ONE_LOCATION_CONSENT_CENTER_ENABLED", "").strip().lower()
    if raw in {"0", "false", "no", "off"}:
        return False
    return True


def _consent_summary_v2_enabled() -> bool:
    # Defaults ON: the v2 path fetches each surface's underlying data (Location
    # state, marketplace requests, ...) ONCE and derives all three counts
    # (pending/active/previous) from it, instead of the legacy path's
    # `asyncio.gather` over three `_get_surface_count` calls that each
    # independently re-run the exact same underlying fetches. For the
    # investor actor -- the default, and the common case -- that meant
    # `list_state()` alone (already ~18-21 SQL round trips) ran three times
    # per summary load instead of once, which was most of why this endpoint
    # was measured at ~77 queries and 37-47s+. The explicit opt-out below is
    # the rollback lever if something about the derived counts turns out to
    # disagree with the legacy scalar counts in a way this flip did not
    # anticipate.
    return str(os.getenv("CONSENT_CENTER_SUMMARY_V2_ENABLED") or "").strip().lower() not in {
        "0",
        "false",
        "no",
        "off",
    }


class ConsentCenterService:
    """Compose investor + RIA consent surfaces into one UI/MCP read model."""

    _PENDING_STATUSES = {"pending", "request_pending", "sent"}
    _ACTIVE_STATUSES = {"active"}

    def __init__(
        self,
        *,
        read_only: bool = False,
        require_complete: bool = False,
        hide_cleared_history: bool = False,
    ) -> None:
        self._read_only = read_only
        self._require_complete = require_complete
        # Only the owner's own Access screen hides what they cleared. Chat and
        # source reads keep the default and see the whole history.
        self._hide_cleared_history = hide_cleared_history
        self._cleared_at_task: asyncio.Task[datetime | None] | None = None
        self._consent_db = ConsentDBService()
        self._identity = ActorIdentityService()
        self._ria = RIAIAMService()
        self._owned_identifier_cache: dict[str, list[str]] = {}
        self._owned_identifier_inflight: dict[str, asyncio.Task[list[str]]] = {}
        self._summary_audit_rows_cache: dict[str, list[dict[str, Any]]] = {}
        self._summary_audit_rows_inflight: dict[str, asyncio.Task[list[dict[str, Any]]]] = {}
        self._drive_center = DriveSharingCenterContributor()
        from hushh_mcp.services.pkm_answer_center_contributor import PkmAnswerCenterContributor

        self._answer_center = PkmAnswerCenterContributor()
        self._location_center = None
        if require_complete or _one_location_consent_center_enabled():
            try:
                from hushh_mcp.services.one_location_center_contributor import (
                    OneLocationCenterContributor,
                )

                self._location_center = OneLocationCenterContributor(
                    read_only=read_only, require_complete=require_complete
                )
            except Exception as exc:  # never block the consent surface
                if require_complete:
                    raise
                logger.warning(
                    "consent_center.one_location_contributor_init_failed error=%s",
                    exc,
                )
                self._location_center = None
        self._marketplace_center = None
        if require_complete or _marketplace_consent_center_enabled():
            try:
                from hushh_mcp.services.marketplace_center_contributor import (
                    MarketplaceCenterContributor,
                )

                self._marketplace_center = (
                    MarketplaceCenterContributor(require_complete=True)
                    if require_complete
                    else MarketplaceCenterContributor()
                )
            except Exception as exc:  # never block the consent surface
                if require_complete:
                    raise
                logger.warning(
                    "consent_center.marketplace_contributor_init_failed error=%s",
                    exc,
                )
                self._marketplace_center = None

    async def _history_cleared_at(self, user_id: str) -> datetime | None:
        """The owner's clear mark, read once; None shows the whole history."""
        if not getattr(self, "_hide_cleared_history", False):
            return None

        async def load() -> datetime | None:
            try:
                return await asyncio.to_thread(load_cleared_at, user_id)
            except Exception as exc:  # never block the consent surface
                logger.warning(
                    "consent_center.history_mark_unavailable type=%s", type(exc).__name__
                )
                return None

        if self._cleared_at_task is None:
            self._cleared_at_task = asyncio.create_task(load())
        return await self._cleared_at_task

    async def _drive_counts(self, user_id: str) -> dict[str, int]:
        contributor = getattr(self, "_drive_center", None)
        result = (
            await contributor.counts(user_id, cleared_at=await self._history_cleared_at(user_id))
            if contributor
            else dict.fromkeys(DRIVE_BUCKETS, 0)
        )
        self._drive_schema_available = bool(result.get("schema_available", False))
        return result

    async def _drive_preview(self, user_id: str) -> dict[str, Any]:
        contributor = getattr(self, "_drive_center", None)
        if contributor:
            result = await contributor.preview(user_id)
            self._drive_schema_available = result["schema_available"]
            return cast(dict[str, Any], result)
        return {
            "buckets": {key: [] for key in DRIVE_BUCKETS},
            "counts": dict.fromkeys(DRIVE_BUCKETS, 0),
        }

    async def _paginate_with_drive(
        self, entries, *, user_id, surface, page, limit, query
    ) -> dict[str, Any]:
        contributor = getattr(self, "_drive_center", None)
        if not contributor:
            return self._paginate_entries(entries, page=page, limit=limit, query=query)
        existing = [item for item in entries if self._match_text(item, query or "")]
        start = (page - 1) * limit
        drive_offset = max(0, start - len(existing))
        # Only this window can overlap the global page, even if every existing
        # entry sorts before (or after) every Drive entry. Counts are not capped.
        projection = await contributor.page(
            user_id,
            bucket=DRIVE_SURFACES[surface],
            query=query or "",
            offset=drive_offset,
            limit=start + limit - drive_offset,
            cleared_at=await self._history_cleared_at(user_id),
        )
        self._drive_schema_available = projection["schema_available"]
        if getattr(self, "_require_complete", False) and not self._drive_schema_available:
            raise RuntimeError("consent_source_unavailable")
        merged = self._sort_display_entries([*existing, *projection["items"]])
        local_start = start - drive_offset
        total = len(existing) + projection["total"]
        return {
            "page": page,
            "limit": limit,
            "total": total,
            "has_more": start + limit < total,
            "items": merged[local_start : local_start + limit],
        }

    async def _marketplace_buckets_async(self, user_id: str) -> dict[str, list[dict[str, Any]]]:
        """Information Marketplace access-request entries grouped by consent
        bucket. Returns empty buckets when the flag is off or the contributor is
        unavailable, so the shared consent surface is never destabilized.

        Unlike the One Location contributor (sync db_client), the marketplace
        request service is natively async, so this is awaited directly.
        """
        empty = {
            "incoming_requests": [],
            "outgoing_requests": [],
            "active_grants": [],
            "history": [],
            "invites": [],
        }
        if not self._marketplace_center:
            return empty
        try:
            return await self._marketplace_center.collect(user_id)
        except Exception as exc:
            if getattr(self, "_require_complete", False):
                raise
            logger.warning(
                "consent_center.marketplace_collect_failed type=%s",
                type(exc).__name__,
            )
            return empty

    async def _extra_buckets_async(self, user_id: str) -> dict[str, list[dict[str, Any]]]:
        buckets = await self._load_extra_buckets(user_id)
        cleared_at = await self._history_cleared_at(user_id)
        return {**buckets, "history": drop_cleared_entries(buckets["history"], cleared_at)}

    async def _load_extra_buckets(self, user_id: str) -> dict[str, list[dict[str, Any]]]:
        contributor = getattr(self, "_answer_center", None)
        if contributor is None:
            return await self._marketplace_buckets_async(user_id)

        async def _load_answers() -> dict[str, list[dict[str, Any]]] | None:
            try:
                return await contributor.collect(user_id)
            except Exception as error:
                if getattr(self, "_require_complete", False):
                    raise
                logger.warning("answer_center.unavailable type=%s", type(error).__name__)
                return None

        marketplace, answers = await asyncio.gather(
            self._marketplace_buckets_async(user_id),
            _load_answers(),
        )
        if answers is None:
            return marketplace
        return {key: [*marketplace.get(key, []), *answers.get(key, [])] for key in marketplace}

    def _location_buckets(self, user_id: str) -> dict[str, list[dict[str, Any]]]:
        """Coordinate-free One Location entries grouped by consent bucket.

        Returns empty buckets when the feature flag is off or the contributor
        is unavailable, so the shared consent surface is never destabilized.
        """
        empty = {
            "incoming_requests": [],
            "outgoing_requests": [],
            "active_grants": [],
            "history": [],
            "invites": [],
        }
        if not self._location_center:
            return empty
        try:
            return self._location_center.collect(user_id)
        except Exception as exc:
            if getattr(self, "_require_complete", False):
                raise
            logger.warning(
                "consent_center.one_location_collect_failed user=%s error=%s",
                user_id,
                exc,
            )
            return empty

    async def _location_buckets_async(self, user_id: str) -> dict[str, list[dict[str, Any]]]:
        """Async wrapper for :meth:`_location_buckets`.

        The One Location contributor reads via the synchronous (blocking)
        db_client. Run it in a worker thread so it never stalls the asyncio
        event loop and serialises concurrent consent/vault/persona requests.
        """
        buckets = await run_in_threadpool(self._location_buckets, user_id)
        cleared_at = await self._history_cleared_at(user_id)
        return {**buckets, "history": drop_cleared_entries(buckets["history"], cleared_at)}

    async def _location_counts_async(self, user_id: str) -> dict[str, int]:
        if not getattr(self, "_location_center", None):
            return {"pending": 0, "active": 0, "previous": 0}
        # Keep the contributor's count authority, without loading the full picker.
        try:
            cleared_at = await self._history_cleared_at(user_id)
            return await run_in_threadpool(self._location_center.counts, user_id, cleared_at)
        except Exception as exc:
            if getattr(self, "_require_complete", False):
                raise
            logger.warning(
                "consent_center.one_location_counts_failed error_type=%s", type(exc).__name__
            )
            return {"pending": 0, "active": 0, "previous": 0}

    @staticmethod
    def _metadata(value: Any) -> dict[str, Any]:
        if isinstance(value, dict):
            return value
        return {}

    @staticmethod
    def _counterpart(agent_id: str | None, metadata: dict[str, Any]) -> tuple[str, str | None]:
        normalized_agent = str(agent_id or "").strip()
        if metadata.get("requester_actor_type") == "ria" or normalized_agent.startswith("ria:"):
            counterpart_id = metadata.get("requester_entity_id")
            if not counterpart_id and normalized_agent.startswith("ria:"):
                counterpart_id = normalized_agent.split(":", 1)[1] or None
            return "ria", counterpart_id
        if metadata.get("requester_actor_type") == "investor" or normalized_agent.startswith(
            "investor:"
        ):
            counterpart_id = metadata.get("requester_entity_id")
            if not counterpart_id and normalized_agent.startswith("investor:"):
                counterpart_id = normalized_agent.split(":", 1)[1] or None
            return "investor", counterpart_id
        if metadata.get("requester_actor_type") == "person" or normalized_agent.startswith(
            "one_person:"
        ):
            counterpart_id = metadata.get("requester_entity_id")
            if not counterpart_id and normalized_agent.startswith("one_person:"):
                counterpart_id = normalized_agent.split(":", 1)[1] or None
            return "person", counterpart_id
        if normalized_agent in {"self", ""}:
            return "self", None
        return "developer", normalized_agent or None

    @staticmethod
    def _developer_label(agent_id: str | None, metadata: dict[str, Any]) -> str:
        app_label = str(metadata.get("developer_app_display_name") or "").strip()
        if app_label:
            return app_label
        if metadata.get("requester_actor_type") == "ria":
            ria_label = str(
                metadata.get("requester_label") or metadata.get("requester_entity_id") or ""
            ).strip()
            if ria_label:
                return ria_label
        if metadata.get("requester_actor_type") == "investor":
            investor_label = str(
                metadata.get("requester_label") or metadata.get("requester_entity_id") or ""
            ).strip()
            if investor_label:
                return investor_label
        if metadata.get("requester_actor_type") == "person":
            person_label = str(
                metadata.get("requester_label") or metadata.get("requester_entity_id") or ""
            ).strip()
            if person_label:
                return person_label
        return str(agent_id or "").strip()

    @staticmethod
    def _map_action_to_status(action: str | None) -> str:
        normalized = str(action or "").strip().upper()
        mapping = {
            "REQUESTED": "request_pending",
            "CONSENT_GRANTED": "approved",
            "CONSENT_DENIED": "denied",
            "CANCELLED": "cancelled",
            "REVOKED": "revoked",
            "TIMEOUT": "expired",
            "EXPORT_READ": "opened",
        }
        return mapping.get(normalized, normalized.lower() or "unknown")

    @staticmethod
    def _map_next_action(status: str, kind: str) -> str:
        normalized = (status or "").strip().lower()
        if kind == "invite":
            if normalized == "sent":
                return "await_acceptance"
            if normalized == "accepted":
                return "review_request"
            if normalized == "expired":
                return "reinvite"
            return "none"
        if normalized == "pending":
            return "review_request"
        if normalized == "request_pending":
            return "await_decision"
        if normalized == "approved":
            return "open_workspace"
        if normalized in {"revoked", "expired", "denied", "cancelled"}:
            return "re_request"
        if normalized == "active":
            return "revoke"
        return "none"

    @staticmethod
    def _developer_email(metadata: dict[str, Any]) -> str | None:
        for key in (
            "developer_contact_email",
            "contact_email",
            "owner_email",
            "requester_email",
        ):
            value = str(metadata.get(key) or "").strip()
            if value:
                return value
        return None

    @staticmethod
    def _relationship_state(metadata: dict[str, Any], *, counterpart_type: str) -> str | None:
        if counterpart_type != "ria":
            return None
        for key in ("relationship_state", "ria_relationship_state", "invite_status"):
            value = str(metadata.get(key) or "").strip()
            if value:
                return value
        return None

    @staticmethod
    def _match_text(entry: dict[str, Any], query: str) -> bool:
        needle = query.strip().lower()
        if not needle:
            return True
        haystacks = [
            entry.get("counterpart_label"),
            entry.get("counterpart_email"),
            entry.get("counterpart_secondary_label"),
            entry.get("identifier_label"),
            entry.get("scope"),
            entry.get("scope_description"),
            entry.get("reason"),
            entry.get("status"),
            entry.get("action"),
            entry.get("request_id"),
        ]
        for trail in list(entry.get("consent_trails") or []):
            if not isinstance(trail, dict):
                continue
            haystacks.extend(
                [
                    trail.get("scope"),
                    trail.get("scope_description"),
                    trail.get("status"),
                    trail.get("action"),
                    trail.get("latest_request_id"),
                ]
            )
            for event in list(trail.get("events") or []):
                if not isinstance(event, dict):
                    continue
                haystacks.extend(
                    [
                        event.get("scope"),
                        event.get("scope_description"),
                        event.get("status"),
                        event.get("action"),
                        event.get("request_id"),
                    ]
                )
        for item in list(entry.get("bundle_items") or []):
            if isinstance(item, dict):
                haystacks.extend((item.get("label"), item.get("status")))
        return any(needle in str(value or "").lower() for value in haystacks)

    async def _resolve_owned_user_identifiers(self, normalized_user_id: str) -> list[str]:
        try:
            if getattr(self, "_read_only", False) or getattr(self, "_require_complete", False):
                try:
                    identifiers = await self._identity.list_account_identifiers(
                        normalized_user_id, refresh=False
                    )
                except TypeError:
                    identifiers = await self._identity.list_account_identifiers(normalized_user_id)
            else:
                identifiers = await self._identity.list_account_identifiers(normalized_user_id)
        except Exception as exc:
            if getattr(self, "_require_complete", False):
                raise
            logger.debug(
                "consent_center.identifier_expansion_skipped user_id=%s error=%s",
                normalized_user_id,
                exc,
            )
            identifiers = []
        return identifiers or [normalized_user_id]

    async def _owned_user_identifiers(self, user_id: str) -> list[str]:
        normalized_user_id = str(user_id or "").strip()
        if normalized_user_id in self._owned_identifier_cache:
            return self._owned_identifier_cache[normalized_user_id]
        inflight = self._owned_identifier_inflight.get(normalized_user_id)
        if inflight is None:
            inflight = asyncio.create_task(self._resolve_owned_user_identifiers(normalized_user_id))
            self._owned_identifier_inflight[normalized_user_id] = inflight
        try:
            resolved = await asyncio.shield(inflight)
            self._owned_identifier_cache[normalized_user_id] = resolved
            return resolved
        finally:
            if (
                inflight.done()
                and self._owned_identifier_inflight.get(normalized_user_id) is inflight
            ):
                self._owned_identifier_inflight.pop(normalized_user_id, None)

    @staticmethod
    def _identifier_filter_kwargs(user_id: str, identifiers: list[str]) -> dict[str, list[str]]:
        normalized_user_id = str(user_id or "").strip()
        normalized_identifiers = [
            str(item or "").strip() for item in identifiers if str(item or "").strip()
        ]
        if set(normalized_identifiers) <= {normalized_user_id}:
            return {}
        return {"user_ids": normalized_identifiers}

    @staticmethod
    def _person_user_ids(public_refs: list[str]) -> dict[str, str]:
        """Resolve public profile references without exposing account IDs in entries."""
        normalized_refs: set[str] = set()
        for value in public_refs:
            try:
                normalized_refs.add(str(UUID(value)))
            except (ValueError, AttributeError, TypeError):
                continue
        if not normalized_refs:
            return {}
        rows = (
            get_db()
            .execute_raw(
                """
            SELECT public_person_ref, user_id
            FROM actor_profiles
            WHERE public_person_ref = ANY(CAST(:person_refs AS UUID[]))
              AND public_profile_status = 'active'
            """,
                {"person_refs": sorted(normalized_refs)},
            )
            .data
            or []
        )
        return {
            str(row["public_person_ref"]): str(row["user_id"])
            for row in rows
            if row.get("public_person_ref") and row.get("user_id")
        }

    async def _hydrate_entry_identities(
        self, entries: list[dict[str, Any]]
    ) -> list[dict[str, Any]]:
        person_refs = [
            str(entry.get("counterpart_id") or "").strip()
            for entry in entries
            if entry.get("counterpart_type") == "person" and entry.get("counterpart_id")
        ]
        person_user_ids: dict[str, str] = {}
        if person_refs:
            try:
                person_user_ids = await run_in_threadpool(self._person_user_ids, person_refs)
            except Exception as exc:
                logger.warning(
                    "consent_center.person_identity_lookup_failed error=%s", type(exc).__name__
                )
        identity_ids = [
            str(entry.get("counterpart_id") or "").strip()
            for entry in entries
            if str(entry.get("counterpart_type") or "").strip() in {"investor", "ria", "self"}
            and str(entry.get("counterpart_id") or "").strip()
        ]
        identity_ids.extend(person_user_ids.values())
        use_read_only_get_many = (
            getattr(self, "_read_only", False) or getattr(self, "_require_complete", False)
        ) and callable(getattr(self._identity, "get_many", None))
        identities = (
            await self._identity.get_many(identity_ids)
            if use_read_only_get_many
            else await self._identity.ensure_many(identity_ids)
        )

        hydrated: list[dict[str, Any]] = []
        for entry in entries:
            item = dict(entry)
            counterpart_id = str(item.get("counterpart_id") or "").strip() or None
            counterpart_type = str(item.get("counterpart_type") or "").strip() or "developer"
            metadata = self._metadata(item.get("metadata"))
            if counterpart_type == "person":
                try:
                    person_ref = str(UUID(counterpart_id)) if counterpart_id else ""
                except (ValueError, AttributeError, TypeError):
                    person_ref = ""
                identity = identities.get(person_user_ids.get(person_ref, ""))
                # A removed photo, inactive profile, or failed lookup must not
                # keep serving the request-time image snapshot.
                item["counterpart_image_url"] = None
            else:
                identity = identities.get(counterpart_id or "")

            counterpart_label = str(item.get("counterpart_label") or "").strip() or None
            counterpart_secondary_label = (
                str(item.get("counterpart_secondary_label") or "").strip() or None
            )
            counterpart_email = str(item.get("counterpart_email") or "").strip().lower() or None

            if counterpart_type in {"investor", "ria", "person", "self"} and identity:
                identity_label = str(identity.get("display_name") or "").strip() or None
                identity_email = str(identity.get("email") or "").strip().lower() or None
                # Connect and Location read the current identity photo. A
                # request-time image can be absent or stale after a profile
                # change, so person entries use that same current value.
                item["counterpart_image_url"] = str(identity.get("photo_url") or "").strip() or None
                if identity_label and (
                    not counterpart_label or counterpart_label == counterpart_id
                ):
                    counterpart_label = identity_label
                if identity_email and not counterpart_email:
                    counterpart_email = identity_email
                if identity_email and not counterpart_secondary_label:
                    counterpart_secondary_label = identity_email

            if counterpart_type == "developer":
                counterpart_email = counterpart_email or self._developer_email(metadata)
                counterpart_secondary_label = counterpart_secondary_label or counterpart_email
            elif counterpart_type == "ria":
                counterpart_secondary_label = (
                    counterpart_secondary_label
                    or counterpart_email
                    or str(metadata.get("requester_role_label") or "").strip()
                    or "Registered investment advisor"
                )
            elif counterpart_type == "investor":
                counterpart_secondary_label = (
                    counterpart_secondary_label
                    or counterpart_email
                    or str(metadata.get("subject_headline") or "").strip()
                    or None
                )
            elif counterpart_type == "self":
                counterpart_secondary_label = counterpart_secondary_label or counterpart_email

            item["counterpart_label"] = counterpart_label or counterpart_id or "Requester"
            item["counterpart_email"] = counterpart_email
            item["counterpart_secondary_label"] = counterpart_secondary_label
            item["technical_identity"] = {"user_id": counterpart_id} if counterpart_id else None
            item["relationship_state"] = item.get("relationship_state") or self._relationship_state(
                metadata,
                counterpart_type=counterpart_type,
            )
            hydrated.append(item)
        return hydrated

    @staticmethod
    def _entries_for_surface(
        center: dict[str, Any],
        *,
        actor: str,
        surface: str,
    ) -> list[dict[str, Any]]:
        if surface == "active":
            return [
                entry
                for entry in list(center.get("active_grants") or [])
                if ConsentCenterService._status(entry.get("status"))
                in ConsentCenterService._ACTIVE_STATUSES
            ]

        if surface == "pending":
            sources = (
                [
                    *(center.get("outgoing_requests") or []),
                    *(center.get("invites") or []),
                ]
                if actor == "ria"
                else list(center.get("incoming_requests") or [])
            )
            return [
                entry
                for entry in sources
                if ConsentCenterService._status(entry.get("status"))
                in ConsentCenterService._PENDING_STATUSES
            ]

        sources = list(center.get("history") or [])
        if actor == "ria":
            sources.extend(center.get("outgoing_requests") or [])
            sources.extend(center.get("invites") or [])
        return [
            entry
            for entry in sources
            if ConsentCenterService._status(entry.get("status"))
            not in (ConsentCenterService._PENDING_STATUSES | ConsentCenterService._ACTIVE_STATUSES)
        ]

    @staticmethod
    def _status(value: Any) -> str:
        return str(value or "").strip().lower()

    @staticmethod
    def _sort_entries(entries: list[dict[str, Any]]) -> list[dict[str, Any]]:
        def _timestamp(entry: dict[str, Any]) -> int:
            value = entry.get("issued_at") or entry.get("expires_at")
            if isinstance(value, (int, float)):
                return int(value)
            try:
                return int(value)
            except (TypeError, ValueError):
                return 0

        return sorted(entries, key=_timestamp, reverse=True)

    @classmethod
    def _sort_display_entries(cls, entries: list[dict[str, Any]]) -> list[dict[str, Any]]:
        # Tie-breaking only AFTER domain chain reduction. Changing the stable
        # event order before reduction can change the selected lifecycle state.
        return cls._sort_entries(
            sorted(entries, key=lambda item: str(item.get("id") or ""), reverse=True)
        )

    @staticmethod
    def _is_connection_entry(entry: dict[str, Any], *, actor: str) -> bool:
        # A social connection is only the explicit proposal envelope. Generic
        # consent rows and historical advisor relationship metadata are never
        # silently reclassified as a connection review.
        del actor
        return str(entry.get("kind") or "") == "connection_request"

    @classmethod
    def _filter_mode_entries(
        cls,
        entries: list[dict[str, Any]],
        *,
        actor: str,
        mode: str,
    ) -> list[dict[str, Any]]:
        if mode == "connections":
            return [entry for entry in entries if cls._is_connection_entry(entry, actor=actor)]
        return [entry for entry in entries if not cls._is_connection_entry(entry, actor=actor)]

    @classmethod
    def _connection_surface_for_status(cls, status: str) -> str:
        normalized = str(status or "").strip().lower()
        if normalized == "pending":
            return "pending"
        if normalized == "accepted":
            return "active"
        return "previous"

    @staticmethod
    def _connection_scope_description(scope: str | None) -> str | None:
        normalized = str(scope or "").strip()
        return get_scope_description(normalized) if normalized else None

    @staticmethod
    def _normalize_connection_request(
        item: dict[str, Any],
        *,
        viewer_user_id: str,
    ) -> dict[str, Any]:
        status = str(item.get("status") or "pending").strip().lower()
        requester_user_id = str(item.get("requesterUserId") or "")
        direction = "outgoing" if requester_user_id == viewer_user_id else "incoming"
        action = "REQUESTED" if status == "pending" else status.upper()
        return {
            "id": str(item.get("id") or ""),
            "request_id": str(item.get("id") or ""),
            "kind": "connection_request",
            "status": status,
            "action": action,
            "counterpart_type": "self",
            "counterpart_id": item.get("counterpartUserId"),
            "counterpart_label": item.get("counterpartDisplayName") or "Someone",
            "relationship_state": status,
            "allowed_next_action": (
                "review_request"
                if status == "pending" and direction == "incoming"
                else "await_decision"
                if status == "pending"
                else "connected"
                if status == "accepted"
                else "none"
            ),
            "issued_at": item.get("createdAt"),
            "reason": item.get("message") or "wants to connect with you",
            # Presentation-only proposals contain opaque handles and safe
            # labels. Capabilities, information, and PKM remain server-side.
            "metadata": {
                "connection_direction": direction,
                "scope_proposals": list(item.get("scopes") or []),
            },
        }

    async def _load_connection_entries_for_actor(
        self, user_id: str, *, actor: str
    ) -> list[dict[str, Any]]:
        del actor
        try:
            incoming, outgoing = await asyncio.gather(
                run_in_threadpool(
                    ConnectionsService().list_requests,
                    user_id,
                    direction="incoming",
                    include_resolved=True,
                ),
                run_in_threadpool(
                    ConnectionsService().list_requests,
                    user_id,
                    direction="outgoing",
                    include_resolved=True,
                ),
            )
        except Exception as exc:  # never block the consent surface
            logger.warning(
                "consent_center.connection_entries_failed user=%s error=%s", user_id, exc
            )
            return []
        return [
            self._normalize_connection_request(item, viewer_user_id=user_id)
            for item in [*(incoming or []), *(outgoing or [])]
        ]

    @staticmethod
    def _paginate_entries(
        entries: list[dict[str, Any]],
        *,
        page: int,
        limit: int,
        query: str | None = None,
    ) -> dict[str, Any]:
        safe_limit = max(1, min(limit, 100))
        safe_page = max(1, page)
        filtered = [
            entry
            for entry in ConsentCenterService._sort_entries(entries)
            if ConsentCenterService._match_text(entry, query or "")
        ]
        start = (safe_page - 1) * safe_limit
        end = start + safe_limit
        return {
            "page": safe_page,
            "limit": safe_limit,
            "total": len(filtered),
            "has_more": end < len(filtered),
            "items": filtered[start:end],
        }

    @staticmethod
    def _person_request_label(scope: Any, metadata: dict[str, Any], stored: Any) -> str | None:
        """The one human name for a person-to-person request's scope, or None.

        Person requests (``request_source == "one_person_profile"``) name their
        scope with ``human_scope_label`` everywhere else (the request card,
        ``progress.fields[].label``, the Feed's ``requested_labels``); the owner's
        lists used the raw stored text or nothing, so one request read "Food
        preferences" in chat and "Food preferences kind" on the owner's row.
        """
        if metadata.get("request_source") != "one_person_profile":
            return None
        return human_scope_label(
            str(scope or ""), str(metadata.get("human_label") or stored or "") or None
        )

    @staticmethod
    def _join_labels(labels: list[str]) -> str:
        if len(labels) <= 1:
            return labels[0] if labels else "Information"
        return f"{', '.join(labels[:-1])} and {labels[-1]}"

    @classmethod
    def _annotate_person_bundles(cls, entries: list[dict[str, Any]]) -> list[dict[str, Any]]:
        """Give every field of one person request its ``bundle_id`` and the bundle's labels.

        The Active list keeps one row per field (each is its own grant and is
        revoked on its own), but a single request must read as one thing. Each
        entry gains ``bundle_id``, ``bundle_labels`` (distinct human labels, in
        order) and ``bundle_label`` ("Food preferences and Dietary constraints"),
        so a client can group by ``bundle_id``. Other entries are unchanged.
        """
        labels_by_bundle: dict[str, list[str]] = {}
        for entry in entries:
            metadata = cls._metadata(entry.get("metadata"))
            bundle_id = str(metadata.get("bundle_id") or "").strip()
            label = entry.get("scope_description")
            if not bundle_id or metadata.get("request_source") != "one_person_profile":
                continue
            labels = labels_by_bundle.setdefault(bundle_id, [])
            if isinstance(label, str) and label and label not in labels:
                labels.append(label)
        for entry in entries:
            metadata = cls._metadata(entry.get("metadata"))
            bundle_id = str(metadata.get("bundle_id") or "").strip()
            if bundle_id not in labels_by_bundle:
                continue
            labels = labels_by_bundle[bundle_id]
            entry["bundle_id"] = bundle_id
            entry["bundle_labels"] = list(labels)
            entry["bundle_label"] = cls._join_labels(labels)
        return entries

    def _normalize_pending(self, item: dict[str, Any]) -> dict[str, Any]:
        agent_id = str(item.get("developer") or "")
        metadata = self._metadata(item.get("metadata"))
        counterpart_type, counterpart_id = self._counterpart(agent_id, metadata)
        status = "pending"
        existing_granted_scopes = item.get("existingGrantedScopes")
        if not isinstance(existing_granted_scopes, list):
            existing_granted_scopes = metadata.get("existing_granted_scopes")
        if not isinstance(existing_granted_scopes, list):
            existing_granted_scopes = []
        return {
            "id": str(item.get("id") or ""),
            "kind": "incoming_request",
            "status": status,
            "action": "REQUESTED",
            "scope": item.get("scope"),
            "scope_description": item.get("scopeDescription"),
            "counterpart_type": counterpart_type,
            "counterpart_id": counterpart_id,
            "counterpart_label": self._developer_label(agent_id, metadata),
            "counterpart_image_url": item.get("requesterImageUrl")
            or metadata.get("requester_image_url"),
            "counterpart_website_url": item.get("requesterWebsiteUrl")
            or metadata.get("requester_website_url"),
            "request_id": item.get("id"),
            "invite_id": None,
            "relationship_state": self._relationship_state(
                metadata,
                counterpart_type=counterpart_type,
            ),
            "allowed_next_action": self._map_next_action(status, "incoming_request"),
            "issued_at": item.get("requestedAt"),
            "expires_at": item.get("pollTimeoutAt"),
            "approval_timeout_at": item.get("approvalTimeoutAt") or item.get("pollTimeoutAt"),
            "request_url": item.get("requestUrl"),
            "reason": item.get("reason") or metadata.get("reason"),
            "counterpart_email": self._developer_email(metadata)
            if counterpart_type == "developer"
            else None,
            "counterpart_secondary_label": None,
            "technical_identity": {"user_id": counterpart_id} if counterpart_id else None,
            "is_scope_upgrade": bool(
                item.get("isScopeUpgrade") or metadata.get("is_scope_upgrade")
            ),
            "existing_granted_scopes": existing_granted_scopes,
            "additional_access_summary": item.get("additionalAccessSummary")
            or metadata.get("additional_access_summary"),
            "metadata": {
                **metadata,
                "expiry_hours": item.get("expiryHours"),
                "approval_timeout_minutes": item.get("approvalTimeoutMinutes"),
            },
        }

    async def _present_pending_bundles(
        self, user_id: str, entries: list[dict[str, Any]]
    ) -> list[dict[str, Any]]:
        """One owner-facing review per person request; ledger state stays per item."""
        bundled: dict[str, list[dict[str, Any]]] = {}
        ordinary: list[dict[str, Any]] = []
        for entry in entries:
            metadata = self._metadata(entry.get("metadata"))
            bundle_id = str(metadata.get("bundle_id") or "").strip()
            if (
                entry.get("kind") == "incoming_request"
                and metadata.get("request_source") == "one_person_profile"
                and bundle_id
            ):
                bundled.setdefault(bundle_id, []).append(entry)
            else:
                ordinary.append(entry)
        ordinary = self._collapse_consent_chains(ordinary)
        if not bundled:
            return ordinary

        def load_items() -> list[dict[str, Any]]:
            return [
                dict(row)
                for row in (
                    get_db()
                    .execute_raw(
                        """SELECT bundle.bundle_id, bundle.requester_principal,
                                  item.request_id, item.scope, item.label
                           FROM one_information_request_bundles bundle
                           JOIN one_information_request_items item
                             ON item.bundle_id = bundle.bundle_id
                           WHERE bundle.subject_user_id = :owner
                             AND bundle.bundle_id::TEXT IN (
                               SELECT value FROM jsonb_array_elements_text(
                                 CAST(:bundle_ids AS JSONB)))
                           ORDER BY bundle.created_at DESC, item.created_at, item.request_id""",
                        {"owner": user_id, "bundle_ids": json.dumps(list(bundled))},
                    )
                    .data
                    or []
                )
            ]

        rows = await asyncio.to_thread(load_items)
        rows_by_bundle: dict[str, list[dict[str, Any]]] = {}
        for row in rows:
            rows_by_bundle.setdefault(str(row["bundle_id"]), []).append(row)
        request_ids = [str(row["request_id"]) for row in rows]
        status_loader = getattr(self._consent_db, "get_request_statuses", None)
        if callable(status_loader):
            summary_rows = await self._summary_audit_rows_if_available(user_id)
            if (
                summary_rows is not None
                and isinstance(ConsentDBService, type)
                and isinstance(self._consent_db, ConsentDBService)
                and getattr(status_loader, "__func__", None)
                is ConsentDBService.get_request_statuses
            ):
                statuses = await status_loader(user_id, request_ids, prefetched_rows=summary_rows)
            else:
                statuses = await status_loader(user_id, request_ids)
        else:
            statuses = {
                request_id: await self._consent_db.get_request_status(user_id, request_id)
                for request_id in request_ids
            }
        now_ms = int(time.time() * 1000)
        groups: list[dict[str, Any]] = []
        for bundle_id, pending_entries in bundled.items():
            source_rows = rows_by_bundle.get(bundle_id, [])
            # An absent correlation record cannot prove bundle membership.
            if not source_rows:
                ordinary.extend(pending_entries)
                continue
            pending_by_id = {str(entry.get("request_id") or ""): entry for entry in pending_entries}
            head = pending_entries[0]
            expected = int(self._metadata(head.get("metadata")).get("bundle_scope_count") or 0)
            complete = expected > 0 and len(source_rows) == expected
            projected_items: list[dict[str, Any]] = []
            for row in source_rows:
                request_id = str(row["request_id"])
                status = statuses.get(request_id) or {}
                metadata = self._metadata(status.get("metadata"))
                valid = (
                    str(status.get("user_id") or user_id) == user_id
                    and str(status.get("agent_id") or "") == str(row["requester_principal"])
                    and str(status.get("scope") or "") == str(row["scope"])
                    and str(metadata.get("bundle_id") or "") == bundle_id
                )
                action = str(status.get("action") or "") if valid else ""
                expires_at = status.get("expires_at") or status.get("poll_timeout_at")
                expired = bool(
                    expires_at is not None
                    and int(expires_at) <= now_ms
                    and action in {"REQUESTED", "CONSENT_GRANTED"}
                )
                state = (
                    "expired"
                    if expired
                    else {
                        "REQUESTED": "pending",
                        "CONSENT_GRANTED": "granted",
                        "CONSENT_DENIED": "denied",
                        "CANCELLED": "cancelled",
                        "REVOKED": "revoked",
                        "TIMEOUT": "expired",
                    }.get(action, "unavailable")
                )
                projected_items.append(
                    {
                        "request_id": request_id,
                        "label": human_scope_label(
                            str(row.get("scope") or ""), str(row.get("label") or "") or None
                        ),
                        "status": state,
                        "entry": None,
                    }
                )
            complete = complete and all(item["status"] != "unavailable" for item in projected_items)
            if complete:
                for item in projected_items:
                    if item["status"] == "pending":
                        item["entry"] = pending_by_id.get(item["request_id"])
            groups.append(
                {
                    **head,
                    "id": f"bundle:{bundle_id}",
                    "action": None,
                    "request_id": None,
                    "request_url": None,
                    "scope": None,
                    "scope_description": f"{expected or len(source_rows)} information items",
                    "status": "pending" if complete else "preparing",
                    "allowed_next_action": None,
                    "metadata": {
                        "bundle_id": bundle_id,
                        "bundle_scope_count": expected,
                        "request_source": "one_person_profile",
                    },
                    "bundle_id": bundle_id,
                    "bundle_complete": complete,
                    "bundle_items": projected_items,
                }
            )
        return self._sort_entries([*ordinary, *groups])

    def _normalize_active(self, item: dict[str, Any]) -> dict[str, Any]:
        agent_id = str(item.get("developer") or item.get("agent_id") or "")
        metadata = self._metadata(item.get("metadata"))
        counterpart_type, counterpart_id = self._counterpart(agent_id, metadata)
        status = "active"
        source_id = item.get("token_id") or item.get("id") or ""
        if getattr(self, "_require_complete", False):
            if item.get("source_record_id") is None:
                raise RuntimeError("consent_source_record_id_unavailable")
            source_id = f"consent_grant:{item['source_record_id']}"
        return {
            "id": str(source_id),
            "kind": "active_grant",
            "status": status,
            "action": "CONSENT_GRANTED",
            "scope": item.get("scope"),
            "scope_description": self._person_request_label(
                item.get("scope"), metadata, item.get("scope_description")
            ),
            "counterpart_type": counterpart_type,
            "counterpart_id": counterpart_id,
            "counterpart_label": self._developer_label(agent_id, metadata),
            "counterpart_image_url": metadata.get("requester_image_url"),
            "counterpart_website_url": metadata.get("requester_website_url"),
            "request_id": item.get("request_id"),
            "invite_id": None,
            "relationship_state": self._relationship_state(
                metadata,
                counterpart_type=counterpart_type,
            ),
            "allowed_next_action": self._map_next_action(status, "active_grant"),
            "issued_at": item.get("issued_at"),
            "expires_at": item.get("expires_at"),
            "request_url": metadata.get("request_url"),
            "reason": metadata.get("reason"),
            "counterpart_email": self._developer_email(metadata)
            if counterpart_type == "developer"
            else None,
            "counterpart_secondary_label": None,
            "technical_identity": {"user_id": counterpart_id} if counterpart_id else None,
            "is_scope_upgrade": bool(metadata.get("is_scope_upgrade")),
            "existing_granted_scopes": metadata.get("existing_granted_scopes"),
            "additional_access_summary": metadata.get("additional_access_summary"),
            "metadata": metadata or None,
        }

    def _normalize_history(self, item: dict[str, Any]) -> dict[str, Any]:
        metadata = self._metadata(item.get("metadata"))
        agent_id = str(item.get("agent_id") or "")
        counterpart_type, counterpart_id = self._counterpart(agent_id, metadata)
        status = self._map_action_to_status(item.get("action"))
        return {
            "id": str(item.get("id") or item.get("request_id") or ""),
            "kind": "history",
            "status": status,
            "action": item.get("action"),
            "scope": item.get("scope"),
            "scope_description": self._person_request_label(
                item.get("scope"), metadata, item.get("scope_description")
            )
            or item.get("scope_description"),
            "counterpart_type": counterpart_type,
            "counterpart_id": counterpart_id,
            "counterpart_label": self._developer_label(agent_id, metadata),
            "counterpart_image_url": metadata.get("requester_image_url"),
            "counterpart_website_url": metadata.get("requester_website_url"),
            "request_id": item.get("request_id"),
            "invite_id": metadata.get("invite_id"),
            "relationship_state": self._relationship_state(
                metadata,
                counterpart_type=counterpart_type,
            ),
            "allowed_next_action": self._map_next_action(status, "history"),
            # A receipt can reach the ledger long after what it records.
            "issued_at": metadata.get("occurred_at_ms")
            if metadata.get("audit_kind") == OWNER_RECEIPT_KIND
            else item.get("issued_at"),
            "expires_at": item.get("expires_at"),
            "request_url": metadata.get("request_url"),
            "reason": metadata.get("reason"),
            "counterpart_email": self._developer_email(metadata)
            if counterpart_type == "developer"
            else None,
            "counterpart_secondary_label": None,
            "technical_identity": {"user_id": counterpart_id} if counterpart_id else None,
            "is_scope_upgrade": bool(metadata.get("is_scope_upgrade")),
            "existing_granted_scopes": metadata.get("existing_granted_scopes"),
            "additional_access_summary": metadata.get("additional_access_summary"),
            "metadata": metadata or None,
        }

    @staticmethod
    def _issued_at_ms(value: Any) -> int:
        if isinstance(value, (int, float)):
            return int(value)
        try:
            return int(value)
        except (TypeError, ValueError):
            return 0

    def _group_by_requestor(self, entries: list[dict[str, Any]]) -> list[dict[str, Any]]:
        groups: dict[str, dict[str, Any]] = {}

        for entry in entries:
            counterpart_type = str(entry.get("counterpart_type") or "developer")
            counterpart_id = entry.get("counterpart_id")
            counterpart_label = str(entry.get("counterpart_label") or counterpart_id or "Requester")
            key = f"{counterpart_type}:{counterpart_id or counterpart_label}"
            group = groups.setdefault(
                key,
                {
                    "id": key,
                    "counterpart_type": counterpart_type,
                    "counterpart_id": counterpart_id,
                    "counterpart_label": counterpart_label,
                    "latest_request_at": entry.get("issued_at"),
                    "status": entry.get("status"),
                    "request_count": 0,
                    "scopes": [],
                    "entries": [],
                },
            )
            group["request_count"] += 1
            group["entries"].append(entry)
            if self._issued_at_ms(entry.get("issued_at")) >= self._issued_at_ms(
                group.get("latest_request_at")
            ):
                group["latest_request_at"] = entry.get("issued_at")
            scope_label = entry.get("scope_description") or entry.get("scope")
            if scope_label and scope_label not in group["scopes"]:
                group["scopes"].append(scope_label)

        grouped = list(groups.values())
        for group in grouped:
            # A trailing EXPORT_READ must not headline the person's group as
            # "opened"; the newest state-changing row is the group's face.
            group["status"] = self._latest_state_entry(self._sort_entries(group["entries"])).get(
                "status"
            )
        grouped.sort(
            key=lambda item: self._issued_at_ms(item.get("latest_request_at")),
            reverse=True,
        )
        return grouped

    @staticmethod
    def _chain_scope(entry: dict[str, Any]) -> str:
        metadata = ConsentCenterService._metadata(entry.get("metadata"))
        scope = str(entry.get("scope") or "").strip()
        template = str(metadata.get("scope_template_id") or "").strip()
        return scope or template

    @staticmethod
    def _chain_subject(entry: dict[str, Any]) -> str:
        metadata = ConsentCenterService._metadata(entry.get("metadata"))
        for key in (
            "subject_user_id",
            "subjectUserId",
            "user_id",
            "investor_user_id",
            "target_investor_user_id",
        ):
            value = str(metadata.get(key) or entry.get(key) or "").strip()
            if value:
                return value
        return "current_user"

    @staticmethod
    def _chain_account_suffix(entry: dict[str, Any]) -> str:
        metadata = ConsentCenterService._metadata(entry.get("metadata"))
        values: list[str] = []
        for key in (
            "account_id",
            "account_ids",
            "ria_profile_id",
        ):
            raw = metadata.get(key)
            if isinstance(raw, list):
                values.extend(str(item).strip() for item in raw if str(item).strip())
            elif str(raw or "").strip():
                values.append(str(raw).strip())
        return ",".join(sorted(set(values)))

    @staticmethod
    def _chain_lifecycle_suffix(entry: dict[str, Any]) -> str:
        metadata = ConsentCenterService._metadata(entry.get("metadata"))
        for key in (
            "consent_lifecycle_id",
            "lifecycle_id",
            "scope_chain_id",
        ):
            raw = str(metadata.get(key) or "").strip()
            if raw:
                return raw
        return str(entry.get("request_id") or entry.get("id") or "").strip()

    @classmethod
    def _chain_key(cls, entry: dict[str, Any], *, include_lifecycle: bool = False) -> str:
        counterpart_type = str(entry.get("counterpart_type") or "developer").strip()
        counterpart_id = str(
            entry.get("counterpart_id")
            or entry.get("counterpart_email")
            or entry.get("counterpart_label")
            or "unknown"
        ).strip()
        parts = [
            counterpart_type,
            counterpart_id,
            cls._chain_subject(entry),
            cls._chain_scope(entry)
            or str(entry.get("request_id") or entry.get("id") or "unspecified"),
            cls._chain_lifecycle_suffix(entry) if include_lifecycle else "",
            cls._chain_account_suffix(entry),
        ]
        return "|".join(part.lower() for part in parts if part)

    @classmethod
    def _history_identifier_key(cls, entry: dict[str, Any]) -> str:
        counterpart_type = str(entry.get("counterpart_type") or "developer").strip()
        counterpart_id = str(
            entry.get("counterpart_id")
            or entry.get("counterpart_email")
            or entry.get("counterpart_label")
            or "unknown"
        ).strip()
        parts = [counterpart_type, counterpart_id, cls._chain_subject(entry)]
        if cls._metadata(entry.get("metadata")).get("audit_kind") == OWNER_RECEIPT_KIND:
            # Their own row, not mixed with the agent's blocked access.
            parts.append(OWNER_RECEIPT_KIND)
        return "|".join(part.lower() for part in parts if part)

    @staticmethod
    def _latest_state_entry(sorted_entries: list[dict[str, Any]]) -> dict[str, Any]:
        """The newest entry that changed state, given entries sorted newest-first.

        A trailing EXPORT_READ (the requester opened a live grant) must not
        headline the group: its status is "opened", not the grant's, and its
        metadata may be thinner than the decision row's. Falls back to the
        newest entry when nothing else exists.
        """
        for entry in sorted_entries:
            action = str(entry.get("action") or "").strip().upper()
            if action not in NON_TRANSITION_CONSENT_ACTIONS:
                return entry
        return sorted_entries[0]

    @classmethod
    def _group_history_identifier_trails(
        cls, entries: list[dict[str, Any]]
    ) -> list[dict[str, Any]]:
        identifier_groups: dict[str, list[dict[str, Any]]] = {}
        for entry in entries:
            identifier_groups.setdefault(cls._history_identifier_key(entry), []).append(entry)

        grouped_rows: list[dict[str, Any]] = []
        for identifier_key, identifier_entries in identifier_groups.items():
            sorted_identifier_entries = cls._sort_entries(identifier_entries)
            primary = dict(cls._latest_state_entry(sorted_identifier_entries))
            trail_groups: dict[str, list[dict[str, Any]]] = {}
            for entry in sorted_identifier_entries:
                trail_groups.setdefault(
                    cls._chain_key(entry, include_lifecycle=True),
                    [],
                ).append(entry)

            trails: list[dict[str, Any]] = []
            for trail_key, trail_entries in trail_groups.items():
                sorted_trail_entries = cls._sort_entries(trail_entries)
                latest = cls._latest_state_entry(sorted_trail_entries)
                request_ids = [
                    str(entry.get("request_id") or entry.get("id") or "").strip()
                    for entry in sorted_trail_entries
                    if str(entry.get("request_id") or entry.get("id") or "").strip()
                ]
                unique_request_ids = list(dict.fromkeys(request_ids))
                events = [
                    {
                        "id": entry.get("id"),
                        "request_id": entry.get("request_id"),
                        "status": entry.get("status"),
                        "action": entry.get("action"),
                        "issued_at": entry.get("issued_at"),
                        "expires_at": entry.get("expires_at"),
                        "scope": entry.get("scope"),
                        "scope_description": entry.get("scope_description"),
                    }
                    for entry in sorted_trail_entries
                ]
                trails.append(
                    {
                        "id": f"trail:{trail_key}",
                        "trail_key": trail_key,
                        "scope": latest.get("scope"),
                        "scope_description": latest.get("scope_description"),
                        "normalized_scope": cls._chain_scope(latest),
                        "status": latest.get("status"),
                        "action": latest.get("action"),
                        "issued_at": latest.get("issued_at"),
                        "expires_at": latest.get("expires_at"),
                        "latest_request_id": latest.get("request_id") or latest.get("id"),
                        "request_ids": unique_request_ids,
                        "event_count": len(events),
                        "events": events,
                    }
                )

            trails.sort(key=lambda trail: cls._issued_at_ms(trail.get("issued_at")), reverse=True)
            latest_trail = trails[0] if trails else None
            latest_trail_events = list(latest_trail.get("events") or []) if latest_trail else []
            latest_trail_request_ids = (
                list(latest_trail.get("request_ids") or []) if latest_trail else []
            )
            all_request_ids = [
                str(entry.get("request_id") or entry.get("id") or "").strip()
                for entry in sorted_identifier_entries
                if str(entry.get("request_id") or entry.get("id") or "").strip()
            ]
            unique_all_request_ids = list(dict.fromkeys(all_request_ids))
            metadata = dict(cls._metadata(primary.get("metadata")))
            metadata.update(
                {
                    "identifier_key": identifier_key,
                    "identifier_label": primary.get("counterpart_label")
                    or primary.get("counterpart_email")
                    or primary.get("counterpart_id"),
                    "trail_count": len(trails),
                    "event_count": len(sorted_identifier_entries),
                    "chain_key": latest_trail.get("trail_key") if latest_trail else None,
                    "chain_request_count": len(latest_trail_events),
                    "chain_request_ids": latest_trail_request_ids,
                    "latest_request_id": primary.get("request_id") or primary.get("id"),
                    "normalized_scope": latest_trail.get("normalized_scope")
                    if latest_trail
                    else cls._chain_scope(primary),
                }
            )
            primary.update(
                {
                    "id": f"identifier:{identifier_key}",
                    "identifier_key": identifier_key,
                    "identifier_label": metadata.get("identifier_label"),
                    "trail_count": len(trails),
                    "event_count": len(sorted_identifier_entries),
                    "chain_key": latest_trail.get("trail_key") if latest_trail else None,
                    "chain_request_count": len(latest_trail_events),
                    "chain_request_ids": latest_trail_request_ids,
                    "latest_request_id": primary.get("request_id") or primary.get("id"),
                    "normalized_scope": metadata.get("normalized_scope"),
                    "consent_chain": latest_trail_events,
                    "consent_trails": trails,
                    "metadata": metadata,
                }
            )
            if len(unique_all_request_ids) > 1:
                primary["identifier_request_ids"] = unique_all_request_ids
            grouped_rows.append(primary)

        return cls._sort_entries(grouped_rows)

    @classmethod
    def _collapse_consent_chains(cls, entries: list[dict[str, Any]]) -> list[dict[str, Any]]:
        groups: dict[str, list[dict[str, Any]]] = {}
        for entry in entries:
            groups.setdefault(cls._chain_key(entry), []).append(entry)

        collapsed: list[dict[str, Any]] = []
        for chain_key, chain_entries in groups.items():
            sorted_entries = cls._sort_entries(chain_entries)
            primary = dict(sorted_entries[0])
            request_ids = [
                str(entry.get("request_id") or entry.get("id") or "").strip()
                for entry in sorted_entries
                if str(entry.get("request_id") or entry.get("id") or "").strip()
            ]
            unique_request_ids = list(dict.fromkeys(request_ids))
            chain = [
                {
                    "id": entry.get("id"),
                    "request_id": entry.get("request_id"),
                    "status": entry.get("status"),
                    "action": entry.get("action"),
                    "issued_at": entry.get("issued_at"),
                    "expires_at": entry.get("expires_at"),
                    "scope": entry.get("scope"),
                }
                for entry in sorted_entries
            ]
            normalized_scope = cls._chain_scope(primary)
            metadata = dict(cls._metadata(primary.get("metadata")))
            metadata.update(
                {
                    "chain_key": chain_key,
                    "chain_request_count": len(unique_request_ids) or len(sorted_entries),
                    "chain_request_ids": unique_request_ids,
                    "latest_request_id": primary.get("request_id") or primary.get("id"),
                    "normalized_scope": normalized_scope,
                }
            )
            chain_count = len(unique_request_ids) or len(sorted_entries)
            primary.update(
                {
                    "id": f"chain:{chain_key}" if chain_count > 1 else primary.get("id"),
                    "chain_key": chain_key,
                    "chain_request_count": chain_count,
                    "chain_request_ids": unique_request_ids,
                    "latest_request_id": primary.get("request_id") or primary.get("id"),
                    "normalized_scope": normalized_scope,
                    "consent_chain": chain,
                    "metadata": metadata,
                }
            )
            collapsed.append(primary)

        return cls._sort_entries(collapsed)

    def _normalize_outgoing(self, item: dict[str, Any]) -> dict[str, Any]:
        metadata = self._metadata(item.get("metadata"))
        status = self._map_action_to_status(item.get("action"))
        return {
            "id": str(item.get("request_id") or item.get("user_id") or ""),
            "kind": "outgoing_request",
            "status": status,
            "action": item.get("action"),
            "scope": item.get("scope"),
            "scope_description": None,
            "counterpart_type": "investor",
            "counterpart_id": item.get("user_id"),
            "counterpart_label": item.get("subject_display_name")
            or item.get("subject_headline")
            or item.get("user_id"),
            "counterpart_image_url": None,
            "counterpart_website_url": None,
            "request_id": item.get("request_id"),
            "invite_id": metadata.get("invite_id"),
            "relationship_state": self._relationship_state(
                metadata,
                counterpart_type="investor",
            ),
            "allowed_next_action": self._map_next_action(status, "outgoing_request"),
            "issued_at": item.get("issued_at"),
            "expires_at": item.get("expires_at"),
            "request_url": metadata.get("request_url"),
            "reason": metadata.get("reason"),
            "counterpart_email": str(item.get("subject_email") or "").strip().lower() or None,
            "counterpart_secondary_label": item.get("subject_headline") or None,
            "technical_identity": {"user_id": item.get("user_id")} if item.get("user_id") else None,
            "additional_access_summary": metadata.get("additional_access_summary"),
            "metadata": metadata or None,
        }

    def _normalize_invite(self, item: dict[str, Any]) -> dict[str, Any]:
        status = str(item.get("status") or "sent")
        counterpart_label = (
            item.get("target_display_name")
            or item.get("target_email")
            or item.get("target_phone")
            or item.get("target_investor_user_id")
            or "Invited investor"
        )
        return {
            "id": str(item.get("invite_id") or item.get("invite_token") or ""),
            "kind": "invite",
            "status": status,
            "action": status.upper(),
            "scope": item.get("scope_template_id"),
            "scope_description": None,
            "counterpart_type": "investor",
            "counterpart_id": item.get("target_investor_user_id"),
            "counterpart_label": counterpart_label,
            "counterpart_image_url": None,
            "counterpart_website_url": None,
            "request_id": item.get("accepted_request_id"),
            "invite_id": item.get("invite_id"),
            "relationship_state": status,
            "allowed_next_action": self._map_next_action(status, "invite"),
            "issued_at": item.get("created_at"),
            "expires_at": item.get("expires_at"),
            "request_url": None,
            "reason": item.get("reason"),
            "counterpart_email": str(item.get("target_email") or "").strip().lower() or None,
            "counterpart_secondary_label": str(item.get("delivery_channel") or "").strip() or None,
            "technical_identity": {
                "user_id": item.get("target_investor_user_id"),
            }
            if item.get("target_investor_user_id")
            else None,
            "metadata": {
                "delivery_channel": item.get("delivery_channel"),
                "duration_hours": item.get("duration_hours"),
                "duration_mode": item.get("duration_mode"),
                "source": item.get("source"),
            },
        }

    def _normalize_ria_relationship(self, item: dict[str, Any]) -> dict[str, Any]:
        relationship_status = str(
            item.get("relationship_status") or item.get("status") or "approved"
        )
        picks_feed_status = str(item.get("picks_feed_status") or "").strip()
        picks_feed_summary = {
            "ready": "Advisor picks feed is active for this relationship.",
            "pending": "Relationship is active and the advisor picks feed is waiting on the latest upload.",
            "included_on_approval": "Advisor picks feed becomes available when the relationship is approved.",
            "unavailable": "Advisor picks feed is not currently available on this relationship.",
        }.get(picks_feed_status)
        metadata = {
            "relationship_status": relationship_status,
            "next_action": item.get("next_action"),
            "picks_feed_status": picks_feed_status or None,
            "picks_feed_granted_at": item.get("picks_feed_granted_at"),
            "relationship_shares": item.get("relationship_shares") or [],
        }
        return {
            "id": str(item.get("id") or item.get("investor_user_id") or ""),
            "kind": "active_grant",
            "status": "active",
            "action": "CONSENT_GRANTED",
            "scope": item.get("granted_scope"),
            "scope_description": "Active advisor relationship",
            "counterpart_type": "investor",
            "counterpart_id": item.get("investor_user_id"),
            "counterpart_label": item.get("investor_display_name")
            or item.get("investor_secondary_label")
            or item.get("investor_user_id")
            or "Investor",
            "counterpart_image_url": None,
            "counterpart_website_url": None,
            "request_id": item.get("last_request_id"),
            "invite_id": item.get("invite_id"),
            "relationship_state": relationship_status,
            "allowed_next_action": self._map_next_action("active", "active_grant"),
            "issued_at": item.get("consent_granted_at"),
            "expires_at": item.get("consent_expires_at"),
            "request_url": None,
            "reason": None,
            "counterpart_email": str(item.get("investor_email") or "").strip().lower() or None,
            "counterpart_secondary_label": item.get("investor_headline")
            or item.get("investor_secondary_label")
            or None,
            "technical_identity": {"user_id": item.get("investor_user_id")}
            if item.get("investor_user_id")
            else None,
            "additional_access_summary": picks_feed_summary,
            "metadata": metadata,
        }

    async def _summary_audit_rows_if_available(
        self,
        user_id: str,
        identifiers: list[str] | None = None,
    ) -> list[dict[str, Any]] | None:
        """Single-flight shared `consent_audit` snapshot for `get_center_summary`."""
        if not getattr(self, "_skip_summary_hydration", False):
            return None
        if not isinstance(ConsentDBService, type) or not isinstance(
            self._consent_db, ConsentDBService
        ):
            return None
        cache = getattr(self, "_summary_audit_rows_cache", None)
        inflight = getattr(self, "_summary_audit_rows_inflight", None)
        if cache is None or inflight is None:
            return None
        if user_id in cache:
            return cache[user_id]
        task = inflight.get(user_id)
        if task is None:
            resolved_ids = (
                identifiers
                if identifiers is not None
                else await self._owned_user_identifiers(user_id)
            )
            if user_id in cache:
                return cache[user_id]
            task = inflight.get(user_id)
            if task is None:
                row_limit = None if getattr(self, "_require_complete", False) else 5000

                async def _fetch() -> list[dict[str, Any]]:
                    rows = await self._consent_db.fetch_user_audit_rows(
                        user_id,
                        limit=row_limit,
                        **self._identifier_filter_kwargs(user_id, resolved_ids),
                    )
                    cache[user_id] = rows
                    return rows

                task = asyncio.create_task(_fetch())
                inflight[user_id] = task
        try:
            return await task
        finally:
            if inflight.get(user_id) is task:
                inflight.pop(user_id, None)

    async def _load_investor_pending_entries(self, user_id: str) -> list[dict[str, Any]]:
        identifiers = await self._owned_user_identifiers(user_id)
        summary_rows = await self._summary_audit_rows_if_available(user_id, identifiers)
        if (
            summary_rows is not None
            and getattr(self._consent_db.get_pending_requests, "__func__", None)
            is ConsentDBService.get_pending_requests
        ):
            pending = await self._consent_db.get_pending_requests(
                user_id,
                prefetched_rows=summary_rows,
                include_notification_opened=False,
                **self._identifier_filter_kwargs(user_id, identifiers),
            )
        else:
            pending = await self._consent_db.get_pending_requests(
                user_id,
                **self._identifier_filter_kwargs(user_id, identifiers),
            )
        entries = [self._normalize_pending(item) for item in pending]
        return (
            entries
            if getattr(self, "_skip_summary_hydration", False)
            else await self._hydrate_entry_identities(entries)
        )

    async def _load_investor_active_entries(self, user_id: str) -> list[dict[str, Any]]:
        identifiers = await self._owned_user_identifiers(user_id)
        summary_rows = await self._summary_audit_rows_if_available(user_id, identifiers)
        if (
            summary_rows is not None
            and getattr(self._consent_db.get_active_tokens, "__func__", None)
            is ConsentDBService.get_active_tokens
        ):
            active = await self._consent_db.get_active_tokens(
                user_id,
                prefetched_rows=summary_rows,
                **self._identifier_filter_kwargs(user_id, identifiers),
            )
        else:
            active = await self._consent_db.get_active_tokens(
                user_id,
                **self._identifier_filter_kwargs(user_id, identifiers),
            )
        entries = [self._normalize_active(item) for item in active]
        if not getattr(self, "_skip_summary_hydration", False):
            entries = await self._hydrate_entry_identities(entries)
        return self._annotate_person_bundles(entries)

    async def _load_investor_previous_entries(self, user_id: str) -> list[dict[str, Any]]:
        identifiers = await self._owned_user_identifiers(user_id)
        summary_rows = await self._summary_audit_rows_if_available(user_id, identifiers)
        if (
            summary_rows is not None
            and getattr(self._consent_db.get_audit_log, "__func__", None)
            is ConsentDBService.get_audit_log
        ):
            history_result = await self._consent_db.get_audit_log(
                user_id,
                page=1,
                limit=None if getattr(self, "_require_complete", False) else 5000,
                prefetched_rows=summary_rows,
                **self._identifier_filter_kwargs(user_id, identifiers),
            )
        else:
            history_result = await self._consent_db.get_audit_log(
                user_id,
                page=1,
                limit=None if getattr(self, "_require_complete", False) else 5000,
                **self._identifier_filter_kwargs(user_id, identifiers),
            )
        if getattr(self, "_require_complete", False) and history_result.get("total", 0) > len(
            history_result.get("items", [])
        ):
            raise RuntimeError("consent_source_history_incomplete")
        rows = history_result.get("items", [])
        entries = [self._normalize_history(item) for item in rows]
        cleared_at = await self._history_cleared_at(user_id)
        if cleared_at is not None:
            entries = drop_cleared_trails(
                entries,
                rows,
                cleared_at,
                lambda entry: self._chain_key(entry, include_lifecycle=True),
            )
        return (
            entries
            if getattr(self, "_skip_summary_hydration", False)
            else await self._hydrate_entry_identities(entries)
        )

    async def _load_ria_outgoing_entries(self, user_id: str) -> list[dict[str, Any]]:
        return await self.list_outgoing_requests(user_id)

    async def _load_ria_invite_entries(self, user_id: str) -> list[dict[str, Any]]:
        try:
            invites = await self._ria.list_ria_invites(user_id)
        except (IAMSchemaNotReadyError, RIAIAMPolicyError):
            invites = []
        return [self._normalize_invite(item) for item in invites]

    async def _load_ria_active_entries(
        self,
        user_id: str,
        *,
        query: str | None = None,
        page: int = 1,
        limit: int = 20,
    ) -> dict[str, Any]:
        try:
            payload = await self._ria.list_ria_clients(
                user_id,
                query=query,
                status="approved",
                page=page,
                limit=limit,
            )
        except (IAMSchemaNotReadyError, RIAIAMPolicyError):
            payload = {"items": [], "total": 0, "page": page, "limit": limit, "has_more": False}

        return {
            "page": int(payload.get("page") or page),
            "limit": int(payload.get("limit") or limit),
            "total": int(payload.get("total") or 0),
            "has_more": bool(payload.get("has_more")),
            "items": [
                self._normalize_ria_relationship(item) for item in list(payload.get("items") or [])
            ],
        }

    async def _incoming_connection_request_count(self, user_id: str) -> int:
        try:
            rows = await run_in_threadpool(
                ConnectionsService().list_requests, user_id, direction="incoming"
            )
        except Exception as exc:  # never block the consent surface
            logger.warning(
                "consent_center.connection_request_count_failed user=%s error=%s",
                user_id,
                exc,
            )
            return 0
        return len(rows or [])

    async def _incoming_connection_request_entries(self, user_id: str) -> list[dict]:
        try:
            rows = await run_in_threadpool(
                ConnectionsService().list_requests, user_id, direction="incoming"
            )
        except Exception as exc:  # never block the consent surface
            if getattr(self, "_require_complete", False):
                raise
            logger.warning(
                "consent_center.connection_request_entries_failed user=%s error=%s",
                user_id,
                exc,
            )
            return []
        return [
            {
                "id": r.get("id"),
                "request_id": r.get("id"),
                "kind": "connection_request",
                "status": "pending",
                "action": "connection_request",
                "counterpart_type": "self",
                "counterpart_id": r.get("counterpartUserId"),
                "counterpart_label": r.get("counterpartDisplayName") or "Someone",
                "reason": r.get("message") or "wants to connect with you",
                # Presentation-only proposal metadata.  Values, internal
                # capability keys, and participant identities never cross this
                # boundary.
                "metadata": {"scope_proposals": list(r.get("scopes") or [])},
            }
            for r in (rows or [])
        ]

    async def _get_surface_count(
        self,
        user_id: str,
        *,
        actor: str,
        surface: str,
        mode: str = "consents",
    ) -> int:
        normalized_actor = "ria" if actor == "ria" else "investor"
        normalized_mode = "connections" if mode == "connections" else "consents"
        if normalized_mode == "connections":
            connection_entries = await self._load_connection_entries_for_actor(
                user_id,
                actor=normalized_actor,
            )
            return len(
                [
                    entry
                    for entry in connection_entries
                    if self._connection_surface_for_status(
                        str(entry.get("relationship_state") or entry.get("status") or "")
                    )
                    == surface
                ]
            )
        if normalized_actor == "investor":
            location_buckets = (
                await self._location_buckets_async(user_id)
                if normalized_mode == "consents"
                else None
            )
            location_count = (await self._drive_counts(user_id))[DRIVE_SURFACES[surface]]
            if location_buckets:
                if surface == "pending":
                    location_count += len(location_buckets["incoming_requests"])
                elif surface == "active":
                    location_count += len(location_buckets["active_grants"])
                else:
                    location_count += len(location_buckets["history"])
            marketplace_buckets = (
                await self._extra_buckets_async(user_id) if normalized_mode == "consents" else None
            )
            if marketplace_buckets:
                if surface == "pending":
                    location_count += len(marketplace_buckets["incoming_requests"])
                elif surface == "active":
                    location_count += len(marketplace_buckets["active_grants"])
                else:
                    location_count += len(marketplace_buckets["history"])
            if surface == "pending":
                connection_count = await self._incoming_connection_request_count(user_id)
                pending_entries = self._filter_mode_entries(
                    await self._load_investor_pending_entries(user_id),
                    actor=normalized_actor,
                    mode=normalized_mode,
                )
                return (
                    len(await self._present_pending_bundles(user_id, pending_entries))
                    + location_count
                    + connection_count
                )
            if surface == "active":
                return (
                    len(
                        self._collapse_consent_chains(
                            self._filter_mode_entries(
                                await self._load_investor_active_entries(user_id),
                                actor=normalized_actor,
                                mode=normalized_mode,
                            )
                        )
                    )
                    + location_count
                )
            return (
                len(
                    self._group_history_identifier_trails(
                        self._filter_mode_entries(
                            await self._load_investor_previous_entries(user_id),
                            actor=normalized_actor,
                            mode=normalized_mode,
                        )
                    )
                )
                + location_count
            )

        if surface == "active":
            payload = await self._load_ria_active_entries(user_id, page=1, limit=1)
            return len(
                self._filter_mode_entries(
                    list(payload.get("items") or []),
                    actor=normalized_actor,
                    mode=normalized_mode,
                )
            )

        outgoing_entries = await self._load_ria_outgoing_entries(user_id)
        invite_entries = await self._load_ria_invite_entries(user_id)
        items = self._entries_for_surface(
            {
                "outgoing_requests": outgoing_entries,
                "invites": invite_entries,
            },
            actor="ria",
            surface=surface,
        )
        return len(
            self._group_history_identifier_trails(
                self._filter_mode_entries(
                    items,
                    actor=normalized_actor,
                    mode=normalized_mode,
                )
            )
        )

    async def list_outgoing_requests(self, user_id: str) -> list[dict[str, Any]]:
        try:
            items = await self._ria.list_ria_requests(user_id)
        except (IAMSchemaNotReadyError, RIAIAMPolicyError):
            return []
        return [self._normalize_outgoing(item) for item in items]

    async def get_center(
        self,
        user_id: str,
        *,
        actor: str | None = None,
        surface: str | None = None,
    ) -> dict[str, Any]:
        normalized_actor = "ria" if actor == "ria" else "investor"
        normalized_surface = surface if surface in {"pending", "active", "previous"} else None
        if actor is None or normalized_actor == "ria":
            try:
                persona_state = await self._ria.get_persona_state(user_id)
            except IAMSchemaNotReadyError:
                persona_state = {
                    "user_id": user_id,
                    "personas": ["investor"],
                    "last_active_persona": "investor",
                    "investor_marketplace_opt_in": False,
                    "iam_schema_ready": False,
                    "mode": "compat_investor",
                }
        else:
            persona_state = {
                "user_id": user_id,
                "personas": ["investor"],
                "last_active_persona": "investor",
                "active_persona": "investor",
                "primary_nav_persona": "investor",
                "ria_setup_available": False,
                "ria_switch_available": False,
                "investor_marketplace_opt_in": False,
                "iam_schema_ready": False,
                "mode": "compat_investor",
            }

        include_all = actor is None and normalized_surface is None
        need_incoming = include_all or (
            normalized_actor != "ria" and normalized_surface in {None, "pending"}
        )
        need_active = include_all or normalized_surface in {None, "active"}
        need_history = include_all or normalized_surface in {None, "previous"}

        identifiers = await self._owned_user_identifiers(user_id)
        pending = (
            await self._consent_db.get_pending_requests(
                user_id,
                **self._identifier_filter_kwargs(user_id, identifiers),
            )
            if need_incoming
            else []
        )
        active = (
            await self._consent_db.get_active_tokens(
                user_id,
                **self._identifier_filter_kwargs(user_id, identifiers),
            )
            if need_active
            else []
        )
        history_result = (
            await self._consent_db.get_audit_log(
                user_id,
                page=1,
                limit=100,
                **self._identifier_filter_kwargs(user_id, identifiers),
            )
            if need_history
            else {"items": []}
        )
        self_activity_summary = await self._consent_db.get_internal_activity_summary(user_id)
        incoming = (
            await self._hydrate_entry_identities(
                [self._normalize_pending(item) for item in pending]
            )
            if need_incoming
            else []
        )
        active_entries = (
            self._annotate_person_bundles(
                await self._hydrate_entry_identities(
                    [self._normalize_active(item) for item in active]
                )
            )
            if need_active
            else []
        )
        history_entries = (
            await self._hydrate_entry_identities(
                [self._normalize_history(item) for item in history_result.get("items", [])]
            )
            if need_history
            else []
        )
        developer_requests = [item for item in incoming if item["counterpart_type"] == "developer"]
        investor_pending_groups = self._group_by_requestor(
            [item for item in incoming if item["counterpart_type"] in {"ria", "developer"}]
        )
        investor_active_groups = self._group_by_requestor(active_entries)
        investor_history_groups = self._group_by_requestor(history_entries)

        ria_onboarding: dict[str, Any] | None = None
        outgoing_entries: list[dict[str, Any]] = []
        invite_entries: list[dict[str, Any]] = []
        roster_summary = {
            "total": 0,
            "approved": 0,
            "pending": 0,
            "invited": 0,
        }

        need_ria_extras = bool(persona_state.get("iam_schema_ready")) and (
            include_all or normalized_actor == "ria"
        )

        if need_ria_extras:
            try:
                ria_onboarding = await self._ria.get_ria_onboarding_status(user_id)
            except (IAMSchemaNotReadyError, RIAIAMPolicyError):
                ria_onboarding = None
            outgoing_entries = await self.list_outgoing_requests(user_id)
            try:
                invite_entries = await self._hydrate_entry_identities(
                    [
                        self._normalize_invite(item)
                        for item in await self._ria.list_ria_invites(user_id)
                    ]
                )
            except (IAMSchemaNotReadyError, RIAIAMPolicyError):
                invite_entries = []
            try:
                roster_payload = await self._ria.list_ria_clients(user_id)
                roster = list(roster_payload.get("items") or [])
            except (IAMSchemaNotReadyError, RIAIAMPolicyError):
                roster = []
            roster_summary = {
                "total": len(roster),
                "approved": len([item for item in roster if item.get("status") == "approved"]),
                "pending": len(
                    [item for item in roster if item.get("status") == "request_pending"]
                ),
                "invited": len([item for item in roster if item.get("status") == "invited"]),
            }

        location_buckets = (
            await self._location_buckets_async(user_id)
            if (actor is None or normalized_actor != "ria")
            else None
        )
        if location_buckets:
            if need_incoming:
                incoming = [*incoming, *location_buckets["incoming_requests"]]
            if need_active:
                active_entries = [*active_entries, *location_buckets["active_grants"]]
            if need_history:
                history_entries = [*history_entries, *location_buckets["history"]]
            outgoing_entries = [*outgoing_entries, *location_buckets["outgoing_requests"]]
            invite_entries = [*invite_entries, *location_buckets["invites"]]

        marketplace_buckets = (
            await self._extra_buckets_async(user_id)
            if (actor is None or normalized_actor != "ria")
            else None
        )
        if marketplace_buckets:
            if need_incoming:
                incoming = [*incoming, *marketplace_buckets["incoming_requests"]]
            if need_active:
                active_entries = [*active_entries, *marketplace_buckets["active_grants"]]
            if need_history:
                history_entries = [*history_entries, *marketplace_buckets["history"]]
            outgoing_entries = [*outgoing_entries, *marketplace_buckets["outgoing_requests"]]

        connection_requests = await self._load_connection_entries_for_actor(
            user_id,
            actor=normalized_actor,
        )

        drive_counts = dict.fromkeys(DRIVE_BUCKETS, 0)
        drive_preview_counts = dict.fromkeys(DRIVE_BUCKETS, 0)
        if actor is None or normalized_actor != "ria":
            drive = await self._drive_preview(user_id)
            drive_counts = drive["counts"]
            buckets = drive["buckets"]
            if need_incoming:
                incoming.extend(buckets["incoming_requests"])
            if need_active:
                active_entries.extend(buckets["active_grants"])
            if need_history:
                history_entries.extend(buckets["history"])
            outgoing_entries.extend(buckets["outgoing_requests"])
            drive_preview_counts = {key: len(value) for key, value in buckets.items()}

        def projected_total(key: str, count: int, included: bool = True) -> int:
            return count + drive_counts[key] - drive_preview_counts[key] if included else count

        return {
            "user_id": user_id,
            "persona_state": persona_state,
            "drive_projection_available": bool(getattr(self, "_drive_schema_available", False)),
            "ria_onboarding": ria_onboarding,
            "summary": {
                "incoming_requests": projected_total(
                    "incoming_requests", len(incoming), need_incoming
                ),
                "outgoing_requests": projected_total("outgoing_requests", len(outgoing_entries)),
                "active_grants": projected_total("active_grants", len(active_entries), need_active),
                "invites": len(invite_entries),
                "history": projected_total("history", len(history_entries), need_history),
                "developer_requests": len(developer_requests),
                "ria_roster": roster_summary,
            },
            "incoming_requests": incoming,
            "outgoing_requests": outgoing_entries,
            "active_grants": active_entries,
            "history": history_entries,
            "invites": invite_entries,
            "developer_requests": developer_requests,
            # This is intentionally isolated from generic consent lists. A
            # connection review renders only the explicit connection proposal
            # envelope and its per-capability proposal state.
            "connection_requests": connection_requests,
            "requestor_groups": {
                "pending": investor_pending_groups,
                "active": investor_active_groups,
                "previous": investor_history_groups,
            },
            "self_activity_summary": self_activity_summary,
        }

    async def get_center_summary(
        self, user_id: str, *, actor: str | None, mode: str = "consents"
    ) -> dict[str, Any]:
        normalized_actor = "ria" if actor == "ria" else "investor"
        normalized_mode = "connections" if mode == "connections" else "consents"
        if not _consent_summary_v2_enabled():
            pending_count, active_count, previous_count = await asyncio.gather(
                *(
                    self._get_surface_count(
                        user_id,
                        actor=normalized_actor,
                        surface=surface,
                        mode=normalized_mode,
                    )
                    for surface in ("pending", "active", "previous")
                )
            )
        elif normalized_mode == "connections":
            entries = await self._load_connection_entries_for_actor(user_id, actor=normalized_actor)
            pending_count, active_count, previous_count = (
                sum(
                    1
                    for entry in entries
                    if self._connection_surface_for_status(
                        str(entry.get("relationship_state") or entry.get("status") or "")
                    )
                    == surface
                )
                for surface in ("pending", "active", "previous")
            )
        elif normalized_actor == "investor":
            prev_skip_hydration = getattr(self, "_skip_summary_hydration", False)
            self._skip_summary_hydration = True
            try:
                (
                    location_counts,
                    marketplace_buckets,
                    pending_entries,
                    active_entries,
                    previous_entries,
                    (connection_count, drive_counts),
                ) = await asyncio.gather(
                    self._location_counts_async(user_id),
                    self._extra_buckets_async(user_id),
                    self._load_investor_pending_entries(user_id),
                    self._load_investor_active_entries(user_id),
                    self._load_investor_previous_entries(user_id),
                    asyncio.gather(
                        self._incoming_connection_request_count(user_id),
                        self._drive_counts(user_id),
                    ),
                )

                def contributor_count(surface: str) -> int:
                    bucket = {
                        "pending": "incoming_requests",
                        "active": "active_grants",
                        "previous": "history",
                    }[surface]
                    return (
                        location_counts[surface]
                        + len(marketplace_buckets[bucket])
                        + drive_counts[bucket]
                    )

                pending_count = (
                    len(
                        await self._present_pending_bundles(
                            user_id,
                            self._filter_mode_entries(
                                pending_entries, actor=normalized_actor, mode=normalized_mode
                            ),
                        )
                    )
                    + contributor_count("pending")
                    + connection_count
                )
            finally:
                self._skip_summary_hydration = prev_skip_hydration
                if hasattr(self, "_summary_audit_rows_cache"):
                    self._summary_audit_rows_cache.pop(user_id, None)
            active_count = len(
                self._collapse_consent_chains(
                    self._filter_mode_entries(
                        active_entries,
                        actor=normalized_actor,
                        mode=normalized_mode,
                    )
                )
            ) + contributor_count("active")
            previous_count = len(
                self._group_history_identifier_trails(
                    self._filter_mode_entries(
                        previous_entries,
                        actor=normalized_actor,
                        mode=normalized_mode,
                    )
                )
            ) + contributor_count("previous")
        else:
            pending_count, active_count, previous_count = await asyncio.gather(
                self._get_surface_count(
                    user_id,
                    actor=normalized_actor,
                    surface="pending",
                    mode=normalized_mode,
                ),
                self._get_surface_count(
                    user_id,
                    actor=normalized_actor,
                    surface="active",
                    mode=normalized_mode,
                ),
                self._get_surface_count(
                    user_id,
                    actor=normalized_actor,
                    surface="previous",
                    mode=normalized_mode,
                ),
            )
        return {
            "user_id": user_id,
            "actor": normalized_actor,
            "mode": normalized_mode,
            "counts": {
                "pending": pending_count,
                "active": active_count,
                "previous": previous_count,
            },
            "drive_projection_available": bool(getattr(self, "_drive_schema_available", False)),
        }

    async def source_fence(self, user_id: str) -> str:
        from db.db_client import get_db_connection
        from hushh_mcp.services.consent_source_fence import capture_consent_source_fence

        identifiers = await self._owned_user_identifiers(user_id)

        def capture():
            with get_db_connection() as connection:
                return capture_consent_source_fence(
                    connection,
                    owner=user_id,
                    identifiers=identifiers,
                    configuration={
                        "location": _one_location_consent_center_enabled(),
                        "marketplace": _marketplace_consent_center_enabled(),
                    },
                )

        return await run_in_threadpool(capture)

    def _source_entries(self, entries: list[dict[str, Any]]) -> list[dict[str, Any]]:
        if not getattr(self, "_require_complete", False):
            return entries
        fields = (
            "id",
            "kind",
            "status",
            "action",
            "scope",
            "counterpart_type",
            "counterpart_id",
            "issued_at",
            "expires_at",
        )
        return [
            {
                **{field: item.get(field) for field in fields},
                "active": item.get("kind") == "active_grant"
                and item.get("status") in {"active", "approved", "granted"},
            }
            for item in entries
        ]

    async def list_center(
        self,
        user_id: str,
        *,
        actor: str | None,
        surface: str,
        mode: str = "consents",
        query: str | None = None,
        top: int | None = None,
        page: int = 1,
        limit: int = 20,
        request_view: str = "received",
    ) -> dict[str, Any]:
        normalized_actor = "ria" if actor == "ria" else "investor"
        normalized_surface = surface if surface in {"pending", "active", "previous"} else "pending"
        normalized_mode = "connections" if mode == "connections" else "consents"
        safe_top = max(1, min(int(top), 10)) if top is not None else None
        safe_limit = safe_top or max(1, min(limit, 100))
        safe_page = 1 if safe_top is not None else max(1, page)

        if (
            request_view == "sent"
            and normalized_actor == "investor"
            and normalized_mode == "consents"
            and normalized_surface == "pending"
        ):
            # B's requests remain rediscoverable, including after disconnect or
            # a rollout pause. They never enter A's Needs You / approval count.
            extra = await self._extra_buckets_async(user_id)
            outgoing = extra.get("outgoing_requests", [])
            if getattr(self, "_require_complete", False):
                location = await self._location_buckets_async(user_id)
                outgoing = [*outgoing, *location.get("outgoing_requests", [])]
            paged = await self._paginate_with_drive(
                outgoing,
                user_id=user_id,
                surface="sent",
                page=safe_page,
                limit=safe_limit,
                query=query,
            )
            return {
                "user_id": user_id,
                "actor": normalized_actor,
                "surface": normalized_surface,
                "mode": normalized_mode,
                "request_view": "sent",
                "query": query or "",
                **paged,
                "items": self._source_entries(paged["items"]),
                "drive_projection_available": bool(getattr(self, "_drive_schema_available", False)),
                **(
                    {"source_read_verified": True}
                    if getattr(self, "_require_complete", False)
                    else {}
                ),
            }

        if normalized_mode == "connections":
            entries = await self._load_connection_entries_for_actor(
                user_id,
                actor=normalized_actor,
            )
            filtered_entries = [
                entry
                for entry in entries
                if self._connection_surface_for_status(
                    str(entry.get("relationship_state") or entry.get("status") or "")
                )
                == normalized_surface
            ]
            paged = self._paginate_entries(
                filtered_entries,
                page=safe_page,
                limit=safe_limit,
                query=query,
            )
            return {
                "user_id": user_id,
                "actor": normalized_actor,
                "surface": normalized_surface,
                "mode": normalized_mode,
                "query": query or "",
                "page": paged["page"],
                "limit": paged["limit"],
                "total": paged["total"],
                "has_more": paged["has_more"],
                "items": paged["items"],
            }

        if normalized_actor == "investor":

            async def surface_entries() -> list[dict[str, Any]]:
                if normalized_surface == "pending":
                    entries = await self._load_investor_pending_entries(user_id)
                elif normalized_surface == "active":
                    entries = await self._load_investor_active_entries(user_id)
                else:
                    entries = await self._load_investor_previous_entries(user_id)
                entries = self._filter_mode_entries(
                    entries,
                    actor=normalized_actor,
                    mode=normalized_mode,
                )
                if getattr(self, "_require_complete", False):
                    return entries
                return (
                    self._group_history_identifier_trails(entries)
                    if normalized_surface == "previous"
                    else await self._present_pending_bundles(user_id, entries)
                    if normalized_surface == "pending"
                    else self._collapse_consent_chains(entries)
                )

            async def pending_connection_entries() -> list[dict]:
                if normalized_surface != "pending":
                    return []
                return await self._incoming_connection_request_entries(user_id)

            # Connections mode returned above. As in get_center_summary, these
            # independent reads each check out their own pooled connection.
            (
                entries,
                location_buckets,
                marketplace_buckets,
                connection_entries,
            ) = await asyncio.gather(
                surface_entries(),
                self._location_buckets_async(user_id),
                self._extra_buckets_async(user_id),
                pending_connection_entries(),
            )
            if location_buckets:
                if normalized_surface == "pending":
                    entries = [*entries, *location_buckets["incoming_requests"]]
                elif normalized_surface == "active":
                    entries = [*entries, *location_buckets["active_grants"]]
                else:
                    entries = [*entries, *location_buckets["history"]]

            if marketplace_buckets:
                if normalized_surface == "pending":
                    entries = [*entries, *marketplace_buckets["incoming_requests"]]
                elif normalized_surface == "active":
                    entries = [*entries, *marketplace_buckets["active_grants"]]
                else:
                    entries = [*entries, *marketplace_buckets["history"]]
            entries = [*entries, *connection_entries]
            paged = await self._paginate_with_drive(
                entries,
                user_id=user_id,
                surface=normalized_surface,
                page=safe_page,
                limit=safe_limit,
                query=query,
            )
        elif normalized_surface == "active":
            paged = await self._load_ria_active_entries(
                user_id,
                query=query,
                page=safe_page,
                limit=safe_limit,
            )
            items = self._filter_mode_entries(
                list(paged.get("items") or []),
                actor=normalized_actor,
                mode=normalized_mode,
            )
            items = self._collapse_consent_chains(items)
            paged = {
                "page": paged["page"],
                "limit": paged["limit"],
                "total": len(items),
                "has_more": False,
                "items": items,
            }
        else:
            outgoing_entries = await self._load_ria_outgoing_entries(user_id)
            invite_entries = await self._load_ria_invite_entries(user_id)
            entries = self._entries_for_surface(
                {
                    "outgoing_requests": outgoing_entries,
                    "invites": invite_entries,
                },
                actor="ria",
                surface=normalized_surface,
            )
            entries = self._filter_mode_entries(
                entries,
                actor=normalized_actor,
                mode=normalized_mode,
            )
            entries = (
                self._group_history_identifier_trails(entries)
                if normalized_surface == "previous"
                else self._collapse_consent_chains(entries)
            )
            paged = self._paginate_entries(
                entries,
                page=safe_page,
                limit=safe_limit,
                query=query,
            )

        return {
            "user_id": user_id,
            "actor": normalized_actor,
            "surface": normalized_surface,
            "mode": normalized_mode,
            "query": query or "",
            "page": paged["page"],
            "limit": paged["limit"],
            "total": paged["total"],
            "has_more": paged["has_more"],
            "items": self._source_entries(paged["items"]),
            "drive_projection_available": bool(getattr(self, "_drive_schema_available", False)),
            **({"source_read_verified": True} if getattr(self, "_require_complete", False) else {}),
        }

    # =========================================================================
    # Consent Handshake History (per investor-RIA pair)
    # =========================================================================

    async def get_handshake_history(
        self,
        user_id: str,
        *,
        counterpart_id: str,
        actor: str = "investor",
        page: int = 1,
        limit: int = 50,
    ) -> dict[str, Any]:
        """Return the consent handshake timeline between an investor and an RIA.

        This aggregates consent_audit events, invite events, and relationship
        state changes into a single chronological timeline so both the investor
        and RIA see the same lifecycle reflected correctly.
        """
        normalized_actor = "ria" if actor == "ria" else "investor"

        # 1) Consent audit events between user and the counterpart agent_id.
        #    The agent_id in consent_audit for RIA requests is typically
        #    "ria:<ria_profile_id>" or the ria_user_id.
        audit_result = await self._consent_db.get_audit_log(user_id, page=1, limit=500)
        audit_items = audit_result.get("items", [])

        # Filter to events involving the counterpart.
        relevant_events: list[dict[str, Any]] = []
        for item in audit_items:
            metadata = self._metadata(item.get("metadata"))
            agent_id = str(item.get("agent_id") or "").strip()
            requester_entity_id = str(metadata.get("requester_entity_id") or "").strip()
            subject_entity_id = str(metadata.get("subject_entity_id") or "").strip()

            match = (
                agent_id == counterpart_id
                or agent_id == f"ria:{counterpart_id}"
                or requester_entity_id == counterpart_id
                or subject_entity_id == counterpart_id
            )
            if match:
                relevant_events.append(item)

        # 2) Build timeline entries.
        timeline: list[dict[str, Any]] = []
        for item in relevant_events:
            metadata = self._metadata(item.get("metadata"))
            action = str(item.get("action") or "").strip()
            status = self._map_action_to_status(action)
            timeline.append(
                {
                    "id": str(item.get("id") or item.get("request_id") or ""),
                    "action": action,
                    "status": status,
                    "scope": item.get("scope"),
                    "scope_description": item.get("scope_description")
                    or self._connection_scope_description(item.get("scope")),
                    "issued_at": item.get("issued_at"),
                    "expires_at": item.get("expires_at"),
                    "request_id": item.get("request_id"),
                    "actor": normalized_actor,
                    "counterpart_id": counterpart_id,
                    "metadata": metadata or None,
                }
            )

        # 3) Also pull invite events if the actor is RIA.
        if normalized_actor == "ria":
            try:
                invites = await self._ria.list_ria_invites(user_id)
                for invite in invites:
                    target_user_id = str(invite.get("target_investor_user_id") or "").strip()
                    if target_user_id != counterpart_id:
                        continue
                    timeline.append(
                        {
                            "id": str(invite.get("invite_id") or invite.get("invite_token") or ""),
                            "action": "INVITE_SENT",
                            "status": str(invite.get("status") or "sent"),
                            "scope": invite.get("scope_template_id"),
                            "scope_description": None,
                            "issued_at": invite.get("created_at"),
                            "expires_at": invite.get("expires_at"),
                            "request_id": invite.get("accepted_request_id"),
                            "actor": "ria",
                            "counterpart_id": counterpart_id,
                            "metadata": {
                                "delivery_channel": invite.get("delivery_channel"),
                                "source": invite.get("source"),
                            },
                        }
                    )
            except (IAMSchemaNotReadyError, RIAIAMPolicyError):
                pass

        # Sort by issued_at descending (newest first).
        timeline.sort(
            key=lambda entry: int(entry.get("issued_at") or 0),
            reverse=True,
        )

        # Paginate.
        safe_page = max(1, page)
        safe_limit = max(1, min(limit, 200))
        total = len(timeline)
        start = (safe_page - 1) * safe_limit
        end = start + safe_limit

        return {
            "user_id": user_id,
            "counterpart_id": counterpart_id,
            "actor": normalized_actor,
            "page": safe_page,
            "limit": safe_limit,
            "total": total,
            "has_more": end < total,
            "timeline": timeline[start:end],
        }
