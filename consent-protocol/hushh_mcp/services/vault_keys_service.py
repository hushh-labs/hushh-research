# hushh_mcp/services/vault_keys_service.py
"""
Vault Keys Service
==================

Service layer for vault_keys + vault_key_wrappers operations.

This service stores encrypted wrappers for the same vault DEK across enrolled
unlock methods (passphrase, biometric, passkey/PRF) plus recovery wrapper.
The backend never sees plaintext vault key material.
"""

from __future__ import annotations

import json
import logging
import os
import time
from datetime import datetime, timezone
from typing import Any, Dict, Optional
from urllib.parse import urlparse

from sqlalchemy import text
from starlette.concurrency import run_in_threadpool

from db.db_client import DatabaseExecutionError, get_db
from hushh_mcp.onboarding_contract import (
    normalize_one_chat_onboarding,
    normalize_setup_capability_declined_ids,
    normalize_setup_capability_id,
    normalize_setup_capability_ids,
)

logger = logging.getLogger(__name__)

ALLOWED_METHODS = {
    "passphrase",
    "generated_default_native_biometric",
    "generated_default_web_prf",
    "generated_default_native_passkey_prf",
}
ONE_RUNTIME_SETUP_CHOICES = {"hushh_managed_vertex", "byok_pending_vault"}
INITIAL_CONTACTS_COLUMNS = {
    "initial_contacts_source",
    "initial_contacts_welcome_acknowledged",
    "initial_contacts_circle_id",
}
# Read only where the schema has them; an offline copy may predate the migration.
OFFLINE_OPTIONAL_COLUMNS = INITIAL_CONTACTS_COLUMNS | {"environment_enrolled_at"}


# Only insertions can opt into the single-question greeting. The two
# retired questions are already skipped, including for older clients.
FIRST_CHAT_ONBOARDING = json.dumps(
    normalize_one_chat_onboarding(
        {"version": 1, "firstChat": True, "status": "in_progress", "skipped": ["focus", "tone"]}
    )
)


# Every write moves the revision, so writes sent together take turns.
_SETUP_WRITE_ATTEMPTS = 6


class _SetupStateChanged(Exception):
    """The account row changed between reading setup state and writing it."""

    def __init__(self, seen_at_ms: int) -> None:
        super().__init__("setup state changed")
        self.seen_at_ms = seen_at_ms


class VaultKeysService:
    """Service layer for multi-wrapper vault key operations."""

    VAULT_STATE_CACHE_TTL_SECONDS = 180

    def __init__(self):
        self._db = None
        self._vault_state_cache: dict[str, tuple[float, Dict[str, Any]]] = {}

    def _get_db(self):
        """Get database client (private - ONLY for internal service use)."""
        if self._db is None:
            self._db = get_db()
        return self._db

    def _offline_initial_contacts_columns(self) -> Optional[set[str]]:
        """Inspect only the optional signup columns in an offline SQLite DB."""
        present = self._offline_optional_columns()
        return None if present is None else present & INITIAL_CONTACTS_COLUMNS

    def _offline_optional_columns(self) -> Optional[set[str]]:
        """Optional columns an offline SQLite DB has, or None on PostgreSQL."""
        if str(os.getenv("DB_OFFLINE", "0")).strip().lower() not in {"1", "true", "yes", "on"}:
            return None
        db = self._get_db()
        dialect_name = getattr(getattr(getattr(db, "engine", None), "dialect", None), "name", None)
        if dialect_name != "sqlite":
            return None
        columns = db.execute_raw('PRAGMA table_info("vault_keys")').data
        return OFFLINE_OPTIONAL_COLUMNS.intersection(row["name"] for row in columns)

    def _user_entry_projection(self) -> str:
        columns = (
            "user_id,vault_status,vault_key_hash,first_login_at,last_login_at,login_count,"
            "setup_completed,setup_skipped,setup_completed_at,"
            "nav_setup_completed_at,nav_setup_skipped_at,"
            "setup_capability_ids,setup_capability_declined_ids,setup_capabilities_updated_at,setup_state_updated_at,one_runtime_setup_choice,one_chat_onboarding,"
            "onboarding_journey_version,onboarding_phase,onboarding_active_capability,"
            "onboarding_resume_route,onboarding_callback_state,onboarding_callback_attempt_id,onboarding_journey_updated_at,"
            "initial_contacts_source,initial_contacts_welcome_acknowledged,initial_contacts_circle_id,"
            "environment_enrolled_at,created_at,updated_at"
        )
        present = self._offline_optional_columns()
        if present is None:
            return columns
        # SQLite can interpret a quoted missing column as a string literal.
        # Omit only absent signup metadata so serialization returns null.
        return ",".join(
            column
            for column in columns.split(",")
            if column not in OFFLINE_OPTIONAL_COLUMNS or column in present
        )

    def _get_cached_vault_state(self, user_id: str) -> Optional[Dict[str, Any]]:
        cached = self._vault_state_cache.get(user_id)
        if not cached:
            return None
        cached_at, payload = cached
        if time.time() - cached_at > self.VAULT_STATE_CACHE_TTL_SECONDS:
            self._vault_state_cache.pop(user_id, None)
            return None
        return payload

    def _set_cached_vault_state(self, user_id: str, payload: Optional[Dict[str, Any]]) -> None:
        if payload is None:
            self._vault_state_cache.pop(user_id, None)
            return
        self._vault_state_cache[user_id] = (time.time(), payload)

    def _invalidate_vault_state_cache(self, user_id: str) -> None:
        self._vault_state_cache.pop(user_id, None)

    def ensure_actor_profile(self, user_id: str) -> bool:
        """Ensure vault-backed users are present in the actor profile spine."""
        user_id_clean = (user_id or "").strip()
        if not user_id_clean:
            return False

        db = self._get_db()
        with db.engine.begin() as conn:
            result = conn.execute(
                text(
                    """
                    INSERT INTO actor_profiles (
                        user_id,
                        personas,
                        last_active_persona,
                        investor_marketplace_opt_in
                    )
                    SELECT
                        :user_id,
                        ARRAY['investor'],
                        'investor',
                        FALSE
                    WHERE EXISTS (
                        SELECT 1
                        FROM vault_keys
                        WHERE user_id = :user_id
                    )
                    ON CONFLICT (user_id) DO NOTHING
                    RETURNING user_id
                    """
                ),
                {"user_id": user_id_clean},
            )
            inserted = result.fetchone() is not None

        if inserted:
            logger.info(
                "actor profile created for vault user %s", self._mask_user_id(user_id_clean)
            )
        return True

    @staticmethod
    def _mask_user_id(user_id: str) -> str:
        if not user_id:
            return "<unknown>"
        if len(user_id) <= 8:
            return user_id
        return f"{user_id[:4]}...{user_id[-4:]}"

    @staticmethod
    def _clean_text(value: Optional[str], *, allow_none: bool = False) -> Optional[str]:
        if value is None:
            return None if allow_none else ""
        cleaned = value.strip()
        lowered = cleaned.lower()
        if lowered in {"", "null", "undefined", "none"}:
            return None if allow_none else ""
        return cleaned

    @staticmethod
    def _clean_base64ish(value: Optional[str], *, allow_none: bool = False) -> Optional[str]:
        text = VaultKeysService._clean_text(value, allow_none=allow_none)
        if text is None:
            return None
        return "".join(text.split())

    @staticmethod
    def _iso(value: Any) -> Optional[str]:
        """Stringify a DB-driver datetime before it leaves this service.

        Defensive: postgrest normally returns timestamps as strings already,
        but a raw datetime reaching a live-voice tool result would crash the
        session's plain json.dumps with no result ever reaching the user.
        """
        if value is None:
            return None
        if isinstance(value, datetime):
            if value.tzinfo is None:
                value = value.replace(tzinfo=timezone.utc)
            return str(value.astimezone(timezone.utc).isoformat())
        return str(value)

    @staticmethod
    def _normalize_method(method: Optional[str]) -> str:
        normalized = (VaultKeysService._clean_text(method) or "").lower()
        if normalized not in ALLOWED_METHODS:
            raise ValueError(f"Unsupported vault method: {method}")
        return normalized

    @staticmethod
    def _normalize_wrapper_id(wrapper_id: Optional[str]) -> str:
        cleaned = VaultKeysService._clean_text(wrapper_id) or "default"
        normalized = cleaned.strip()
        if not normalized:
            return "default"
        return normalized

    @staticmethod
    def _is_passkey_method(method: str) -> bool:
        return method in {"generated_default_web_prf", "generated_default_native_passkey_prf"}

    @staticmethod
    def _normalize_vault_status(value: Optional[str]) -> str:
        normalized = (value or "").strip().lower()
        if normalized in {"placeholder", "active"}:
            return normalized
        return "active"

    @staticmethod
    def _normalize_bool_or_none(value: Any) -> Optional[bool]:
        if value is None:
            return None
        if isinstance(value, bool):
            return value
        if isinstance(value, (int, float)):
            return bool(value)
        if isinstance(value, str):
            lowered = value.strip().lower()
            if lowered in {"true", "1", "yes"}:
                return True
            if lowered in {"false", "0", "no"}:
                return False
        return None

    @staticmethod
    def _normalize_int_ms_or_none(value: Any) -> Optional[int]:
        if value is None:
            return None
        try:
            return int(value)
        except (TypeError, ValueError):
            return None

    @staticmethod
    def _normalize_one_runtime_setup_choice(value: Any) -> Optional[str]:
        if value is None:
            return None
        normalized = str(value).strip()
        return normalized if normalized in ONE_RUNTIME_SETUP_CHOICES else None

    @staticmethod
    def _now_ms() -> int:
        return int(datetime.now(tz=timezone.utc).timestamp() * 1000)

    @classmethod
    def _serialize_user_entry(cls, row: Dict[str, Any]) -> Dict[str, Any]:
        return {
            "userId": row.get("user_id"),
            "vaultStatus": cls._normalize_vault_status(row.get("vault_status")),
            "firstLoginAt": cls._normalize_int_ms_or_none(row.get("first_login_at")),
            "lastLoginAt": cls._normalize_int_ms_or_none(row.get("last_login_at")),
            "loginCount": int(row.get("login_count") or 0),
            "setupCompleted": cls._normalize_bool_or_none(row.get("setup_completed")),
            "setupSkipped": cls._normalize_bool_or_none(row.get("setup_skipped")),
            "setupCompletedAt": cls._normalize_int_ms_or_none(row.get("setup_completed_at")),
            "navSetupCompletedAt": cls._normalize_int_ms_or_none(row.get("nav_setup_completed_at")),
            "navSetupSkippedAt": cls._normalize_int_ms_or_none(row.get("nav_setup_skipped_at")),
            "setupCapabilityIds": cls._normalize_explored_ids(row.get("setup_capability_ids")),
            "setupCapabilityDeclinedIds": cls._normalize_declined_ids(
                row.get("setup_capability_declined_ids")
            ),
            "setupCapabilitiesUpdatedAt": cls._normalize_int_ms_or_none(
                row.get("setup_capabilities_updated_at")
            ),
            "setupStateUpdatedAt": cls._normalize_int_ms_or_none(row.get("setup_state_updated_at")),
            "oneChatOnboarding": cls._normalize_one_chat_onboarding(row.get("one_chat_onboarding")),
            "initialContactsSource": row.get("initial_contacts_source")
            if row.get("initial_contacts_source") in {"google", "device", "none"}
            else None,
            "initialContactsWelcomeAcknowledged": cls._normalize_bool_or_none(
                row.get("initial_contacts_welcome_acknowledged")
            ),
            "initialContactsCircleId": str(row["initial_contacts_circle_id"])
            if row.get("initial_contacts_circle_id")
            else None,
            "oneRuntimeSetupChoice": cls._normalize_one_runtime_setup_choice(
                row.get("one_runtime_setup_choice")
            ),
            "onboardingJourneyVersion": cls._normalize_int_ms_or_none(
                row.get("onboarding_journey_version")
            ),
            "onboardingPhase": row.get("onboarding_phase"),
            "onboardingActiveCapability": normalize_setup_capability_id(
                row.get("onboarding_active_capability")
            ),
            "onboardingResumeRoute": row.get("onboarding_resume_route"),
            "onboardingCallbackState": row.get("onboarding_callback_state"),
            "onboardingCallbackAttemptId": row.get("onboarding_callback_attempt_id"),
            "onboardingJourneyUpdatedAt": cls._normalize_int_ms_or_none(
                row.get("onboarding_journey_updated_at")
            ),
            # Phone admission belongs to a first sign-up. Someone who has already
            # opened a vault here passed it, and a reset does not undo that.
            "phoneMandateExempt": row.get("environment_enrolled_at") is not None,
            "createdAt": cls._normalize_int_ms_or_none(row.get("created_at")),
            "updatedAt": cls._normalize_int_ms_or_none(row.get("updated_at")),
        }

    @staticmethod
    def _normalize_explored_ids(raw: Any) -> list[str]:
        """
        Parse the JSON-encoded bounded root-setup marker list stored as TEXT.

        Tolerant of NULL, empty strings, malformed JSON, and non-string members
        so a corrupt row never breaks bootstrap; returns a de-duped, sorted list.
        """
        if raw is None:
            return []
        if isinstance(raw, list):
            decoded: Any = raw
        elif isinstance(raw, str):
            trimmed = raw.strip()
            if not trimmed:
                return []
            try:
                decoded = json.loads(trimmed)
            except (TypeError, ValueError):
                return []
        else:
            return []
        if not isinstance(decoded, list):
            return []
        return normalize_setup_capability_ids(decoded)

    @staticmethod
    def _normalize_declined_ids(raw: Any) -> list[str]:
        """
        Parse the JSON-encoded list of explicitly-declined capability ids.

        Same tolerant shape as `_normalize_explored_ids`: a corrupt or absent
        row never breaks bootstrap, and the result is a de-duped list in
        canonical catalog order.
        """
        if raw is None:
            return []
        if isinstance(raw, list):
            decoded: Any = raw
        elif isinstance(raw, str):
            trimmed = raw.strip()
            if not trimmed:
                return []
            try:
                decoded = json.loads(trimmed)
            except (TypeError, ValueError):
                return []
        else:
            return []
        if not isinstance(decoded, list):
            return []
        return normalize_setup_capability_declined_ids(decoded)

    @staticmethod
    def _normalize_one_chat_onboarding(raw: Any) -> Optional[Dict[str, Any]]:
        """
        Parse the JSON-encoded chat-onboarding progress record stored as TEXT.

        Same tolerant shape as the id lists above: NULL, empty or malformed
        JSON reads as "no record", so a corrupt row never breaks bootstrap.
        """
        if raw is None:
            return None
        if isinstance(raw, dict):
            return normalize_one_chat_onboarding(raw)
        if not isinstance(raw, str) or not raw.strip():
            return None
        try:
            decoded = json.loads(raw)
        except (TypeError, ValueError):
            return None
        return normalize_one_chat_onboarding(decoded)

    async def ensure_user_entry(self, user_id: str) -> Dict[str, Any]:
        return await run_in_threadpool(self._ensure_user_entry_sync, user_id)

    def _ensure_user_entry_sync(self, user_id: str) -> Dict[str, Any]:
        return self._serialize_user_entry(self._ensure_user_row_sync(user_id))

    def _ensure_user_row_sync(self, user_id: str) -> Dict[str, Any]:
        """
        Ensure a vault_keys row exists for authenticated user presence tracking.

        New users get a placeholder row; existing rows update login markers.
        """
        user_id_clean = (user_id or "").strip()
        if not user_id_clean:
            raise ValueError("userId is required")

        db = self._get_db()
        now_ms = self._now_ms()
        projection = self._user_entry_projection()

        existing_response = (
            db.table("vault_keys")
            .select(projection)
            .eq("user_id", user_id_clean)
            .limit(1)
            .execute()
        )

        if not existing_response.data:
            create_payload = {
                "user_id": user_id_clean,
                "vault_status": "placeholder",
                # Only a newly inserted account has an authoritative incomplete
                # root setup fact. Never backfill legacy nullable rows.
                "setup_completed": False,
                "one_chat_onboarding": FIRST_CHAT_ONBOARDING,
                "vault_key_hash": None,
                "primary_method": "passphrase",
                "primary_wrapper_id": "default",
                "recovery_encrypted_vault_key": None,
                "recovery_salt": None,
                "recovery_iv": None,
                "first_login_at": now_ms,
                "last_login_at": now_ms,
                "login_count": 1,
                "created_at": now_ms,
                "updated_at": now_ms,
            }
            try:
                insert_result = db.table("vault_keys").insert(create_payload).execute()
            except DatabaseExecutionError as exc:
                details = str(exc.details or "").lower()
                is_concurrent_insert = (
                    exc.table_name == "vault_keys"
                    and exc.operation == "insert"
                    and "duplicate key" in details
                    and "vault_keys_pkey" in details
                )
                if not is_concurrent_insert:
                    raise
                # Another bootstrap request won the placeholder/active-row race.
                # Re-read below instead of turning a healthy concurrent login into a 500.
                insert_result = None
            if insert_result is None or not insert_result.data:
                # Race-safe fallback if another request inserted concurrently.
                existing_response = (
                    db.table("vault_keys")
                    .select(projection)
                    .eq("user_id", user_id_clean)
                    .limit(1)
                    .execute()
                )
                if not existing_response.data:
                    raise RuntimeError("Failed to ensure user entry in vault_keys")
                return existing_response.data[0]
            return insert_result.data[0]

        current = existing_response.data[0]
        current_first_login = (
            self._normalize_int_ms_or_none(current.get("first_login_at")) or now_ms
        )
        current_login_count = int(current.get("login_count") or 0)
        update_payload = {
            "first_login_at": current_first_login,
            "last_login_at": now_ms,
            "login_count": current_login_count + 1,
            "updated_at": now_ms,
        }
        update_response = (
            db.table("vault_keys").update(update_payload).eq("user_id", user_id_clean).execute()
        )
        if update_response.data:
            return update_response.data[0]

        refreshed = (
            db.table("vault_keys")
            .select(projection)
            .eq("user_id", user_id_clean)
            .limit(1)
            .execute()
        )
        if not refreshed.data:
            raise RuntimeError("Failed to refresh user entry in vault_keys")
        return refreshed.data[0]

    async def read_setup_capability_ids(self, user_id: str) -> list[str]:
        """Observe setup without ensuring an account or recording a sign-in."""

        def read() -> list[str]:
            rows = (
                self._get_db()
                .table("vault_keys")
                .select("setup_capability_ids")
                .eq("user_id", user_id)
                .limit(1)
                .execute()
                .data
            )
            return self._normalize_explored_ids(rows[0].get("setup_capability_ids")) if rows else []

        return await run_in_threadpool(read)

    async def get_pre_vault_state(self, user_id: str) -> Dict[str, Any]:
        return await run_in_threadpool(self._get_pre_vault_state_sync, user_id)

    def _get_pre_vault_state_sync(self, user_id: str) -> Dict[str, Any]:
        """
        Return placeholder/active row metadata used for DB-first onboarding/tour gating.
        """
        state = self._ensure_user_entry_sync(user_id)
        return {
            "userId": state["userId"],
            "vaultStatus": state["vaultStatus"],
            "hasVault": state["vaultStatus"] == "active",
            "firstLoginAt": state["firstLoginAt"],
            "lastLoginAt": state["lastLoginAt"],
            "loginCount": state["loginCount"],
            "setupCompleted": state["setupCompleted"],
            "setupSkipped": state["setupSkipped"],
            "setupCompletedAt": state["setupCompletedAt"],
            "navSetupCompletedAt": state["navSetupCompletedAt"],
            "navSetupSkippedAt": state["navSetupSkippedAt"],
            "setupCapabilityIds": state["setupCapabilityIds"],
            "setupCapabilityDeclinedIds": state["setupCapabilityDeclinedIds"],
            "setupCapabilitiesUpdatedAt": state["setupCapabilitiesUpdatedAt"],
            "setupStateUpdatedAt": state["setupStateUpdatedAt"],
            "oneChatOnboarding": state["oneChatOnboarding"],
            "initialContactsSource": state.get("initialContactsSource"),
            "initialContactsWelcomeAcknowledged": state.get("initialContactsWelcomeAcknowledged"),
            "initialContactsCircleId": state.get("initialContactsCircleId"),
            "oneRuntimeSetupChoice": state["oneRuntimeSetupChoice"],
            "onboardingJourneyVersion": state["onboardingJourneyVersion"],
            "onboardingPhase": state["onboardingPhase"],
            "onboardingActiveCapability": state["onboardingActiveCapability"],
            "onboardingResumeRoute": state["onboardingResumeRoute"],
            "onboardingCallbackState": state["onboardingCallbackState"],
            "onboardingCallbackAttemptId": state["onboardingCallbackAttemptId"],
            "onboardingJourneyUpdatedAt": state["onboardingJourneyUpdatedAt"],
            "phoneMandateExempt": state["phoneMandateExempt"],
        }

    async def update_pre_vault_state(
        self,
        *,
        user_id: str,
        setup_completed: Optional[bool] = None,
        setup_skipped: Optional[bool] = None,
        setup_completed_at: Optional[int] = None,
        nav_setup_completed_at: Optional[int] = None,
        nav_setup_skipped_at: Optional[int] = None,
        setup_capability_ids: Optional[list[str]] = None,
        setup_capability_declined_ids: Optional[list[str]] = None,
        one_chat_onboarding: Optional[Dict[str, Any]] = None,
        one_runtime_setup_choice: Optional[str] = None,
        onboarding_journey_version: Optional[int] = None,
        onboarding_phase: Optional[str] = None,
        onboarding_active_capability: Optional[str] = None,
        onboarding_resume_route: Optional[str] = None,
        onboarding_callback_state: Optional[str] = None,
        onboarding_callback_attempt_id: Optional[str] = None,
        expected_onboarding_journey_updated_at: Optional[int] = None,
        expected_onboarding_callback_attempt_id: Optional[str] = None,
        initial_contacts_source: Optional[str] = None,
        initial_contacts_welcome_acknowledged: Optional[bool] = None,
        expected_setup_state_updated_at: Optional[int] = None,
    ) -> Dict[str, Any]:
        return await run_in_threadpool(
            self._update_pre_vault_state_sync,
            user_id,
            setup_completed,
            setup_skipped,
            setup_completed_at,
            nav_setup_completed_at,
            nav_setup_skipped_at,
            setup_capability_ids,
            setup_capability_declined_ids,
            one_chat_onboarding,
            one_runtime_setup_choice,
            onboarding_journey_version,
            onboarding_phase,
            onboarding_active_capability,
            onboarding_resume_route,
            onboarding_callback_state,
            onboarding_callback_attempt_id,
            expected_onboarding_journey_updated_at,
            expected_onboarding_callback_attempt_id,
            initial_contacts_source,
            initial_contacts_welcome_acknowledged,
            expected_setup_state_updated_at,
        )

    def _update_pre_vault_state_sync(self, *args: Any, **kwargs: Any) -> Dict[str, Any]:
        """Write setup state, reading again when another write changed the row."""
        first_seen_at: Optional[int] = None
        for _ in range(_SETUP_WRITE_ATTEMPTS):
            try:
                return self._write_pre_vault_state(*args, first_seen_at=first_seen_at, **kwargs)
            except _SetupStateChanged as changed:
                # A reset after the first read ends this write, however often it is retried.
                first_seen_at = changed.seen_at_ms
        raise RuntimeError("Failed to update pre-vault state")

    def _write_pre_vault_state(
        self,
        user_id: str,
        setup_completed: Optional[bool] = None,
        setup_skipped: Optional[bool] = None,
        setup_completed_at: Optional[int] = None,
        nav_setup_completed_at: Optional[int] = None,
        nav_setup_skipped_at: Optional[int] = None,
        setup_capability_ids: Optional[list[str]] = None,
        setup_capability_declined_ids: Optional[list[str]] = None,
        one_chat_onboarding: Optional[Dict[str, Any]] = None,
        one_runtime_setup_choice: Optional[str] = None,
        onboarding_journey_version: Optional[int] = None,
        onboarding_phase: Optional[str] = None,
        onboarding_active_capability: Optional[str] = None,
        onboarding_resume_route: Optional[str] = None,
        onboarding_callback_state: Optional[str] = None,
        onboarding_callback_attempt_id: Optional[str] = None,
        expected_onboarding_journey_updated_at: Optional[int] = None,
        expected_onboarding_callback_attempt_id: Optional[str] = None,
        initial_contacts_source: Optional[str] = None,
        initial_contacts_welcome_acknowledged: Optional[bool] = None,
        expected_setup_state_updated_at: Optional[int] = None,
        *,
        first_seen_at: Optional[int] = None,
    ) -> Dict[str, Any]:
        """
        Persist DB-first setup markers (capability setup + nav tour) with basic
        consistency checks.
        """
        if initial_contacts_source is not None or initial_contacts_welcome_acknowledged is not None:
            present = self._offline_initial_contacts_columns()
            if present is not None and present != INITIAL_CONTACTS_COLUMNS:
                raise ValueError(
                    "initial contacts unavailable in offline schema; regenerate the offline schema"
                )
        row = self._ensure_user_row_sync(user_id)
        current = self._serialize_user_entry(row)
        user_id_clean = (user_id or "").strip()
        if not user_id_clean:
            raise ValueError("userId is required")

        # A device that read its setup before a reset must not write it back. The
        # update below repeats this for a reset that lands after this check.
        seen_at = (
            expected_setup_state_updated_at
            if expected_setup_state_updated_at is not None
            else first_seen_at
        )
        if seen_at is not None:
            self._refuse_setup_from_before_reset(user_id_clean, seen_at)
        else:
            seen_at = current["setupStateUpdatedAt"] or 0

        next_completed = (
            setup_completed if setup_completed is not None else current["setupCompleted"]
        )
        next_skipped = setup_skipped if setup_skipped is not None else current["setupSkipped"]
        next_completed_at = (
            setup_completed_at if setup_completed_at is not None else current["setupCompletedAt"]
        )
        next_tour_completed_at = (
            nav_setup_completed_at
            if nav_setup_completed_at is not None
            else current["navSetupCompletedAt"]
        )
        next_tour_skipped_at = (
            nav_setup_skipped_at
            if nav_setup_skipped_at is not None
            else current["navSetupSkippedAt"]
        )

        if next_skipped is True and next_completed is not True:
            raise ValueError("setup_skipped requires setup_completed")
        if next_completed_at is not None and next_completed is not True:
            raise ValueError("setup_completed_at requires setup_completed=true")
        if next_tour_completed_at is not None and next_tour_skipped_at is not None:
            raise ValueError(
                "nav_setup_completed_at and nav_setup_skipped_at are mutually exclusive"
            )

        now_ms = self._now_ms()
        db = self._get_db()
        update_payload = {
            "setup_completed": next_completed,
            "setup_skipped": next_skipped,
            "setup_completed_at": next_completed_at,
            "nav_setup_completed_at": next_tour_completed_at,
            "nav_setup_skipped_at": next_tour_skipped_at,
            # Always moves forward, whatever the clocks of two servers say.
            "setup_state_updated_at": max(now_ms, (current["setupStateUpdatedAt"] or 0) + 1),
            "updated_at": now_ms,
        }
        enroll_initial_contacts = False
        if initial_contacts_source is not None:
            if initial_contacts_source not in {"google", "device", "none"}:
                raise ValueError("invalid initial contacts source")
            # Enrollment is explicitly requested before root completion. It
            # cannot opt an established account back into automatic onboarding.
            if current.get("initialContactsWelcomeAcknowledged") is None:
                if current.get("setupCompleted") is not False:
                    raise ValueError("initial contacts enrollment is already closed")
                enroll_initial_contacts = True
                update_payload["initial_contacts_source"] = initial_contacts_source
                update_payload["initial_contacts_welcome_acknowledged"] = False
            elif current.get("initialContactsSource") != initial_contacts_source:
                raise ValueError("initial contacts source is already selected")
        if initial_contacts_welcome_acknowledged is not None:
            if initial_contacts_welcome_acknowledged is not True:
                raise ValueError("initial welcome acknowledgment is monotonic")
            if current.get("setupCompleted") is not True or current.get("vaultStatus") != "active":
                raise ValueError("finish setup before acknowledging the initial welcome")
            if current.get("initialContactsWelcomeAcknowledged") is not None:
                update_payload["initial_contacts_welcome_acknowledged"] = True
        # A stale preference/callback update must never write back a
        # snapshot of completion or regress a concurrent vault handoff.
        for column, supplied in (
            ("setup_completed", setup_completed),
            ("setup_skipped", setup_skipped),
            ("setup_completed_at", setup_completed_at),
            ("nav_setup_completed_at", nav_setup_completed_at),
            ("nav_setup_skipped_at", nav_setup_skipped_at),
        ):
            if supplied is None:
                update_payload.pop(column, None)
        completing = setup_completed is True and current["setupCompleted"] is not True
        if current["setupCompleted"] is True or setup_completed is False:
            for column in ("setup_completed", "setup_skipped", "setup_completed_at"):
                update_payload.pop(column, None)
        # Persist the setup capability set only when the caller supplies one
        # (None leaves the existing value untouched). Normalize to a de-duped,
        # sorted JSON array so the stored shape is stable and tamper-resistant.
        if setup_capability_ids is not None:
            update_payload["setup_capability_ids"] = json.dumps(
                self._normalize_explored_ids(setup_capability_ids)
            )
            update_payload["setup_capabilities_updated_at"] = now_ms
        # Same write-only-if-supplied shape as setup_capability_ids above, so a
        # caller can update completions and declines independently. Shares the
        # setup_capabilities_updated_at timestamp -- both are "setup capability
        # state changed" facts, not two different things worth tracking apart.
        if setup_capability_declined_ids is not None:
            update_payload["setup_capability_declined_ids"] = json.dumps(
                self._normalize_declined_ids(setup_capability_declined_ids)
            )
            update_payload["setup_capabilities_updated_at"] = now_ms
        # Write-only-if-supplied, like the id sets above. The record is
        # normalized to its bounded shape (question ids, status, two dates),
        # so a caller cannot smuggle an answer value into this plaintext row.
        if one_chat_onboarding is not None:
            normalized_chat_onboarding = normalize_one_chat_onboarding(one_chat_onboarding)
            if normalized_chat_onboarding is None:
                raise ValueError("invalid one chat onboarding state")
            previous = current["oneChatOnboarding"]
            # Clients can settle an issued greeting but cannot mint one.
            normalized_chat_onboarding.pop("firstChat", None)
            if (
                previous
                and previous.get("firstChat")
                and normalized_chat_onboarding["status"] == "in_progress"
            ):
                normalized_chat_onboarding["firstChat"] = True
            if previous and previous["status"] == "completed":
                # Only tip dismissal can change after settlement. A stale
                # second device cannot reopen naming or replace the answer.
                tip = normalized_chat_onboarding["tipDismissedOn"]
                normalized_chat_onboarding = {
                    **previous,
                    "tipDismissedOn": max(
                        filter(None, [previous["tipDismissedOn"], tip]), default=None
                    ),
                }
            if previous is not None and normalized_chat_onboarding != previous:
                update_payload["one_chat_onboarding"] = json.dumps(normalized_chat_onboarding)
        if one_runtime_setup_choice is not None:
            normalized_runtime_choice = self._normalize_one_runtime_setup_choice(
                one_runtime_setup_choice
            )
            if normalized_runtime_choice is None:
                raise ValueError("invalid one runtime setup choice")
            update_payload["one_runtime_setup_choice"] = normalized_runtime_choice
        onboarding_values = (
            onboarding_journey_version,
            onboarding_phase,
            onboarding_active_capability,
            onboarding_resume_route,
            onboarding_callback_state,
            onboarding_callback_attempt_id,
        )
        if any(value is not None for value in onboarding_values):
            allowed_phases = {
                "anonymous_auth",
                "phone_required",
                "setup_hub",
                "capability_setup",
                "external_connector",
                "root_completion",
            }
            allowed_callbacks = {"none", "pending", "succeeded", "cancelled", "failed"}
            if onboarding_journey_version not in {None, 1}:
                raise ValueError("unsupported onboarding journey version")
            if onboarding_phase is not None and onboarding_phase not in allowed_phases:
                raise ValueError("invalid onboarding phase")
            if (
                onboarding_active_capability is not None
                and normalize_setup_capability_id(onboarding_active_capability) is None
            ):
                raise ValueError("invalid onboarding active capability")
            if (
                onboarding_callback_state is not None
                and onboarding_callback_state not in allowed_callbacks
            ):
                raise ValueError("invalid onboarding callback state")
            if (
                onboarding_callback_attempt_id is not None
                and not onboarding_callback_attempt_id.strip()
            ):
                raise ValueError("invalid onboarding callback attempt")
            if onboarding_resume_route is not None and onboarding_resume_route != "/one/setup":
                raise ValueError("onboarding resume route must be /one/setup")
            update_payload.update(
                {
                    "onboarding_journey_version": onboarding_journey_version or 1,
                    "onboarding_phase": onboarding_phase,
                    "onboarding_active_capability": normalize_setup_capability_id(
                        onboarding_active_capability
                    ),
                    "onboarding_resume_route": onboarding_resume_route or "/one/setup",
                    "onboarding_callback_state": onboarding_callback_state or "none",
                    # Keep the most recent opaque attempt id while a capability
                    # progresses after its callback. A new external attempt
                    # explicitly replaces it; ordinary hub/capability writes
                    # cannot accidentally erase the correlation before a stale
                    # callback is rejected.
                    "onboarding_callback_attempt_id": (
                        onboarding_callback_attempt_id
                        if onboarding_callback_attempt_id is not None
                        else current["onboardingCallbackAttemptId"]
                    ),
                    "onboarding_journey_updated_at": now_ms,
                }
            )
        if set(update_payload) <= {"updated_at", "setup_state_updated_at"}:
            # Nothing to write, but an answer read before a reset is still wrong.
            self._refuse_setup_from_before_reset(user_id_clean, seen_at)
            return current
        # A reset can leave every column but the revision as it was: an account without a
        # vault that never finished setup. So the database compares the revision and the
        # vault this write was based on, and applies the write as one step.
        update_query = db.table("vault_keys").update(update_payload).eq("user_id", user_id_clean)
        for column in ("setup_state_updated_at", "vault_key_hash"):
            read_value = row.get(column)
            update_query = (
                update_query.is_(column, None)
                if read_value is None
                else update_query.eq(column, read_value)
            )
        if completing:
            update_query = (
                update_query.is_("setup_completed", None)
                if current["setupCompleted"] is None
                else update_query.eq("setup_completed", False)
            )
        if "one_chat_onboarding" in update_payload:
            # Compare the exact TEXT read, including formatting lost during normalization.
            update_query = update_query.eq("one_chat_onboarding", row["one_chat_onboarding"])
        if enroll_initial_contacts:
            update_query = update_query.eq("setup_completed", False).is_(
                "initial_contacts_welcome_acknowledged", None
            )
        elif initial_contacts_welcome_acknowledged is True:
            update_query = update_query.eq("setup_completed", True).eq("vault_status", "active")
        if expected_onboarding_journey_updated_at is not None:
            update_query = update_query.eq(
                "onboarding_journey_updated_at",
                expected_onboarding_journey_updated_at,
            )
        if expected_onboarding_callback_attempt_id is not None:
            update_query = update_query.eq(
                "onboarding_callback_attempt_id",
                expected_onboarding_callback_attempt_id,
            )
        updated = update_query.execute()
        if not updated.data:
            self._refuse_setup_from_before_reset(user_id_clean, seen_at)
            if self._can_retry_setup_write(user_id_clean, row, update_payload):
                raise _SetupStateChanged(seen_at)
            if enroll_initial_contacts:
                latest = self._get_pre_vault_state_sync(user_id_clean)
                if (
                    latest.get("initialContactsSource") == initial_contacts_source
                    and latest.get("initialContactsWelcomeAcknowledged") is False
                ):
                    return latest
                raise ValueError("initial contacts enrollment is already closed")
            if (
                expected_onboarding_journey_updated_at is not None
                or expected_onboarding_callback_attempt_id is not None
            ):
                raise ValueError("stale onboarding journey")
            if completing or "one_chat_onboarding" in update_payload:
                latest = self._get_pre_vault_state_sync(user_id_clean)
                if (not completing or latest["setupCompleted"]) and (
                    "one_chat_onboarding" not in update_payload
                    or (latest["oneChatOnboarding"] or {}).get("status") == "completed"
                ):
                    return latest
                raise ValueError("stale first chat progress")
            raise RuntimeError("Failed to update pre-vault state")
        result = self._serialize_user_entry(updated.data[0])
        if completing:
            self._sync_referral_qualification(user_id_clean)
        return result

    def _refuse_setup_from_before_reset(self, user_id: str, seen_at_ms: int) -> None:
        from hushh_mcp.services.account_reset_proof import was_reset_after

        if was_reset_after(self._get_db(), user_id, seen_at_ms):
            raise ValueError("account reset since read")

    def _can_retry_setup_write(
        self, user_id: str, read: Dict[str, Any], update_payload: Dict[str, Any]
    ) -> bool:
        """Whether another write got in between, so this one must be worked out again."""
        rows = (
            self._get_db()
            .table("vault_keys")
            .select("vault_key_hash,setup_state_updated_at,one_chat_onboarding")
            .eq("user_id", user_id)
            .limit(1)
            .execute()
            .data
        )
        if not rows:
            return False
        latest = rows[0]
        # First chat progress is never replayed over someone else's newer progress.
        if "one_chat_onboarding" in update_payload and latest.get(
            "one_chat_onboarding"
        ) != read.get("one_chat_onboarding"):
            return False
        return any(
            latest.get(column) != read.get(column)
            for column in ("setup_state_updated_at", "vault_key_hash")
        )

    @staticmethod
    def _sync_referral_qualification(user_id: str) -> None:
        """Best-effort hook: let a completed onboarding progress a referral.

        Referral qualification is a side effect of finishing setup, never a
        precondition for it -- a bug in the referral pipeline must not be able
        to stop someone from completing their own onboarding, so any failure
        here is logged and swallowed rather than raised.
        """
        try:
            from hushh_mcp.services.one_referral_service import (
                sync_referral_qualification_from_onboarding,
            )

            sync_referral_qualification_from_onboarding(user_id)
        except Exception:
            logger.exception("[vault_keys] referral_qualification_sync_failed user=%s", user_id)

    _ENV_SIBLING_PASSKEY_RP_IDS: tuple[frozenset[str], ...] = (
        # Dev: Agent One + hussh/hushh website sibling domains
        frozenset(
            {
                "dev.one.hushh.ai",
                "dev.one.hussh.ai",
                "dev.one.hussh.si",
                "dev.one.hushh.si",
                "dev.hushh.ai",
                "dev.hussh.ai",
                "dev.hussh.si",
                "dev.hushh.si",
            }
        ),
        # UAT: Agent One + hussh/hushh website sibling domains
        frozenset(
            {
                "uat.one.hushh.ai",
                "uat.one.hussh.ai",
                "uat.one.hussh.si",
                "uat.one.hushh.si",
                "uat.kai.hushh.ai",
                "uat.hushh.ai",
                "uat.hussh.ai",
                "uat.hussh.si",
                "uat.hushh.si",
                "hushh-webapp-f2gsa4kfsq-uc.a.run.app",
                "one-uat-f2gsa4kfsq-uc.a.run.app",
                "hushh-ai-website-2hph5fpttq-uc.a.run.app",
            }
        ),
        # Production: Agent One + hussh/hushh website sibling domains
        frozenset(
            {
                "one.hushh.ai",
                "one.hussh.ai",
                "one.hussh.si",
                "one.hushh.si",
                "stage.one.hussh.si",
                "stage.one.hussh.ai",
                "stage.one.hushh.si",
                "stage.one.hushh.ai",
                "kai.hushh.ai",
                "www.hushh.ai",
                "hushh.ai",
                "www.hussh.ai",
                "hussh.ai",
                "www.hussh.si",
                "hussh.si",
                "www.hushh.si",
                "hushh.si",
                "hushh-webapp-rpphvsc3tq-uc.a.run.app",
                "hushh-webapp-1006304528804.us-central1.run.app",
                "stage---hushh-webapp-rpphvsc3tq-uc.a.run.app",
                "stage---hushh-webapp-1006304528804.us-central1.run.app",
                "hushh-ai-website-yb3ojn3jxa-uc.a.run.app",
            }
        ),
    )

    @classmethod
    def _get_allowed_passkey_rp_ids(cls) -> set[str]:
        # Always allow localhost variants for local tooling and tests.
        allowed = {"localhost", "127.0.0.1"}

        def normalize_host(raw: Optional[str]) -> Optional[str]:
            cleaned = (raw or "").strip().lower()
            if not cleaned:
                return None
            try:
                if "://" in cleaned:
                    parsed = urlparse(cleaned)
                    host = (parsed.hostname or "").strip().lower()
                else:
                    host = cleaned.split("/")[0].split(":")[0].strip().lower()
            except Exception:
                return None
            if not host:
                return None
            if host == "127.0.0.1":
                return "localhost"
            return host

        def collect_from_csv(raw: Optional[str]) -> set[str]:
            hosts: set[str] = set()
            for item in (raw or "").split(","):
                host = normalize_host(item)
                if host:
                    hosts.add(host)
            return hosts

        configured = (os.getenv("PASSKEY_ALLOWED_RP_IDS") or "").strip()
        if configured:
            allowed.update(collect_from_csv(configured))
            if allowed & {"one.hushh.ai", "one.hussh.ai", "one.hussh.si"}:
                allowed.update(
                    {
                        "stage.one.hussh.ai",
                        "stage.one.hussh.si",
                        "stage.one.hushh.ai",
                        "stage.one.hushh.si",
                    }
                )
            return allowed

        # If explicit RP IDs are not configured, derive from frontend/CORS settings
        # so domain migrations (run.app <-> custom domain) and first-party website
        # surfaces in the same environment remain functional without cross-env leakage.
        from hushh_mcp.runtime_settings import get_app_runtime_settings

        derived_hosts: set[str] = set()
        derived_hosts.update(collect_from_csv(get_app_runtime_settings().app_frontend_origin))
        derived_hosts.update(collect_from_csv(os.getenv("CORS_ALLOWED_ORIGINS")))
        allowed.update(derived_hosts)

        for sibling_group in cls._ENV_SIBLING_PASSKEY_RP_IDS:
            if derived_hosts & sibling_group:
                allowed.update(sibling_group)

        # Keep legacy production fallback for older deployments that only use defaults.
        allowed.add("hushh-webapp-1006304528804.us-central1.run.app")
        return allowed

    @classmethod
    def _normalize_wrapper(cls, wrapper: Dict[str, Any]) -> Dict[str, Any]:
        method = cls._normalize_method(wrapper.get("method"))
        wrapper_id = cls._normalize_wrapper_id(
            wrapper.get("wrapperId") or wrapper.get("wrapper_id")
        )
        encrypted_vault_key = (
            cls._clean_base64ish(
                wrapper.get("encryptedVaultKey") or wrapper.get("encrypted_vault_key")
            )
            or ""
        )
        salt = cls._clean_base64ish(wrapper.get("salt")) or ""
        iv = cls._clean_base64ish(wrapper.get("iv")) or ""

        if not encrypted_vault_key or not salt or not iv:
            raise ValueError(f"Wrapper for method '{method}' is missing required ciphertext fields")

        passkey_credential_id = cls._clean_text(
            wrapper.get("passkeyCredentialId") or wrapper.get("passkey_credential_id"),
            allow_none=True,
        )
        passkey_prf_salt = cls._clean_base64ish(
            wrapper.get("passkeyPrfSalt") or wrapper.get("passkey_prf_salt"),
            allow_none=True,
        )
        passkey_rp_id = cls._clean_text(
            wrapper.get("passkeyRpId") or wrapper.get("passkey_rp_id"), allow_none=True
        )
        passkey_provider = cls._clean_text(
            wrapper.get("passkeyProvider") or wrapper.get("passkey_provider"),
            allow_none=True,
        )
        passkey_device_label = cls._clean_text(
            wrapper.get("passkeyDeviceLabel") or wrapper.get("passkey_device_label"),
            allow_none=True,
        )
        passkey_last_used_at_raw = wrapper.get("passkeyLastUsedAt") or wrapper.get(
            "passkey_last_used_at"
        )
        passkey_last_used_at: Optional[int] = None
        if passkey_last_used_at_raw is not None:
            try:
                passkey_last_used_at = int(passkey_last_used_at_raw)
            except (TypeError, ValueError) as exc:
                raise ValueError("passkeyLastUsedAt must be an integer timestamp") from exc

        if cls._is_passkey_method(method) and (
            not passkey_credential_id or not passkey_prf_salt or not passkey_rp_id
        ):
            raise ValueError(
                f"{method} wrapper requires passkey credential metadata including rp id"
            )
        if cls._is_passkey_method(method):
            allowed_rps = cls._get_allowed_passkey_rp_ids()
            if allowed_rps and (passkey_rp_id or "").lower() not in allowed_rps:
                raise ValueError(f"{method} wrapper rp id is not allowed for this environment")

        return {
            "method": method,
            "wrapper_id": wrapper_id,
            "encrypted_vault_key": encrypted_vault_key,
            "salt": salt,
            "iv": iv,
            "passkey_credential_id": passkey_credential_id,
            "passkey_prf_salt": passkey_prf_salt,
            "passkey_rp_id": passkey_rp_id,
            "passkey_provider": passkey_provider,
            "passkey_device_label": passkey_device_label,
            "passkey_last_used_at": passkey_last_used_at,
        }

    async def check_vault_exists(self, user_id: str, *, ensure_entry: bool = True) -> bool:
        return await run_in_threadpool(self._check_vault_exists_sync, user_id, ensure_entry)

    def _check_vault_exists_sync(self, user_id: str, ensure_entry: bool = True) -> bool:
        """Check if a vault exists for the user."""
        if ensure_entry:
            state = self._ensure_user_entry_sync(user_id)
            status = state["vaultStatus"]
        else:
            db = self._get_db()
            header = (
                db.table("vault_keys")
                .select("vault_status")
                .eq("user_id", user_id)
                .limit(1)
                .execute()
            )
            if not header.data:
                return False
            status = self._normalize_vault_status(header.data[0].get("vault_status"))

        if status != "active":
            return False

        db = self._get_db()
        passphrase_wrapper = (
            db.table("vault_key_wrappers")
            .select("user_id")
            .eq("user_id", user_id)
            .eq("method", "passphrase")
            .limit(1)
            .execute()
        )
        return bool(passphrase_wrapper.data)

    async def get_vault_state(self, user_id: str) -> Optional[Dict[str, Any]]:
        """Return vault state with recovery wrapper and all enrolled method wrappers."""
        cached = self._get_cached_vault_state(user_id)
        if cached is not None:
            return cached

        # The db_client (SQLAlchemy + psycopg2) is a synchronous, blocking stack.
        # Run the vault reads in a worker thread so they never stall the asyncio
        # event loop; a blocked loop serialises every concurrent request (vault,
        # consent, persona) into multi-second latency.
        def _read_vault_state() -> tuple[Optional[dict[str, Any]], list[dict[str, Any]]]:
            db = self._get_db()
            header_resp = (
                db.table("vault_keys")
                .select(
                    "vault_status,vault_key_hash,primary_method,primary_wrapper_id,"
                    "recovery_encrypted_vault_key,recovery_salt,recovery_iv"
                )
                .eq("user_id", user_id)
                .limit(1)
                .execute()
            )
            header_rows = header_resp.data or []
            if not header_rows:
                return None, []
            header_row = header_rows[0]
            if self._normalize_vault_status(header_row.get("vault_status")) != "active":
                return None, []
            wrapper_resp = (
                db.table("vault_key_wrappers")
                .select(
                    "method,wrapper_id,encrypted_vault_key,salt,iv,passkey_credential_id,passkey_prf_salt,passkey_rp_id,passkey_provider,passkey_device_label,passkey_last_used_at"
                )
                .eq("user_id", user_id)
                .execute()
            )
            return header_row, list(wrapper_resp.data or [])

        header, wrapper_rows = await run_in_threadpool(_read_vault_state)

        if header is None:
            self._set_cached_vault_state(user_id, None)
            return None

        wrappers: list[dict[str, Any]] = []
        for row in wrapper_rows:
            wrappers.append(
                {
                    "method": self._clean_text(row.get("method")) or "passphrase",
                    "wrapperId": self._normalize_wrapper_id(
                        self._clean_text(row.get("wrapper_id"), allow_none=True)
                    ),
                    "encryptedVaultKey": self._clean_base64ish(row.get("encrypted_vault_key"))
                    or "",
                    "salt": self._clean_base64ish(row.get("salt")) or "",
                    "iv": self._clean_base64ish(row.get("iv")) or "",
                    "passkeyCredentialId": self._clean_text(
                        row.get("passkey_credential_id"), allow_none=True
                    ),
                    "passkeyPrfSalt": self._clean_base64ish(
                        row.get("passkey_prf_salt"), allow_none=True
                    ),
                    "passkeyRpId": self._clean_text(row.get("passkey_rp_id"), allow_none=True),
                    "passkeyProvider": self._clean_text(
                        row.get("passkey_provider"), allow_none=True
                    ),
                    "passkeyDeviceLabel": self._clean_text(
                        row.get("passkey_device_label"), allow_none=True
                    ),
                    "passkeyLastUsedAt": self._iso(row.get("passkey_last_used_at")),
                }
            )

        wrappers.sort(key=lambda item: (item["method"], item.get("wrapperId") or "default"))

        payload = {
            "vaultKeyHash": self._clean_base64ish(header.get("vault_key_hash")) or "",
            "primaryMethod": self._clean_text(header.get("primary_method")) or "passphrase",
            "primaryWrapperId": self._normalize_wrapper_id(
                self._clean_text(header.get("primary_wrapper_id"), allow_none=True)
            ),
            "recoveryEncryptedVaultKey": self._clean_base64ish(
                header.get("recovery_encrypted_vault_key")
            )
            or "",
            "recoverySalt": self._clean_base64ish(header.get("recovery_salt")) or "",
            "recoveryIv": self._clean_base64ish(header.get("recovery_iv")) or "",
            "wrappers": wrappers,
        }
        self._set_cached_vault_state(user_id, payload)
        return payload

    async def setup_vault_state(
        self,
        *,
        user_id: str,
        vault_key_hash: str,
        primary_method: str,
        recovery_encrypted_vault_key: str,
        recovery_salt: str,
        recovery_iv: str,
        wrappers: list[dict[str, Any]],
        primary_wrapper_id: Optional[str] = None,
    ) -> bool:
        """Create/update vault state without blocking the asyncio event loop."""
        return await run_in_threadpool(
            self._setup_vault_state_sync,
            user_id=user_id,
            vault_key_hash=vault_key_hash,
            primary_method=primary_method,
            recovery_encrypted_vault_key=recovery_encrypted_vault_key,
            recovery_salt=recovery_salt,
            recovery_iv=recovery_iv,
            wrappers=wrappers,
            primary_wrapper_id=primary_wrapper_id,
        )

    def _setup_vault_state_sync(
        self,
        *,
        user_id: str,
        vault_key_hash: str,
        primary_method: str,
        recovery_encrypted_vault_key: str,
        recovery_salt: str,
        recovery_iv: str,
        wrappers: list[dict[str, Any]],
        primary_wrapper_id: Optional[str] = None,
    ) -> bool:
        """Create/update vault state atomically by replacing wrappers in one DB transaction."""
        db = self._get_db()

        user_id_clean = (user_id or "").strip()
        if not user_id_clean:
            raise ValueError("userId is required")

        vault_key_hash_clean = self._clean_base64ish(vault_key_hash) or ""
        if not vault_key_hash_clean:
            raise ValueError("vaultKeyHash is required")

        primary = self._normalize_method(primary_method)
        primary_wrapper = self._normalize_wrapper_id(primary_wrapper_id)

        normalized_wrappers = [self._normalize_wrapper(wrapper) for wrapper in wrappers]
        if not normalized_wrappers:
            raise ValueError("At least one wrapper is required")

        methods = [wrapper["method"] for wrapper in normalized_wrappers]
        unique_methods = set(methods)
        wrapper_keys = {
            (wrapper["method"], wrapper["wrapper_id"]) for wrapper in normalized_wrappers
        }
        if len(wrapper_keys) != len(normalized_wrappers):
            raise ValueError("Duplicate wrapper method + wrapperId pairs are not allowed")

        if "passphrase" not in unique_methods:
            raise ValueError("Passphrase wrapper is mandatory")

        primary_wrapper_exists = any(
            wrapper["method"] == primary and wrapper["wrapper_id"] == primary_wrapper
            for wrapper in normalized_wrappers
        )
        if not primary_wrapper_exists:
            raise ValueError("primaryMethod + primaryWrapperId must be present in wrappers")

        recovery_encrypted = self._clean_base64ish(recovery_encrypted_vault_key) or ""
        recovery_salt_clean = self._clean_base64ish(recovery_salt) or ""
        recovery_iv_clean = self._clean_base64ish(recovery_iv) or ""
        if not recovery_encrypted or not recovery_salt_clean or not recovery_iv_clean:
            raise ValueError("Recovery wrapper fields are required")

        now_ms = int(datetime.now(tz=timezone.utc).timestamp() * 1000)

        key_data = {
            "first_chat": FIRST_CHAT_ONBOARDING,
            "user_id": user_id_clean,
            "vault_status": "active",
            "vault_key_hash": vault_key_hash_clean,
            "primary_method": primary,
            "primary_wrapper_id": primary_wrapper,
            "recovery_encrypted_vault_key": recovery_encrypted,
            "recovery_salt": recovery_salt_clean,
            "recovery_iv": recovery_iv_clean,
            "first_login_at": now_ms,
            "last_login_at": now_ms,
            "login_count": 1,
            "created_at": now_ms,
            "updated_at": now_ms,
        }
        wrapper_rows = [
            {
                "user_id": user_id_clean,
                "method": wrapper["method"],
                "wrapper_id": wrapper["wrapper_id"],
                "encrypted_vault_key": wrapper["encrypted_vault_key"],
                "salt": wrapper["salt"],
                "iv": wrapper["iv"],
                "passkey_credential_id": wrapper["passkey_credential_id"],
                "passkey_prf_salt": wrapper["passkey_prf_salt"],
                "passkey_rp_id": wrapper["passkey_rp_id"],
                "passkey_provider": wrapper["passkey_provider"],
                "passkey_device_label": wrapper["passkey_device_label"],
                "passkey_last_used_at": wrapper["passkey_last_used_at"],
                "created_at": now_ms,
                "updated_at": now_ms,
            }
            for wrapper in normalized_wrappers
        ]

        with db.engine.begin() as conn:
            existing_vault = conn.execute(
                text(
                    """
                    SELECT vault_status, vault_key_hash, primary_method, primary_wrapper_id,
                           recovery_encrypted_vault_key, recovery_salt, recovery_iv
                    FROM vault_keys
                    WHERE user_id = :user_id
                    FOR UPDATE
                    """
                ),
                {"user_id": user_id_clean},
            ).fetchone()
            if existing_vault is not None:
                from hushh_mcp.services.account_reset_proof import was_vault_erased

                # Read under the row lock, so a reset that just finished counts too.
                if was_vault_erased(conn, user_id_clean, vault_key_hash_clean):
                    raise ValueError("account reset since read")

                def row_get(row: Any, key: str) -> Any:
                    if isinstance(row, dict):
                        return row.get(key)
                    return getattr(row, "_mapping", {}).get(key)

                existing_status = self._normalize_vault_status(
                    row_get(existing_vault, "vault_status")
                )
                existing_hash = (
                    self._clean_base64ish(
                        row_get(existing_vault, "vault_key_hash"),
                        allow_none=True,
                    )
                    or ""
                )
                if existing_status == "active" and existing_hash:
                    if existing_hash != vault_key_hash_clean:
                        raise ValueError(
                            "Active vault already exists; refusing to replace vault key hash "
                            "without vault owner proof"
                        )

                    existing_wrapper_rows = conn.execute(
                        text(
                            """
                            SELECT method, wrapper_id, encrypted_vault_key, salt, iv,
                                   passkey_credential_id, passkey_prf_salt, passkey_rp_id,
                                   passkey_provider, passkey_device_label, passkey_last_used_at
                            FROM vault_key_wrappers
                            WHERE user_id = :user_id
                            ORDER BY method, wrapper_id
                            FOR UPDATE
                            """
                        ),
                        {"user_id": user_id_clean},
                    ).fetchall()

                    def comparable_wrapper(row: Any) -> tuple[Any, ...]:
                        return (
                            self._clean_text(row_get(row, "method")) or "",
                            self._normalize_wrapper_id(row_get(row, "wrapper_id")),
                            self._clean_base64ish(row_get(row, "encrypted_vault_key")) or "",
                            self._clean_base64ish(row_get(row, "salt")) or "",
                            self._clean_base64ish(row_get(row, "iv")) or "",
                            self._clean_text(
                                row_get(row, "passkey_credential_id"), allow_none=True
                            ),
                            self._clean_base64ish(
                                row_get(row, "passkey_prf_salt"), allow_none=True
                            ),
                            self._clean_text(row_get(row, "passkey_rp_id"), allow_none=True),
                            self._clean_text(row_get(row, "passkey_provider"), allow_none=True),
                            self._clean_text(row_get(row, "passkey_device_label"), allow_none=True),
                            self._normalize_int_ms_or_none(row_get(row, "passkey_last_used_at")),
                        )

                    existing_header = (
                        self._normalize_method(row_get(existing_vault, "primary_method")),
                        self._normalize_wrapper_id(row_get(existing_vault, "primary_wrapper_id")),
                        self._clean_base64ish(
                            row_get(existing_vault, "recovery_encrypted_vault_key")
                        )
                        or "",
                        self._clean_base64ish(row_get(existing_vault, "recovery_salt")) or "",
                        self._clean_base64ish(row_get(existing_vault, "recovery_iv")) or "",
                    )
                    requested_header = (
                        primary,
                        primary_wrapper,
                        recovery_encrypted,
                        recovery_salt_clean,
                        recovery_iv_clean,
                    )
                    existing_wrappers = sorted(
                        comparable_wrapper(row) for row in existing_wrapper_rows
                    )
                    requested_wrappers = sorted(comparable_wrapper(row) for row in wrapper_rows)
                    if (
                        existing_header == requested_header
                        and existing_wrappers == requested_wrappers
                    ):
                        logger.info(
                            "Vault state setup replay accepted for user %s",
                            self._mask_user_id(user_id_clean),
                        )
                        self._invalidate_vault_state_cache(user_id_clean)
                        return True

                    raise ValueError(
                        "Active vault already exists; refusing non-idempotent wrapper replacement "
                        "without vault owner proof"
                    )

            upsert_key_result = conn.execute(
                text(
                    """
                    INSERT INTO vault_keys (
                        one_chat_onboarding, setup_completed,
                        user_id,
                        vault_status,
                        vault_key_hash,
                        primary_method,
                        primary_wrapper_id,
                        recovery_encrypted_vault_key,
                        recovery_salt,
                        recovery_iv,
                        first_login_at,
                        last_login_at,
                        login_count,
                        created_at,
                        updated_at
                    )
                    VALUES (
                        :first_chat, FALSE,
                        :user_id,
                        :vault_status,
                        :vault_key_hash,
                        :primary_method,
                        :primary_wrapper_id,
                        :recovery_encrypted_vault_key,
                        :recovery_salt,
                        :recovery_iv,
                        :first_login_at,
                        :last_login_at,
                        :login_count,
                        :created_at,
                        :updated_at
                    )
                    ON CONFLICT (user_id) DO UPDATE SET
                        vault_status = 'active',
                        vault_key_hash = EXCLUDED.vault_key_hash,
                        primary_method = EXCLUDED.primary_method,
                        primary_wrapper_id = EXCLUDED.primary_wrapper_id,
                        recovery_encrypted_vault_key = EXCLUDED.recovery_encrypted_vault_key,
                        recovery_salt = EXCLUDED.recovery_salt,
                        recovery_iv = EXCLUDED.recovery_iv,
                        updated_at = EXCLUDED.updated_at
                    RETURNING user_id
                    """
                ),
                key_data,
            )
            if upsert_key_result.fetchone() is None:
                raise RuntimeError("Failed to upsert vault_keys row.")

            conn.execute(
                text(
                    """
                    INSERT INTO actor_profiles (
                        user_id,
                        personas,
                        last_active_persona,
                        investor_marketplace_opt_in
                    )
                    VALUES (
                        :user_id,
                        ARRAY['investor'],
                        'investor',
                        FALSE
                    )
                    ON CONFLICT (user_id) DO NOTHING
                    """
                ),
                {"user_id": user_id_clean},
            )

            conn.execute(
                text("DELETE FROM vault_key_wrappers WHERE user_id = :user_id"),
                {"user_id": user_id_clean},
            )

            inserted_wrapper_count = 0
            for row in wrapper_rows:
                wrapper_result = conn.execute(
                    text(
                        """
                        INSERT INTO vault_key_wrappers (
                            user_id,
                            method,
                            wrapper_id,
                            encrypted_vault_key,
                            salt,
                            iv,
                            passkey_credential_id,
                            passkey_prf_salt,
                            passkey_rp_id,
                            passkey_provider,
                            passkey_device_label,
                            passkey_last_used_at,
                            created_at,
                            updated_at
                        )
                        VALUES (
                            :user_id,
                            :method,
                            :wrapper_id,
                            :encrypted_vault_key,
                            :salt,
                            :iv,
                            :passkey_credential_id,
                            :passkey_prf_salt,
                            :passkey_rp_id,
                            :passkey_provider,
                            :passkey_device_label,
                            :passkey_last_used_at,
                            :created_at,
                            :updated_at
                        )
                        ON CONFLICT (user_id, method, wrapper_id) DO UPDATE SET
                            encrypted_vault_key = EXCLUDED.encrypted_vault_key,
                            salt = EXCLUDED.salt,
                            iv = EXCLUDED.iv,
                            passkey_credential_id = EXCLUDED.passkey_credential_id,
                            passkey_prf_salt = EXCLUDED.passkey_prf_salt,
                            passkey_rp_id = EXCLUDED.passkey_rp_id,
                            passkey_provider = EXCLUDED.passkey_provider,
                            passkey_device_label = EXCLUDED.passkey_device_label,
                            passkey_last_used_at = EXCLUDED.passkey_last_used_at,
                            updated_at = EXCLUDED.updated_at
                        RETURNING method
                        """
                    ),
                    row,
                )
                if wrapper_result.fetchone() is None:
                    raise RuntimeError(f"Failed to insert wrapper method '{row['method']}'.")
                inserted_wrapper_count += 1

            if inserted_wrapper_count != len(wrapper_rows):
                raise RuntimeError(
                    "Inserted wrapper count mismatch "
                    f"({inserted_wrapper_count}/{len(wrapper_rows)})."
                )

        logger.info(
            "✅ Vault state setup for user %s (%s wrappers)",
            self._mask_user_id(user_id_clean),
            len(wrapper_rows),
        )
        self._invalidate_vault_state_cache(user_id_clean)
        return True

    async def upsert_wrapper(
        self,
        *,
        user_id: str,
        vault_key_hash: str,
        method: str,
        encrypted_vault_key: str,
        salt: str,
        iv: str,
        wrapper_id: Optional[str] = None,
        passkey_credential_id: Optional[str] = None,
        passkey_prf_salt: Optional[str] = None,
        passkey_rp_id: Optional[str] = None,
        passkey_provider: Optional[str] = None,
        passkey_device_label: Optional[str] = None,
        passkey_last_used_at: Optional[int] = None,
        revoke_other_sessions_token: Optional[str] = None,
        revoke_other_sessions_agent_id: Optional[str] = None,
    ) -> bool:
        """Add or update a single wrapper for an existing vault state."""
        other_tokens, receipt_records = await run_in_threadpool(
            self._upsert_wrapper_sync,
            user_id=user_id,
            vault_key_hash=vault_key_hash,
            method=method,
            encrypted_vault_key=encrypted_vault_key,
            salt=salt,
            iv=iv,
            wrapper_id=wrapper_id,
            passkey_credential_id=passkey_credential_id,
            passkey_prf_salt=passkey_prf_salt,
            passkey_rp_id=passkey_rp_id,
            passkey_provider=passkey_provider,
            passkey_device_label=passkey_device_label,
            passkey_last_used_at=passkey_last_used_at,
            revoke_other_sessions_token=revoke_other_sessions_token,
            revoke_other_sessions_agent_id=revoke_other_sessions_agent_id,
        )
        if receipt_records or other_tokens:
            from hushh_mcp.services.consent_db import finalize_revoked_owner_sessions

            await finalize_revoked_owner_sessions(
                other_tokens, receipt_records, reason="passphrase_changed"
            )
        return True

    def _upsert_wrapper_sync(
        self,
        *,
        user_id: str,
        vault_key_hash: str,
        method: str,
        encrypted_vault_key: str,
        salt: str,
        iv: str,
        wrapper_id: Optional[str] = None,
        passkey_credential_id: Optional[str] = None,
        passkey_prf_salt: Optional[str] = None,
        passkey_rp_id: Optional[str] = None,
        passkey_provider: Optional[str] = None,
        passkey_device_label: Optional[str] = None,
        passkey_last_used_at: Optional[int] = None,
        revoke_other_sessions_token: Optional[str] = None,
        revoke_other_sessions_agent_id: Optional[str] = None,
    ) -> tuple[list[str], list[dict[str, Any]]]:
        db = self._get_db()

        user_id_clean = (user_id or "").strip()
        if not user_id_clean:
            raise ValueError("userId is required")

        method_norm = self._normalize_method(method)
        vault_key_hash_clean = self._clean_base64ish(vault_key_hash) or ""
        if not vault_key_hash_clean:
            raise ValueError("vaultKeyHash is required")

        existing = (
            db.table("vault_keys")
            .select("vault_key_hash")
            .eq("user_id", user_id_clean)
            .limit(1)
            .execute()
        )
        if not existing.data:
            raise ValueError("Vault not found")

        existing_hash = self._clean_base64ish(existing.data[0].get("vault_key_hash")) or ""
        if existing_hash != vault_key_hash_clean:
            raise ValueError("vaultKeyHash mismatch")

        wrapper = self._normalize_wrapper(
            {
                "method": method_norm,
                "wrapperId": wrapper_id,
                "encryptedVaultKey": encrypted_vault_key,
                "salt": salt,
                "iv": iv,
                "passkeyCredentialId": passkey_credential_id,
                "passkeyPrfSalt": passkey_prf_salt,
                "passkeyRpId": passkey_rp_id,
                "passkeyProvider": passkey_provider,
                "passkeyDeviceLabel": passkey_device_label,
                "passkeyLastUsedAt": passkey_last_used_at,
            }
        )
        now_ms = int(datetime.now(tz=timezone.utc).timestamp() * 1000)

        data = {
            "user_id": user_id_clean,
            "method": wrapper["method"],
            "wrapper_id": wrapper["wrapper_id"],
            "encrypted_vault_key": wrapper["encrypted_vault_key"],
            "salt": wrapper["salt"],
            "iv": wrapper["iv"],
            "passkey_credential_id": wrapper["passkey_credential_id"],
            "passkey_prf_salt": wrapper["passkey_prf_salt"],
            "passkey_rp_id": wrapper["passkey_rp_id"],
            "passkey_provider": wrapper["passkey_provider"],
            "passkey_device_label": wrapper["passkey_device_label"],
            "passkey_last_used_at": wrapper["passkey_last_used_at"],
            "created_at": now_ms,
            "updated_at": now_ms,
        }

        other_tokens: list[str] = []
        receipt_records: list[dict[str, Any]] = []
        if method_norm == "passphrase" and revoke_other_sessions_token is not None:
            from hushh_mcp.services.consent_db import revoke_other_owner_sessions_on_connection

            # Atomically persist the rotated passphrase wrapper and revoke all
            # other active owner sessions in one DB transaction so a revocation
            # failure rolls back the wrapper change and retries stay recoverable.
            with db.engine.begin() as connection:
                prior_row = (
                    connection.execute(
                        text(
                            "SELECT encrypted_vault_key, salt, iv FROM vault_key_wrappers "
                            "WHERE user_id = :user_id AND method = :method "
                            "  AND wrapper_id = :wrapper_id LIMIT 1"
                        ),
                        {
                            "user_id": user_id_clean,
                            "method": wrapper["method"],
                            "wrapper_id": wrapper["wrapper_id"],
                        },
                    )
                    .mappings()
                    .first()
                )
                connection.execute(
                    text(
                        "INSERT INTO vault_key_wrappers "
                        "(user_id, method, wrapper_id, encrypted_vault_key, salt, iv, "
                        " passkey_credential_id, passkey_prf_salt, passkey_rp_id, "
                        " passkey_provider, passkey_device_label, passkey_last_used_at, "
                        " created_at, updated_at) "
                        "VALUES (:user_id, :method, :wrapper_id, :encrypted_vault_key, :salt, :iv, "
                        " :passkey_credential_id, :passkey_prf_salt, :passkey_rp_id, "
                        " :passkey_provider, :passkey_device_label, :passkey_last_used_at, "
                        " :created_at, :updated_at) "
                        "ON CONFLICT (user_id, method, wrapper_id) DO UPDATE SET "
                        " encrypted_vault_key = EXCLUDED.encrypted_vault_key, "
                        " salt = EXCLUDED.salt, "
                        " iv = EXCLUDED.iv, "
                        " passkey_credential_id = EXCLUDED.passkey_credential_id, "
                        " passkey_prf_salt = EXCLUDED.passkey_prf_salt, "
                        " passkey_rp_id = EXCLUDED.passkey_rp_id, "
                        " passkey_provider = EXCLUDED.passkey_provider, "
                        " passkey_device_label = EXCLUDED.passkey_device_label, "
                        " passkey_last_used_at = EXCLUDED.passkey_last_used_at, "
                        " updated_at = EXCLUDED.updated_at"
                    ),
                    data,
                )
                passphrase_changed = prior_row is not None and any(
                    prior_row.get(col) != data[col] for col in ("encrypted_vault_key", "salt", "iv")
                )
                if passphrase_changed:
                    other_tokens, receipt_records = revoke_other_owner_sessions_on_connection(
                        connection,
                        user_id_clean,
                        preserve_token_id=revoke_other_sessions_token,
                        preserve_agent_id=revoke_other_sessions_agent_id,
                        reason="passphrase_changed",
                    )
        else:
            upsert_result = (
                db.table("vault_key_wrappers")
                .upsert(data, on_conflict="user_id,method,wrapper_id")
                .execute()
            )
            if not upsert_result.data:
                raise RuntimeError(f"Wrapper upsert returned no rows for method '{method_norm}'.")

        logger.info(
            "✅ Upserted wrapper '%s' for user %s",
            method_norm,
            self._mask_user_id(user_id_clean),
        )
        self._invalidate_vault_state_cache(user_id_clean)
        return other_tokens, receipt_records

    async def set_primary_method(
        self,
        *,
        user_id: str,
        primary_method: str,
        primary_wrapper_id: Optional[str] = None,
    ) -> bool:
        """Set default unlock method for UX prompt among enrolled wrappers."""
        return await run_in_threadpool(
            self._set_primary_method_sync,
            user_id=user_id,
            primary_method=primary_method,
            primary_wrapper_id=primary_wrapper_id,
        )

    def _set_primary_method_sync(
        self,
        *,
        user_id: str,
        primary_method: str,
        primary_wrapper_id: Optional[str] = None,
    ) -> bool:
        db = self._get_db()
        user_id_clean = (user_id or "").strip()
        if not user_id_clean:
            raise ValueError("userId is required")

        primary = self._normalize_method(primary_method)
        primary_wrapper = self._normalize_wrapper_id(primary_wrapper_id)

        wrapper_response = (
            db.table("vault_key_wrappers")
            .select("method,wrapper_id")
            .eq("user_id", user_id_clean)
            .eq("method", primary)
            .eq("wrapper_id", primary_wrapper)
            .limit(1)
            .execute()
        )
        if not wrapper_response.data:
            raise ValueError("Primary method/wrapper must be an enrolled wrapper")

        now_ms = int(datetime.now(tz=timezone.utc).timestamp() * 1000)
        update_result = (
            db.table("vault_keys")
            .update(
                {
                    "primary_method": primary,
                    "primary_wrapper_id": primary_wrapper,
                    "updated_at": now_ms,
                }
            )
            .eq("user_id", user_id_clean)
            .execute()
        )
        if not update_result.data:
            raise RuntimeError("Failed to set primary method; no vault row updated.")

        logger.info(
            "✅ Set primary method '%s' for user %s",
            primary,
            self._mask_user_id(user_id_clean),
        )
        self._invalidate_vault_state_cache(user_id_clean)
        return True

    async def delete_wrapper(
        self,
        *,
        user_id: str,
        vault_key_hash: str,
        method: str,
        wrapper_id: Optional[str] = None,
        fallback_primary_method: Optional[str] = "passphrase",
        fallback_primary_wrapper_id: Optional[str] = "default",
    ) -> bool:
        """Remove a non-passphrase wrapper after proving the caller has the vault key."""
        return await run_in_threadpool(
            self._delete_wrapper_sync,
            user_id=user_id,
            vault_key_hash=vault_key_hash,
            method=method,
            wrapper_id=wrapper_id,
            fallback_primary_method=fallback_primary_method,
            fallback_primary_wrapper_id=fallback_primary_wrapper_id,
        )

    def _delete_wrapper_sync(
        self,
        *,
        user_id: str,
        vault_key_hash: str,
        method: str,
        wrapper_id: Optional[str] = None,
        fallback_primary_method: Optional[str] = "passphrase",
        fallback_primary_wrapper_id: Optional[str] = "default",
    ) -> bool:
        db = self._get_db()
        user_id_clean = (user_id or "").strip()
        if not user_id_clean:
            raise ValueError("userId is required")

        vault_key_hash_clean = self._clean_base64ish(vault_key_hash) or ""
        if not vault_key_hash_clean:
            raise ValueError("vaultKeyHash is required")

        method_norm = self._normalize_method(method)
        wrapper_norm = self._normalize_wrapper_id(wrapper_id)
        if method_norm == "passphrase":
            raise ValueError("Passphrase wrapper cannot be removed")

        def row_get(row: Any, key: str) -> Any:
            if isinstance(row, dict):
                return row.get(key)
            return getattr(row, "_mapping", {}).get(key)

        with db.engine.begin() as conn:
            vault_row = conn.execute(
                text(
                    """
                    SELECT vault_key_hash, primary_method, primary_wrapper_id
                    FROM vault_keys
                    WHERE user_id = :user_id
                    FOR UPDATE
                    """
                ),
                {"user_id": user_id_clean},
            ).fetchone()
            if vault_row is None:
                raise ValueError("Vault not found")

            existing_hash = self._clean_base64ish(row_get(vault_row, "vault_key_hash")) or ""
            if existing_hash != vault_key_hash_clean:
                raise ValueError("vaultKeyHash mismatch")

            wrappers = conn.execute(
                text(
                    """
                    SELECT method, wrapper_id
                    FROM vault_key_wrappers
                    WHERE user_id = :user_id
                    FOR UPDATE
                    """
                ),
                {"user_id": user_id_clean},
            ).fetchall()
            if not any(
                row_get(row, "method") == method_norm
                and self._normalize_wrapper_id(row_get(row, "wrapper_id")) == wrapper_norm
                for row in wrappers
            ):
                raise ValueError("Vault wrapper not found")

            if len(wrappers) <= 1:
                raise ValueError("Cannot remove the only vault unlock method")

            has_passphrase = any(
                row_get(row, "method") == "passphrase"
                and self._normalize_wrapper_id(row_get(row, "wrapper_id")) == "default"
                for row in wrappers
            )
            if not has_passphrase:
                raise ValueError(
                    "Passphrase wrapper is missing; repair passphrase before removing quick unlock"
                )

            primary_method = self._normalize_method(
                row_get(vault_row, "primary_method") or "passphrase"
            )
            primary_wrapper = self._normalize_wrapper_id(row_get(vault_row, "primary_wrapper_id"))
            deleting_primary = primary_method == method_norm and primary_wrapper == wrapper_norm

            if deleting_primary:
                fallback_method = self._normalize_method(fallback_primary_method or "passphrase")
                fallback_wrapper = self._normalize_wrapper_id(fallback_primary_wrapper_id)
                if fallback_method == method_norm and fallback_wrapper == wrapper_norm:
                    raise ValueError("Fallback primary cannot be the wrapper being removed")

                fallback_exists = any(
                    row_get(row, "method") == fallback_method
                    and self._normalize_wrapper_id(row_get(row, "wrapper_id")) == fallback_wrapper
                    for row in wrappers
                )
                if not fallback_exists:
                    raise ValueError("Fallback primary method/wrapper must be an enrolled wrapper")

                now_ms = int(datetime.now(tz=timezone.utc).timestamp() * 1000)
                updated_primary = conn.execute(
                    text(
                        """
                        UPDATE vault_keys
                        SET primary_method = :fallback_method,
                            primary_wrapper_id = :fallback_wrapper,
                            updated_at = :updated_at
                        WHERE user_id = :user_id
                          AND primary_method = :primary_method
                          AND primary_wrapper_id = :primary_wrapper
                        RETURNING user_id
                        """
                    ),
                    {
                        "user_id": user_id_clean,
                        "fallback_method": fallback_method,
                        "fallback_wrapper": fallback_wrapper,
                        "updated_at": now_ms,
                        "primary_method": primary_method,
                        "primary_wrapper": primary_wrapper,
                    },
                ).fetchone()
                if updated_primary is None:
                    raise RuntimeError("Failed to switch primary method before wrapper removal.")

            deleted_wrapper = conn.execute(
                text(
                    """
                    DELETE FROM vault_key_wrappers
                    WHERE user_id = :user_id
                      AND method = :method
                      AND wrapper_id = :wrapper_id
                    RETURNING method
                    """
                ),
                {
                    "user_id": user_id_clean,
                    "method": method_norm,
                    "wrapper_id": wrapper_norm,
                },
            ).fetchone()
            if deleted_wrapper is None:
                raise RuntimeError("Failed to remove vault wrapper.")

        logger.info(
            "✅ Removed wrapper '%s' for user %s",
            method_norm,
            self._mask_user_id(user_id_clean),
        )
        self._invalidate_vault_state_cache(user_id_clean)
        return True

    async def get_vault_status(self, user_id: str, consent_token: str) -> Dict[str, Any]:
        """Get status for all vault domains."""
        return await run_in_threadpool(self._get_vault_status_sync, user_id, consent_token)

    def _get_vault_status_sync(self, user_id: str, consent_token: str) -> Dict[str, Any]:
        # Validate consent token
        from hushh_mcp.consent.token import validate_token
        from hushh_mcp.constants import ConsentScope

        valid, reason, token_obj = validate_token(consent_token)

        if not valid:
            raise ValueError(f"Invalid consent token: {reason}")

        if token_obj.scope != ConsentScope.VAULT_OWNER.value:
            raise ValueError(f"VAULT_OWNER scope required, got: {token_obj.scope}")

        if token_obj.user_id != user_id:
            raise ValueError("Token user_id does not match requested user_id")

        db = self._get_db()

        kai_has_data = False
        kai_field_count = 0
        try:
            wm_response = (
                db.table("pkm_index")
                .select("domain_summaries")
                .eq("user_id", user_id)
                .limit(1)
                .execute()
            )
            if wm_response.data:
                summaries = wm_response.data[0].get("domain_summaries") or {}
                kai_has_data = "financial" in summaries
                prefs_summary = summaries.get("financial", {})
                kai_field_count = (
                    prefs_summary.get("field_count", 0) if isinstance(prefs_summary, dict) else 0
                )
        except Exception as e:  # pragma: no cover
            logger.warning("vault_keys.get_vault_status.pkm_index_check_failed: %s", e)

        domains = {
            "kai": {
                "hasData": kai_has_data,
                "onboarded": kai_has_data,
                "fieldCount": kai_field_count,
            }
        }

        total_active = 1 if kai_has_data else 0
        total = 1

        logger.info("vault_keys.vault_status active=%d/%d", total_active, total)

        return {"domains": domains, "totalActive": total_active, "total": total}
