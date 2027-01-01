"""Issued work must settle once under overlapping drains and lost Stripe replies."""

# ruff: noqa: F811 -- imported PostgreSQL fixtures

import asyncio
import json
import subprocess
from string import Template
from threading import Barrier
from types import SimpleNamespace
from urllib.parse import parse_qs, urlsplit

import pytest
import stripe
import yaml
from sqlalchemy import event, text

from db import db_client
from hushh_mcp.services.drive_request_owner_payout_service import DriveRequestOwnerPayoutService
from hushh_mcp.services.drive_request_owner_payout_worker import DriveRequestOwnerPayoutWorker
from hushh_mcp.services.drive_request_payment_refund_worker import DriveRequestPaymentRefundWorker
from hushh_mcp.services.drive_request_payment_service import DriveRequestPaymentService
from hushh_mcp.services.drive_work_drain import DriveWorkDrain
from tests._deploy_contract import BACKEND_CLOUDBUILD, backend_deploy_script
from tests.drive_postgres_test_support import MIGRATIONS, apply_drive_fixture_migration
from tests.services.test_drive_request_bulk_postgres import (  # noqa: F401
    connector_postgres_url,
    documents,
    drive,
    drive_connect,
    lifecycle,
    request_bulk,
    sharing,
)
from tests.services.test_drive_request_payment import (
    _assert_settled_once,
    _grant,
    _paid_owner_batch,
    _settlement_provider,
)


@pytest.fixture
def issued_db(sharing, monkeypatch):
    engine = sharing.db.engine
    monkeypatch.setattr(db_client, "_db_client", db_client.DatabaseClient(engine))
    monkeypatch.setenv("ENVIRONMENT", "test")
    monkeypatch.setenv("STRIPE_SECRET_KEY", "sk_test_local_only_synthetic")
    monkeypatch.setenv("STRIPE_WEBHOOK_SECRET", "whsec_payment_test_secret")
    monkeypatch.setenv("HUSSH_SITE_ORIGIN", "https://test.invalid")
    monkeypatch.setenv("STRIPE_CONNECT_SECRET_KEY", "unconfigured")
    # The sharing fixture has a checkout-only projection. Install the packet
    # tables in its disposable schema so the real worker can run in every sweep.
    with engine.connect() as conn:
        conn.exec_driver_sql("DROP TABLE pkm_packet_orders")
        for name in (
            "278_pkm_packet_orders.sql",
            "279_pkm_credits.sql",
            "280_pkm_owner_payouts.sql",
        ):
            sql = (MIGRATIONS / name).read_text().replace("public.", "")
            conn.exec_driver_sql(sql, execution_options={"no_parameters": True})
        apply_drive_fixture_migration(conn, "298_stripe_mode_isolation.sql")
        conn.commit()
    return engine


@pytest.mark.asyncio
async def test_packet_orders_recover_lost_stripe_replies(issued_db, monkeypatch):
    with issued_db.begin() as conn:
        refund, payout = conn.exec_driver_sql("""
            INSERT INTO pkm_packet_orders
              (buyer_user_id,owner_user_id,packet_id,listing_id,packet_title,amount_cents,
               platform_fee_cents,status,owner_earning_status,stripe_mode,stripe_payment_intent_id)
            VALUES ('buyer','owner',gen_random_uuid(),'a','a',500,0,'refund_pending','none','test','pi_refund'),
                   ('buyer','owner',gen_random_uuid(),'b','b',700,50,'paid','due','test','pi_paid')
            RETURNING id""").scalars()
        conn.exec_driver_sql("""
            INSERT INTO stripe_owner_payout_accounts
              (user_id,stripe_mode,stripe_account_id,details_submitted,payouts_enabled,account_ready)
            VALUES ('owner','test','acct_test_owner',true,true,true);
            INSERT INTO pkm_credit_subscription_cancellations(stripe_subscription_id)
            VALUES ('sub_deleted')""")

    expected = [
        ("post", "/v1/refunds", f"pkm-packet-refund:{refund}"),
        ("post", "/v1/transfers", f"pkm-packet-transfer:{payout}"),
        ("delete", "/v1/subscriptions/sub_deleted", None),
    ]
    attempts = []
    committed = {}
    account = _settlement_provider(str(payout)).Account.retrieve.return_value

    def request(method, url, headers, post_data, **kwargs):
        path = urlsplit(url).path
        if path == "/v1/accounts/acct_test_owner":
            return json.dumps(account), 200, {}
        if path == "/v1/payment_intents/pi_paid":
            return '{"id":"pi_paid","latest_charge":"ch_paid"}', 200, {}
        action = (method.lower(), path, headers.get("Idempotency-Key"))
        attempts.append(action)
        payload = parse_qs(post_data or "")
        if action not in committed:
            committed[action] = payload
            raise TimeoutError
        assert committed[action] == payload
        if method.lower() == "delete":
            return '{"error":{"type":"invalid_request_error","message":"gone"}}', 404, {}
        return json.dumps({"id": "re_once" if path == "/v1/refunds" else "tr_once"}), 200, {}

    monkeypatch.setattr(
        stripe, "default_http_client", SimpleNamespace(name="offline", request_with_retries=request)
    )
    for count, calls in ((0, 1), (1, 2), (0, 2)):
        result = (await DriveWorkDrain().run(stage="issued"))["workers"]["packet_orders"]
        assert [result[k] for k in ("refunded", "transferred", "cancelled")] == [count] * 3
        assert sorted(attempts) == sorted(expected * calls)
    refunded, transferred, _ = (committed[action] for action in expected)
    assert refunded["payment_intent"] == ["pi_refund"]
    assert transferred["amount"] == ["650"]
    assert transferred["source_transaction"] == ["ch_paid"]
    assert transferred["destination"] == ["acct_test_owner"]
    with issued_db.connect() as conn:
        assert conn.exec_driver_sql("""
            SELECT status,owner_earning_status,stripe_refund_id,stripe_transfer_id
            FROM pkm_packet_orders ORDER BY amount_cents""").all() == [
            ("refunded", "none", "re_once", None),
            ("paid", "transferred", None, "tr_once"),
        ]
        assert (
            conn.exec_driver_sql(
                "SELECT count(*) FROM pkm_credit_subscription_cancellations"
            ).scalar_one()
            == 0
        )


@pytest.mark.asyncio
@pytest.mark.parametrize("lost_reply", [False, True])
async def test_overlapping_issued_claims(issued_db, request_bulk, sharing, lost_reply):
    request_id, batch = await _paid_owner_batch(request_bulk, sharing, matches=3, approved=3)
    await _grant(request_bulk, batch, [1, 2])
    await _grant(request_bulk, batch, [3], state="failed")
    provider = _settlement_provider(request_id)
    if lost_reply:
        for resource in (provider.Refund, provider.Transfer):

            def lose_reply(resource=resource, create=resource.create.side_effect, **kwargs):
                resource.list.return_value["data"].append(create(**kwargs))
                raise TimeoutError

            resource.create.side_effect = lose_reply

    async def run():
        drain = DriveWorkDrain(
            refund_worker=DriveRequestPaymentRefundWorker(
                DriveRequestPaymentService(db=sharing.db, stripe_api=provider)
            ),
            owner_payout_worker=DriveRequestOwnerPayoutWorker(
                DriveRequestOwnerPayoutService(db=sharing.db, stripe_api=provider)
            ),
        )
        return (await drain.run(stage="issued"))["workers"]

    async def race(scan):
        # Both sessions must select the same candidate before either locks it.
        barrier = Barrier(2, timeout=5)
        matched = []

        def overlap(conn, cursor, statement, params, context, many):
            if scan in statement and cursor.rowcount:
                matched.append(barrier.wait())

        event.listen(issued_db, "after_cursor_execute", overlap)
        try:
            pair = await asyncio.gather(run(), run())
        finally:
            event.remove(issued_db, "after_cursor_execute", overlap)
        assert sorted(matched) == [0, 1]
        return pair

    for worker, scan, success, table in (
        ("refunds", "ORDER BY o.paid_at LIMIT", "succeeded", "drive_request_payment_refunds"),
        (
            "owner_payouts",
            "ORDER BY next_check_at,request_id LIMIT",
            "transferred",
            "drive_request_owner_payouts",
        ),
    ):
        pair = await race(scan)
        assert sum(result[worker]["claimed"] for result in pair) == 1
        assert sum(result[worker]["unknown" if lost_reply else success] for result in pair) == 1
        if lost_reply:
            with issued_db.begin() as conn:
                conn.execute(
                    text(f"UPDATE {table} SET next_check_at=now() WHERE request_id=:id"),
                    {"id": request_id},
                )
            assert (await run())[worker][success] == 1

    await run()
    _assert_settled_once(
        sharing, request_id, provider, expected=3, confirmed=2, refund=333, method="stripe_transfer"
    )


def test_deploy_refuses_conflicting_issued_modes():
    config = yaml.safe_load(BACKEND_CLOUDBUILD.read_text())
    step = next(step for step in config["steps"] if step.get("id") == "deploy-backend")
    bindings = dict(entry.split("=", 1) for entry in step["env"])
    script = backend_deploy_script()
    guard = script[
        script.index('_PKM_ANSWER_REQUESTS_ENABLED=""') : script.index("# Every added control")
    ]
    guard += '\nprintf "%s" "$_DRIVE_ISSUED_MAINTENANCE_ENABLED"'
    for ordinary, worker, removals, tag, expected in (
        ("true", "false", "false", "", "DRIVE_WORK_DRAIN_ENABLED"),
        ("false", "true", "false", "", "DRIVE_WORKER_MODE"),
        ("false", "false", "true", "", "DRIVE_WORKER_REMOVALS_ONLY"),
        ("false", "false", "false", "stage", "false"),
        ("false", "false", "false", "staging-test", "false"),
        ("false", "false", "false", "", "true"),
    ):
        settings = dict(
            config["substitutions"],
            _DRIVE_WORK_DRAIN_ENABLED=ordinary,
            _DRIVE_ISSUED_MAINTENANCE_ENABLED="true",
            _DRIVE_WORK_DRAIN_SCHEDULER_PROJECT_ID="project",
            _DRIVE_WORK_DRAIN_SCHEDULER_SERVICE_ACCOUNT_EMAIL="scheduler@example.invalid",
            _DRIVE_WORK_DRAIN_SCHEDULER_AUDIENCE="https://test.invalid",
        )
        env = {
            key: Template(bindings[key]).substitute(settings)
            for key in ("_DRIVE_WORK_DRAIN_SETTINGS", "_DRIVE_ISSUED_MAINTENANCE_ENABLED")
        }
        result = subprocess.run(  # noqa: S603
            ["bash", "-eu", "-c", guard],
            env={
                **env,
                "DRIVE_WORKER_MODE": worker,
                "DRIVE_WORKER_REMOVALS_ONLY": removals,
                "_CLOUD_RUN_TAG": tag,
                "_BACKEND_SERVICE": "consent-protocol",
                "_DEPLOY_ENV": "production",
            },
            text=True,
            capture_output=True,
            check=False,
        )
        if expected in {"true", "false"}:
            assert result.returncode == 0, result.stderr
            assert result.stdout == expected
        else:
            assert result.returncode == 1
            assert "DRIVE_ISSUED_MAINTENANCE_ENABLED" in result.stderr
            assert expected in result.stderr
