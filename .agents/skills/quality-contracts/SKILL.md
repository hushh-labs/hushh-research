---
name: quality-contracts
description: Use when changing cross-surface verification policy, contract-test placement, test selection, quality gates across frontend and backend, or Tier-1.5 Floci multi-cloud S3, GCS, and Azure Blob CAS wire conformance verification for local multi-cloud development before deploying.
---

# Hussh Quality Contracts Skill

## Purpose and Trigger

- Primary scope: `quality-contracts`
- Trigger on contract-test placement, test selection, route/browser verification, and cross-surface quality rules.
- Avoid overlap with `streaming-contracts` and `repo-operations`.

## Coverage and Ownership

- Role: `spoke`
- Owner family: `security-audit`

Owned repo surfaces:

1. `docs/development/quality`
2. `hushh-webapp/__tests__`
3. `consent-protocol/tests`

Non-owned surfaces:

1. `security-audit`
2. `frontend`
3. `backend`

## Do Use

1. Test selection and contract-test placement decisions.
2. Cross-surface verification policy and quality-gate ownership.
3. Reviewing whether a change is missing authoritative checks.

## Do Not Use

1. Broad security intake where the correct spoke is unclear.
2. Repo-wide CI/deploy operations work.
3. Narrow streaming-protocol work when the issue is clearly streaming only.

## Read First

1. `docs/development/quality/README.md`
2. `docs/development/quality/pr-impact-checklist.md`
3. `docs/architecture/finance/kai-runtime-smoke-checklist.md`
4. `.agents/skills/quality-contracts/references/browser-verification-contract.md`
5. `.agents/skills/quality-contracts/references/assertion-first-ui-contracts.md`
6. `docs/development/quality/definition-of-done.md`

## Workflow

For One, select checks from the [execution and recovery map](../../../docs/architecture/modules/one.md#review-a-change). Include the relevant negative control. Use the [76 first-tool cases](../../../consent-protocol/scripts/eval_cases/one_first_tool.v1.json) as diagnostic references for routing. Record the admitted tools, clock and surface when explaining a miss. Preserve the reference scores and report mismatches separately. Do not require a particular first tool for release acceptance unless a binding policy requires that operation. Verify the signed-in owner’s result, scoped effects and recovery against the serving revision. Simulated services and tool-disabled replay earn no owner acceptance credit.

1. Start from the contract or user-visible behavior that needs proof.
2. For runtime and interface work, start with the [localhost verification loop](../repo-operations/references/branch-runtime-ops.md#runtime-terminals). Pair a reproduced failure with a passing control. Choose focused tests for the owning code and verify both cases on the combined candidate before hosted checks.
3. Keep frontend and backend contract tests aligned with the same user-visible or policy-visible rule.
4. Do not add one-time, manual, skipped-by-default, or source-string tests to routine suites when a reusable runtime helper, component test, service test, or script-first smoke proves the behavior.
5. Source-reading contract tests are allowed only for explicit architecture boundaries with no cheaper runtime surface; delete them when behavior-level coverage becomes available.
6. Before retiring a test, identify the contract it protected and cite the approved behavior change or equivalent coverage. Check supported clients, migrations and recovery paths. Preserve any live invariant in the owning suite and show that its negative control catches the regression. A failing assertion alone cannot justify removal. Keep mandatory checks in place.
7. Use Playwright only when a real browser is required; follow `browser-verification-contract.md` for protected routes.
8. For signed-in, vault, PKM, Email Helper, consent, or app-review proof, resolve the reviewer from runtime env (`REVIEWER_UID`; deprecated aliases only as migration fallbacks) and assert the browser session, vault owner, workflow owner, and PKM data owner are the same user. Do not validate against copied recipients, counterparty labels, admin fixtures, or a hardcoded UID/email.
9. Treat CI pipeline ownership as `repo-operations` unless the primary question is what should be verified.
10. For new tables or data-contract changes, include the repo data-model audit.
11. When changing required test sets or gate policy, prove the changed contract through its canonical entrypoint; do not duplicate the same selected identities in a separate direct run. Qualify the completed combined candidate once with retained functional/core checks plus affected boundaries; reuse unchanged evidence.
12. Treat helper-only drift as advisory unless it weakens runtime, deploy, or test authority.

## Handoff Rules

1. Broad or ambiguous security work routes back to `security-audit`.
2. CI or deploy pipeline ownership routes to `repo-operations`.
3. Streaming-specific contract work routes to `streaming-contracts`.
4. Pure frontend or backend implementation routes to `frontend` or `backend`.

## Required Checks

Use focused or release checks for changed contracts (`diagnostic` runs the historical full suite); keep security, consent, schema, and core deploy gates blocking and report secondary diagnostics separately per the [CI readiness policy](../../../docs/operations/releases/ci.md#managed-provider-readiness-policy).

```bash
cd hushh-webapp && npm run test:ci
cd hushh-webapp && npm run verify:service-boundary
cd consent-protocol && python3 -m pytest tests/quality -q
./bin/hushh agents data-model-audit
```
