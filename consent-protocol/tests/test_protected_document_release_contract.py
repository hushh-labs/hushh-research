"""Hosted-copy release, maintenance, revision and rollback authority contracts."""

import json
import os
import re
import subprocess
import sys

import pytest
import yaml

from tests.helpers.deployment_cli import cloudrun_revision
from tests.test_prod_drive_deploy_contract import ROOT, _module


def test_hosted_maintenance_selects_only_sharing_without_legacy_admission():
    script = (ROOT / "deploy/drive/deploy_worker_service_prod.sh").read_text()
    block = (
        "legacy_drive=" + script.split("legacy_drive=", 1)[1].split("# An existing service", 1)[0]
    )
    for legacy, hosted, expected in (
        ("false", "true", ["drive-work-sharing-prod"]),
        (
            "true",
            "false",
            ["drive-work-drain-prod", "drive-work-suggestions-prod", "drive-work-sharing-prod"],
        ),
        ("false", "false", None),
        ("false", "arbitrary", None),
    ):
        result = subprocess.run(  # noqa: S603 -- Execute the authored profile block with fixed synthetic flags and no cloud commands.
            [
                "bash",
                "-c",
                "set -euo pipefail\nPROJECT_ID=hushh-pda\n"
                + block
                + '\nprintf "%s\\n" "${fixed_jobs[@]}"',
            ],
            env={
                **os.environ,
                "GCP_PROJECT_ID": "hushh-pda",
                "ENABLE_PRODUCTION_DRIVE_LIVE": legacy,
                "PROTECTED_DOCUMENT_MAINTENANCE": hosted,
            },
            capture_output=True,
            text=True,
            check=False,
        )
        if expected is None:
            assert result.returncode != 0
        else:
            assert result.returncode == 0
            assert result.stdout.splitlines() == expected


def test_hosted_release_mode_retains_maintenance_and_withholds_runtime_payload(
    monkeypatch, tmp_path, capsys
):
    module = _module("resolve_protected_document_release.py")
    runtime = {
        "environment": "production",
        "google_cloud_project": "hushh-pda",
        "protected_document_delivery": False,
        "document_delivery_bucket": "hushh-pda-document-delivery",
        "document_delivery_bucket_identity": "a" * 64,
        "drive_document_sharing": "false",
        "unrelated_secret": "sentinel-do-not-print",
    }
    original = dict(runtime)
    monkeypatch.setattr(
        module.subprocess,
        "run",
        lambda *_args, **_kwargs: subprocess.CompletedProcess([], 0, json.dumps(runtime), ""),
    )
    output = tmp_path / "github-output"
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "resolve",
            "--project",
            "hushh-pda",
            "--environment",
            "production",
            "--github-output",
            str(output),
        ],
    )
    assert module.main() == 0
    assert json.loads(capsys.readouterr().out) == {"configured": True, "enabled": False}
    assert output.read_text() == "configured=true\nenabled=false\n"
    assert runtime == original
    assert module.resolve({}, project="hushh-pda", environment="production") == {
        "configured": False,
        "enabled": False,
    }
    with pytest.raises(ValueError):
        module.resolve(runtime, project="hushh-pda-uat", environment="uat")


@pytest.fixture
def reader_repository(monkeypatch, tmp_path):
    module = _module("resolve_protected_document_release.py")
    monkeypatch.chdir(tmp_path)

    def git(*args):
        return subprocess.run(  # noqa: S603 -- Fixed synthetic Git fixture operations; no shell or external input.
            ["git", *args], capture_output=True, text=True, check=True
        ).stdout.strip()

    git("init", "-q")
    git("config", "user.name", "Reader Compatibility Test")
    git("config", "user.email", "reader@example.test")
    (tmp_path / "old").write_text("pre-reader")
    git("add", ".")
    git("commit", "-qm", "Old application")
    old = git("rev-parse", "HEAD")
    for relative in module.READER_FILES:
        source = tmp_path / relative
        source.parent.mkdir(parents=True, exist_ok=True)
        source.write_text("reader contract v1")
    git("add", ".")
    git("commit", "-qm", "Reader implementation")
    reader = git("rev-parse", "HEAD")
    assert module.reader_supported(reader, reader)
    assert not module.reader_supported(old, reader)
    return module, old, reader, git


def test_effective_intake_off_requires_known_api_absence_or_literal_false(reader_repository):
    module, old, reader, _git = reader_repository
    # A mutable :latest payload cannot prove a running process has intake off.
    backend = {"metadata": {"labels": {"deploy-sha": old}}, "spec": {"containers": []}}
    assert module._serving_intake_off("hushh-pda", backend, reader)
    backend["metadata"]["labels"]["deploy-sha"] = "f" * 40
    assert not module._serving_intake_off("hushh-pda", backend, reader)
    backend["metadata"]["labels"]["deploy-sha"] = reader
    assert not module._serving_intake_off("hushh-pda", backend, reader)
    flag = {
        "name": "PROTECTED_DOCUMENT_DELIVERY_ENABLED",
        "valueFrom": {"secretKeyRef": {"name": "runtime", "key": "latest"}},
    }
    backend["spec"]["containers"] = [{"env": [flag]}]
    assert not module._serving_intake_off("hushh-pda", backend, reader)
    flag.pop("valueFrom")
    flag["value"] = "false"
    assert module._serving_intake_off("hushh-pda", backend, reader)
    flag["value"] = "true"
    assert not module._serving_intake_off("hushh-pda", backend, reader)


def test_hosted_reader_target_and_rollback_use_actual_source_not_current_tooling(
    monkeypatch, tmp_path, reader_repository
):
    module, old, reader, git = reader_repository
    previous = {
        service: {"revision": service + "-old", "sha": old, "image": "image@sha256:" + "a" * 64}
        for service in module.SERVICES
    }
    monkeypatch.setattr(
        module,
        "_previous_sources",
        lambda _project: ({name: dict(value) for name, value in previous.items()}, None),
    )
    monkeypatch.setattr(module, "_serving_intake_off", lambda *_args: True)
    monkeypatch.setattr(module, "_database_empty", lambda _project, **_kwargs: True)
    active = {"configured": True, "enabled": True}
    closed = {**active, "enabled": False}
    with pytest.raises(ValueError, match="reader-capable target"):
        module.verify_readers(closed, project="hushh-pda", target=old, ancestor=reader)
    with pytest.raises(ValueError, match="rollback baseline"):
        module.verify_readers(active, project="hushh-pda", target=reader, ancestor=reader)
    bootstrap = module.verify_readers(closed, project="hushh-pda", target=reader, ancestor=reader)
    assert bootstrap["bootstrapEmpty"] is True
    module.assert_rollback(
        bootstrap, project="hushh-pda", service="hushh-webapp", revision="hushh-webapp-old"
    )
    monkeypatch.setattr(
        module, "_database_empty", lambda _project, **kwargs: kwargs.get("background_only", False)
    )
    with pytest.raises(ValueError, match="no longer empty"):
        module.assert_rollback(
            bootstrap, project="hushh-pda", service="hushh-webapp", revision="hushh-webapp-old"
        )
    with pytest.raises(ValueError, match="rollback baseline"):
        module.verify_readers(closed, project="hushh-pda", target=reader, ancestor=reader)
    for value in previous.values():
        value["sha"] = reader
    ready = module.verify_readers(active, project="hushh-pda", target=reader, ancestor=reader)
    assert ready["bootstrapEmpty"] is False
    assert all(value["readerCompatible"] for value in ready["previous"].values())
    with pytest.raises(ValueError, match="verified baseline"):
        module.assert_rollback(
            ready, project="hushh-pda", service="hushh-webapp", revision="unrelated"
        )
    # Descending from the feature commit is insufficient if the route is gone.
    (tmp_path / module.READER_FILES[1]).unlink()
    git("add", ".")
    git("commit", "-qm", "Remove reader route")
    assert not module.reader_supported(git("rev-parse", "HEAD"), reader)


def test_verify_readers_admits_retired_absent_drive_worker_while_keeping_present_and_core_guards(
    monkeypatch, reader_repository
):
    module, old, reader, _git = reader_repository
    active = {"configured": True, "enabled": True}
    monkeypatch.setattr(module, "background_reader_supported", lambda _sha: True)
    monkeypatch.setattr(module, "_serving_intake_off", lambda *_args: False)
    monkeypatch.setattr(module, "_database_empty", lambda _project, **_kwargs: False)

    retired_previous = {
        "consent-protocol": {
            "revision": "consent-protocol-cur",
            "sha": reader,
            "image": "image@sha256:" + "a" * 64,
        },
        "hushh-webapp": {
            "revision": "hushh-webapp-cur",
            "sha": reader,
            "image": "image@sha256:" + "b" * 64,
        },
        "consent-protocol-drive-worker": {"revision": "", "sha": "", "image": ""},
    }
    monkeypatch.setattr(
        module,
        "_previous_sources",
        lambda _project: ({k: dict(v) for k, v in retired_previous.items()}, None),
    )
    report = module.verify_readers(active, project="hushh-pda-uat", target=reader, ancestor=reader)
    assert report["bootstrapEmpty"] is False
    assert report["previous"]["consent-protocol-drive-worker"]["retired"] is True
    assert report["previous"]["consent-protocol-drive-worker"]["readerCompatible"] is True

    # Negative control 1: a present Drive worker on an old non-reader SHA still fails closed.
    present_old_worker = {
        **retired_previous,
        "consent-protocol-drive-worker": {
            "revision": "consent-protocol-drive-worker-old",
            "sha": old,
            "image": "image@sha256:" + "c" * 64,
        },
    }
    monkeypatch.setattr(
        module,
        "_previous_sources",
        lambda _project: ({k: dict(v) for k, v in present_old_worker.items()}, None),
    )
    with pytest.raises(ValueError, match="rollback baseline"):
        module.verify_readers(active, project="hushh-pda-uat", target=reader, ancestor=reader)

    # Negative control 2: a missing core service (backend or frontend) still fails closed.
    missing_core = {
        **retired_previous,
        "hushh-webapp": {"revision": "", "sha": "", "image": ""},
    }
    monkeypatch.setattr(
        module,
        "_previous_sources",
        lambda _project: ({k: dict(v) for k, v in missing_core.items()}, None),
    )
    with pytest.raises(ValueError, match="rollback baseline"):
        module.verify_readers(active, project="hushh-pda-uat", target=reader, ancestor=reader)


def test_hosted_only_serving_drain_preserves_legacy_drive_off():
    module = _module("resolve_prod_release_mode.py")
    revision = {
        "spec": {
            "containers": [
                {
                    "env": [
                        {"name": "HUSHH_DEPLOY_ENV", "value": "production"},
                        {"name": "DRIVE_WORK_DRAIN_ENABLED", "value": "true"},
                        {
                            "name": "BACKEND_RUNTIME_CONFIG_JSON",
                            "valueFrom": {
                                "secretKeyRef": {"name": "BACKEND_RUNTIME_CONFIG_JSON_DRIVE_123_1"}
                            },
                        },
                    ]
                }
            ]
        }
    }
    runtime = {
        "environment": "production",
        "google_cloud_project": "hushh-pda",
        **dict.fromkeys(module.DRIVE_FLAGS, "false"),
        "protected_document_delivery": False,
        "document_delivery_bucket": "hushh-pda-document-delivery",
        "document_delivery_bucket_identity": "a" * 64,
    }
    assert module.resolve_mode(
        requested_mode="preserve", backend_deploy=True, revision=revision, runtime=runtime
    ) == (False, False)
    runtime["document_delivery_bucket_identity"] = "invalid"
    with pytest.raises(module.DriveReleaseStateError):
        module.resolve_mode(
            requested_mode="preserve", backend_deploy=True, revision=revision, runtime=runtime
        )
    runtime["document_delivery_bucket_identity"] = "a" * 64
    runtime["google_drive_live"] = "true"
    with pytest.raises(module.DriveReleaseStateError):
        module.resolve_mode(
            requested_mode="preserve", backend_deploy=True, revision=revision, runtime=runtime
        )


@pytest.mark.parametrize("value", ["true", "false", "invalid", "duplicate", "legacy"])
def test_protected_intake_is_pinned_on_the_revision(value: str) -> None:
    config = yaml.safe_load((ROOT / "deploy/backend.cloudbuild.yaml").read_text())
    step = next(s for s in config["steps"] if s.get("id") == "deploy-backend")
    packed = next(e for e in step["env"] if e.startswith("_DRIVE_WORK_DRAIN_SETTINGS="))
    defaults = {**config["substitutions"], "_PROTECTED_DOCUMENT_DELIVERY_ENABLED": value}
    rendered = re.sub(r"\$\{(_[A-Z0-9_]+)\}", lambda m: defaults[m[1]], packed).split("=", 1)[1]
    if value == "legacy":
        rendered = rendered.replace(",protected_documents=legacy", "")
    if value == "duplicate":
        rendered = rendered.replace(
            "protected_documents=duplicate", "protected_documents=false,protected_documents=true"
        )
    script = (ROOT / "scripts/deploy/backend-deploy.sh").read_text()
    start = script.index('_PKM_ANSWER_REQUESTS_ENABLED=""')
    parser = script[start : script.index("# Every added control", start)]
    result = subprocess.run(  # noqa: S603 -- Authored parser, synthetic settings, no provider commands.
        ["bash", "-c", parser + '\nprintf "%s" "${_PROTECTED_DOCUMENT_DELIVERY_ENABLED}"'],
        env={**os.environ, "_DRIVE_WORK_DRAIN_SETTINGS": rendered},
        text=True,
        capture_output=True,
        check=False,
    )
    if value in ("invalid", "duplicate"):
        assert result.returncode != 0
        assert result.stdout == ""
    else:
        assert result.returncode == 0, result.stderr
        assert result.stdout == ("false" if value == "legacy" else value)
    assert (
        'append_optional_env "PROTECTED_DOCUMENT_DELIVERY_ENABLED" "${_PROTECTED_DOCUMENT_DELIVERY_ENABLED}"'
        in script
    )
    assert config["substitutions"]["_PROTECTED_DOCUMENT_DELIVERY_ENABLED"] == "false"


@pytest.fixture
def manual_rollback_target(monkeypatch, reader_repository):
    module, old, reader, _git = reader_repository
    target = cloudrun_revision(name="hushh-webapp-target", service="hushh-webapp", sha=reader)
    calls = []

    def cloud(*args):
        calls.append(args)
        assert args[:4] == ("run", "revisions", "describe", "hushh-webapp-target")
        assert "--project=hushh-pda" in args and "--region=us-central1" in args
        return json.dumps(target)

    monkeypatch.setattr(module, "_cloud", cloud)
    return module, old, reader, target, calls


def test_manual_reader_rollback_requires_no_bootstrap_exception(
    monkeypatch, manual_rollback_target
):
    module, _old, reader, _target, calls = manual_rollback_target

    def background_inventory(_project, *, background_only=False):
        assert background_only, "A v1 target still reads v1 retained contracts"
        return True

    monkeypatch.setattr(module, "_previous_sources", lambda _project: ({}, None))
    monkeypatch.setattr(module, "_database_empty", background_inventory)
    module.assert_manual_rollback(
        project="hushh-pda", service="hushh-webapp", revision="hushh-webapp-target", ancestor=reader
    )
    assert len(calls) == 1


@pytest.mark.parametrize("intake_off,empty", [(True, True), (True, False), (False, True)])
def test_manual_old_reader_rechecks_live_intake_and_inventory(
    monkeypatch, manual_rollback_target, intake_off, empty
):
    module, old, reader, target, calls = manual_rollback_target
    target["metadata"]["labels"]["deploy-sha"] = old
    backend, checks = {"metadata": {"labels": {"deploy-sha": reader}}}, []
    monkeypatch.setattr(module, "_previous_sources", lambda project: ({}, backend))

    def off(project, current, ancestor):
        assert (project, current, ancestor) == ("hushh-pda", backend, reader)
        checks.append("intake")
        return intake_off

    def inventory(project, *, background_only=False):
        assert project == "hushh-pda"
        if background_only:
            return True
        checks.append("inventory")
        return empty

    monkeypatch.setattr(module, "_serving_intake_off", off)
    monkeypatch.setattr(module, "_database_empty", inventory)
    arguments = dict(
        project="hushh-pda", service="hushh-webapp", revision="hushh-webapp-target", ancestor=reader
    )
    if intake_off and empty:
        module.assert_manual_rollback(**arguments)
        # An earlier successful check cannot authorize a later issued copy.
        empty = False
    with pytest.raises(ValueError, match="remove issued document readers"):
        module.assert_manual_rollback(**arguments)
    assert checks == (["intake", "inventory"] * len(calls) if intake_off else ["intake"])


@pytest.mark.parametrize("invalid", ["service", "name", "sha", "unknown", "image"])
def test_manual_rollback_refuses_wrong_revision_or_mutable_provenance(
    monkeypatch, manual_rollback_target, invalid
):
    module, _old, reader, target, _calls = manual_rollback_target
    if invalid == "service":
        target["metadata"]["labels"]["serving.knative.dev/service"] = "consent-protocol"
    elif invalid == "name":
        target["metadata"]["name"] = "hushh-webapp-other"
    elif invalid == "sha":
        target["metadata"]["labels"]["deploy-sha"] = "f" * 39
    elif invalid == "unknown":
        target["metadata"]["labels"]["deploy-sha"] = "f" * 40
    else:
        target["spec"]["containers"][0]["image"] = "image:latest"
    monkeypatch.setattr(module, "_previous_sources", lambda _project: ({}, None))
    monkeypatch.setattr(module, "_serving_intake_off", lambda *_args: True)
    monkeypatch.setattr(module, "_database_empty", lambda _project, **_kwargs: True)
    with pytest.raises(ValueError):
        module.assert_manual_rollback(
            project="hushh-pda",
            service="hushh-webapp",
            revision="hushh-webapp-target",
            ancestor=reader,
        )


@pytest.mark.parametrize("flag", ["true", "false"])
def test_manual_nonreader_backend_must_itself_keep_intake_off(
    monkeypatch, tmp_path, reader_repository, flag
):
    module, _old, reader, git = reader_repository
    (tmp_path / module.READER_FILES[1]).unlink()
    git("add", ".")
    git("commit", "-qm", "Remove frontend reader while retaining API")
    sha = git("rev-parse", "HEAD")
    assert not module.reader_supported(sha, reader)
    target = cloudrun_revision(
        name="consent-protocol-target", service="consent-protocol", sha=sha, intake="false"
    )
    current = json.loads(json.dumps(target))
    target["spec"]["containers"][0]["env"][0]["value"] = flag
    monkeypatch.setattr(module, "_cloud", lambda *_args: json.dumps(target))
    monkeypatch.setattr(module, "_previous_sources", lambda _project: ({}, current))
    monkeypatch.setattr(module, "_database_empty", lambda _project, **_kwargs: True)
    arguments = dict(
        project="hushh-pda",
        service="consent-protocol",
        revision="consent-protocol-target",
        ancestor=reader,
    )
    if flag == "true":
        with pytest.raises(ValueError, match="target can issue document copies"):
            module.assert_manual_rollback(**arguments)
    else:
        module.assert_manual_rollback(**arguments)


def test_manual_shell_blocks_traffic_on_denial_and_detects_missing_guard(tmp_path):
    tools = tmp_path / "bin"
    tools.mkdir()
    guard_args = tmp_path / "guard-args"
    gcloud_calls = tmp_path / "gcloud-calls"
    mutation = tmp_path / "traffic-mutation"
    live_service = json.dumps(
        {"status": {"traffic": [{"revisionName": "hushh-webapp-target", "percent": 100}]}}
    )
    live_revision = json.dumps(
        {
            "metadata": {"labels": {}},
            "spec": {"containers": [{"env": [{"name": "HUSHH_TRAFFIC_POSTURE", "value": "live"}]}]},
        }
    )
    stage_dark_revision = json.dumps(
        {
            "metadata": {"labels": {}},
            "spec": {
                "containers": [{"env": [{"name": "HUSHH_TRAFFIC_POSTURE", "value": "stage_dark"}]}]
            },
        }
    )
    programs = {
        "deny-python": '#!/bin/sh\nprintf "%s\\n" "$@" > "$GUARD_ARGS"\nexit 47\n',
        "gcloud": (
            "#!/bin/sh\n"
            'printf "%s\\n" "$*" >> "$GCLOUD_CALLS"\n'
            'case "$1 $2 $3" in\n'
            '  "run services describe") printf "%s\\n" "$MOCK_SERVICE_JSON" ;;\n'
            '  "run revisions describe") printf "%s\\n" "$MOCK_REVISION_JSON" ;;\n'
            '  "run services update-traffic") printf "%s\\n" "$@" > "$TRAFFIC_MUTATION" ;;\n'
            "  *) exit 99 ;;\n"
            "esac\n"
        ),
        "git": '#!/bin/sh\nprintf "%s\\n" "' + "a" * 40 + '"\n',
    }
    for name, source in programs.items():
        executable = tools / name
        executable.write_text(source)
        executable.chmod(0o755)
    environment = {
        **os.environ,
        "PATH": str(tools) + os.pathsep + os.environ["PATH"],
        "PROTOCOL_PYTHON": str(tools / "deny-python"),
        "GCP_PROJECT_ID": "hushh-pda",
        "HUSHH_DOCUMENT_MANUAL_ROLLBACK_GUARD": "true",
        "HUSHH_DOCUMENT_READER_GUARD_REPORT": "",
        "GUARD_ARGS": str(guard_args),
        "GCLOUD_CALLS": str(gcloud_calls),
        "TRAFFIC_MUTATION": str(mutation),
        "MOCK_SERVICE_JSON": live_service,
        "MOCK_REVISION_JSON": live_revision,
    }

    def execute(script, region="us-central1"):
        return subprocess.run(  # noqa: S603 -- Authored shell with fixed synthetic target and fake cloud/guard executables.
            ["bash", str(script), "hushh-webapp", region, "hushh-webapp-target"],
            cwd=ROOT,
            env=environment,
            text=True,
            capture_output=True,
            check=False,
        )

    def assert_denied(script):
        result = execute(script)
        assert result.returncode == 47, result.stderr
        assert not mutation.exists()
        assert not gcloud_calls.exists()
        arguments = guard_args.read_text().splitlines()
        assert "--manual-rollback" in arguments
        assert arguments[arguments.index("--required-ancestor") + 1] == "a" * 40

    script = ROOT / "scripts/ci/cloudrun-rollback.sh"
    assert_denied(script)
    guard_args.unlink()
    for flag, project, region in (
        ("TRUE", "hushh-pda", "us-central1"),
        ("true", "untrusted-project", "us-central1"),
        ("true", "hushh-pda", "europe-west1"),
    ):
        environment.update(HUSHH_DOCUMENT_MANUAL_ROLLBACK_GUARD=flag, GCP_PROJECT_ID=project)
        assert execute(script, region).returncode != 0
        assert not mutation.exists() and not gcloud_calls.exists() and not guard_args.exists()
    environment.update(HUSHH_DOCUMENT_MANUAL_ROLLBACK_GUARD="true", GCP_PROJECT_ID="hushh-pda")
    source = script.read_text()
    broken = tmp_path / "unguarded-rollback.sh"
    broken.write_text(
        source[: source.index("manual_reader_guard=")] + source[source.index("cmd=(") :]
    )

    # Even without the reader guard, the pre-traffic posture check blocks stage_dark revisions.
    environment["MOCK_REVISION_JSON"] = stage_dark_revision
    blocked = execute(broken)
    assert blocked.returncode != 0
    assert "HUSHH_TRAFFIC_POSTURE=stage_dark" in blocked.stderr
    assert not mutation.exists()
    blocked_calls = gcloud_calls.read_text().splitlines()
    assert len(blocked_calls) == 2
    assert blocked_calls[0].startswith("run services describe hushh-webapp ")
    assert blocked_calls[1].startswith("run revisions describe hushh-webapp-target ")
    gcloud_calls.unlink()

    environment["MOCK_REVISION_JSON"] = live_revision
    with pytest.raises(AssertionError):
        assert_denied(broken)
    calls = gcloud_calls.read_text().splitlines()
    assert len(calls) == 3
    assert calls[0].startswith("run services describe hushh-webapp ")
    assert calls[1].startswith("run revisions describe hushh-webapp-target ")
    assert calls[2].startswith("run services update-traffic hushh-webapp ")
    assert mutation.read_text().splitlines()[:4] == [
        "run",
        "services",
        "update-traffic",
        "hushh-webapp",
    ]
    assert not guard_args.exists()


def test_every_manual_rollback_job_installs_and_uses_the_reader_guard():
    jobs = yaml.safe_load((ROOT / ".github/workflows/rollback.yml").read_text())["jobs"]
    assert set(jobs) == {"deployment-security", "rollback-uat", "rollback-production"}
    for name in ["rollback-uat", "rollback-production"]:
        job = jobs[name]
        assert "deployment-security" in job["needs"]
        assert job["env"]["HUSHH_DOCUMENT_MANUAL_ROLLBACK_GUARD"] == "true"
        steps = job["steps"]
        setup = next(
            i for i, step in enumerate(steps) if "psycopg2-binary==" in step.get("run", "")
        )
        assert "cloud-sql-proxy" in steps[setup]["run"]
        assert "PROTOCOL_PYTHON=" in steps[setup]["run"]
        rollbacks = [
            (i, step) for i, step in enumerate(steps) if step.get("id", "").startswith("rollback-")
        ]
        expected_rollbacks = {"rollback-backend", "rollback-frontend"}
        if name == "rollback-uat":
            expected_rollbacks.add("rollback-drive-worker")
        assert {step["id"] for _, step in rollbacks} == expected_rollbacks
        for index, step in rollbacks:
            assert index > setup
            assert "scripts/ci/cloudrun-rollback.sh" in step["run"]
            assert "HUSHH_DOCUMENT_MANUAL_ROLLBACK_GUARD" not in step.get("env", {})
        assert all("update-traffic" not in step.get("run", "") for step in steps)


@pytest.mark.parametrize(
    ("environment", "overrides", "accepted"),
    [
        ("uat", {}, True),
        ("production", {"BACKEND_REVISION": "consent-protocol-known-good"}, True),
        ("uat", {"FRONTEND_REVISION": '"; touch should-not-run; #'}, False),
        ("production", {"BACKEND_REVISION": "consent-protocol-r1=100,other-r1"}, False),
        ("production", {"BACKEND_REVISION": "hushh-webapp-target"}, False),
        ("uat", {"BACKEND_REVISION": "consent-protocol-drive-worker-00001-abc"}, False),
        ("uat", {"FRONTEND_REVISION": "hushh-webapp-00123-abc\nrevision=other"}, False),
        ("production", {"ROLLBACK_SCOPE": "ALL"}, False),
        ("production", {"ROLLBACK_SCOPE": "drive-worker"}, False),
        ("uat", {"ROLLBACK_SCOPE": "drive-worker"}, False),
        (
            "uat",
            {
                "ROLLBACK_SCOPE": "drive-worker",
                "WORKER_REVISION": "consent-protocol-drive-worker-00001-abc",
            },
            True,
        ),
        ("uat", {"ROLLBACK_REASON": " \r\n "}, False),
    ],
)
def test_manual_rollback_validates_inputs_before_cloud_auth(environment, overrides, accepted):
    job = yaml.safe_load((ROOT / ".github/workflows/rollback.yml").read_text())["jobs"][
        f"rollback-{environment}"
    ]
    steps = job["steps"]
    validate = next(step for step in steps if step["name"] == "Validate rollback dispatch inputs")
    assert steps.index(validate) < next(
        i for i, step in enumerate(steps) if step.get("id") == "gcp-auth"
    )
    assert all("${{ inputs." not in step.get("run", "") for step in steps)
    assert all("${{ github.event.inputs." not in step.get("run", "") for step in steps)
    result = subprocess.run(  # noqa: S603 -- Execute the authored preflight only, with synthetic inputs.
        ["bash", "-e", "-c", validate["run"]],
        cwd=ROOT,
        env={
            **os.environ,
            "ROLLBACK_SCOPE": "all",
            "BACKEND_REVISION": "",
            "FRONTEND_REVISION": "",
            "WORKER_REVISION": "",
            "ROLLBACK_REASON": 'Correct a regression: `literal` "$(false)"',
            **overrides,
        },
        capture_output=True,
        text=True,
        check=False,
    )
    assert (result.returncode == 0) is accepted, result.stderr


@pytest.mark.parametrize("environment", ["uat", "production"])
def test_manual_rollback_summary_keeps_free_text_literal(environment, tmp_path):
    jobs = yaml.safe_load((ROOT / ".github/workflows/rollback.yml").read_text())["jobs"]
    job = jobs[f"rollback-{environment}"]
    summary = next(step for step in job["steps"] if step["name"] == "Rollback summary")
    assert job["env"]["ROLLBACK_REASON"] == "${{ inputs.reason }}"
    marker = tmp_path / "injected"
    reason = f'"$(touch {marker})"\r\n## false heading\r```\n[link](https://example.com)'
    output = tmp_path / "summary"
    result = subprocess.run(  # noqa: S603 -- Execute the real summary script with synthetic inputs.
        ["bash", "-e", "-c", summary["run"]],
        env={
            **os.environ,
            "GITHUB_STEP_SUMMARY": str(output),
            "GITHUB_ACTOR": "operator",
            "ROLLBACK_ENVIRONMENT": environment,
            "ROLLBACK_SCOPE": "all",
            "ROLLBACK_REASON": reason,
        },
        check=False,
    )
    assert result.returncode == 0
    assert not marker.exists()
    assert output.read_text().endswith(
        "\nReason\n\n" + "".join(f"    {line}\n" for line in reason.splitlines())
    )
