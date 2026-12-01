"""Lifecycle for a paid answer: ask, resolve, approve, answer, deliver.

Ownership split, which is the whole point of this module:

* The **resolver agent** decides which scopes a question needs. That is a
  semantic judgement and this module never substitutes for it; when the stage
  does not run, the request is marked ``resolution_mode='skipped'`` with a
  reason so an absent intelligence is visible in the trace instead of looking
  like a confident resolution.
* **Deterministic code** then narrows, never widens
  (``answer_scope_resolution.validate_resolved_scopes``), enforces the
  connection gate, fixes the terms digest at approval, and gates delivery on a
  verified payment. Those are authority guards, which
  ``backend-semantic-boundary.md`` keeps deterministic by design.

Nothing here decrypts anything. The answer is produced on the owner's unlocked
device and arrives as a sealed envelope; this module stores ciphertext and
revision numbers only.
"""

from __future__ import annotations

import asyncio
import json
import logging
import time
from datetime import UTC, date, datetime
from typing import Any
from uuid import UUID

from sqlalchemy import text

from hushh_mcp.consent.answer_scope_resolution import (
    canonical_question,
    compute_terms_digest,
    validate_resolved_scopes,
)
from hushh_mcp.consent.requestable_scope_policy import is_scope_requestable_by_others
from hushh_mcp.services.answer_composition_receipt import (
    COMPOSITION_RECEIPT_KEY,
    COMPOSITION_TERMS_KEY,
    CompositionReceiptError,
    verify_composition_receipt,
)
from hushh_mcp.services.external_connector_lifecycle_store import (
    ExternalConnectorLifecycleStore,
)
from hushh_mcp.services.pkm_answer_payment_service import (
    PkmAnswerPaymentService,
    valid_answer_price_cents,
)
from hushh_mcp.services.pkm_answer_receiving_queries import (
    ACTIVE_RECIPIENT_KEY_FOR_USER,
    ANSWERABLE_WITH_RECIPIENT,
    PARTICIPANT_STATE,
    STAGE_RECIPIENT_DELIVERY,
)
from hushh_mcp.services.pkm_answer_work_worker import file_refund

logger = logging.getLogger(__name__)

MIN_QUESTION_CHARS = 8
MAX_QUESTION_CHARS = 2000
VALID_ENGAGEMENT_MODES = frozenset({"immediate", "owner_deferred"})
VALID_FORMAT_PREFERENCES = frozenset({"pdf", "structured", "either"})
VAULT_BLOB_TERMS_KEY = "_vault_blob_terms"

_KNOWN_INSTITUTIONS: tuple[tuple[str, str], ...] = (
    ("charles schwab", "Charles Schwab"),
    ("schwab", "Charles Schwab"),
    ("fidelity", "Fidelity"),
    ("vanguard", "Vanguard"),
    ("interactive brokers", "Interactive Brokers"),
    ("ibkr", "Interactive Brokers"),
    ("morgan stanley", "Morgan Stanley"),
    ("e*trade", "E*TRADE"),
    ("etrade", "E*TRADE"),
    ("robinhood", "Robinhood"),
    ("coinbase", "Coinbase"),
    ("jpmorgan", "JPMorgan Chase"),
    ("chase", "Chase"),
    ("bank of america", "Bank of America"),
    ("merrill", "Merrill"),
    ("wealthfront", "Wealthfront"),
    ("betterment", "Betterment"),
    ("altruist", "Altruist"),
)


def infer_institution_from_question(question: str | None) -> str:
    """Derive a clean custodian/institution display label from the request text."""
    lowered = str(question or "").lower()
    for needle, canonical in _KNOWN_INSTITUTIONS:
        if needle in lowered:
            return canonical
    return "Brokerage"


class AnswerRequestError(RuntimeError):
    """Safe error code. Never carries SQL, credentials or PKM values."""


def _validate_engagement_mode(value: str | None) -> str:
    mode = "immediate" if value is None else str(value).strip()
    if mode not in VALID_ENGAGEMENT_MODES:
        raise AnswerRequestError("invalid_engagement_mode")
    return mode


def _validate_format_preference(value: str | None) -> str:
    pref = "either" if value is None else str(value).strip()
    if pref not in VALID_FORMAT_PREFERENCES:
        raise AnswerRequestError("invalid_format_preference")
    return pref


def _validate_offered_amount_cents(value: int | None) -> int | None:
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, int) or not (0 <= value <= 1_000_000):
        raise AnswerRequestError("invalid_price")
    return value


def _validate_vault_blob_ref(value: Any) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise AnswerRequestError("invalid_vault_blob")
    file_id = str(value.get("fileId") or "").strip()
    file_name = str(value.get("fileName") or "").strip()
    sha256 = str(value.get("sha256") or "").strip().lower()
    raw_bytes = value.get("bytes")
    institution = str(value.get("institution") or "").strip()[:120]
    scope_label = str(
        value.get("scopeLabel")
        or (f"Brokerage Statements - {institution}" if institution else "Vault Documents")
    ).strip()[:160]
    if (
        not (1 <= len(file_id) <= 128)
        or not (1 <= len(file_name) <= 255)
        or len(sha256) != 64
        or any(ch not in "0123456789abcdef" for ch in sha256)
        or isinstance(raw_bytes, bool)
        or not isinstance(raw_bytes, int)
        or not (1 <= raw_bytes <= 50 * 1024 * 1024)
    ):
        raise AnswerRequestError("invalid_vault_blob")
    return {
        "fileId": file_id,
        "fileName": file_name,
        "sha256": sha256,
        "bytes": raw_bytes,
        "institution": institution or None,
        "scopeLabel": scope_label,
    }


def _optional_period_date(value: str | None) -> str | None:
    """Omitted dates are valid; supplied dates must be real ISO calendar dates."""
    if value is None or value == "":
        return None
    if not isinstance(value, str):
        raise AnswerRequestError("invalid_period")
    try:
        if date.fromisoformat(value).isoformat() != value:
            raise ValueError("non-canonical date")
    except ValueError:
        raise AnswerRequestError("invalid_period") from None
    return value


class PkmAnswerRequestService(ExternalConnectorLifecycleStore):
    def __init__(self, db=None, *, resolver=None, catalog_reader=None):
        super().__init__(db)
        # Injected so the semantic stage can be supplied by the agent runtime
        # and replaced in tests. `None` means the stage is unavailable, which
        # is recorded as a skip rather than silently keyword-matched.
        self._resolver = resolver
        self._catalog_reader = catalog_reader

    async def _catalog(self, requester_user_id: str, owner_user_id: str) -> list[dict[str, Any]]:
        if self._catalog_reader is not None:
            return list(await self._catalog_reader(requester_user_id, owner_user_id))
        from hushh_mcp.services.connections_service import ConnectionsService

        # Canonical consent selectors come from the same safe, complete catalog
        # as the connected profile. Registry handles themselves are opaque IDs.
        async with asyncio.timeout(6):
            entries = await asyncio.to_thread(
                ConnectionsService().get_exact_requestable_scope_entries,
                requester_user_id,
                owner_user_id,
            )
        safe = [
            entry for entry in entries if is_scope_requestable_by_others(entry.get("scope", ""))
        ]
        # Answer-owned selectors, not a new general Consent catalog. These
        # public account fields and optional owner-stated facts need no KYC.
        # Values remain private; preparation proves availability before Pay.
        known = {entry["scope"] for entry in safe}
        for path, label in (
            ("full_name", "Name"),
            ("profile_photo_url", "Profile photo"),
            ("declared_age", "Age (if recorded)"),
            ("sex", "Sex (if provided)"),
            ("date_of_birth", "Date of birth (if recorded)"),
            ("citizenship", "Citizenship (if recorded)"),
        ):
            scope = f"attr.identity.identity_profile.{path}"
            if scope not in known:
                safe.append(
                    {
                        "scope": scope,
                        "domain": "identity",
                        "path": f"identity_profile.{path}",
                        "label": label,
                    }
                )
        # Keep canonical identity facts visible even for large finance catalogs.
        canonical = {
            f"attr.identity.identity_profile.{path}": label
            for path, label in (
                ("full_name", "Name (current saved legal name or canonical account name)"),
                (
                    "declared_age",
                    "Age (current age in years derived from validated date of birth; never date of birth)",
                ),
                ("sex", "Sex (explicitly saved only)"),
                ("profile_photo_url", "Profile photo (authorised canonical photo)"),
            )
        }
        return [
            {**entry, "label": canonical.get(entry["scope"], entry.get("label", ""))}
            for entry in sorted(
                safe, key=lambda entry: (entry["scope"] not in canonical, entry["scope"])
            )
        ]

    # ------------------------------------------------------------------ gate

    @staticmethod
    def _require_active_connection(connection, owner_user_id: str, requester_user_id: str) -> None:
        """Any active connection may ask. No trust tier, no connector setup.

        Mirrors ``DriveSharingStore._relationship``: the presence of an active
        row in ``connections`` is the entire gate, and its absence fails closed.
        """
        if owner_user_id == requester_user_id:
            raise AnswerRequestError("no_self_request")
        row = (
            connection.execute(
                text(
                    """SELECT id FROM connections WHERE status = 'active'
                   AND ((user_a_id = :owner AND user_b_id = :requester)
                     OR (user_a_id = :requester AND user_b_id = :owner))
                   FOR SHARE"""
                ),
                {"owner": owner_user_id, "requester": requester_user_id},
            )
            .mappings()
            .first()
        )
        if row is None:
            raise AnswerRequestError("connection_required")

    # ------------------------------------------------------------------ feed

    @staticmethod
    def _feed(
        connection,
        *,
        user_id: str,
        event_type: str,
        request_id: str,
        status: str | None = None,
    ) -> None:
        """Project one answer-lane milestone into the person's Feed.

        Plaintext boundary matches the Drive projection (migration 246): a
        closed event type, the opaque request id and a coarse status. The
        question text, the scopes and the answer never appear here, because
        `feed_events.metadata` is server-readable and this lane's content is
        not.
        """
        started = time.monotonic()
        connection.execute(
            text(
                """INSERT INTO feed_events
                   (user_id, source_domain, event_type, metadata, source_row_id)
                   VALUES (:user, 'consent', :event, CAST(:meta AS JSONB), :row)
                   ON CONFLICT (user_id, source_domain, event_type, source_row_id)
                   WHERE source_row_id IS NOT NULL DO UPDATE
                   SET metadata=EXCLUDED.metadata, created_at=clock_timestamp(), read_at=NULL
                   WHERE feed_events.metadata IS DISTINCT FROM EXCLUDED.metadata"""
            ),
            {
                "user": user_id,
                "event": event_type,
                # The opaque request UUID travels so the Feed row can link to
                # the right card. Still no question, scopes or answer.
                "meta": json.dumps(
                    {"lane": "answer_request", "request_id": request_id, "status": status}
                    if status
                    else {"lane": "answer_request", "request_id": request_id}
                ),
                "row": f"answer_request:{request_id}",
            },
        )

        logger.info(
            "answer.lifecycle request=%s stage=feed_publish duration_ms=%.2f",
            request_id,
            (time.monotonic() - started) * 1000,
        )

    # --------------------------------------------------------------- create

    async def create(
        self,
        *,
        requester_user_id: str,
        owner_user_id: str,
        question: str,
        period_start: str | None = None,
        period_end: str | None = None,
        client_request_id: str | None = None,
        engagement_mode: str = "immediate",
        format_preference: str = "either",
        offered_amount_cents: int | None = None,
        remind_monthly: bool = False,
    ) -> dict[str, Any]:
        text_question = canonical_question(question)
        if client_request_id is not None:
            try:
                client_request_id = str(UUID(client_request_id))
            except (TypeError, ValueError):
                raise AnswerRequestError("invalid_request_key") from None
        if not MIN_QUESTION_CHARS <= len(text_question) <= MAX_QUESTION_CHARS:
            raise AnswerRequestError("invalid_question")
        period_start = _optional_period_date(period_start)
        period_end = _optional_period_date(period_end)
        if (period_start is None) != (period_end is None):
            raise AnswerRequestError("invalid_period")
        if period_start and period_end and period_start > period_end:
            raise AnswerRequestError("invalid_period")
        mode = _validate_engagement_mode(engagement_mode)
        pref = _validate_format_preference(format_preference)
        offered = _validate_offered_amount_cents(offered_amount_cents)
        remind = bool(remind_monthly)
        initial_status = (
            "awaiting_owner_engagement" if mode == "owner_deferred" else "pending_resolution"
        )

        started = time.monotonic()

        def insert(connection):
            self._require_active_connection(connection, owner_user_id, requester_user_id)
            row = (
                connection.execute(
                    text(
                        """INSERT INTO pkm_answer_requests
                       (request_id, owner_user_id, requester_user_id, question,
                        period_start, period_end, status, engagement_mode,
                        format_preference, offered_amount_cents, remind_monthly)
                       VALUES (COALESCE(CAST(:retry_id AS UUID), gen_random_uuid()),
                               :owner, :requester, :question, :start, :end, :status,
                               :engagement_mode, :format_preference, :offered_amount_cents,
                               :remind_monthly)
                       ON CONFLICT (request_id) DO NOTHING
                       RETURNING request_id"""
                    ),
                    {
                        "owner": owner_user_id,
                        "retry_id": client_request_id,
                        "requester": requester_user_id,
                        "question": text_question,
                        "start": period_start,
                        "end": period_end,
                        "status": initial_status,
                        "engagement_mode": mode,
                        "format_preference": pref,
                        "offered_amount_cents": offered,
                        "remind_monthly": remind,
                    },
                )
                .mappings()
                .first()
            )
            if row is None:
                previous = (
                    connection.execute(
                        text("""SELECT request_id, owner_user_id, requester_user_id,
                    question, period_start, period_end FROM pkm_answer_requests WHERE request_id = CAST(:id AS UUID)"""),
                        {"id": client_request_id},
                    )
                    .mappings()
                    .first()
                )
                if previous is None or (
                    previous["owner_user_id"] != owner_user_id
                    or previous["requester_user_id"] != requester_user_id
                    or previous["question"] != text_question
                    or (
                        str(previous["period_start"])
                        if previous["period_start"] is not None
                        else None
                    )
                    != period_start
                    or (str(previous["period_end"]) if previous["period_end"] is not None else None)
                    != period_end
                ):
                    raise AnswerRequestError("retry_conflict")
                return str(previous["request_id"])
            request_id = str(row["request_id"])
            self._feed(
                connection,
                user_id=owner_user_id,
                event_type="answer_request_received",
                request_id=request_id,
                status=initial_status,
            )
            return request_id

        request_id = await self._transaction(insert)
        logger.info(
            "answer.lifecycle request=%s stage=request_create mode=%s status=%s duration_ms=%.2f",
            request_id,
            mode,
            initial_status,
            (time.monotonic() - started) * 1000,
        )
        if mode == "owner_deferred":
            return {
                "requestId": request_id,
                "status": initial_status,
                "engagementMode": mode,
            }
        return {"requestId": request_id}

    async def engage_by_owner(
        self,
        *,
        request_id: str,
        owner_user_id: str,
        requester_name: str = "Your connection",
        institution_name: str | None = None,
    ) -> dict[str, Any]:
        """Explicit owner tap on Check with One unlocks intelligence from 0-token arrival."""
        from hushh_mcp.one_adk.morphy_a2ui import build_fulfillment_choice_surface

        def engage(connection):
            row = self._row(
                connection,
                """SELECT request_id, owner_user_id, requester_user_id, question, status,
                          format_preference, offered_amount_cents
                   FROM pkm_answer_requests
                   WHERE request_id = :request AND owner_user_id = :owner FOR UPDATE""",
                {"request": request_id, "owner": owner_user_id},
            )
            if row is None:
                raise AnswerRequestError("request_unavailable")
            if row["status"] != "awaiting_owner_engagement":
                raise AnswerRequestError("request_not_engageable")
            self._require_active_connection(connection, owner_user_id, row["requester_user_id"])
            recipient_key = self._row(
                connection,
                ACTIVE_RECIPIENT_KEY_FOR_USER,
                {"requester": row["requester_user_id"]},
            )
            connection.execute(
                text(
                    """UPDATE pkm_answer_requests
                       SET status = 'pending_resolution',
                           updated_at = clock_timestamp()
                       WHERE request_id = :request"""
                ),
                {"request": request_id},
            )
            return {
                "question": row["question"],
                "format_preference": row["format_preference"] or "either",
                "offered_amount_cents": row["offered_amount_cents"],
                "recipient_key": (
                    {
                        "keyId": recipient_key["key_id"],
                        "publicKeyJwk": recipient_key["public_key_jwk"],
                        "algorithm": recipient_key["algorithm"],
                    }
                    if recipient_key
                    else None
                ),
            }

        details = await self._transaction(engage)
        fmt = details["format_preference"]
        if fmt not in ("pdf", "structured", "either"):
            fmt = "either"
        resolved_institution = (
            institution_name.strip()[:120]
            if isinstance(institution_name, str) and institution_name.strip()
            else infer_institution_from_question(details["question"])
        )
        return {
            "accepted": True,
            "requestId": request_id,
            "status": "pending_resolution",
            "institutionName": resolved_institution,
            "recipientKey": details["recipient_key"],
            "fulfillmentSurface": build_fulfillment_choice_surface(
                request_id=request_id,
                requester_name=requester_name,
                institution_name=resolved_institution,
                format_preference=fmt,
            ),
        }

    async def stage_vault_blob_release(
        self,
        *,
        owner_user_id: str,
        request_id: str,
        vault_blob_ref: dict[str, Any],
        release_price_cents: int = 0,
        remind_monthly: bool = False,
        envelope: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """Bind an owner-encrypted Vault Blob PDF to an open-ended request for $0 or paid release.

        Enforces Single-Allow Zero-Knowledge Escrow: both free ($0) and priced (>$0)
        releases require a real ECDH-P256-AES256-GCM envelope sealed against an active
        marketplace recipient key owned by the requester, so $0 unlocks immediately and
        >$0 unlocks atomically on verified Stripe settlement with zero second owner click.
        """
        blob = _validate_vault_blob_ref(vault_blob_ref)
        if isinstance(release_price_cents, bool) or not isinstance(release_price_cents, int):
            raise AnswerRequestError("invalid_price")
        if release_price_cents != 0 and not valid_answer_price_cents(release_price_cents):
            raise AnswerRequestError("invalid_price")

        if not isinstance(envelope, dict):
            raise AnswerRequestError("invalid_envelope")
        for required_key in (
            "recipientKeyId",
            "ciphertext",
            "iv",
            "senderEphemeralPublicKeyJwk",
        ):
            if not envelope.get(required_key):
                raise AnswerRequestError("invalid_envelope")
        if not isinstance(envelope.get("senderEphemeralPublicKeyJwk"), dict):
            raise AnswerRequestError("invalid_envelope")
        if any(key in envelope for key in ("plaintext", "answer", "value")):
            raise AnswerRequestError("invalid_envelope")
        if envelope.get("algorithm", "ECDH-P256-AES256-GCM") != "ECDH-P256-AES256-GCM":
            raise AnswerRequestError("invalid_envelope")

        def write(connection):
            row = self._row(
                connection,
                """SELECT request_id, owner_user_id, requester_user_id, question, status
                   FROM pkm_answer_requests
                   WHERE request_id = :request AND owner_user_id = :owner FOR UPDATE""",
                {"request": request_id, "owner": owner_user_id},
            )
            if row is None:
                raise AnswerRequestError("request_unavailable")
            if row["status"] not in {
                "awaiting_owner_engagement",
                "pending_resolution",
                "awaiting_owner",
            }:
                raise AnswerRequestError("request_not_approvable")
            self._require_active_connection(connection, owner_user_id, row["requester_user_id"])

            recipient = self._row(
                connection,
                """SELECT key_id FROM marketplace_recipient_keys
                   WHERE user_id = :requester AND key_id = :key AND status = 'active' FOR SHARE""",
                {"requester": row["requester_user_id"], "key": str(envelope["recipientKeyId"])},
            )
            if recipient is None:
                raise AnswerRequestError("invalid_envelope")

            terms_digest = compute_terms_digest(
                owner_user_id=owner_user_id,
                requester_user_id=row["requester_user_id"],
                question=row["question"],
                scopes=[f"vault_blob:{blob['sha256']}"],
                amount_cents=release_price_cents,
            )
            next_status = "answered" if release_price_cents == 0 else "approved"
            connection.execute(
                text(
                    """UPDATE pkm_answer_requests
                       SET status = :status,
                           amount_cents = :amount,
                           terms_digest = :digest,
                           approved_at = clock_timestamp(),
                           answered_at = CASE WHEN :status = 'answered' THEN clock_timestamp() ELSE answered_at END,
                           vault_blob_ref = CAST(:blob AS JSONB),
                           remind_monthly = :remind,
                           updated_at = clock_timestamp()
                       WHERE request_id = :request"""
                ),
                {
                    "request": request_id,
                    "status": next_status,
                    "amount": release_price_cents,
                    "digest": terms_digest,
                    "blob": json.dumps(blob),
                    "remind": bool(remind_monthly),
                },
            )
            revisions = {
                "vault_blob_sha256": blob["sha256"],
                VAULT_BLOB_TERMS_KEY: terms_digest,
            }
            connection.execute(
                text(
                    """INSERT INTO pkm_answer_deliveries
                       (request_id, recipient_key_id, ciphertext, iv,
                        sender_ephemeral_public_key_jwk, algorithm, source_revisions,
                        has_content, source_kind, vault_blob_ref)
                       VALUES (:request, :key_id, :ciphertext, :iv,
                               CAST(:pub AS JSONB), 'ECDH-P256-AES256-GCM',
                               CAST(:revisions AS JSONB), TRUE, 'vault_blob',
                               CAST(:blob AS JSONB))
                       ON CONFLICT (request_id) DO UPDATE SET
                         recipient_key_id = EXCLUDED.recipient_key_id,
                         ciphertext = EXCLUDED.ciphertext,
                         iv = EXCLUDED.iv,
                         sender_ephemeral_public_key_jwk = EXCLUDED.sender_ephemeral_public_key_jwk,
                         source_revisions = EXCLUDED.source_revisions,
                         has_content = TRUE,
                         source_kind = 'vault_blob',
                         vault_blob_ref = EXCLUDED.vault_blob_ref"""
                ),
                {
                    "request": request_id,
                    "key_id": str(envelope["recipientKeyId"]),
                    "ciphertext": str(envelope["ciphertext"]),
                    "iv": str(envelope["iv"]),
                    "pub": json.dumps(envelope["senderEphemeralPublicKeyJwk"]),
                    "revisions": json.dumps(revisions),
                    "blob": json.dumps(blob),
                },
            )
            self._feed(
                connection,
                user_id=row["requester_user_id"],
                event_type=(
                    "answer_delivered"
                    if next_status == "answered"
                    else "answer_request_payment_ready"
                ),
                request_id=request_id,
                status=next_status,
            )
            return {
                "requestId": request_id,
                "status": next_status,
                "amountCents": release_price_cents,
                "termsDigest": terms_digest,
                "vaultBlobRef": blob,
                "remindMonthly": bool(remind_monthly),
                "monthlyReminderPrompt": (
                    f"Remind me monthly to refresh {blob['scopeLabel']} ({blob['fileName']})."
                    if remind_monthly
                    else None
                ),
            }

        return await self._transaction(write)

    async def resolve_pending(self, *, request_id: str | None = None, max_jobs: int = 1) -> None:
        """Claim durable pending rows. Fast wakeups and the existing drain share leases."""

        def claim(connection):
            connection.execute(
                text("""UPDATE pkm_answer_requests
                SET status='awaiting_owner', resolution_mode='skipped',
                    resolution_skipped_reason='resolver_failed', resolution_lease_until=NULL,
                    updated_at=clock_timestamp()
                WHERE status='pending_resolution' AND resolution_attempts>=3
                  AND resolution_lease_until<clock_timestamp()""")
            )
            return [
                str(row[0])
                for row in connection.execute(
                    text("""
                UPDATE pkm_answer_requests SET resolution_lease_until=clock_timestamp()+interval '45 seconds',
                    resolution_attempts=resolution_attempts+1
                WHERE request_id IN (SELECT request_id FROM pkm_answer_requests
                    WHERE status='pending_resolution' AND expires_at>clock_timestamp()
                    AND (:request IS NULL OR request_id=CAST(:request AS uuid))
                    AND (resolution_lease_until IS NULL OR resolution_lease_until<clock_timestamp())
                    ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT :limit)
                RETURNING request_id"""),
                    {"request": request_id, "limit": max_jobs},
                )
            ]

        for identifier in await self._transaction(claim):
            try:
                async with asyncio.timeout(30):
                    await self.resolve_scopes(request_id=identifier)
            except Exception:
                # Bounded failure remains visible and explicitly retryable. A
                # killed process is recovered by the next drain after its lease.
                await self._transaction(
                    lambda connection, identifier=identifier: connection.execute(
                        text("""
                    UPDATE pkm_answer_requests SET status='awaiting_owner', resolution_mode='skipped',
                      resolution_skipped_reason='resolver_failed', resolution_lease_until=NULL,
                      updated_at=clock_timestamp() WHERE request_id=:request AND status='pending_resolution'
                """),
                        {"request": identifier},
                    )
                )
                logger.warning("answer.scope_resolution.failed request=%s", identifier)

    async def retry_resolution(self, *, request_id: str, owner_user_id: str) -> None:
        def retry(connection):
            row = self._row(
                connection,
                """SELECT * FROM pkm_answer_requests
                WHERE request_id=:request AND owner_user_id=:owner FOR UPDATE""",
                {"request": request_id, "owner": owner_user_id},
            )
            if row is None or row["status"] != "awaiting_owner" or row["amount_cents"] is not None:
                raise AnswerRequestError("request_not_resolvable")
            self._require_active_connection(connection, owner_user_id, row["requester_user_id"])
            connection.execute(
                text("""UPDATE pkm_answer_requests SET status='pending_resolution',
                resolution_mode=NULL, resolution_skipped_reason=NULL, resolution_lease_until=NULL, resolution_attempts=0,
                updated_at=clock_timestamp() WHERE request_id=:request"""),
                {"request": request_id},
            )
            connection.execute(
                text("DELETE FROM pkm_answer_request_scopes WHERE request_id=:request"),
                {"request": request_id},
            )

        await self._transaction(retry)

    # -------------------------------------------------------------- resolve

    async def resolve_scopes(
        self, *, request_id: str, catalog: list[dict[str, Any]] | None = None
    ) -> dict[str, Any]:
        """Run the semantic resolver, then narrow its proposal deterministically.

        A missing or failing resolver is recorded, not worked around. The owner
        can retry or decline but cannot price unresolved scopes; what must never
        happen is a keyword guess presented as if the agent had judged it.
        """

        def read(connection):
            request = self._row(
                connection,
                """SELECT request_id, owner_user_id, requester_user_id, question, status
                   FROM pkm_answer_requests WHERE request_id = :request""",
                {"request": request_id},
            )
            if request is None:
                raise AnswerRequestError("request_unavailable")
            return request

        started = time.monotonic()
        request = await self._transaction(read)
        if request["status"] != "pending_resolution":
            raise AnswerRequestError("request_not_resolvable")

        if catalog is None:
            catalog = await self._catalog(request["requester_user_id"], request["owner_user_id"])
        handles = [entry["scope"] for entry in catalog]
        labels = {
            entry["scope"]: entry.get("label") or "" for entry in catalog if entry.get("label")
        }

        proposed: list[str] = []
        mode = "agent"
        skipped_reason: str | None = None
        if self._resolver is None:
            mode, skipped_reason = "skipped", "resolver_unavailable"
        else:
            try:
                proposed = list(
                    await self._resolver.propose_scopes(
                        question=request["question"],
                        candidate_scopes=handles,
                        candidate_labels=labels,
                        user_id=request["owner_user_id"],
                    )
                )
            except Exception as error:  # noqa: BLE001 - a model failure is a skip, not a guess
                mode, skipped_reason = "skipped", "resolver_failed"
                logger.warning(
                    "answer_scope_resolution.skipped request=%s reason=%s error=%s",
                    request_id,
                    skipped_reason,
                    type(error).__name__,
                )

        # Failure never widens consent: no scopes means retry or decline only.
        resolution = validate_resolved_scopes(
            proposed,
            owner_catalog=handles,
            catalog_labels=labels,
        )
        if resolution.dropped:
            logger.info(
                "answer_scope_resolution.dropped request=%s count=%s reasons=%s",
                request_id,
                len(resolution.dropped),
                sorted({reason for _scope, reason in resolution.dropped}),
            )

        def persist(connection):
            current = self._row(
                connection,
                "SELECT status FROM pkm_answer_requests WHERE request_id=:request FOR UPDATE",
                {"request": request_id},
            )
            if current is None or current["status"] != "pending_resolution":
                raise AnswerRequestError("request_not_resolvable")
            self._require_active_connection(
                connection, request["owner_user_id"], request["requester_user_id"]
            )
            connection.execute(
                text("DELETE FROM pkm_answer_request_scopes WHERE request_id = :request"),
                {"request": request_id},
            )
            for scope in resolution.accepted:
                connection.execute(
                    text(
                        """INSERT INTO pkm_answer_request_scopes
                           (request_id, scope, label, approved)
                           VALUES (:request, :scope, :label, FALSE)"""
                    ),
                    {
                        "request": request_id,
                        "scope": scope,
                        "label": resolution.labels.get(scope),
                    },
                )
            connection.execute(
                text(
                    """UPDATE pkm_answer_requests
                       SET status = 'awaiting_owner', resolution_mode = :mode,
                           resolution_skipped_reason = :reason, resolution_lease_until = NULL, updated_at = clock_timestamp()
                       WHERE request_id = :request"""
                ),
                {"request": request_id, "mode": mode, "reason": skipped_reason},
            )

        await self._transaction(persist)
        logger.info(
            "answer.lifecycle request=%s stage=scope_resolve duration_ms=%.2f outcome=%s",
            request_id,
            (time.monotonic() - started) * 1000,
            mode,
        )
        return {
            "resolutionMode": mode,
            "skippedReason": skipped_reason,
            "proposedScopes": list(resolution.accepted),
            "droppedCount": len(resolution.dropped),
        }

    async def pending_for_owner(self, *, owner_user_id: str) -> list[dict[str, Any]]:
        """Questions awaiting this owner's review, with the resolved scopes.

        Carries `resolutionMode` so unresolved questions offer retry or decline.
        Also includes `awaiting_owner_engagement` zero-token arrivals with an
        inline Morphy-One A2UI arrival surface.
        """
        from hushh_mcp.one_adk.morphy_a2ui import build_owner_arrival_surface

        def read(connection):
            rows = (
                connection.execute(
                    text(
                        """SELECT request_id, requester_user_id, question, period_start,
                              period_end, status, engagement_mode, format_preference,
                              offered_amount_cents, remind_monthly, vault_blob_ref,
                              resolution_mode, resolution_skipped_reason,
                              created_at
                       FROM pkm_answer_requests
                       WHERE owner_user_id = :owner
                         AND status IN ('awaiting_owner_engagement', 'awaiting_owner', 'pending_resolution')
                       ORDER BY created_at"""
                    ),
                    {"owner": owner_user_id},
                )
                .mappings()
                .all()
            )
            out = []
            for row in rows:
                scopes = (
                    connection.execute(
                        text(
                            """SELECT scope, label FROM pkm_answer_request_scopes
                           WHERE request_id = :request ORDER BY scope"""
                        ),
                        {"request": str(row["request_id"])},
                    )
                    .mappings()
                    .all()
                )
                identity = (
                    self._row(
                        connection,
                        """SELECT display_name FROM actor_identity_cache
                           WHERE user_id = :uid LIMIT 1""",
                        {"uid": row["requester_user_id"]},
                    )
                    or {}
                )
                requester_name = str(identity.get("display_name") or "Connected person")
                engagement_mode = str(row.get("engagement_mode") or "immediate")
                format_pref = str(row.get("format_preference") or "either")
                offered_cents = row.get("offered_amount_cents")
                recipient_key = self._row(
                    connection,
                    ACTIVE_RECIPIENT_KEY_FOR_USER,
                    {"requester": row["requester_user_id"]},
                )
                entry: dict[str, Any] = {
                    "requestId": str(row["request_id"]),
                    "requesterUserId": row["requester_user_id"],
                    "requesterDisplayName": requester_name,
                    "question": row["question"],
                    "status": row["status"],
                    "engagementMode": engagement_mode,
                    "formatPreference": format_pref,
                    "offeredAmountCents": offered_cents,
                    "remindMonthly": bool(row.get("remind_monthly")),
                    "vaultBlobRef": row.get("vault_blob_ref"),
                    "institutionName": infer_institution_from_question(row["question"]),
                    "recipientKey": (
                        {
                            "keyId": recipient_key["key_id"],
                            "publicKeyJwk": recipient_key["public_key_jwk"],
                            "algorithm": recipient_key["algorithm"],
                        }
                        if recipient_key
                        else None
                    ),
                    "periodStart": row["period_start"].isoformat() if row["period_start"] else None,
                    "periodEnd": row["period_end"].isoformat() if row["period_end"] else None,
                    "resolutionMode": row["resolution_mode"],
                    "resolutionSkippedReason": row["resolution_skipped_reason"],
                    "proposedScopes": [
                        {"scope": item["scope"], "label": item["label"]} for item in scopes
                    ],
                }
                if (
                    engagement_mode == "owner_deferred"
                    and row["status"] == "awaiting_owner_engagement"
                ):
                    fmt_val = (
                        format_pref if format_pref in ("pdf", "structured", "either") else "either"
                    )
                    entry["arrivalSurface"] = build_owner_arrival_surface(
                        request_id=str(row["request_id"]),
                        requester_name=requester_name,
                        question=row["question"],
                        format_preference=fmt_val,
                        offered_amount_cents=int(offered_cents or 0),
                    )
                out.append(entry)
            return out

        return await self._transaction(read)

    # -------------------------------------------------------------- approve

    async def approve(
        self,
        *,
        owner_user_id: str,
        request_id: str,
        scopes: list[str],
        amount_cents: int,
        model_processing_consent: bool = False,
        processing_runtime: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """The owner approves the exact question, the exact scopes and a price.

        The approved set must be a subset of what was put in front of them: an
        owner may narrow the resolution, never widen it past validation.
        """
        if not model_processing_consent:
            raise AnswerRequestError("model_processing_consent_required")
        if processing_runtime is not None:
            from hushh_mcp.services.answer_composition_contract import ProcessingRuntime

            try:
                processing_runtime = ProcessingRuntime.model_validate(
                    processing_runtime
                ).model_dump()
            except ValueError:
                raise AnswerRequestError("model_processing_consent_required") from None
        if not valid_answer_price_cents(amount_cents):
            raise AnswerRequestError("invalid_price")
        chosen = sorted({str(scope or "").strip().lower() for scope in scopes if scope})
        if not chosen:
            raise AnswerRequestError("no_scopes_approved")

        request = await self._transaction(
            lambda connection: self._row(
                connection,
                "SELECT requester_user_id FROM pkm_answer_requests WHERE request_id=:request AND owner_user_id=:owner",
                {"request": request_id, "owner": owner_user_id},
            )
        )
        if request is None:
            raise AnswerRequestError("request_unavailable")
        current_catalog = await self._catalog(request["requester_user_id"], owner_user_id)
        current_scopes = {entry["scope"] for entry in current_catalog}
        if not set(chosen).issubset(current_scopes):
            raise AnswerRequestError("scope_not_offered")

        def write(connection):
            request = self._row(
                connection,
                """SELECT * FROM pkm_answer_requests
                   WHERE request_id = :request FOR UPDATE""",
                {"request": request_id},
            )
            if request is None or request["owner_user_id"] != owner_user_id:
                raise AnswerRequestError("request_unavailable")
            if request["status"] != "awaiting_owner" or request["resolution_mode"] != "agent":
                raise AnswerRequestError("request_not_approvable")
            self._require_active_connection(connection, owner_user_id, request["requester_user_id"])

            offered = {
                row["scope"]
                for row in connection.execute(
                    text("SELECT scope FROM pkm_answer_request_scopes WHERE request_id = :request"),
                    {"request": request_id},
                ).mappings()
            }
            if not set(chosen) <= offered:
                raise AnswerRequestError("scope_not_offered")

            connection.execute(
                text(
                    """UPDATE pkm_answer_request_scopes SET approved = (scope = ANY(:chosen))
                       WHERE request_id = :request"""
                ),
                {"request": request_id, "chosen": chosen},
            )
            digest = compute_terms_digest(
                question=request["question"],
                scopes=chosen,
                owner_user_id=owner_user_id,
                requester_user_id=request["requester_user_id"],
                amount_cents=amount_cents,
                processing_runtime=processing_runtime,
            )
            connection.execute(
                text(
                    """UPDATE pkm_answer_requests
                       SET status = 'approved', amount_cents = :amount,
                           terms_digest = :digest, approved_at = clock_timestamp(),
                           composer_consent_at = clock_timestamp(),
                           composer_consent_version = :consent_version,
                           composer_runtime = CAST(:runtime AS jsonb),
                           composer_consent_digest = :digest,
                           updated_at = clock_timestamp()
                       WHERE request_id = :request"""
                ),
                {
                    "request": request_id,
                    "amount": amount_cents,
                    "digest": digest,
                    "runtime": json.dumps(processing_runtime)
                    if processing_runtime is not None
                    else None,
                    "consent_version": "approved-runtime-v2"
                    if processing_runtime is not None
                    else "approved-projection-v1",
                },
            )
            self._feed(
                connection,
                user_id=request["requester_user_id"],
                event_type="answer_request_payment_ready",
                request_id=request_id,
                status="approved",
            )
            return digest

        digest = await self._transaction(write)
        return {"approved": True, "termsDigest": digest, "amountCents": amount_cents}

    async def participant_state(self, *, user_id: str, request_id: str) -> dict[str, Any]:
        def read(connection):
            row = self._row(
                connection,
                PARTICIPANT_STATE,
                {"request": request_id, "user": user_id},
            )
            if row is None:
                raise AnswerRequestError("request_unavailable")
            result = {
                "role": "owner" if row["owner_user_id"] == user_id else "requester",
                "requestStatus": row["status"],
                "question": row["question"],
                "requesterKeyReady": bool(row["requester_key_ready"]),
                "deliveryRecipientKeyId": row["delivery_recipient_key_id"],
                "deliveryRecipientKeyActive": bool(row["delivery_recipient_key_active"]),
            }
            # Before approval, the proposed selectors are for the owner's
            # review only. After approval, both people may see the exact
            # priced coverage. Labels disclose no PKM values and deliberately
            # make no claim that an omitted fact is absent from memory.
            if row["status"] in {"approved", "answering", "answered"}:
                scopes = (
                    connection.execute(
                        text(
                            """SELECT scope, label, approved FROM pkm_answer_request_scopes
                           WHERE request_id=:request ORDER BY scope"""
                        ),
                        {"request": request_id},
                    )
                    .mappings()
                    .all()
                )
                blob_ref = row.get("vault_blob_ref")
                if not scopes and isinstance(blob_ref, dict):
                    scope_label = str(blob_ref.get("scopeLabel") or "Vault Document").strip()
                    file_name = str(blob_ref.get("fileName") or "PDF").strip()
                    label = f"{scope_label} ({file_name})"[:160]
                    result["coverage"] = {
                        "included": [{"scope": "attr.financial.statements", "label": label}],
                        "notIncluded": [],
                    }
                    result["answerSourceKind"] = row.get("delivery_source_kind") or "vault_blob"
                else:
                    result["coverage"] = {
                        "included": [
                            {"scope": entry["scope"], "label": entry["label"]}
                            for entry in scopes
                            if entry["approved"]
                        ],
                        "notIncluded": [
                            {"scope": entry["scope"], "label": entry["label"]}
                            for entry in scopes
                            if not entry["approved"]
                        ],
                    }
            return result

        return await self._transaction(read)

    async def decline(self, *, owner_user_id: str, request_id: str) -> dict[str, Any]:
        def write(connection):
            request = self._row(
                connection,
                """SELECT status, owner_user_id, requester_user_id
                   FROM pkm_answer_requests WHERE request_id = :request FOR UPDATE""",
                {"request": request_id},
            )
            if request is None or request["owner_user_id"] != owner_user_id:
                raise AnswerRequestError("request_unavailable")
            if request["status"] in {"answered", "declined", "cancelled", "expired"}:
                raise AnswerRequestError("request_not_declinable")
            connection.execute(
                text(
                    """UPDATE pkm_answer_requests
                       SET status = 'declined', declined_at = clock_timestamp(),
                           updated_at = clock_timestamp()
                       WHERE request_id = :request"""
                ),
                {"request": request_id},
            )
            self._feed(
                connection,
                user_id=request["requester_user_id"],
                event_type="answer_request_declined",
                request_id=request_id,
                status="declined",
            )
            # The refund obligation is written in the SAME transaction as the
            # decline, so a request can never be declined without the duty to
            # refund it existing beside it. The drain dispatches and retries.
            file_refund(connection, request_id, "owner_declined")
            return request["status"]

        await self._transaction(write)
        return {"declined": True}

    # --------------------------------------------------------------- answer

    async def claim_answerable(self, *, owner_user_id: str, limit: int = 5) -> list[dict[str, Any]]:
        """Approved preparation and historical paid, undelivered owner work.

        Returns the question and the approved scopes only. The device reads its
        own decrypted PKM for the values; the server never sends any.
        """

        def read(connection):
            rows = (
                connection.execute(
                    text(ANSWERABLE_WITH_RECIPIENT),
                    {
                        "owner": owner_user_id,
                        "limit": max(1, min(int(limit), 25)),
                    },
                )
                .mappings()
                .all()
            )
            out = []
            for row in rows:
                scopes = (
                    connection.execute(
                        text(
                            """SELECT scope, label FROM pkm_answer_request_scopes
                           WHERE request_id = :request AND approved"""
                        ),
                        {"request": str(row["request_id"])},
                    )
                    .mappings()
                    .all()
                )
                out.append(
                    {
                        "requestId": str(row["request_id"]),
                        "question": row["question"],
                        "periodStart": row["period_start"].isoformat()
                        if row["period_start"]
                        else None,
                        "periodEnd": row["period_end"].isoformat() if row["period_end"] else None,
                        "approvedScopes": [entry["scope"] for entry in scopes],
                        "scopeLabels": {
                            entry["scope"]: entry["label"] for entry in scopes if entry["label"]
                        },
                        "answerDeadlineAt": (
                            row["answer_deadline_at"].isoformat()
                            if row["answer_deadline_at"]
                            else None
                        ),
                        "requesterUserId": row["requester_user_id"],
                        "recipientKey": {
                            "keyId": row["key_id"],
                            "publicKeyJwk": row["public_key_jwk"],
                            "algorithm": row["algorithm"],
                        },
                    }
                )
            # Attach the requester's published ECDH recipient key so the device
            # can seal in one pass. Reuses the marketplace key store (migration
            # 080) rather than standing up a second key plane, and reads it on
            # this same connection instead of the global client.
            identity = (
                self._row(
                    connection,
                    """SELECT display_name, email, COALESCE(NULLIF(custom_photo_url, ''), photo_url) AS photo_url FROM actor_identity_cache
                   WHERE user_id = :owner LIMIT 1""",
                    {"owner": owner_user_id},
                )
                or {}
            )
            ready: list[dict[str, Any]] = []
            for item in out:
                # The owner's own public identity. The requester already sees
                # this on the profile they asked from, so including it in the
                # answer's memory document reveals nothing new -- it just makes
                # the document a record of the person rather than a bag of
                # fields.
                item["ownerIdentity"] = {
                    "displayName": identity.get("display_name"),
                    "email": identity.get("email"),
                    "photoUrl": identity.get("photo_url"),
                }
                ready.append(item)
            return ready

        return await self._transaction(read)

    async def assert_answerable(self, *, owner_user_id: str, request_id: str) -> dict[str, Any]:
        """Confirm this owner may answer this request right now, and return it.

        The same gate as delivery, run before any model work, so the compose
        endpoint cannot be used as a free model call on an unpaid, cancelled
        or someone else's request.
        """

        def read(connection):
            request = self._row(
                connection,
                """SELECT request_id, owner_user_id, requester_user_id, status, question, terms_digest,
                          period_start, period_end, answer_deadline_at, composer_consent_digest, composer_runtime
                   FROM pkm_answer_requests WHERE request_id = :request FOR SHARE""",
                {"request": request_id},
            )
            if request is None or request["owner_user_id"] != owner_user_id:
                raise AnswerRequestError("request_unavailable")
            if request["status"] not in {"approved", "answering"}:
                raise AnswerRequestError("request_not_answerable")
            self._require_active_connection(connection, owner_user_id, request["requester_user_id"])
            # A staged answer is prepared before any money moves, so it has no
            # fulfilment clock and nothing to have been paid for yet. Both
            # checks still bind the paid-first path exactly as before.
            if request["status"] == "answering":
                if request["answer_deadline_at"] is None or request[
                    "answer_deadline_at"
                ] <= datetime.now(UTC):
                    raise AnswerRequestError("request_not_answerable")
                PkmAnswerPaymentService.require_paid_answer(connection, request)
            scope_rows = (
                connection.execute(
                    text(
                        """SELECT scope, label, approved FROM pkm_answer_request_scopes
                       WHERE request_id=:request ORDER BY scope"""
                    ),
                    {"request": request_id},
                )
                .mappings()
                .all()
            )
            return {
                "requestId": str(request["request_id"]),
                "termsDigest": request["terms_digest"],
                "question": request["question"],
                "processingRuntime": request.get("composer_runtime"),
                "modelProcessingConsented": request["composer_consent_digest"]
                == request["terms_digest"],
                "approvedScopes": [r["scope"] for r in scope_rows if r["approved"]],
                # The writer derives safe labels from these validated scope
                # IDs. Registry labels may be user-authored and must not enter
                # the model's instructions.
                "omittedScopes": [r["scope"] for r in scope_rows if not r["approved"]],
                "period": (
                    {
                        "start": request["period_start"].isoformat(),
                        "end": request["period_end"].isoformat(),
                    }
                    if request["period_start"] and request["period_end"]
                    else None
                ),
            }

        return await self._transaction(read)

    async def deliver(
        self,
        *,
        owner_user_id: str,
        request_id: str,
        envelope: dict[str, Any],
        source_revisions: dict[str, Any] | None = None,
        has_content: bool = True,
        composition_receipt: str | None = None,
    ) -> dict[str, Any]:
        """Store the sealed answer the owner's device produced.

        Rejects anything that is not a well-formed ciphertext envelope: answer
        plaintext must never arrive here.
        """
        required = ("ciphertext", "iv", "senderEphemeralPublicKeyJwk", "recipientKeyId")
        if not isinstance(envelope, dict) or any(not envelope.get(field) for field in required):
            raise AnswerRequestError("invalid_envelope")
        if not isinstance(envelope.get("senderEphemeralPublicKeyJwk"), dict):
            raise AnswerRequestError("invalid_envelope")
        if any(key in envelope for key in ("plaintext", "answer", "value")):
            raise AnswerRequestError("invalid_envelope")
        if source_revisions is not None and (
            not isinstance(source_revisions, dict)
            or len(source_revisions) > 100
            or any(
                not isinstance(key, str)
                or len(key) > 200
                or key.startswith("_")
                or (value is not None and (type(value) is not int or not 0 <= value <= 2**53 - 1))
                for key, value in source_revisions.items()
            )
        ):
            raise AnswerRequestError("invalid_envelope")

        def write(connection):
            request = self._row(
                connection,
                """SELECT request_id, owner_user_id, requester_user_id, status, terms_digest, answer_deadline_at,
                          composer_consent_digest, composer_runtime
                   FROM pkm_answer_requests WHERE request_id = :request FOR UPDATE""",
                {"request": request_id},
            )
            if request is None or request["owner_user_id"] != owner_user_id:
                raise AnswerRequestError("request_unavailable")
            staging = request["status"] == "approved"
            if request["status"] not in {"approved", "answering"}:
                raise AnswerRequestError("request_not_answerable")
            # The gate, inside the delivery transaction, after the lock.
            self._require_active_connection(connection, owner_user_id, request["requester_user_id"])
            if not staging:
                if request["answer_deadline_at"] is None or request[
                    "answer_deadline_at"
                ] <= datetime.now(UTC):
                    raise AnswerRequestError("request_not_answerable")
                PkmAnswerPaymentService.require_paid_answer(connection, request)

            recipient = self._row(
                connection,
                """SELECT key_id FROM marketplace_recipient_keys
                WHERE user_id=:requester AND key_id=:key AND status='active' FOR SHARE""",
                {"requester": request["requester_user_id"], "key": envelope["recipientKeyId"]},
            )
            if recipient is None:
                raise AnswerRequestError("invalid_envelope")
            revisions = dict(source_revisions or {})
            if has_content:
                if request["composer_consent_digest"] != request["terms_digest"]:
                    raise AnswerRequestError("model_processing_consent_required")
                try:
                    runtime_binding = None
                    if (
                        isinstance(composition_receipt, str)
                        and composition_receipt.startswith("v2.")
                        and (request.get("composer_runtime") or {}).get("mode") == "private"
                    ):
                        from hushh_mcp.services.answer_composition_contract import (
                            private_answer_binding,
                        )

                        # Hold the current incarnation through the same staging transaction.
                        placement = self._row(
                            connection,
                            """SELECT user_id, hushh_id, status,
                            backend_metadata, pod_signing_key_id, placement_epoch
                            FROM personal_agent_registry WHERE user_id=:owner FOR SHARE""",
                            {"owner": owner_user_id},
                        )
                        if placement is None:
                            raise CompositionReceiptError("composition_receipt_required")
                        try:
                            runtime_binding = private_answer_binding(dict(placement))
                        except (ValueError, KeyError, TypeError):
                            raise CompositionReceiptError("composition_receipt_required") from None
                    verify_composition_receipt(
                        composition_receipt,
                        request_id=request_id,
                        owner_user_id=owner_user_id,
                        terms_digest=request["terms_digest"],
                        runtime_binding=runtime_binding,
                        processing_runtime=request.get("composer_runtime"),
                    )
                except CompositionReceiptError:
                    raise AnswerRequestError("composition_receipt_required") from None
                revisions[COMPOSITION_RECEIPT_KEY] = composition_receipt
                revisions[COMPOSITION_TERMS_KEY] = request["terms_digest"]
            connection.execute(
                text(STAGE_RECIPIENT_DELIVERY),
                {
                    "request": request_id,
                    "requester": request["requester_user_id"],
                    "key_id": envelope["recipientKeyId"],
                    "ciphertext": envelope["ciphertext"],
                    "iv": envelope["iv"],
                    "jwk": json.dumps(envelope["senderEphemeralPublicKeyJwk"]),
                    "revisions": json.dumps(revisions),
                    "has_content": bool(has_content),
                },
            )
            stored = self._row(
                connection,
                "SELECT has_content, source_revisions FROM pkm_answer_deliveries WHERE request_id=:request",
                {"request": request_id},
            )
            stored_has_content = bool(stored["has_content"])
            if stored_has_content and not PkmAnswerPaymentService._has_composed_answer(
                stored, request
            ):
                # A duplicate empty delivery must never release a legacy
                # success envelope which has not yet been repaired by the approved model.
                raise AnswerRequestError("composition_receipt_required")
            if staging:
                # Prepared, sealed to the requester's key, and withheld. The
                # request stays `approved`: nothing is owed, nothing is owned,
                # and `fetch_answer` refuses anything that is not `answered`.
                # Settlement releases it, so no second owner action and no
                # second unlock stand between a verified payment and the answer.
                self._feed(
                    connection,
                    user_id=request["requester_user_id"],
                    event_type=(
                        "answer_request_payment_ready"
                        if stored_has_content
                        else "answer_request_declined"
                    ),
                    request_id=request_id,
                    status="staged" if stored_has_content else "empty",
                )
                return stored_has_content
            connection.execute(
                text(
                    """UPDATE pkm_answer_requests
                       SET status = 'answered', answered_at = clock_timestamp(),
                           updated_at = clock_timestamp()
                       WHERE request_id = :request"""
                ),
                {"request": request_id},
            )
            # Earnings become due only on a real delivery.
            connection.execute(
                text(
                    """UPDATE pkm_answer_payment_orders
                       SET owner_earning_status = :earning, updated_at = clock_timestamp()
                       WHERE request_id = :request AND status = 'paid'"""
                ),
                {"request": request_id, "earning": "due" if stored_has_content else "none"},
            )
            if not stored_has_content:
                # No charge when the approved scopes yielded nothing. Filed
                # here so the refund cannot be lost between the delivery
                # commit and a separate provider call.
                file_refund(connection, request_id, "empty_answer")
            self._feed(
                connection,
                user_id=request["requester_user_id"],
                event_type="answer_delivered",
                request_id=request_id,
                status="answered" if stored_has_content else "empty",
            )
            return stored_has_content

        stored_has_content = await self._transaction(write)
        return {"delivered": True, "hasContent": stored_has_content}

    async def fetch_answer(self, *, requester_user_id: str, request_id: str) -> dict[str, Any]:
        def read(connection):
            row = self._row(
                connection,
                """SELECT d.recipient_key_id, d.ciphertext, d.iv,
                          d.sender_ephemeral_public_key_jwk, d.algorithm,
                          d.source_revisions, d.has_content, d.source_kind, d.vault_blob_ref,
                          r.request_id, r.status, r.terms_digest, r.amount_cents
                   FROM pkm_answer_deliveries d
                   JOIN pkm_answer_requests r ON r.request_id = d.request_id
                   WHERE d.request_id = :request AND r.requester_user_id = :requester
                   FOR SHARE OF r""",
                {"request": request_id, "requester": requester_user_id},
            )
            if row is None:
                raise AnswerRequestError("answer_unavailable")
            # The envelope is staged before payment so the requester is never
            # asked to buy an answer that does not exist. It is sealed to their
            # own key, so withholding it is this gate and nothing else: without
            # it, staging would hand away the answer for free.
            if row["status"] != "answered":
                raise AnswerRequestError("answer_unavailable")
            is_free_vault_blob = (
                row.get("amount_cents") == 0 and row.get("source_kind") == "vault_blob"
            )
            if not is_free_vault_blob:
                PkmAnswerPaymentService.require_paid_answer(connection, row)
            return row

        row = await self._transaction(read)
        return {
            "recipientKeyId": row["recipient_key_id"],
            "ciphertext": row["ciphertext"],
            "iv": row["iv"],
            "senderEphemeralPublicKeyJwk": row["sender_ephemeral_public_key_jwk"],
            "algorithm": row["algorithm"],
            "sourceRevisions": {
                key: value
                for key, value in row["source_revisions"].items()
                if key not in {COMPOSITION_RECEIPT_KEY, COMPOSITION_TERMS_KEY, VAULT_BLOB_TERMS_KEY}
            },
            "hasContent": row["has_content"],
            "sourceKind": row.get("source_kind") or "pkm_answer",
            "vaultBlobRef": row.get("vault_blob_ref"),
        }

    # --------------------------------------------------------------- cancel

    async def cancel(self, *, requester_user_id: str, request_id: str) -> dict[str, Any]:
        """The requester withdraws before delivery and is refunded in full."""

        def write(connection):
            request = self._row(
                connection,
                """SELECT r.status, r.requester_user_id
                   FROM pkm_answer_requests r
                   WHERE r.request_id = :request FOR UPDATE OF r""",
                {"request": request_id},
            )
            if request is None or request["requester_user_id"] != requester_user_id:
                raise AnswerRequestError("request_unavailable")
            # A sealed pre-payment envelope is staged, not delivered. Only
            # settlement's release transition ends the cancellation window.
            if request["status"] == "answered":
                raise AnswerRequestError("answer_already_delivered")
            if request["status"] in {"answered", "cancelled", "expired", "declined"}:
                raise AnswerRequestError("request_not_cancellable")
            connection.execute(
                text(
                    """UPDATE pkm_answer_requests
                       SET status = 'cancelled', cancelled_at = clock_timestamp(),
                           updated_at = clock_timestamp()
                       WHERE request_id = :request"""
                ),
                {"request": request_id},
            )
            file_refund(connection, request_id, "requester_cancelled")
            return request["status"]

        await self._transaction(write)
        return {"cancelled": True}

    async def expire_overdue(self, *, limit: int = 20) -> dict[str, Any]:
        """Timeout sweep: a paid answer past its deadline refunds in full.

        This is the backstop that makes the quoted deadline real rather than
        advisory, and it runs on the existing durable drain.
        """

        def claim(connection):
            rows = (
                connection.execute(
                    text(
                        """UPDATE pkm_answer_requests SET status = 'expired',
                           updated_at = clock_timestamp()
                       WHERE request_id IN (
                         SELECT r.request_id FROM pkm_answer_requests r
                         WHERE r.status = 'answering'
                           AND r.answer_deadline_at IS NOT NULL
                           AND r.answer_deadline_at < clock_timestamp()
                           -- An unreleased stage can remain after receiving-key
                           -- recovery. Only 'answered' proves delivery; staging
                           -- must not prevent the paid deadline refund.
                         ORDER BY r.answer_deadline_at
                         LIMIT :limit FOR UPDATE SKIP LOCKED)
                       RETURNING request_id"""
                    ),
                    {"limit": max(1, min(int(limit), 100))},
                )
                .mappings()
                .all()
            )
            # File each refund in the SAME transaction as the expiry. A
            # request cannot be marked expired without the duty to refund it
            # existing beside it; the drain dispatches and retries that duty.
            filed = 0
            for row in rows:
                filed += file_refund(connection, str(row["request_id"]), "answer_timeout")
            return len(rows), filed

        expired, filed = await self._transaction(claim)
        return {"expired": expired, "refunds_filed": filed}
