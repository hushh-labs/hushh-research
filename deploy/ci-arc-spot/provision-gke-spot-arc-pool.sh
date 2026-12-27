#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Hussh
# SPDX-License-Identifier: Apache-2.0
# Only the dedicated CI pool. No cluster, IAM, registration, Helm or workflow writes.
set -euo pipefail

project=hussh-ci-compute
region=us-central1
cluster=ci-arc
pool=ci-arc-spot
node_sa="ci-arc-node@${project}.iam.gserviceaccount.com"
target=("--project=$project" "--region=$region" "--cluster=$cluster")
create=(gcloud container node-pools create "$pool" "${target[@]}"
  --machine-type=n2d-standard-8 --spot --ephemeral-storage-local-ssd=count=1
  --num-nodes=0 --enable-autoscaling --total-min-nodes=0 --total-max-nodes=64
  --enable-private-nodes --image-type=COS_CONTAINERD --workload-metadata=GKE_METADATA
  "--service-account=$node_sa" --node-taints=ci.hussh.ai/role=burst-runner:NoSchedule
  --enable-autorepair --enable-autoupgrade --quiet)

if [[ $# == 0 || ( $# == 1 && $1 == --dry-run ) ]]; then
  printf 'Offline plan only. Requires a separately approved cluster ID.\n'
  printf '%q ' "${create[@]}"
  printf '\n'
  exit 0
fi
if [[ $# != 2 || $1 != --apply || ! $2 =~ ^[A-Za-z0-9_-]+$ ]]; then
  echo 'Usage: provision-gke-spot-arc-pool.sh [--dry-run | --apply EXPECTED_CI_CLUSTER_ID]' >&2
  exit 2
fi

# Never treat a failed lookup as a missing pool. Reject unsafe existing clusters.
state=$(gcloud container clusters describe "$cluster" "--project=$project" "--region=$region" \
  --format='json(id,status,autopilot,networkConfig.datapathProvider,privateClusterConfig.enablePrivateNodes,workloadIdentityConfig.workloadPool,nodePools)' |
  python3 -c '
import json,sys
c = json.load(sys.stdin)
expected,project,pool = sys.argv[1:]
if not (
    c["id"] == expected and c["status"] == "RUNNING"
    and not c.get("autopilot", {}).get("enabled")
    and c["networkConfig"]["datapathProvider"] == "ADVANCED_DATAPATH"
    and c["privateClusterConfig"]["enablePrivateNodes"] is True
    and c["workloadIdentityConfig"]["workloadPool"] == project + ".svc.id.goog"
    and any(p["name"] != pool and p.get("status") == "RUNNING" and not p["config"].get("spot")
            for p in c["nodePools"])
):
    sys.exit("CI cluster identity, system pool or isolation precondition failed")
print("exists" if pool in {p["name"] for p in c["nodePools"]} else "missing")
' "$2" "$project" "$pool")
case "$state" in
  missing) "${create[@]}" ;;
  exists) ;;
  *) exit 1 ;;
esac

# Verify both create and re-entry. Drift requires review, never an automatic replacement.
gcloud container node-pools describe "$pool" "${target[@]}" \
  --format='json(status,config,autoscaling,networkConfig.enablePrivateNodes)' |
  python3 -c '
import json,sys
p = json.load(sys.stdin)
c,scale = p["config"],p["autoscaling"]
if not (
    p["status"] == "RUNNING" and c["machineType"] == "n2d-standard-8"
    and c["spot"] is True and c["serviceAccount"] == sys.argv[1]
    and c["ephemeralStorageLocalSsdConfig"]["localSsdCount"] == 1
    and c["workloadMetadataConfig"]["mode"] == "GKE_METADATA"
    and c["imageType"] == "COS_CONTAINERD"
    and p["networkConfig"]["enablePrivateNodes"] is True
    and any(t["key"] == "ci.hussh.ai/role" and t["value"] == "burst-runner"
            and t["effect"] == "NO_SCHEDULE" for t in c["taints"])
    and scale["enabled"] is True and scale.get("totalMinNodeCount", 0) == 0
    and scale.get("minNodeCount", 0) == 0 and scale["totalMaxNodeCount"] == 64
):
    sys.exit("Pool drift. Stop before runner registration.")
print("CI pool configuration verified. Registration and routing remain separate.")
' "$node_sa"
