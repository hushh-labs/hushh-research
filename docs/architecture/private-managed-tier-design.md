# Private managed tier: private, always on, resumable, operator cannot read

[Architecture](README.md)

Status: Proposed. Updated 2026-12-18. Nothing here is implemented. Extends the [hosted Confidential Space custody ADR](hosted-confidential-memory-custody-adr.md).

## Goal

A managed placement where One keeps working while the owner's device is offline, survives machine loss without the owner's device, and Hussh as operator cannot read chat history, memory, files, connector logins or live prompts.

## Findings that motivate this (verified 2026-12-18 on `origin/dev`)

**Managed sandbox: the operator can read agent data today.**

- The hub master seed derives every managed agent identity (`consent-protocol/hushh_mcp/services/agent_sandbox/edge_gateway_app.py:223`).
- The custody backend defaults to `hub_aead`, and no deploy sets a Cloud KMS backend. The seal secret falls back to `app_signing_key` (`consent-protocol/hushh_mcp/services/pod_capability_broker.py`).
- Model calls cross the Sentinel L7 gateway in plaintext inside the cluster (`consent-protocol/hushh_mcp/runtime_providers/sentinel_gemini.py`).
- The browser seals connector and AI keys to a public key that the hub signs (`hushh-webapp/lib/one/ai-selection-recipient.ts`).
- The owner's personal information vault is not operator-readable: it is encrypted with the owner's passphrase or device key.

**Bring Your Own Cloud on Google Cloud: "keys only you hold" does not hold.**

- The owner grants a standing token-creator role on the bootstrap account (`deploy/iam/authorize_byoc_project.sh`).
- That account holds `cloudkms.admin`, `run.admin`, `projectIamAdmin`, `storage.admin` and `secretmanager.admin`.
- So the hub can grant itself decrypt, or deploy an image that runs as the pod identity.

**Bring Your Own Cloud on Azure: mostly holds.** The hub has standing read plus restart only, and every write needs the owner's sign-in ([byoc-azure.md](byoc-azure.md)).

**Interim steps for the 27 Dec release (approved 2026-12-18):**

- Rename the managed placement to "Private Sandbox" with honest copy.
- Move the custody key into Cloud KMS, with access narrowed to the hub runtime account and Data Access audit logs on.

These make operator access visible and limited, not impossible.

## Architecture

1. **Compute.**
   - One Confidential Space VM per owner (n2d-standard-2, AMD SEV), running the One agent container.
   - The production image masks sshd and OS Login. The operator controls instances, disks and network but not code or memory ([security overview](https://docs.cloud.google.com/docs/security/confidential-space)).
   - Managed instance group autohealing restarts lost machines. No Spot VMs.
2. **Launch policy.** Image labels ([launch policies](https://docs.cloud.google.com/confidential-computing/confidential-space/docs/reference/launch-policies)):
   - `tee.launch_policy.allow_env_override` lists only non-secret placement identifiers.
   - `allow_cmd_override=false`, `log_redirect=never`, `monitoring_memory_allow=never`.
3. **Workload identity.**
   - On first enrollment, the workload creates an X25519 and Ed25519 keypair inside the enclave.
   - It requests a Confidential Space attestation token whose nonce is the SHA-256 of the public keys.
   - The owner's browser verifies the Google-signed token (issuer `https://confidentialcomputing.googleapis.com`) and its claims, pins the key fingerprint, and seals connector and AI keys to that key with HPKE.
   - The keypair is stored sealed under the owner's data key, as `pod_identity_store.py` does on Bring Your Own Cloud.
   - This tier does not use the master seed.
4. **Data key release.**
   - Each owner gets a Cloud KMS key in a key project that no Hussh principal administers.
   - A Workload Identity Federation pool there trusts the attestation issuer.
   - `roles/cloudkms.cryptoKeyDecrypter` is granted directly to a `principalSet` under this condition: `assertion.swname == 'CONFIDENTIAL_SPACE' && 'STABLE' in assertion.submods.confidential_space.support_attributes && assertion.dbgstat == 'disabled-since-boot' && assertion.hwmodel == 'GCP_AMD_SEV' && <image rule>`.
   - The image rule is either `assertion.submods.container.image_digest == 'sha256:...'` or a release signer `key_id` in `assertion.submods.container.image_signatures`.
   - Sources: [attestation assertions](https://docs.cloud.google.com/confidential-computing/confidential-space/docs/reference/attestation-assertions), [resource grants](https://docs.cloud.google.com/confidential-computing/confidential-space/docs/create-grant-access-confidential-resources).
5. **State.**
   - The commit log, memory, files and sealed connector tokens live in Cloud Storage as ciphertext under the owner's data key.
   - Writes use compare-and-swap on the object generation plus a placement epoch, so two machines never both write.
6. **Owner traffic.**
   - Requests are sealed end to end to the attested key with HPKE.
   - Responses are sealed to a per-session key.
   - The edge gateway routes opaque bytes only.
7. **Model calls.**
   - Direct TLS from the enclave to Vertex AI, in an inference project the operator cannot configure, so the operator cannot turn on request and response logging ([logging](https://docs.cloud.google.com/vertex-ai/generative-ai/docs/multimodal/request-response-logging)).
   - Inside the image: an egress allowlist, in-memory caching off, Live session resumption off, and Interactions `store=false`.

## What Google Vertex still sees

- Google processes prompts in plaintext.
- Caching is memory only and is deleted within 24 hours unless disabled.
- Google may log prompts for abuse detection, and some advanced features cannot be zero retention.
- Grounding with Google Search keeps queries for up to 3 days, and this cannot be disabled ([data governance](https://docs.cloud.google.com/vertex-ai/generative-ai/docs/data-governance)).

## Latency

- **Chat:** the owner's VM is always running and holds the leased key, so there is no claim step. Today's warm claim is about 3 s.
- **New owner, or replacement after machine loss:** a warm pool of attested VMs that hold no owner key adopts the owner. This costs one KMS unwrap plus a log replay from the last checkpoint. The target is 3 s or less; measure it in P0.
- **Cold boot:** not published by Google. Measure it in P0.
- **Suspension:** Confidential VMs cannot be suspended ([troubleshooting](https://docs.cloud.google.com/compute/docs/troubleshooting/troubleshooting-suspend-resume)), so the warm pool must be running VMs.

## Cost per owner per month (list price, 730 hours, us-central1)

| Item | Cost |
| --- | --- |
| n2d-standard-2 (2 vCPU, 8 GiB) | about $61.68 ([general purpose pricing](https://cloud.google.com/products/compute/pricing/general-purpose)) |
| AMD SEV surcharge | about $12.29 ([Confidential VM pricing](https://cloud.google.com/confidential-computing/confidential-vm/pricing)) |
| Boot disk, KMS key and about 3,000 decrypts | about $2 ([KMS pricing](https://cloud.google.com/kms/pricing)) |
| **Total** | **about $76** before sustained-use discounts; Vertex tokens and storage are extra |

Pooled option: one n2d-standard-8 with SEV costs about $296 per month, or about $30 per owner at 10 owners. The trade-off is that a workload compromise exposes everyone in that pool. Warm-pool standby VMs cost extra.

## Upgrade path

A new image digest needs the key policy to accept it. There are two options:

- **(A) Owner-approved digest.** The strongest option, but owners who never open the app get stuck on old images.
- **(B) Signed release.**
  - A 2-of-3 cosign release key held in HSMs: two Hussh signers plus an independent auditor.
  - Each release is published to a transparency log with reproducible build inputs.
  - The workload refuses images signed less than 7 days ago.
  - The key policy pins the signer `key_id`.

Recommend B by default, with A as an owner opt-in. Any change to the key policy itself needs the custodian plus a log entry.

## Recovery after machine loss

1. Autohealing or a warm standby boots an attested VM.
2. It unwraps the data key through KMS and replays the log.
3. The higher placement epoch fences out the old machine.

No owner device is needed.

## Background key revocation

1. The owner signs a revocation on a trusted device.
2. The custodian removes the binding or disables the key version.
3. The workload renews its data key lease every 15 minutes and checks a revocation epoch. On failure it zeroizes the key and stops.

The UI must disclose two limits:

- Plaintext already in memory lasts until the lease expires.
- Past processing cannot be recalled.

## Audit

- Cloud KMS Data Access logs are on in the key project ([audit configuration](https://docs.cloud.google.com/logging/docs/audit/configure-data-access)).
- An owner-facing "who opened my key" view reads those logs.
- An image transparency log records every release.
- The workload logs attestation claims (digest, nonce hash) and never content.

## What remains trusted

- **Google:** AMD SEV hardware, hypervisor, vTPM, firmware, the attestation service, KMS and Vertex. Google's threat model excludes supply-chain attacks on the image and runtime, and attacks on Google infrastructure.
- **The workload code:** authored by Hussh, and verified only through review and reproducible builds.
- **Release signers and the key custodian.**
- **Side channels.**
- **The operator, for availability and metadata:** it can stop or delete machines and withhold updates, and it can see wake times, sizes and egress hosts.

## Phases (about 10 to 12 engineer-weeks, plus an independent security review)

- **P0, 1 week:** decisions; measure boot and claim time; synthetic keys.
- **P1, 3 weeks:** enclave image, launch policy, in-enclave identity, and a browser attestation verifier, with negative tests for a wrong digest, a debug image, a replayed nonce and a swapped key.
- **P2, 3 weeks:** key project, Workload Identity Federation, per-owner keys, lease and revocation, compare-and-swap recovery, and a KMS denial test from outside the attested identity.
- **P3, 2 weeks:** direct Vertex egress, zero-retention settings, and the in-image allowlist.
- **P4, 2 weeks:** signed release ceremony, audit view, a one-owner UAT pilot, and the independent security review.

## Bring Your Own Cloud on Google Cloud: smallest fix (about 1 to 2 weeks)

1. Replace the standing grant with a custom read-plus-restart role (service and revision `get`, restart only), matching Azure.
2. Run updates, widening and recovery only under a short-lived Google sign-in from the owner: online only, with no refresh token.
3. Ask existing owners to run a revoke script.
4. Pin the pod key the owner sees at setup, so the browser does not rely on the hub's signature alone.
5. Correct the consent copy to "you trust the code you approve".

## Open decisions

1. **Key custodian:** an independent entity, the owner's own project, or both.
2. **Update approval:** model A or model B.
3. **Machines:** one VM per owner, or pools.
4. **Inference:** who owns the inference project, and whether Search grounding is allowed in this tier.
5. **Vertex access:** confirm that direct Workload Identity Federation access works for Vertex AI, or impersonate a service account scoped to the inference project.
