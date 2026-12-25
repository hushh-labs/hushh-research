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
import hashlib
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
from hushh_mcp.services.agent_event_umbrella import dispatch_agent_event
from hushh_mcp.services.answer_composition_receipt import (
    COMPOSITION_RECEIPT_KEY,
    COMPOSITION_TERMS_KEY,
    CompositionReceiptError,
    verify_composition_receipt,
)
from hushh_mcp.services.answer_request_presentation import answer_request_presentation
from hushh_mcp.services.external_connector_lifecycle_store import (
    ExternalConnectorLifecycleStore,
)
from hushh_mcp.services.hussh_coin_escrow_service import (
    HUSSH_COIN_DISPLAY_NAME,
    HusshCoinEscrowError,
    hold_escrow,
    quote_request_escrow,
    refund_escrow,
    release_escrow,
)
from hushh_mcp.services.live_file_grant_service import (
    LiveFileGrantError,
    live_file_grants_enabled,
    normalize_share_mode,
    read_grant_summary_map,
    revoke_grant_in_tx,
    upsert_grant_in_tx,
)
from hushh_mcp.services.pkm_answer_config import answer_stripe_mode
from hushh_mcp.services.pkm_answer_payment_service import (
    MAX_ANSWER_PRICE_CENTS,
    MIN_ANSWER_PRICE_CENTS,
    VAULT_ARTIFACT_SOURCE_KINDS,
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
from hushh_mcp.services.shared_cipher_relay_service import (
    LEGACY_INLINE_MAX_PLAINTEXT_BYTES,
    MAX_UNIFIED_PLAINTEXT_BYTES,
    SharedCipherError,
    SharedCipherRelayService,
    bind_envelope_in_tx,
    release_envelope_in_tx,
)

logger = logging.getLogger(__name__)

MIN_QUESTION_CHARS = 8
MAX_QUESTION_CHARS = 2000
VALID_ENGAGEMENT_MODES = frozenset({"immediate", "owner_deferred"})
VALID_FORMAT_PREFERENCES = frozenset({"pdf", "structured", "either"})
VAULT_BLOB_TERMS_KEY = "_vault_blob_terms"
MAX_NEGOTIATION_ROUNDS = 20
NEGOTIABLE_STATUSES = frozenset(
    {"awaiting_owner_engagement", "pending_resolution", "awaiting_owner"}
)
TERMINAL_STATUSES = frozenset(
    {"answered", "declined", "cancelled", "expired", "not_found", "revoked"}
)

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
    """Derive an optional portal or institution label from the request text."""
    lowered = str(question or "").lower()
    for needle, canonical in _KNOWN_INSTITUTIONS:
        if needle in lowered:
            return canonical
    return "Your records"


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
    if isinstance(value, bool) or not isinstance(value, int):
        raise AnswerRequestError("invalid_price")
    if value == 0:
        return 0
    if not (MIN_ANSWER_PRICE_CENTS <= value <= MAX_ANSWER_PRICE_CENTS and value % 100 == 0):
        raise AnswerRequestError("invalid_price")
    return value


def _validate_negotiation_note(value: Any) -> str | None:
    if value is None:
        return None
    text_val = str(value).strip()
    if not text_val:
        return None
    return text_val[:280]


def _validate_steering_prompt(value: Any) -> str | None:
    if value is None:
        return None
    text_val = str(value).strip()
    if not text_val:
        return None
    return text_val[:1000]


def _validate_source_kind(value: Any) -> str:
    kind = "vault_blob" if value is None else str(value).strip()
    if kind not in VAULT_ARTIFACT_SOURCE_KINDS:
        raise AnswerRequestError("invalid_vault_blob")
    return kind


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
        or (f"Shared record - {institution}" if institution else "Shared document")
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
        self._shared_cipher_store: Any = None

    def _shared_relay(self) -> SharedCipherRelayService:
        return SharedCipherRelayService(
            db=self.db,
            store=self._shared_cipher_store,
        )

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
    def _require_unexpired(row: dict[str, Any]) -> None:
        """An unanswered request ends at its expiry for both people, not only on screen."""
        if row["past_expiry"]:
            raise AnswerRequestError("request_expired")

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
    def _notify_answer_request_changed(
        connection,
        *,
        user_ids: tuple[str, ...],
        request_id: str,
        tag: str,
    ) -> None:
        """Emit zero-PII realtime wake on one_user_state_changed when status stays unchanged."""
        seen: set[str] = set()
        for uid in user_ids:
            if not uid or uid in seen:
                continue
            seen.add(uid)
            payload = json.dumps(
                {
                    "type": "answer_request_changed",
                    "user_id": uid,
                    "request_id": request_id,
                    "event_id": f"pkm_answer_requests:{request_id}:{tag}",
                },
                separators=(",", ":"),
            )
            connection.execute(
                text("SELECT pg_notify('one_user_state_changed', :payload)"),
                {"payload": payload},
            )

    @staticmethod
    def _feed(
        connection,
        *,
        user_id: str,
        event_type: str,
        request_id: str,
        status: str | None = None,
        extra_metadata: dict[str, Any] | None = None,
    ) -> None:
        """Project one answer-lane milestone into the person's Feed.

        Plaintext boundary matches the Drive projection (migration 246): a
        closed event type, the opaque request id and a coarse status. The
        question text, the scopes and the answer never appear here, because
        `feed_events.metadata` is server-readable and this lane's content is
        not.
        """
        started = time.monotonic()
        meta: dict[str, Any] = {"lane": "answer_request", "request_id": request_id}
        if status:
            meta["status"] = status
        if extra_metadata:
            for key in ("round", "negotiation_state", "audience"):
                val = extra_metadata.get(key)
                if val is not None:
                    meta[key] = val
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
                # the right card. Still no question, scopes, amounts or answer.
                "meta": json.dumps(meta),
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
        prevent_pending_duplicate: bool = False,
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
        initial_neg_state = "proposed" if offered is not None and offered > 0 else "none"
        initial_neg_round = 1 if initial_neg_state == "proposed" else 0
        initial_neg_history = (
            [
                {
                    "round": 1,
                    "actor": "requester",
                    "amountCents": offered,
                    "note": None,
                    "at": datetime.now(UTC).isoformat(),
                }
            ]
            if initial_neg_state == "proposed"
            else []
        )

        started = time.monotonic()
        newly_inserted = False
        saved_status = initial_status
        saved_negotiation_state = initial_neg_state

        def same_reviewed_terms(previous):
            # Negotiated prices and reminders may change after intake. A
            # retry acknowledges the existing operation without reapplying
            # those inputs over the owner's newer decisions.
            return (
                previous["owner_user_id"] == owner_user_id
                and previous["requester_user_id"] == requester_user_id
                and previous["question"] == text_question
                and (str(previous["period_start"]) if previous["period_start"] else None)
                == period_start
                and (str(previous["period_end"]) if previous["period_end"] else None) == period_end
                and (
                    not prevent_pending_duplicate
                    or (
                        previous["engagement_mode"] == mode
                        and previous["format_preference"] == pref
                    )
                )
            )

        def reuse(previous):
            nonlocal saved_status, saved_negotiation_state
            if prevent_pending_duplicate:
                saved_status = previous["status"]
                saved_negotiation_state = previous["negotiation_state"]
            return str(previous["request_id"])

        def insert(connection):
            nonlocal newly_inserted
            self._require_active_connection(connection, owner_user_id, requester_user_id)
            if prevent_pending_duplicate:
                # Serialize only this actor pair, without persisting question hashes.
                # A fresh dialog/device may use a different retry UUID for the same
                # still-open request. It must not create a second request or alert.
                lock_key = int.from_bytes(
                    hashlib.sha256(
                        json.dumps(
                            ["answer-request-create", requester_user_id, owner_user_id]
                        ).encode()
                    ).digest()[:8],
                    "big",
                    signed=True,
                )
                connection.execute(text("SELECT pg_advisory_xact_lock(:key)"), {"key": lock_key})
                if client_request_id is not None:
                    previous = (
                        connection.execute(
                            text(
                                """SELECT request_id,owner_user_id,requester_user_id,question,
                                period_start,period_end,engagement_mode,format_preference,
                                status,negotiation_state FROM pkm_answer_requests
                                WHERE request_id=CAST(:id AS UUID)"""
                            ),
                            {"id": client_request_id},
                        )
                        .mappings()
                        .first()
                    )
                    if previous is not None:
                        if not same_reviewed_terms(previous):
                            raise AnswerRequestError("retry_conflict")
                        # A replay of a cancelled UUID stays cancelled. Only a new
                        # confirmed operation may start again after a terminal state.
                        return reuse(previous)
                existing = (
                    connection.execute(
                        text("""SELECT request_id FROM pkm_answer_requests
                           WHERE owner_user_id=:owner AND requester_user_id=:requester
                             AND question=:question
                             AND period_start IS NOT DISTINCT FROM CAST(:start AS DATE)
                             AND period_end IS NOT DISTINCT FROM CAST(:end AS DATE)
                             AND engagement_mode=:mode AND format_preference=:format
                             AND status IN ('awaiting_owner_engagement','pending_resolution',
                                            'awaiting_owner','approved','answering')
                             AND expires_at>clock_timestamp()
                           ORDER BY created_at,request_id LIMIT 1"""),
                        {
                            "owner": owner_user_id,
                            "requester": requester_user_id,
                            "question": text_question,
                            "start": period_start,
                            "end": period_end,
                            "mode": mode,
                            "format": pref,
                        },
                    )
                    .mappings()
                    .first()
                )
                if existing is not None:
                    # A different operation is rejected, not accepted as an alias
                    # that could later resurrect a cancelled request on retry.
                    raise AnswerRequestError("request_already_pending")
            row = (
                connection.execute(
                    text(
                        """INSERT INTO pkm_answer_requests
                       (request_id, owner_user_id, requester_user_id, question,
                        period_start, period_end, status, engagement_mode,
                        format_preference, offered_amount_cents, remind_monthly,
                        negotiation_state, negotiation_round, negotiation_history)
                       VALUES (COALESCE(CAST(:retry_id AS UUID), gen_random_uuid()),
                               :owner, :requester, :question, :start, :end, :status,
                               :engagement_mode, :format_preference, :offered_amount_cents,
                               :remind_monthly, :neg_state, :neg_round, CAST(:neg_history AS JSONB))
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
                        "neg_state": initial_neg_state,
                        "neg_round": initial_neg_round,
                        "neg_history": json.dumps(initial_neg_history),
                    },
                )
                .mappings()
                .first()
            )
            if row is None:
                previous = (
                    connection.execute(
                        text(
                            """SELECT request_id,owner_user_id,requester_user_id,question,
                            period_start,period_end,engagement_mode,format_preference,
                            status,negotiation_state FROM pkm_answer_requests
                            WHERE request_id=CAST(:id AS UUID)"""
                        ),
                        {"id": client_request_id},
                    )
                    .mappings()
                    .first()
                )
                if previous is None or not same_reviewed_terms(previous):
                    raise AnswerRequestError("retry_conflict")
                return reuse(previous)
            request_id = str(row["request_id"])
            self._feed(
                connection,
                user_id=owner_user_id,
                event_type="answer_request_received",
                request_id=request_id,
                status=initial_status,
            )
            newly_inserted = True
            return request_id

        request_id = await self._transaction(insert)
        if newly_inserted:
            await self._emit_zero_pii_event(
                recipient_user_id=owner_user_id,
                event_type="answer_request_received",
                resource_id=request_id,
                metadata={
                    "engagement_mode": mode,
                    "has_offer": str(initial_neg_state == "proposed").lower(),
                },
            )
        logger.info(
            "answer.lifecycle request=%s stage=request_create mode=%s status=%s duration_ms=%.2f",
            request_id,
            mode,
            saved_status,
            (time.monotonic() - started) * 1000,
        )
        if mode == "owner_deferred":
            return {
                "requestId": request_id,
                "status": saved_status,
                "engagementMode": mode,
                "negotiationState": saved_negotiation_state,
            }
        return {"requestId": request_id}

    @staticmethod
    async def _emit_zero_pii_event(
        *,
        recipient_user_id: str,
        event_type: str,
        resource_id: str,
        revision: str = "1",
        metadata: dict[str, Any] | None = None,
    ) -> dict[str, Any] | None:
        """Route one zero-PII notify_only signal via the unified 24/7/366 umbrella.

        Runs after DB commit so push latency never holds a transaction open and
        never schedules a FastAPI background resolver task on owner_deferred arrival.
        """
        try:
            return await asyncio.to_thread(
                dispatch_agent_event,
                recipient_user_id=recipient_user_id,
                event_type=event_type,
                resource_id=resource_id,
                revision=revision,
                metadata=metadata,
            )
        except Exception as exc:
            logger.warning(
                "answer.umbrella_notify_failed event=%s request=%s err=%s",
                event_type,
                resource_id,
                type(exc).__name__,
            )
            return None

    async def engage_by_owner(
        self,
        *,
        request_id: str,
        owner_user_id: str,
        requester_name: str = "Your connection",
        institution_name: str | None = None,
        steering_prompt: str | None = None,
    ) -> dict[str, Any]:
        """Explicit owner tap on Check with One unlocks intelligence from 0-token arrival."""
        from hushh_mcp.one_adk.morphy_a2ui import (
            build_fulfillment_choice_surface,
            suggest_browser_for_request,
        )

        clean_steering = _validate_steering_prompt(steering_prompt)

        def engage(connection):
            row = self._row(
                connection,
                """SELECT request_id, owner_user_id, requester_user_id, question, status,
                          (expires_at <= clock_timestamp()) AS past_expiry, format_preference, offered_amount_cents, agreed_amount_cents,
                          negotiation_state, negotiation_round, owner_steering_prompt
                   FROM pkm_answer_requests
                   WHERE request_id = :request AND owner_user_id = :owner FOR UPDATE""",
                {"request": request_id, "owner": owner_user_id},
            )
            if row is None:
                raise AnswerRequestError("request_unavailable")
            if row["status"] != "awaiting_owner_engagement":
                raise AnswerRequestError("request_not_engageable")
            self._require_unexpired(row)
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
                           owner_steering_prompt = COALESCE(:steering, owner_steering_prompt),
                           updated_at = clock_timestamp()
                       WHERE request_id = :request"""
                ),
                {"request": request_id, "steering": clean_steering},
            )
            return {
                "question": row["question"],
                "format_preference": row["format_preference"] or "either",
                "offered_amount_cents": row["offered_amount_cents"],
                "agreed_amount_cents": row.get("agreed_amount_cents"),
                "negotiation_state": row.get("negotiation_state") or "none",
                "steering_prompt": clean_steering or row.get("owner_steering_prompt"),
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
            "steeringPrompt": details["steering_prompt"],
            "negotiationState": details["negotiation_state"],
            "offeredAmountCents": details["offered_amount_cents"],
            "agreedAmountCents": details["agreed_amount_cents"],
            "recipientKey": details["recipient_key"],
            "suggestBrowser": suggest_browser_for_request(
                details["question"], details["steering_prompt"]
            ),
            "fulfillmentSurface": build_fulfillment_choice_surface(
                request_id=request_id,
                requester_name=requester_name,
                institution_name=resolved_institution,
                format_preference=fmt,
                suggest_browser=suggest_browser_for_request(
                    details["question"], details["steering_prompt"]
                ),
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
        source_kind: str = "vault_blob",
        linked_browser_task_id: str | None = None,
        shared_object_id: str | None = None,
        share_mode: str = "snapshot",
        source_file_id: str | None = None,
    ) -> dict[str, Any]:
        """Bind an owner-encrypted artifact or unified reply for $0 or paid release.

        Enforces Single-Allow Zero-Knowledge Escrow: both free ($0) and priced (>$0)
        releases require a real ECDH-P256-AES256-GCM envelope sealed against an active
        marketplace recipient key owned by the requester, so $0 unlocks immediately and
        >$0 unlocks atomically on hussh Coin escrow or Stripe settlement. When
        `shared_object_id` is supplied, the raw binary ciphertext resides in the
        soft-delete-disabled Shared Ciphertext Object Store (`<= 25 MB`) and only the
        tiny (`< 1 KB`) wrapped-DEK envelope is persisted in PostgreSQL.
        """
        blob = _validate_vault_blob_ref(vault_blob_ref)
        clean_shared_obj: str | None = None
        if shared_object_id is not None and str(shared_object_id).strip():
            try:
                clean_shared_obj = str(UUID(str(shared_object_id).strip()))
            except ValueError:
                raise AnswerRequestError("invalid_shared_object") from None
            if blob["bytes"] > MAX_UNIFIED_PLAINTEXT_BYTES:
                raise AnswerRequestError("payload_too_large")
        elif blob["bytes"] > LEGACY_INLINE_MAX_PLAINTEXT_BYTES:
            # Keep oversized files off inline PostgreSQL JSON columns.
            raise AnswerRequestError("payload_too_large")
        clean_kind = _validate_source_kind(source_kind)
        try:
            clean_share_mode = normalize_share_mode(share_mode)
        except LiveFileGrantError as err:
            raise AnswerRequestError(str(err)) from None
        if clean_share_mode == "live" and not live_file_grants_enabled():
            raise AnswerRequestError("live_file_grants_not_enabled")
        clean_source_file_id = (
            str(source_file_id).strip()[:160]
            if isinstance(source_file_id, str) and source_file_id.strip()
            else blob["fileId"]
        )
        clean_browser_id = (
            str(linked_browser_task_id).strip()[:128]
            if isinstance(linked_browser_task_id, str) and linked_browser_task_id.strip()
            else None
        )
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
                """SELECT request_id, owner_user_id, requester_user_id, question, status,
                          (expires_at <= clock_timestamp()) AS past_expiry, escrow_id
                   FROM pkm_answer_requests
                   WHERE request_id = :request AND owner_user_id = :owner FOR UPDATE""",
                {"request": request_id, "owner": owner_user_id},
            )
            if row is None:
                raise AnswerRequestError("request_unavailable")
            if row["status"] not in NEGOTIABLE_STATUSES:
                raise AnswerRequestError("request_not_approvable")
            self._require_unexpired(row)
            self._require_active_connection(connection, owner_user_id, row["requester_user_id"])

            recipient = self._row(
                connection,
                """SELECT key_id FROM marketplace_recipient_keys
                   WHERE user_id = :requester AND key_id = :key AND status = 'active' FOR SHARE""",
                {"requester": row["requester_user_id"], "key": str(envelope["recipientKeyId"])},
            )
            if recipient is None:
                raise AnswerRequestError("invalid_envelope")

            # Remove unapproved resolver scope proposals so participant_state
            # cleanly surfaces the staged vault_blob / unified_reply coverage.
            connection.execute(
                text(
                    """DELETE FROM pkm_answer_request_scopes
                       WHERE request_id = :request AND NOT approved"""
                ),
                {"request": request_id},
            )

            terms_digest = compute_terms_digest(
                owner_user_id=owner_user_id,
                requester_user_id=row["requester_user_id"],
                question=row["question"],
                scopes=[f"{clean_kind}:{blob['sha256']}"],
                amount_cents=release_price_cents,
            )
            next_status = "answered" if release_price_cents == 0 else "approved"
            connection.execute(
                text(
                    """UPDATE pkm_answer_requests
                       SET status = :status,
                           amount_cents = :amount,
                           agreed_amount_cents = COALESCE(agreed_amount_cents, :amount),
                           negotiation_state = CASE
                             WHEN :amount = 0 THEN 'accepted'
                             WHEN negotiation_state IN ('proposed', 'countered_by_requester')
                               AND offered_amount_cents = :amount THEN 'accepted'
                             ELSE negotiation_state
                           END,
                           terms_digest = :digest,
                           approved_at = clock_timestamp(),
                           answered_at = CASE WHEN :status = 'answered' THEN clock_timestamp() ELSE answered_at END,
                           vault_blob_ref = CAST(:blob AS JSONB),
                           linked_browser_task_id = COALESCE(:browser_task, linked_browser_task_id),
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
                    "browser_task": clean_browser_id,
                    "remind": bool(remind_monthly),
                },
            )
            revisions = {
                "vault_blob_sha256": blob["sha256"],
                VAULT_BLOB_TERMS_KEY: terms_digest,
            }
            retired_shared_obj: dict[str, Any] | None = None
            shared_binding: dict[str, Any] | None = None
            if clean_shared_obj is not None:
                try:
                    shared_binding = bind_envelope_in_tx(
                        connection,
                        request_id=request_id,
                        object_id=clean_shared_obj,
                        owner_user_id=owner_user_id,
                        requester_user_id=row["requester_user_id"],
                        recipient_key_id=str(envelope["recipientKeyId"]),
                        wrapped_envelope={
                            "recipientKeyId": str(envelope["recipientKeyId"]),
                            "ciphertext": str(envelope["ciphertext"]),
                            "iv": str(envelope["iv"]),
                            "senderEphemeralPublicKeyJwk": envelope["senderEphemeralPublicKeyJwk"],
                            "algorithm": "ECDH-P256-AES256-GCM",
                        },
                        expected_sha256=blob["sha256"],
                        expected_plaintext_bytes=blob["bytes"],
                    )
                except SharedCipherError as err:
                    raise AnswerRequestError(str(err)) from None
                retired_shared_obj = shared_binding.get("retiredObject")
                revisions["shared_object_id"] = clean_shared_obj
            connection.execute(
                text(
                    """INSERT INTO pkm_answer_deliveries
                       (request_id, recipient_key_id, ciphertext, iv,
                        sender_ephemeral_public_key_jwk, algorithm, source_revisions,
                        has_content, source_kind, vault_blob_ref, shared_object_id)
                       VALUES (:request, :key_id, :ciphertext, :iv,
                               CAST(:pub AS JSONB), 'ECDH-P256-AES256-GCM',
                               CAST(:revisions AS JSONB), TRUE, :source_kind,
                               CAST(:blob AS JSONB), :shared_obj)
                       ON CONFLICT (request_id) DO UPDATE SET
                         recipient_key_id = EXCLUDED.recipient_key_id,
                         ciphertext = EXCLUDED.ciphertext,
                         iv = EXCLUDED.iv,
                         sender_ephemeral_public_key_jwk = EXCLUDED.sender_ephemeral_public_key_jwk,
                         source_revisions = EXCLUDED.source_revisions,
                         has_content = TRUE,
                         source_kind = EXCLUDED.source_kind,
                         vault_blob_ref = EXCLUDED.vault_blob_ref,
                         shared_object_id = EXCLUDED.shared_object_id"""
                ),
                {
                    "request": request_id,
                    "key_id": str(envelope["recipientKeyId"]),
                    "ciphertext": str(envelope["ciphertext"]),
                    "iv": str(envelope["iv"]),
                    "pub": json.dumps(envelope["senderEphemeralPublicKeyJwk"]),
                    "revisions": json.dumps(revisions),
                    "source_kind": clean_kind,
                    "blob": json.dumps(blob),
                    "shared_obj": clean_shared_obj,
                },
            )
            file_grant_row = upsert_grant_in_tx(
                connection,
                request_id=request_id,
                owner_user_id=owner_user_id,
                recipient_user_id=row["requester_user_id"],
                mode=clean_share_mode,
                source_file_id=clean_source_file_id,
                object_id=clean_shared_obj,
                sha256=blob["sha256"],
                file_name=blob["fileName"],
                raw_bytes=blob["bytes"],
                expires_at=(
                    datetime.fromisoformat(shared_binding["expiresAt"])
                    if shared_binding and shared_binding.get("expiresAt")
                    else None
                ),
            )
            event_name = (
                "answer_delivered" if next_status == "answered" else "answer_request_payment_ready"
            )
            self._feed(
                connection,
                user_id=row["requester_user_id"],
                event_type=event_name,
                request_id=request_id,
                status=next_status,
            )
            return (
                row["requester_user_id"],
                event_name,
                retired_shared_obj,
                {
                    "requestId": request_id,
                    "status": next_status,
                    "amountCents": release_price_cents,
                    "currencyLabel": HUSSH_COIN_DISPLAY_NAME,
                    "sourceKind": clean_kind,
                    "termsDigest": terms_digest,
                    "vaultBlobRef": blob,
                    "sharedObjectId": clean_shared_obj,
                    "sharedObjectRefCount": (
                        shared_binding["activeRefCount"] if shared_binding else None
                    ),
                    "fileGrant": file_grant_row,
                    "linkedBrowserTaskId": clean_browser_id,
                    "remindMonthly": bool(remind_monthly),
                    "monthlyReminderPrompt": (
                        f"Remind me monthly to refresh {blob['scopeLabel']} ({blob['fileName']})."
                        if remind_monthly
                        else None
                    ),
                },
            )

        requester_uid, event_name, retired_obj, payload = await self._transaction(write)
        if retired_obj is not None:
            await self._shared_relay().finalize_object_deletion(retired_obj)
        await self._emit_zero_pii_event(
            recipient_user_id=requester_uid,
            event_type=event_name,
            resource_id=request_id,
            metadata={"source_kind": clean_kind, "amount_coins": str(release_price_cents)},
        )
        return payload

    # ---------------------------------------------- negotiation & hussh Coin

    async def counter_offer(
        self,
        *,
        actor_user_id: str,
        request_id: str,
        amount_cents: int,
        note: str | None = None,
    ) -> dict[str, Any]:
        """Record one turn of multi-round counter-offer negotiation (0 or $1..$500 whole USD)."""
        validated = _validate_offered_amount_cents(amount_cents)
        if validated is None:
            raise AnswerRequestError("invalid_price")
        clean_note = _validate_negotiation_note(note)

        def write(connection):
            row = self._row(
                connection,
                """SELECT request_id, owner_user_id, requester_user_id, status, (expires_at <= clock_timestamp()) AS past_expiry,
                          negotiation_state, negotiation_round, negotiation_history
                   FROM pkm_answer_requests
                   WHERE request_id = :request
                     AND (owner_user_id = :actor OR requester_user_id = :actor)
                   FOR UPDATE""",
                {"request": request_id, "actor": actor_user_id},
            )
            if row is None:
                raise AnswerRequestError("request_unavailable")
            if row["status"] not in NEGOTIABLE_STATUSES:
                raise AnswerRequestError("request_not_negotiable")
            self._require_unexpired(row)
            self._require_active_connection(
                connection, row["owner_user_id"], row["requester_user_id"]
            )

            current_state = row.get("negotiation_state") or "none"
            if current_state == "accepted":
                raise AnswerRequestError("offer_already_accepted")
            is_owner = row["owner_user_id"] == actor_user_id
            next_round = int(row.get("negotiation_round") or 0) + 1
            if next_round > MAX_NEGOTIATION_ROUNDS:
                raise AnswerRequestError("negotiation_limit_reached")
            if is_owner and current_state == "countered_by_owner":
                raise AnswerRequestError("not_your_turn")
            if not is_owner and current_state in {"proposed", "countered_by_requester"}:
                raise AnswerRequestError("not_your_turn")

            next_state = "countered_by_owner" if is_owner else "countered_by_requester"
            history = list(row.get("negotiation_history") or [])
            history.append(
                {
                    "round": next_round,
                    "actor": "owner" if is_owner else "requester",
                    "amountCents": validated,
                    "note": clean_note,
                    "at": datetime.now(UTC).isoformat(),
                }
            )
            connection.execute(
                text(
                    """UPDATE pkm_answer_requests
                       SET offered_amount_cents = :amount,
                           negotiation_state = :neg_state,
                           negotiation_round = :neg_round,
                           negotiation_history = CAST(:neg_history AS JSONB),
                           updated_at = clock_timestamp()
                       WHERE request_id = :request"""
                ),
                {
                    "request": request_id,
                    "amount": validated,
                    "neg_state": next_state,
                    "neg_round": next_round,
                    "neg_history": json.dumps(history),
                },
            )
            counterpart = row["requester_user_id"] if is_owner else row["owner_user_id"]
            self._feed(
                connection,
                user_id=counterpart,
                event_type="answer_request_counter_offer",
                request_id=request_id,
                status=row["status"],
                extra_metadata={
                    "round": next_round,
                    "negotiation_state": next_state,
                    "audience": "requester" if is_owner else "owner",
                },
            )
            self._notify_answer_request_changed(
                connection,
                user_ids=(str(row["owner_user_id"]), str(row["requester_user_id"])),
                request_id=request_id,
                tag=f"{next_state}:r{next_round}",
            )
            return (
                counterpart,
                next_round,
                {
                    "requestId": request_id,
                    "negotiationState": next_state,
                    "negotiationRound": next_round,
                    "offeredAmountCents": validated,
                    "currencyLabel": HUSSH_COIN_DISPLAY_NAME,
                    "negotiationHistory": history,
                },
            )

        counterpart, round_num, payload = await self._transaction(write)
        await self._emit_zero_pii_event(
            recipient_user_id=counterpart,
            event_type="answer_request_counter_offer",
            resource_id=request_id,
            revision=str(round_num),
            metadata={"round": str(round_num), "amount_coins": str(validated)},
        )
        return payload

    async def accept_offer(
        self,
        *,
        actor_user_id: str,
        request_id: str,
    ) -> dict[str, Any]:
        """Lock the counterpart's latest proposed hussh Coin amount as agreed."""

        def write(connection):
            row = self._row(
                connection,
                """SELECT request_id, owner_user_id, requester_user_id, status, (expires_at <= clock_timestamp()) AS past_expiry,
                          offered_amount_cents, agreed_amount_cents,
                          negotiation_state, negotiation_round, negotiation_history
                   FROM pkm_answer_requests
                   WHERE request_id = :request
                     AND (owner_user_id = :actor OR requester_user_id = :actor)
                   FOR UPDATE""",
                {"request": request_id, "actor": actor_user_id},
            )
            if row is None:
                raise AnswerRequestError("request_unavailable")
            if row["status"] not in NEGOTIABLE_STATUSES:
                raise AnswerRequestError("request_not_negotiable")
            self._require_unexpired(row)
            self._require_active_connection(
                connection, row["owner_user_id"], row["requester_user_id"]
            )

            current_state = row.get("negotiation_state") or "none"
            is_owner = row["owner_user_id"] == actor_user_id
            if current_state == "accepted":
                return (
                    None,
                    int(row.get("negotiation_round") or 0),
                    {
                        "requestId": request_id,
                        "negotiationState": "accepted",
                        "negotiationRound": int(row.get("negotiation_round") or 0),
                        "agreedAmountCents": int(row.get("agreed_amount_cents") or 0),
                        "currencyLabel": HUSSH_COIN_DISPLAY_NAME,
                        "negotiationHistory": list(row.get("negotiation_history") or []),
                    },
                )
            if is_owner and current_state not in {"proposed", "countered_by_requester", "none"}:
                raise AnswerRequestError("not_your_turn")
            if not is_owner and current_state != "countered_by_owner":
                raise AnswerRequestError("not_your_turn")

            agreed = int(row.get("offered_amount_cents") or 0)
            round_num = int(row.get("negotiation_round") or 0)
            history = list(row.get("negotiation_history") or [])
            history.append(
                {
                    "round": round_num,
                    "actor": "owner" if is_owner else "requester",
                    "action": "accepted",
                    "amountCents": agreed,
                    "at": datetime.now(UTC).isoformat(),
                }
            )
            connection.execute(
                text(
                    """UPDATE pkm_answer_requests
                       SET negotiation_state = 'accepted',
                           agreed_amount_cents = :agreed,
                           negotiation_history = CAST(:neg_history AS JSONB),
                           updated_at = clock_timestamp()
                       WHERE request_id = :request"""
                ),
                {
                    "request": request_id,
                    "agreed": agreed,
                    "neg_history": json.dumps(history),
                },
            )
            counterpart = row["requester_user_id"] if is_owner else row["owner_user_id"]
            self._feed(
                connection,
                user_id=counterpart,
                event_type="answer_request_offer_accepted",
                request_id=request_id,
                status=row["status"],
                extra_metadata={
                    "round": round_num,
                    "negotiation_state": "accepted",
                    "audience": "requester" if is_owner else "owner",
                },
            )
            self._notify_answer_request_changed(
                connection,
                user_ids=(str(row["owner_user_id"]), str(row["requester_user_id"])),
                request_id=request_id,
                tag=f"accepted:r{round_num}",
            )
            return (
                counterpart,
                round_num,
                {
                    "requestId": request_id,
                    "negotiationState": "accepted",
                    "negotiationRound": round_num,
                    "agreedAmountCents": agreed,
                    "currencyLabel": HUSSH_COIN_DISPLAY_NAME,
                    "negotiationHistory": history,
                },
            )

        counterpart, round_num, payload = await self._transaction(write)
        if counterpart:
            await self._emit_zero_pii_event(
                recipient_user_id=counterpart,
                event_type="answer_request_offer_accepted",
                resource_id=request_id,
                revision=f"acc-{round_num}",
                metadata={"agreed_coins": str(payload["agreedAmountCents"])},
            )
        return payload

    async def quote_escrow(
        self,
        *,
        requester_user_id: str,
        request_id: str,
    ) -> dict[str, Any]:
        """Return requester's live hussh Coin balance split vs Stripe shortfall."""
        mode = answer_stripe_mode()

        def read(connection):
            row = self._row(
                connection,
                """SELECT request_id, requester_user_id, amount_cents,
                          agreed_amount_cents, offered_amount_cents, status
                   FROM pkm_answer_requests
                   WHERE request_id = :request AND requester_user_id = :requester""",
                {"request": request_id, "requester": requester_user_id},
            )
            if row is None:
                raise AnswerRequestError("request_unavailable")
            price = row.get("amount_cents")
            if price is None:
                price = row.get("agreed_amount_cents")
            if price is None:
                price = row.get("offered_amount_cents") or 0
            try:
                quote = quote_request_escrow(
                    connection,
                    requester_user_id=requester_user_id,
                    amount_coins=int(price),
                    stripe_mode=mode,
                )
            except HusshCoinEscrowError as exc:
                raise AnswerRequestError(str(exc)) from None
            data = quote.as_dict()
            data["requestId"] = request_id
            data["requestStatus"] = row["status"]
            data["stripeMode"] = mode
            return data

        return await self._transaction(read)

    async def pay_with_escrow(
        self,
        *,
        requester_user_id: str,
        request_id: str,
    ) -> dict[str, Any]:
        """Settle an approved staged reply directly with hussh Coin wallet escrow."""
        mode = answer_stripe_mode()

        def write(connection):
            row = self._row(
                connection,
                """SELECT r.request_id, r.owner_user_id, r.requester_user_id, r.status,
                          r.amount_cents, r.terms_digest, r.escrow_id,
                          d.has_content AS staged_has_content,
                          d.source_kind AS staged_source_kind
                   FROM pkm_answer_requests r
                   LEFT JOIN pkm_answer_deliveries d ON d.request_id = r.request_id
                   WHERE r.request_id = :request AND r.requester_user_id = :requester
                   FOR UPDATE OF r""",
                {"request": request_id, "requester": requester_user_id},
            )
            if row is None:
                raise AnswerRequestError("request_unavailable")
            if row["status"] == "answered":
                raise AnswerRequestError("payment_already_paid")
            if row["status"] != "approved":
                raise AnswerRequestError("payment_not_ready")
            if not row.get("staged_has_content"):
                raise AnswerRequestError("answer_not_ready")
            amount = int(row.get("amount_cents") or 0)
            if not valid_answer_price_cents(amount):
                raise AnswerRequestError("invalid_price")
            self._require_active_connection(connection, row["owner_user_id"], requester_user_id)

            try:
                held = hold_escrow(
                    connection,
                    request_id=request_id,
                    requester_user_id=requester_user_id,
                    owner_user_id=row["owner_user_id"],
                    amount_coins=amount,
                    stripe_mode=mode,
                    terms_digest=row["terms_digest"],
                    allow_stripe_shortfall=False,
                )
                released = release_escrow(connection, request_id=request_id)
            except HusshCoinEscrowError as exc:
                raise AnswerRequestError(str(exc)) from None

            connection.execute(
                text(
                    """UPDATE pkm_answer_requests
                       SET status = 'answered',
                           answered_at = clock_timestamp(),
                           negotiation_state = 'accepted',
                           agreed_amount_cents = :amount,
                           updated_at = clock_timestamp()
                       WHERE request_id = :request"""
                ),
                {"request": request_id, "amount": amount},
            )
            self._feed(
                connection,
                user_id=requester_user_id,
                event_type="answer_delivered",
                request_id=request_id,
                status="answered",
            )
            return row["owner_user_id"], {
                "requestId": request_id,
                "status": "answered",
                "paid": True,
                "currencyLabel": HUSSH_COIN_DISPLAY_NAME,
                "amountCoins": amount,
                "escrowId": (released or held)["escrowId"],
                "escrowStatus": (released or held)["status"],
            }

        owner_uid, payload = await self._transaction(write)
        await self._emit_zero_pii_event(
            recipient_user_id=owner_uid,
            event_type="answer_payment_settled",
            resource_id=request_id,
            metadata={"settled_coins": str(payload["amountCoins"])},
        )
        await self._emit_zero_pii_event(
            recipient_user_id=requester_user_id,
            event_type="answer_delivered",
            resource_id=request_id,
        )
        return payload

    async def mark_not_found(
        self,
        *,
        owner_user_id: str,
        request_id: str,
        reason: str | None = None,
    ) -> dict[str, Any]:
        """Close an open-ended request honestly as not_found with zero charge & full escrow refund."""
        clean_reason = _validate_negotiation_note(reason) or "No matching information found."

        def write(connection):
            row = self._row(
                connection,
                """SELECT request_id, owner_user_id, requester_user_id, status, escrow_id
                   FROM pkm_answer_requests
                   WHERE request_id = :request AND owner_user_id = :owner
                   FOR UPDATE""",
                {"request": request_id, "owner": owner_user_id},
            )
            if row is None:
                raise AnswerRequestError("request_unavailable")
            if row["status"] in TERMINAL_STATUSES:
                raise AnswerRequestError("request_not_declinable")
            connection.execute(
                text(
                    """UPDATE pkm_answer_requests
                       SET status = 'not_found',
                           not_found_reason = :reason,
                           updated_at = clock_timestamp()
                       WHERE request_id = :request"""
                ),
                {"request": request_id, "reason": clean_reason},
            )
            refunded = (
                refund_escrow(connection, request_id=request_id)
                if row.get("escrow_id") is not None
                else None
            )
            file_refund(connection, request_id, "not_found")
            self._feed(
                connection,
                user_id=row["requester_user_id"],
                event_type="answer_request_not_found",
                request_id=request_id,
                status="not_found",
            )
            return row["requester_user_id"], {
                "requestId": request_id,
                "status": "not_found",
                "notFoundReason": clean_reason,
                "charged": False,
                "escrowRefund": refunded,
            }

        requester_uid, payload = await self._transaction(write)
        await self._emit_zero_pii_event(
            recipient_user_id=requester_uid,
            event_type="answer_request_not_found",
            resource_id=request_id,
        )
        return payload

    async def link_browser_task(
        self,
        *,
        owner_user_id: str,
        request_id: str,
        browser_task_id: str,
    ) -> dict[str, Any]:
        """Associate an owner's Sandbox Browser task with a pending open-ended request."""
        clean_task_id = str(browser_task_id or "").strip()[:128]
        if not clean_task_id:
            raise AnswerRequestError("invalid_browser_task")

        def write(connection):
            row = self._row(
                connection,
                """SELECT request_id, owner_user_id, status
                   FROM pkm_answer_requests
                   WHERE request_id = :request AND owner_user_id = :owner
                   FOR UPDATE""",
                {"request": request_id, "owner": owner_user_id},
            )
            if row is None:
                raise AnswerRequestError("request_unavailable")
            if row["status"] in TERMINAL_STATUSES:
                raise AnswerRequestError("request_not_approvable")
            connection.execute(
                text(
                    """UPDATE pkm_answer_requests
                       SET linked_browser_task_id = :task_id,
                           updated_at = clock_timestamp()
                       WHERE request_id = :request"""
                ),
                {"request": request_id, "task_id": clean_task_id},
            )
            return {
                "requestId": request_id,
                "linkedBrowserTaskId": clean_task_id,
                "status": row["status"],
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
                """SELECT *, (expires_at <= clock_timestamp()) AS past_expiry FROM pkm_answer_requests
                WHERE request_id=:request AND owner_user_id=:owner FOR UPDATE""",
                {"request": request_id, "owner": owner_user_id},
            )
            if row is None or row["status"] != "awaiting_owner" or row["amount_cents"] is not None:
                raise AnswerRequestError("request_not_resolvable")
            self._require_unexpired(row)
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

    async def pending_for_owner(
        self,
        *,
        owner_user_id: str,
        include_settled: bool = False,
        settled_limit: int = 25,
    ) -> list[dict[str, Any]]:
        """Questions awaiting this owner's review, with the resolved scopes.

        Carries `resolutionMode` so unresolved questions offer retry or decline.
        Also includes `awaiting_owner_engagement` zero-token arrivals with an
        inline Morphy-One A2UI arrival surface. When `include_settled=True`,
        appends recent settled/revoked/declined owner-deferred records so the
        rolling Main Chat timeline persists chronological receipts across reloads.
        """
        from hushh_mcp.one_adk.morphy_a2ui import build_owner_arrival_surface

        def read(connection):
            rows = list(
                connection.execute(
                    text(
                        """SELECT request_id, requester_user_id, question, period_start,
                              period_end, status, engagement_mode, format_preference,
                              offered_amount_cents, agreed_amount_cents,
                              negotiation_state, negotiation_round, negotiation_history,
                              escrow_id, owner_steering_prompt, linked_browser_task_id,
                              not_found_reason, remind_monthly, vault_blob_ref,
                              resolution_mode, resolution_skipped_reason,
                              created_at, answered_at, revoked_at, disposed_at
                       FROM pkm_answer_requests
                       WHERE owner_user_id = :owner
                         AND status IN ('awaiting_owner_engagement', 'awaiting_owner', 'pending_resolution')
                         AND expires_at > clock_timestamp()
                       ORDER BY created_at"""
                    ),
                    {"owner": owner_user_id},
                )
                .mappings()
                .all()
            )
            if include_settled:
                settled_rows = (
                    connection.execute(
                        text(
                            """SELECT request_id, requester_user_id, question, period_start,
                                  period_end, status, engagement_mode, format_preference,
                                  offered_amount_cents, agreed_amount_cents,
                                  negotiation_state, negotiation_round, negotiation_history,
                                  escrow_id, owner_steering_prompt, linked_browser_task_id,
                                  not_found_reason, remind_monthly, vault_blob_ref,
                                  resolution_mode, resolution_skipped_reason,
                                  created_at, answered_at, revoked_at, disposed_at
                           FROM pkm_answer_requests
                           WHERE owner_user_id = :owner
                             AND engagement_mode = 'owner_deferred'
                             AND (
                               status IN ('answered', 'revoked', 'declined', 'not_found')
                               OR (status = 'approved' AND vault_blob_ref IS NOT NULL)
                             )
                             AND created_at >= clock_timestamp() - interval '30 days'
                           ORDER BY created_at DESC
                           LIMIT :lim"""
                        ),
                        {"owner": owner_user_id, "lim": max(1, min(int(settled_limit), 50))},
                    )
                    .mappings()
                    .all()
                )
                seen_ids = {str(r["request_id"]) for r in rows}
                for sr in reversed(settled_rows):
                    if str(sr["request_id"]) not in seen_ids:
                        rows.append(sr)
                rows.sort(key=lambda r: r.get("created_at") or 0)
            grant_map = read_grant_summary_map(
                connection, request_ids=[str(r["request_id"]) for r in rows]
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
                    "agreedAmountCents": row.get("agreed_amount_cents"),
                    "negotiationState": row.get("negotiation_state") or "none",
                    "negotiationRound": int(row.get("negotiation_round") or 0),
                    "negotiationHistory": list(row.get("negotiation_history") or []),
                    "escrowId": str(row["escrow_id"]) if row.get("escrow_id") else None,
                    "steeringPrompt": row.get("owner_steering_prompt"),
                    "linkedBrowserTaskId": row.get("linked_browser_task_id"),
                    "notFoundReason": row.get("not_found_reason"),
                    "currencyLabel": HUSSH_COIN_DISPLAY_NAME,
                    "remindMonthly": bool(row.get("remind_monthly")),
                    "vaultBlobRef": row.get("vault_blob_ref"),
                    "fileGrant": grant_map.get(str(row["request_id"])),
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
                    "createdAt": row["created_at"].isoformat() if row.get("created_at") else None,
                    "answeredAt": row["answered_at"].isoformat()
                    if row.get("answered_at")
                    else None,
                    "revokedAt": row["revoked_at"].isoformat() if row.get("revoked_at") else None,
                    "disposedAt": row["disposed_at"].isoformat()
                    if row.get("disposed_at")
                    else None,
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
                    effective_amount_cents = (
                        row.get("agreed_amount_cents")
                        if row.get("agreed_amount_cents") is not None
                        else offered_cents
                    )
                    entry["arrivalSurface"] = build_owner_arrival_surface(
                        request_id=str(row["request_id"]),
                        requester_name=requester_name,
                        question=row["question"],
                        format_preference=fmt_val,
                        offered_amount_cents=int(effective_amount_cents or 0),
                        negotiation_state=row.get("negotiation_state"),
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
                """SELECT *, (expires_at <= clock_timestamp()) AS past_expiry FROM pkm_answer_requests
                   WHERE request_id = :request FOR UPDATE""",
                {"request": request_id},
            )
            if request is None or request["owner_user_id"] != owner_user_id:
                raise AnswerRequestError("request_unavailable")
            if request["status"] != "awaiting_owner" or request["resolution_mode"] != "agent":
                raise AnswerRequestError("request_not_approvable")
            self._require_unexpired(request)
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
            return digest, str(request["requester_user_id"])

        digest, requester_uid = await self._transaction(write)
        await self._emit_zero_pii_event(
            recipient_user_id=requester_uid,
            event_type="answer_request_payment_ready",
            resource_id=request_id,
        )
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
            presentation = answer_request_presentation(row, user_id, request_id=request_id)
            effective_status = presentation["requestStatus"]
            expires_at = row.get("expires_at")
            owner_display_name = presentation["ownerDisplayName"]
            requester_display_name = presentation["requesterDisplayName"]
            result = {
                "role": "owner" if row["owner_user_id"] == user_id else "requester",
                "requestStatus": effective_status,
                "question": row["question"],
                "createdAt": row["created_at"].isoformat() if row.get("created_at") else None,
                "expiresAt": expires_at.isoformat() if expires_at else None,
                "answeredAt": row["answered_at"].isoformat() if row.get("answered_at") else None,
                "cancelledAt": (
                    row["cancelled_at"].isoformat() if row.get("cancelled_at") else None
                ),
                "declinedAt": row["declined_at"].isoformat() if row.get("declined_at") else None,
                "ownerDisplayName": owner_display_name,
                "requesterDisplayName": requester_display_name,
                "engagementMode": row.get("engagement_mode") or "immediate",
                "formatPreference": row.get("format_preference") or "either",
                "remindMonthly": bool(row.get("remind_monthly")),
                "amountCents": row.get("amount_cents"),
                "offeredAmountCents": row.get("offered_amount_cents"),
                "agreedAmountCents": row.get("agreed_amount_cents"),
                "negotiationState": row.get("negotiation_state") or "none",
                "negotiationRound": int(row.get("negotiation_round") or 0),
                "negotiationHistory": list(row.get("negotiation_history") or []),
                "escrowId": str(row["escrow_id"]) if row.get("escrow_id") else None,
                "steeringPrompt": (
                    row.get("owner_steering_prompt") if row["owner_user_id"] == user_id else None
                ),
                "linkedBrowserTaskId": (
                    row.get("linked_browser_task_id") if row["owner_user_id"] == user_id else None
                ),
                "notFoundReason": row.get("not_found_reason"),
                "revokedAt": row["revoked_at"].isoformat() if row.get("revoked_at") else None,
                "disposedAt": row["disposed_at"].isoformat() if row.get("disposed_at") else None,
                "disposed": bool(
                    row.get("status") == "revoked" and row.get("disposed_at") is not None
                ),
                "revocationReason": row.get("revocation_reason"),
                "currencyLabel": HUSSH_COIN_DISPLAY_NAME,
                "requesterKeyReady": bool(row["requester_key_ready"]),
                "deliveryRecipientKeyId": row["delivery_recipient_key_id"],
                "deliveryRecipientKeyActive": bool(row["delivery_recipient_key_active"]),
                # The same proof checkout and settlement require, for memory
                # answers, sealed files and combined replies alike.
                "answerPrepared": bool(
                    row.get("staged_has_content")
                    and row["delivery_recipient_key_active"]
                    and PkmAnswerPaymentService._has_prepared_stage(
                        {
                            "has_content": row["staged_has_content"],
                            "source_revisions": row["staged_revisions"],
                            "source_kind": row.get("delivery_source_kind"),
                            "vault_blob_ref": row["staged_vault_blob_ref"],
                        },
                        row,
                    )
                ),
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
                approved_scopes = [entry for entry in scopes if entry["approved"]]
                blob_ref = row.get("vault_blob_ref")
                if not approved_scopes and isinstance(blob_ref, dict):
                    scope_label = str(blob_ref.get("scopeLabel") or "Shared artifact").strip()
                    file_name = str(blob_ref.get("fileName") or "Reply").strip()
                    label = f"{scope_label} ({file_name})"[:160]
                    result["coverage"] = {
                        "included": [{"scope": "attr.one.shared_artifact", "label": label}],
                        "notIncluded": [],
                    }
                    result["answerSourceKind"] = row.get("delivery_source_kind") or "vault_blob"
                else:
                    result["coverage"] = {
                        "included": [
                            {"scope": entry["scope"], "label": entry["label"]}
                            for entry in approved_scopes
                        ],
                        "notIncluded": [
                            {"scope": entry["scope"], "label": entry["label"]}
                            for entry in scopes
                            if not entry["approved"]
                        ],
                    }
            grant_lookup = read_grant_summary_map(connection, request_ids=[request_id])
            if request_id in grant_lookup:
                result["fileGrant"] = grant_lookup[request_id]
            return result

        return await self._transaction(read)

    async def decline(self, *, owner_user_id: str, request_id: str) -> dict[str, Any]:
        def write(connection):
            request = self._row(
                connection,
                """SELECT status, owner_user_id, requester_user_id, escrow_id
                   FROM pkm_answer_requests WHERE request_id = :request FOR UPDATE""",
                {"request": request_id},
            )
            if request is None or request["owner_user_id"] != owner_user_id:
                raise AnswerRequestError("request_unavailable")
            if request["status"] in TERMINAL_STATUSES:
                raise AnswerRequestError("request_not_declinable")
            connection.execute(
                text(
                    """UPDATE pkm_answer_requests
                       SET status = 'declined', declined_at = clock_timestamp(),
                           negotiation_state = CASE
                             WHEN negotiation_state IN ('proposed', 'countered_by_owner', 'countered_by_requester')
                             THEN 'declined'
                             ELSE negotiation_state
                           END,
                           updated_at = clock_timestamp()
                       WHERE request_id = :request"""
                ),
                {"request": request_id},
            )
            if request.get("escrow_id") is not None:
                refund_escrow(connection, request_id=request_id)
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

    async def revoke_and_dispose(
        self,
        *,
        owner_user_id: str,
        request_id: str,
        reason: str | None = None,
    ) -> dict[str, Any]:
        """Revoke an approved or delivered answer and purge its server-side ciphertext row.

        Owner-scoped and atomic: deletes the delivered envelope row in
        ``pkm_answer_deliveries`` (ciphertext, iv, ephemeral key, vault_blob_ref)
        and clears ``pkm_answer_requests.vault_blob_ref`` while leaving the owner's
        own Private Files untouched. Any unsettled escrow or pre-delivery payment
        is refunded in the same transaction. Already-revoked rows return idempotently.
        """
        clean_reason = _validate_negotiation_note(reason)

        def write(connection):
            row = self._row(
                connection,
                """SELECT request_id, owner_user_id, requester_user_id, status,
                          escrow_id, revoked_at, disposed_at, revocation_reason
                   FROM pkm_answer_requests
                   WHERE request_id = :request AND owner_user_id = :owner
                   FOR UPDATE""",
                {"request": request_id, "owner": owner_user_id},
            )
            if row is None:
                raise AnswerRequestError("request_unavailable")
            if row["status"] == "revoked":
                # Ensure no residual staged/delivered envelope remains even on replay.
                replay_delete_target = release_envelope_in_tx(connection, request_id=request_id)
                connection.execute(
                    text("DELETE FROM pkm_answer_deliveries WHERE request_id = :request"),
                    {"request": request_id},
                )
                return (
                    None,
                    replay_delete_target,
                    {
                        "revoked": True,
                        "disposed": True,
                        "alreadyRevoked": True,
                        "requestId": request_id,
                        "status": "revoked",
                        "revokedAt": row["revoked_at"].isoformat()
                        if row.get("revoked_at")
                        else None,
                        "disposedAt": row["disposed_at"].isoformat()
                        if row.get("disposed_at")
                        else None,
                        "revocationReason": row.get("revocation_reason"),
                        "deletedDeliveryRows": 0,
                        "ownerFilePreserved": True,
                    },
                )
            if row["status"] not in {"approved", "answering", "answered"}:
                raise AnswerRequestError("request_not_revocable")

            # Delete wrapped-DEK envelope FIRST (0ms access cut), flag sibling live grants
            # for forward-secrecy DEK rotation, and decrement object refcount.
            grant_revoke = revoke_grant_in_tx(connection, request_id=request_id)
            shared_delete_target = release_envelope_in_tx(connection, request_id=request_id)
            deleted = connection.execute(
                text("DELETE FROM pkm_answer_deliveries WHERE request_id = :request"),
                {"request": request_id},
            ).rowcount

            updated = self._row(
                connection,
                """UPDATE pkm_answer_requests
                   SET status = 'revoked',
                       vault_blob_ref = NULL,
                       revoked_at = clock_timestamp(),
                       disposed_at = clock_timestamp(),
                       revocation_reason = :reason,
                       updated_at = clock_timestamp()
                   WHERE request_id = :request
                   RETURNING revoked_at, disposed_at""",
                {"request": request_id, "reason": clean_reason},
            )
            escrow_refund = None
            if row["status"] != "answered":
                if row.get("escrow_id") is not None:
                    escrow_refund = refund_escrow(connection, request_id=request_id)
                file_refund(connection, request_id, "owner_revoked")

            self._feed(
                connection,
                user_id=row["requester_user_id"],
                event_type="answer_request_revoked",
                request_id=request_id,
                status="revoked",
            )
            return (
                row["requester_user_id"],
                shared_delete_target,
                {
                    "revoked": True,
                    "disposed": True,
                    "alreadyRevoked": False,
                    "requestId": request_id,
                    "status": "revoked",
                    "revokedAt": updated["revoked_at"].isoformat()
                    if updated and updated.get("revoked_at")
                    else None,
                    "disposedAt": updated["disposed_at"].isoformat()
                    if updated and updated.get("disposed_at")
                    else None,
                    "revocationReason": clean_reason,
                    "deletedDeliveryRows": int(deleted or 0),
                    "ownerFilePreserved": True,
                    "escrowRefund": escrow_refund,
                    **(
                        {
                            "siblingsFlaggedForRotation": grant_revoke[
                                "siblingsFlaggedForRotation"
                            ],
                        }
                        if grant_revoke is not None
                        else {}
                    ),
                },
            )

        requester_uid, shared_delete_target, payload = await self._transaction(write)
        if shared_delete_target is not None:
            disposal = await self._shared_relay().finalize_object_deletion(shared_delete_target)
            payload["sharedObjectState"] = disposal["state"]
            payload["sharedObjectDisposed"] = bool(disposal["disposed"])
        if requester_uid:
            await self._emit_zero_pii_event(
                recipient_user_id=requester_uid,
                event_type="answer_request_revoked",
                resource_id=request_id,
            )
        return payload

    async def list_owner_requests_for_chat(
        self,
        *,
        owner_user_id: str,
        statuses: tuple[str, ...] | None = None,
        limit: int = 20,
    ) -> list[dict[str, Any]]:
        """Read owner-scoped open-ended requests (active or delivered) with zero ciphertext."""
        safe_limit = max(1, min(int(limit), 50))
        allowed = statuses or (
            "awaiting_owner_engagement",
            "pending_resolution",
            "awaiting_owner",
            "approved",
            "answering",
            "answered",
        )

        def read(connection):
            rows = (
                connection.execute(
                    text(
                        """SELECT r.request_id, r.requester_user_id, r.question, r.status,
                                  r.offered_amount_cents, r.agreed_amount_cents, r.amount_cents,
                                  r.negotiation_state, r.negotiation_round, r.negotiation_history,
                                  r.vault_blob_ref,
                                  r.created_at, r.answered_at, r.revoked_at,
                                  COALESCE(i.display_name, 'Connected person') AS requester_label
                           FROM pkm_answer_requests r
                           LEFT JOIN actor_identity_cache i ON i.user_id = r.requester_user_id
                           WHERE r.owner_user_id = :owner
                             AND r.status = ANY(:statuses)
                             AND (r.expires_at > clock_timestamp()
                                  OR r.status <> ALL(:expirable))
                           ORDER BY COALESCE(r.answered_at, r.updated_at, r.created_at) DESC
                           LIMIT :limit"""
                    ),
                    {
                        "owner": owner_user_id,
                        "statuses": list(allowed),
                        "expirable": sorted(NEGOTIABLE_STATUSES),
                        "limit": safe_limit,
                    },
                )
                .mappings()
                .all()
            )
            items: list[dict[str, Any]] = []
            for row in rows:
                blob = (
                    row.get("vault_blob_ref")
                    if isinstance(row.get("vault_blob_ref"), dict)
                    else None
                )
                items.append(
                    {
                        "requestId": str(row["request_id"]),
                        "requesterUserId": str(row["requester_user_id"]),
                        "requesterLabel": str(row["requester_label"] or "Connected person"),
                        "question": str(row["question"] or ""),
                        "status": str(row["status"] or ""),
                        "offeredAmountCents": row.get("offered_amount_cents"),
                        "agreedAmountCents": row.get("agreed_amount_cents"),
                        "amountCents": row.get("amount_cents"),
                        "negotiationState": str(row.get("negotiation_state") or "none"),
                        "negotiationRound": int(row.get("negotiation_round") or 0),
                        "negotiationHistory": (
                            list(row["negotiation_history"])
                            if isinstance(row.get("negotiation_history"), list)
                            else []
                        ),
                        "fileName": str(blob.get("fileName") or "").strip() if blob else None,
                        "answeredAt": row["answered_at"].isoformat()
                        if row.get("answered_at")
                        else None,
                    }
                )
            return items

        return await self._transaction(read)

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
                return stored_has_content, str(request["requester_user_id"]), True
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
            return stored_has_content, str(request["requester_user_id"]), False

        stored_has_content, requester_uid, was_staged = await self._transaction(write)
        await self._emit_zero_pii_event(
            recipient_user_id=requester_uid,
            event_type=(
                "answer_request_payment_ready"
                if was_staged and stored_has_content
                else ("answer_delivered" if stored_has_content else "answer_request_not_found")
            ),
            resource_id=request_id,
        )
        return {"delivered": True, "hasContent": stored_has_content}

    async def fetch_answer(self, *, requester_user_id: str, request_id: str) -> dict[str, Any]:
        def read(connection):
            row = self._row(
                connection,
                """SELECT d.recipient_key_id, d.ciphertext, d.iv,
                          d.sender_ephemeral_public_key_jwk, d.algorithm,
                          d.source_revisions, d.has_content, d.source_kind, d.vault_blob_ref,
                          d.shared_object_id,
                          r.request_id, r.status, r.terms_digest, r.amount_cents, r.escrow_id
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
                row.get("amount_cents") == 0
                and row.get("source_kind") in VAULT_ARTIFACT_SOURCE_KINDS
            )
            if not is_free_vault_blob:
                PkmAnswerPaymentService.require_paid_answer(connection, row)
            if row.get("shared_object_id") is not None:
                active_env = (
                    connection.execute(
                        text(
                            """SELECT o.state, o.expires_at
                           FROM shared_cipher_envelopes e
                           JOIN shared_cipher_objects o ON o.object_id = e.object_id
                           WHERE e.request_id = :request
                             AND e.recipient_user_id = :requester"""
                        ),
                        {"request": request_id, "requester": requester_user_id},
                    )
                    .mappings()
                    .first()
                )
                if active_env is None or active_env["state"] != "active":
                    raise AnswerRequestError("answer_unavailable")
                if active_env["expires_at"] is not None and active_env[
                    "expires_at"
                ] <= datetime.now(UTC):
                    raise AnswerRequestError("shared_object_expired")
            return row

        row = await self._transaction(read)
        shared_obj_id = (
            str(row["shared_object_id"]) if row.get("shared_object_id") is not None else None
        )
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
            "sharedObjectId": shared_obj_id,
        }

    # --------------------------------------------------------------- cancel

    async def cancel(self, *, requester_user_id: str, request_id: str) -> dict[str, Any]:
        """The requester withdraws before delivery and is refunded in full."""

        def write(connection):
            request = self._row(
                connection,
                """SELECT r.status, r.requester_user_id, r.escrow_id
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
            if request["status"] in TERMINAL_STATUSES:
                raise AnswerRequestError("request_not_cancellable")
            updated = (
                connection.execute(
                    text(
                        """UPDATE pkm_answer_requests
                       SET status = 'cancelled', cancelled_at = clock_timestamp(),
                           updated_at = clock_timestamp()
                       WHERE request_id = :request
                       RETURNING cancelled_at"""
                    ),
                    {"request": request_id},
                )
                .mappings()
                .first()
            )
            if request.get("escrow_id") is not None:
                refund_escrow(connection, request_id=request_id)
            file_refund(connection, request_id, "requester_cancelled")
            return updated["cancelled_at"] if updated else None

        cancelled_at = await self._transaction(write)
        return {
            "cancelled": True,
            "requestStatus": "cancelled",
            "cancelledAt": cancelled_at.isoformat() if cancelled_at else None,
        }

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
