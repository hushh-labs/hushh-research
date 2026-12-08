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


@pytest.fixture
def operator(monkeypatch):
    monkeypatch.syspath_prepend(str(OPS))
    spec = importlib.util.spec_from_file_location(
        "referral_uat_operator_test", OPS / "configure_referral_uat.py"
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)

    def cloud_forbidden(*args, **kwargs):
        raise AssertionError("Tests must never call cloud or retrieve credentials")

    monkeypatch.setattr(module, "_cloud", cloud_forbidden)
    monkeypatch.setattr(
        module,
        "serving_revision",
        lambda service="consent-protocol": {
            "metadata": {"name": service + "-ready", "labels": {"deploy-sha": SHA}},
            "status": {"conditions": [{"type": "Ready", "status": "True"}]},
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
    ],
)
def test_existing_connection_explicit_transaction_dry_run_commit_and_rollback(
    operator, matrix_db, monkeypatch, capsys, apply, fail
):
    import pg8000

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
    def database(revision):
        assert revision["metadata"]["name"] == "consent-protocol-ready"
        url = matrix_db.url
        raw = pg8000.connect(
            user=url.username,
            password=url.password,
            host=url.host,
            port=url.port,
            database=url.database,
        )
        connections.append(raw)
        try:
            yield raw
        finally:
            raw.rollback()
            raw.close()

    calls = []

    def activate(connection, **identity):
        assert connection.in_transaction()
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
    monkeypatch.setattr(periods, "active_period", lambda connection: None)
    if fail == "revision":
        verify = operator._scoring_revisions
        checks = []

        def changed(sha):
            revisions = verify(sha)
            if checks:
                revisions[0]["metadata"]["name"] = "changed-serving-revision"
            checks.append(True)
            return revisions

        monkeypatch.setattr(operator, "_scoring_revisions", changed)
    if fail:
        with pytest.raises(RuntimeError, match="operation failed:") as exc:
            operator.configure_scoring_period(apply=apply, source_sha=SHA, period_id="pilot")
        assert "sensitive" not in str(exc.value)
    else:
        operator.configure_scoring_period(apply=apply, source_sha=SHA, period_id="pilot")
        evidence = json.loads(capsys.readouterr().out)
        assert evidence["applied"] == apply
        assert evidence["environment"] == "uat"
    with matrix_db.connect() as connection:
        assert connection.execute(text("SELECT COUNT(*) FROM operator_probe")).scalar() == int(
            apply and not fail
        )
    assert len(calls) == int(apply and fail not in {"reader", "revision", "projection"})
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
