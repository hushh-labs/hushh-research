# Linux CI bursts on GKE Spot

[Operations](../README.md) | [CI gates](../releases/ci-gates-and-checks.md) | [Cloud Build mirror](cloud-build-compute-mirror.md)

**Disabled blueprint.** No workflow, GitHub registration, cluster, service, bucket or IAM grant is created by checking in this kit. The pool script prints its plan by default. The image reference deliberately cannot resolve. A separate infrastructure review and a separate admission change are required before any job can run.

## Who can use the pool

The repository is public. Never run fork code, public pull request code, pull request supplied actions or arbitrary checkout refs on these runners. Use GitHub-hosted machines for those inputs. The proposed group is for explicitly admitted, isolated Linux process jobs from protected workflows and reviewed sources only. Deny all repositories by default. Enable only an approved workflow pinned to a protected ref, with a separate runner group restricted to that workflow and repository. If that restriction is unavailable, leave ARC off.

| Condition | Decision for a future router |
| --- | --- |
| Fewer than 20 eligible hosted jobs active or reserved | Use the available GitHub-hosted capacity first. Confirm the actual plan limit before activation. |
| Missing or stale quota signal, untrusted source, service containers, Docker, signing, deployment or privileged access | Keep the existing governed path. macOS stays on GitHub. |
| All 20 slots occupied and trusted excess demand | Reserve only the excess against the 64 runner limit and a separate spend ceiling. Select the group and scale set together. |
| Spot eviction, pool unavailable or slow startup | Reconcile the old run first. Retry an idempotent lane at most once on the approved fallback using the same source, required checks and evidence. |

The controller does not select a destination for queued GitHub jobs. Choose once before dispatch, with atomic reservations keyed by repository, run attempt, lane and combined commit. A label alone grants no authority. No required check may be skipped, renamed or silently treated as successful.

## What it can run today

On 26 December 2026, 5 of the 13 mirrored Linux jobs fit these rules: web core,
web targeted, Android native, MCP package and integration. The other 8 use
`sudo`, and 7 of those also start a Postgres service container.
The rules above also refuse pull request code, which is what fills the queue in a
burst. Until both gaps have a reviewed answer, this pool cannot shorten a pull
request. Keep using the GitHub runners and the existing mirror.

## Offline review

From the repository root with Python 3 and PyYAML available, run the following checks.

```sh
bash deploy/ci-arc-spot/provision-gke-spot-arc-pool.sh --dry-run
python3 scripts/ci/test_arc_spot_runner_config.py
./bin/hushh docs verify
```

The [pool script](../../../deploy/ci-arc-spot/provision-gke-spot-arc-pool.sh) targets a proposed private Standard cluster named `ci-arc` in `us-central1` in the dedicated `hussh-ci-compute` project. Only a separately authorized operator can use its explicit `--apply EXPECTED_CI_CLUSTER_ID` mode. Verify the immutable ID independently. Inspect the existing cluster, service account, IAM, network, node quotas, node locations and spending guard before approval. The script checks identity and isolation, creates only an absent pool and verifies the result. A failed lookup or unexpected configuration stops the operation. It never replaces, scales down or deletes an existing pool.

## Infrastructure boundaries

1. Keep the ARC controller and listener on a separate on-demand system pool. Require a supported GKE release with Dataplane V2, private nodes, Workload Identity Federation and cluster DNS. Use the dedicated node identity only for node operation, logging and approved image pulls. Audit inherited roles, cross-project bindings and impersonation. No access to runtime projects, Secret Manager, Cloud SQL or KMS for jobs, nodes or the cache service.
2. The Spot pool uses `n2d-standard-8` and one 375 GiB local NVMe disk for kubelet ephemeral storage. Total node limits span all zones. The initial size and minimum are zero, the total maximum is 64. The runner requests 4 CPUs and 16 GiB of RAM. Only one such request fits an 8 vCPU node after reservations. The 180 GiB work limit leaves room for image layers, logs, kubelet reservations and eviction thresholds. Check allocatable storage on a real node. A C3D alternative needs the `c3d-standard-8-lssd` machine type and the generation-specific SSD flag. Do not substitute a bare C3D machine or carry over the N2D disk count.
3. Review the [namespace, account and network policy](../../../deploy/ci-arc-spot/runner-isolation.yaml) before registration. Require restricted Pod Security, no additional allow policies, no runner role binding, no token projection and no cloud identity binding. Verify DNS endpoints match the selectors. Any node-local DNS configuration needs separate proof. Test denial of metadata, Kubernetes API, private services, other jobs and direct internet access. NetworkPolicy is additive and cannot replace IAM or cluster isolation.
4. Operate a separate, authenticated GitHub egress proxy in `ci-services` reachable on TCP 3128. Restrict destinations to the reviewed Actions endpoints, block private, metadata and Google API destinations, and prevent open tunneling. The runner has no proxy secret. Authenticate the workload at the infrastructure boundary. Use a distinct trusted cache service with TLS on TCP 443. Prove both services before admitting a job.
5. Review the [scale set values](../../../deploy/ci-arc-spot/arc-runner-scale-set.values.yaml) against ARC 0.15.1, controller, CRDs and a reviewed runner image pinned by digest. Resolve the controller account in `arc-system` and provision the registration secret independently. Never mount the registration secret into the job. The image must support UID and GID 1001, the runner entrypoint and the required Linux tools without sudo, Docker, host mounts or service containers. Enforce one job per ephemeral pod and retain external diagnostics with secrets redacted.

Render locally using the approved chart copy and an offline review overlay with a pinned runner image. Inspect the rendered AutoscalingRunnerSet and the resulting Pod in an isolated qualification environment. Helm rendering does not verify controller injection or runtime policies.

```sh
helm template ci-spot-linux-nvme ./gha-runner-scale-set \
  --namespace ci-arc-burst \
  -f deploy/ci-arc-spot/arc-runner-scale-set.values.yaml \
  -f "$REVIEWED_IMAGE_OVERLAY"
```

## Cache contract

The runner work directory and `/mnt/disks/ssd0` refer to one pod-private disk-backed `emptyDir`. The Local SSD node selector and kubelet storage configuration make it NVMe. Never mount the host filesystem. npm and uv reuse the disk within a job. Pod removal loses that cache.

For reuse across jobs, an independently operated internal gateway may serve immutable GCS objects at `GET /v1/sha256/<digest>`. The gateway alone gets read access to a dedicated CI bucket through Private Google Access. Disable public access and use uniform bucket permissions, retention limits and lifecycle deletion. An independent protected publisher can create objects without overwrite or delete permission. No runner can publish. Reject arbitrary URLs, redirects, path traversal and reads outside the approved prefix. Limit the served content to non-sensitive, reproducible dependency archives.

Bind the expected digest to a trusted manifest indexed by architecture, OS, toolchain, image digest, dependency lockfiles and trust scope. Never accept it from the job's untrusted input. The [restore helper](../../../deploy/ci-arc-spot/restore-cache.sh) returns a verified file path. It checks local bytes before network access, limits downloads to 1 GiB and 45 seconds, verifies SHA256 before atomic publication and never executes or extracts data. Use a current curl with streaming size enforcement. On cache failure discard the result and resolve locked dependencies from the approved source or fail the lane. Any future unpacker must reject unsafe archive entries and bound expanded size.

```sh
bash deploy/ci-arc-spot/restore-cache.sh "$TRUSTED_DIGEST" /mnt/disks/ssd0/.cache/verified
```

## Qualification and rollback

1. Start with one eligible job and the group closed to every other workflow. Measure queue wait, node provisioning, image pull, registration, cold and warm restore, test time and cleanup separately. Confirm a second job cannot read the first workspace. Observe completion, preemption, cancellation, controller restart and cache outage. Preserve logs and check conclusions.
2. Compare equivalent commits and checks against GitHub and the existing mirror. Report median and p95 elapsed time, successful jobs, wasted retries and total invoiced cost per accepted PR. Four minutes and $0.04 per burst PR are hypotheses. Compute cost from billed node time including autoscaler drain, VM and SSD rates, boot disks, proxy, storage, operations, network, retries and allocated fixed costs. Zero idle runner pods does not remove the control plane, listener, system nodes or storage bills.
3. To stop, disable admission first. Resolve queued jobs without duplicate execution. Drain the scale set with both runner bounds set to zero. Verify zero busy runners, deregistration, no leftover job pods and eventual zero Spot nodes. Return to the existing mirror through the normal admission path. Retire the pool, group and credentials only under separate change control.

## References

- [ARC chart values at the reviewed revision](https://github.com/actions/actions-runner-controller/blob/23159a8e2d70ca4cece740fe43a8d9eb0c2818de/charts/gha-runner-scale-set/values.yaml)
- [GKE Local SSD provisioning](https://docs.cloud.google.com/kubernetes-engine/docs/how-to/persistent-volumes/local-ssd), [machine compatibility](https://docs.cloud.google.com/compute/docs/disks/local-ssd) and [node reservations](https://docs.cloud.google.com/kubernetes-engine/docs/concepts/plan-node-sizes)
- [Spot VMs](https://docs.cloud.google.com/kubernetes-engine/docs/how-to/spot-vms), [cluster autoscaling](https://docs.cloud.google.com/kubernetes-engine/docs/concepts/cluster-autoscaler) and [GKE pricing](https://cloud.google.com/kubernetes-engine/pricing)
- [Network policies](https://docs.cloud.google.com/kubernetes-engine/docs/how-to/network-policy), [workload identity](https://docs.cloud.google.com/kubernetes-engine/docs/how-to/workload-identity) and [Private Google Access](https://docs.cloud.google.com/vpc/docs/private-google-access)
