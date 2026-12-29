"""Public and viewer-relative person profile projections.

The public reference is routing metadata only. Every private field on the
viewer-relative projection is independently derived from relationship and
consent authorities; possession of a profile URL grants nothing.
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import re
import time
from datetime import datetime, timezone
from typing import Any
from uuid import UUID

from sqlalchemy import text

from db.db_client import get_db
from hushh_mcp.consent.scope_generator import rank_scope_matches
from hushh_mcp.consent.scope_labels import human_domain_label, human_scope_label
from hushh_mcp.consent.scope_matcher import (
    is_machine_entry,
    is_record_field_entry,
    presentable_scope_entries,
    search_scope_entries,
)
from hushh_mcp.consent.scope_sensitivity import covers, scope_sensitivity
from hushh_mcp.consent.share_collapse import collapse_covered_shares, share_order_key
from hushh_mcp.services.connections_service import ConnectionsService
from hushh_mcp.services.consent_db import ConsentDBService
from hushh_mcp.services.directory_identity_service import active_directory_user_ids
from hushh_mcp.services.requester_identity import label_from_identity_row


class PersonProfileNotFoundError(LookupError):
    pass


def _history_cursor(created_at: datetime | str, bundle_id: str, person_ref: str) -> str:
    timestamp = datetime.fromisoformat(str(created_at).replace("Z", "+00:00"))
    if timestamp.tzinfo is None:
        raise ValueError("Bundle timestamp must include a timezone.")
    payload = {
        "v": 1,
        "createdAt": timestamp.astimezone(timezone.utc).isoformat(),
        "bundleId": str(UUID(str(bundle_id))),
        "personRef": person_ref,
    }
    return (
        base64.urlsafe_b64encode(json.dumps(payload, separators=(",", ":")).encode())
        .decode()
        .rstrip("=")
    )


def _parse_history_cursor(cursor: str, person_ref: str) -> tuple[datetime, str]:
    if not cursor or len(cursor) > 512:
        raise ValueError("Invalid request history cursor.")
    try:
        encoded = cursor.encode("ascii")
        decoded = base64.b64decode(
            encoded + b"=" * (-len(encoded) % 4), altchars=b"-_", validate=True
        )
        payload = json.loads(decoded)
        if not isinstance(payload, dict) or set(payload) != {
            "v",
            "createdAt",
            "bundleId",
            "personRef",
        }:
            raise ValueError
        if type(payload["v"]) is not int or payload["v"] != 1 or payload["personRef"] != person_ref:
            raise ValueError
        timestamp = datetime.fromisoformat(payload["createdAt"])
        if timestamp.tzinfo is None:
            raise ValueError
        bundle_id = str(UUID(payload["bundleId"]))
        if bundle_id != payload["bundleId"]:
            raise ValueError
        return timestamp, bundle_id
    except (UnicodeError, ValueError, TypeError, KeyError, OverflowError) as exc:
        raise ValueError("Invalid request history cursor.") from exc


def requester_principal(public_person_ref: str) -> str:
    """Return the consent principal for one requesting person."""
    return f"one_person:{public_person_ref}"


def _scope_ref(public_person_ref: str, scope: str) -> str:
    material = f"person-scope-v1|{public_person_ref}|{scope}".encode()
    return f"psr_{hashlib.sha256(material).hexdigest()[:32]}"


MAX_OUTLINE_FIELDS = 12


def _item_labels(raw: Any) -> list[str]:
    """Human labels of a bundle's items, deduplicated, in request order."""
    if isinstance(raw, str):
        try:
            raw = json.loads(raw)
        except ValueError:
            return []
    labels: list[str] = []
    for entry in raw if isinstance(raw, list) else []:
        if not isinstance(entry, dict):
            continue
        label = human_scope_label(str(entry.get("scope") or ""), entry.get("label"))
        if label and label not in labels:
            labels.append(label)
    return labels[:50]


def field_outline(scope: str, catalog: list[dict[str, Any]]) -> list[str]:
    """Names (never values) of what a grant on ``scope`` covers, for the C6 card.

    Drawn from the owner's requestable catalog, which the requester can already
    browse: the labels of the branches under ``scope``, or the scope's own label
    when it is a single field.
    """
    own_label = ""
    names: list[str] = []
    for item in catalog:
        child = str(item.get("scope") or "")
        # A record's schema field ("Events kind", "Events status") or app
        # state is storage shape, not something the person shared (run 4, U3).
        if child != scope and (is_record_field_entry(item) or is_machine_entry(item)):
            continue
        label = human_scope_label(child, str(item.get("label") or ""))
        if child == scope:
            own_label = label
            continue
        if covers(scope, child) and label and label not in names:
            names.append(label)
    if not names and own_label:
        names = [own_label]
    return names[:MAX_OUTLINE_FIELDS]


class PersonProfileService:
    def __init__(
        self,
        *,
        connections: ConnectionsService | None = None,
        consent_db: ConsentDBService | None = None,
    ) -> None:
        self._connections = connections or ConnectionsService()
        self._consent_db = consent_db or ConsentDBService()

    @staticmethod
    def _execute_one(sql: str, params: dict[str, Any]) -> dict[str, Any] | None:
        result = get_db().execute_raw(sql, params)
        return result.data[0] if result.data else None

    def _profile_row(self, public_person_ref: str) -> dict[str, Any]:
        row = self._execute_one(
            """
            SELECT profile.user_id,
                   profile.public_person_ref,
                   identity.display_name,
                   COALESCE(identity.custom_photo_url, identity.photo_url) AS photo_url,
                   EXISTS (
                     SELECT 1
                     FROM ria_profiles ria
                     WHERE ria.user_id = profile.user_id
                       AND ria.verification_status IN ('active', 'verified', 'finra_verified')
                       AND COALESCE(to_jsonb(ria)->>'advisory_status', ria.verification_status, 'draft') <> 'bypassed'
                       AND COALESCE(to_jsonb(ria)->>'individual_crd', ria.finra_crd, '') NOT ILIKE 'dev_uat%'
                       AND COALESCE(to_jsonb(ria)->>'individual_crd', ria.finra_crd, '') NOT ILIKE 'dev-uat%'
                       AND COALESCE(to_jsonb(ria)->>'individual_crd', ria.finra_crd, '') NOT ILIKE 'uat-qa%'
                       AND COALESCE(ria.display_name, '') NOT ILIKE '%dev/uat%'
                   ) AS is_verified_ria,
                   (
                     SELECT NULLIF(TRIM(ria.display_name), '')
                     FROM ria_profiles ria
                     WHERE ria.user_id = profile.user_id
                       AND ria.verification_status IN ('active', 'verified', 'finra_verified')
                       AND COALESCE(to_jsonb(ria)->>'advisory_status', ria.verification_status, 'draft') <> 'bypassed'
                       AND COALESCE(to_jsonb(ria)->>'individual_crd', ria.finra_crd, '') NOT ILIKE 'dev_uat%'
                       AND COALESCE(to_jsonb(ria)->>'individual_crd', ria.finra_crd, '') NOT ILIKE 'dev-uat%'
                       AND COALESCE(to_jsonb(ria)->>'individual_crd', ria.finra_crd, '') NOT ILIKE 'uat-qa%'
                       AND COALESCE(ria.display_name, '') NOT ILIKE '%dev/uat%'
                     LIMIT 1
                   ) AS verified_ria_display_name,
                   (
                     SELECT jsonb_build_object(
                       'riaProfileId', to_jsonb(ria)->>'id',
                       'crd', COALESCE(
                         NULLIF(to_jsonb(ria)->>'individual_crd', ''),
                         NULLIF(to_jsonb(ria)->>'finra_crd', ''),
                         NULLIF(to_jsonb(ria)->>'license_number', '')
                       ),
                       'regulator', COALESCE(NULLIF(to_jsonb(ria)->>'regulator', ''), 'SEC / FINRA'),
                       'bio', LEFT(COALESCE(to_jsonb(ria)->>'bio', ''), 300),
                       'servicesOffered', COALESCE(to_jsonb(ria)->'services_offered', '[]'::jsonb),
                       'feeStructure', COALESCE(to_jsonb(ria)->'fee_structure', '[]'::jsonb),
                       'minEngagementAmount', NULLIF(to_jsonb(ria)->>'min_engagement_amount', '')
                     )
                     FROM ria_profiles ria
                     WHERE ria.user_id = profile.user_id
                       AND ria.verification_status IN ('active', 'verified', 'finra_verified')
                       AND COALESCE(to_jsonb(ria)->>'advisory_status', ria.verification_status, 'draft') <> 'bypassed'
                       AND COALESCE(to_jsonb(ria)->>'individual_crd', to_jsonb(ria)->>'finra_crd', '') NOT ILIKE 'dev_uat%'
                       AND COALESCE(to_jsonb(ria)->>'individual_crd', to_jsonb(ria)->>'finra_crd', '') NOT ILIKE 'dev-uat%'
                       AND COALESCE(to_jsonb(ria)->>'individual_crd', to_jsonb(ria)->>'finra_crd', '') NOT ILIKE 'uat-qa%'
                       AND COALESCE(ria.display_name, '') NOT ILIKE '%dev/uat%'
                     LIMIT 1
                   ) AS verified_ria_details
            FROM actor_profiles profile
            LEFT JOIN actor_identity_cache identity ON identity.user_id = profile.user_id
            WHERE profile.public_person_ref = CAST(:public_person_ref AS UUID)
              AND profile.public_profile_status = 'active'
              AND NOT EXISTS (
                  SELECT 1 FROM account_deletion_tombstones deletion
                  WHERE deletion.user_id_hash =
                      'sha256:' || encode(sha256(convert_to(profile.user_id, 'UTF8')), 'hex')
              )
            LIMIT 1
            """,
            {"public_person_ref": public_person_ref},
        )
        if not row:
            raise PersonProfileNotFoundError("Person profile was not found.")
        self._enrich_verified_ria_details(row)
        return row

    @staticmethod
    def _enrich_verified_ria_details(row: dict[str, Any]) -> None:
        if not row.get("is_verified_ria"):
            return
        details = row.get("verified_ria_details")
        if not isinstance(details, dict):
            return
        user_id = str(row.get("user_id") or "").strip()
        if not user_id:
            return
        engine = getattr(get_db(), "engine", None)
        if engine is None:
            return
        try:
            with engine.connect() as conn:
                flags = (
                    conn.execute(
                        text(
                            "SELECT"
                            " EXISTS (SELECT 1 FROM information_schema.columns"
                            "   WHERE table_schema = current_schema()"
                            "     AND table_name = 'ria_business_contacts'"
                            "     AND column_name = 'city') AS has_contacts,"
                            " EXISTS (SELECT 1 FROM information_schema.columns"
                            "   WHERE table_schema = current_schema()"
                            "     AND table_name = 'marketplace_public_profiles'"
                            "     AND column_name = 'location_hint') AS has_mp,"
                            " (EXISTS (SELECT 1 FROM information_schema.columns"
                            "   WHERE table_schema = current_schema()"
                            "     AND table_name = 'ria_firm_memberships'"
                            "     AND column_name = 'firm_id')"
                            "  AND EXISTS (SELECT 1 FROM information_schema.columns"
                            "   WHERE table_schema = current_schema()"
                            "     AND table_name = 'ria_firms'"
                            "     AND column_name = 'legal_name')) AS has_firms"
                        )
                    )
                    .mappings()
                    .first()
                )
                if not flags:
                    return
                locality: str | None = None
                if flags["has_contacts"]:
                    bc = (
                        conn.execute(
                            text(
                                "SELECT NULLIF(CONCAT_WS(', ', NULLIF(city, ''), NULLIF(area_locality, '')), '') AS city_area,"
                                " NULLIF(country_code, '') AS country_code"
                                " FROM ria_business_contacts WHERE user_id = :uid LIMIT 1"
                            ),
                            {"uid": user_id},
                        )
                        .mappings()
                        .first()
                    )
                    if bc:
                        locality = bc["city_area"] or bc["country_code"]
                if not locality and flags["has_mp"]:
                    mp = (
                        conn.execute(
                            text(
                                "SELECT NULLIF(location_hint, '') AS location_hint"
                                " FROM marketplace_public_profiles WHERE user_id = :uid LIMIT 1"
                            ),
                            {"uid": user_id},
                        )
                        .mappings()
                        .first()
                    )
                    if mp:
                        locality = mp["location_hint"]
                if locality:
                    details["locality"] = locality
                ria_profile_id = str(details.get("riaProfileId") or "").strip()
                if ria_profile_id and flags["has_firms"]:
                    firm = (
                        conn.execute(
                            text(
                                "SELECT NULLIF(rf.legal_name, '') AS legal_name"
                                " FROM ria_firm_memberships fm"
                                " JOIN ria_firms rf ON rf.id = fm.firm_id"
                                " WHERE fm.ria_profile_id = :pid"
                                " ORDER BY fm.created_at DESC LIMIT 1"
                            ),
                            {"pid": ria_profile_id},
                        )
                        .mappings()
                        .first()
                    )
                    if firm and firm["legal_name"]:
                        details["firmName"] = firm["legal_name"]
        except Exception:
            return

    def _live_profile_row(self, public_person_ref: str) -> dict[str, Any]:
        # Older provider-side deletions can predate the local tombstone contract.
        # Display reads verify liveness. Other consumers keep the local authority check.
        row = self._profile_row(public_person_ref)
        owner_id = str(row.get("user_id") or "")
        if owner_id not in active_directory_user_ids([owner_id], use_cache=False):
            raise PersonProfileNotFoundError("Person profile was not found.")
        # Local deletion can commit while the provider lookup is in flight.
        current = self._profile_row(public_person_ref)
        if str(current.get("user_id") or "") != owner_id:
            raise PersonProfileNotFoundError("Person profile was not found.")
        return current

    @staticmethod
    def _public_projection(row: dict[str, Any]) -> dict[str, Any]:
        is_verified = bool(row.get("is_verified_ria"))
        advisor_display = (
            str(row.get("verified_ria_display_name") or "").strip() if is_verified else ""
        )
        raw_details = row.get("verified_ria_details") if is_verified else None
        advisor_details: dict[str, Any] | None = None
        if isinstance(raw_details, dict):
            fee_list = [
                str(item).strip()
                for item in (raw_details.get("feeStructure") or [])
                if str(item).strip()
            ]
            min_raw = raw_details.get("minEngagementAmount")
            fee_parts = list(fee_list)
            if min_raw:
                try:
                    min_val = float(min_raw)
                    if min_val > 0:
                        fee_parts.append(
                            f"${min_val / 1000:.0f}K min"
                            if min_val >= 1000
                            else f"${min_val:,.0f} min"
                        )
                except (TypeError, ValueError):
                    pass
            from hushh_mcp.services.advisor_review_directory import format_numeric_fee_summary

            raw_fee_summary = " · ".join(fee_parts) if fee_parts else "Fee schedule per Form ADV"
            advisor_details = {
                "crd": str(raw_details.get("crd") or "").strip() or None,
                "regulator": str(raw_details.get("regulator") or "").strip() or "SEC / FINRA",
                "firmName": str(raw_details.get("firmName") or "").strip() or None,
                "locality": str(raw_details.get("locality") or "").strip() or None,
                "feeSummary": format_numeric_fee_summary(
                    raw_fee_summary,
                    name=str(row.get("display_name") or "").strip() or None,
                    fee_structure=fee_list,
                ),
                "servicesOffered": [
                    str(s).strip()
                    for s in (raw_details.get("servicesOffered") or [])
                    if str(s).strip()
                ],
                "bio": str(raw_details.get("bio") or "").strip() or None,
                "rating": None,
                "reviewCount": 0,
            }
        projection: dict[str, Any] = {
            "personRef": str(row.get("public_person_ref") or ""),
            "displayName": advisor_display
            or label_from_identity_row(row, allow_email_handle=False, fallback="Hussh member"),
            "photoUrl": str(row.get("photo_url") or "").strip() or None,
            "verifiedRole": "Registered investment adviser" if is_verified else None,
        }
        if advisor_details is not None:
            projection["advisorDetails"] = advisor_details
        return projection

    def get_public_profile(self, public_person_ref: str) -> dict[str, Any]:
        return self._public_projection(self._live_profile_row(public_person_ref))

    def get_relationship_target(
        self, *, viewer_user_id: str, public_person_ref: str
    ) -> tuple[str, dict[str, Any]]:
        """Resolve a public route reference for a relationship mutation.

        The internal subject identifier stays server-side; callers receive
        only the resulting viewer-relative relationship projection.
        """
        row = self._profile_row(public_person_ref)
        subject_user_id = str(row.get("user_id") or "")
        if not subject_user_id or subject_user_id == viewer_user_id:
            raise PersonProfileNotFoundError("Person profile was not found.")
        return subject_user_id, self._relationship(viewer_user_id, subject_user_id)

    def resolve_scope_refs(
        self,
        *,
        viewer_user_id: str,
        public_person_ref: str,
        scope_refs: list[str],
    ) -> tuple[dict[str, Any], list[dict[str, Any]]]:
        """Resolve opaque UI references against the current requestable catalog.

        Raw machine scopes are never accepted from a consumer caller. Recomputing
        this mapping at mutation time also prevents stale or hidden scopes from
        being nominated after the profile was rendered.
        """
        row = self._profile_row(public_person_ref)
        subject_user_id = str(row.get("user_id") or "")
        if not subject_user_id or subject_user_id == viewer_user_id:
            raise PersonProfileNotFoundError("Person profile was not found.")
        requested = {str(value or "").strip() for value in scope_refs if str(value or "").strip()}
        catalog_items = self._requestable_scope_entries(viewer_user_id, subject_user_id)
        resolved: dict[str, dict[str, Any]] = {}
        for item in catalog_items:
            scope = str(item.get("scope") or "").strip()
            if not scope:
                continue
            scope_ref = _scope_ref(public_person_ref, scope)
            if scope_ref in requested:
                resolved[scope_ref] = {**item, "scopeRef": scope_ref, "scope": scope}
        if set(resolved) != requested:
            raise ValueError("One or more requested fields are unavailable.")
        return row, [resolved[value] for value in scope_refs if value in resolved]

    def field_outlines(
        self, viewer_user_id: str, subject_user_id: str, scopes: list[str]
    ) -> dict[str, list[str]]:
        """Field names for each granted scope, from the current catalog. Labels only."""
        catalog = self._requestable_scope_entries(viewer_user_id, subject_user_id)
        return {scope: field_outline(scope, catalog) for scope in scopes}

    def _relationship(self, viewer_user_id: str, subject_user_id: str) -> dict[str, Any]:
        connection = self._execute_one(
            """
            SELECT id, created_at
            FROM connections
            WHERE status = 'active'
              AND user_a_id = LEAST(:viewer, :subject)
              AND user_b_id = GREATEST(:viewer, :subject)
            LIMIT 1
            """,
            {"viewer": viewer_user_id, "subject": subject_user_id},
        )
        if connection:
            return {
                "status": "connected",
                "connectionId": str(connection.get("id") or ""),
                "connectedAt": str(connection.get("created_at") or "") or None,
                "requestId": None,
            }
        pending = self._execute_one(
            """
            SELECT id, requester_user_id, addressee_user_id
            FROM connection_requests
            WHERE status = 'pending'
              AND (
                (requester_user_id = :viewer AND addressee_user_id = :subject)
                OR (requester_user_id = :subject AND addressee_user_id = :viewer)
              )
            ORDER BY created_at DESC
            LIMIT 1
            """,
            {"viewer": viewer_user_id, "subject": subject_user_id},
        )
        if not pending:
            return {"status": "none", "connectionId": None, "connectedAt": None, "requestId": None}
        outgoing = str(pending.get("requester_user_id") or "") == viewer_user_id
        return {
            "status": "pending_outgoing" if outgoing else "pending_incoming",
            "connectionId": None,
            "connectedAt": None,
            "requestId": str(pending.get("id") or ""),
        }

    def relationship_for(self, viewer_user_id: str, subject_user_id: str) -> dict[str, Any]:
        """Return the viewer-relative relationship without exposing internal IDs to clients."""
        return self._relationship(viewer_user_id, subject_user_id)

    async def get_request_history_page(
        self,
        *,
        viewer_user_id: str,
        public_person_ref: str,
        limit: int = 20,
        cursor: str | None = None,
    ) -> dict[str, Any]:
        """List complete outgoing bundle summaries for one viewer and subject."""
        if not 1 <= limit <= 50:
            raise ValueError("Request history limit must be between 1 and 50.")
        position = _parse_history_cursor(cursor, public_person_ref) if cursor is not None else None
        row = await asyncio.to_thread(self._profile_row, public_person_ref)
        subject_user_id = str(row.get("user_id") or "")
        if not subject_user_id or subject_user_id == viewer_user_id:
            raise PersonProfileNotFoundError("Person profile was not found.")

        params: dict[str, Any] = {
            "viewer": viewer_user_id,
            "subject": subject_user_id,
            "fetch_limit": limit + 1,
        }
        history_sql = """
            SELECT * FROM (
                SELECT bundle.bundle_id, bundle.purpose, bundle.duration_seconds,
                       bundle.created_at, bundle.cancelled_at,
                       (SELECT COUNT(*) FROM one_information_request_items item
                        WHERE item.bundle_id = bundle.bundle_id) AS item_count,
                       (SELECT json_agg(json_build_object('scope', item.scope, 'label', item.label)
                                        ORDER BY item.created_at, item.request_id)
                        FROM one_information_request_items item
                        WHERE item.bundle_id = bundle.bundle_id) AS item_names
                FROM one_information_request_bundles bundle
                WHERE bundle.requester_user_id = :viewer
                  AND bundle.subject_user_id = :subject
                UNION ALL
                SELECT answer.request_id AS bundle_id,
                       answer.question AS purpose,
                       GREATEST(
                           0,
                           COALESCE(EXTRACT(EPOCH FROM (answer.expires_at - answer.created_at))::INTEGER, 0)
                       ) AS duration_seconds,
                       answer.created_at,
                       answer.cancelled_at,
                       1::BIGINT AS item_count,
                       json_build_array(
                           json_build_object('scope', 'answer_request', 'label', answer.question)
                       ) AS item_names
                FROM pkm_answer_requests answer
                WHERE answer.requester_user_id = :viewer
                  AND answer.owner_user_id = :subject
            ) combined
            ORDER BY combined.created_at DESC, combined.bundle_id DESC
            LIMIT :fetch_limit
        """
        if position is not None:
            params["cursor_created_at"], params["cursor_bundle_id"] = position
            history_sql = """
                SELECT * FROM (
                    SELECT bundle.bundle_id, bundle.purpose, bundle.duration_seconds,
                           bundle.created_at, bundle.cancelled_at,
                           (SELECT COUNT(*) FROM one_information_request_items item
                            WHERE item.bundle_id = bundle.bundle_id) AS item_count,
                           (SELECT json_agg(json_build_object('scope', item.scope, 'label', item.label)
                                            ORDER BY item.created_at, item.request_id)
                            FROM one_information_request_items item
                            WHERE item.bundle_id = bundle.bundle_id) AS item_names
                    FROM one_information_request_bundles bundle
                    WHERE bundle.requester_user_id = :viewer
                      AND bundle.subject_user_id = :subject
                      AND (bundle.created_at, bundle.bundle_id) <
                        (CAST(:cursor_created_at AS TIMESTAMPTZ), CAST(:cursor_bundle_id AS UUID))
                    UNION ALL
                    SELECT answer.request_id AS bundle_id,
                           answer.question AS purpose,
                           GREATEST(
                               0,
                               COALESCE(EXTRACT(EPOCH FROM (answer.expires_at - answer.created_at))::INTEGER, 0)
                           ) AS duration_seconds,
                           answer.created_at,
                           answer.cancelled_at,
                           1::BIGINT AS item_count,
                           json_build_array(
                               json_build_object('scope', 'answer_request', 'label', answer.question)
                           ) AS item_names
                    FROM pkm_answer_requests answer
                    WHERE answer.requester_user_id = :viewer
                      AND answer.owner_user_id = :subject
                      AND (answer.created_at, answer.request_id) <
                        (CAST(:cursor_created_at AS TIMESTAMPTZ), CAST(:cursor_bundle_id AS UUID))
                ) combined
                ORDER BY combined.created_at DESC, combined.bundle_id DESC
                LIMIT :fetch_limit
            """
        rows = await asyncio.to_thread(lambda: get_db().execute_raw(history_sql, params).data or [])
        page = rows[:limit]
        next_cursor = (
            _history_cursor(page[-1]["created_at"], str(page[-1]["bundle_id"]), public_person_ref)
            if len(rows) > limit
            else None
        )
        return {
            "bundles": [
                {
                    "bundleId": str(item["bundle_id"]),
                    "purpose": item["purpose"],
                    "durationSeconds": item["duration_seconds"],
                    "createdAt": str(item["created_at"]),
                    "cancelled": item.get("cancelled_at") is not None,
                    "itemCount": int(item["item_count"]),
                    # Human names, so the page says what was asked for instead
                    # of "Request for 2 information items" (run 4, S3/U3).
                    "itemLabels": _item_labels(item.get("item_names")),
                }
                for item in page
            ],
            "nextCursor": next_cursor,
        }

    def _requestable_scope_entries(
        self, viewer_user_id: str, subject_user_id: str
    ) -> list[dict[str, Any]]:
        """Load the complete current requestable catalog for one subject.

        The production adapter exposes an uncapped exact loader. Older adapters
        and narrow test doubles expose only the paged catalog endpoint, so walk
        that endpoint instead of silently stopping at its historical 500-item
        compatibility limit. A revision change restarts once; a second change
        fails closed rather than returning a mixed catalog.
        """
        exact_catalog_loader = getattr(
            self._connections, "get_exact_requestable_scope_entries", None
        )
        if exact_catalog_loader is not None:
            return list(exact_catalog_loader(viewer_user_id, subject_user_id) or [])

        page = 1
        catalog_revision = ""
        restarted = False
        entries: list[dict[str, Any]] = []
        seen_scopes: set[str] = set()
        for _ in range(1000):
            catalog = self._connections.get_information_scope_catalog(
                viewer_user_id,
                subject_user_id,
                page=page,
                limit=100,
                catalog_revision=catalog_revision,
            )
            next_revision = str(catalog.get("catalogRevision") or "")
            if catalog_revision and next_revision and next_revision != catalog_revision:
                if restarted:
                    raise ValueError("The information catalog changed while it was loading.")
                restarted = True
                page = 1
                catalog_revision = ""
                entries = []
                seen_scopes.clear()
                continue
            catalog_revision = next_revision or catalog_revision
            for item in catalog.get("items") or []:
                if not isinstance(item, dict):
                    continue
                scope = str(item.get("scope") or "").strip()
                if scope and scope not in seen_scopes:
                    seen_scopes.add(scope)
                    entries.append(item)
            if not catalog.get("hasMore"):
                return entries
            try:
                next_page = int(catalog.get("nextPage") or 0)
            except (TypeError, ValueError):
                next_page = 0
            if next_page <= page:
                raise ValueError("The information catalog returned invalid pagination.")
            page = next_page

        raise ValueError("The information catalog is too large to load safely.")

    @staticmethod
    async def _subject_tariff_map(subject_user_id: str) -> dict[str, tuple[int, int]]:
        """Map machine_scope -> (price_cents, base_duration_hours) for paid tariffs."""
        if not subject_user_id:
            return {}
        try:
            from hushh_mcp.services.scope_commerce import ScopeCommerceService

            tariffs = await ScopeCommerceService().list_tariffs(owner_user_id=subject_user_id)
        except Exception:  # noqa: BLE001 - catalog remains readable if commerce lookup is unavailable
            return {}
        mapping: dict[str, tuple[int, int]] = {}
        for tariff in tariffs or []:
            if not isinstance(tariff, dict):
                continue
            raw_price = tariff.get("priceCents", tariff.get("price_cents"))
            price_cents = (
                int(raw_price)
                if isinstance(raw_price, (int, float)) and not isinstance(raw_price, bool)
                else 0
            )
            if price_cents <= 0:
                continue
            machine_scope = str(
                tariff.get("machineScope") or tariff.get("machine_scope") or ""
            ).strip()
            if not machine_scope:
                continue
            raw_duration = tariff.get("baseDurationSeconds", tariff.get("base_duration_seconds"))
            base_seconds = (
                int(raw_duration)
                if isinstance(raw_duration, (int, float))
                and not isinstance(raw_duration, bool)
                and int(raw_duration) >= 3600
                else 604800
            )
            mapping[machine_scope] = (price_cents, max(1, round(base_seconds / 3600)))
        return mapping

    @staticmethod
    def _scope_projection(
        public_person_ref: str,
        item: dict[str, Any],
        tariff_by_scope: dict[str, tuple[int, int]] | None = None,
    ) -> dict[str, Any] | None:
        """The only shape a viewer sees for one requestable row: no raw scope, no value."""
        from hushh_mcp.consent.scope_icons import normalize_or_infer_scope_icon

        scope = str(item.get("scope") or "")
        if not scope:
            return None
        domain = str(item.get("domain") or "") or None
        label = human_scope_label(scope, str(item.get("label") or ""))
        description = item.get("description")
        pricing = (tariff_by_scope or {}).get(scope)
        projection: dict[str, Any] = {
            "scopeRef": _scope_ref(public_person_ref, scope),
            "label": label,
            "description": description,
            "domain": domain,
            "domainLabel": human_domain_label(domain),
            "iconName": normalize_or_infer_scope_icon(
                icon_name=str(item.get("icon_name") or item.get("iconName") or "") or None,
                domain=domain,
                scope=scope,
                label=label,
                description=str(description or "") or None,
            ),
            # C7: the one server-side authority; a stored tag only escalates.
            "sensitivity": scope_sensitivity(scope, [item.get("sensitivity")]),
            "wildcard": bool(item.get("wildcard")),
            "pathSegments": [part for part in scope.split(".")[2:] if part != "*"],
        }
        if pricing is not None:
            projection["priceCents"] = pricing[0]
            projection["baseDurationHours"] = pricing[1]
        return projection

    async def get_requestable_catalog(
        self, *, viewer_user_id: str, public_person_ref: str
    ) -> dict[str, Any]:
        """Who this person is and what the viewer may ask them for. Labels only.

        The lean read behind One's proposal: unlike ``get_viewer_profile`` it
        loads no grants, request history or consent statuses, because choosing
        what to ask needs none of them and every query here is on the chat's
        critical path.
        """
        row = await asyncio.to_thread(self._profile_row, public_person_ref)
        subject_user_id = str(row.get("user_id") or "")
        if not subject_user_id or subject_user_id == viewer_user_id:
            raise PersonProfileNotFoundError("Person profile was not found.")
        scope_items, tariff_map = await asyncio.gather(
            asyncio.to_thread(self._requestable_scope_entries, viewer_user_id, subject_user_id),
            self._subject_tariff_map(subject_user_id),
        )
        scopes = [
            projection
            for item in presentable_scope_entries(scope_items)
            if (projection := self._scope_projection(public_person_ref, item, tariff_map))
            is not None
        ]
        return {**self._public_projection(row), "requestableScopes": scopes}

    async def search_scope_catalog(
        self,
        *,
        viewer_user_id: str,
        public_person_ref: str,
        query: str = "",
        page: int = 1,
        limit: int = 20,
        catalog_revision: str = "",
    ) -> dict[str, Any]:
        """Server-side search over human labels and synonyms, paged (Contract C4).

        "restaurant" finds Food. Each hit carries a readable ``why``. Items
        carry an opaque ``scopeRef`` only; the raw scope never leaves the
        server, and ``resolve_scope_refs`` re-checks every ref at request time.
        """
        row = await asyncio.to_thread(self._profile_row, public_person_ref)
        subject_user_id = str(row.get("user_id") or "")
        if not subject_user_id or subject_user_id == viewer_user_id:
            raise PersonProfileNotFoundError("Person profile was not found.")
        scope_items = await asyncio.to_thread(
            self._requestable_scope_entries, viewer_user_id, subject_user_id
        )
        page_result = ConnectionsService.page_information_scope_entries(
            scope_items,
            page=page,
            limit=limit,
            catalog_revision=catalog_revision,
            # Presentation filter inside the ranker: the revision still digests
            # the full catalog, so paging stays consistent with validation.
            ranker=lambda entries: search_scope_entries(presentable_scope_entries(entries), query),
        )
        items = []
        for item in page_result["items"]:
            projection = self._scope_projection(public_person_ref, item)
            if projection is None:
                continue
            # ``scope`` mirrors the proposal's C4 field: the same opaque ref,
            # never the raw ``attr.*`` string.
            projection["scope"] = projection["scopeRef"]
            if item.get("why"):
                projection["why"] = item["why"]
            items.append(projection)
        return {
            "person": {
                "personRef": public_person_ref,
                "displayName": self._public_projection(row)["displayName"],
            },
            "query": query,
            "items": items,
            **{key: value for key, value in page_result.items() if key not in {"items", "domains"}},
            "domains": [
                {**domain, "label": human_domain_label(domain.get("domain"))}
                for domain in page_result.get("domains") or []
            ],
        }

    async def get_viewer_profile(
        self,
        *,
        viewer_user_id: str,
        public_person_ref: str,
        catalog_page: int | None = None,
        catalog_revision: str = "",
        catalog_query: str = "",
        catalog_domain: str = "",
    ) -> dict[str, Any]:
        row = await asyncio.to_thread(self._live_profile_row, public_person_ref)
        subject_user_id = str(row.get("user_id") or "")
        if not subject_user_id or subject_user_id == viewer_user_id:
            raise PersonProfileNotFoundError("Person profile was not found.")

        scope_items, tariff_map = await asyncio.gather(
            asyncio.to_thread(self._requestable_scope_entries, viewer_user_id, subject_user_id),
            self._subject_tariff_map(subject_user_id),
        )
        scope_by_name: dict[str, dict[str, Any]] = {}
        for item in scope_items:
            scope = str(item.get("scope") or "")
            if not scope:
                continue
            projection = self._scope_projection(public_person_ref, item, tariff_map)
            if projection is None:
                continue
            scope_by_name[scope] = projection
        # The complete map above names grants; the listing a person reads is
        # the presentable catalog (no app state, one row per label).
        scopes = [
            scope_by_name[str(item["scope"])]
            for item in presentable_scope_entries(scope_items)
            if str(item.get("scope") or "") in scope_by_name
        ]

        catalog = None
        if catalog_page is not None:
            # Keep the complete authority map for grant labels and exact
            # mutation validation. Only the discovery projection is paged.
            page = ConnectionsService.page_information_scope_entries(
                scope_items,
                page=catalog_page,
                catalog_revision=catalog_revision,
                ranker=lambda entries: rank_scope_matches(
                    presentable_scope_entries(entries),
                    query=catalog_query,
                    domain=catalog_domain,
                    limit=None,
                ),
            )
            scopes = [scope_by_name[item["scope"]] for item in page["items"]]
            catalog = {key: value for key, value in page.items() if key != "items"}

        viewer_ref_row = await asyncio.to_thread(
            self._execute_one,
            """
            SELECT public_person_ref
            FROM actor_profiles
            WHERE user_id = :viewer_user_id
            LIMIT 1
            """,
            {"viewer_user_id": viewer_user_id},
        )
        viewer_ref = str((viewer_ref_row or {}).get("public_person_ref") or "")
        grants = []
        if viewer_ref:
            active = await self._consent_db.get_active_tokens(
                subject_user_id,
                agent_id=requester_principal(viewer_ref),
            )
            export_revisions = await self._consent_db.get_active_token_export_revisions(
                [str(grant.get("token_id") or "") for grant in active]
            )
            active_request_ids = [
                str(grant["request_id"]) for grant in active if grant.get("request_id")
            ]
            bundle_rows = (
                await asyncio.to_thread(
                    lambda: (
                        get_db()
                        .execute_raw(
                            """
                        SELECT item.request_id, bundle.bundle_id
                        FROM one_information_request_items item
                        JOIN one_information_request_bundles bundle
                          ON bundle.bundle_id = item.bundle_id
                        WHERE item.request_id = ANY(:request_ids)
                          AND bundle.requester_user_id = :viewer
                          AND bundle.subject_user_id = :subject
                        """,
                            {
                                "request_ids": active_request_ids,
                                "viewer": viewer_user_id,
                                "subject": subject_user_id,
                            },
                        )
                        .data
                        or []
                    )
                )
                if active_request_ids
                else []
            )
            bundle_by_request = {
                str(item["request_id"]): str(item["bundle_id"]) for item in bundle_rows
            }
            # The same one-item-per-share rule as the requester's Profile list
            # (``list_granted_shares``), so the person page and Profile match.
            active = collapse_covered_shares(
                active,
                scope_of=lambda grant: str(grant.get("scope") or ""),
                person_of=lambda _grant: subject_user_id,
                openable_of=lambda grant: (
                    bool(grant.get("token_id"))
                    and str(grant.get("request_id") or "") in bundle_by_request
                ),
            )
            from hushh_mcp.consent.scope_icons import normalize_or_infer_scope_icon

            for grant in active:
                raw_grant_scope = str(grant.get("scope") or "")
                scope_projection = scope_by_name.get(raw_grant_scope)
                token_id = str(grant.get("token_id") or "")
                grant_label = (scope_projection or {}).get("label") or (
                    human_scope_label(raw_grant_scope, None)
                    if raw_grant_scope
                    else "Shared information"
                )
                grant_domain = (scope_projection or {}).get("domain") or (
                    raw_grant_scope.split(".")[1]
                    if raw_grant_scope.startswith("attr.") and len(raw_grant_scope.split(".")) >= 2
                    else None
                )
                grants.append(
                    {
                        "scopeRef": (scope_projection or {}).get("scopeRef")
                        or (
                            _scope_ref(public_person_ref, raw_grant_scope)
                            if raw_grant_scope
                            else None
                        ),
                        "label": grant_label,
                        "domain": grant_domain,
                        "iconName": (scope_projection or {}).get("iconName")
                        or normalize_or_infer_scope_icon(
                            domain=grant_domain,
                            scope=raw_grant_scope,
                            label=grant_label,
                        ),
                        "sensitivity": scope_sensitivity(
                            raw_grant_scope,
                            [(scope_projection or {}).get("sensitivity")],
                        ),
                        "requestId": grant.get("request_id"),
                        "bundleId": bundle_by_request.get(str(grant.get("request_id") or "")),
                        "issuedAt": grant.get("issued_at"),
                        "expiresAt": grant.get("expires_at"),
                        "status": "granted",
                        "encryptedExportAvailable": bool(token_id),
                        "exportRevision": export_revisions.get(token_id),
                    }
                )
            grants.sort(
                key=lambda grant: share_order_key(
                    grant.get("label"), grant.get("issuedAt"), grant.get("requestId")
                )
            )

        request_rows = await asyncio.to_thread(
            lambda: [
                dict(item)
                for item in (
                    get_db()
                    .execute_raw(
                        """
                        SELECT * FROM (
                            SELECT bundle.bundle_id, bundle.purpose,
                                   bundle.duration_seconds, bundle.created_at,
                                   bundle.cancelled_at, item.request_id,
                                   item.scope_ref, item.scope, item.label, item.sensitivity,
                                   NULL::TEXT AS answer_status,
                                   NULL::TIMESTAMPTZ AS answer_expires_at,
                                   item.created_at AS item_created_at
                            FROM one_information_request_bundles bundle
                            JOIN one_information_request_items item
                              ON item.bundle_id = bundle.bundle_id
                            WHERE bundle.requester_user_id = :viewer
                              AND bundle.subject_user_id = :subject
                            UNION ALL
                            SELECT answer.request_id AS bundle_id,
                                   answer.question AS purpose,
                                   GREATEST(
                                       0,
                                       COALESCE(
                                           EXTRACT(EPOCH FROM (answer.expires_at - answer.created_at))::INTEGER,
                                           0
                                       )
                                   ) AS duration_seconds,
                                   answer.created_at,
                                   answer.cancelled_at,
                                   answer.request_id::TEXT AS request_id,
                                   'answer_request' AS scope_ref,
                                   'answer_request' AS scope,
                                   answer.question AS label,
                                   'standard' AS sensitivity,
                                   answer.status AS answer_status,
                                   answer.expires_at AS answer_expires_at,
                                   answer.created_at AS item_created_at
                            FROM pkm_answer_requests answer
                            WHERE answer.requester_user_id = :viewer
                              AND answer.owner_user_id = :subject
                        ) combined
                        ORDER BY combined.created_at DESC, combined.item_created_at
                        LIMIT 100
                        """,
                        {"viewer": viewer_user_id, "subject": subject_user_id},
                    )
                    .data
                    or []
                )
            ]
        )
        request_history = []
        now_ms = int(time.time() * 1000)
        request_ids = [
            str(item["request_id"])
            for item in request_rows
            if item.get("request_id") and not item.get("answer_status")
        ]
        batch_status_loader = getattr(self._consent_db, "get_request_statuses", None)
        has_batch_status_loader = callable(batch_status_loader)
        if has_batch_status_loader and request_ids:
            statuses = await batch_status_loader(subject_user_id, request_ids)
        else:
            statuses = {}
        for item in request_rows:
            request_id = str(item["request_id"])
            answer_status = item.get("answer_status")
            if answer_status:
                raw_expires = item.get("answer_expires_at")
                if isinstance(raw_expires, datetime):
                    expires_at = int(raw_expires.timestamp() * 1000)
                elif isinstance(raw_expires, str) and raw_expires:
                    try:
                        expires_at = int(datetime.fromisoformat(raw_expires).timestamp() * 1000)
                    except ValueError:
                        expires_at = None
                else:
                    expires_at = None
                state = {
                    "answered": "granted",
                    "approved": "pending",
                    "answering": "pending",
                    "awaiting_owner": "pending",
                    "awaiting_owner_engagement": "pending",
                    "pending_resolution": "pending",
                    "declined": "denied",
                    "not_found": "denied",
                    "cancelled": "cancelled",
                    "revoked": "revoked",
                    "expired": "expired",
                }.get(str(answer_status), "pending")
                if state == "pending" and expires_at and expires_at <= now_ms:
                    state = "expired"
                if item.get("cancelled_at") and state == "pending":
                    state = "cancelled"
                label = str(item.get("label") or item.get("purpose") or "Question")
                sensitivity = str(item.get("sensitivity") or "standard")
            else:
                if has_batch_status_loader:
                    status = statuses.get(request_id)
                else:
                    status = await self._consent_db.get_request_status(subject_user_id, request_id)
                action = str((status or {}).get("action") or "REQUESTED")
                expires_at = (status or {}).get("expires_at")
                state = {
                    "CONSENT_GRANTED": "granted",
                    "CONSENT_DENIED": "denied",
                    "CANCELLED": "cancelled",
                    "REVOKED": "revoked",
                    "TIMEOUT": "expired",
                }.get(action, "pending")
                if state == "pending" and expires_at and int(expires_at) <= now_ms:
                    state = "expired"
                if state == "granted" and expires_at and int(expires_at) <= now_ms:
                    state = "expired"
                if item.get("cancelled_at") and state == "pending":
                    state = "cancelled"
                label = human_scope_label(str(item.get("scope") or ""), item.get("label"))
                sensitivity = scope_sensitivity(
                    str(item.get("scope") or ""), [item.get("sensitivity")]
                )
            request_history.append(
                {
                    "bundleId": str(item["bundle_id"]),
                    "requestId": item["request_id"],
                    "scopeRef": item["scope_ref"],
                    # Human, never the stored "Tax Record Domain" (run 4, S3).
                    "label": label,
                    "sensitivity": sensitivity,
                    "purpose": item["purpose"],
                    "durationSeconds": item["duration_seconds"],
                    "createdAt": str(item.get("created_at") or "") or None,
                    "expiresAt": expires_at,
                    "status": state,
                }
            )

        relationship = await asyncio.to_thread(self._relationship, viewer_user_id, subject_user_id)
        contact_email = None
        contact_phone_number = None
        if relationship["status"] == "connected":
            # Recheck the edge when reading identity: a profile URL or a
            # relationship that was just removed grants no contact access.
            contact_row = await asyncio.to_thread(
                self._execute_one,
                """
                SELECT identity.email, identity.phone_number, identity.phone_verified
                FROM connections edge
                JOIN actor_identity_cache identity ON identity.user_id = :subject
                WHERE edge.status = 'active'
                  AND edge.user_a_id = LEAST(:viewer, :subject)
                  AND edge.user_b_id = GREATEST(:viewer, :subject)
                  AND NOT EXISTS (
                    SELECT 1 FROM account_deletion_tombstones deletion
                    WHERE deletion.user_id_hash =
                        'sha256:' || encode(sha256(convert_to(:subject, 'UTF8')), 'hex')
                  )
                LIMIT 1
                """,
                {"viewer": viewer_user_id, "subject": subject_user_id},
            )
            contact_email = str((contact_row or {}).get("email") or "").strip() or None
            phone = str((contact_row or {}).get("phone_number") or "").strip()
            if (contact_row or {}).get("phone_verified") is True and re.fullmatch(
                r"\+[1-9][0-9]{1,14}", phone
            ):
                contact_phone_number = phone
        return {
            **self._public_projection(row),
            "relationship": relationship,
            "contactEmail": contact_email,
            "contactPhoneNumber": contact_phone_number,
            "requestableScopes": scopes,
            **({"scopeCatalog": catalog} if catalog is not None else {}),
            "grants": grants,
            "requestHistory": request_history,
        }


__all__ = [
    "PersonProfileNotFoundError",
    "PersonProfileService",
    "requester_principal",
]
