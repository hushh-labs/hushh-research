# Managed-sandbox custody key in Cloud KMS

[Hosting](README.md) · [Operations](../README.md)

Each managed-sandbox agent keeps its memory encrypted with its own data key. The hub stores that data key only in wrapped form, inside the agent's storage. Today the wrapping key is derived from a hub secret (`hub_aead`): anyone holding that secret could open an owner's key and leave no trace.

This change moves the wrapping into Google Cloud KMS (`gcp_kms`). After it:

- Only the hub runtime identity may wrap or unwrap, and every use is a Cloud Audit Logs Data Access entry.
- Operator access is **visible and limited, not impossible**: a project administrator can still grant themselves access, and that grant is itself an Admin Activity audit entry.
- No existing owner is stranded. Unwrap always follows the backend recorded in each stored envelope, so `hub_aead` envelopes keep opening while they are moved, one agent at a time.

Status: **Preview**. Code ships default OFF on every lane. Each lane is switched on only after the steps below, with explicit approval for every cloud write.

```mermaid
flowchart TB
  subgraph Before["Before (hub_aead)"]
    seal["Hub seal secret"] --> keka["Derived wrapping key"] --> envA["Stored envelope"]
  end
  subgraph After["After (gcp_kms)"]
    sa["Hub runtime identity"] --> kms["Cloud KMS key<br/>rotates every 90 days"] --> envB["Stored envelope"]
    kms --> audit["Cloud Audit Logs<br/>every wrap and unwrap"]
  end
  envA -- "re-wrap job, same data key" --> envB
```

## Operator runbook (per lane: dev, then uat, then production)

Run every command from your own shell with a short-lived token you exported yourself (`export CLOUDSDK_AUTH_ACCESS_TOKEN` from your own `gcloud auth print-access-token` session). Never paste a token into a command, document, or comment. Each numbered step that writes is a separate approval.

### 0. Pin the lane (read only)

```bash
export PROJECT_ID=hushh-pda-dev      # then hushh-pda-uat, then hushh-pda
export REGION=us-central1
export KEYRING=hussh-hub-custody
export KEY=pod-dek-wrap
export RUNTIME_SA="$(gcloud run services describe consent-protocol \
  --project="$PROJECT_ID" --region="$REGION" \
  --format='value(spec.template.spec.serviceAccountName)')"
echo "$PROJECT_ID $RUNTIME_SA"
```

Stop if `RUNTIME_SA` is empty or is not the backend runtime account you expect for this lane.

### 1. Create the key ring and key (write, approval required)

```bash
gcloud kms keyrings create "$KEYRING" --location="$REGION" --project="$PROJECT_ID"

NEXT_ROTATION="$(python3 -c 'import datetime as d; print((d.datetime.now(d.timezone.utc) + d.timedelta(days=90)).strftime("%Y-%m-%dT%H:%M:%SZ"))')"
gcloud kms keys create "$KEY" --keyring="$KEYRING" --location="$REGION" --project="$PROJECT_ID" \
  --purpose=encryption --default-algorithm=google-symmetric-encryption \
  --protection-level=software --rotation-period=90d --next-rotation-time="$NEXT_ROTATION"
```

Rotation adds new key versions; old versions stay enabled so existing envelopes keep opening. Never disable or destroy a version while any envelope may reference it.

### 2. Grant use to the hub runtime identity only (write, approval required)

```bash
gcloud kms keys add-iam-policy-binding "$KEY" --keyring="$KEYRING" --location="$REGION" \
  --project="$PROJECT_ID" --member="serviceAccount:${RUNTIME_SA}" \
  --role=roles/cloudkms.cryptoKeyEncrypterDecrypter

# Verify: exactly one member on the key.
gcloud kms keys get-iam-policy "$KEY" --keyring="$KEYRING" --location="$REGION" \
  --project="$PROJECT_ID" --format=json

# Verify nobody inherits use from the project (list, then review every member).
gcloud projects get-iam-policy "$PROJECT_ID" --flatten='bindings[].members' \
  --filter='bindings.role:(roles/cloudkms.cryptoKeyEncrypterDecrypter OR roles/cloudkms.cryptoKeyDecrypter OR roles/cloudkms.cryptoKeyEncrypter)' \
  --format='table(bindings.role,bindings.members)'
```

The key grant is additive and touches no other consumer. Do not remove project-level KMS roles that another service relies on (see [safe infra preflight](../../../.agents/skills/repo-operations/references/safe-infra-change-preflight.md)); report them instead.

### 3. Confirm Data Access audit logs for Cloud KMS (read; write only if missing)

```bash
gcloud projects get-iam-policy "$PROJECT_ID" --format=json | python3 -c '
import json, sys
policy = json.load(sys.stdin)
configs = [c for c in policy.get("auditConfigs", []) if c.get("service") in ("cloudkms.googleapis.com", "allServices")]
types = {l.get("logType") for c in configs for l in c.get("auditLogConfigs", [])}
print("cloudkms audit log types:", sorted(t for t in types if t))
print("OK" if {"DATA_READ", "DATA_WRITE"} <= types else "MISSING DATA_READ/DATA_WRITE")'
```

If it prints `MISSING`, enabling it is a whole-project IAM policy write (high blast radius, separate approval). Save the policy, add the audit config, review the diff, then apply; the saved `etag` makes a concurrent edit fail instead of being overwritten:

```bash
gcloud projects get-iam-policy "$PROJECT_ID" --format=json > policy.before.json
python3 - <<'PY'
import json
p = json.load(open("policy.before.json"))
cfgs = p.setdefault("auditConfigs", [])
kms = next((c for c in cfgs if c.get("service") == "cloudkms.googleapis.com"), None)
if kms is None:
    kms = {"service": "cloudkms.googleapis.com", "auditLogConfigs": []}
    cfgs.append(kms)
have = {l["logType"] for l in kms["auditLogConfigs"]}
for t in ("ADMIN_READ", "DATA_READ", "DATA_WRITE"):
    if t not in have:
        kms["auditLogConfigs"].append({"logType": t})
json.dump(p, open("policy.after.json", "w"), indent=2)
PY
diff policy.before.json policy.after.json   # must show only the auditConfigs addition
gcloud projects set-iam-policy "$PROJECT_ID" policy.after.json
```

### 4. Turn the lane on (reviewed PR, then the normal deploy)

In `scripts/deploy/backend-deploy.sh`, block `HUB CUSTODY CLOUD KMS`, change this lane's default from `""` to `gcp_kms`. The deploy binds `HUSSH_HUB_CUSTODY_KMS_BACKEND=gcp_kms` and `HUSSH_HUB_GCP_KMS_KEY=projects/$PROJECT_ID/locations/us-central1/keyRings/hussh-hub-custody/cryptoKeys/pod-dek-wrap`, and refuses to deploy if the key is missing. On boot the backend wraps and unwraps a throwaway probe; a revision that cannot use the key refuses to start, and Cloud Run keeps serving the previous revision.

Verify after deploy: the serving revision logs `startup.hub_custody_kms_ready backend=gcp_kms`, and a fresh agent's stored envelope reports `"backend":"gcp_kms"`.

Rollback: set the default back to `""`. The key name stays bound while the key exists, so envelopes already on Cloud KMS keep opening.

### 5. Re-wrap existing owners (dry run, then execute)

The job runs from the serving backend revision itself (same image, runtime identity, secrets, and database binding), so every KMS call is the hub runtime identity's. The image must include `consent-protocol/scripts/rewrap_hub_custody_envelopes.py` (any build after this change; inside the image it runs from `/app`).

```bash
gcloud run services describe consent-protocol --project="$PROJECT_ID" --region="$REGION" --format=json > service.json
python3 - <<'PY'
import json
spec = json.load(open("service.json"))["spec"]["template"]
c = spec["spec"]["containers"][0]
env = {e["name"]: e["value"] for e in c.get("env", []) if "value" in e}
secrets = [f'{e["name"]}={e["valueFrom"]["secretKeyRef"]["name"]}:{e["valueFrom"]["secretKeyRef"]["key"]}'
           for e in c.get("env", []) if "valueFrom" in e]
json.dump(env, open("job-env.json", "w"))
open("job-secrets.txt", "w").write(",".join(secrets))
open("job-image.txt", "w").write(c["image"])
ann = spec.get("metadata", {}).get("annotations", {})
open("job-cloudsql.txt", "w").write(ann.get("run.googleapis.com/cloudsql-instances", ""))
PY
python3 -c 'import json; print("\n".join(f"{k}: {json.dumps(v)}" for k, v in json.load(open("job-env.json")).items()))' > job-env.yaml

gcloud run jobs create hussh-custody-rewrap --project="$PROJECT_ID" --region="$REGION" \
  --image="$(cat job-image.txt)" --service-account="$RUNTIME_SA" \
  --env-vars-file=job-env.yaml --set-secrets="$(cat job-secrets.txt)" \
  --set-cloudsql-instances="$(cat job-cloudsql.txt)" \
  --command=python --args=scripts/rewrap_hub_custody_envelopes.py \
  --max-retries=0 --task-timeout=1800

# Dry run: opens every hub_aead envelope locally, calls no cloud API, writes nothing.
gcloud run jobs execute hussh-custody-rewrap --project="$PROJECT_ID" --region="$REGION" --wait
```

Read the one JSON line of counts in the execution log. Proceed only when `failed` and `unreadable` are both `0` and `complete` is `true`. Then execute (approval required):

```bash
gcloud run jobs execute hussh-custody-rewrap --project="$PROJECT_ID" --region="$REGION" --wait \
  --args=scripts/rewrap_hub_custody_envelopes.py,--execute
```

Re-running is the resume: envelopes already on Cloud KMS are skipped. `lost_race` means an agent wrote at the same moment; run again. Success is a run with `rewrapped=0`, `would_rewrap=0`, `failed=0`, and `already_target` equal to the agent count. Delete the job and the local `service.json`, `job-*` files afterwards.

### 6. Close the compatibility window (next release)

Each re-wrapped agent keeps a create-only copy of its old envelope at `keys/log-key.wrapped.hub_aead.bak`. After one release with zero `hub_aead` envelopes on every lane: delete those backups (approval required, irreversible), remove the unwrap-only `app_signing_key` compatibility path, and remove `hub_aead` unwrap support.

## For coding agents

- **Owner:** `consent-protocol/hushh_mcp/services/pod_capability_broker.py` (wrap/unwrap), `hub_custody_rewrap.py` (job), `scripts/deploy/backend-deploy.sh` block `HUB CUSTODY CLOUD KMS`, startup guard `startup_hub_custody_kms_guard` in `server.py`.
- **Invariants:** unwrap dispatches on the envelope's `backend`, never the env. New wraps use `resolve_hub_custody_kms_backend()` and never fall back to `hub_aead`. `_root_broker_secret()` has no fallback; `_legacy_app_signing_secret()` is unwrap-only for `hub_aead`. `gcp_kms` authenticates with the hub runtime identity (ADC); the Floci placeholder token is used only against a loopback emulator. `HUSSH_HUB_GCP_KMS_KEY` must be a CryptoKey, not a version.
- **Data safety:** the re-wrap never changes a DEK, proves the new envelope opens to the same DEK before writing, writes a create-only backup, and swaps by generation compare-and-swap. Output and logs carry counts only.
- **Verify:** `pytest tests/test_hub_custody_kms_migration.py tests/test_pod_capability_broker.py`; for wire changes, `./bin/hushh protocol floci`.
