# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Exercise production dark routing, including a public gateway coupled to stage."""

import hashlib
import importlib.util
import json
import subprocess
from pathlib import Path

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "scripts/deploy"
TAG = "dark-112233-1"
LIVE = "sandbox-edge-gateway-00041-rx8"
HUB = "https://consent-protocol-fixture-uc.a.run.app"
EDGE = "https://sandbox-edge-gateway-fixture-uc.a.run.app"
DARK = EDGE.replace("https://", f"https://{TAG}---")
STAGE = HUB.replace("https://", "https://stage---")
IMAGE = "repo@sha256:" + "a" * 64


def load_route():
    spec = importlib.util.spec_from_file_location("route", SCRIPT / "dark_sandbox_route.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def revision(name, **settings):
    return {
        "metadata": {"name": name},
        "spec": {
            "containers": [
                {"env": [{"name": k, "value": v} for k, v in settings.items()], "image": IMAGE}
            ]
        },
        "status": {"conditions": [{"type": "Ready", "status": "True"}]},
    }


def test_route_is_bound_to_serving_revisions_and_public_baseline(monkeypatch):
    route = load_route()
    rows = [{"percent": 100, "revisionName": LIVE}]
    candidate = f"{route.EDGE}-{TAG}"
    docs = {
        route.API: {"status": {"url": HUB}},
        route.EDGE: {"status": {"url": EDGE, "traffic": rows}},
        LIVE: revision(LIVE, HUSSH_HUB_URL=HUB, HUSSH_SANDBOX_POOL="hussh-one-warm-pool"),
        candidate: revision(
            candidate,
            HUSSH_HUB_URL=STAGE,
            HUSSH_SANDBOX_POOL=f"one-{TAG}",
            HUSSH_SANDBOX_EDGE_PUBLIC_URL=DARK,
        ),
        "api-rev": revision(
            "api-rev", HUSSH_HUB_BASE_URL=STAGE, HUSSH_SANDBOX_EDGE_PUBLIC_URL=DARK
        ),
    }
    monkeypatch.setattr(route, "describe", lambda kind, name: docs[name])
    assert route.verify(TAG) == LIVE
    rows.append({"tag": TAG, "url": DARK, "revisionName": candidate})
    with pytest.raises(SystemExit, match="already in use"):
        route.verify(TAG)
    assert route.verify(TAG, public=LIVE, image=IMAGE, candidate="api-rev") == DARK
    with pytest.raises(SystemExit, match="public Edge revision changed"):
        route.verify(TAG, public="other")
    with pytest.raises(SystemExit, match="image mismatch"):
        route.verify(TAG, public=LIVE, image="other")
    for key, invalid in [("percent", 1), ("revisionName", LIVE), ("url", EDGE)]:
        with monkeypatch.context() as patch:
            patch.setitem(rows[1], key, invalid)
            with pytest.raises(SystemExit):
                route.verify(TAG, public=LIVE)
    for name, key, invalid in [
        (LIVE, "HUSSH_HUB_URL", STAGE),
        (candidate, "HUSSH_SANDBOX_POOL", "hussh-one-warm-pool"),
        (candidate, "HUSSH_HUB_URL", HUB),
        ("api-rev", "HUSSH_SANDBOX_EDGE_PUBLIC_URL", EDGE),
        ("api-rev", "HUSSH_HUB_BASE_URL", HUB),
    ]:
        env = docs[name]["spec"]["containers"][0]["env"]
        with monkeypatch.context() as patch:
            patch.setitem(next(x for x in env if x["name"] == key), "value", invalid)
            with pytest.raises(SystemExit):
                route.verify(TAG, public=LIVE, candidate="api-rev")


def test_dark_reconcile_cannot_change_public_resources(tmp_path):
    # Shell functions simulate cloud clients. The real reconciler renders and submits manifests.
    stubs = r"""
python3() {
  case "$*" in
    *dark_sandbox_route.py*--image*) printf '%s\n' "$*" > "$OUT/proof"; echo "$DARK_URL" ;;
    *dark_sandbox_route.py*) echo "$PUBLIC_EDGE_REVISION" ;;
    *) command python3 "$@" ;;
  esac
}
curl() { [[ "$*" == *"$DARK_URL/health" ]]; }
docker() {
  [[ "$*" == "buildx imagetools inspect --raw $REPO@$DIGEST" ]] || return 94
  printf '%s' "$MANIFEST"
}
gcloud() {
  echo "$*" >> "$OUT/cloud"
  case "$*" in
    "auth configure-docker us-central1-docker.pkg.dev --quiet") ;;
    "secrets describe "*|"iam service-accounts describe "*) ;;
    "container clusters describe "*clusterCaCertificate*) echo Y2E= ;;
    "container clusters describe "*) echo 192.0.2.1 ;;
    "artifacts docker images describe "*"$HUSSH_EXPECTED_POD_TAG"*) echo "$DIGEST" ;;
    "run services describe consent-protocol "*) echo "$HUB_URL_STUB" ;;
    "run services describe sandbox-edge-gateway "*) echo "$EDGE_URL_STUB" ;;
    "run services describe hushh-webapp "*) echo https://frontend.invalid ;;
    "run deploy sandbox-edge-gateway "*) cp "$ENV_FILE" "$OUT/edge.yaml" ;;
    *) return 92 ;;
  esac
}
kubectl() {
  shift 3
  echo "$*" >> "$OUT/kube"
  case "$*" in
    *"get role "*) cat "$OUT/role" ;;
    *"get rolebinding "*) cat "$OUT/binding" ;;
    *"get secret "*|*"rollout status "*) ;;
    *"get svc "*) echo 192.0.2.2 ;;
    "apply -f "*) cp "$3" "$OUT/rendered.yaml" ;;
    *) return 93 ;;
  esac
}
source scripts/deploy/reconcile-sandbox-cluster.sh
"""
    namespace = {"namespace": "hussh-agents"}
    group = "rbac.authorization.k8s.io"
    (tmp_path / "role").write_text(
        json.dumps(
            {
                "metadata": namespace,
                "rules": [
                    {
                        "apiGroups": ["", "extensions.agents.x-k8s.io"],
                        "resources": ["sandboxclaims", "sandboxwarmpools", "pods"],
                        "verbs": ["get", "patch", "create", "delete"],
                    }
                ],
            }
        )
    )
    (tmp_path / "binding").write_text(
        json.dumps(
            {
                "metadata": namespace,
                "roleRef": {"apiGroup": group, "kind": "Role", "name": "sandbox-edge-allocator"},
                "subjects": [{"apiGroup": group, "kind": "User", "name": "edge@example.invalid"}],
            }
        )
    )
    child = IMAGE.split("@")[1]
    manifest = json.dumps(
        {
            "schemaVersion": 2,
            "mediaType": "application/vnd.oci.image.index.v1+json",
            "manifests": [
                {
                    "mediaType": "application/vnd.oci.image.manifest.v1+json",
                    "digest": digest,
                    "platform": {"os": system, "architecture": arch},
                    "size": 123,
                }
                for digest, system, arch in [
                    ("sha256:" + "c" * 64, "unknown", "unknown"),
                    (child, "linux", "amd64"),
                ]
            ],
        }
    )
    env = {
        "REPO": "us-central1-docker.pkg.dev/hushh-pda/one-pod-release/consent-protocol-pod",
        "MANIFEST": manifest,
        "OUT": str(tmp_path),
        "GCP_PROJECT_ID": "hushh-pda",
        "HUSSH_SANDBOX_EDGE_SA": "edge@example.invalid",
        "HUSSH_EXPECTED_POD_TAG": "prod-" + "b" * 40 + "-112233-1",
        "DARK_URL": DARK,
        "DARK_EDGE_TAG": TAG,
        "PUBLIC_EDGE_REVISION": LIVE,
        "HUSSH_SANDBOX_WARM_REPLICAS": "1",
        "SANDBOX_HUB_TAG": "stage",
        "DIGEST": "sha256:" + hashlib.sha256(manifest.encode()).hexdigest(),
        "HUB_URL_STUB": HUB,
        "EDGE_URL_STUB": EDGE,
        "CLOUDSDK_AUTH_ACCESS_TOKEN": "fixture",
    }

    def reconcile(**changes):
        return subprocess.run(  # noqa: S603
            ["/bin/bash", "-euc", stubs],
            cwd=ROOT,
            env={**env, **changes},
            text=True,
            capture_output=True,
            timeout=12,
        )

    for bad_replicas in ("", "2", "-1", "01", "true"):
        assert reconcile(HUSSH_SANDBOX_WARM_REPLICAS=bad_replicas).returncode
    assert reconcile(DARK_EDGE_TAG="dark-456-1").returncode
    assert reconcile(DIGEST="").returncode
    assert reconcile(MANIFEST=manifest + " ").returncode
    assert reconcile(HUSSH_POD_REPO="other.invalid/other").returncode
    assert not (tmp_path / "kube").exists()
    result = reconcile()
    assert result.returncode == 0, result.stderr
    cloud = (tmp_path / "cloud").read_text()
    assert "consent-protocol-pod:latest" not in cloud and "versions access" not in cloud
    executable = env["REPO"] + "@" + child
    assert "--image=" + executable in cloud
    assert "--image " + executable in (tmp_path / "proof").read_text()
    assert "--no-traffic" in cloud and "--min-instances=1" in cloud
    assert "--allow-unauthenticated" not in cloud and "--tag=" + TAG in cloud
    assert "services update" not in cloud and cloud.count("run deploy ") == 1
    kube = (tmp_path / "kube").read_text()
    assert kube.count("apply -f") == 1 and "delete" not in kube and "create " not in kube
    template, pool = yaml.safe_load_all((tmp_path / "rendered.yaml").read_text())
    edge = yaml.safe_load((tmp_path / "edge.yaml").read_text())
    assert pool["metadata"]["name"] == edge["HUSSH_SANDBOX_POOL"] == "one-" + TAG
    assert pool["spec"]["replicas"] == 1
    assert (
        pool["spec"]["sandboxTemplateRef"]["name"] == template["metadata"]["name"] == "pod-" + TAG
    )
    assert template["spec"]["podTemplate"]["spec"]["containers"][0]["image"].endswith(
        "@" + env["DIGEST"]
    )
    sandbox = template["spec"]["podTemplate"]["spec"]["containers"][0]
    assert {v["name"]: v.get("value") for v in sandbox["env"]}["ONE_CHAT_TASKS_ENABLED"] == "1"
    assert "ONE_CHAT_TASKS_ENABLED" not in edge
    assert edge["HUSSH_HUB_URL"] == STAGE and edge["HUSSH_SANDBOX_EDGE_PUBLIC_URL"] == DARK

    # Explicit cold opt-out (replicas=0) stays valid on stage_dark.
    cold = reconcile(HUSSH_SANDBOX_WARM_REPLICAS="0")
    assert cold.returncode == 0, cold.stderr
    _, cold_pool = yaml.safe_load_all((tmp_path / "rendered.yaml").read_text())
    assert cold_pool["metadata"]["name"] == "one-" + TAG
    assert cold_pool["spec"]["replicas"] == 0


@pytest.mark.parametrize("route,expected", [("fixture", "stage_dark"), ("", "live")])
def test_primary_and_phone_fallback_share_the_selected_posture(route, expected):
    run = r"""
source scripts/deploy/backend-phone-rollback.sh
stage_phone_rollback() { printf 'rollback %s %s\n' "$TRAFFIC_POSTURE" "$*"; }
capture() { printf 'primary %s\n' "$*"; }
_DARK_EDGE_ROUTE=$1
dark_candidate_env=HUSHH_TRAFFIC_POSTURE=stage_dark
deploy_phone_phase standard fake fake production hushh-pda true capture '--set-env-vars=^|^HUSHH_TRAFFIC_POSTURE=live' --no-traffic
"""
    lines = subprocess.check_output(  # noqa: S603
        ["/bin/bash", "-euc", run, "phone", route], cwd=ROOT, text=True
    ).splitlines()
    flags = f"--set-env-vars=^|^HUSHH_TRAFFIC_POSTURE={expected} --no-traffic"
    assert lines[0].startswith(f"rollback {expected} ") and lines[0].endswith(flags)
    assert lines[1] == f"primary {flags}"


@pytest.mark.parametrize("problem", [None, "missing", "wrong-tag", "traffic", "live", "empty"])
def test_dark_stage_requires_unchanged_public_and_exact_candidate(problem):
    route = load_route()
    live = {"revisionName": "live", "percent": 100}
    stage = {"tag": "stage", "revisionName": "candidate"}
    rows = [live, stage]
    if problem == "missing":
        rows.pop()
    elif problem == "wrong-tag":
        stage["revisionName"] = "stale"
    elif problem == "traffic":
        stage["percent"] = 1
    elif problem == "live":
        live["revisionName"] = "changed"
    elif problem == "empty":
        rows.clear()
    doc = {"status": {"traffic": rows}}
    if problem:
        with pytest.raises(SystemExit):
            route.verify_stage(doc, "live", "candidate", True)
    else:
        route.verify_stage(doc, "live", "candidate", True)
        route.verify_stage(doc, "live", "", False)


def workflow_steps():
    workflow = yaml.safe_load((ROOT / ".github/workflows/deploy-production.yml").read_text())
    return {step["name"]: step for step in workflow["jobs"]["deploy"]["steps"]}


@pytest.mark.parametrize("posture", ["stage_dark", "live"])
def test_required_public_fence_blocks_only_dark_stage(tmp_path, posture):
    step = workflow_steps()["Qualify uninterrupted account deletion"]["run"]
    # Supply the classifier result, then run the complete workflow decision,
    # including the independently reviewed exception, without a cloud lookup.
    _, classified, body = step.partition('--github-output "$GITHUB_OUTPUT")"')
    assert classified
    output = tmp_path / "out"
    result = subprocess.run(  # noqa: S603
        ["/bin/bash", "-euc", body],
        env={
            "TRAFFIC_POSTURE": posture,
            "decision": "fence_required",
            "HELD_REVIEW": "false",
            "GITHUB_OUTPUT": str(output),
        },
        capture_output=True,
        text=True,
        timeout=5,
    )
    if posture == "stage_dark":
        assert result.returncode != 0 and "cannot install" in result.stderr and not output.exists()
    else:
        assert result.returncode == 0 and output.read_text().strip() == "required=true"


@pytest.mark.parametrize(
    ("posture", "phase", "expected"),
    [
        ("stage_dark", "standard", ["observe"]),
        ("live", "standard", ["replay"]),
        ("live", "cold", ["observe", "replay", "observe"]),
    ],
)
def test_dark_schema_observation_preserves_live_replay(posture, phase, expected):
    run = workflow_steps()["Apply production DB migrations behind account deletion fence"]["run"]
    start = run.index('if [[ "$PHONE_DEPLOY_PHASE" == cold || "$TRAFFIC_POSTURE"')
    end = run.index('if [[ "$PHONE_DEPLOY_PHASE" == cold ]]; then', start)
    body = run[start:end].replace("${{ env.PROTOCOL_PYTHON }}", "record")
    calls = subprocess.check_output(  # noqa: S603
        ["/bin/bash", "-euc", 'record() { echo "${!#}"; }\n' + body],
        cwd=ROOT,
        env={"TRAFFIC_POSTURE": posture, "PHONE_DEPLOY_PHASE": phase},
        text=True,
        timeout=5,
    )
    assert calls.splitlines() == expected


def test_verify_live_enforces_canonical_hub_and_rejects_stage_hub(monkeypatch):
    route = load_route()
    rows = [{"percent": 100, "revisionName": LIVE}]
    docs = {
        route.API: {"status": {"url": HUB}},
        route.EDGE: {"status": {"url": EDGE, "traffic": rows}},
        LIVE: revision(
            LIVE,
            HUSSH_HUB_URL=HUB,
            HUSSH_SANDBOX_POOL="hussh-one-warm-pool",
            HUSSH_SANDBOX_EDGE_PUBLIC_URL=EDGE,
        ),
    }
    monkeypatch.setattr(route, "describe", lambda kind, name: docs[name])
    assert route.verify_live(image=IMAGE) == LIVE

    # Negative controls: live gateway pointing to stage--- Hub, wrong pool, wrong URL, or wrong image must fail closed.
    for key, invalid in (
        ("HUSSH_HUB_URL", STAGE),
        ("HUSSH_SANDBOX_POOL", f"one-{TAG}"),
        ("HUSSH_SANDBOX_EDGE_PUBLIC_URL", DARK),
    ):
        env = docs[LIVE]["spec"]["containers"][0]["env"]
        with monkeypatch.context() as patch:
            patch.setitem(next(x for x in env if x["name"] == key), "value", invalid)
            with pytest.raises(SystemExit):
                route.verify_live(image=IMAGE)
    with pytest.raises(SystemExit, match="image mismatch"):
        route.verify_live(image="repo@sha256:" + "b" * 64)


@pytest.mark.parametrize("environment", ["dev", "uat", "production"])
def test_live_reconcile_resolves_executable_digest_for_edge_and_gate(tmp_path, environment):
    child = IMAGE.split("@")[1]
    manifest = json.dumps(
        {
            "schemaVersion": 2,
            "mediaType": "application/vnd.oci.image.index.v1+json",
            "manifests": [
                {
                    "mediaType": "application/vnd.oci.image.manifest.v1+json",
                    "digest": "sha256:" + "c" * 64,
                    "platform": {"os": "unknown", "architecture": "unknown"},
                    "size": 123,
                },
                {
                    "mediaType": "application/vnd.oci.image.manifest.v1+json",
                    "digest": child,
                    "platform": {"os": "linux", "architecture": "amd64"},
                    "size": 456,
                },
            ],
        }
    )
    index_digest = "sha256:" + hashlib.sha256(manifest.encode()).hexdigest()
    repo = "us-central1-docker.pkg.dev/hushh-pda/one-pod-release/consent-protocol-pod"
    # Run the executable-image pin block directly from reconcile-sandbox-cluster.sh.
    script = (SCRIPT / "reconcile-sandbox-cluster.sh").read_text()
    start = script.index("# Kubernetes consumes the signed index.")
    end = script.index('CA_FILE="${WORK_DIR}/ca.crt"', start)
    snippet = script[start:end]
    runner = f"""
set -euo pipefail
WORK_DIR="$OUT"
DEPLOY_ENV="{environment}"
DARK_EDGE_TAG=""
POD_REPO="{repo}"
EXPECTED_TAG="prod-{"b" * 40}-112233-1"
IMAGE_REF="{repo}@{index_digest}"
gcloud() {{ echo "$*" >> "$OUT/cloud"; }}
docker() {{
  [[ "$*" == "buildx imagetools inspect --raw $IMAGE_REF" ]] || return 94
  printf '%s' "$MANIFEST"
}}
{snippet}
printf 'IMAGE_REF=%s\\nEDGE_IMAGE_REF=%s\\n' "$IMAGE_REF" "$EDGE_IMAGE_REF" > "$OUT/resolved"
"""
    result = subprocess.run(  # noqa: S603
        ["/bin/bash", "-euc", runner],
        cwd=ROOT,
        env={
            "OUT": str(tmp_path),
            "MANIFEST": manifest,
            "PATH": "/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin",
        },
        text=True,
        capture_output=True,
        timeout=12,
    )
    assert result.returncode == 0, result.stderr
    resolved = dict(line.split("=", 1) for line in (tmp_path / "resolved").read_text().splitlines())
    assert resolved["IMAGE_REF"] == f"{repo}@{index_digest}"
    assert resolved["EDGE_IMAGE_REF"] == f"{repo}@{child}"
    assert '--live --image "${EDGE_IMAGE_REF}"' in script


@pytest.mark.parametrize("environment, expected", [("dev", "1"), ("uat", "1"), ("production", "0")])
def test_chat_tasks_in_the_ordinary_sandbox_pool(tmp_path, environment, expected):
    script = (SCRIPT / "reconcile-sandbox-cluster.sh").read_text()
    render = script[
        script.index('TEMPLATE_MANIFEST="') : script.index('kctl apply -f "${TEMPLATE_MANIFEST}"')
    ]
    subprocess.run(  # noqa: S603 -- render the checked-in manifest without kubectl
        ["/bin/bash", "-euc", render],
        env={
            "WORK_DIR": str(tmp_path),
            "DEPLOY_ENV": environment,
            "DARK_EDGE_TAG": "",
            "ONE_CHAT_TASKS_ENABLED": "1",
            "IMAGE_REF": IMAGE,
            "SANDBOX_MEMORY_LIMIT": "6Gi",
            "SANDBOX_NODE_SELECTOR": "",
            "SENTINEL_CLUSTER_IP": "192.0.2.1",
            "WARM_REPLICAS": "1",
            "SANDBOX_OAUTH_ENV": "",
            "UAT_MAIL_SIDECAR": "",
        },
        check=True,
        timeout=5,
    )
    template, _ = yaml.safe_load_all((tmp_path / "sandbox-template-and-pool.yaml").read_text())
    sandbox = template["spec"]["podTemplate"]["spec"]["containers"][0]
    assert {v["name"]: v.get("value") for v in sandbox["env"]}["ONE_CHAT_TASKS_ENABLED"] == expected


def stage_traffic(route):
    """Public release, its rollback, two older stage copies and the new stage."""
    edge = {
        "status": {
            "url": EDGE,
            "traffic": [
                {"revisionName": LIVE, "percent": 100},
                {"revisionName": f"{route.EDGE}-dark-100-1-warm", "tag": "dark-100-1"},
                {"revisionName": f"{route.EDGE}-dark-90-1", "tag": "dark-90-1"},
                {"revisionName": f"{route.EDGE}-{TAG}-warm", "tag": TAG},
            ],
        }
    }
    api = {
        "status": {
            "url": HUB,
            "traffic": [
                # Cloud Run can split a serving revision and its tag across two rows.
                {"revisionName": "api-live", "percent": 100},
                {"revisionName": "api-live", "tag": "account-deletion-80"},
                {"revisionName": "api-rollback", "tag": "account-deletion-70"},
                {"revisionName": "api-phone", "tag": "account-deletion-75"},
                {"revisionName": "api-phone", "tag": "phone-rollback-75"},
                {"revisionName": "api-old-stage", "tag": "account-deletion-100"},
                {"revisionName": "api-new-stage", "tag": "account-deletion-112233"},
                {"revisionName": "api-new-stage", "tag": "stage"},
            ],
        }
    }
    return {
        route.EDGE: edge,
        route.API: api,
        "api-rollback": revision("api-rollback", HUSSH_HUB_BASE_URL=HUB),
        "api-old-stage": revision("api-old-stage", HUSSH_HUB_BASE_URL=STAGE),
    }


def test_only_superseded_stage_copies_are_retired(monkeypatch):
    route = load_route()
    docs = stage_traffic(route)
    calls = []
    monkeypatch.setattr(route, "describe", lambda kind, name: docs[name])
    monkeypatch.setattr(route.subprocess, "check_call", lambda cmd, **kw: calls.append(cmd))
    route.retire_superseded_stage(TAG, "api-new-stage")
    assert [(cmd[4], cmd[7]) for cmd in calls] == [
        (route.API, "--remove-tags=account-deletion-100"),
        (route.EDGE, "--remove-tags=dark-100-1,dark-90-1"),
    ]

    # A second run has nothing left to retire and changes nothing.
    for name in (route.API, route.EDGE):
        removed = {"account-deletion-100", "dark-100-1", "dark-90-1"}
        rows = docs[name]["status"]["traffic"]
        docs[name]["status"]["traffic"] = [r for r in rows if r.get("tag") not in removed]
    calls.clear()
    route.retire_superseded_stage(TAG, "api-new-stage")
    assert calls == []


@pytest.mark.parametrize("service", ["edge", "api"])
def test_retirement_refuses_until_the_new_stage_is_tagged(monkeypatch, service):
    route = load_route()
    docs = stage_traffic(route)
    name, tag = (route.EDGE, TAG) if service == "edge" else (route.API, "stage")
    rows = docs[name]["status"]["traffic"]
    docs[name]["status"]["traffic"] = [r for r in rows if r.get("tag") != tag]
    monkeypatch.setattr(route, "describe", lambda kind, name: docs[name])
    monkeypatch.setattr(route.subprocess, "check_call", lambda *a, **k: pytest.fail("changed"))
    with pytest.raises(SystemExit, match="refused"):
        route.retire_superseded_stage(TAG, "api-new-stage")


def test_retirement_runs_only_after_the_stage_proof():
    document = yaml.safe_load((ROOT / ".github/workflows/deploy-production.yml").read_text())
    steps = next(
        job["steps"]
        for job in document["jobs"].values()
        if any(step.get("id") == "dark-proof" for step in job.get("steps", ()))
    )
    ids = [step.get("id") for step in steps]
    retire = steps[ids.index("retire-superseded-stage")]
    assert ids.index("retire-superseded-stage") == ids.index("dark-proof") + 1
    assert "steps.dark-proof.outcome == 'success'" in retire["if"]
    # A leftover warm copy must not turn a proven stage red.
    assert retire["continue-on-error"] is True
    # Nothing retires a gateway before the proof.
    assert "--retire-superseded" not in (SCRIPT / "reconcile-sandbox-cluster.sh").read_text()
    for step in steps[: ids.index("dark-proof") + 1]:
        assert "--retire-superseded" not in step.get("run", "")
    assert "--retire-pools" in retire["run"]


def test_stage_dark_workflow_defaults_to_one_warm_standby_pod():
    step = workflow_steps()[
        "Build and reconcile Production Confidential Sandbox cluster and Edge Gateway"
    ]
    assert (
        step["env"]["STAGE_DARK_WARM_REPLICAS"]
        == "${{ vars.HUSSH_STAGE_DARK_WARM_REPLICAS || '1' }}"
    )
    assert 'HUSSH_SANDBOX_WARM_REPLICAS="${STAGE_DARK_WARM_REPLICAS:-1}"' in step["run"]


def test_only_superseded_dark_warm_pools_scale_to_zero(monkeypatch):
    route = load_route()
    pools = {
        "items": [
            {"metadata": {"name": "hussh-one-warm-pool"}, "spec": {"replicas": 2}},
            {"metadata": {"name": "one-dark-90-1"}, "spec": {"replicas": 1}},
            {"metadata": {"name": "one-dark-100-1"}, "spec": {"replicas": 0}},
            {"metadata": {"name": f"one-{TAG}"}, "spec": {"replicas": 1}},
            {"metadata": {"name": "one-dark-95-1"}, "spec": {"replicas": 1}},
        ]
    }
    assert route.superseded_dark_pools(pools, tag=TAG) == ["one-dark-90-1", "one-dark-95-1"]
    patched = []
    monkeypatch.setattr(route, "_cluster_connection", lambda: ("192.0.2.1", b"ca", "tok"))

    def fake_k8s(endpoint, ca_pem, token, path, *, method="GET", payload=None):
        if method == "GET":
            return pools
        patched.append((method, path, payload))
        return {}

    monkeypatch.setattr(route, "_k8s_request", fake_k8s)
    assert route.retire_superseded_dark_pools(TAG) == ["one-dark-90-1", "one-dark-95-1"]
    assert patched == [
        ("PATCH", f"{route.SANDBOX_WARMPOOL_API}/one-dark-90-1", {"spec": {"replicas": 0}}),
        ("PATCH", f"{route.SANDBOX_WARMPOOL_API}/one-dark-95-1", {"spec": {"replicas": 0}}),
    ]
    missing = {"items": [p for p in pools["items"] if p["metadata"]["name"] != f"one-{TAG}"]}
    with pytest.raises(SystemExit, match="current dark warm pool is missing"):
        route.superseded_dark_pools(missing, tag=TAG)
