# Disposable Stress-Testing Runbook

[Hosting](README.md) · [Operations](../README.md)

> [!IMPORTANT]
> **Maturity & Truthfulness Boundary:** The stress-test harness, fail-closed safety fence, stubbed Helium and Live Voice responder, and local loopback verification are **Live** in source. Full 1,000-agent cloud qualification and live 2-minute / 4-minute Load Balancer stream survival remain **Unqualified** until executed and recorded against a freshly provisioned disposable `hussh-stress-*` GCP project.

This runbook explains how to qualify Hussh One private-agent concurrency (`50 -> 300 -> 1,000` concurrent owners), 8 AM scheduled briefing fan-out, long-lived SSE and Live Voice WebSocket survival, and gateway replica failover inside a disposable GCP project (`hussh-stress-261230`) while keeping monthly stress spend strictly below `$500` and guaranteeing zero impact on Production, UAT, or Dev.

## Visual Map

```mermaid
flowchart TB
  subgraph Protected["Protected Environments (Hard-Refused)"]
    prodEnv["Production (hushh-pda / one.hussh.si)"]
    uatEnv["UAT (hushh-pda-uat / uat.one.hussh.si)"]
    devEnv["Dev (hushh-pda-dev / dev.one.hussh.si)"]
  end

  subgraph Harness["Stress Harness & Fail-Closed Fence"]
    fence["Safety Fence (project allowlist + host denylist + 500 USD cap)"]
    runner["Async Stress Suite (Scenarios A, B, C, D)"]
    scorecard["JSON & Markdown Scorecard"]
    teardown["Auto-Teardown Trap (scale-down / delete)"]
  end

  subgraph Disposable["Disposable GCP Project (hussh-stress-261230)"]
    edge["Cloud Run Edge Gateway + Backend (300s timeout)"]
    gke["GKE Autopilot Sandbox Cluster (6Gi pods, optional Spot)"]
    sql["Regional HA Cloud SQL PostgreSQL"]
    stub["Stubbed Helium SSE + Live Voice Responder (0 Vertex spend)"]
  end

  fence --> runner
  fence -. "refuses" .-> Protected
  runner --> edge
  edge --> gke
  edge --> sql
  edge --> stub
  runner --> scorecard
  runner --> teardown
  teardown --> Disposable
```

## Non-Negotiable Safety Fence

Every Python runner and shell script fails closed before opening a network socket or invoking `gcloud`:

1. **Disposable project allowlist:** `--project` must match `^hussh-stress-[a-z0-9][a-z0-9-]{2,30}$`. Protected projects (`hushh-pda`, `hushh-pda-uat`, `hushh-pda-dev`, `hushh-ai-prod`, `hushh-tech-prod`, `hussh-wiki-prod`) are refused unconditionally.
2. **Forbidden host denylist:** Any target matching `one.hussh.*`, `api.hussh.*`, `uat.*`, `dev.*`, `stage.*`, `prod.*`, or `hushh-pda*` is refused unconditionally. Only local loopback or explicitly stress-scoped origins (or an explicitly passed stress Load Balancer IP) are admitted.
3. **Hard duration and spend caps:** Runs default to a `3600s` monotonic deadline (hard ceiling `14400s`) and a `$500` budget ceiling, backed by a `SIGINT`/`SIGTERM`/exit teardown trap.
4. **Zero Vertex AI and zero external side effects by default:** The stubbed streaming responder replays realistic Helium first-token latency, token chunk cadence, context-cache hit flags, configurable HTTP `429` bursts, and Live Voice audio frames with `--real-canary-ratio 0.0` (capped at `<= 0.05` and requiring explicit `--enable-real-canary`) and all real email, Stripe, Plaid, and push notifications disabled.

## Cost Envelope (Under $500 / Month)

Keep stress infrastructure alive only during active test windows and delete it immediately afterward:

| Resource in `hussh-stress-261230` | Active Window Role | Idle Control |
| --- | --- | --- |
| Stubbed Helium + Live Voice responder | Eliminates Vertex AI token spend during 1,000-agent runs | Cloud Run `min-instances=0`, deleted on teardown |
| Cloud Run backend & edge gateway | Mirrors `300s` timeout and bounded `max-instances` | Deleted on teardown |
| GKE Autopilot sandbox cluster | Mirrors `6Gi` pod memory; Spot opt-in allowed only in stress | Deleted on teardown |
| Regional HA Cloud SQL PostgreSQL | Mirrors HA failover and connection ceiling | `deletion-protection=false`, deleted on teardown |

## Four Qualification Scenarios and Pass Gates

| Scenario | Workload | Hard Pass Gates |
| --- | --- | --- |
| **Scenario A: Steady Chat Ramp** | `10 -> 25 -> 50 -> 80 -> 100 -> 300 -> 1,000` concurrent synthetic owners | Duplicate leases `== 0`, error rate `<= 1.0%`, completion `>= 99.0%`, wake and first-token p50/p95/p99 recorded, cost per completed turn under cap |
| **Scenario B: 8 AM Scheduled Briefing Burst** | Simultaneous morning briefing fan-out across staggered schedule offsets | Queue age p50/p95/p99 measured, duplicate leases `== 0`, error rate `<= 1.0%`, completion `>= 99.0%` |
| **Scenario C: Long Stream Survival** | Concurrent AG-UI SSE and Live Voice WebSocket streams held `>120s` and `>240s` | Zero premature drops, zero 30-second Load Balancer timeout cliff drops, full survival across both protocols |
| **Scenario D: Chaos / Replica Recycle** | Triggers gateway replica recycle during live probe traffic | Clean session recovery within `300s` (5 minutes), post-recovery completion `>= 99.0%`, duplicate pods `== 0` |

## Local Loopback Smoke Execution

Verify the complete harness locally against the stubbed responder without touching GCP:

```bash
# Terminal 1: launch stubbed Helium SSE + Live Voice responder locally
consent-protocol/.venv/bin/python scripts/stress/stub_model_server.py \
  --host 127.0.0.1 --port 18080 --latency-scale 0.1

# Terminal 2: execute Scenarios A, B, C, and D on loopback (50 concurrent streams)
consent-protocol/.venv/bin/python scripts/stress/run_stress_suite.py \
  --project hussh-stress-261230 \
  --target-url http://127.0.0.1:18080 \
  --ramp-steps 10,25,50 \
  --briefing-burst-size 50 \
  --briefing-stagger-seconds 1.0 \
  --long-stream-durations 1.5,2.5 \
  --long-stream-concurrency 2
```

Scorecards are written to `artifacts/stress/<run-id>/scorecard.json` and `artifacts/stress/<run-id>/scorecard.md` (git-ignored). Loopback runs with scaled Scenario C durations automatically stamp `qualification_mode: loopback_scaled_smoke` so they are never mistaken for live Load Balancer proof.

## Cloud Qualification in `hussh-stress-261230`

All cloud scripts authenticate via local Application Default Credentials (`CLOUDSDK_AUTH_ACCESS_TOKEN`) and default to `--dry-run`.

1. **Preview and provision disposable topology:**
   ```bash
   bash scripts/stress/bootstrap_stress_project.sh --project hussh-stress-261230 --dry-run
   bash scripts/stress/bootstrap_stress_project.sh --project hussh-stress-261230 --spot --execute
   ```
2. **Run full qualification against the stress origin (with automatic teardown trap):**
   ```bash
   consent-protocol/.venv/bin/python scripts/stress/run_stress_suite.py \
     --project hussh-stress-261230 \
     --target-url https://sandbox-edge-gateway-stress-REPLACE-uc.a.run.app \
     --ramp-steps 10,25,50,80,100,300,1000 \
     --briefing-burst-size 300 \
     --briefing-stagger-seconds 30 \
     --long-stream-durations 125,245 \
     --chaos-mode cloudrun \
     --max-duration-seconds 3600 \
     --budget-cap-usd 500 \
     --auto-teardown-mode delete
   ```
3. **Verify zero remaining billable resources after the run:**
   ```bash
   bash scripts/stress/teardown_stress_env.sh --project hussh-stress-261230 --mode delete --execute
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
bash -n scripts/stress/bootstrap_stress_project.sh scripts/stress/teardown_stress_env.sh
./bin/hushh docs verify
python3 scripts/licenses/verify_apache_surface.py
```

</details>
