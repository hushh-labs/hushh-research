# Runtime Capacity and Qualification

[Operations](../README.md)

## Visual Map

```mermaid
flowchart LR
  clients["Active users"] --> web["Web proxy or native transport"]
  web --> api["Cloud Run application capacity"]
  api --> sql["Database query and connection capacity"]
  api --> provider["Model provider availability"]
  policy["Reviewed capacity profile"] --> api
  policy --> sql
  metrics["Workload-specific monitoring"] --> policy
```

Cloud Run application capacity, database capacity and model availability are
separate dependencies. The adoption target is 10,000 simultaneously active users,
including a separate application transport scenario with 10,000 open streams.
That target remains **unqualified** until dated workload and release evidence
exists. It does not introduce an AI spending or entitlement cap. Dedicated model
throughput is a separate provider allocation decision.

## Configuration and admission

[`config/runtime-capacity.json`](../../../config/runtime-capacity.json) owns the
reviewed database connection budget. The
[capacity checker](../../../scripts/ci/runtime-capacity-budget.py) inventories
retained revisions, workers, deployment candidates, job overlap and administrative
reserve.

Ordinary UAT/production admission inspects the declared application services,
their retained revisions, the release-owned frontend and declared jobs. Other
services or jobs in the project do not join or block this release. Missing
required application resources and unsafe application SQL bindings still refuse.
The receipt states `admission_scope: profiled-application`: it does not certify
all project workloads or unrelated consumers of the same database. Keep those
consumers on separate databases or reconcile their demand before increasing the
application ceiling. The fixed isolated-Dev qualification retains its complete
project routing and execution checks. Run it with the approved project identity:

```bash
python3 scripts/ci/runtime-capacity-budget.py --environment production --phase post-release
```

The calculation uses the larger of asyncpg maximum and minimum (default minimum
two), plus the SQLAlchemy pool and overflow, per worker and replica. Secret-backed
pool modifiers and enabled `DB_SQLALCHEMY_USE_NULL_POOL` fail closed: they cannot
establish the reviewed finite pool ceiling. A passing connection check does not
establish adequate database CPU, IO, query latency or lock headroom.

`scripts/ci/runtime-capacity-budget.py` currently counts `asyncpg` and SQLAlchemy
pooled connections. Session-scoped advisory work uses `dedicated_connection()`,
which `consent-protocol/db/connection.py` bounds per worker process via
`_DEDICATED_CONNECTION_LIMIT = 3` (`_dedicated_connection_slot()`), outside those
pools; account for up to 3 dedicated slots per worker process when qualifying
larger replica maxima.

Maximum replicas times request concurrency describes nominal in-flight request
slots. It is neither a user count nor a qualified request rate. Estimate required
slots from measured mean request duration and arrival rate, plus long-lived
streams. Keep headroom for short control requests, background work and rollout
overlap. Verify regional quota and available capacity before raising maxima.

The production release workflow configures a 300-second frontend platform timeout, leaving room for
the existing 200-second private-agent execution budget. Short operations retain
route-specific timeouts. Increasing the platform timeout does not grant a longer
agent execution budget. Backend infrastructure timeouts alone cannot protect a
stream traversing a shorter-lived proxy.

## Runtime resource lifecycle

Kai model-stream admission waits consume the same monotonic operation deadline
as provider work. An expired admission never initiates a provider call; acquired
slots are released on completion, failure or cancellation.

The analyze manager preserves its full six-hour replay contract and terminal
handoff. One lazy expiry worker reclaims expired completed runs even when no new
request arrives; running workers are preserved. Completion releases the consent
token and authorized package context while retaining public provenance and replay
frames. Shutdown stops the expiry worker. This is **not a hard active replay byte
limit**: a replay-window change must preserve cursor, terminal and client recovery
semantics rather than silently dropping frames.

The outbound email worker accepts at most 1,024 pending jobs by default, in
addition to its active send. Saturation or shutdown raises
`EmailDeliveryQueueUnavailable`; callers must not report rejection as queued.
RIA invite delivery records the failure through its existing metadata owner.
Shutdown allows up to five seconds for accepted work to drain, then one second
for bounded failure callbacks on jobs that never started. The active send is
reported separately as uncertain; callback failures remain observable. The queue remains
process-local and is **not restart-safe durable delivery**. A timed-out
thread-offloaded send has an uncertain outcome and must not be blindly retried.
A durable outbox requires typed reconstructible jobs, encrypted payload ownership,
leases and the existing effect owner's idempotency contract; Python callbacks
cannot be serialized into a safe job authority.

## Managed observability

The existing [provisioner](../../../deploy/observability/reconcile_capacity.py)
plans by default. Review its output before applying:

```bash
python3 deploy/observability/reconcile_capacity.py --project hushh-pda --sql-instance hushh-vault-db
python3 deploy/observability/reconcile_capacity.py --project hushh-gemini-bridge --provider-only
```

Add `--apply` only for an authorized change. Provider-only mode manages provider
availability alerts and its own dashboard without SQL or application log-metric
changes. Ordinary application mode still requires a reviewed SQL instance.

SQL CPU saturation uses the selected instance's mean CPU above 90% for ten
minutes. Investigate query/lock/pool wait and user impact before adding application
replicas. Provider 429/5xx alerts observe availability, not usage entitlements.
Diagnostic-only policies remain distinct from actionable notifications.

Chat first-answer and first-visible timing exclude missing marks. Compare answer samples with terminal-turn coverage; missing answers include approval-only turns and remain diagnostic. The actionable stream-failure policy counts any unexpected terminal failure in five minutes, including low traffic. Azure call logs separately measure authentication, first output, total time and reasoning-token usage without prompts or owner identifiers. One UAT text chat uses the centrally selected managed provider. Azure retains cached credential suppliers, minimal default reasoning and low reasoning for its native public-search child. Its SDK read-idle budget is 60 seconds, separate from the 10-second first-output budget. Native Vertex uses its separately qualified budgets. No failed One turn changes provider; see [managed AI configuration](../configuration/env-three-environment-matrix.md#managed-ai-configuration-and-quota-recovery).

Chat first-visible timing excludes missing marks. Its sample-rate panel makes
sparse observations visible; it is not an active-stream gauge. Keep provider
errors, terminal stream outcomes, request latency and expected security refusals
separate. Use bounded route/model labels without owner identifiers, prompts,
keys, credentials or decrypted records. Notification configuration does not prove
notification delivery; record that proof separately.

## Qualification and remaining work

Extend the existing [UAT capacity driver](../../../scripts/ops/uat_capacity_load.py)
and [chat latency driver](../../../consent-protocol/scripts/measure_agent_chat_latency.py).
Do not present the current single-reviewer, bounded-read test as 10,000-user proof.

1. Measure representative read/write/chat/voice demand with owner-isolated,
   authorized synthetic fixtures. Preserve auth, consent and vault boundaries.
2. Correct unbounded waiting and retained-work lifecycle before raising limits.
3. Qualify larger regional-HA SQL capacity, query/pool behavior and concurrency
   candidates against latency, memory, database and event-loop objectives.
4. Ramp application scenarios through 100, 1,000, 5,000 and 10,000 active users;
   include concurrent streams, burst, soak, disconnect/reconnect, instance churn
   and saturation recovery. Use controlled model substitutes for large transport
   tests and keep real-provider checks paced and separately attributed.
5. Bind achieved throughput, latency, terminal success, queue age, memory and
   recovery evidence to the exact image, revision, schema and capacity profile.
6. Use the existing governed release and drained-retention workflow. Preserve
   rollback anchors, paused Drive processing and ciphertext-only persistence.

### Notification listener capacity

`AUTH_DB_LISTENER_ISOLATION_ENABLED=true` makes consent, referral and pod
lifecycle listeners share one serialized LISTEN session from the existing
asyncpg pool. With a pool maximum of four, three connections remain available
for requests instead of one. Channels, callback owners and reconnect behavior
remain separate. Failed generations wake all subscribers; cleanup cannot close
a newer generation. Shutdown joins only the three owned listener tasks.

The canonical packed setting is `auth_db_listener_isolation_enabled`.
Deployment synchronization enables it by default; an explicit environment
`AUTH_DB_LISTENER_ISOLATION_ENABLED=false` restores legacy acquisition.
Apply either state on a new revision, because existing lifetime leases do not
migrate when configuration changes. Verify all five notification channels,
request completion under concurrent reads and resource release before promotion.
Sharing listeners addresses a measured capacity bottleneck; it does not prove
that every acquisition timeout has the same cause.

Focused regression command:
`cd consent-protocol && .venv/bin/python -m pytest tests/test_listener_connection.py tests/test_account_phone_trace_loop.py tests/test_observability_middleware.py -m feature_auth_reliability -q`.
The HTTP loop uses real routing/challenge validation and an isolated storage
port; it does not establish live SMS delivery or TestFlight behavior.

A transaction pooler is not a drop-in replacement for direct session connections:
PostgreSQL `LISTEN`, session advisory locks and asyncpg prepared statements need
explicit compatibility paths. Regional HA and an isolated restore drill are
separate from backup/PITR configuration. See
[production recovery](../production-db-backup-and-recovery.md),
[Google autoscaling](https://docs.cloud.google.com/run/docs/about-instance-autoscaling),
[connection pooling limitations](https://docs.cloud.google.com/sql/docs/postgres/managed-connection-pooling)
and [capacity planning](https://docs.cloud.google.com/architecture/framework/performance-optimization/plan-resource-allocation).
