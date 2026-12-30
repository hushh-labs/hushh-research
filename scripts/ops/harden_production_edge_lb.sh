#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
set +x
set -euo pipefail
umask 077

# The approved signed-in probe opens both streams through the production HTTPS LB.
# It receives --nonce and --backend, then emits one JSON object with nonce, backend,
# host, peer_ip, issued_origin (from the live pod_url), sse_path, websocket_path
# (no queries), sse_seconds and websocket_seconds. Use the issued URL without
# rewriting the host. Durations are measured between the first and last
# successful frames. The probe owns user authentication. No ADC goes to the probe.
exec python3 - "$@" <<'PY'
import argparse
import json
import os
import re
import secrets
import subprocess
import sys
import tempfile
import time
from pathlib import Path

PROJECT = "hushh-pda"
REGION = "us-central1"
EDGE = "sandbox-edge-gateway"
CLUSTER = "hussh-one-sandbox-prod"
POLICY = "hussh-one-production-edge-v1"
POLICY_URL = f"/projects/{PROJECT}/global/securityPolicies/{POLICY}"
INGRESS = "internal-and-cloud-load-balancing"
BOT = "request.headers['user-agent'].lower().matches('sqlmap|nikto|masscan')"
parser = argparse.ArgumentParser(allow_abbrev=False)
parser.add_argument("--receipt", required=True, type=Path)
parser.add_argument("--execute", action="store_true")
parser.add_argument("--confirm-project")
parser.add_argument("--stream-probe", type=Path, help="Trusted authenticated SSE + WS client")
parser.add_argument("--skip-stream-probe", action="store_true", help="Dry run only")
parser.add_argument("--remove-spot-pool", action="store_true")
args = parser.parse_args()
report = {"project": PROJECT, "execute": args.execute, "phase": "arguments", "changes": []}


def require(ok, reason):
    if not ok:
        raise RuntimeError(reason)


def run(cmd, env, timeout=120):
    result = subprocess.run(cmd, env=env, capture_output=True, timeout=timeout, check=False)
    require(result.returncode == 0, "command failed")
    return result.stdout


def cloud(*cmd, fmt="json"):
    data = run(["gcloud", *cmd, "--project=" + PROJECT, "--quiet", "--format=" + fmt], cloud_env)
    return json.loads(data) if fmt != "none" and data.strip() else None


def change(label, *cmd):
    require(args.execute and args.confirm_project == PROJECT, "mutation not authorized")
    cloud(*cmd, fmt="none")
    report["changes"].append(label)


def ingress():
    service = cloud("run", "services", "describe", EDGE, "--region=" + REGION,
                    fmt="json(metadata.annotations)")
    return service["metadata"]["annotations"]["run.googleapis.com/ingress"]


def inventory():
    records = []
    prefix = f"/projects/{PROJECT}/regions/{REGION}/networkEndpointGroups/"
    for item in cloud("compute", "backend-services", "list"):
        record = {key: item.get(key) for key in ("name", "region", "timeoutSec",
                                               "securityPolicy", "logConfig")}
        records.append(record)
        if not item["selfLink"].endswith(f"/projects/{PROJECT}/global/backendServices/{item['name']}"):
            continue
        if item.get("loadBalancingScheme") not in ("EXTERNAL", "EXTERNAL_MANAGED"):
            continue
        groups = item.get("backends", [])
        if len(groups) != 1 or prefix not in groups[0]["group"]:
            continue
        name = groups[0]["group"].split("/")[-1]
        neg = cloud("compute", "network-endpoint-groups", "describe", name, "--region=" + REGION)
        target = neg.get("cloudRun", {})
        if (neg.get("networkEndpointType") == "SERVERLESS"
                and target.get("service") in (EDGE, "consent-protocol", "hushh-webapp")
                and not target.get("tag") and not target.get("urlMask")):
            record["target"] = target["service"]
    return records


def policy_ok():
    rules = cloud("compute", "security-policies", "describe", POLICY)["rules"]
    by_priority = {rule["priority"]: rule for rule in rules if not rule.get("preview")}
    bot, rate = by_priority[1000], by_priority[2000]
    options = rate["rateLimitOptions"]
    require(options["conformAction"] == "allow" and bot["action"] == "deny(403)"
            and bot["match"]["expr"]["expression"] == BOT
            and rate["action"] == "throttle" and options["enforceOnKey"] == "IP"
            and options["exceedAction"] == "deny(429)"
            and options["rateLimitThreshold"] == {"count": 600, "intervalSec": 60}
            and rate["match"]["config"]["srcIpRanges"] == ["*"]
            and set(by_priority) == {1000, 2000, 2147483647}
            and by_priority[2147483647]["action"] == "allow", "unexpected Armor rules")


def harden(targets):
    require(all(not item["securityPolicy"] or item["securityPolicy"].endswith(POLICY_URL)
                for item in targets),
        "existing policy requires separate review")
    policies = cloud("compute", "security-policies", "list", "--filter=name=" + POLICY)
    if not policies:
        change("create policy", "compute", "security-policies", "create", POLICY)
        rule = ("compute", "security-policies", "rules", "create")
        change("bot rule", *rule, "1000", "--security-policy=" + POLICY, "--expression=" + BOT,
               "--action=deny-403")
        change("IP throttle", *rule, "2000", "--security-policy=" + POLICY, "--src-ip-ranges=*",
               "--action=throttle", "--rate-limit-threshold-count=600",
               "--rate-limit-threshold-interval-sec=60", "--conform-action=allow",
               "--exceed-action=deny-429", "--enforce-on-key=IP")
    policy_ok()
    for item in targets:
        flags = []
        if item["target"] != "hushh-webapp" and int(item["timeoutSec"]) < 300:
            flags.append("--timeout=300s")
        if not item["securityPolicy"]:
            flags.append("--security-policy=" + POLICY)
        if flags:
            current = cloud("compute", "backend-services", "describe", item["name"], "--global")
            require(current.get("securityPolicy") == item["securityPolicy"]
                    and current["timeoutSec"] == item["timeoutSec"], "backend changed during audit")
            change("protect " + item["name"], "compute", "backend-services", "update",
                   item["name"], "--global", *flags)


def verify(targets):
    after = [row for row in inventory() if row.get("target")]
    report["verified_backends"] = after
    require({(r["name"], r["target"]) for r in after} ==
            {(r["name"], r["target"]) for r in targets}, "backend drift")
    for row in after:
        require((row["securityPolicy"] or "").endswith(POLICY_URL),
                "policy not attached")
        require(row["target"] == "hushh-webapp" or int(row["timeoutSec"]) >= 300,
                "stream timeout under 300 seconds")


def routed_backend(routes, host, path):
    require(re.fullmatch(r"/[A-Za-z0-9._~:/-]*", path) and "//" not in path
            and not {".", ".."}.intersection(path.split("/")), "invalid stream path")
    names = [rule["pathMatcher"] for rule in routes.get("hostRules", [])
             if any(h == host or h == "*" or (h.startswith("*.") and host.endswith(h[1:]))
                    for h in rule["hosts"])]
    require(len(names) <= 1, "ambiguous host rule")
    if not names:
        return routes.get("defaultService", "")
    matcher, = [m for m in routes["pathMatchers"] if m["name"] == names[0]]
    require(not matcher.get("routeRules"), "advanced routing requires review")
    target = matcher.get("defaultService", "")
    longest = 0
    for rule in matcher.get("pathRules", []):
        for pattern in rule["paths"]:
            if pattern == path:
                return rule.get("service", "")
            if pattern.endswith("/*") and path.startswith(pattern[:-1]) and len(pattern) > longest:
                longest = len(pattern)
                target = rule.get("service", "")
    return target


def probe(backend):
    nonce = secrets.token_hex(16)
    start = time.monotonic()
    data = run([str(args.stream_probe.resolve()), "--nonce", nonce, "--backend", backend],
               {"PATH": os.environ["PATH"], "HOME": os.environ["HOME"]}, timeout=360)
    duration = time.monotonic() - start
    proof = json.loads(data)
    require(proof["nonce"] == nonce and proof["backend"] == backend
            and proof["issued_origin"] == "https://" + proof["host"]
            and re.fullmatch(r"(?:api|edge|sandbox(?:-edge)?|one)(?:\.one)?\.(?:hussh|hushh)\.(?:ai|si)", proof["host"])
            and all(120 <= proof[k] <= duration + 1 for k in ("sse_seconds", "websocket_seconds"))
            and duration >= 120, "live streaming proof missing or short")
    prefix = f"/projects/{PROJECT}/global/"
    proxies = {r["target"].split("/")[-1] for r in cloud("compute", "forwarding-rules", "list")
               if r.get("IPAddress") == proof["peer_ip"]
               and prefix + "targetHttpsProxies/" in r.get("target", "")
               and r.get("portRange") in ("443-443", "443")
               and r["loadBalancingScheme"] in ("EXTERNAL", "EXTERNAL_MANAGED")}
    require(len(proxies) == 1, "stream peer not on project HTTPS LB")
    proxy = cloud("compute", "target-https-proxies", "describe", proxies.pop(), "--global")
    require(prefix + "urlMaps/" in proxy["urlMap"], "unexpected URL map project")
    routes = cloud("compute", "url-maps", "describe", proxy["urlMap"].split("/")[-1], "--global")
    require(all(routed_backend(routes, proof["host"], proof[key]).endswith(
                prefix + "backendServices/" + backend) for key in ("sse_path", "websocket_path")),
            "stream route does not reach Edge")
    report["stream"] = {"status": "verified", "backend": backend, "host": proof["host"],
                        "elapsed_seconds": int(duration),
                        "sse_seconds": proof["sse_seconds"],
                        "websocket_seconds": proof["websocket_seconds"]}


def nodes_for(pool):
    data = run(["kubectl", "get", "nodes", "-l", "cloud.google.com/gke-nodepool=" + pool,
                "-o", "json"], cloud_env)
    return {item["metadata"]["name"] for item in json.loads(data)["items"]}


def blockers(nodes):
    columns = "custom-columns=NODE:.spec.nodeName,NS:.metadata.namespace,PHASE:.status.phase"
    data = run(["kubectl", "get", "pods", "--all-namespaces", "--no-headers", "-o", columns],
               cloud_env)
    rows = (line.split() for line in data.decode().splitlines())
    return sum(node in nodes and ns != "kube-system" and status not in ("Succeeded", "Failed")
               for node, ns, status in rows)


def remove_spot(pool):
    name = pool["name"]

    def check_pool():
        current = cloud("container", "node-pools", "describe", name, "--cluster=" + CLUSTER,
                        "--region=" + REGION, fmt="json(config.spot,status,autoscaling.enabled)")
        require(current["config"].get("spot") is True and current["status"] == "RUNNING"
                and not current.get("autoscaling", {}).get("enabled"), "Spot pool drift or autoscaling")

    check_pool()
    nodes = nodes_for(name)
    pool["active_workloads"] = blockers(nodes)
    require(pool["active_workloads"] == 0, "active workloads on Spot")
    pool["cordoned"] = 0
    for node in nodes:
        run(["kubectl", "cordon", node], cloud_env)
        pool["cordoned"] += 1
    require(nodes_for(name) == nodes, "Spot membership changed")
    pool["active_workloads"] = blockers(nodes)
    require(pool["active_workloads"] == 0, "active workloads after cordon")
    for node in nodes:
        run(["kubectl", "drain", node, "--ignore-daemonsets", "--timeout=60s"], cloud_env)
    pool["active_workloads"] = blockers(nodes)
    require(nodes_for(name) == nodes and pool["active_workloads"] == 0, "unsafe Spot drain")
    check_pool()
    change("delete Spot " + name, "container", "node-pools", "delete", name,
           "--cluster=" + CLUSTER, "--region=" + REGION)


def main():
    require(args.confirm_project in (None, PROJECT), "wrong project")
    require(args.execute or not (args.confirm_project or args.remove_spot_pool), "execute required")
    if args.execute:
        require(args.confirm_project == PROJECT, "missing production confirmation")
        require(not args.skip_stream_probe and args.stream_probe and args.stream_probe.is_file()
                and os.access(args.stream_probe, os.X_OK), "live probe executable required")
    report["phase"] = "audit"
    cloud_env["CLOUDSDK_AUTH_ACCESS_TOKEN"] = run(
        ["gcloud", "auth", "application-default", "print-access-token"], cloud_env).decode().strip()
    require(cloud_env["CLOUDSDK_AUTH_ACCESS_TOKEN"], "ADC unavailable")
    report["ingress"] = ingress()
    report["backends"] = inventory()
    cluster = cloud("container", "clusters", "describe", CLUSTER, "--region=" + REGION,
                    fmt="json(autopilot)")
    pools = cloud("container", "node-pools", "list", "--cluster=" + CLUSTER,
                  "--region=" + REGION, fmt="json(name,config.spot,config.machineType,status)")
    report["autopilot"] = (cluster or {}).get("autopilot", {}).get("enabled", False)
    report["pools"] = [{"name": p["name"], "spot": p["config"].get("spot", False)}
                       for p in pools]
    report["remove_spot_pool"] = args.remove_spot_pool
    report["policy"] = POLICY
    report["stream"] = {"status": "not_run"}
    targets = [r for r in report["backends"] if r.get("target")]
    report["plan"] = {
        "attach_policy": [r["name"] for r in targets if not r["securityPolicy"]],
        "review_policy": [r["name"] for r in targets if r["securityPolicy"]
                          and not r["securityPolicy"].endswith(POLICY_URL)],
        "stream_timeout_floor": 300,
        "stream_proof_seconds": 120,
        "ingress": INGRESS,
    }
    if not args.execute:
        return
    edge = [r["name"] for r in targets if r["target"] == EDGE]
    require(len(edge) == 1 and report["ingress"] in ("all", INGRESS), "ambiguous Edge routing")
    spot = [pool for pool in report["pools"] if pool["spot"]]
    if args.remove_spot_pool and spot:
        cloud("container", "clusters", "get-credentials", CLUSTER, "--region=" + REGION, fmt="none")
        for pool in spot:
            pool["active_workloads"] = blockers(nodes_for(pool["name"]))
        require(not any(p["active_workloads"] for p in spot), "active workloads on Spot")
        require(not report["autopilot"], "Autopilot manages its own pools")
        require(any(not p["config"].get("spot") and p["status"] == "RUNNING" for p in pools),
                "no standard pool available")
    report["phase"] = "armor"
    harden(targets)
    verify(targets)
    report["phase"] = "stream"
    probe(edge[0])
    verify(targets)
    policy_ok()
    report["phase"] = "ingress"
    require(ingress() == report["ingress"], "ingress drift")
    if report["ingress"] == "all":
        change("restrict Edge", "run", "services", "update", EDGE, "--region=" + REGION,
               "--ingress=" + INGRESS)
    require(ingress() == INGRESS, "ingress verification failed")
    report["phase"] = "spot"
    if args.remove_spot_pool and spot:
        for pool in spot:
            remove_spot(pool)
        remaining = cloud("container", "node-pools", "list", "--cluster=" + CLUSTER,
                          "--region=" + REGION, fmt="json(name)")
        require(not {r["name"] for r in remaining}.intersection(p["name"] for p in spot),
                "Spot removal unverified")


with tempfile.TemporaryDirectory() as tmp:
    cloud_env = dict(PATH=os.environ["PATH"], HOME=os.environ["HOME"], KUBECONFIG=tmp + "/kubeconfig",
                     CLOUDSDK_CONTAINER_USE_APPLICATION_DEFAULT_CREDENTIALS="true",
                     CLOUDSDK_CORE_DISABLE_PROMPTS="1")
    try:
        with args.receipt.open("x", encoding="utf-8") as out:
            try:
                main()
                report["status"] = "verified" if args.execute else "dry_run"
            except Exception as exc:
                report.update(status="blocked", reason=str(exc) if isinstance(exc, RuntimeError)
                              else type(exc).__name__)
            json.dump(report, out, sort_keys=True)
            out.write("\n")
    except OSError:
        sys.exit("Use a new writable receipt path")
sys.exit(int(report["status"] == "blocked"))
PY
