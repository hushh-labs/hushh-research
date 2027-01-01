# Production Drive rollout

Use `drive_live_mode=preserve` for ordinary releases. Keep retired workers
absent. An empty queue, a successful release or a working document reader
cannot authorize activation or retirement. Start with the
[retirement checks](#standalone-worker-retirement).

## Existing production worker only

An independently approved change to an existing live lane uses
`.github/workflows/deploy-production.yml` from `main` at the exact qualified
SHA. A live enablement requires all checks below. Neither `enable` nor
`preserve` can bootstrap missing resources. A dark release leaves public
worker traffic untouched.

1. Verify existing enabled production Secret Manager versions for
   `GOOGLE_DRIVE_OAUTH_CLIENT_ID`, `GOOGLE_DRIVE_OAUTH_CLIENT_SECRET`,
   `GOOGLE_DRIVE_PICKER_API_KEY`, `EXTERNAL_CONNECTOR_CREDENTIAL_KEY`,
   `DRIVE_DOCUMENT_KEY_V1`, and `DRIVE_SHARING_KEY_V1`. Generate the three
   encryption keys independently and retain them across deployments. Never
   copy UAT keys. The Picker secret must match the reviewed, browser-restricted
   production API key named `Hussh Drive Picker (Production)`, restricted to
   `picker.googleapis.com` and the exact HTTPS production hosts in
   `hushh-webapp/lib/vault/passkey-domain-aliases.json`: `one.hushh.ai`,
   `one.hussh.ai` and `one.hussh.si`, each with `/*`. UAT, localhost, HTTP and
   wildcard hosts are not production referrers. The workflow retains the
   current catalog with release tooling before checking out an older app SHA.
2. Verify the production Google OAuth app's approved Drive scopes and exact
   web/native callbacks, including the connector return at
   `/one/profile/connectors/oauth/return` on all three production One domains and
   the two native callback paths on all three production API domains. UAT and local
   origins do not belong in this production client. Set the
   production environment variable `GOOGLE_DRIVE_OAUTH_PROD_VERIFIED=true`
   only after provider verification. Existing generic Google OAuth secrets do
   not prove this registration.
3. Run `PROJECT_ID=hushh-pda bash deploy/drive/setup_native_callback_log_exclusion.sh`
   through the authorized production operator. The release preflight reads it
   back with `--verify-only` and cannot silently create or repair it. The guard
   excludes only the fixed backend/native and frontend/web callback request
   logs; structured application outcomes remain available. If an external
   load balancer logs these callbacks, protect its request-log boundary too.
4. Verify the existing production Scheduler identity, the backend
   runtime account's `roles/cloudscheduler.jobRunner` grant, the serving
   worker revision, and the fixed scheduler inventory. Check the deployer's
   authority to read the six secrets and reviewed Picker key, update the
   private worker, attach Cloud SQL and update the existing jobs. Stop on
   missing, ambiguous or inaccessible resources.

The workflow checks credentials, Picker restrictions and IAM, then attests the
live production database **before** secret sync or migration. It keeps the
canonical runtime secret unchanged and writes an enabled config to a
new `BACKEND_RUNTIME_CONFIG_JSON_DRIVE_<run_id>_<run_attempt>` secret. Only this release's
backend candidate and private worker bind that secret. After migrations, the
workflow activates and verifies the fixed production registry row, validates
the backend candidate, deploys the worker, and requires fresh 200 responses
from the documents, suggestions and sharing Scheduler jobs **before** app
traffic moves. Hosted-only maintenance uses the sharing job and preserves
the indexing and suggestion jobs. After a failure, verify restoration of
prior worker traffic and the exact scheduler snapshot. A missing job blocks
restoration. Keep affected jobs quarantined and report the incomplete rollback.
On an explicit disable, the workflow first promotes the disabled backend, then
captures and pauses the fixed jobs. A later failed release rolls the backend
back before restoring the exact Scheduler snapshot.

For verification, inspect the workflow's preflight, DB attestation, registry,
candidate runtime-secret binding, worker revision provenance, three fresh
Scheduler 200s, and final serving backend/web SHA. Then use two consented
accounts to confirm a document request resumes, the owner can switch
background access off, and no new background sharing occurs while off. A
Scheduler 200 proves dispatch only; it does not prove Google file sharing or
device notification delivery.

## Standalone worker retirement

Release and rollback tooling updates existing workers and jobs only. An absent
worker or missing scheduler cannot be bootstrapped through those paths. Preserve
the prior serving revision, paused scheduler state and access to historical
documents until replacement delivery, reviewer access and intake fencing have
been independently verified.

The existing API route `POST /api/internal/drive-work/drain` supports a separate
`{"stage":"issued"}` request. This mode defaults off. It requires the UAT or
production `consent-protocol` service, `DRIVE_ISSUED_MAINTENANCE_ENABLED=true`,
`DRIVE_WORK_DRAIN_ENABLED=false`, no worker or V1 role, and the existing exact
project, OIDC account and audience. It reconciles issued document delivery,
expiry and cleanup, owner settlement, refunds and packet orders. It cannot
start background document production, sharing grants, checkout or indexing.
Existing consent, payment, lease and receipt checks still apply. No legacy
job sends this stage. An independently qualified scheduling owner must show
fresh attempts and successful obligation receipts before retirement. Quiesce
the prior consumer first to prevent overlapping work.

Authorized operators can run `python3 deploy/drive/worker_retirement_preflight.py --database-only`
through the existing production SQL proxy helper. Counts overlap and include
future obligations. Exit 0 means the listed checks found no outstanding rows,
1 signals outstanding work and 2 means unavailable evidence. Without the flag,
the read-only diagnostic also checks the release anchor, leases, paused jobs,
worker scaling and historical document readers. It always blocks retirement
until independent replacement, reviewer and intake evidence exists. Neither
invocation modifies the worker, jobs or stored records.

### Verify a replacement without triggering it

Use the approved independent job ID and a UTC window beginning after the
serving API revision changed. These commands inspect existing evidence only.
Keep the job body and authorization headers out of reports.

```bash
set -euo pipefail
: "${ISSUED_JOB:?approved independent job ID required}"
case "$ISSUED_JOB" in drive-work-*|*[!A-Za-z0-9_-]*) exit 1 ;; esac
gcloud scheduler jobs describe "$ISSUED_JOB" --project=hushh-pda --location=us-central1 \
  --format='json(state,httpTarget.httpMethod,httpTarget.uri,httpTarget.oidcToken,httpTarget.body)' |
  python3 -c '
import base64, json, sys
job = json.load(sys.stdin)
target = job["httpTarget"]
token = target["oidcToken"]
if not (
    job["state"] == "ENABLED" and target["httpMethod"] == "POST"
    and target["uri"] == "https://api.hushh.ai/api/internal/drive-work/drain"
    and token["audience"] == "https://api.hushh.ai"
    and token["serviceAccountEmail"] == "drive-work-drain-sched@hushh-pda.iam.gserviceaccount.com"
    and json.loads(base64.b64decode(target["body"], validate=True)) == {"stage":"issued"}
):
    sys.exit("Unqualified replacement target")
print("Issued maintenance target verified")
'
gcloud logging read "resource.type=\"cloud_scheduler_job\" AND resource.labels.job_id=\"$ISSUED_JOB\" AND resource.labels.location=\"us-central1\" AND jsonPayload.\"@type\"=\"type.googleapis.com/google.cloud.scheduler.logging.AttemptFinished\"" \
  --project=hushh-pda --freshness=1h --limit=10 \
  --format='table(timestamp,httpRequest.status,jsonPayload.status)'
python3 deploy/drive/worker_retirement_preflight.py --database-only
```

Require an enabled POST to `https://api.hushh.ai/api/internal/drive-work/drain`
with audience `https://api.hushh.ai`, the same approved production scheduler
account and exactly the issued stage in the reviewed dispatch configuration.
Check the request against the intended serving revision. A 200 alone cannot
prove the outcome. Match a fresh scheduled attempt to per-consumer aggregate
results and durable delivery, settlement and cleanup receipts. Treat missing,
disabled, unavailable or timed-out coverage as unresolved. Confirm historical
read and revocation behavior using an authorized reviewer and a denied
unrelated account. Verify separate ownership of outstanding legacy work,
connector retention and product activity expiry. Keep the retirement blocked
if any evidence is missing.

## UAT background processing pause

Check the UAT inventory at admission and under the deployment lock. Only a
successful list showing both services absent establishes retirement. If a
service remains, keep capacity and rollback checks. A failed read or an
incomplete required baseline stops qualification.

For an approved release preserving an existing pause, use
`preserve_paused_drive_worker=true` and `DRIVE_V1_WORK_DRAIN_UAT_ENABLED=false`.
Verify zero processing on the API, the existing paused legacy baseline
and the separate V1 scheduler before and after promotion. A paused job
cannot provide fresh dispatch evidence. Do not use an ordinary active
release to repair a missing service or wake a retired lane. If protected
document maintenance is configured, the existing UAT pause gate refuses
the transition. Resolve responsibility for those obligations first.

## Isolated Drive removals stage (off by default)

When Drive sharing is paused in production, running `{"stage":"sharing"}` is
unsafe because it also drains grant permissions, `bulk_shares` (which can skip
queued grants and trigger refunds), checkouts, payouts, and notifications.

`POST /api/internal/drive-work/drain` supports an isolated `{"stage":"removals"}`
stage that defaults off and requires zero Stripe credentials:

- Runs `bulk_removals` first (expiring overdue `drive_share_requests` via
  `_expire_due` and draining `drive_request_bulk_removals`) and then
  `permissions` with `revocations_only=True` (`materialize_late_legacy` plus a
  SQL `WHERE ... AND kind = 'revoke'` filter so grant rows are never selected,
  locked, or mutated).
- Never instantiates or invokes `bulk_shares`, `checkouts`, `refunds`,
  `owner_payouts`, `packet_orders`, `document_deliveries`, or `notifications`,
  and skips `ConnectorAttemptRetention` and `purge_expired`.

Strictly one off-by-default runtime role admits `{"stage":"removals"}`:

- **Dedicated removals-only worker (zero Stripe secrets):**
  `consent-protocol-drive-removals-worker` binds `DRIVE_WORKER_MODE=true`,
  `DRIVE_WORK_DRAIN_ENABLED=true`, `DRIVE_WORKER_REMOVALS_ONLY=true`,
  `DRIVE_WORKER_V1_ONLY=false`, `DRIVE_ISSUED_MAINTENANCE_ENABLED=false`, and
  zero Stripe secrets, with revision provenance verified through
  `deploy/drive/removals_worker_contract.py verify-revision`. The public
  `consent-protocol` API service never admits `{"stage":"removals"}`.

Configure the independent `drive-removals-prod` Cloud Scheduler job (never under
the legacy `drive-work-*` prefix) targeting only
`consent-protocol-drive-removals-worker` with
`deploy/drive/setup_removals_scheduler_prod.sh`. When creating a new job, the
helper uses an inert non-firing schedule 6 months ahead in `Etc/UTC`, pauses
the job, verifies `state=PAUSED`, and only then updates the cadence to
`*/5 * * * *` (preventing any firing race between create and pause), then
verifies the target through
`deploy/drive/removals_worker_contract.py verify-job`.

### Pre-production governance gates before live enablement

1. **Governed workflow rollout only:** Production deployment goes through a
   governed operation in `.github/workflows/deploy-production.yml` (never
   ad-hoc script execution from a developer laptop).
2. **Explicit founder authorization for IAM access:** Granting
   `roles/run.invoker` to `drive-work-drain-sched@hushh-pda.iam.gserviceaccount.com`
   on `consent-protocol-drive-removals-worker` is an access change and requires
   explicit founder authorization in the same approval as enabling the job.
3. **Counts-only preflight before first run:** The first production run is
   bounded and preceded by read-only counts only (revokes waiting, timed shares
   past expiry, and bulk removals waiting) reviewed before resuming
   `drive-removals-prod`.
