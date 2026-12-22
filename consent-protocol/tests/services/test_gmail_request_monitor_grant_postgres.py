"""Real grant rotation and stale-work checks on an isolated test PostgreSQL cluster."""

import uuid
from pathlib import Path
from unittest.mock import AsyncMock

import asyncpg
import pytest

from hushh_mcp.services import gmail_personal_information_request_service as monitor
from tests.services.test_external_connector_lifecycle_postgres import (
    connector_postgres_url as connector_postgres_url,
)

MIGRATIONS = Path(__file__).resolve().parents[2] / "db" / "migrations"


@pytest.mark.asyncio
async def test_replacing_mailbox_invalidates_the_entire_monitor(
    connector_postgres_url, monkeypatch
):
    url = connector_postgres_url
    async with asyncpg.create_pool(
        host=url.host or url.query.get("host"),
        port=int(url.port or url.query["port"]),
        user=url.username,
        password=url.password,
        database=url.database,
        min_size=1,
        max_size=3,
    ) as pool:
        async with pool.acquire() as conn:
            await conn.execute("""
                CREATE TABLE vault_keys(user_id text PRIMARY KEY);
                INSERT INTO vault_keys VALUES ('owner'), ('legacy'), ('uncertain');
                CREATE TABLE kai_gmail_connections(
                    user_id text PRIMARY KEY, google_sub text, status text DEFAULT 'connected',
                    revoked bool DEFAULT false, connected_at timestamptz DEFAULT now(),
                    token_updated_at timestamptz DEFAULT now(),
                    scope_csv text DEFAULT 'https://www.googleapis.com/auth/gmail.readonly'
                );
                CREATE TABLE google_calendar_additional_accounts(
                    provider_subject text, status text, revoked_at timestamptz);
            """)
            for number in (192, 193, 194, 195, 220, 237, 238, 442):
                sql = next(MIGRATIONS.glob(f"{number}_*.sql")).read_text()
                await conn.execute(
                    sql.replace("SELECT install_account_deletion_write_guards();", "")
                )
            await conn.execute("""
                INSERT INTO kai_gmail_connections(user_id, google_sub)
                VALUES ('owner','A'), ('legacy','X'), ('uncertain','Y');
                INSERT INTO gmail_personal_information_request_preferences
                  (user_id,monitoring_enabled,monitoring_enabled_at,monitoring_generation)
                VALUES ('legacy',true,now(),1), ('uncertain',true,now() - interval '1 hour',1);
            """)
            await conn.execute("""
                INSERT INTO gmail_personal_information_requests
                  (workflow_id,user_id,status,gmail_message_id,gmail_thread_id,source_hmac,classification_confidence)
                SELECT gen_random_uuid(),'uncertain',state,state,'thread',repeat('c',64),0.95
                FROM unnest(ARRAY['detected','sent','ignored']) state;
            """)
            activity_query = """
                SELECT workflow_id,status,updated_at FROM gmail_personal_information_requests
                WHERE user_id='uncertain' AND status IN ('sent','ignored') ORDER BY status
            """
            terminal = await conn.fetch(activity_query)
            migration = next(MIGRATIONS.glob("497_*.sql")).read_text()
            await conn.execute(migration)
            monkeypatch.setattr(monitor, "get_pool", AsyncMock(return_value=pool))
            gmail = AsyncMock()
            gmail.verify_personal_monitor_subject.return_value = "A"
            gmail.capture_personal_inbox_monitor_history_id.return_value = "history-A"
            service = monitor.PersonalGmailInformationRequestService(gmail_service=gmail)
            assert (await service.get_preference(user_id="legacy"))["monitoring_enabled"]
            assert not (await service.get_preference(user_id="uncertain"))["monitoring_enabled"]
            assert len(terminal) == 2 and await conn.fetch(activity_query) == terminal
            assert (
                await conn.fetchval("""
                SELECT status FROM gmail_personal_information_requests
                WHERE user_id='uncertain' AND gmail_message_id='detected' AND monitor_retired
            """)
                == "blocked"
            )
            for view in ("active", "activity"):
                assert (await service.list_workflows(user_id="uncertain", view=view))[
                    "total_count"
                ] == 0
            epoch = (
                "SELECT followup_read_generation FROM kai_gmail_connections WHERE user_id='owner'"
            )
            grant = str(await conn.fetchval(epoch))
            await service.set_preference(
                user_id="owner", enabled=True, mailbox_grant_revision=grant
            )
            before = await service._monitor_state(user_id="owner")
            assert before["monitor_history_id"] == "history-A"
            await conn.execute("""
                INSERT INTO gmail_personal_information_request_scan_states
                  (user_id,gmail_message_id,source_hmac) VALUES ('owner','msg', repeat('a',64));
                INSERT INTO gmail_personal_information_requests
                  (workflow_id,user_id,status,gmail_message_id,gmail_thread_id,source_hmac,classification_confidence)
                VALUES (gen_random_uuid(),'owner','detected','msg','thread',repeat('b',64),0.95);
                UPDATE kai_gmail_connections SET token_updated_at=now() WHERE user_id='owner';
            """)
            await conn.execute(migration)
            assert await service._monitor_state(user_id="owner") == before
            listed = await service.list_workflows(user_id="owner")
            assert listed["total_count"] == 1
            old_id = listed["workflows"][0]["workflow_id"]
            await conn.execute("""
                UPDATE kai_gmail_connections SET status='disconnected', revoked=true WHERE user_id='owner';
                UPDATE kai_gmail_connections SET status='connected', revoked=false,google_sub='B' WHERE user_id='owner';
            """)
            assert not (await service.get_preference(user_id="owner"))["monitoring_enabled"]
            assert (await service.list_workflows(user_id="owner"))["total_count"] == 0
            assert not await conn.fetchval(
                "SELECT count(*) FROM gmail_personal_information_request_scan_states"
            )
            assert not await conn.fetchval(
                "SELECT monitor_history_id FROM gmail_personal_information_request_preferences WHERE user_id='owner'"
            )
            assert not any(
                r["user_id"] == "owner" for r in await service._claim_enabled_users(max_users=10)
            )
            with pytest.raises(monitor.PersonalGmailInformationRequestError):
                await service.set_preference(
                    user_id="owner", enabled=True, mailbox_grant_revision=grant
                )
            gmail.verify_personal_monitor_subject.return_value = "B"
            gmail.capture_personal_inbox_monitor_history_id.return_value = "history-B"
            await service.set_preference(
                user_id="owner",
                enabled=True,
                mailbox_grant_revision=str(await conn.fetchval(epoch)),
            )
            assert not await service._record_scan_state(
                user_id="owner",
                gmail_message_id="msg",
                source_hmac="a" * 64,
                expected_generation=before["monitoring_generation"],
            )
            assert (await service._monitor_state(user_id="owner"))[
                "monitor_history_id"
            ] == "history-B"
            assert not await service.is_open_workflow(user_id="owner", workflow_id=old_id)
            assert (await service.list_workflows(user_id="owner", view="activity"))[
                "total_count"
            ] == 0
            monkeypatch.setattr(monitor.GmailReceiptsService, "_require_hub_content", AsyncMock())
            monkeypatch.setattr(
                service,
                "_classify",
                AsyncMock(
                    return_value=monitor._Classification(True, 0.95, ("Name",), ("identity",))
                ),
            )
            monkeypatch.setattr(service, "_candidate_scopes", AsyncMock(return_value=[]))
            monkeypatch.setattr(monitor, "_source_fingerprint", lambda _: "d" * 64)

            async def record():
                return await service._classify_and_record(
                    user_id="owner",
                    message={"id": "msg", "threadId": "thread-B"},
                    expected_generation=(await service._monitor_state(user_id="owner"))[
                        "monitoring_generation"
                    ],
                )

            new_id = await record()
            assert new_id and new_id != old_id and await record() is None
            assert await service.is_open_workflow(user_id="owner", workflow_id=new_id)
            await conn.execute(
                "UPDATE kai_gmail_connections SET followup_read_generation=$1 WHERE user_id='owner'",
                uuid.uuid4(),
            )
            assert not (await service.get_preference(user_id="owner"))["monitoring_enabled"]
            await conn.execute("DELETE FROM kai_gmail_connections WHERE user_id='legacy'")
            assert not (await service.get_preference(user_id="legacy"))["monitoring_enabled"]
            await service.set_preference(
                user_id="owner",
                enabled=True,
                mailbox_grant_revision=str(await conn.fetchval(epoch)),
            )
            assert await record()
            await conn.execute(next((MIGRATIONS / "rollback").glob("497_*.sql")).read_text())
            assert await conn.fetch(activity_query) == terminal
            assert not await conn.fetchval(
                "SELECT EXISTS(SELECT FROM gmail_personal_information_requests WHERE status='detected')"
            )
            assert not await conn.fetchval(
                "SELECT bool_or(monitoring_enabled) FROM gmail_personal_information_request_preferences"
            )
            await conn.execute(migration)
            assert await conn.fetch(activity_query) == terminal
            assert (await service.list_workflows(user_id="uncertain", view="activity"))[
                "total_count"
            ] == 0
