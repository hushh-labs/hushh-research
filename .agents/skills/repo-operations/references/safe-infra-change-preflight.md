# Safe Infrastructure and Credential Change Preflight

Distilled into canonical `.agents/` operational guardrails from timeless incident-proven rules in the retired `skillsagentic/` safe-changes ledger. Complements `admin-release-sop.md` and `client-env-parity`.

## Core Preflight Rules

1. **Grant read access before binding a secret:** Grant `roles/secretmanager.secretAccessor` (or required IAM) to the *consuming runtime service account* in its own step before adding `--set-secrets` or secret mounts to Cloud Run or Cloud Build. Verify both secret-level IAM bindings and project-level accessor roles so healthy project-inherited grants are not misreported as missing.
2. **Never wire an unconsumed credential into deploy pipelines:** Confirm active runtime code actually reads a secret or config key before adding it to deploy workflows or Secret Manager bindings.
3. **Treat shared IAM and credentials as additive by default:** Inventory every co-consumer (Cloud Run services, Cloud Scheduler jobs, health-gate scripts, worker pools, sibling GCP projects) before editing, rotating, or revoking any shared service account or secret. Never replace or remove access needed by an unrelated live service.
4. **Confirm exact target environment and project before mutating:** Explicitly verify GCP project ID, Cloud Run service/region, traffic tags (`stage` vs live `100%`), and database instance before executing any change.
5. **A green build is not a serving revision:** Prove live serving behavior separately from build success. Verify the actual serving revision digest, traffic split, and authenticated health response body (never treat an unauthenticated `401` or stale revision `200` as proof of a healthy rollout).
6. **Prove reverts and report unproven checks honestly:** After a rollback or revert, confirm the prior good revision or rule is actually restored and serving; explicitly state every surface that was not verified live.
7. **Never trust a shared checkout `HEAD` blindly:** Always re-read `git status`, active branch, and freshly fetched `origin/<base>` before assuming what code a workspace contains.
8. **Treat read-only link/status requests as read-only:** Never mutate cloud state, branches, or PRs while fulfilling a pure inspection or link-lookup request.
