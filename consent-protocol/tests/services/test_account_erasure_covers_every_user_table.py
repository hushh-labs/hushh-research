"""Every user-keyed table is erased on account deletion, or explicitly kept with a reason.

The delete map is hand-maintained. This regression check inventories migration-authored
user-keyed tables and follows direct deletes, declared foreign-key cascades, and the
specialized Drive transaction invoked by full account deletion.

The SQL scan is inventory assistance, not a complete catalog parser: it does not
model every ALTER statement or runtime-created table. Compare it with live metadata
separately. Coverage below executes the actual full-deletion path against a recording
connection; unused DELETE strings cannot earn a pass. This does not establish database
constraint behavior, external-provider erasure, or the safety of retained metadata.

"""

from __future__ import annotations

import asyncio
import inspect
import pathlib
import re
from contextlib import contextmanager
from unittest.mock import DEFAULT, MagicMock

import pytest

from hushh_mcp.services import drive_sharing_retention
from hushh_mcp.services.account_answer_erasure import erase_unpaid_answer_content
from hushh_mcp.services.account_service import ACCOUNT_ERASURE_RETAINED_TABLES, AccountService
from hushh_mcp.services.scope_commerce import ScopeCommerceService
from hushh_mcp.services.scope_commerce import sync_bridge as commerce_bridge

SERVICE_ROOT = pathlib.Path(__file__).resolve().parents[2]
pytestmark = [pytest.mark.feature_account_deletion, pytest.mark.trace_loop]
MIGRATIONS = SERVICE_ROOT / "db" / "migrations"
DRIVE_ERASE = drive_sharing_retention.erase_drive_account_in_transaction

_CREATE = re.compile(
    r'CREATE TABLE (?:IF NOT EXISTS )?(?:"?public"?\s*\.\s*)?"?([a-z_0-9]+)"?\s*\((.*?)\n\)\s*;',
    re.S | re.I,
)
_USER_KEY = re.compile(r'^\s*"?(user_id|owner_user_id)"?\s', re.M | re.I)
_DROP = re.compile(r'DROP TABLE (?:IF EXISTS )?(?:"?public"?\s*\.\s*)?"?([a-z_0-9]+)"?', re.I)

# Every edge is checked against the creating migration below. The parent must
# itself be deleted or lead to another checked cascade edge.
_CASCADE_PARENT = {
    "account_device_actions": "actor_profiles",
    "account_phone_transfers": "actor_profiles",
    "direct_call_commands": "actor_profiles",
    "direct_call_slots": "actor_profiles",
    "direct_call_voip_tokens": "actor_profiles",
    "direct_communication_keys": "actor_profiles",
    "direct_message_conversation_preferences": "actor_profiles",
    "direct_message_reactions": "actor_profiles",
    "hussh_coin_escrows": "pkm_answer_requests",
    "information_exchange_secret_share_audit": "information_exchange_secret_shares",
    "feed_attention_activations": "actor_profiles",
    "feed_attention_case_state": "actor_profiles",
    "feed_attention_favourites": "actor_profiles",
    "feed_attention_preferences": "actor_profiles",
    "feed_attention_settings": "actor_profiles",
    "one_signup_campaign_attributions": "actor_profiles",
    "one_push_notification_preferences": "actor_profiles",
    "one_user_engagement_state": "actor_profiles",
    "one_proactive_push_outbox": "actor_profiles",
    "one_push_engagement_ledger": "actor_profiles",
    "calendar_email_followup_monitors": "actor_profiles",
    "calendar_email_followup_conversations": "calendar_email_followup_monitors",
    "calendar_email_followup_requests": "calendar_email_followup_conversations",
    "calendar_email_followup_scanned_messages": "calendar_email_followup_monitors",
    "drive_rest_owner_admission": "user_external_connector_connections",
    "drive_rest_call_leases": "drive_rest_owner_admission",
    "google_calendar_additional_accounts": "actor_profiles",
    "calendar_attendance_reviews": "actor_profiles",
    "calendar_booking_records": "actor_profiles",
    "calendar_holds": "actor_profiles",
    "calendar_sync_cursors": "actor_profiles",
    "calendar_event_index": "actor_profiles",
    "pwm_research_preferences": "actor_profiles",
    "pwm_completion_events": "pwm_research_preferences",
    "pkm_answer_payment_orders": "pkm_answer_requests",
    "circle_chat_reactions": "actor_profiles",
    "one_referral_activity_days": "actor_profiles",
    "one_referral_activity_receipts": "actor_profiles",
    "one_referral_circle_contributions": "actor_profiles",
    "one_referral_circle_selections": "actor_profiles",
    "one_referral_completions": "actor_profiles",
    "one_referral_display_handles": "actor_profiles",
    "one_referral_leaderboard_snapshot_entries": "actor_profiles",
    "one_referral_milestone_entitlements": "actor_profiles",
    "one_referral_network_members": "actor_profiles",
    "one_referral_presence_progress": "actor_profiles",
    "one_referral_score_events": "actor_profiles",
    "one_referral_scoring_jobs": "actor_profiles",
    "one_referral_streak_state": "actor_profiles",
    "one_referral_weekly_awards": "actor_profiles",
    "gmail_mailbox_action_proposals": "actor_profiles",
    "drive_owner_search_results": "drive_owner_search_jobs",
    "drive_bulk_share_files": "drive_bulk_shares",
    "drive_bulk_share_effects": "drive_bulk_shares",
    "drive_bulk_share_notifications": "drive_bulk_share_recipients",
    "one_capability_runs": "actor_profiles",
    "one_attention_ledger": "actor_profiles",
    "one_attempt_email_preferences": "actor_profiles",
    "one_attempt_email_outbox": "one_product_activity_epochs",
    "one_lifecycle_email_preferences": "actor_profiles",
    "one_workflow_resume_checkpoints": "actor_profiles",
    "one_lifecycle_email_outbox": "actor_profiles",
    "one_location_onboarding_interactions": "actor_profiles",
    "one_location_onboarding_receipts": "actor_profiles",
    "one_location_onboarding_drafts": "actor_profiles",
    "one_location_pkm_finalize_authorizations": "actor_profiles",
    "one_location_account_settings": "actor_profiles",
    "one_location_setup_progress": "actor_profiles",
    "one_voice_conversations": "actor_profiles",
    "one_voice_pending_actions": "one_voice_conversations",
    "drive_picker_sessions": "user_external_connector_connections",
    "connected_documents": "user_external_connector_connections",
    "document_chunks": "connected_documents",
    "drive_collection_sync": "user_external_connector_connections",
    "drive_group_index": "user_external_connector_connections",
    "drive_group_index_state": "user_external_connector_connections",
    "drive_document_extractions": "connected_documents",
    "drive_document_facts": "connected_documents",
    "drive_document_fact_pages": "connected_documents",
    "drive_packet_heads": "user_external_connector_connections",
    "drive_packet_versions": "drive_packet_heads",
    "drive_packet_listings": "drive_packet_heads",
    "drive_native_picker_attempts": "drive_picker_sessions",
    "one_profile_discovery_events": "one_profile_discovery_jobs",
    "one_profile_discovery_feed_outbox": "one_profile_discovery_jobs",
}
_DRIVE_SPECIALIZED_TABLES = {
    "drive_request_payment_orders",  # Deleted by the request-owned payment cleanup.
    "drive_request_bulk_removals",  # Existing owner-only request cleanup before its FK parent.
    "drive_share_requests",
    "drive_share_reviews",
    "drive_share_permission_operations",
    "drive_share_events",
    "drive_share_management_contexts",
    "drive_share_live_sources",
}
_COMMERCE_SPECIALIZED_TABLES = {
    "scope_commerce_stripe_customers",
    "scope_commerce_seller_accounts",
}


def _user_keyed_tables() -> dict[str, str]:
    """Tables a migration creates with a person's key, minus any a migration drops."""
    created: dict[str, str] = {}
    dropped: set[str] = set()
    # Both trees: the personal-agent and BYOC tables that leaked live in `parked/`,
    # which are dev-only today and are precisely the ones erasure kept missing.
    sources = sorted(MIGRATIONS.glob("*.sql")) + sorted((MIGRATIONS / "parked").glob("*.sql"))
    for path in sources:
        text = path.read_text(errors="ignore")
        for match in _CREATE.finditer(text):
            if _USER_KEY.search(match.group(2)):
                created[match.group(1)] = path.name
        dropped.update(match.group(1) for match in _DROP.finditer(text))
    return {name: src for name, src in created.items() if name not in dropped}


@pytest.fixture
def erased_tables(monkeypatch, legacy_account_without_shared_files) -> set[str]:
    """Capture SQL actually executed after the real external-resource guard."""
    service = AccountService()
    conn = MagicMock()
    conn.execute.return_value.first.return_value = None
    conn.execute.return_value.mappings.return_value.first.return_value = None
    monkeypatch.setattr(service, "_table_exists", lambda _conn, _table: True)

    def shared_tables(statement, *_args, **_kwargs):
        if str(statement) in {
            "SELECT to_regclass('public.shared_cipher_envelopes')",
            "SELECT to_regclass('public.shared_cipher_objects')",
            "SELECT to_regclass('public.shared_file_grants')",
        }:
            present = MagicMock()
            present.scalar.return_value = "present"
            return present
        return DEFAULT

    conn.execute.side_effect = shared_tables
    drive_calls = []

    def record_drive_erasure(conn, *, user_id, permanent):
        drive_calls.append((user_id, permanent))
        return DRIVE_ERASE(conn, user_id=user_id, permanent=permanent)

    monkeypatch.setattr(
        drive_sharing_retention, "erase_drive_account_in_transaction", record_drive_erasure
    )
    commerce = MagicMock()
    # Financial journal behavior is proved by the real PostgreSQL erasure and
    # same-transaction rollback acceptance; this fixture inventories the caller.
    monkeypatch.setattr(commerce_bridge, "erase_account_in_transaction", commerce)

    @contextmanager
    def connection():
        yield conn

    monkeypatch.setattr("hushh_mcp.services.account_service.get_db_connection", connection)
    from tests.services.test_account_service_cleanup_tables import _finalize_recorded_cleanup

    result = asyncio.run(_finalize_recorded_cleanup(service, monkeypatch, "synthetic-owner"))
    assert result["success"] is True
    statements = [str(call.args[0]) for call in conn.execute.call_args_list]
    guard = next(
        i for i, sql in enumerate(statements) if "SELECT TRUE FROM pod_migration_jobs" in sql
    )
    first_delete = next(i for i, sql in enumerate(statements) if "DELETE FROM" in sql)
    assert guard < first_delete
    answer_guard = next(i for i, sql in enumerate(statements) if "FOR UPDATE OF o" in sql)
    assert answer_guard < first_delete
    assert any("SELECT wallet_id FROM hashcoin_wallets" in sql for sql in statements)
    assert drive_calls == [("synthetic-owner", True)]
    commerce.assert_called_once_with(conn, user_id="synthetic-owner", permanent=True)

    def deletion_index(table):
        return next(
            i
            for i, sql in enumerate(statements)
            if f"DELETE FROM {table} " in " ".join(sql.split()) + " "
        )

    assert any(
        "UPDATE shared_cipher_objects SET state = 'deleting'" in " ".join(sql.split())
        and "WHERE owner_user_id = :user" in sql
        for sql in statements
    )
    assert deletion_index("ria_pick_legacy_retirements") < deletion_index("ria_profiles")
    assert deletion_index("advisor_investor_relationships") < deletion_index("ria_profiles")
    assert deletion_index("ria_profiles") < deletion_index("actor_profiles")
    return {table for sql in statements for table in re.findall(r"DELETE FROM (\w+)", sql)}


def test_the_migration_scan_finds_a_real_population(erased_tables) -> None:
    """Guard the guard: a broken regex would make this test vacuously pass."""
    tables = _user_keyed_tables()
    assert len(tables) > 80, (
        f"only {len(tables)} user-keyed tables parsed from {MIGRATIONS}; the scan is "
        "broken and this suite would pass while proving nothing"
    )
    assert "personal_agent_registry" in tables
    assert {
        "information_exchange_envelopes",
        "information_exchange_secret_shares",
        "information_exchange_secret_share_audit",
    } <= tables.keys()
    assert erased_tables, "full deletion executed no DELETE statements"


def test_every_retained_table_states_a_reason() -> None:
    """A retained table is a deliberate exception, so it must justify itself in prose."""
    for table, reason in ACCOUNT_ERASURE_RETAINED_TABLES.items():
        assert isinstance(reason, str) and len(reason.strip()) > 20, (
            f"{table} survives deletion with no stated reason. A retained table is a "
            "promise not kept unless it says why."
        )


def test_paid_answer_erasure_refuses_before_removing_content_or_payment_records() -> None:
    conn = MagicMock()
    conn.execute.return_value.scalar.return_value = True
    conn.execute.return_value.first.return_value = {"request_id": "opaque-request"}
    with pytest.raises(RuntimeError, match="ANSWER_PAYMENT_RECONCILIATION_REQUIRED"):
        erase_unpaid_answer_content(conn, user_id="synthetic-owner")
    assert all("DELETE FROM" not in str(call.args[0]) for call in conn.execute.call_args_list)


def test_retained_tables_are_never_also_erased(erased_tables) -> None:
    """The two registries must not disagree about the same table."""
    overlap = erased_tables & set(ACCOUNT_ERASURE_RETAINED_TABLES)
    assert not overlap, f"tables both erased and declared retained: {sorted(overlap)}"


def test_no_user_keyed_table_is_silently_left_behind(erased_tables) -> None:
    """Every table has an executed delete, checked cascade, or specialized path."""
    tables = _user_keyed_tables()
    helper_source = inspect.getsource(DRIVE_ERASE)
    assert "r.recipient_user_id=:user" in helper_source
    for table in _DRIVE_SPECIALIZED_TABLES:
        assert re.search(rf"DELETE FROM {table}\b", helper_source)
    commerce_module = inspect.getmodule(ScopeCommerceService.erase_account)
    assert commerce_module is not None
    commerce_source = inspect.getsource(commerce_module)
    for table in _COMMERCE_SPECIALIZED_TABLES:
        assert re.search(rf"DELETE FROM {table}\b", commerce_source)
    for table, parent in _CASCADE_PARENT.items():
        assert parent in erased_tables or parent in _CASCADE_PARENT
        assert table in tables
        source = (MIGRATIONS / tables[table]).read_text(errors="ignore")
        body = next(match.group(2) for match in _CREATE.finditer(source) if match.group(1) == table)
        assert re.search(
            rf'REFERENCES\s+(?:"?public"?\s*\.\s*)?"?{parent}"?\s*\([^)]*\)\s+ON DELETE CASCADE',
            body,
            re.I,
        ), f"{table} has no checked cascade to {parent}"
    standby = "personal_agent_standby_placements"
    assert "personal_agent_registry" in erased_tables
    source = (MIGRATIONS / "parked" / tables[standby]).read_text()
    assert re.search(
        r"user_id TEXT PRIMARY KEY\s+REFERENCES public\.personal_agent_registry\(user_id\) ON DELETE RESTRICT",
        source,
        re.I,
    )
    unaccounted = sorted(
        set(tables)
        - erased_tables
        - {standby, "shared_cipher_objects"}
        - set(_CASCADE_PARENT)
        - _DRIVE_SPECIALIZED_TABLES
        - _COMMERCE_SPECIALIZED_TABLES
        - set(ACCOUNT_ERASURE_RETAINED_TABLES)
    )
    assert not unaccounted, (
        "these tables carry a person's key but no erasure path or stated retention "
        "exception was established:\n  "
        + "\n  ".join(f"{t}  (created in {tables[t]})" for t in unaccounted)
        + "\n\nProve a direct delete, a schema-backed cascade, a specialized cleanup "
        "path, or a justified retained-table contract."
    )
