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


@pytest.mark.parametrize(
    "defect",
    [
        None,
        "unexpired_uses_live_proof",
        "carried_uid",
        "carried_captured_at",
        "wrong_source",
        "lease_unverified",
        "missing_upload_digest",
        "missing_finalization",
        "step_window",
        "tag_changed",
        "run_changed",
    ],
)
def test_expired_operational_workos_observation_authenticates_log_and_carried_provenance(
    sealed_workos_case, monkeypatch, defect
):
    from types import SimpleNamespace

    import operational_workos_observation as module

    leases_mod = importlib.import_module("production_phone_lease_receipts")
    proof_mod = importlib.import_module("production_backend_successor_proof")
    tag = {"commit": "c" * 40, "message": "healthy", "tag_oid": "d" * 40}
    carried = copy.deepcopy(module.EXPIRED_OPERATIONAL_CARRIED)
    if defect == "carried_uid":
        carried["revision_uid"] = "tampered-uid"
    elif defect == "carried_captured_at":
        carried["captured_at"] = "2026-10-29T14:37:22Z"

    cold_run = {
        "id": 40884680280,
        "run_attempt": 1,
        "head_sha": module.EXPIRED_OPERATIONAL_ORIGIN["workflow_sha"],
        "status": "completed",
        "conclusion": "success",
    }
    healthy_run = {"id": 100, "run_attempt": 1, "head_sha": tag["commit"]}
    release = {
        "status": "healthy",
        "sha": tag["commit"],
        "phone_rollback": {"revision": "cold"},
        "final": {"backend_revision": "current-backend", "frontend_revision": "current-frontend"},
    }
    step_map = {
        name: {
            "name": name,
            "status": "completed",
            "conclusion": "success",
            "started_at": "2026-10-29T14:00:00Z",
            "completed_at": "2026-10-29T14:01:00Z",
        }
        for name in proof_mod.STEPS
    }
    for name, started_at, completed_at in module.EXPIRED_OPERATIONAL_STEPS:
        step_map[name] = {
            "name": name,
            "status": "completed",
            "conclusion": "success",
            "started_at": started_at,
            "completed_at": "2026-10-29T14:37:20Z" if defect == "step_window" else completed_at,
        }
    cold_job = {
        "id": 123486786024,
        "name": "Deploy Production Scope",
        "conclusion": "success",
        "steps": list(step_map.values()),
    }
    cold_run_reads = iter(
        [
            copy.deepcopy(cold_run),
            {**cold_run, "run_attempt": 2} if defect == "run_changed" else copy.deepcopy(cold_run),
        ]
    )
    artifact_rows = (
        [{"name": "prod-phone-operational-40884680280-1", "expired": False}]
        if defect == "unexpired_uses_live_proof"
        else [{"name": "prod-db-governance-40884680280", "expired": False}]
    )

    def api(repository, endpoint):
        assert repository == "hushh-labs/hushh-research"
        if endpoint == "runs/40884680280":
            return next(cold_run_reads)
        if endpoint == "runs/40884680280/artifacts?per_page=100":
            return {"total_count": len(artifact_rows), "artifacts": artifact_rows}
        if endpoint == "runs/40884680280/attempts/1/jobs?per_page=100":
            return {"total_count": 1, "jobs": [cold_job]}
        if endpoint == "runs/100":
            return healthy_run
        if endpoint == "artifacts/12906460842":
            return {
                "id": 12906460842,
                "digest": module.EXPIRED_OPERATIONAL_ORIGIN["artifact_digest"],
                "expired": False,
                "created_at": module.EXPIRED_OPERATIONAL_ARTIFACT_CREATED,
            }
        raise KeyError(endpoint)

    transcript_lines = [
        f"SHA256 digest of uploaded artifact zip is {module.EXPIRED_OPERATIONAL_UPLOAD_DIGEST}",
        "Artifact prod-phone-operational-40884680280-1.zip successfully finalized. Artifact ID 12906460842",
    ]
    if defect == "missing_upload_digest":
        transcript_lines.pop(0)
    elif defect == "missing_finalization":
        transcript_lines.pop(1)

    def run_command(args, **_kwargs):
        if args[:3] == ["gh", "api", "--help"]:
            return SimpleNamespace(stdout=b"--allow-escape-sequences\n")
        return SimpleNamespace(stdout=("\n".join(transcript_lines) + "\n").encode("utf-8"))

    class FakeUnsafeState(RuntimeError):
        pass

    owner = SimpleNamespace(
        uncached_api=api,
        governed_dispatch=lambda *_: True,
        _github_timestamp=lambda *_: None,
        retention=SimpleNamespace(run_command=run_command, UnsafeState=FakeUnsafeState),
        LANES={"production": {}},
        find_release=lambda *_a, **kw: (
            kw["on_phone_rollback"](
                {
                    "release_run_id": 100,
                    "run_attempt": 1,
                    "artifact_id": 100,
                    "artifact_digest": "sha256:" + "1" * 64,
                }
            ),
            (100, release),
        )[1],
    )
    live_anchor = copy.deepcopy(sealed_workos_case.anchor)
    live_anchor["origin"] = copy.deepcopy(module.EXPIRED_OPERATIONAL_ORIGIN)
    live_workos = live_anchor["sealed_boundary"]["installed_schema"]["workos"]
    live_workos["receipt"]["history_until"] = module.EXPIRED_OPERATIONAL_HISTORY_UNTIL
    live_workos["receipt"]["captured_at"] = module.EXPIRED_OPERATIONAL_CARRIED["captured_at"]
    live_workos["digest"] = proof_mod.digest(live_workos["receipt"])
    proof = SimpleNamespace(
        STEPS=proof_mod.STEPS,
        read_original=MagicMock(
            side_effect=[tag, {**tag, "tag_oid": "e" * 40} if defect == "tag_changed" else tag]
        ),
        reference=SimpleNamespace(
            split=lambda *_: ("healthy", None),
            healthy_fields=lambda *_: {
                "run": "https://github.com/hushh-labs/hushh-research/actions/runs/100",
                **release["final"],
            },
        ),
        load=MagicMock(return_value=live_anchor),
        digest=proof_mod.digest,
    )
    control = SimpleNamespace(record_anchor=MagicMock(return_value=None))
    documents = {
        "prod-release-status.json": release,
        "phone-rollback/workos-after.json": {
            "qualification": "passed",
            "operational_observation": carried,
        },
    }
    continuation = SimpleNamespace(
        ORIGIN="prod-activation-origin.json",
        manual=MagicMock(),
        phone=SimpleNamespace(_document=lambda _content, name: documents[name]),
        receipts=SimpleNamespace(
            current_attempt_artifact=MagicMock(
                return_value=({"id": 100, "digest": "sha256:" + "1" * 64}, cold_job)
            ),
            immutable_archive=MagicMock(return_value=b"archive"),
        ),
        archive_context=MagicMock(return_value=None),
    )
    fake_leases = SimpleNamespace(
        EXPIRED_RETIRED_LEASES=leases_mod.EXPIRED_RETIRED_LEASES,
        _canonical_transcript=leases_mod._canonical_transcript,
        verify_expired_retired=MagicMock(
            side_effect=FakeUnsafeState("bad") if defect == "lease_unverified" else None,
            return_value=True,
        ),
    )
    modules = {
        "production_backend_successor_proof": proof,
        "production_backend_successor_control": control,
        "production_activation_continuation": continuation,
        "production_restoration_continuation": continuation,
        "production_phone_lease_receipts": fake_leases,
    }
    monkeypatch.setattr(module, "_authorities", lambda: owner)
    monkeypatch.setattr(
        module, "importlib", SimpleNamespace(import_module=lambda name: modules[name])
    )
    source = "a" * 40 if defect == "wrong_source" else module.EXPIRED_OPERATIONAL_SOURCE

    if defect == "unexpired_uses_live_proof":
        observed = module.load(source)
        assert proof.load.call_count == 1
        assert fake_leases.verify_expired_retired.call_count == 0
        assert observed["provenance"]["origin"] == module.EXPIRED_OPERATIONAL_ORIGIN
    elif defect:
        with pytest.raises(ValueError, match="workos_historical_observation_unqualified"):
            module.load(source)
    else:
        observed = module.load(source)
        assert proof.load.call_count == 0
        fake_leases.verify_expired_retired.assert_called_once()
        assert observed["row"]["revision"] == module.REVISION
        assert observed["history_until"] == module.EXPIRED_OPERATIONAL_HISTORY_UNTIL
        assert observed["revision_uid"] == module.EXPIRED_OPERATIONAL_CARRIED["revision_uid"]
        assert observed["provenance"] == {
            "origin": module.EXPIRED_OPERATIONAL_ORIGIN,
            "revision_uid": module.EXPIRED_OPERATIONAL_CARRIED["revision_uid"],
            "service_uid": module.EXPIRED_OPERATIONAL_CARRIED["service_uid"],
            "captured_at": module.EXPIRED_OPERATIONAL_CARRIED["captured_at"],
        }
