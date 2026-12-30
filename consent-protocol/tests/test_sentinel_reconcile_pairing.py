# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Every Sentinel replica must be reachable for gateway revocation."""

import re
from pathlib import Path

import yaml


def test_sentinel_scale_out_requires_serving_discovery_gateway() -> None:
    root = Path(__file__).resolve().parents[2]
    script = (root / "scripts/deploy/reconcile-sandbox-cluster.sh").read_text()
    manifest = script.split('cat > "${SENTINEL_MANIFEST}" <<EOF\n', 1)[1].split("\nEOF", 1)[0]
    specs = {doc["kind"]: doc["spec"] for doc in yaml.safe_load_all(manifest) if "spec" in doc}
    hpa = specs["HorizontalPodAutoscaler"]
    assert hpa["scaleTargetRef"]["name"] == "sentinel-egress-proxy"
    assert specs["Deployment"]["replicas"] == "${SENTINEL_REPLICAS}"
    assert hpa["minReplicas"] == "${SENTINEL_MIN_REPLICAS}"
    minimum = int(script.split("HUSSH_SENTINEL_REPLICAS:-", 1)[1].split("}", 1)[0])
    if max(minimum, hpa["maxReplicas"]) <= 2:
        return

    guard = script.split("verify_sentinel_discovery() {", 1)[1].split("\n}", 1)[0]
    for required in (
        "hussh-sandbox-system",
        "get role ",
        "get rolebinding ",
        '"$EDGE_SA"',
        '"discovery.k8s.io"',
        '"endpointslices"',
        '{"get", "list"}',
        "roleRef",
        "subjects",
    ):
        assert required in guard
    reconcile = script.split("reconcile_shared_cluster() {", 1)[1].split("\n}", 1)[0]
    assert re.search(r"^\s*verify_sentinel_discovery\s*$", reconcile, re.M)

    deploy = script.index('gcloud run deploy "${EDGE_SERVICE}"')
    assert script.index("\n  reconcile_shared_cluster\n") < deploy
    env = yaml.safe_load(
        "\n".join(re.findall(r'cat >>? "\${ENV_FILE}" <<EOF\n(.*?)\nEOF', script[:deploy], re.S))
    )
    assert env["HUSSH_SENTINEL_DYNAMIC_DISCOVERY"] == "1"
    assert env["HUSSH_SENTINEL_EXPECTED_REPLICAS"] == "${SENTINEL_REPLICAS}"
    assert '--env-vars-file="${ENV_FILE}"' in script[deploy:].split("--quiet", 1)[0]
    route = script.index('gcloud run services update-traffic "${EDGE_SERVICE}"')
    serving = script.index("json(status.traffic)")
    apply = 'kctl apply -f "${SENTINEL_MANIFEST}"'
    assert script.count(apply) == 1
    assert script.count("kind: HorizontalPodAutoscaler") == 1
    assert (
        "kind: Deployment"
        not in script.split("kctl apply -f - >/dev/null <<EOF", 1)[1].split("\nEOF", 1)[0]
    )
    assert deploy < route < serving < script.index(apply)
