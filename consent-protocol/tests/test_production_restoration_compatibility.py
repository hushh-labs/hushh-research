"""Exact-source and installed-schema boundaries for production restoration."""

from __future__ import annotations

import hashlib
import importlib.util
import json
from io import BytesIO
from pathlib import Path
from types import SimpleNamespace
from zipfile import ZipFile

import pytest

ROOT = Path(__file__).resolve().parents[2]
pytestmark = [pytest.mark.feature_account_deletion, pytest.mark.trace_loop]


def _reviewed_record():
    policy = '{"version": 1}\n'
    record = {
        "schemaVersion": 1,
        "project": "hushh-pda",
        "region": "us-central1",
        "sourceSha": "a" * 40,
        "baselineSha": "b" * 40,
        "previousSha": "c" * 40,
        "providerContractVersion": 2,
        "migrations": "none",
        "replacementAccounts": 0,
        "services": ["consent-protocol", "hushh-webapp"],
        "authorityPolicySha256": hashlib.sha256(policy.encode()).hexdigest(),
        "requiredAbsentTables": [
            "account_phone_transfers",
            "account_phone_auth_fences",
            "account_phone_recovery_continuations",
            "account_device_actions",
        ],
        "requiredEmptyTables": [
            "document_delivery_contracts",
            "document_delivery_financial_bindings",
            "document_delivery_cleanup",
        ],
    }
    return policy, record


@pytest.mark.parametrize(
    "failure",
    [
        None,
        "source",
        "policy",
        "writable",
        "database",
        "contract",
        "phone",
        "phone_actions",
        "generation",
        "documents",
    ],
)
def test_production_restoration_requires_exact_source_and_read_only_compatible_schema(
    monkeypatch, tmp_path, failure
):
    spec = importlib.util.spec_from_file_location(
        "restoration_contract", ROOT / "deploy/account-deletion/compatibility_restoration.py"
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    policy, record = _reviewed_record()
    path = tmp_path / "reviewed.json"
    path.write_text(json.dumps(record))
    monkeypatch.setattr(module, "RECORD", path)
    monkeypatch.setattr(
        module,
        "git",
        lambda *args: (
            ('{"version": 0}' if failure == "policy" else policy) if args[0] == "show" else ""
        ),
    )
    answers = iter(
        [
            ("off" if failure == "writable" else "on",),
            ("postgres" if failure == "database" else "hushh_vault",),
            (1 if failure == "contract" else 2, True),
            ("account_phone_transfers" if failure == "phone" else None,),
            (None,),
            (None,),
            ("account_device_actions" if failure == "phone_actions" else None,),
            (failure == "generation",),
            (failure == "documents",),
            (False,),
            (False,),
        ]
    )
    statements = []

    class Cursor:
        def execute(self, statement, parameters=None):
            statements.append(statement)

        def fetchone(self):
            return next(answers)

        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return None

    connection = SimpleNamespace(cursor=Cursor)

    def qualify():
        approved = module.qualify_source("d" * 40 if failure == "source" else "a" * 40)
        return module.qualify_schema(connection, approved, require_empty_documents=True)

    if failure:
        with pytest.raises(module.Refused):
            qualify()
    else:
        assert qualify() == {
            "providerContractVersion": 2,
            "replacementAccounts": 0,
            "documentsChecked": True,
        }
    assert all(
        str(statement).startswith(("SELECT", "SHOW", "Composed([SQL('SELECT"))
        for statement in statements
    )


def test_recovery_validation_keeps_authority_before_candidate_and_separate_verdict():
    import yaml

    workflow = yaml.safe_load((ROOT / ".github/workflows/main-post-merge-smoke.yml").read_text())
    assert workflow["permissions"] == {"contents": "read"}
    job = workflow["jobs"]["smoke-gate"]
    assert "Production Recovery Validation Gate" in job["name"]
    assert "environment" not in job
    steps = job["steps"]
    names = [step.get("name") for step in steps]
    assert names.index("Admit exact validation source") < names.index("Checkout admitted candidate")
    admission = next(step for step in steps if step.get("id") == "source")
    assert 'test "$GITHUB_REF" = refs/heads/main' in admission["run"]
    assert 'authority["qualify_source"](sha)' in admission["run"]
    assert "assert-governed-actor.py --surface production" in admission["run"]
    for step in steps:
        if step.get("uses", "").startswith("actions/checkout@"):
            assert step["with"]["persist-credentials"] is False
        if step.get("uses", "").startswith("actions/cache/save@"):
            assert "!inputs.production_restoration" in step["if"]
    assert "source-secret-scan" in next(
        step["run"] for step in steps if step.get("name") == "Record exact recovery validation"
    )


def _artifact_receipt(module, receipt, run, failure):
    archive = BytesIO()
    with ZipFile(archive, "w") as bundle:
        bundle.writestr("acceptance.json", json.dumps(receipt))
    payload = archive.getvalue()
    digest = "sha256:" + hashlib.sha256(payload).hexdigest()
    artifact = module.select_artifact(
        {
            "total_count": 1,
            "artifacts": [
                {
                    "id": 34,
                    "expired": failure == "artifact",
                    "name": "production-restoration-validation-12-2",
                    "workflow_run": {"id": 12},
                    "size_in_bytes": len(payload),
                    "digest": digest,
                }
            ],
        },
        run,
    )
    return module.acceptance.unpack(
        payload, "sha256:" + "0" * 64 if failure == "digest" else artifact["digest"]
    )


@pytest.mark.parametrize(
    "failure", [None, "attempt", "actor", "verdict", "step", "receipt", "artifact", "digest"]
)
def test_hosted_recovery_proof_refuses_incomplete_or_misattributed_authority(failure):
    spec = importlib.util.spec_from_file_location(
        "recovery_validation", ROOT / "deploy/account-deletion/restoration_validation.py"
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    run = {
        "id": 12,
        "path": module.WORKFLOW,
        "event": "workflow_dispatch",
        "head_branch": "main",
        "repository": {"full_name": module.acceptance.REPOSITORY},
        "status": "completed",
        "conclusion": "failure" if failure == "attempt" else "success",
        "head_sha": "a" * 40,
        "run_attempt": 2,
        "actor": {"login": "owner", "id": 1, "type": "User"},
        "triggering_actor": {
            "login": "owner",
            "id": 0 if failure == "actor" else 1,
            "type": "User",
        },
    }
    job = {
        "run_id": 12,
        "head_sha": "a" * 40,
        "name": "Main Post-Merge Smoke Gate" if failure == "verdict" else module.GATE,
        "status": "completed",
        "conclusion": "success",
        "steps": [
            {
                "name": name,
                "status": "completed",
                "conclusion": "skipped" if failure == "step" else "success",
            }
            for name in module.STEPS
        ],
    }
    _, record = _reviewed_record()
    receipt = {
        "schemaVersion": 1,
        "status": "passed",
        "candidateSha": record["sourceSha"],
        "baselineSha": record["baselineSha"],
        "workflowSha": "a" * 40,
        "recordSha256": "d" * 64,
        "repository": module.acceptance.REPOSITORY,
        "runId": 12,
        "runAttempt": 1 if failure == "receipt" else 2,
        "checks": module.CHECKS,
    }

    def verify():
        module.qualify_run(run, run_id=12, allowed={"owner"})
        module.qualify_jobs({"total_count": 1, "jobs": [job]}, run)
        unpacked = _artifact_receipt(module, receipt, run, failure)
        module.qualify_receipt(unpacked, record, run, "d" * 64)

    if failure:
        with pytest.raises((module.authority.Refused, module.acceptance.Refused)):
            verify()
    else:
        verify()


def test_document_restoration_fence_drains_real_writers_and_preserves_empty_cascades():
    import threading
    from unittest.mock import patch

    import psycopg2

    from tests.pkm_conformance import postgres_harness

    if not postgres_harness.database_available():
        pytest.fail("Restoration writer barrier requires disposable PostgreSQL")
    spec = importlib.util.spec_from_file_location(
        "document_fence", ROOT / "deploy/account-deletion/document_restoration_fence.py"
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    server = postgres_harness.TempPostgres(shared=True)
    writer = installer = observer = None
    thread = None
    try:
        with patch.object(postgres_harness, "MIGRATIONS", []):
            server.start()
        database = server.connection_kwargs["dbname"]
        writer, installer, observer = [
            psycopg2.connect(**server.connection_kwargs) for _ in range(3)
        ]
        _document_fixture(writer, module)
        with writer.cursor() as cursor:
            cursor.execute("INSERT INTO document_delivery_contracts VALUES(1)")
        outcomes = []

        def install():
            try:
                outcomes.append(
                    module.install(installer, source="a" * 40, run_id="12", database=database)
                )
            except module.Refused as exc:
                outcomes.append(str(exc))

        thread = threading.Thread(target=install)
        thread.start()
        _wait_for_document_writer(observer, installer)
        writer.commit()
        thread.join(timeout=5)
        assert not thread.is_alive()
        assert outcomes == ["retained_documents_require_reader"]
        with writer:
            with writer.cursor() as cursor:
                cursor.execute("DELETE FROM drive_share_requests WHERE id=1")
        proof = module.install(installer, source="a" * 40, run_id="12", database=database)
        assert proof["status"] == "installed"
        module.verify(observer, source="a" * 40, run_id="12")
        with pytest.raises(module.Refused, match="unconfirmed"):
            module.verify(observer, source="a" * 40, run_id="13")
        assert (
            module.install(installer, source="a" * 40, run_id="12", database=database)["status"]
            == "confirmed"
        )
        with pytest.raises(module.Refused, match="another_operation"):
            module.install(installer, source="a" * 40, run_id="13", database=database)
        with pytest.raises(psycopg2.Error) as refused, writer, writer.cursor() as cursor:
            cursor.execute("INSERT INTO document_delivery_contracts VALUES(2)")
        assert refused.value.pgcode == "55000"
        with writer, writer.cursor() as cursor:
            cursor.execute("DELETE FROM drive_share_requests WHERE id=2")
            assert cursor.rowcount == 1
        _tamper_document_fence(writer, module)
        with pytest.raises(module.Refused, match="registration_changed"):
            module.install(installer, source="a" * 40, run_id="12", database=database)
    finally:
        if writer:
            writer.rollback()
        if thread and thread.is_alive():
            if installer:
                installer.cancel()
            thread.join(timeout=5)
        for connection in (writer, installer, observer):
            if connection:
                connection.close()
        server.stop()


def test_legacy_restoration_activation_requires_explicit_mode_and_production(monkeypatch):
    from tests.helpers.phone_retirement_fixture import lifecycle_retirement_revisions

    spec = importlib.util.spec_from_file_location(
        "activation", ROOT / "deploy/account-deletion/activate_release.py"
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    sha = "a" * 40
    service, revisions = lifecycle_retirement_revisions(sha)
    revision = next(row for row in revisions if row["metadata"]["labels"]["deploy-sha"] == sha)
    run_id = revision["metadata"]["labels"]["github-run-id"]
    monkeypatch.setattr(module, "supports_current_contract", lambda *_args, **_kwargs: False)
    monkeypatch.setattr(module, "supports_restoration_source", lambda candidate: candidate == sha)
    with pytest.raises(ValueError, match="provider_contract"):
        module.serving_candidate(service, revisions, expected_sha=sha, expected_run=run_id)
    assert (
        module.serving_candidate(
            service, revisions, expected_sha=sha, expected_run=run_id, restoration=True
        )
        == revision["metadata"]["name"]
    )
    monkeypatch.setattr(module, "supports_restoration_source", lambda _candidate: False)
    with pytest.raises(ValueError, match="provider_contract"):
        module.serving_candidate(
            service, revisions, expected_sha=sha, expected_run=run_id, restoration=True
        )
    with pytest.raises(ValueError, match="production_target"):
        module.qualify_restoration_database(
            SimpleNamespace(
                production_restoration=True, project="hushh-pda-uat", db_name="postgres"
            ),
            {},
        )


def _document_fixture(writer, module):
    with writer, writer.cursor() as cursor:
        cursor.execute("CREATE TABLE drive_share_requests(id int PRIMARY KEY)")
        cursor.execute(
            "CREATE TABLE document_delivery_contracts("
            "id int PRIMARY KEY REFERENCES drive_share_requests(id) ON DELETE CASCADE)"
        )
        for table in module.TABLES[1:]:
            cursor.execute(f"CREATE TABLE {table}(id int PRIMARY KEY)")
        cursor.execute("INSERT INTO drive_share_requests VALUES(1),(2)")


def _wait_for_document_writer(observer, installer):
    import time

    deadline = time.monotonic() + 5
    with observer.cursor() as cursor:
        while time.monotonic() < deadline:
            cursor.execute(
                "SELECT EXISTS(SELECT 1 FROM pg_locks WHERE pid=%s AND NOT granted)",
                (installer.get_backend_pid(),),
            )
            if cursor.fetchone()[0]:
                break
            time.sleep(0.02)
        else:
            pytest.fail("Installer did not wait for the uncommitted writer")


def _tamper_document_fence(writer, module):
    with writer, writer.cursor() as cursor:
        cursor.execute(f"DROP TRIGGER {module.TRIGGER} ON document_delivery_contracts")
        cursor.execute(
            f"CREATE TRIGGER {module.TRIGGER} BEFORE INSERT ON document_delivery_contracts "
            f"FOR EACH STATEMENT WHEN(false) EXECUTE FUNCTION public.{module.FUNCTION}()"
        )
        cursor.execute(
            f"ALTER TABLE document_delivery_contracts ENABLE ALWAYS TRIGGER {module.TRIGGER}"
        )


@pytest.mark.parametrize(
    "changed",
    [
        None,
        "scope",
        "image_source",
        "drive_mode",
        "cadence_origin",
        "phone_rollback_sha",
        "enable_email_kyc",
    ],
)
def test_restoration_admission_is_paired_manual_and_capability_preserving(monkeypatch, changed):
    import runpy

    module = runpy.run_path(str(ROOT / "deploy/account-deletion/compatibility_restoration.py"))
    function = module["qualify_deployment"]
    record = {"sourceSha": "a" * 40}
    monkeypatch.setitem(function.__globals__, "qualify_source", lambda sha: record)
    arguments = dict(
        scope="all",
        image_source="build-from-source",
        drive_mode="disable",
        cadence_origin="",
        phone_rollback_sha="",
        enable_email_kyc="false",
    )
    if changed:
        arguments[changed] = "not-admitted"
        with pytest.raises(module["Refused"]):
            function("a" * 40, **arguments)
    else:
        assert function("a" * 40, **arguments) is record


@pytest.mark.parametrize(
    "requested,checkout,passes", [("a", "a", True), ("b", "a", False), ("a", "b", False)]
)
def test_normal_smoke_identity_executes_checkout_binding(tmp_path, requested, checkout, passes):
    import os
    import subprocess

    import yaml

    workflow = yaml.safe_load((ROOT / ".github/workflows/main-post-merge-smoke.yml").read_text())
    step = next(
        s
        for s in workflow["jobs"]["smoke-gate"]["steps"]
        if s.get("name") == "Verify smoke source identity"
    )
    assert step["if"] == "${{ !inputs.production_restoration }}"
    git = tmp_path / "git"
    git.write_text('#!/bin/sh\n[ "$1" != rev-parse ] || printf "%s\\n" "$CHECKOUT_SHA"\n')
    git.chmod(0o755)
    result = subprocess.run(  # noqa: S603 -- authored step, hermetic Git transport.
        ["bash", "-eu", "-c", step["run"]],
        capture_output=True,
        text=True,
        timeout=10,
        env={
            **os.environ,
            "PATH": f"{tmp_path}:{os.environ['PATH']}",
            "REQUESTED_SHA": requested * 40,
            "GITHUB_SHA": "a" * 40,
            "CHECKOUT_SHA": checkout * 40,
        },
    )
    assert (result.returncode == 0) is passes, result.stderr
