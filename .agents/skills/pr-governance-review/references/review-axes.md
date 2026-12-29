# PR Review Axes

Use these axes in order. A green gate does not clear a PR if any blocker remains here.

## 1. North-Star Alignment

- Does the change make the repo leaner, clearer, and more scalable?
- Does it preserve consent-first, trust-boundary clarity, and local-first contributor ergonomics?
- Does it remove friction or add invisible complexity?
- For material product or roadmap claims, does the Founder Wiki North-Star Probe confirm the direction, or is this `current_state_vs_north_star_drift`?
- Is private wiki evidence kept local-only instead of leaking into public PR comments?

## 2. Lean/Core Bloat Control

- Is the PR solving a core product/runtime/docs problem, or adding optional surface before the canonical path is stable?
- Does the changed code connect to a reachable app/backend/package path, canonical proof surface, or documented devex entrypoint?
- Does the PR title/body accurately describe the actual changed files and behavior?
- Is this a stacked branch whose diff includes unrelated earlier PR work that must land or be rebased first?
- Is it the smallest implementation that preserves correctness, security, maintainability, and contributor clarity?
- Does it duplicate another open PR, an existing `main` concept, or a maintainer patch that should be the canonical path?
- Are broad dependency/package/platform changes isolated and proven by install, build, and smoke checks?
- Are tests meaningful enough to fail on regression, or are they coverage theater such as tautological assertions and copied production logic?
- For new agents, services, reducers, exports, ingestion paths, or PKM writes, are consent scopes, caller contracts, and docs explicit?
- If the change is directionally good but overbuilt, is the right action a narrow maintainer patch, a split, or duplicate closure?

## 3. Trust Boundary Integrity

- Are auth, vault, consent, PKM, Gmail, Plaid, Firebase, or role surfaces changed?
- Does the caller still provide the correct credential or token shape?
- Is one header or state channel now asked to carry two incompatible identities?

## 4. Contract Symmetry

- If a backend route changes, did the frontend caller or Next proxy change too?
- If the runtime contract changes, did bootstrap, docs, and tests move with it?
- If event semantics change, do clients still interpret them correctly?
- If a new export/helper is added, is it used by current production/devex code, or only by a new test?

## 5. Main Overlap and Architecture Path Integrity

- Does `main` already implement the concept in a different file family or route family?
- Is the PR adding a second architecture path for the same product concept instead of extending the canonical one?
- Is the right outcome `maintainer_patch_then_merge` or `block` even though exact file overlap is zero?

## 6. Deploy and Runtime Integrity

- Did the PR change Docker, deploy YAML, CI, runtime entrypoints, or package install paths?
- Are new runtime dependencies pinned in the real dependency surface instead of injected ad hoc?
- Does the change make builds more reproducible or less reproducible?

## 7. Proof Quality

- Are there targeted tests or contract checks for the changed behavior?
- Did the PR only make the existing gate green, or did it prove the new behavior?
- Are stale runs or old comments being mistaken for the current head state?

## 8. Malicious or Low-Signal Degradation Signals

- `.gitignore` expanded around credentials, secrets, generated artifacts, or local scripts
- auth tightened or widened without matching caller changes
- “performance” changes that alter semantics, latency visibility, or observability
- runtime dependency added in Docker or CI without manifest ownership
- docs/tests omitted on a sensitive contract change
- public ingress added without explicit rollout and abuse-control proof
- a second product surface added when `main` already has the concept
- tests that cannot fail, broad package churn without proof, or a new trust surface without explicit scope/caller contract
- readable standalone code that is not reachable from a real use case
- contributor claims that describe a different subsystem than the diff actually changes

## 9. First Principles

Ask only the questions the diff can affect. Report a finding only with the file and line, the input or state that triggers it, and what a person would notice. "Could be faster" without a growing input or a repeated path is not a finding.

- **Reason:** What broken behavior or need does the PR prove? Is this the smallest change that fixes it at the owning layer, or a patch beside an existing owner?
- **Time:** What grows with the person's data (messages, mail, memories, tasks)? Does a request, render or poll read all of it, query inside a loop, or repeat work another caller already started?
- **Space:** Is every new queue, map, cache, log and buffer bounded, and released when its job, session or sign-in ends?
- **Caching:** Do known rows show at once with one refresh behind them? Does every write clear the affected cache, and can an older response overwrite newer data? Use [cache coherence](../../../../docs/development/contracts/cache-coherence.md).
- **Overlap:** What happens on a double tap, a retry, a dropped connection, or two devices at once?
- **Design system:** Does the change use the shared shell, spacing, motion and controls, or add one screen's own copy? Use the [frontend design system](../../frontend-design-system/SKILL.md).
- **Native feel:** Does the first frame respond to touch? Is movement limited to `transform` and `opacity`, without layout reads during a gesture? Use the [render performance charter](../../../../docs/development/mobile/render-performance-charter.md).
- **Proof:** Which check fails without this change? For a visible change, is there a real picture on phone and desktop, light and dark? Say plainly when device proof is missing.

An unbounded read or loop on a request path, stale data overwriting newer data, or decrypted data kept after lock is a blocker. A missing measurement is a question to the author, not a blocker.

## Decision Rule

- Block merge if any high-severity finding remains.
- Do not use `merge_now` for a PR that is directionally right but overbuilt; use `maintainer_patch_then_merge` for bounded cleanup or `block` for split/product-decision/duplicate-closure cases.
- Do not thank, approve, or recommend merge while blockers remain.
- For `merge_now` and `maintainer_patch_then_merge`, always prepare the contributor-facing acknowledgment draft before the merge action.
- Post that note only after the monitored merge path reaches the required terminal state.
- Once this policy is in force, do not require an extra confirmation step for posting the note.
- When the merge affects a reusable subsystem or trust boundary, include a compact `Related Surfaces` section so the PR history points to the canonical files and higher-level docs that define the surrounding contract. Prefer clickable GitHub links when the target can be resolved safely, and add a one-line reason for every linked entry.
- If the contributor is correct about a repo-side CI bug, say so explicitly and separate that from code safety.

## Merge Lanes

Use one of these three lanes after the review:

### 1. `merge_now`

Use only when:
- current head SHA is green
- no blocker findings remain
- any residual risk is low and already documented by the existing contract

### 2. `maintainer_patch_then_merge`

Use when:
- the direction is good
- the findings are bounded and maintainer-fixable
- merging the contributor head directly would still be unsafe

Typical examples:
- backend contract changed without matching caller updates
- auth tightening is directionally right but only one side moved
- runtime/deploy improvement is reasonable but not yet pinned or documented

Execution rule:
- do not merge the unsafe contributor head
- if maintainers can modify the contributor branch, patch that branch directly
- otherwise create a short-lived branch named `temp/pr-<number>-patch`, apply the fix there, and delete it after the issue is resolved
- rerun CI on the updated merge candidate
- then thank the author and explain the conversion map: what was kept, what moved into existing canonical docs/scripts/routes/packages, what was dropped or deferred, and where the accepted usage now lives

### 3. `block`

Use when:
- the change is broad, unclear, or unsafe
- the findings are not bounded enough for a small maintainer patch
- the PR weakens repo governance, trust boundaries, or contributor safety
