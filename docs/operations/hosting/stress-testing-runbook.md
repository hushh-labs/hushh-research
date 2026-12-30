# Disposable Stress-Testing Runbook

[Hosting](README.md) · [Operations](../README.md)

Use a fresh, disposable `hussh-stress-*` project to test One with up to 1,000 concurrent owners, an 8 AM briefing burst, long streams and gateway failover.

> [!IMPORTANT]
> **Cloud qualification is pending.** Local checks cannot prove the spending controls, 1,000-agent capacity or 2-minute and 4-minute stream survival through the load balancer. Record each result in the disposable project.

## Visual Map

```mermaid
flowchart TB
  subgraph Protected["Protected Environments (Hard-Refused)"]
    prodEnv["Production"]
    uatEnv["UAT"]
    devEnv["Dev"]
  end

  subgraph Harness["Stress Harness & Fail-Closed Fence"]
    fence["Safety Fence (project, host, duration and cost estimate)"]
    runner["Async Stress Suite (Scenarios A, B, C, D)"]
    scorecard["JSON & Markdown Scorecard"]
    teardown["Exit cleanup (delete by default)"]
  end

  subgraph Disposable["Disposable stress project"]
    budget["Cloud Billing budget via Pub/Sub"]
    timer["Cloud Scheduler deadline"]
    cutoff["Authenticated Cloud Run cutoff"]
    edge["Cloud Run Edge Gateway + Backend (300s timeout)"]
    gke["GKE Autopilot Sandbox Cluster (6Gi pods, standard capacity)"]
    queue["Cloud Tasks briefing queue"]
    sql["Regional HA Cloud SQL PostgreSQL"]
    stub["Stubbed Helium SSE + Live Voice Responder (0 Vertex spend)"]
  end

  fence --> runner
  fence -. "refuses" .-> Protected
  runner --> edge
  edge --> gke
  edge --> queue
  edge --> sql
  edge --> stub
  runner --> scorecard
  runner --> teardown
  teardown --> Disposable
  budget --> cutoff
  timer --> cutoff
  cutoff --> edge
  cutoff --> gke
  cutoff --> queue
  cutoff --> sql
  cutoff --> stub
```

## Non-Negotiable Safety Fence

1. **Project.** Pass a disposable project matching `^hussh-stress-[a-z0-9][a-z0-9-]{2,30}$`. The scripts reject protected production, staging, UAT and development projects.
2. **Origin.** Use loopback, a stress-scoped origin or an explicitly allowed stress load balancer IP. The runner rejects protected hosts.
3. **Run limits.** The runner defaults to a one-hour deadline with a four-hour maximum. It checks estimated cost against `--budget-cap-usd` (at most $500). The cloud controls below operate independently.
4. **Stubbed services by default.** The stubbed streaming responder replays realistic Helium first-token latency, token chunk cadence, context-cache hit flags, configurable HTTP `429` bursts, and Live Voice audio frames with `--real-canary-ratio 0.0` (capped at `<= 0.05` and requiring explicit `--enable-real-canary`) and all real email, Stripe, Plaid, and push notifications disabled.

## Spending controls

**Cloud Billing reports costs with a delay.** Spend can exceed $500 before the cutoff runs. Monitor costs during the test and stop early if the estimate approaches the budget.

- **On exit, SIGINT or SIGTERM**, the remote runner defaults to `--auto-teardown-mode delete`. Use `scale-zero` to reduce capacity or `none` to skip local cleanup. Either override can leave billable resources. Loopback runs skip cloud cleanup.
- **At $500 in reported actual cost for the project**, Cloud Billing publishes to `hussh-stress-budget-alerts`. Pub/Sub invokes the authenticated Cloud Run cutoff. The budget spans month boundaries.
- **Four hours after project creation**, Cloud Scheduler invokes the cutoff even if the runner stops or the laptop sleeps. Set `STRESS_MAX_TTL_HOURS` to 1, 2, 3 or 4 before bootstrap to choose the interval. The deadline rounds up to the next UTC minute.

Both cloud triggers request deletion of the three named Cloud Run workloads, Cloud Tasks queue, GKE cluster and SQL instance. They also unlink billing for the disposable project. Neither runner override cancels these controls. Use a fresh, single-use project with no other workloads. Retire the budget and scheduled job after cleanup. The cron schedule repeats annually.

| Disposable resource | Active Window Role | Idle Control |
| --- | --- | --- |
| Stubbed Helium + Live Voice responder | Eliminates Vertex AI token spend during 1,000-agent runs | Cloud Run `min-instances=0`, deleted on teardown |
| Cloud Run backend & edge gateway | Mirrors `300s` timeout and bounded `max-instances` | Deleted on teardown |
| GKE Autopilot sandbox cluster | Mirrors `6Gi` pod memory on standard capacity | Deleted on teardown |
| Cloud Tasks queue | Dispatches scheduled briefings | Deleted on teardown |
| Regional HA Cloud SQL PostgreSQL | Mirrors HA failover and connection ceiling | `deletion-protection=false`, deleted on teardown |

## Four Qualification Scenarios and Pass Gates

| Scenario | Workload | Hard Pass Gates |
| --- | --- | --- |
| **Scenario A: Steady Chat Ramp** | `10 -> 25 -> 50 -> 80 -> 100 -> 300 -> 1,000` concurrent synthetic owners | Duplicate leases `== 0`, error rate `<= 1.0%`, completion `>= 99.0%`, wake and first-token p50/p95/p99 recorded, cost per completed turn under cap |
| **Scenario B: 8 AM Scheduled Briefing Burst** | Simultaneous morning briefing fan-out across staggered schedule offsets | Queue age p50/p95/p99 measured, duplicate leases `== 0`, error rate `<= 1.0%`, completion `>= 99.0%` |
| **Scenario C: Long Stream Survival** | Concurrent AG-UI SSE and Live Voice WebSocket streams held `>120s` and `>240s` | Zero premature drops, zero 30-second Load Balancer timeout cliff drops, full survival across both protocols |
| **Scenario D: Chaos / Replica Recycle** | Triggers gateway replica recycle during live probe traffic | Clean session recovery within `300s` (5 minutes), post-recovery completion `>= 99.0%`, duplicate pods `== 0` |

## Local Loopback Smoke Execution

Run the harness locally against the stubbed responder without touching GCP.

```bash
# Terminal 1: launch stubbed Helium SSE + Live Voice responder locally
consent-protocol/.venv/bin/python scripts/stress/stub_model_server.py \
  --host 127.0.0.1 --port 18080 --latency-scale 0.1

# Terminal 2: execute Scenarios A, B, C, and D on loopback (50 concurrent streams)
consent-protocol/.venv/bin/python scripts/stress/run_stress_suite.py \
  --project hussh-stress-local \
  --target-url http://127.0.0.1:18080 \
  --ramp-steps 10,25,50 \
  --briefing-burst-size 50 \
  --briefing-stagger-seconds 1.0 \
  --long-stream-durations 1.5,2.5 \
  --long-stream-concurrency 2
```

Scorecards are written to `artifacts/stress/<run-id>/scorecard.json` and `artifacts/stress/<run-id>/scorecard.md` (git-ignored). Loopback runs with scaled Scenario C durations automatically stamp `qualification_mode: loopback_scaled_smoke` so they are never mistaken for live Load Balancer proof.

## Cloud qualification

Use local Application Default Credentials with permission to configure service accounts and IAM roles, deploy Cloud Run from source, create the budget and provision the resources above. The Cloud Build identity needs Cloud Run Builder permissions in that project. The shell scripts default to a dry run.

Set `STRESS_PROJECT_ID` to the fresh project and `STRESS_BILLING_ACCOUNT` to its billing account ID. Export `STRESS_STUB_IMAGE`, `STRESS_BACKEND_IMAGE` and `STRESS_EDGE_IMAGE` with the stress image references for this run.

1. Preview the plan. Confirm the project, budget subscription and scheduled deadline before running the second command.
   ```bash
   bash scripts/stress/bootstrap_stress_project.sh --project "$STRESS_PROJECT_ID" --dry-run
   bash scripts/stress/bootstrap_stress_project.sh --project "$STRESS_PROJECT_ID" --billing-account "$STRESS_BILLING_ACCOUNT" --execute
   ```
2. Verify both triggers and their permissions before starting load. Set `STRESS_TARGET_URL` to the deployed stress origin.
   ```bash
   consent-protocol/.venv/bin/python scripts/stress/run_stress_suite.py \
     --project "$STRESS_PROJECT_ID" \
     --target-url "$STRESS_TARGET_URL" \
     --ramp-steps 10,25,50,80,100,300,1000 \
     --briefing-burst-size 300 \
     --briefing-stagger-seconds 30 \
     --long-stream-durations 125,245 \
     --chaos-mode cloudrun \
     --max-duration-seconds 3600 \
     --budget-cap-usd 500 \
     --auto-teardown-mode delete
   ```
3. Repeat cleanup if needed. Check the remaining resources and billing status independently, including the cutoff service and its triggers.
   ```bash
   bash scripts/stress/teardown_stress_env.sh --project "$STRESS_PROJECT_ID" --mode delete --execute
   ```

See [Runtime Capacity and Qualification](runtime-capacity.md) for the Production capacity profile and connection-budget contracts.

<details>
<summary><strong>For coding agents: implementation map and verification commands</strong></summary>

- **Owned modules:**
  - `scripts/stress/safety_fence.py`: fail-closed project/host/budget/duration/canary policy and `DeadlineGuard`.
  - `scripts/stress/stub_model_server.py`: async `aiohttp` SSE (`AG-UI`, Vertex, OpenAI) and Live Voice WebSocket stub with lease tracking, 429/disconnect injection, and chaos recycle endpoint.
  - `scripts/stress/synthetic_users.py`: deterministic synthetic owner generator, AG-UI payload builder, and staggered 8 AM briefing wave planner.
  - `scripts/stress/scorecard.py`: quantile aggregator, SLA gate evaluator, and JSON/GFM scorecard renderer.
  - `scripts/stress/run_stress_suite.py`: CLI runner orchestrating Scenarios A, B, C, and D with exit/signal teardown trap.
  - `scripts/stress/bootstrap_stress_project.sh` and `scripts/stress/teardown_stress_env.sh`: ADC-authenticated provisioning and hard teardown scripts.
- **Verification commands:**

```bash
consent-protocol/.venv/bin/python -m pytest scripts/stress/tests -q
ruff check scripts/stress
for script in scripts/stress/*.sh; do bash -n "$script" || exit 1; done
./bin/hushh docs verify
python3 scripts/licenses/verify_apache_surface.py
```

</details>
