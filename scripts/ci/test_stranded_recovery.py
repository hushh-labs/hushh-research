"""Synthetic offline inputs only. No deployment or provider access."""

import copy
import io
import json
import sys
from pathlib import Path
from zipfile import ZipFile

import pytest

CI = Path(__file__).resolve().parent
sys.path.insert(0, str(CI))
try:
    import reconcile_stranded_recovery as recovery
    import verify_stranded_recovery as guard
finally:
    sys.path.pop(0)

ERRORS = (ValueError, guard.receipts.retention.UnsafeState, KeyError)


def revision(name):
    uid, sha, run, digest = guard.RETAINED[name]
    return {
        "kind": "Revision",
        "metadata": dict(
            name=name,
            uid=uid,
            namespace=guard.NAMESPACE,
            labels={
                "serving.knative.dev/service": guard.SERVICE,
                "serving.knative.dev/serviceUid": guard.SERVICE_UID,
                "cloud.googleapis.com/location": "us-central1",
                "deploy-env": "production",
                "deploy-source": "deploy-production",
                "account-deletion-contract": "v201",
                "deploy-sha": sha,
                "github-run-id": run,
            },
        ),
        "status": {
            "conditions": [{"type": "Ready", "status": "True"}],
            "imageDigest": "gcr.io/hushh-pda/consent-protocol@sha256:" + digest,
        },
    }


@pytest.fixture
def fixture(monkeypatch):
    actor = dict(type="User", login="example", id=17)
    repo = dict(full_name=guard.provenance.REPOSITORY, id=18)
    run = dict(
        id=guard.RUN,
        run_attempt=guard.ATTEMPT,
        head_sha=guard.MAIN_APPROVAL,
        head_branch="main",
        path=".github/workflows/deploy-production.yml",
        event="workflow_dispatch",
        conclusion="success",
        status="completed",
        actor=actor,
        triggering_actor=actor.copy(),
        repository=repo,
        head_repository=repo.copy(),
    )
    steps = [
        dict(name=name, conclusion=result, status="completed")
        for name, result in [
            ("Install fail-closed account deletion release fence", "success"),
            ("Apply production DB migrations behind account deletion fence", "success"),
            ("Activate tombstone-aware account deletion", "skipped"),
            ("Reconcile account deletion fence after non-activated v201 settlement", "skipped"),
            (guard.lane["upload_step"], "success"),
        ]
    ]
    steps[-1].update(started_at="2026-01-01T00:00:05Z", completed_at="2026-01-01T00:00:09Z")
    job = dict(
        name=guard.lane["deploy_job"],
        run_id=guard.RUN,
        run_attempt=guard.ATTEMPT,
        head_sha=guard.MAIN_APPROVAL,
        head_branch="main",
        status="completed",
        conclusion="success",
        steps=steps,
    )
    public = dict(backend_revision=guard.LIVE, frontend_revision="hushh-webapp-previous")
    release = dict(
        status="healthy",
        scope="all",
        sha=guard.SOURCE,
        predeploy=public,
        final=public,
        candidate=dict(backend_revision=guard.STAGE, frontend_revision="hushh-webapp-held"),
        verification=dict(
            account_deletion_fence_required="true", account_deletion_activation="skipped"
        ),
        production_restoration=None,
    )
    content = json.dumps(release).encode()
    data = io.BytesIO()
    with ZipFile(data, "w") as out:
        out.writestr("tmp/prod-release-status.json", content)
        for suffix in ("fence-install", "fence-premigration", "boundary"):
            out.writestr(f"tmp/prod-account-deletion-{suffix}.log", b"synthetic")
    archive = data.getvalue()
    monkeypatch.setattr(guard, "RELEASE_DIGEST", guard._digest(content))
    monkeypatch.setattr(guard, "INSTALL_DIGEST", guard._digest(b"synthetic"))
    monkeypatch.setattr(guard, "BOUNDARY_DIGEST", guard._digest(b"synthetic"))
    monkeypatch.setattr(guard, "ARCHIVE_DIGEST", "sha256:" + guard._digest(archive))
    artifact = dict(
        id=guard.ARTIFACT,
        name=f"prod-release-{guard.RUN}",
        expired=False,
        size_in_bytes=len(archive),
        digest=guard.ARCHIVE_DIGEST,
        created_at="2026-01-01T00:00:06Z",
        workflow_run=dict(
            id=guard.RUN,
            head_sha=guard.MAIN_APPROVAL,
            head_branch="main",
            repository_id=18,
            head_repository_id=18,
        ),
    )
    traffic = [
        dict(revisionName=guard.LIVE, percent=100),
        dict(revisionName=guard.STAGE, tag="stage"),
    ]
    desired = copy.deepcopy(traffic)
    tag = f"account-deletion-{guard.RETAINED[guard.LIVE][2]}"
    desired.append(dict(revisionName=guard.LIVE, tag=tag))
    traffic[0]["tag"] = tag
    service = dict(
        kind="Service",
        metadata=dict(
            name=guard.SERVICE,
            uid=guard.SERVICE_UID,
            namespace=guard.NAMESPACE,
            labels={"cloud.googleapis.com/location": "us-central1"},
            generation=7,
        ),
        spec=dict(traffic=desired),
        status=dict(
            traffic=traffic, observedGeneration=7, conditions=[{"type": "Ready", "status": "True"}]
        ),
    )
    return dict(
        run=run,
        jobs=dict(total_count=1, jobs=[job]),
        artifacts=dict(total_count=1, artifacts=[artifact]),
        archive=archive,
        service=service,
        revisions=[revision(guard.LIVE), revision(guard.STAGE)],
    )


def test_recheck_binds_generation_and_revisions(fixture):
    result = guard.verify(**fixture)
    assert result["origin"]["artifact_id"] == guard.ARTIFACT
    assert result["inventory"]["public"]["name"] == guard.LIVE
    assert result["inventory"]["retained"]["name"] == guard.STAGE
    assert result["kind"] == "offline-stranded-fence-inputs"
    fixture["revisions"].reverse()
    assert guard.verify(**fixture, previous=result) == result
    fixture["service"]["metadata"]["generation"] = 8
    fixture["service"]["status"]["observedGeneration"] = 8
    with pytest.raises(ValueError, match="snapshot changed"):
        guard.verify(**fixture, previous=result)


@pytest.mark.parametrize(
    "path,value",
    [
        ("run.id", 1),
        ("run.run_attempt", True),
        ("run.run_attempt", 2),
        ("run.head_branch", "dev"),
        ("run.head_sha", "a" * 40),
        ("run.actor.type", "Bot"),
        ("run.event", "push"),
        ("run.head_repository.full_name", "elsewhere/project"),
        ("run.conclusion", "failure"),
        ("jobs.total_count", 2),
        ("jobs.jobs.0.run_attempt", 2),
        ("jobs.jobs.0.run_id", float(guard.RUN)),
        ("jobs.jobs.0.steps.0.conclusion", "skipped"),
        ("jobs.jobs.0.steps.2.conclusion", "success"),
        ("jobs.jobs.0.steps.3.conclusion", "success"),
        ("artifacts.artifacts.0.name", "phone-qualification"),
        ("artifacts.artifacts.0.expired", True),
        ("artifacts.artifacts.0.created_at", "2025-12-01T00:00:00Z"),
        ("artifacts.artifacts.0.id", 7),
        ("artifacts.artifacts.0.digest", "sha256:" + "0" * 64),
        ("artifacts.artifacts.0.workflow_run.id", 11),
        ("artifacts.artifacts.0.workflow_run.id", float(guard.RUN)),
        ("service.metadata.uid", "other"),
        ("service.metadata.namespace", "other"),
        ("service.status.observedGeneration", 8),
        ("service.status.conditions", []),
        ("revisions.0.status.conditions.0.status", "Unknown"),
        ("revisions.1.status.conditions.0.status", "False"),
        ("service.spec.traffic.1.tag", "other"),
        ("service.spec.traffic.2.tag", "other"),
        ("service.status.traffic.0.tag", "other"),
        ("service.spec.traffic.2.revisionName", guard.STAGE),
        ("service.status.traffic.0.percent", 99),
        ("service.status.traffic.1.latestRevision", True),
        ("revisions.0.metadata.uid", "different"),
        ("revisions.1.metadata.uid", "different"),
        ("revisions.1.metadata.labels.deploy-sha", "f" * 40),
        ("revisions.0.metadata.labels.github-run-id", "7"),
        ("revisions.1.metadata.labels.account-deletion-contract", "legacy"),
        ("revisions.0.status.imageDigest", "different"),
    ],
)
def test_reject_unbound_inputs(fixture, path, value):
    target = fixture
    *parents, key = path.split(".")
    for part in parents:
        target = target[int(part) if isinstance(target, list) else part]
    target[key] = value
    with pytest.raises(ERRORS):
        guard.verify(**fixture)


@pytest.mark.parametrize(
    "kind", ["duplicate", "missing", "extra", "tamper", "receipt", "fence", "boundary", "ambiguous"]
)
def test_fail_closed(fixture, monkeypatch, kind):
    revisions = fixture["revisions"]
    if kind == "duplicate":
        revisions[1] = revisions[0]
    elif kind == "missing":
        revisions.pop()
    elif kind == "extra":
        revisions.append(revisions[0])
    elif kind == "tamper":
        fixture["archive"] = b"X" + fixture["archive"][1:]
    elif kind == "ambiguous":
        inventory = fixture["artifacts"]
        inventory["artifacts"].append(inventory["artifacts"][0])
        inventory["total_count"] = 2
    else:
        field = {
            "receipt": "RELEASE_DIGEST",
            "fence": "INSTALL_DIGEST",
            "boundary": "BOUNDARY_DIGEST",
        }[kind]
        monkeypatch.setattr(guard, field, "0" * 64)
    with pytest.raises(ERRORS):
        guard.verify(**fixture)


def test_cli_no_raw_inputs(fixture, monkeypatch, capsys):
    docs = {name: Path(name) for name in fixture}
    monkeypatch.setattr(guard, "_read", lambda path, binary: fixture[path.name])
    argv = [arg for key in docs for arg in ("--" + key, key)]
    assert guard.main(argv) == 0
    assert json.loads(capsys.readouterr().out) == guard.verify(**fixture)
    fixture["run"]["head_sha"] = "sensitive-fixture"
    assert guard.main(argv) == 1
    output = capsys.readouterr().out
    assert "sensitive-fixture" not in output and json.loads(output)["status"] == "refused"


@pytest.mark.parametrize("raw", [b'{"a":1,"a":1}', b"", b"{"])
def test_cli_invalid_input_is_redacted(monkeypatch, capsys, raw):
    monkeypatch.setattr(Path, "is_file", lambda _p: True)
    monkeypatch.setattr(Path, "is_symlink", lambda _p: False)
    monkeypatch.setattr(Path, "open", lambda _p, _mode: io.BytesIO(raw))
    argv = [
        arg
        for key in ("run", "jobs", "artifacts", "archive", "service", "revisions")
        for arg in ("--" + key, key)
    ]
    assert guard.main(argv) == 1
    assert json.loads(capsys.readouterr().out) == {
        "status": "refused",
        "reason": "unverified_recovery_inputs",
    }


def test_matching_desired_and_resolved_can_still_be_wrong(fixture):
    for side in ("spec", "status"):
        routes = fixture["service"][side]["traffic"]
        routes[0]["percent"] = 99
        routes[1]["percent"] = 1
    with pytest.raises(ValueError, match="routing"):
        guard.verify(**fixture)


@pytest.fixture
def dispatch_env(tmp_path):
    path = tmp_path / "event.json"
    path.write_text(
        json.dumps(
            {
                "inputs": dict(
                    recovery.dispatch.VERIFY_DEFAULTS, operation=recovery.OPERATION, sha=""
                )
            }
        )
    )
    return dict(
        GITHUB_ACTIONS="true",
        GITHUB_EVENT_PATH=str(path),
        GITHUB_EVENT_NAME="workflow_dispatch",
        GITHUB_REF="refs/heads/main",
        GITHUB_REPOSITORY=recovery.REPO,
        GITHUB_WORKFLOW_REF=f"{recovery.REPO}/.github/workflows/deploy-production.yml@refs/heads/main",
        GITHUB_SHA="a" * 40,
        SECURITY_SHA="a" * 40,
        GITHUB_RUN_ID="123",
        GITHUB_RUN_ATTEMPT="2",
        SECURITY_ATTEMPT="2",
        RECOVERY_OPERATION=recovery.OPERATION,
    )


@pytest.mark.parametrize(
    "overrides",
    [
        {},
        {"frontend_auth_domain_refresh": False},
        {key: value for key, value in recovery.dispatch.VERIFY_DEFAULTS.items() if value},
        {**recovery.dispatch.VERIFY_DEFAULTS, "sha": ""},
    ],
)
def test_recovery_dispatch_defaults(dispatch_env, overrides):
    payload = {"inputs": {"operation": recovery.OPERATION, **overrides}}
    Path(dispatch_env["GITHUB_EVENT_PATH"]).write_text(json.dumps(payload))
    assert recovery.context(dispatch_env) == {"sha": "a" * 40, "attempt": "2", "run_id": "123"}


@pytest.mark.parametrize(
    "overrides",
    [
        {"unexpected": ""},
        {"sha": None},
        {"scope": None},
        {"promote_dark_train": False},
        {"frontend_auth_domain_refresh": None},
        {"frontend_auth_domain_refresh": 0},
        {"frontend_auth_domain_refresh": ""},
        {"frontend_auth_domain_refresh": "False"},
        {"frontend_auth_domain_refresh": True},
        {"frontend_auth_domain_refresh": "true"},
    ],
)
def test_sparse_dispatch_preserves_supplied_values(dispatch_env, overrides):
    payload = {"inputs": {"operation": recovery.OPERATION, **overrides}}
    Path(dispatch_env["GITHUB_EVENT_PATH"]).write_text(json.dumps(payload))
    with pytest.raises(recovery.DispatchRefused, match="dispatch_inputs_invalid"):
        recovery.context(dispatch_env)


@pytest.mark.parametrize(
    "payload,env_change,reason",
    [
        ('{"inputs":{"operation":"sensitive-fixture","operation":"other"}}', {}, "event"),
        ('{"inputs":{}}', {}, "operation"),
        ('{"inputs":null}', {}, "operation"),
        (None, {"SECURITY_ATTEMPT": "sensitive-fixture"}, "binding"),
        (None, {"GITHUB_REF": "sensitive-fixture"}, "source"),
        (json.dumps({"inputs": {"operation": recovery.OPERATION, "sha": "sensitive-fixture"}}), {}, "inputs"),
    ],
)
def test_blocked_dispatch_receipt_is_bounded(
    dispatch_env, monkeypatch, tmp_path, capsys, payload, env_change, reason
):
    if payload is not None:
        Path(dispatch_env["GITHUB_EVENT_PATH"]).write_text(payload)
    monkeypatch.setattr(recovery, "observe", lambda *args: pytest.fail("reached provider"))
    output = tmp_path / "blocked.json"
    assert recovery.execute({**dispatch_env, **env_change}, output) == 1
    assert json.loads(output.read_text()) == {
        "schema_version": 1,
        "operation": recovery.OPERATION,
        "status": "blocked",
        "stage": "dispatch",
        "reason": f"dispatch_{reason}_invalid",
    }
    captured = capsys.readouterr()
    assert "sensitive-fixture" not in captured.out + captured.err


@pytest.mark.parametrize(
    "field", ["sha", "operation", "unexpected", *recovery.dispatch.VERIFY_DEFAULTS]
)
def test_no_dispatch_override(dispatch_env, field):
    path = Path(dispatch_env["GITHUB_EVENT_PATH"])
    event = json.loads(path.read_text())
    event["inputs"][field] = "b" * 40
    path.write_text(json.dumps(event))
    with pytest.raises(ValueError):
        recovery.context(dispatch_env)


@pytest.mark.parametrize(
    "field",
    [
        "SECURITY_ATTEMPT",
        "SECURITY_SHA",
        "GITHUB_REF",
        "GITHUB_WORKFLOW_REF",
        "GITHUB_EVENT_NAME",
        "GITHUB_REPOSITORY",
    ],
)
def test_dispatch_rejects_unbound_workflow(dispatch_env, field):
    with pytest.raises(ValueError):
        recovery.context(dict(dispatch_env, **{field: "1"}))


@pytest.mark.parametrize(
    "case",
    [
        "success",
        "absent",
        "unknown",
        "changed_main",
        "changed_before",
        "changed_after",
        "pitr",
        "age",
        "delivery",
        "scheduler",
        "oidc",
        "receipt",
        "partial",
        "provider",
        "rerun",
    ],
)
def test_recovery_sequence(monkeypatch, fixture, dispatch_env, tmp_path, case):
    output = tmp_path / "proof.json"
    snapshots = []
    mutations = []
    unexpected = []
    origin = f"repos/{recovery.REPO}/actions/runs/{guard.RUN}"
    job = f"projects/{recovery.PROJECT}/locations/{recovery.REGION}/jobs/{recovery.JOB}"
    uri = recovery.API + "/api/account/deletion-cleanup/drain?limit=10"
    now = recovery.datetime.now(recovery.timezone.utc)
    logs = [
        {
            "timestamp": now.isoformat(),
            "httpRequest": {"status": 500 if case == "scheduler" else 204},
            "jsonPayload": {
                "@type": recovery.scheduler.ATTEMPT_FINISHED_TYPE,
                "jobName": job,
                "url": uri,
            },
        }
    ]

    def fake(*args, timeout=120):
        if args[:2] == ("gh", "api"):
            if args[2] == origin:
                return dict(fixture["run"], run_attempt=2 if case == "rerun" else 1)
            if args[2] == origin + "/attempts/1/jobs?per_page=100":
                return fixture["jobs"]
            if args[2] == origin + "/artifacts?per_page=100":
                return fixture["artifacts"]
            if args[2] == f"repos/{recovery.REPO}/actions/artifacts/{guard.ARTIFACT}/zip":
                return fixture["archive"]
            if args[2] == f"repos/{recovery.REPO}/git/ref/heads/main":
                return {
                    "object": {
                        "type": "commit",
                        "sha": ("b" if case == "changed_main" else "a") * 40,
                    }
                }
        if args[:2] in (("git", "rev-parse"), ("git", "log")):
            return b"a" * 40
        if args[:4] == ("gcloud", "run", "services", "describe"):
            snapshots.append(len(mutations))
            if (case == "changed_before" and len(snapshots) == 2) or (
                case == "changed_after" and len(snapshots) == 3
            ):
                fixture["service"]["metadata"]["generation"] = 8
                fixture["service"]["status"]["observedGeneration"] = 8
            return fixture["service"]
        if args[:4] == ("gcloud", "run", "revisions", "list"):
            return fixture["revisions"]
        if args[1] == "scripts/ops/cloudsql_backup_freshness_check.py":
            return dict(
                status="ok",
                failures=[],
                project_id=recovery.PROJECT,
                instance=recovery.INSTANCE,
                backups_enabled=True,
                point_in_time_recovery_enabled=case != "pitr",
                latest_backup=dict(age_hours=31 if case == "age" else 12),
            )
        if (
            args[1] == "deploy/drive/resolve_protected_document_release.py"
            and "--verify-previous" in args
        ):
            if case == "delivery":
                raise RuntimeError("sensitive-fixture")
            return dict(enabled=True, configured=True, ignored="sensitive-fixture")
        if args[:4] == ("gcloud", "scheduler", "jobs", "describe"):
            return dict(
                name=job,
                state="ENABLED",
                schedule="*/2 * * * *",
                httpTarget=dict(
                    httpMethod="POST",
                    uri=uri,
                    oidcToken=dict(
                        serviceAccountEmail=f"{recovery.ACCOUNT}@{recovery.PROJECT}.iam.gserviceaccount.com",
                        audience="wrong" if case == "oidc" else recovery.API,
                    ),
                ),
            )
        if args[:3] == ("gcloud", "logging", "read"):
            return logs
        if args[1:3] == (
            "deploy/account-deletion/activate_release.py",
            "--reconcile-stranded-fence",
        ):
            mutations.append(args)
            assert json.loads(output.read_text())["status"] == "outcome_unconfirmed"
            if case == "unknown":
                raise TimeoutError("sensitive-fixture")
            receipt = dict(
                project=recovery.PROJECT,
                run_id=str(guard.RUN),
                sha=guard.SOURCE,
                serving_revision=guard.LIVE,
                serving_sha="b" * 40 if case == "receipt" else recovery.PUBLIC_SHA,
                database_preflight="qualified",
                required_provider_contract=1 if case == "provider" else 2,
                observed_fence_count=1 if case == "partial" else 2,
                status="reconciled_unfenced",
                fence_removal="confirmed_absent",
                ignored="sensitive-fixture",
            )
            if case == "absent":
                receipt.update(
                    observed_fence_count=0,
                    status="already_unfenced",
                    fence_removal="already_absent",
                )
            Path(args[args.index("--evidence-prefix") + 1] + "-activation.json").write_text(
                json.dumps(receipt)
            )
            return b""
        unexpected.append(args[:3])
        raise AssertionError

    def command(*args, **kwargs):
        result = fake(*args, **kwargs)
        return result if isinstance(result, bytes) else json.dumps(result).encode()

    monkeypatch.setattr(recovery, "command", command)
    result = recovery.execute(dispatch_env, output)
    assert not unexpected
    assert "sensitive-fixture" not in output.read_text()
    proof = json.loads(output.read_text())
    attempted = case in {
        "success",
        "absent",
        "unknown",
        "changed_after",
        "receipt",
        "partial",
        "provider",
    }
    assert len(mutations) == int(attempted)
    if attempted:
        assert snapshots == [0, 0, 1]
        assert "--production-restoration" not in mutations[0]
        assert proof.get("postflight_match", False) == (case != "changed_after")
    if case in {"success", "absent"}:
        assert result == 0 and proof["status"] == "verified"
        assert proof["result"]["observed_fence_count"] == (0 if case == "absent" else 2)
    else:
        assert result == 1
        assert proof["status"] == ("outcome_unconfirmed" if attempted else "blocked")
