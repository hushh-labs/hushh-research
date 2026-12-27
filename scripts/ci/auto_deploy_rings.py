#!/usr/bin/env python3
"""Main-only relay for protected ring pushes. Existing callers own all release checks."""

import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import time

REPO = "hushh-labs/hushh-research"
ROOT = f"repos/{REPO}"
OPERATOR = "kushaltrivedi5"
SHA = re.compile(r"[0-9a-f]{40}")


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def gh(*args, payload=None):
    result = subprocess.run(
        ["gh", *args], input=json.dumps(payload) if payload else None,
        capture_output=True, text=True, timeout=45, check=False,
    )
    require(result.returncode == 0, "GitHub request failed. Inspect the recorded runs before retrying.")
    return result.stdout.strip()


def read(path):
    return json.loads(gh("api", f"{ROOT}/{path}"))


def protected_tip(branch):
    data = read(f"branches/{branch}")
    sha = data["commit"]["sha"]
    require(data["name"] == branch and data["protected"] is True and SHA.fullmatch(sha),
            "Expected protected branch with an exact SHA")
    return sha


def source(event, env):
    signal = event["workflow_run"]
    branch = signal["head_branch"]
    require(env.get("GITHUB_REPOSITORY") == REPO and env.get("GITHUB_EVENT_NAME") == "workflow_run"
            and env.get("GITHUB_WORKFLOW_REF") == f"{REPO}/.github/workflows/auto-deploy-rings.yml@refs/heads/main"
            and env.get("GITHUB_REF") == "refs/heads/main" and env.get("GITHUB_RUN_ATTEMPT") == "1"
            and env.get("GH_TOKEN") and SHA.fullmatch(env["GITHUB_SHA"])
            and signal["head_repository"]["full_name"] == REPO
            and signal["repository"]["full_name"] == REPO and signal["event"] == "push"
            and signal["path"] == ".github/workflows/ring-landing.yml"
            and signal["run_attempt"] == 1 and signal["conclusion"] == "success"
            and branch in {"dev", "uat"} and SHA.fullmatch(signal["head_sha"]),
            "Refusing foreign, stale or untrusted release signal")
    # A skipped signal job can still produce a successful workflow conclusion.
    jobs = read(f"actions/runs/{int(signal['id'])}/attempts/1/jobs")
    require(jobs["total_count"] == 1 and len(jobs["jobs"]) == 1
            and jobs["jobs"][0]["name"] == "signal" and jobs["jobs"][0]["conclusion"] == "success",
            "Protected push signal did not run")
    return branch, signal["head_sha"]


class Superseded(Exception):
    pass


def current(branch, candidate, authority):
    if protected_tip(branch) != candidate:
        raise Superseded
    require(protected_tip("main") == authority, "Main authority changed. Reinspect before release.")


def wait(run_id, workflow, ref, sha, attempt=1, operator=None):
    # A successful dispatch alone does not demonstrate qualification or deployment.
    while True:
        run = read(f"actions/runs/{run_id}")
        require(run["id"] == run_id and run["run_attempt"] == attempt
                and run["repository"]["full_name"] == REPO and run["event"] == "workflow_dispatch"
                and run["path"] == f".github/workflows/{workflow}" and run["head_branch"] == ref
                and run["head_sha"] == sha, "Dispatch identity or attempt changed")
        if operator:
            require(all(run[key]["type"] == "User" and run[key]["login"] == operator
                        for key in ("actor", "triggering_actor")), "Unexpected dispatch identity")
        if run["status"] == "completed":
            require(run["conclusion"] == "success", f"Run {run_id} ended without success")
            return
        time.sleep(30)


def dispatch(branch, candidate, authority, inputs, *, qualification=False):
    require(branch in {"dev", "uat"} and (not qualification or branch == "uat"), "Invalid ring")
    workflow = "ci.yml" if qualification else f"deploy-{branch}.yml"
    ref, sha = ("uat", candidate) if qualification else ("main", authority)
    require(gh("api", "user", "--jq", ".login") == OPERATOR, "Wrong dispatch principal")
    current(branch, candidate, authority)
    # One POST only. Never redispatch on a lost response or an ambiguous run ID.
    print(f"Requesting {workflow} for {branch} {candidate} via {sha}", flush=True)
    result = json.loads(gh("api", "-H", "X-GitHub-Api-Version: 2026-03-10", "--method", "POST",
                           f"{ROOT}/actions/workflows/{workflow}/dispatches", "--input", "-",
                           payload={"ref": ref, "inputs": inputs}))
    identifier = result["workflow_run_id"]
    require(type(identifier) is int and identifier > 0
            and result["html_url"] == f"https://github.com/{REPO}/actions/runs/{identifier}",
            "Uncertain dispatch. Reconcile before retrying.")
    print(result["html_url"], flush=True)
    wait(identifier, workflow, ref, sha, operator=OPERATOR)
    return identifier


def inspect_uat(candidate, authority):
    run = dispatch("uat", candidate, authority, {"operation": "inspect", "source_branch": "uat"})
    # Only the exact Main inspection run is a source of pins. No push artifacts.
    with tempfile.TemporaryDirectory() as tmp:
        gh("run", "download", str(run), "--repo", REPO, "--name", f"uat-inspection-{run}-1",
           "--dir", tmp)
        data = json.loads((Path(tmp) / "uat-inspection.json").read_text())
    require(data["authority_sha"] == authority and data["source_branch"] == "uat"
            and data["candidate_sha"] == candidate and SHA.fullmatch(data["base_sha"]),
            "Inspection does not describe this exact UAT candidate")
    return data


def pins(data):
    identifier, attempt = data["ci_run_id"], data["ci_run_attempt"]
    require(all(type(n) is int and n > 0 for n in (identifier, attempt)), "Invalid UAT attempt")
    return identifier, attempt


def release(branch, candidate, authority):
    current(branch, candidate, authority)
    inputs = {"operation": "deploy", "scope": "auto", "target": f"shared-{branch}", "sha": candidate}
    if branch == "dev":
        inputs["ref"] = "dev"
    elif branch == "uat":
        inputs["source_branch"] = "uat"
        report = inspect_uat(candidate, authority)
        reason = report["reason_code"]
        if reason == "source_only_update":
            print("UAT already covers this source-only change")
            return
        if reason in {"qualification_missing", "qualification_base_changed", "qualification_base_unpublished",
                      "qualification_in_flight"}:
            if reason == "qualification_in_flight":
                run, attempt = pins(report)
                wait(run, "ci.yml", "uat", candidate, attempt)
            else:
                run = dispatch(branch, candidate, authority, {"scope": "all", "uat_base_sha": report["base_sha"]},
                               qualification=True)
                attempt = 1
            refreshed = inspect_uat(candidate, authority)
            require(refreshed["base_sha"] == report["base_sha"] and pins(refreshed) == (run, attempt),
                    "Serving base or qualifying attempt moved")
            report = refreshed
        require(report["ready"] is True and report["reason_code"] == "qualified_current_ci",
                "UAT exact qualification unavailable. Inspect failed checks before retrying.")
        run, attempt = pins(report)
        inputs.update(ci_run_id=str(run), ci_run_attempt=str(attempt), ci_base_sha=report["base_sha"])
    else:
        raise RuntimeError("Invalid ring")
    dispatch(branch, candidate, authority, inputs)


if __name__ == "__main__":
    ring, tip = source(json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text()), os.environ)
    try:
        release(ring, tip, os.environ["GITHUB_SHA"])
    except Superseded:
        print("Superseded by a newer protected tip. No further dispatch.")
