"""The existing UAT operator can activate only an exact, fully serving candidate."""

# ruff: noqa: F811 -- imported isolated PostgreSQL fixture

import importlib.util
import json
import sys
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from sqlalchemy import text

from tests.test_one_matrix_referral_period_reader_postgres import (
    _install,
    matrix_db,  # noqa: F401
)

ROOT = Path(__file__).resolve().parents[2]
OPS = ROOT / "scripts/ops"
SHA = "a" * 40


def _runtime(operator):
    return {
        "environment": "uat",
        "cloudsql_instance_connection_name": f"{operator.PROJECT}:{operator.REGION}:hushh-uat-pg",
        "referral_scoring_drain_enabled": True,
        "referral_scoring_drain_scheduler_audience": operator.ORIGIN,
        "referral_scoring_drain_scheduler_project_id": operator.PROJECT,
        "referral_scoring_drain_scheduler_service_account_email": operator.ACCOUNT,
    }


def _job(operator):
    return {
        "name": f"projects/{operator.PROJECT}/locations/{operator.REGION}/jobs/{operator.JOB}",
        "state": "ENABLED",
        "timeZone": "Etc/UTC",
        "schedule": "*/15 * * * *",
        "attemptDeadline": "120s",
        "retryConfig": {"retryCount": 3},
        "httpTarget": {
            "uri": f"{operator.ORIGIN}/api/internal/referral-scoring/drain",
            "httpMethod": "POST",
            "oidcToken": {"serviceAccountEmail": operator.ACCOUNT, "audience": operator.ORIGIN},
        },
    }


@pytest.fixture
def operator(monkeypatch):
    monkeypatch.syspath_prepend(str(OPS))
    spec = importlib.util.spec_from_file_location(
        "referral_uat_operator_test", OPS / "configure_referral_uat.py"
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)

    cloud_calls = []
    job = _job(module)

    def cloud(*args, **kwargs):
        cloud_calls.append(args)
        if args == (
            "scheduler",
            "jobs",
            "describe",
            module.JOB,
            f"--location={module.REGION}",
            "--format=json",
        ):
            return SimpleNamespace(stdout=json.dumps(job))
        assert args == (
            "scheduler",
            "jobs",
            "update",
            "http",
            module.JOB,
            f"--location={module.REGION}",
            f"--schedule={module.SCORING_PERIOD_SCHEDULE}",
            "--quiet",
        ), "No other cloud mutation, IAM, credentials or job creation is allowed"
        job["schedule"] = module.SCORING_PERIOD_SCHEDULE
        return SimpleNamespace(stdout="")

    monkeypatch.setattr(module, "_cloud", cloud)
    module.test_cloud_calls = cloud_calls
    module.test_job = job
    monkeypatch.setattr(
        module,
        "serving_revision",
        lambda service="consent-protocol": {
            "metadata": {"name": service + "-ready", "labels": {"deploy-sha": SHA}},
            "status": {"conditions": [{"type": "Ready", "status": "True"}]},
            "spec": {
                "containers": [
                    {"env": [{"name": module.SECRET, "value": json.dumps(_runtime(module))}]}
                ]
            },
        },
    )

    def committed(args, **kwargs):
        relative = args[2].split(":", 1)[1]
        return SimpleNamespace(returncode=0, stdout=(ROOT / relative).read_bytes())

    monkeypatch.setattr(module.subprocess, "run", committed)
    return module


@pytest.mark.parametrize("process_token", [True, False, "empty"])
def test_connector_reuses_verified_process_token_without_cli_identity_lookup(
    operator, monkeypatch, process_token
):
    token = "caller-adc-test-token-only"
    if process_token:
        monkeypatch.setenv("CLOUDSDK_AUTH_ACCESS_TOKEN", token if process_token is True else "")
    else:
        monkeypatch.delenv("CLOUDSDK_AUTH_ACCESS_TOKEN", raising=False)
    cloud_calls = []

    def cloud(*args):
        cloud_calls.append(args)
        assert not process_token, "Verified process token must bypass CLI token lookup"
        assert args == ("auth", "print-access-token")
        return SimpleNamespace(stdout=token)

    raw = SimpleNamespace(rollback=Mock(), close=Mock())
    observed = []

    @contextmanager
    def connector(*, credentials, refresh_strategy):
        observed.append(credentials.token)
        assert refresh_strategy == "LAZY"

        def connect(instance, driver, **kwargs):
            assert instance == "hushh-pda-uat:us-central1:hushh-uat-pg"
            assert driver == "pg8000"
            return raw

        yield SimpleNamespace(connect=connect)

    monkeypatch.setattr(operator, "_cloud", cloud)
    monkeypatch.setitem(
        sys.modules, "google.cloud.sql.connector", SimpleNamespace(Connector=connector)
    )
    monkeypatch.setitem(
        sys.modules,
        "google.oauth2.credentials",
        SimpleNamespace(Credentials=lambda *, token: SimpleNamespace(token=token)),
    )
    revision = {
        "spec": {
            "containers": [
                {
                    "env": [
                        {
                            "name": operator.SECRET,
                            "value": json.dumps(
                                {
                                    "environment": "uat",
                                    "cloudsql_instance_connection_name": "hushh-pda-uat:us-central1:hushh-uat-pg",
                                }
                            ),
                        },
                        {"name": "DB_USER", "value": "test-only-user"},
                        {"name": "DB_PASSWORD", "value": "test-only-password"},
                    ]
                }
            ]
        }
    }
    if process_token == "empty":
        with pytest.raises(RuntimeError, match="nonempty caller access token"):
            with operator.uat_database(revision):
                pytest.fail("Empty verified token must fail before connecting")
        assert observed == []
        assert cloud_calls == []
        return
    with operator.uat_database(revision) as connection:
        assert connection is raw
    assert observed == [token]
    assert cloud_calls == ([] if process_token else [("auth", "print-access-token")])
    raw.rollback.assert_called_once()
    raw.close.assert_called_once()


@pytest.mark.parametrize(
    "sha,period", [(None, "pilot"), ("bad", "pilot"), (SHA, ""), (SHA, "a b"), (SHA, "x" * 81)]
)
def test_invalid_identity_fails_before_cloud_or_database(operator, sha, period):
    with pytest.raises(ValueError):
        operator.configure_scoring_period(apply=True, source_sha=sha, period_id=period)


@pytest.mark.parametrize(
    "service,damage",
    [("consent-protocol", "sha"), ("hushh-webapp", "sha"), ("hushh-webapp", "ready")],
)
def test_both_serving_revisions_must_be_ready_at_exact_sha(operator, monkeypatch, service, damage):
    original = operator.serving_revision

    def revision(name="consent-protocol"):
        result = original(name)
        if name == service:
            if damage == "sha":
                result["metadata"]["labels"]["deploy-sha"] = "b" * 40
            else:
                result["status"]["conditions"][0]["status"] = "False"
        return result

    monkeypatch.setattr(operator, "serving_revision", revision)
    with pytest.raises(RuntimeError, match="Both serving UAT revisions"):
        operator.configure_scoring_period(apply=True, source_sha=SHA, period_id="pilot")


def test_uncommitted_operator_code_cannot_activate(operator, monkeypatch):
    monkeypatch.setattr(
        operator.subprocess,
        "run",
        lambda *args, **kwargs: SimpleNamespace(returncode=0, stdout=b"different"),
    )
    with pytest.raises(RuntimeError, match="source must match"):
        operator.configure_scoring_period(apply=True, source_sha=SHA, period_id="pilot")


@pytest.mark.parametrize(
    "damage", ["target", "oidc", "state", "name", "timezone", "missing_permission"]
)
def test_scoring_refuses_invalid_existing_job_without_database_or_cloud_writes(
    operator, monkeypatch, damage
):
    if damage == "target":
        operator.test_job["httpTarget"]["uri"] = "https://example.invalid/drain"
    elif damage == "oidc":
        operator.test_job["httpTarget"]["oidcToken"]["serviceAccountEmail"] = (
            "other@example.invalid"
        )
    elif damage == "state":
        operator.test_job["state"] = "PAUSED"
    elif damage == "name":
        operator.test_job["name"] = "projects/other/locations/us-central1/jobs/other"
    elif damage == "timezone":
        operator.test_job["timeZone"] = "America/Los_Angeles"
    else:
        monkeypatch.setattr(operator, "_cloud", Mock(side_effect=RuntimeError("permission denied")))
    database = Mock(side_effect=AssertionError("Invalid job must not open the database"))
    monkeypatch.setattr(operator, "uat_database", database)
    with pytest.raises(RuntimeError, match="operation failed:"):
        operator.configure_scoring_period(apply=True, source_sha=SHA, period_id="pilot")
    database.assert_not_called()
    assert all(call[:3] == ("scheduler", "jobs", "describe") for call in operator.test_cloud_calls)


@pytest.mark.parametrize(
    "setting,bad",
    [
        ("referral_scoring_drain_enabled", False),
        ("referral_scoring_drain_enabled", 1),
        ("referral_scoring_drain_scheduler_audience", "https://example.invalid"),
        ("referral_scoring_drain_scheduler_project_id", "hushh-pda-dev"),
        ("referral_scoring_drain_scheduler_service_account_email", "other@example.invalid"),
        ("REFERRAL_SCORING_DRAIN_ENABLED", "false"),
    ],
)
def test_serving_runtime_drift_blocks_schedule_update_and_database_activation(
    operator, monkeypatch, setting, bad
):
    revision = operator.serving_revision

    def drifted(service="consent-protocol"):
        result = revision(service)
        config = _runtime(operator)
        if setting.isupper():
            result["spec"]["containers"][0]["env"].append({"name": setting, "value": bad})
        else:
            config[setting] = bad
        result["spec"]["containers"][0]["env"][0]["value"] = json.dumps(config)
        return result

    connector = Mock(side_effect=AssertionError("Disabled drain must not connect to DB"))
    monkeypatch.setattr(operator, "serving_revision", drifted)
    monkeypatch.setitem(
        sys.modules, "google.cloud.sql.connector", SimpleNamespace(Connector=connector)
    )
    monkeypatch.setitem(
        sys.modules, "google.oauth2.credentials", SimpleNamespace(Credentials=Mock())
    )
    with pytest.raises(RuntimeError, match="operation failed:"):
        operator.configure_scoring_period(apply=True, source_sha=SHA, period_id="pilot")
    connector.assert_not_called()
    assert operator.test_job["schedule"] == "*/15 * * * *"
    assert all(call[:3] == ("scheduler", "jobs", "describe") for call in operator.test_cloud_calls)


@pytest.mark.db
@pytest.mark.parametrize(
    "apply,fail",
    [
        (False, None),
        (True, None),
        (True, "activation"),
        (True, "reader"),
        (True, "revision"),
        (True, "projection"),
        (True, "schedule_permission"),
        (True, "schedule_readback"),
        (True, "schedule_contract"),
        (True, "post_schedule_revision"),
        (True, "already_minute"),
    ],
)
def test_existing_connection_explicit_transaction_dry_run_commit_and_rollback(
    operator, matrix_db, monkeypatch, capsys, apply, fail
):
    import sqlalchemy

    from hushh_mcp.services import one_referral_period_service as periods

    with matrix_db.begin() as connection:
        if fail != "reader":
            _install(connection)
        if fail == "projection":
            # The reader still has approved definition markers, but an actual
            # call cannot read its source shape. Never activate on markers alone.
            connection.exec_driver_sql(
                "ALTER TABLE one_referral_leaderboard_snapshots DROP COLUMN generated_at"
            )
        connection.exec_driver_sql("CREATE TABLE operator_probe(period_id text)")
    connections = []

    @contextmanager
    def database(revision, *, scoring_period=False):
        assert revision["metadata"]["name"] == "consent-protocol-ready"
        assert scoring_period is True
        operator._require_scoring_runtime(_runtime(operator), lambda name: None)
        args, kwargs = matrix_db.dialect.create_connect_args(matrix_db.url)
        raw = matrix_db.dialect.connect(*args, **kwargs)
        connections.append(raw)
        try:
            yield raw
        finally:
            raw.rollback()
            raw.close()

    # Cloud SQL's optional pg8000 driver is an operator-install dependency, not
    # part of frozen backend CI. Substitute only the dialect at the factory
    # boundary; retain a real PostgreSQL transaction on the exact borrowed raw
    # connection and exercise production BorrowedConnection.close ownership.
    create_engine = sqlalchemy.create_engine
    monkeypatch.setitem(sys.modules, "pg8000", None)

    def local_postgres_engine(url, *, creator, poolclass):
        assert url == "postgresql+pg8000://"
        borrowed = creator()
        assert borrowed.connection is connections[-1]
        engine = create_engine(
            matrix_db.url, creator=lambda: borrowed.connection, poolclass=poolclass
        )

        def release_borrowed(raw):
            assert raw is borrowed.connection
            borrowed.close()
            assert not raw.closed, "Only uat_database may close the borrowed connection"

        engine.dialect.do_close = release_borrowed
        return engine

    monkeypatch.setattr(sqlalchemy, "create_engine", local_postgres_engine)

    calls = []

    def activate(connection, **identity):
        assert operator._one_minute_schedule(operator.test_job["schedule"])
        assert operator.test_cloud_calls[-1][0:3] == ("scheduler", "jobs", "describe")
        assert connection.in_transaction()
        assert connection.connection.driver_connection is connections[-1]
        assert not connection.connection.driver_connection.autocommit
        assert identity == {
            "period_id": "pilot",
            "environment": "uat",
            "deployment_sha": SHA,
            "coverage_scope": "verified_sources",
        }
        connection.execute(text("INSERT INTO operator_probe VALUES('pilot')"))
        calls.append(identity)
        if fail == "activation":
            raise RuntimeError("sensitive database detail must not escape")
        return SimpleNamespace(period_id="pilot")

    monkeypatch.setattr(operator, "uat_database", database)
    monkeypatch.setattr(periods, "activate_period", activate)

    def current_period(connection):
        assert connection.in_transaction()
        assert connection.connection.driver_connection is connections[-1]
        assert connection.execute(text("SHOW transaction_read_only")).scalar() == "on"
        return None

    monkeypatch.setattr(periods, "active_period", current_period)
    if fail in {"revision", "post_schedule_revision"}:
        verify = operator._scoring_revisions
        checks = []

        def changed(sha):
            revisions = verify(sha)
            if len(checks) >= (1 if fail == "revision" else 2):
                revisions[0]["metadata"]["name"] = "changed-serving-revision"
            checks.append(True)
            return revisions

        monkeypatch.setattr(operator, "_scoring_revisions", changed)
    if fail == "already_minute":
        operator.test_job["schedule"] = "*/1 * * * *"
    if fail in {"schedule_permission", "schedule_readback", "schedule_contract"}:
        cloud = operator._cloud

        def failing_cloud(*args, **kwargs):
            if args[0:4] == ("scheduler", "jobs", "update", "http"):
                if fail == "schedule_permission":
                    raise RuntimeError("permission denied; no identity or IAM fallback")
                result = cloud(*args, **kwargs)
                if fail == "schedule_readback":
                    operator.test_job["schedule"] = "*/15 * * * *"
                if fail == "schedule_contract":
                    operator.test_job["retryConfig"] = {"retryCount": 10}
                return result
            return cloud(*args, **kwargs)

        monkeypatch.setattr(operator, "_cloud", failing_cloud)
    failed = fail not in {None, "already_minute"}
    if failed:
        with pytest.raises(RuntimeError, match="operation failed:") as exc:
            operator.configure_scoring_period(apply=apply, source_sha=SHA, period_id="pilot")
        assert "sensitive" not in str(exc.value)
        if fail in {
            "activation",
            "schedule_permission",
            "schedule_readback",
            "schedule_contract",
            "post_schedule_revision",
        }:
            partial = json.loads(capsys.readouterr().err)
            assert partial["faster_uat_cadence_may_remain"] is True
            assert partial["period_activation_confirmed"] is False
    else:
        operator.configure_scoring_period(apply=apply, source_sha=SHA, period_id="pilot")
        evidence = json.loads(capsys.readouterr().out)
        assert evidence["applied"] == apply
        assert evidence["environment"] == "uat"
        assert evidence["desired_schedule"] == "* * * * *"
        assert evidence["previous_schedule"] == (
            "*/1 * * * *" if fail == "already_minute" else "*/15 * * * *"
        )
        if not apply or fail == "already_minute":
            assert not any(
                call[0:4] == ("scheduler", "jobs", "update", "http")
                for call in operator.test_cloud_calls
            )
    with matrix_db.connect() as connection:
        assert connection.execute(text("SELECT COUNT(*) FROM operator_probe")).scalar() == int(
            apply and not failed
        )
    assert len(calls) == int(
        apply
        and fail
        not in {
            "reader",
            "revision",
            "projection",
            "schedule_permission",
            "schedule_readback",
            "schedule_contract",
            "post_schedule_revision",
        }
    )
    assert len(connections) == 1


@pytest.mark.parametrize(
    "argv",
    [
        ["scoring-period", "--source-sha", SHA, "--period-id", "pilot", "--run"],
        ["scoring-period", "--source-sha", SHA],
        ["config", "--period-id", "pilot"],
    ],
)
def test_phase_rejects_unrelated_or_incomplete_controls(operator, monkeypatch, argv):
    monkeypatch.setattr(sys, "argv", ["configure_referral_uat.py", *argv])
    with pytest.raises(SystemExit) as exc:
        operator.main()
    assert exc.value.code == 2


def test_scoring_phase_defaults_to_dry_run_and_cannot_select_production(operator, monkeypatch):
    calls = []
    monkeypatch.setattr(operator, "configure_scoring_period", lambda **args: calls.append(args))
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "configure_referral_uat.py",
            "scoring-period",
            "--source-sha",
            SHA,
            "--period-id",
            "pilot",
        ],
    )
    operator.main()
    assert calls == [{"apply": False, "source_sha": SHA, "period_id": "pilot"}]
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "configure_referral_uat.py",
            "scoring-period",
            "--source-sha",
            SHA,
            "--period-id",
            "pilot",
            "--environment",
            "production",
        ],
    )
    with pytest.raises(SystemExit) as exc:
        operator.main()
    assert exc.value.code == 2
