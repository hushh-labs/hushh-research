"""What an account reset removes beyond the shared wipe, and what it keeps.

A reset ends where a deletion ends, except that the person keeps their sign-in
and their phone number. It cannot delete and recreate the account rows: deleting
``actor_profiles`` or ``vault_keys`` records a permanent deletion tombstone. The
rows a deletion removes through ``ON DELETE CASCADE`` are therefore read from the
live schema and removed directly, so a table added later is reset by default.
Keeping one needs an entry in ``RESET_RETAINED_TABLES`` with its reason.
"""

from __future__ import annotations

import base64
import secrets
from collections.abc import Callable, Mapping
from types import MappingProxyType
from typing import Any

from sqlalchemy import text
from sqlalchemy.exc import IntegrityError

_SIGN_IN = "Sign-in identity. A reset keeps the person signed in with the same number."
_PHONE_PROOF = "Single-use phone proof. Clearing it could let a spent SMS proof run again."
_COMPLETION = "The database refuses to erase completion history while the account exists."

RESET_RETAINED_TABLES: Mapping[str, str] = MappingProxyType(
    {
        "actor_profiles": "Account row. Returned to its defaults by the reset.",
        "vault_keys": "Account row. Returned to an account that has no vault yet.",
        "runtime_persona_state": "Returned to its default by the reset.",
        "one_product_activity_epochs": "Given a new generation by the shared wipe.",
        "actor_identity_cache": _SIGN_IN,
        "actor_verified_email_aliases": _SIGN_IN,
        "email_auth_enrollments": _SIGN_IN,
        "email_auth_challenges": _SIGN_IN,
        "hushh_tech_account_links": _SIGN_IN,
        "hushh_tech_launch_authorizations": _SIGN_IN,
        "account_legal_acceptances": "Record of the terms the same person accepted.",
        "account_device_actions": _PHONE_PROOF,
        "account_phone_linked_deletions": _PHONE_PROOF,
        "account_phone_recovery_continuations": _PHONE_PROOF,
        "account_phone_transfers": _PHONE_PROOF,
        "one_referral_activity_receipts": _COMPLETION,
        "one_referral_completions": _COMPLETION,
        "one_referral_presence_progress": "Progress on the invitation another person sent.",
        # Cleared below, except for the part that has to stay.
        "hashcoin_wallets": "Money owed to the same person. An unused wallet is removed.",
        "one_area_discovery_search_budgets": "Today's use only.",
    }
)

# Tables where only some of the owner's rows are theirs to erase. Being invited
# is the other person's credit, so only the invitations this owner sent go.
_OWN_SIDE_STATEMENTS: Mapping[str, str] = MappingProxyType(
    {
        "one_referral_attributions": (
            "DELETE FROM one_referral_attributions WHERE referrer_user_id = :user_id"
        ),
        "one_referral_network_members": (
            "DELETE FROM one_referral_network_members WHERE parent_user_id = :user_id"
        ),
        "one_referral_relationships": (
            "DELETE FROM one_referral_relationships WHERE referrer_user_id = :user_id"
        ),
        # Points that back immutable completion history cannot be removed.
        "one_referral_score_events": (
            "DELETE FROM one_referral_score_events e WHERE e.user_id = :user_id "
            "AND NOT EXISTS (SELECT 1 FROM one_referral_activity_receipts r "
            "WHERE r.score_event_id IN (e.id, e.reverses_event_id))"
        ),
    }
)

# Usage counters. The current window stays, or repeated resets would lift the
# limits on contact lookups, area searches and connection requests.
_ENDED_LIMIT_WINDOWS: Mapping[str, Any] = MappingProxyType(
    {
        "connection_request_budgets": text(
            "DELETE FROM connection_request_budgets WHERE user_id = :user_id "
            "AND window_start < date_trunc('minute', NOW())"
        ),
        "contact_sync_lookup_budgets": text(
            "DELETE FROM contact_sync_lookup_budgets WHERE user_id = :user_id "
            "AND bucket_start < date_trunc('day', NOW())"
        ),
        "one_area_discovery_search_budgets": text(
            "DELETE FROM one_area_discovery_search_budgets WHERE user_id = :user_id "
            "AND bucket_date < (NOW() AT TIME ZONE 'UTC')::date"
        ),
    }
)

# Off, as for a new account. Deleting the row instead would mark the person as
# permanently erased at the email provider, so they could never opt in again.
_MARKETING_DEFAULT_SQL = text(
    """
    UPDATE one_marketing_preferences
    SET enabled = FALSE, frequency = 'weekly', revision = revision + 1,
        generation = gen_random_uuid(), email_hash = NULL, consent_at = NULL, chosen_at = NOW()
    WHERE user_id = :user_id
    """
)

# Owner rows a deletion removes by name because no foreign key reaches them.
RESET_UNATTACHED_TABLES: tuple[str, ...] = (
    "connected_system_intent_approval_challenges",
    "developer_oauth_tokens",
    "developer_oauth_authorizations",
    "developer_oauth_audit_events",
    "developer_applications",
    "developer_apps",
    "google_service_grants",
    "one_agent_message_feedback",
    "one_profile_discovery_jobs",
    "pkm_embeddings",
    "ria_claim_dossiers",
    "ria_pick_legacy_retirements",
    "webauthn_challenges",
    "webauthn_credentials",
    "world_model_embeddings",
)

# PostgreSQL quotes every identifier (%I) and only the owner id is bound. Rows a
# deletion merely detaches (ON DELETE SET NULL) stay: they are shared history,
# and the database keeps a live account's reference in them immutable.
_ATTACHED_ROWS_SQL = text(
    r"""
    SELECT child.relname AS table_name,
           format('DELETE FROM %I.%I WHERE ', ns.nspname, child.relname)
           || string_agg(DISTINCT format('%I = \:user_id', col.attname), ' OR ') AS statement
    FROM pg_constraint fk
    JOIN pg_class child ON child.oid = fk.conrelid
    JOIN pg_namespace ns ON ns.oid = child.relnamespace
    JOIN pg_attribute col ON col.attrelid = fk.conrelid AND col.attnum = fk.conkey[1]
    WHERE fk.contype = 'f' AND fk.confdeltype = 'c' AND cardinality(fk.conkey) = 1
      AND fk.confrelid IN (to_regclass('public.actor_profiles'), to_regclass('public.vault_keys'))
    GROUP BY child.relname, ns.nspname
    ORDER BY child.relname
    """
)

_BLANK_VAULT_SQL = text(
    """
    UPDATE vault_keys
    SET vault_status = 'placeholder',
        vault_key_hash = NULL,
        recovery_encrypted_vault_key = NULL,
        recovery_salt = NULL,
        recovery_iv = NULL,
        primary_method = 'passphrase',
        primary_wrapper_id = 'default'
    WHERE user_id = :user_id
    """
)

# Column name -> statement clearing state added to vault_keys by later migrations.
_OPTIONAL_VAULT_COLUMNS: tuple[tuple[str, Any], ...] = (
    (
        "onboarding_callback_attempt_id",
        text("UPDATE vault_keys SET onboarding_callback_attempt_id = NULL WHERE user_id=:user_id"),
    ),
    (
        "initial_contacts_source",
        text("UPDATE vault_keys SET initial_contacts_source = NULL WHERE user_id=:user_id"),
    ),
    (
        "initial_contacts_welcome_acknowledged",
        text(
            "UPDATE vault_keys SET initial_contacts_welcome_acknowledged = NULL "
            "WHERE user_id=:user_id"
        ),
    ),
    (
        "initial_contacts_circle_id",
        text("UPDATE vault_keys SET initial_contacts_circle_id = NULL WHERE user_id=:user_id"),
    ),
    (
        "one_business_profile_saved",
        text("UPDATE vault_keys SET one_business_profile_saved = FALSE WHERE user_id=:user_id"),
    ),
    (
        "one_magic_intelligence_saved",
        text("UPDATE vault_keys SET one_magic_intelligence_saved = FALSE WHERE user_id=:user_id"),
    ),
    # The two hosting columns are checked as a pair, so they clear together.
    (
        "one_hosting_choice",
        text(
            "UPDATE vault_keys SET one_hosting_choice = NULL, one_hosting_choice_at = NULL "
            "WHERE user_id=:user_id"
        ),
    ),
    # Set only by a real unlock or a reset, so a row with no vault and this stamp
    # is an account that was reset, never a new one. Phone admission relies on it.
    (
        "environment_enrolled_at",
        text(
            "UPDATE vault_keys SET environment_enrolled_at = COALESCE(environment_enrolled_at, NOW()) "
            "WHERE user_id=:user_id"
        ),
    ),
)


def clear_attached_account_rows(conn: Any, user_id: str, results: dict[str, Any]) -> None:
    """Remove every row a deletion would cascade away, in dependency order."""
    params = {"user_id": user_id}
    pending = [
        (
            str(row["table_name"]),
            _OWN_SIDE_STATEMENTS.get(str(row["table_name"]), str(row["statement"])),
        )
        for row in conn.execute(_ATTACHED_ROWS_SQL).mappings().all()
        if row["table_name"] not in RESET_RETAINED_TABLES
    ]
    while pending:
        blocked: list[tuple[str, str]] = []
        refusal: IntegrityError | None = None
        for table_name, statement in pending:
            try:
                with conn.begin_nested():
                    conn.execute(text(statement), params)
            except IntegrityError as exc:
                # A sibling still points here; it goes first on the next pass.
                blocked.append((table_name, statement))
                refusal = exc
            else:
                results[table_name] = True
        if refusal is not None and len(blocked) == len(pending):
            raise refusal
        pending = blocked


def blank_vault_row(
    conn: Any,
    user_id: str,
    *,
    table_exists: Callable[[Any, str], bool],
    column_exists: Callable[[Any, str, str], bool],
) -> None:
    """Forget the old vault, leaving the row a person has before creating one."""
    params = {"user_id": user_id}
    if table_exists(conn, "vault_key_wrappers"):
        conn.execute(text("DELETE FROM vault_key_wrappers WHERE user_id = :user_id"), params)
    conn.execute(_BLANK_VAULT_SQL, params)
    for column, statement in _OPTIONAL_VAULT_COLUMNS:
        if column_exists(conn, "vault_keys", column):
            conn.execute(statement, params)


def clear_unattached_choices(
    conn: Any, user_id: str, *, table_exists: Callable[[Any, str], bool]
) -> None:
    """Return email choices to off and drop usage counters whose window has ended."""
    params = {"user_id": user_id}
    if table_exists(conn, "one_marketing_preferences"):
        conn.execute(_MARKETING_DEFAULT_SQL, params)
    for table_name, statement in _ENDED_LIMIT_WINDOWS.items():
        if table_exists(conn, table_name):
            conn.execute(statement, params)


def remove_unused_coin_wallets(
    conn: Any, user_id: str, *, table_exists: Callable[[Any, str], bool]
) -> None:
    """Remove coin wallets that never held money.

    Entries, payouts and redemptions reference their wallet, and the ledger is
    append-only, so the database refuses to delete a wallet that has any.
    """
    if not table_exists(conn, "hashcoin_wallets"):
        return
    wallet_ids = conn.execute(
        text("SELECT wallet_id FROM hashcoin_wallets WHERE user_id = :user_id FOR UPDATE"),
        {"user_id": user_id},
    ).scalars()
    for wallet_id in list(wallet_ids):
        try:
            with conn.begin_nested():
                conn.execute(
                    text("DELETE FROM hashcoin_wallets WHERE wallet_id = :wallet_id"),
                    {"wallet_id": wallet_id},
                )
        except IntegrityError:
            continue


def clear_uploaded_photo(
    conn: Any, user_id: str, *, column_exists: Callable[[Any, str, str], bool]
) -> None:
    """Remove the photo added in the app; it shares a row with the kept sign-in."""
    if column_exists(conn, "actor_identity_cache", "custom_photo_url"):
        conn.execute(
            text(
                "UPDATE actor_identity_cache SET custom_photo_url = NULL, updated_at = NOW() "
                "WHERE user_id = :user_id"
            ),
            {"user_id": user_id},
        )


def assign_new_private_agent_identity(conn: Any, user_id: str) -> None:
    """Give a reset owner an agent address that has never held data.

    The default address is derived from the account id, which a reset keeps. The
    old address is erased after commit, but a running agent or a failed purge
    could still answer there, so the next agent never starts at it.
    """
    token = base64.b32encode(secrets.token_bytes(20)).decode("ascii").lower()
    conn.execute(
        text(
            "INSERT INTO personal_agent_registry (user_id, hushh_id, status) "
            "VALUES (:user_id, :hushh_id, 'unprovisioned')"
        ),
        {"user_id": user_id, "hushh_id": f"ha1_{token}"},
    )
