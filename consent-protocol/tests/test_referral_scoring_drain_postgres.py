"""A scheduler publication reaches the real Matrix reader without a One UI read."""

from __future__ import annotations

import hashlib
import os
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, call
from uuid import uuid4

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, text
from sqlalchemy.engine import make_url

from api.routes import referral_scoring_drain as routes
from hushh_mcp.services import one_referral_period_service as periods
from tests import test_one_referral_lifecycle_postgres as lifecycle

pytestmark = pytest.mark.db


@pytest.fixture
def publication_database(monkeypatch):
    """Reuse canonical referral fixtures in a disposable database's public schema.

    The reviewed Matrix reader deliberately pins public. The separate database
    lets this test use that exact reader without changing its SQL or touching
    another test's schemas, roles or shared source tables.
    """
    url = os.getenv("REFERRAL_TEST_DATABASE_URL") or os.getenv("ONE_COMMAND_TEST_DATABASE_URL")
    if not url:
        pytest.skip("A disposable PostgreSQL URL is required")
    database = "referral_publication_" + uuid4().hex
    admin = create_engine(url, isolation_level="AUTOCOMMIT")
    fixture = None
    with admin.connect() as connection:
        connection.exec_driver_sql(f'CREATE DATABASE "{database}"')
    try:
        target_url = make_url(url).set(database=database)
        monkeypatch.setenv(
            "REFERRAL_TEST_DATABASE_URL", target_url.render_as_string(hide_password=False)
        )
        canonical_create_engine = lifecycle.create_engine

        def public_schema_engine(url, **kwargs):
            options = dict(kwargs.get("connect_args") or {})
            options.pop("options", None)
            return canonical_create_engine(url, **(kwargs | {"connect_args": options}))

        monkeypatch.setattr(lifecycle, "create_engine", public_schema_engine)
        fixture = lifecycle.db.__wrapped__(monkeypatch)
        yield next(fixture)
    finally:
        try:
            if fixture is not None:
                fixture.close()
        finally:
            with admin.connect() as connection:
                connection.exec_driver_sql(f'DROP DATABASE "{database}"')
            admin.dispose()


def test_source_completion_reaches_matrix_through_drain_despite_recovery_budget(
    publication_database, monkeypatch
):
    db = publication_database
    lifecycle._actor(db, "owner")
    migration = (
        Path(__file__).resolve().parents[1]
        / "db/migrations/483_one_matrix_referral_period_reader.sql"
    ).read_text(encoding="utf-8")
    payload = migration.split(
        "-- BEGIN EXACT MATRIX SOURCE (UTF-8 LF; hash covers only the bytes between markers)\n", 1
    )[1].split("-- END EXACT MATRIX SOURCE\n", 1)[0]
    assert hashlib.sha256(payload.encode()).hexdigest() == (
        "b7fe862e87f8998b95259124e765ed5d53ce1bbddcfba79e03a74e4136dc30a9"
    )
    with db.begin() as connection:
        connection.connection.cursor().execute(payload)
        periods.activate_period(
            connection,
            period_id="autonomous-publication",
            environment="uat",
            deployment_sha="a" * 40,
            coverage_scope="verified_sources",
        )

    def matrix_snapshot():
        with db.connect() as connection:
            return connection.execute(
                text("SELECT metrics_dashboard.referral_rankings()")
            ).scalar_one()

    lifecycle._sent_mail(db, "owner", "provider-confirmed-send")
    with db.connect() as connection:
        assert (
            connection.execute(text("SELECT SUM(points) FROM one_referral_visible_scores")).scalar()
            == 10
        )
    # No One dashboard/leaderboard endpoint is opened to advance publication.
    assert matrix_snapshot()["entries"] == []
    monkeypatch.setenv("ENVIRONMENT", "uat")
    monkeypatch.setenv("REFERRAL_SCORING_DRAIN_ENABLED", "true")
    monkeypatch.setenv("REFERRAL_SCORING_DRAIN_SCHEDULER_PROJECT_ID", "hushh-pda-uat")
    monkeypatch.setenv(
        "REFERRAL_SCORING_DRAIN_SCHEDULER_SERVICE_ACCOUNT_EMAIL",
        "referral-scoring-sched@hushh-pda-uat.iam.gserviceaccount.com",
    )
    monkeypatch.setenv("REFERRAL_SCORING_DRAIN_SCHEDULER_AUDIENCE", "https://api.uat.hushh.ai")
    monkeypatch.setattr(
        routes,
        "_verify_referral_scoring_drain_oidc_token",
        lambda *_: {
            "email": "referral-scoring-sched@hushh-pda-uat.iam.gserviceaccount.com",
            "email_verified": True,
            "iss": "https://accounts.google.com",
            "aud": "https://api.uat.hushh.ai",
        },
    )
    elapsed = [0.0]
    monkeypatch.setattr(routes, "time", SimpleNamespace(monotonic=lambda: elapsed[0]))

    def backlog_consumes_budget(_limit, deadline):
        elapsed[0] = deadline

    monkeypatch.setattr(routes, "reconcile_pending_activity", backlog_consumes_budget)
    claim = Mock(return_value=[])
    monkeypatch.setattr(routes, "claim_due_scoring_jobs", claim)
    reserved_publication = Mock()
    monkeypatch.setattr(routes, "publish_dashboard_state", reserved_publication)
    app = FastAPI()
    app.include_router(routes.router)
    with TestClient(app) as client:
        for attempt in range(2):
            response = client.post(
                "/api/internal/referral-scoring/drain",
                headers={"Authorization": "Bearer scheduler-test-token"},
            )
            assert response.status_code == 200
            published = matrix_snapshot()
            assert [entry["points"] for entry in published["entries"]] == [10]
            if attempt == 0:
                snapshot_id = published["snapshotId"]
                lifecycle._sent_mail(db, "owner", "provider-confirmed-send")
            else:
                assert published["snapshotId"] == snapshot_id
    # The Main drain contract reserves time for final publication even when
    # recovery exhausts the optional work budget. Early real publication above
    # must still reach Matrix without relying on this reserved publisher.
    assert reserved_publication.call_args_list == [call(), call()]
    claim.assert_not_called()
    with db.connect() as connection:
        assert (
            connection.execute(text("SELECT COUNT(*) FROM one_referral_activity_receipts")).scalar()
            == 1
        )
        assert (
            connection.execute(
                text("SELECT COUNT(*) FROM one_referral_leaderboard_snapshots")
            ).scalar()
            == 2
        )
