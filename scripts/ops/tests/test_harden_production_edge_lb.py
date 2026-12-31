# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""No Edge lockdown without project confirmation and a live streaming check."""

import json
import os
import subprocess
import sys
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / "harden_production_edge_lb.sh"


def test_production_edge_safety_gates(tmp_path: Path) -> None:
    calls = tmp_path / "calls"
    gcloud = tmp_path / "gcloud"
    gcloud.write_text(
        f"#!{sys.executable}\n"
        + r"""
import json, os, sys
from pathlib import Path

args = sys.argv[1:]
cmd = " ".join(args)
with Path(__file__).with_name("calls").open("a") as log:
    log.write(cmd + "\n")
key = "CLOUDSDK_AUTH_ACCESS_TOKEN"
if args == ["auth", "application-default", "print-access-token"]:
    assert key not in os.environ
    print("fake-adc-sentinel")
    sys.exit()
assert os.environ[key] == "fake-adc-sentinel"
assert "--project=hushh-pda" in args
policy = "hussh-one-production-edge-v1"
root = "https://www.googleapis.com/compute/v1/projects/hushh-pda/"
if cmd.startswith("run services describe"):
    result = {"metadata": {"annotations": {"run.googleapis.com/ingress": "all"}}}
elif cmd.startswith("compute backend-services list"):
    result = [{"name": "edge", "timeoutSec": 300, "logConfig": {"enable": True},
               "selfLink": root + "global/backendServices/edge",
               "securityPolicy": root + "global/securityPolicies/" + policy,
               "loadBalancingScheme": "EXTERNAL_MANAGED",
               "backends": [{"group": root + "regions/us-central1/networkEndpointGroups/edge"}]}]
elif cmd.startswith("compute network-endpoint-groups describe"):
    result = {"networkEndpointType": "SERVERLESS", "cloudRun": {"service": "sandbox-edge-gateway"}}
elif cmd.startswith("container clusters describe"):
    result = {"autopilot": {"enabled": False}}
elif cmd.startswith("container clusters get-credentials"):
    assert os.environ["KUBECONFIG"] != str(Path.home() / ".kube" / "config")
    assert os.environ["CLOUDSDK_CONTAINER_USE_APPLICATION_DEFAULT_CREDENTIALS"] == "true"
    result = {}
elif cmd.startswith("container node-pools list"):
    result = [{"name": "spare", "config": {"spot": True}, "status": "RUNNING"}]
elif cmd.startswith("compute security-policies list"):
    result = [{"name": policy}]
elif cmd.startswith("compute security-policies describe"):
    result = {"rules": [
        {"priority": 1000, "action": "deny(403)", "match": {"expr": {
            "expression": "request.headers['user-agent'].lower().matches('sqlmap|nikto|masscan')"}}},
        {"priority": 2000, "action": "throttle", "match": {"config": {"srcIpRanges": ["*"]}},
         "rateLimitOptions": {"enforceOnKey": "IP", "conformAction": "allow", "exceedAction": "deny(429)",
                              "rateLimitThreshold": {"count": 600, "intervalSec": 60}}},
        {"priority": 2147483647, "action": "allow"}]}
else:
    raise AssertionError("unexpected operation")
print(json.dumps(result))
""",
        encoding="utf-8",
    )
    gcloud.chmod(0o700)
    kubectl = tmp_path / "kubectl"
    kubectl.write_text(
        """#!/bin/sh
case "$1 $2" in
  "get nodes") echo '{"items":[{"metadata":{"name":"node-1"}}]}' ;;
  "get pods") printf '%s\\n' 'node-1 kube-system Running' 'node-1 app Running' 'node-1 app Pending' 'node-1 done Succeeded' ;;
  *) exit 1 ;;
esac
""",
        encoding="utf-8",
    )
    kubectl.chmod(0o700)
    probe = tmp_path / "probe"
    probe.write_text(
        '#!/bin/sh\n[ -z "$CLOUDSDK_AUTH_ACCESS_TOKEN" ] && touch "$HOME/probed"\n'
        "echo fake-adc-sentinel >&2\nexit 1\n",
        encoding="utf-8",
    )
    probe.chmod(0o700)
    env = {
        "PATH": os.pathsep.join([str(tmp_path), "/bin", "/usr/bin"]),
        "HOME": str(tmp_path),
    }
    subprocess.run(["bash", "-n", str(SCRIPT)], check=True, env=env)

    def check(name: str, *flags: str) -> dict:
        receipt = tmp_path / name
        result = subprocess.run(
            ["bash", str(SCRIPT), "--receipt", str(receipt), *flags],
            env=env,
            capture_output=True,
            check=False,
            timeout=15,
        )
        assert result.returncode == (0 if name == "dry" else 1)
        assert (
            b"fake-adc-sentinel"
            not in result.stdout + result.stderr + receipt.read_bytes()
        )
        return dict(json.loads(receipt.read_text(encoding="utf-8")))

    confirm = ("--confirm-project", "hushh-pda")
    assert check("missing", "--execute")["phase"] == "arguments"
    assert check("unarmed", "--remove-spot-pool", *confirm)["phase"] == "arguments"
    assert (
        check("wrong", "--execute", "--confirm-project", "wrong")["phase"]
        == "arguments"
    )
    assert (
        check("skip", "--execute", *confirm, "--skip-stream-probe")["phase"]
        == "arguments"
    )
    assert not calls.exists()
    dry = check("dry")
    assert dry["status"] == "dry_run" and dry["changes"] == []
    assert dry["ingress"] == "all" and dry["pools"][0]["spot"] is True
    assert dry["backends"][0]["target"] == "sandbox-edge-gateway"
    blocked = check("stream", "--execute", *confirm, "--stream-probe", str(probe))
    assert blocked["status"] == "blocked" and blocked["phase"] == "stream"
    assert (tmp_path / "probed").exists()
    spot = check(
        "busy",
        "--execute",
        *confirm,
        "--stream-probe",
        str(probe),
        "--remove-spot-pool",
    )
    assert spot["reason"] == "active workloads on Spot"
    assert spot["pools"][0]["active_workloads"] == 2
    log = calls.read_text(encoding="utf-8")
    assert log.count("auth application-default print-access-token") == 3
    for forbidden in (
        "config set",
        "fake-adc-sentinel",
        " update ",
        " delete ",
        " create ",
    ):
        assert forbidden not in log
