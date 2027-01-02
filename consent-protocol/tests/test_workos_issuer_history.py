# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
"""Authenticated original issuer observations survive canonical revision retirement."""

import copy
import importlib
import os
import subprocess
from unittest.mock import MagicMock

import pytest
import yaml
from helpers.phone_rollback_release import ROOT
from helpers.phone_rollback_release import closed_workos as closed_workos
from helpers.workos_observations import (
    discovery_ports,
    original_ports,
    original_receipt_case,
    restoration_observation,
    sealed_cold_case,
)

pytestmark = pytest.mark.feature_auth_reliability


@pytest.fixture(autouse=True)
def workos_paths(monkeypatch):
    monkeypatch.syspath_prepend(str(ROOT / "scripts/ci"))
    monkeypatch.syspath_prepend(str(ROOT / "deploy/phone"))


def test_workos_archive_callers_receive_the_scoped_workflow_token(tmp_path):
    workflow = yaml.safe_load((ROOT / ".github/workflows/deploy-production.yml").read_text())
    callers = []
    for job in workflow["jobs"].values():
        for step in job.get("steps", []):
            if "deploy/phone/workos_rollout.py" in step.get("run", ""):
                env = {**workflow.get("env", {}), **job.get("env", {}), **step.get("env", {})}
                callers.append((step, env))
    step, env = next(
        (step, env)
        for step, env in callers
        if step["name"] == "Qualify WorkOS non-activation before production mutation"
    )
    python = tmp_path / "qualified-python"
    python.write_text(
        '#!/bin/sh\n[ "${GH_TOKEN:-}" = "synthetic-actions-read-token" ] || exit 17\n'
    )
    python.chmod(0o755)
    script = (
        step["run"]
        .replace("${{ env.PROTOCOL_PYTHON }}", str(python))
        .replace("${{ env.GCP_PROJECT_ID }}", "hushh-pda")
    )
    runtime_env = {"PATH": os.environ["PATH"], "RESTORATION_SOURCE": "d" * 40}
    if env.get("GH_TOKEN") in {"${{ github.token }}", "${{ secrets.GITHUB_TOKEN }}"}:
        runtime_env["GH_TOKEN"] = "synthetic-actions-read-token"
    result = subprocess.run(  # noqa: S603 -- authored workflow, hermetic Python/token port.
        ["bash", "-euc", script], env=runtime_env, capture_output=True, timeout=10
    )
    assert result.returncode == 0, "Archive lookup requires the current workflow token"
    assert all(
        env.get("GH_TOKEN") in {"${{ github.token }}", "${{ secrets.GITHUB_TOKEN }}"}
        for _, env in callers
    )


@pytest.mark.parametrize(
    "defect",
    [
        None,
        "newer_event",
        "new_source",
        "new_issuer",
        "creation",
        "uid",
        "reappeared",
        "birth_open",
        "birth_missing",
        "birth_secret",
        "truncated",
        "retained_only",
        "other_flag",
        "row",
        "anchor",
    ],
)
@pytest.mark.parametrize("kind", ["restoration", "operational"])
def test_retired_restoration_observation_never_replaces_unknown_or_contrary_history(
    closed_workos, defect, kind
):
    module = closed_workos
    historical, observation, event, template = restoration_observation(module)
    key = "historical_observation"
    if kind == "operational":
        import operational_workos_observation as historical

        observation["row"].update(revision=historical.REVISION, created_at=historical.CREATED)
        template["metadata"]["name"] = historical.REVISION
        event["timestamp"] = "2026-10-27T04:00:00Z"
        key = "operational_observation"
    source = observation["row"]["source"]
    options = dict(
        project="hushh-pda",
        until="2026-10-29T06:00:00Z",
        restoration_sha=source,
        check=lambda sha: True,
        **{key: observation},
    )
    inventory = {}
    events = [event]
    if defect == "newer_event":
        event["timestamp"] = "2026-10-28T00:00:00Z"
    elif defect == "new_source":
        template["metadata"]["labels"]["deploy-sha"] = "a" * 40
    elif defect == "new_issuer":
        template["metadata"]["name"] = "consent-protocol-unknown"
    elif defect == "creation":
        template["metadata"]["creationTimestamp"] = "2026-10-27T01:33:00Z"
    elif defect == "uid":
        template["metadata"]["uid"] = "unrecorded-incarnation"
    elif defect == "reappeared":
        inventory[historical.REVISION] = observation["row"]
    elif defect in {"birth_open", "birth_missing", "birth_secret"}:
        flags = (
            [] if defect == "birth_missing" else [{"name": "WORKOS_SSO_ENABLED", "value": "true"}]
        )
        if defect == "birth_secret":
            flags = [
                {"name": "WORKOS_SSO_ENABLED", "valueFrom": {"secretKeyRef": {"name": "mutable"}}}
            ]
        template["spec"]["containers"][0]["env"] = flags
        event["protoPayload"]["response"] = {
            "kind": "Service",
            "spec": {"template": template},
            "status": {"latestCreatedRevisionName": historical.REVISION},
        }
    elif defect == "truncated":
        events *= module.LIMIT
    elif defect == "retained_only":
        options["require_retained"] = True
    elif defect == "other_flag":
        options["flag"] = "AUTH_PHONE_RECOVERY_ENABLED"
    elif defect == "row":
        observation["row"]["direct_sso_false"] = 1
    elif defect == "anchor":
        observation["source_anchor"] = "b" * 40
    if defect:
        with pytest.raises(ValueError):
            module.review_history(events, inventory, **options)
    else:
        # Negative control: these redacted requests alone never established closure.
        with pytest.raises(ValueError, match="historical_issuer"):
            module.review_history(
                events,
                inventory,
                **{k: v for k, v in options.items() if k != key},
            )
        assert module.review_history(events, inventory, **options) == 1
        assert inventory == {}


@pytest.mark.parametrize("failure", [None, "database", "inventory_changed", "unavailable_archive"])
def test_workos_preserved_observation_keeps_fresh_database_and_inventory_gates(
    closed_workos, monkeypatch, failure
):
    module = closed_workos
    historical, observation, event, _ = restoration_observation(module)
    source = observation["row"]["source"]
    monkeypatch.setattr(module, "_capable", lambda *_: True)
    inventories = iter([{}, {"changed": {}} if failure == "inventory_changed" else {}])
    monkeypatch.setattr(module, "_revisions", lambda *_: next(inventories))
    monkeypatch.setattr(
        module, "_document", lambda command: [] if "system_event" in command[3] else [event]
    )
    database = MagicMock(return_value={"memberships_empty": True, "sso_receipts_empty": True})
    if failure == "database":
        database.side_effect = ValueError("workos_mutation_authority_already_exists")
    monkeypatch.setattr(module, "database_evidence", database)
    loader = MagicMock(return_value=copy.deepcopy(observation))
    if failure == "unavailable_archive":
        loader.side_effect = ValueError("workos_historical_observation_unqualified")
    monkeypatch.setattr(historical, "load", loader)
    if failure:
        with pytest.raises(ValueError):
            module.qualify("hushh-pda", source)
    else:
        receipt = module.qualify("hushh-pda", source)
        assert receipt["qualification"] == "passed" and receipt["revisions"] == []
        assert receipt["audit_event_count"] == 1
        assert receipt["historical_observation"] == {
            **observation["provenance"],
            "reused_revision_count": 1,
        }
        assert receipt["sso_activation_qualified"] is False
    loader.assert_called_once_with(source)
    assert database.call_count == (0 if failure == "unavailable_archive" else 1)


@pytest.mark.parametrize(
    "defect",
    [
        None,
        "attempt",
        "workflow",
        "failed",
        "artifact",
        "digest",
        "member",
        "source",
        "row",
        "duplicate",
        "closure",
        "step",
        "captured",
        "authority",
        "refresh",
    ],
)
def test_preserved_workos_observation_authenticates_exact_original_receipt(
    closed_workos, monkeypatch, defect
):
    case = original_receipt_case(closed_workos)
    historical, observation, source = case.historical, case.observation, case.source
    run, artifact, receipt, step = case.run, case.artifact, case.receipt, case.step
    if defect == "attempt":
        run["run_attempt"] += 1
    elif defect == "workflow":
        run["head_sha"] = "a" * 40
    elif defect == "failed":
        run["conclusion"] = "failure"
    elif defect == "artifact":
        artifact["id"] += 1
    elif defect == "digest":
        artifact["digest"] = "sha256:" + "a" * 64
    elif defect == "source":
        receipt["restoration_source"] = "a" * 40
    elif defect == "row":
        receipt["revisions"][0]["created_at"] = "2026-10-27T01:33:00Z"
    elif defect == "duplicate":
        receipt["revisions"] *= 2
    elif defect == "closure":
        receipt["revisions"][0]["direct_sso_false"] = False
    elif defect == "step":
        step["conclusion"] = "skipped"
    elif defect == "captured":
        receipt["captured_at"] = "2026-10-27T08:54:30Z"
    owner, continuation = original_ports(case, monkeypatch, defect)
    if defect:
        with pytest.raises(ValueError):
            historical.load(source)
    else:
        result = historical.load(source)
        assert result["row"] == observation["row"]
        assert result["provenance"]["artifact_digest"] == historical.DIGEST
        owner.serving_reference.assert_called_once()
        assert (
            owner.serving_reference.call_args.kwargs["manual_validator"]
            is historical.historical_manual
        )
        continuation.manual.assert_not_called()
        assert continuation.fresh_run.call_count == 2


@pytest.fixture
def sealed_workos_case(monkeypatch):
    return sealed_cold_case(monkeypatch)


@pytest.mark.parametrize(
    "defect",
    [
        None,
        "summary",
        "digest",
        "scope",
        "source",
        "flag",
        "duplicate",
        "carried_only",
        "uid",
        "snapshot_source",
        "database",
        "step",
        "timestamp",
        "upload",
    ],
)
def test_sealed_cold_workos_observation_preserves_only_original_direct_evidence(
    sealed_workos_case, defect
):
    state = sealed_workos_case
    receipt = state.report.get("receipt")
    assert receipt is not None, "Cold proof must retain its full original WorkOS receipt"
    if defect == "summary":
        state.report.pop("receipt")
    elif defect == "scope":
        receipt["project"] = "hushh-pda-uat"
    elif defect == "source":
        receipt["revisions"][0]["source"] = "b" * 40
    elif defect == "flag":
        receipt["revisions"][0]["direct_sso_false"] = 1
    elif defect == "duplicate":
        receipt["revisions"] *= 2
    elif defect == "carried_only":
        receipt["historical_observation"]["row"] = receipt["revisions"].pop()
    elif defect == "uid":
        state.anchor["sealed_boundary"]["installed_schema"]["snapshot"]["revisions"][
            state.module.REVISION
        ].pop("uid")
    elif defect == "snapshot_source":
        state.anchor["sealed_boundary"]["installed_schema"]["snapshot"]["revisions"][
            state.module.REVISION
        ]["source"] = "b" * 40
    elif defect == "database":
        receipt["database"]["memberships_empty"] = False
    elif defect == "step":
        state.job["steps"][0]["conclusion"] = "skipped"
    elif defect == "timestamp":
        receipt["captured_at"] = "2026-10-29T06:00:16Z"
    elif defect == "upload":
        state.artifact["created_at"] = "2026-10-29T06:00:14Z"
    state.report["digest"] = (
        "changed"
        if defect == "digest"
        else importlib.import_module("production_backend_successor_proof").digest(receipt)
    )
    if defect:
        with pytest.raises((ValueError, KeyError)):
            state.module.from_anchor(state.anchor, state.source, state.job, state.artifact)
    else:
        observed = state.module.from_anchor(state.anchor, state.source, state.job, state.artifact)
        assert observed["row"] == receipt["revisions"][0]
        assert observed["revision_uid"] == "original-revision-uid"
        assert observed["provenance"]["origin"] == state.anchor["origin"]
        event = {
            "timestamp": "2026-10-27T11:07:48Z",
            "resource": {"labels": {"service_name": "consent-protocol"}},
            "logName": "projects/hushh-pda/logs/cloudaudit.googleapis.com%2Factivity",
            "protoPayload": {
                "serviceName": "run.googleapis.com",
                "methodName": "/Services.ReplaceService",
                "request": {
                    "service": {
                        "spec": {
                            "template": {
                                "metadata": {
                                    "name": state.module.REVISION,
                                    "labels": {"deploy-sha": state.source},
                                },
                                "spec": {"containers": [{"env": []}]},
                            }
                        }
                    }
                },
            },
        }
        args = dict(
            project="hushh-pda",
            until="2026-10-29T06:01:00Z",
            restoration_sha=state.source,
            check=lambda _: True,
            operational_observation=observed,
        )
        assert state.closed.review_history([event], {}, **args) == 1
        event["timestamp"] = "2026-10-29T06:00:11Z"
        with pytest.raises(ValueError):
            state.closed.review_history([event], {}, **args)


@pytest.mark.parametrize(
    "kind,defect",
    [
        (kind, defect)
        for kind in ("operational", "activation", "ordinary", "frontend")
        for defect in (None, "authority", "attempt", "tag")
    ]
    + [(kind, "discovery_attempt") for kind in ("activation", "ordinary", "frontend")]
    + [("frontend", "frontend_refresh"), ("frontend", "uninherited")],
)
def test_retired_workos_observation_follows_authenticated_original_cold_pointer(
    sealed_workos_case, monkeypatch, kind, defect
):
    state = sealed_workos_case
    module, anchor = state.module, state.anchor
    proof, owner, continuation = discovery_ports(state, kind, defect, monkeypatch)
    if defect:
        with pytest.raises(ValueError):
            module.load(state.source)
    else:
        observed = module.load(state.source)
        assert observed["provenance"]["origin"] == anchor["origin"]
        assert observed["row"]["revision"] == module.REVISION
        assert proof.load.call_count == (0 if kind == "operational" else 1)
        assert owner.find_release.call_count == (0 if kind == "operational" else 1)
        if kind != "operational":
            proof.load.assert_called_once_with("42", 2, **module._ports(owner))
            continuation.archive_context.assert_called_once()


@pytest.mark.parametrize("defect", [None, "missing_completion", "wrong_tag", "changed_template"])
def test_recorded_inert_bridge_joins_activity_and_system_events(closed_workos, defect):
    import workos_recovery_bridge as bridge

    authority = bridge.contract()
    marker = authority["REVISION"]
    requests, completions = [], []
    labels = {
        "project_id": authority["PROJECT"],
        "location": authority["REGION"],
        "service_name": authority["BACKEND"],
    }
    for step in range(3):
        routes = copy.deepcopy(bridge.BASE_TRAFFIC)
        if step == 1:
            routes.append({"revisionName": marker, "tag": authority["STARTUP_TAG"]})
        template = authority["template"]()
        meta = {"name": authority["BACKEND"], "namespace": bridge.NAMESPACE}
        start = f"2026-11-11T08:58:{32 + 2 * step}.500000Z"
        end = f"2026-11-11T08:58:{33 + 2 * step}.500000Z"
        request = {
            "metadata": {**meta, "resourceVersion": f"before-{step}"},
            "spec": {"template": copy.deepcopy(template), "traffic": copy.deepcopy(routes)},
        }
        requests.append(
            {
                "timestamp": start,
                "insertId": bridge.BIRTH[0] if not step else f"request-{step}",
                "resource": {"labels": labels},
                "logName": "projects/hushh-pda/logs/cloudaudit.googleapis.com%2Factivity",
                "protoPayload": {
                    "serviceName": "run.googleapis.com",
                    "methodName": "google.cloud.run.v1.Services.ReplaceService",
                    "resourceName": f"namespaces/{bridge.NAMESPACE}/services/{authority['BACKEND']}",
                    "authenticationInfo": {"principalEmail": bridge.DEPLOYER},
                    "request": {"service": request},
                },
            }
        )
        template["metadata"]["labels"]["run.googleapis.com/startupProbeType"] = "Custom"
        completions.append(
            {
                "timestamp": end,
                "insertId": bridge.BIRTH[1] if not step else f"completion-{step}",
                "resource": {"labels": labels},
                "logName": bridge.COMPLETION_LOG,
                "protoPayload": {
                    "serviceName": "run.googleapis.com",
                    "methodName": "/Services.ReplaceService",
                    "resourceName": f"namespaces/{authority['PROJECT']}/services/{authority['BACKEND']}",
                    "response": {
                        "kind": "Service",
                        "metadata": {
                            **meta,
                            "uid": authority["BACKEND_SERVICE_UID"],
                            "generation": 316 + step,
                            "resourceVersion": f"after-{step}",
                        },
                        "status": {"latestCreatedRevisionName": marker},
                        "spec": {"template": template, "traffic": routes},
                    },
                },
            }
        )
    if defect == "missing_completion":
        completions.pop()
    elif defect == "wrong_tag":
        requests[1]["protoPayload"]["request"]["service"]["spec"]["traffic"][-1]["percent"] = 1
    elif defect == "changed_template":
        template["spec"]["containers"][0]["env"] = [{"name": "WORKOS_SSO_ENABLED", "value": "true"}]
    inventory = authority["template"]()
    inventory["metadata"].update(
        uid=authority["OBSERVED_BRIDGE_UID"], creationTimestamp=requests[0]["timestamp"]
    )
    inventory["metadata"]["labels"]["serving.knative.dev/service"] = authority["BACKEND"]
    inventory["metadata"]["labels"]["serving.knative.dev/serviceUid"] = authority[
        "BACKEND_SERVICE_UID"
    ]
    inventory["status"] = {"imageDigest": authority["BACKEND_IMAGE"]}
    rows = closed_workos.revision_inventory(
        [inventory], check=lambda _: True, project=authority["PROJECT"]
    )
    assert rows[marker]["capable"] is False
    arguments = {
        "project": authority["PROJECT"],
        "until": "2026-11-11T09:00:00Z",
        "check": lambda _: True,
        "bridge_completions": completions,
    }
    if defect:
        with pytest.raises(ValueError, match="workos_recorded_bridge_audit_unqualified"):
            closed_workos.review_history(requests, rows, **arguments)
    else:
        assert closed_workos.review_history(requests, rows, **arguments) == 3
        assert closed_workos.review_history(requests, {}, **arguments) == 3
        inventory["metadata"]["uid"] = "different-revision"
        with pytest.raises(ValueError, match="workos_recorded_bridge_revision_unqualified"):
            closed_workos.revision_inventory(
                [inventory], check=lambda _: True, project=authority["PROJECT"]
            )


def test_v2_update_service_template_restore_is_qualified(closed_workos):
    sha = "a" * 40
    event = {
        "timestamp": "2026-11-24T12:07:20Z",
        "resource": {"labels": {"service_name": "consent-protocol"}},
        "logName": "projects/hushh-pda/logs/cloudaudit.googleapis.com%2Factivity",
        "protoPayload": {
            "serviceName": "run.googleapis.com",
            "methodName": "google.cloud.run.v2.Services.UpdateService",
            "request": {
                "@type": "type.googleapis.com/google.cloud.run.v2.UpdateServiceRequest",
                "updateMask": "template",
                "service": {
                    "name": "projects/hushh-pda/locations/us-central1/services/consent-protocol",
                    "template": {
                        "revision": "consent-protocol-00328-gib",
                        "labels": {"deploy-sha": sha},
                        "containers": [
                            {
                                "name": "consent-protocol",
                                "env": [{"name": "WORKOS_SSO_ENABLED", "value": "false"}],
                            }
                        ],
                    },
                },
            },
            "response": {},
        },
    }
    templates = closed_workos._audit_templates(event, project="hushh-pda")
    assert len(templates) == 1
    template, completed_name, completion = templates[0]
    assert completed_name is None
    assert completion is False
    assert template["metadata"] == {
        "name": "consent-protocol-00328-gib",
        "labels": {"deploy-sha": sha},
    }


@pytest.mark.parametrize("defect", [None, "open_flag", "later_request", "activity_log"])
def test_retired_v2_update_service_template_restore_qualifies_via_system_event_completion(
    closed_workos, defect
):
    from workos_history import service_completion_filter
    from workos_recovery_bridge import COMPLETION_LOG, contract

    authority = contract()
    sha = "a" * 40
    revision = "consent-protocol-00328-gib"
    query = service_completion_filter(
        "hushh-pda",
        "consent-protocol",
        closed_workos.HISTORY_START,
        "2026-11-26T20:00:00Z",
        [revision],
    )
    assert 'protoPayload.methodName="/Services.UpdateService"' in query

    birth_req = {
        "timestamp": "2026-11-16T17:30:01Z",
        "resource": {"labels": {"service_name": "consent-protocol"}},
        "logName": "projects/hushh-pda/logs/cloudaudit.googleapis.com%2Factivity",
        "protoPayload": {
            "serviceName": "run.googleapis.com",
            "methodName": "google.cloud.run.v1.Services.ReplaceService",
            "request": {
                "service": {
                    "spec": {
                        "template": {
                            "metadata": {"name": revision, "labels": {"deploy-sha": sha}},
                            "spec": {"containers": [{"env": []}]},
                        }
                    }
                }
            },
        },
    }
    v2_restore_req = {
        "timestamp": (
            "2026-11-24T13:37:26.104877Z"
            if defect != "later_request"
            else "2026-11-24T13:37:28.000000Z"
        ),
        "resource": {"labels": {"service_name": "consent-protocol"}},
        "logName": "projects/hushh-pda/logs/cloudaudit.googleapis.com%2Factivity",
        "protoPayload": {
            "serviceName": "run.googleapis.com",
            "methodName": "google.cloud.run.v2.Services.UpdateService",
            "request": {
                "@type": "type.googleapis.com/google.cloud.run.v2.UpdateServiceRequest",
                "updateMask": "template",
                "service": {
                    "name": "projects/hushh-pda/locations/us-central1/services/consent-protocol",
                    "template": {
                        "revision": revision,
                        "labels": {"deploy-sha": sha},
                        "containers": [{"name": "consent-protocol", "env": []}],
                    },
                },
            },
            "response": {},
        },
    }
    flag_val = "true" if defect == "open_flag" else "false"

    def sys_completion(insert_id, ts, method, gen):
        return {
            "insertId": insert_id,
            "timestamp": ts,
            "logName": (
                "projects/hushh-pda/logs/cloudaudit.googleapis.com%2Factivity"
                if defect == "activity_log" and method == "/Services.UpdateService"
                else COMPLETION_LOG
            ),
            "resource": {
                "labels": {
                    "project_id": "hushh-pda",
                    "location": "us-central1",
                    "service_name": "consent-protocol",
                }
            },
            "protoPayload": {
                "serviceName": "run.googleapis.com",
                "methodName": method,
                "resourceName": "namespaces/hushh-pda/services/consent-protocol",
                "response": {
                    "kind": "Service",
                    "metadata": {
                        "name": "consent-protocol",
                        "uid": authority["BACKEND_SERVICE_UID"],
                        "generation": gen,
                    },
                    "status": {"latestCreatedRevisionName": revision},
                    "spec": {
                        "template": {
                            "metadata": {"name": revision, "labels": {"deploy-sha": sha}},
                            "spec": {
                                "containers": [
                                    {
                                        "name": "consent-protocol",
                                        "env": [{"name": "WORKOS_SSO_ENABLED", "value": flag_val}],
                                    }
                                ]
                            },
                        }
                    },
                },
            },
        }

    service_completions = [
        sys_completion("comp-330", "2026-11-16T17:30:03.376937Z", "/Services.ReplaceService", 330),
        sys_completion("comp-333", "2026-11-24T13:37:26.668546Z", "/Services.UpdateService", 333),
    ]
    kwargs = dict(
        project="hushh-pda",
        until="2026-11-26T20:00:00Z",
        check=lambda _: True,
        service_completions=service_completions,
    )
    if defect:
        expected = (
            "workos_service_completion_unqualified"
            if defect == "activity_log"
            else "workos_historical_issuer_not_proven_closed"
        )
        with pytest.raises(ValueError, match=expected):
            closed_workos.review_history([birth_req, v2_restore_req], {}, **kwargs)
    else:
        assert closed_workos.review_history([birth_req, v2_restore_req], {}, **kwargs) == 2


def test_published_emergency_branch_shas_reads_packed_and_loose_refs(tmp_path):
    import emergency_admission

    git_dir = tmp_path / ".git"
    fix_dir = git_dir / "refs" / "remotes" / "origin" / "fix"
    fix_dir.mkdir(parents=True)
    loose_sha = "1" * 40
    packed_sha = "2" * 40
    ignored_sha = "3" * 40
    (fix_dir / "production-adk-harness-20261119").write_text(loose_sha + "\n")
    (git_dir / "packed-refs").write_text(
        f"# pack-refs with: peeled fully-peeled sorted\n"
        f"{packed_sha} refs/remotes/origin/hotfix/prod-incident\n"
        f"{ignored_sha} refs/remotes/origin/feat/unrelated\n"
    )
    found = emergency_admission.published_emergency_branch_shas(tmp_path)
    assert found == frozenset({loose_sha, packed_sha})


def test_is_published_production_or_emergency_source_admits_hotfix_ancestors_only(tmp_path):
    import subprocess

    import emergency_admission

    def git(*args: str) -> str:
        return subprocess.check_output(  # noqa: S603
            ["git", *args], cwd=tmp_path, text=True, stderr=subprocess.DEVNULL
        ).strip()

    git("init")
    git("config", "user.email", "test@hushh.ai")
    git("config", "user.name", "Test")
    (tmp_path / "f.txt").write_text("base\n")
    git("add", "f.txt")
    git("commit", "-m", "base")
    base_sha = git("rev-parse", "HEAD")

    (tmp_path / "f.txt").write_text("hotfix-deployed\n")
    git("commit", "-am", "hotfix deployed")
    deployed_hotfix_sha = git("rev-parse", "HEAD")

    (tmp_path / "f.txt").write_text("hotfix-followup\n")
    git("commit", "-am", "hotfix followup")
    hotfix_tip_sha = git("rev-parse", "HEAD")
    git("update-ref", "refs/remotes/origin/hotfix/casa-al2-dast-security-headers", hotfix_tip_sha)

    # Negative control: commit only reachable from feat/* or local HEAD must fail closed.
    git("checkout", "-b", "feat-branch", base_sha)
    (tmp_path / "f.txt").write_text("feat-only\n")
    git("commit", "-am", "feat only")
    feat_sha = git("rev-parse", "HEAD")
    git("update-ref", "refs/remotes/origin/feat/unrelated", feat_sha)

    (tmp_path / "f.txt").write_text("unpushed\n")
    git("commit", "-am", "unpushed")
    unpushed_sha = git("rev-parse", "HEAD")

    assert emergency_admission.is_published_production_or_emergency_source(tmp_path, hotfix_tip_sha)
    assert emergency_admission.is_published_production_or_emergency_source(
        tmp_path, deployed_hotfix_sha
    )
    assert not emergency_admission.is_published_production_or_emergency_source(tmp_path, feat_sha)
    assert not emergency_admission.is_published_production_or_emergency_source(
        tmp_path, unpushed_sha
    )
    assert not emergency_admission.is_published_production_or_emergency_source(tmp_path, "9" * 40)
    assert not emergency_admission.is_published_production_or_emergency_source(
        tmp_path, "not-a-sha"
    )


def test_workos_capable_prefers_main_and_caches_emergency_fallback(monkeypatch):
    import subprocess

    import workos_rollout

    workos_rollout.source_capable.cache_clear()
    workos_rollout._emergency_source_capable.cache_clear()

    main_sha = "a" * 40
    hotfix_sha = "b" * 40
    unreviewed_sha = "c" * 40
    emergency_calls: list[str] = []

    def fake_source_capable(sha: str) -> bool:
        if sha == main_sha:
            return True
        raise subprocess.CalledProcessError(1, ["git", "merge-base"])

    def fake_emergency(root, sha: str) -> bool:
        emergency_calls.append(sha)
        return sha == hotfix_sha

    monkeypatch.setattr(workos_rollout, "source_capable", fake_source_capable)
    monkeypatch.setattr(
        workos_rollout, "is_published_production_or_emergency_source", fake_emergency
    )
    monkeypatch.setattr(workos_rollout, "_capability_from_anchor", lambda _sha: True)

    try:
        # Main commits must never invoke the emergency branch ancestor scan.
        assert workos_rollout._capable(main_sha, None, None, project="hushh-pda") is True
        assert emergency_calls == []

        # Production emergency fallback must be memoized across repeated audit events.
        assert workos_rollout._capable(hotfix_sha, None, None, project="hushh-pda") is True
        assert workos_rollout._capable(hotfix_sha, None, None, project="hushh-pda") is True
        assert emergency_calls == [hotfix_sha]

        # Negative controls: unreviewed production commits and non-prod projects fail closed.
        with pytest.raises(ValueError, match="workos_history_source_unknown"):
            workos_rollout._capable(unreviewed_sha, None, None, project="hushh-pda")
        with pytest.raises(subprocess.CalledProcessError):
            workos_rollout._capable(hotfix_sha, None, None, project="hushh-pda-uat")
    finally:
        workos_rollout._emergency_source_capable.cache_clear()


@pytest.mark.parametrize(
    "defect",
    [
        None,
        "unrecorded",
        "source",
        "active_artifact",
        "duplicate_expired",
        "step_window",
        "missing_sibling",
        "expired_sibling",
        "sibling_digest",
        "log_sha256",
        "log_error",
        "missing_upload_marker",
        "tag_changed",
    ],
)
def test_expired_recorded_operational_workos_observation_requires_exact_witness(
    closed_workos, monkeypatch, defect
):
    import hashlib
    import importlib
    import subprocess
    from dataclasses import replace
    from types import SimpleNamespace
    from unittest.mock import MagicMock

    module = importlib.import_module("operational_workos_observation")
    lease_documents = importlib.import_module("production_phone_lease_receipts")
    receipts = importlib.import_module("release_artifact_receipts")
    retention = importlib.import_module("cloudrun-retention")
    recorded = module.EXPIRED_OPERATIONAL_OBSERVATIONS[(module.REPOSITORY, "40884680280", 1)]

    origin = {
        "run_id": recorded.run_id,
        "run_attempt": recorded.run_attempt,
        "workflow_sha": recorded.workflow_sha,
        "artifact_id": recorded.artifact_id,
        "artifact_digest": recorded.artifact_digest,
    }
    tag = {"commit": "c" * 40, "message": "healthy", "tag_oid": "d" * 40}
    run = {
        "id": int(recorded.run_id),
        "run_attempt": recorded.run_attempt,
        "head_sha": recorded.workflow_sha,
        "head_branch": "main",
        "path": ".github/workflows/deploy-production.yml",
        "event": "workflow_dispatch",
        "status": "completed",
        "conclusion": "success",
        "created_at": recorded.created_at,
        "repository": {"id": 7, "full_name": module.REPOSITORY},
        "head_repository": {"id": 7, "full_name": module.REPOSITORY},
    }
    steps = [
        {
            "name": name,
            "status": "completed",
            "conclusion": "success",
            "started_at": started_at,
            "completed_at": completed_at,
        }
        for name, started_at, completed_at in recorded.step_windows
    ]
    if defect == "step_window":
        steps[-1]["completed_at"] = "2026-10-29T14:37:27Z"
    job = {
        "id": recorded.job_id,
        "run_id": int(recorded.run_id),
        "run_attempt": recorded.run_attempt,
        "head_sha": recorded.workflow_sha,
        "head_branch": "main",
        "name": recorded.job_name,
        "status": "completed",
        "conclusion": "success",
        "steps": steps,
    }
    sibling = {
        "id": recorded.sibling_artifact_id,
        "name": recorded.sibling_artifact_name,
        "expired": defect == "expired_sibling",
        "digest": "sha256:" + "0" * 64
        if defect == "sibling_digest"
        else recorded.sibling_artifact_digest,
        "created_at": "2026-10-29T14:11:20Z",
        "workflow_run": {
            "id": int(recorded.run_id),
            "head_sha": recorded.workflow_sha,
            "head_branch": "main",
            "repository_id": 7,
            "head_repository_id": 7,
        },
    }
    artifacts = [] if defect == "missing_sibling" else [sibling]
    if defect in {"active_artifact", "duplicate_expired"}:
        expired_row = {
            **sibling,
            "id": recorded.artifact_id,
            "name": recorded.artifact_name,
            "expired": defect != "active_artifact",
        }
        artifacts.append(expired_row)
        if defect == "duplicate_expired":
            artifacts.append(dict(expired_row))

    digest_hex = recorded.artifact_digest.removeprefix("sha256:")
    raw_transcript = (
        f"2026-10-29T14:37:26.3451747Z SHA256 digest of uploaded artifact zip is {digest_hex}\n"
        f"2026-10-29T14:37:26.8783112Z Artifact {recorded.artifact_name}.zip successfully finalized. Artifact ID {recorded.artifact_id}\n"
        "2026-10-29T14:37:27.6447873Z Cleaning up orphan processes\n"
    ).encode()
    canonical = lease_documents._canonical_transcript(raw_transcript).encode("utf-8")
    patched = replace(
        recorded,
        log_size=len(canonical),
        log_sha256=hashlib.sha256(canonical).hexdigest(),
    )
    payload = b"\xef\xbb\xbf" + raw_transcript.replace(
        b"Cleaning up orphan processes", b"^[[36;1mCleaning up orphan processes^[[0m"
    )
    if defect == "log_sha256":
        payload += b" "
    elif defect == "log_error":
        payload += b"2026-10-29T14:37:28.0000000Z ##[error]failed\n"
        canonical_err = lease_documents._canonical_transcript(payload).encode("utf-8")
        patched = replace(
            patched,
            log_size=len(canonical_err),
            log_sha256=hashlib.sha256(canonical_err).hexdigest(),
        )
    elif defect == "missing_upload_marker":
        payload = payload.replace(digest_hex.encode(), b"0" * 64)
        canonical_miss = lease_documents._canonical_transcript(payload).encode("utf-8")
        patched = replace(
            patched,
            log_size=len(canonical_miss),
            log_sha256=hashlib.sha256(canonical_miss).hexdigest(),
        )

    calls = []

    def run_command(args, **_kwargs):
        calls.append(args)
        if args == ["gh", "api", "--help"]:
            return subprocess.CompletedProcess([], 0, b"--allow-escape-sequences", b"")
        assert args == [
            "gh",
            "api",
            "--allow-escape-sequences",
            f"repos/{module.REPOSITORY}/actions/jobs/{recorded.job_id}/logs",
        ]
        return subprocess.CompletedProcess([], 0, payload, b"")

    def uncached_api(repository, endpoint):
        assert repository == module.REPOSITORY
        return {
            f"runs/{recorded.run_id}": run,
            f"runs/{recorded.run_id}/attempts/{recorded.run_attempt}/jobs?per_page=100": {
                "total_count": 1,
                "jobs": [job],
            },
            f"runs/{recorded.run_id}/artifacts?per_page=100": {
                "total_count": len(artifacts),
                "artifacts": artifacts,
            },
        }[endpoint]

    maint = importlib.import_module("uat-retention-maintenance")
    owner = SimpleNamespace(
        uncached_api=uncached_api,
        governed_dispatch=lambda *_: True,
        _github_timestamp=maint._github_timestamp,
        retention=SimpleNamespace(run_command=run_command, UnsafeState=retention.UnsafeState),
    )
    proof = SimpleNamespace(
        read_original=MagicMock(
            side_effect=[tag, {**tag, "tag_oid": "e" * 40} if defect == "tag_changed" else tag]
        ),
        load=MagicMock(
            side_effect=retention.UnsafeState("lease artifact is missing, expired or ambiguous")
        ),
    )
    control = SimpleNamespace(record_anchor=MagicMock(return_value=None))
    restoration_cont = SimpleNamespace(manual=MagicMock())
    modules = {
        "production_backend_successor_proof": proof,
        "production_backend_successor_control": control,
        "production_restoration_continuation": restoration_cont,
        "production_phone_lease_receipts": lease_documents,
        "release_artifact_receipts": receipts,
    }
    monkeypatch.setattr(module, "_authorities", lambda: owner)
    monkeypatch.setattr(module, "_healthy_origin", lambda *_: origin)
    monkeypatch.setattr(
        module, "importlib", SimpleNamespace(import_module=lambda name: modules[name])
    )
    table = {} if defect == "unrecorded" else {(module.REPOSITORY, recorded.run_id, 1): patched}
    monkeypatch.setattr(module, "EXPIRED_OPERATIONAL_OBSERVATIONS", table)

    target_source = "a" * 40 if defect == "source" else recorded.source
    if defect == "unrecorded":
        with pytest.raises(retention.UnsafeState):
            module.load(target_source)
    elif defect:
        with pytest.raises(ValueError):
            module.load(target_source)
    else:
        observed = module.load(target_source)
        assert observed["row"]["revision"] == module.REVISION
        assert observed["history_until"] == recorded.history_until
        assert observed["revision_uid"] == recorded.revision_uid
        assert observed["provenance"] == {
            "origin": origin,
            "revision_uid": recorded.revision_uid,
            "service_uid": recorded.service_uid,
            "captured_at": recorded.captured_at,
        }
        assert calls[0] == ["gh", "api", "--help"]


def test_review_history_resolves_autonamed_request_via_validated_completion_nonce(monkeypatch):
    monkeypatch.syspath_prepend(str(ROOT / "deploy/phone"))
    wr = importlib.import_module("workos_rollout")
    sha = "1366ce3a59ad17c2080912b39fff8b341df4b7ba"
    other_sha = "2366ce3a59ad17c2080912b39fff8b341df4b7bb"
    nonce = "lbhnpmdbyv"
    rev = "consent-protocol-00211-gcx"
    start = "2026-12-01T00:00:00Z"
    until = "2026-12-02T00:00:00Z"

    def make_req(req_sha: str, req_nonce: str | None) -> dict:
        labels = {"deploy-sha": req_sha}
        if req_nonce is not None:
            labels["client.knative.dev/nonce"] = req_nonce
        return {
            "insertId": "req-1",
            "timestamp": "2026-12-01T08:42:16Z",
            "logName": "projects/hushh-pda-uat/logs/cloudaudit.googleapis.com%2Factivity",
            "resource": {
                "labels": {
                    "project_id": "hushh-pda-uat",
                    "service_name": "consent-protocol",
                    "location": "us-central1",
                }
            },
            "protoPayload": {
                "serviceName": "run.googleapis.com",
                "methodName": "google.cloud.run.v1.Services.ReplaceService",
                "request": {
                    "@type": "type.googleapis.com/google.cloud.run.v1.ReplaceServiceRequest",
                    "name": "namespaces/hushh-pda-uat/services/consent-protocol",
                    "service": {
                        "spec": {
                            "template": {
                                "metadata": {"labels": labels},
                                "spec": {
                                    "containers": [
                                        {
                                            "image": "gcr.io/hushh-pda-uat/consent-protocol@sha256:"
                                            + "a" * 64
                                        }
                                    ]
                                },
                            }
                        }
                    },
                },
            },
        }

    def make_comp(insert_id: str, gen: int, comp_rev: str, comp_sha: str) -> dict:
        return {
            "insertId": insert_id,
            "timestamp": "2026-12-01T08:44:48Z",
            "logName": "projects/hushh-pda-uat/logs/cloudaudit.googleapis.com%2Fsystem_event",
            "resource": {
                "labels": {
                    "project_id": "hushh-pda-uat",
                    "service_name": "consent-protocol",
                    "location": "us-central1",
                }
            },
            "protoPayload": {
                "serviceName": "run.googleapis.com",
                "methodName": "/Services.ReplaceService",
                "resourceName": "namespaces/hushh-pda-uat/services/consent-protocol",
                "response": {
                    "kind": "Service",
                    "metadata": {"name": "consent-protocol", "uid": "svc-uid-1", "generation": gen},
                    "spec": {
                        "template": {
                            "metadata": {
                                "labels": {
                                    "deploy-sha": comp_sha,
                                    "client.knative.dev/nonce": nonce,
                                }
                            },
                            "spec": {
                                "containers": [
                                    {
                                        "env": [{"name": "WORKOS_SSO_ENABLED", "value": "false"}],
                                    }
                                ]
                            },
                        }
                    },
                    "status": {"latestCreatedRevisionName": comp_rev},
                },
            },
        }

    inventory = {
        rev: {
            "revision": rev,
            "source": sha,
            "created_at": "2026-12-01T08:42:16Z",
            "capable": True,
            "direct_sso_false": True,
        }
    }
    count = wr.review_history(
        [make_req(sha, nonce)],
        inventory,
        project="hushh-pda-uat",
        start=start,
        until=until,
        check=lambda _s: True,
        service_completions=[make_comp("sys-1", 377, rev, sha)],
    )
    assert count == 1

    # Missing nonce still fails closed
    with pytest.raises(ValueError, match="workos_audit_revision_unknown"):
        wr.review_history(
            [make_req(sha, None)],
            inventory,
            project="hushh-pda-uat",
            start=start,
            until=until,
            check=lambda _s: True,
            service_completions=[make_comp("sys-1", 377, rev, sha)],
        )

    # Mismatched deploy-sha fails closed
    with pytest.raises(ValueError, match="workos_audit_revision_source_changed"):
        wr.review_history(
            [make_req(other_sha, nonce)],
            inventory,
            project="hushh-pda-uat",
            start=start,
            until=until,
            check=lambda _s: True,
            service_completions=[make_comp("sys-1", 377, rev, sha)],
        )

    # Ambiguous nonce across two different completed revisions fails closed
    with pytest.raises(ValueError, match="workos_audit_revision_ambiguous"):
        wr.review_history(
            [make_req(sha, nonce)],
            inventory,
            project="hushh-pda-uat",
            start=start,
            until=until,
            check=lambda _s: True,
            service_completions=[
                make_comp("sys-1", 377, rev, sha),
                make_comp("sys-2", 378, "consent-protocol-00212-xyz", sha),
            ],
        )


def test_retired_v1_metadata_noop_bracketed_by_consecutive_generation_and_audit_bound(
    monkeypatch,
):
    monkeypatch.syspath_prepend(str(ROOT / "deploy/phone"))
    qi = importlib.import_module("qualify_image")
    wr = importlib.import_module("workos_rollout")

    # 1. Default 1 MB cap remains enforced on qualify_image.run while workos_rollout._document
    # explicitly uses its bounded 16 MB audit history cap.
    import sys

    oversized_json = b"[" + (b'"' + b"x" * 1024 + b'",') * 1040 + b'"end"]'
    assert len(oversized_json) > 1024 * 1024
    with pytest.raises(ValueError, match="phone_image_evidence_exceeds_bound"):
        qi.run(
            [
                sys.executable,
                "-c",
                "import sys, time; sys.stdout.buffer.write(sys.stdin.buffer.read()); sys.stdout.flush(); time.sleep(5)",
            ],
            data=oversized_json,
        )
    monkeypatch.setattr(
        wr,
        "run",
        lambda cmd, *, data=None, timeout=120, max_bytes=1024 * 1024: qi.run(
            [
                sys.executable,
                "-c",
                "import sys; sys.stdout.buffer.write(sys.stdin.buffer.read())",
            ],
            data=oversized_json,
            timeout=timeout,
            max_bytes=max_bytes,
        ),
    )
    parsed = wr._document(["gcloud", "logging", "read"])
    assert isinstance(parsed, list) and parsed[-1] == "end"

    # 2. Retired dark-stage revision with a post-completion service-metadata v1 ReplaceService
    # passes only when bracketed by consecutive validated completions G and G+1.
    sha = "39a46ef2c0a1862a70fa2187868e9fd81f068b1f"
    next_sha = "f99e44f4c7170448085de70e24aad5e3e76bd257"
    retired_rev = "consent-protocol-00415-toz"
    next_rev = "consent-protocol-00417-xev"
    start = "2026-12-10T11:00:00Z"
    until = "2026-12-10T22:00:00Z"

    def v1_req(ts: str, rev_name: str, rev_sha: str, gen: int | None) -> dict:
        svc_meta = {"name": "consent-protocol"}
        if gen is not None:
            svc_meta["generation"] = gen
        return {
            "timestamp": ts,
            "logName": "projects/hushh-pda/logs/cloudaudit.googleapis.com%2Factivity",
            "resource": {"labels": {"service_name": "consent-protocol"}},
            "protoPayload": {
                "serviceName": "run.googleapis.com",
                "methodName": "google.cloud.run.v1.Services.ReplaceService",
                "request": {
                    "@type": "type.googleapis.com/google.cloud.run.v1.ReplaceServiceRequest",
                    "name": "namespaces/hushh-pda/services/consent-protocol",
                    "service": {
                        "metadata": svc_meta,
                        "spec": {
                            "template": {
                                "metadata": {
                                    "name": rev_name,
                                    "labels": {"deploy-sha": rev_sha},
                                },
                                "spec": {"containers": [{"env": []}]},
                            }
                        },
                    },
                },
            },
        }

    def sys_comp(
        insert_id: str, ts: str, rev_name: str, rev_sha: str, gen: int, flag: str = "false"
    ) -> dict:
        return {
            "insertId": insert_id,
            "timestamp": ts,
            "logName": "projects/hushh-pda/logs/cloudaudit.googleapis.com%2Fsystem_event",
            "resource": {
                "labels": {
                    "project_id": "hushh-pda",
                    "location": "us-central1",
                    "service_name": "consent-protocol",
                }
            },
            "protoPayload": {
                "serviceName": "run.googleapis.com",
                "methodName": "/Services.ReplaceService",
                "resourceName": "namespaces/hushh-pda/services/consent-protocol",
                "response": {
                    "kind": "Service",
                    "metadata": {
                        "name": "consent-protocol",
                        "uid": "35918680-6774-4fa5-8d01-d1f32895cc26",
                        "generation": gen,
                    },
                    "status": {"latestCreatedRevisionName": rev_name},
                    "spec": {
                        "template": {
                            "metadata": {"name": rev_name, "labels": {"deploy-sha": rev_sha}},
                            "spec": {
                                "containers": [
                                    {"env": [{"name": "WORKOS_SSO_ENABLED", "value": flag}]}
                                ]
                            },
                        }
                    },
                },
            },
        }

    events = [
        v1_req("2026-12-10T11:26:04Z", retired_rev, sha, 414),
        v1_req("2026-12-10T11:27:39Z", retired_rev, sha, 415),
        v1_req("2026-12-10T11:28:07Z", retired_rev, sha, 416),
    ]
    comp_415 = sys_comp("c-415", "2026-12-10T11:27:24Z", retired_rev, sha, 415)
    comp_416 = sys_comp("c-416", "2026-12-10T11:27:39.500000Z", retired_rev, sha, 416)
    comp_417 = sys_comp("c-417", "2026-12-10T20:35:44Z", next_rev, next_sha, 417)

    assert (
        wr.review_history(
            events,
            {},
            project="hushh-pda",
            start=start,
            until=until,
            check=lambda _s: True,
            service_completions=[comp_415, comp_416, comp_417],
        )
        == 3
    )

    # Negative controls: missing G+1, request timestamp after G+1, or open flag at G all fail closed.
    with pytest.raises(ValueError, match="workos_historical_issuer_not_proven_closed"):
        wr.review_history(
            events,
            {},
            project="hushh-pda",
            start=start,
            until=until,
            check=lambda _s: True,
            service_completions=[comp_415, comp_416],
        )
    with pytest.raises(ValueError, match="workos_historical_issuer_not_proven_closed"):
        wr.review_history(
            [*events, v1_req("2026-12-10T20:36:00Z", retired_rev, sha, 416)],
            {},
            project="hushh-pda",
            start=start,
            until=until,
            check=lambda _s: True,
            service_completions=[comp_415, comp_416, comp_417],
        )
    with pytest.raises(ValueError, match="workos_historical_issuer_not_proven_closed"):
        wr.review_history(
            events,
            {},
            project="hushh-pda",
            start=start,
            until=until,
            check=lambda _s: True,
            service_completions=[
                sys_comp("c-415-open", "2026-12-10T11:27:24Z", retired_rev, sha, 415, "true"),
                sys_comp(
                    "c-416-open", "2026-12-10T11:27:39.500000Z", retired_rev, sha, 416, "true"
                ),
                comp_417,
            ],
        )


def test_manual_update_without_a_name_is_matched_by_the_generation_it_produced(monkeypatch):
    monkeypatch.syspath_prepend(str(ROOT / "deploy/phone"))
    wr = importlib.import_module("workos_rollout")
    history = importlib.import_module("workos_history")
    sha, other_sha = "4" * 40, "5" * 40
    rev, before_rev = "consent-protocol-00257-kct", "consent-protocol-00470-lec"
    scope = {"start": "2026-12-25T16:00:00Z", "until": "2026-12-25T18:00:00Z"}

    def event(log: str, payload: dict, at: str, insert_id: str) -> dict:
        return {
            "insertId": insert_id,
            "timestamp": f"2026-12-25T{at}Z",
            "logName": f"projects/hushh-pda-uat/logs/cloudaudit.googleapis.com%2F{log}",
            "resource": {
                "labels": {
                    "project_id": "hushh-pda-uat",
                    "service_name": "consent-protocol",
                    "location": "us-central1",
                }
            },
            "protoPayload": {"serviceName": "run.googleapis.com", **payload},
        }

    def request(at: str = "16:36:27", generation: object = 471, source: str = sha) -> dict:
        service = {
            "metadata": {"name": "consent-protocol", "generation": generation},
            "spec": {
                "template": {
                    "metadata": {"name": "", "labels": {"deploy-sha": source}},
                    "spec": {"containers": [{}]},
                }
            },
        }
        return event(
            "activity",
            {
                "methodName": "google.cloud.run.v1.Services.ReplaceService",
                "request": {
                    "@type": "type.googleapis.com/google.cloud.run.v1.ReplaceServiceRequest",
                    "name": "namespaces/hushh-pda-uat/services/consent-protocol",
                    "service": service,
                },
            },
            at,
            f"request-{at}",
        )

    def completion(generation: int, at: str, name: str = rev, flag: str = "false") -> dict:
        return event(
            "system_event",
            {
                "methodName": "/Services.ReplaceService",
                "resourceName": "namespaces/hushh-pda-uat/services/consent-protocol",
                "response": {
                    "kind": "Service",
                    "metadata": {
                        "name": "consent-protocol",
                        "uid": "service-uid",
                        "generation": generation,
                    },
                    "spec": {
                        "template": {
                            "metadata": {"labels": {"deploy-sha": sha}},
                            "spec": {
                                "containers": [
                                    {"env": [{"name": "WORKOS_SSO_ENABLED", "value": flag}]}
                                ]
                            },
                        }
                    },
                    "status": {"latestCreatedRevisionName": name},
                },
            },
            at,
            f"completion-{generation}",
        )

    live = {
        rev: {
            "revision": rev,
            "source": sha,
            "created_at": "2026-12-25T16:36:27Z",
            "capable": True,
            "direct_sso_false": True,
        }
    }
    previous = completion(471, "16:29:29", before_rev)
    done, traffic = completion(472, "16:38:00"), completion(473, "16:43:15")

    def review(events: list, completions: list, inventory: dict = live) -> int:
        return wr.review_history(
            events,
            inventory,
            project="hushh-pda-uat",
            check=lambda _sha: True,
            service_completions=completions,
            **scope,
        )

    events = [request(), request("16:43:14", 472)]
    assert history.unnamed_request_generations(events) == [472, 473]
    assert review(events, [previous, done, traffic]) == 2
    # The version stays proven after it is retired and deleted.
    assert review(events, [previous, done, traffic], {}) == 2

    for bad_events, completions, reason in [
        ([request()], [previous], "revision_unknown"),
        ([request(generation=None)], [previous, done], "revision_unknown"),
        ([request(generation="471")], [previous, done], "revision_unknown"),
        ([request(source=other_sha)], [previous, done], "revision_source_changed"),
        ([request(), request("16:36:28")], [previous, done], "revision_ambiguous"),
        ([request("16:39:00")], [previous, done], "revision_ambiguous"),
        ([request("16:29:00")], [previous, done], "revision_ambiguous"),
    ]:
        with pytest.raises(ValueError, match=f"workos_audit_{reason}"):
            review(bad_events, completions)
    # A matched version that was not closed is still refused.
    with pytest.raises(ValueError, match="workos_historical_issuer_not_proven_closed"):
        review([request()], [previous, completion(472, "16:38:00", flag="true")])

    query = history.service_completion_generation_filter(
        "hushh-pda", "consent-protocol", scope["start"], scope["until"], [472, 473]
    )
    assert "generation=472 OR protoPayload.response.metadata.generation=473" in query
    for invalid in ([], [0], [True], ["472"]):
        with pytest.raises(ValueError, match="workos_service_completion_unqualified"):
            history.service_completion_generation_filter(
                "hushh-pda", "consent-protocol", scope["start"], scope["until"], invalid
            )


def _maintenance_notice_case():
    run = "53129257477"
    notice = {
        "metadata": {
            "name": f"consent-protocol-notice-{run}",
            "creationTimestamp": "2027-01-01T11:21:06Z",
            "labels": {
                "maintenance-notice": run,
                "serving.knative.dev/service": "consent-protocol",
            },
        },
        "spec": {
            "serviceAccountName": "maintenance-notice-prod@hushh-pda.iam.gserviceaccount.com",
            "containers": [
                {
                    "image": "gcr.io/hushh-pda/maintenance-responder@sha256:" + "7" * 64,
                    "env": [{"name": "MAINTENANCE_TARGET", "value": "production"}],
                }
            ],
        },
    }
    template = copy.deepcopy(notice)
    # Cloud Run does not record container env in the audit request.
    del template["spec"]["containers"][0]["env"]
    event = {
        "timestamp": "2027-01-01T11:21:05Z",
        "resource": {"labels": {"service_name": "consent-protocol"}},
        "logName": "projects/hushh-pda/logs/cloudaudit.googleapis.com%2Factivity",
        "protoPayload": {
            "serviceName": "run.googleapis.com",
            "methodName": "google.cloud.run.v1.Services.ReplaceService",
            "request": {"service": {"spec": {"template": template}}},
        },
    }
    return notice, event


def test_leftover_maintenance_notice_does_not_block_the_next_release(closed_workos):
    notice, event = _maintenance_notice_case()
    rows = closed_workos.revision_inventory([notice], project="hushh-pda")
    assert rows == {}
    arguments = {"project": "hushh-pda", "until": "2027-01-01T12:00:00Z"}
    assert closed_workos.review_history([event], rows, **arguments) == 1


@pytest.mark.parametrize(
    "defect",
    ["image", "identity", "label", "source", "command", "env", "volume", "name", "sidecar"],
)
def test_lookalike_maintenance_notice_is_still_refused(closed_workos, defect):
    notice, event = _maintenance_notice_case()
    template = event["protoPayload"]["request"]["service"]["spec"]["template"]
    for row in (notice, template):
        (container,) = row["spec"]["containers"]
        if defect == "image":
            container["image"] = "gcr.io/hushh-pda/consent-protocol@sha256:" + "7" * 64
        elif defect == "identity":
            row["spec"]["serviceAccountName"] = "app@hushh-pda.iam.gserviceaccount.com"
        elif defect == "label":
            row["metadata"]["labels"]["maintenance-notice"] = "1"
        elif defect == "source":
            row["metadata"]["labels"]["deploy-sha"] = "unknown"
        elif defect == "command":
            container["command"] = ["python"]
        elif defect == "env":
            container["env"] = [{"name": "WORKOS_SSO_ENABLED", "value": "true"}]
        elif defect == "volume":
            row["spec"]["volumes"] = [{"name": "secret"}]
        elif defect == "name":
            row["metadata"]["name"] = "consent-protocol-00600-abc"
        else:
            row["spec"]["containers"].append({"image": "other"})
    with pytest.raises(ValueError):
        closed_workos.revision_inventory([notice], check=_known_source, project="hushh-pda")
    with pytest.raises(ValueError):
        closed_workos.review_history(
            [event], {}, project="hushh-pda", until="2027-01-01T12:00:00Z", check=_known_source
        )


def _known_source(sha):
    if sha != "a" * 40:
        raise ValueError("workos_history_source_unknown")
    return True


def test_live_maintenance_notice_must_show_its_env_and_stay_in_production(closed_workos):
    notice, _event = _maintenance_notice_case()
    with pytest.raises(ValueError, match="workos_history_source_unknown"):
        closed_workos.revision_inventory([notice], check=_known_source, project="hushh-pda-uat")
    del notice["spec"]["containers"][0]["env"]
    with pytest.raises(ValueError, match="workos_history_source_unknown"):
        closed_workos.revision_inventory([notice], check=_known_source, project="hushh-pda")


def test_repeated_service_completion_counts_once_and_only_when_identical():
    """Cloud Logging recorded Production generation 513 twice, 160 ms apart."""
    import workos_history as history
    from workos_rollout import _instant

    def row(insert_id="first", at="18:56:05.640Z", **changes):
        item = {
            "insertId": insert_id,
            "timestamp": f"2027-01-01T{at}",
            "logName": "projects/hushh-pda/logs/cloudaudit.googleapis.com%2Fsystem_event",
            "resource": {
                "labels": {
                    "project_id": "hushh-pda",
                    "location": "us-central1",
                    "service_name": "consent-protocol",
                }
            },
            "protoPayload": {
                "serviceName": "run.googleapis.com",
                "methodName": "/Services.ReplaceService",
                "resourceName": "namespaces/hushh-pda/services/consent-protocol",
                "status": {"message": "Ready"},
                "response": {
                    "kind": "Service",
                    "metadata": {"name": "consent-protocol", "uid": "uid", "generation": 513},
                    "spec": {
                        "template": {
                            "metadata": {"labels": {"deploy-sha": changes.get("sha", "a" * 40)}},
                            "spec": {
                                "containers": [
                                    {
                                        "env": [
                                            {
                                                "name": "WORKOS_SSO_ENABLED",
                                                "value": changes.get("flag", "false"),
                                            }
                                        ]
                                    }
                                ]
                            },
                        }
                    },
                    "status": {
                        "latestCreatedRevisionName": changes.get("name", "consent-protocol-one")
                    },
                },
            },
        }
        return item

    def validate(*rows):
        return history.validate_service_completions(
            list(rows),
            project="hushh-pda",
            region="us-central1",
            service="consent-protocol",
            start="2026-12-01T00:00:00Z",
            until="2027-01-02T00:00:00Z",
            instant=_instant,
            limit=500,
        )

    first = row()
    accepted, stamps = validate(first, row("second", "18:56:05.801Z"))
    assert accepted == [first]
    assert stamps == {"consent-protocol-one": _instant(first["timestamp"])}

    for bad in (
        row("first", "18:56:05.801Z"),
        row("second", "18:56:05.801Z", name="consent-protocol-two"),
        row("second", "18:56:05.801Z", sha="b" * 40),
        row("second", "18:56:05.801Z", flag="true"),
        row("second", "18:56:20.000Z"),
    ):
        with pytest.raises(ValueError, match="workos_service_completion_unqualified"):
            validate(first, bad)


# What it guards: the next release can follow a website-only release back to the
# maintenance-opened launch, and nothing else gets through that door.
@pytest.mark.parametrize(
    "defect",
    [
        None,
        "other_launch",
        "other_backend_serving",
        "tag_source",
        "frontend_revision",
        "ungoverned",
        "launch_refused",
        "revision_uid",
        "other_artifact",
        "unqualified_receipt",
        "run_changed",
    ],
)
def test_website_only_release_follows_only_the_recorded_maintenance_launch(monkeypatch, defect):
    monkeypatch.syspath_prepend(str(ROOT / "deploy/phone"))
    monkeypatch.syspath_prepend(str(ROOT / "scripts/ci"))
    module = importlib.import_module("operational_workos_observation")
    launch = importlib.import_module("production_receipt")
    (run_id, attempt, source, revision), pinned = next(
        iter(launch._MAINTENANCE_OPENED_RELEASES.items())
    )
    web_sha, web_revision = "e" * 40, "hushh-webapp-00999-web"
    origin = {"run_id": "40884680280", "run_attempt": 1}
    pointer = {
        "run_id": "1" if defect == "other_launch" else run_id,
        "source": source,
        "revision": revision,
        "uid": "uid-1",
        "service_uid": "service-1",
    }
    final = {"backend_revision": revision, "frontend_revision": web_revision}
    release = {
        "status": "healthy",
        "scope": "frontend",
        "sha": "d" * 40 if defect == "tag_source" else web_sha,
        "predeploy": {
            "backend_revision": revision,
            "frontend_revision": pinned["frontend_revision"],
        },
        "final": {**final, "frontend_revision": "hushh-webapp-00998-old"}
        if defect == "frontend_revision"
        else final,
        "backend_origin": pointer,
    }
    fields = {
        **final,
        **(
            {"backend_revision": "consent-protocol-00999-new"}
            if defect == "other_backend_serving"
            else {}
        ),
    }
    web_run = {"id": 99, "status": "completed", "conclusion": "success", "run_attempt": 1}
    api_run = {"id": int(run_id), "run_attempt": attempt, "conclusion": "failure"}
    reads = {"runs/99": [web_run], f"runs/{run_id}": [api_run, api_run]}
    if defect == "run_changed":
        reads[f"runs/{run_id}"] = [api_run, {**api_run, "run_attempt": 2}]
    receipt = {
        "qualification": "refused" if defect == "unqualified_receipt" else "passed",
        "operational_observation": {"origin": origin},
    }

    def document(_continuation, _owner, run, name, _ports):
        if run is web_run:
            assert name == "prod-release-status.json"
            return {"id": 5}, b"", release
        assert name == "phone-rollback/workos-before.json"
        return {"id": 8 if defect == "other_artifact" else 7}, b"", receipt

    def qualify(**identity):
        assert identity == {"run_id": run_id, "sha": source, "revision": revision}
        if defect == "launch_refused":
            raise ValueError("phone_rollback_production_revision_not_serving")
        return {"run_attempt": attempt, "artifact_id": 7, "maintenance_opened_release": {}}

    monkeypatch.setattr(module, "_archive_document", document)
    monkeypatch.setattr(launch, "qualify_release", qualify)
    monkeypatch.setattr(
        launch,
        "cloud_document",
        lambda *_: {"metadata": {"uid": "uid-2" if defect == "revision_uid" else "uid-1"}},
    )

    class Owner:
        @staticmethod
        def uncached_api(_repository, path):
            return reads[path].pop(0)

    def follow():
        governed = {"governed": lambda *_: defect != "ungoverned"}
        return module._maintenance_opened_origin(
            {"commit": web_sha}, fields, web_run, Owner, None, governed
        )

    if defect is None:
        assert follow() == origin
    elif defect == "other_launch":
        assert follow() is None  # the ordinary inheritance check still decides
    else:
        with pytest.raises(ValueError):
            follow()
