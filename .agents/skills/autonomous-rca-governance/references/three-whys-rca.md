# First-Principles 3 Whys, 3 Lenses, and 3x5 Whys RCA Standard

Parent skill: [autonomous-rca-governance](../SKILL.md)
Canonical wiki reference: [First-Principles 3 Whys RCA Standard](https://wiki.hussh.si/wiki/reference/first-principles-three-whys-rca)

Machine classification (`./bin/hushh agents rca`) tells you what failed and whether a check actually ran. This standard governs how engineers and coding agents reason from that evidence to durable root causes without patching symptoms, blaming people, or slowing emergency recovery.

## Tiered RCA Depth

| Trigger | Required Method | Minimum Record |
| --- | --- | --- |
| **P0 / P1 incidents, production regressions, and recurring failures (2+ occurrences)** | **3x5 Whys Multi-Track RCA** | Three evidence-anchored chains (Occurrence, Detection, Systemic), branching causes where multiple systems failed, controllable fix or escalation, and a countermeasure verification window. |
| **Routine single-surface bugs (P2 or isolated regressions)** | **Quick 3-Why Chain** | Three sharp evidence-anchored whys cutting past symptoms to the causal mechanism, smallest durable fix, and focused regression check. |
| **Strategy, architecture, and recurring bottleneck reviews** | **Three Lenses** | Explicit answers to values/goals, causal diagnosis, and unsolved constraints before locking an architecture or roadmap decision. |

## 1. 3x5 Whys Multi-Track RCA (P0/P1 and Recurring Failures)

Run three separate evidence-anchored chains (up to five whys per track; stop once you reach an actionable, controllable mechanism):

1. **Occurrence (Specific Cause):** Why did this failure happen?
   - Trace from the observed failure mode to the exact code path, state transition, configuration, schema, or external contract that broke.
2. **Detection (Why QA and Checks Missed It):** Why did automated checks, alerts, or review not catch it?
   - Identify the missing assertion, blind alert, skipped check, or `check_unevaluable` gap that let the defect pass.
3. **Systemic (Organizational and Harness Cause):** Why did existing processes, contracts, or incentives allow it?
   - Trace why the surrounding harness made this failure easy to introduce or hard to spot (unclear boundary ownership, drifted local vs hosted gates, missing invariant, or incentive mismatch).

## 2. Quick 3-Why Chain (Routine P2 and Isolated Regressions)

Use three concise, evidence-anchored links before editing code:

1. **Why 1 (Symptom to Trigger):** What concrete test, log, trace, or contract check failed, and what immediate condition triggered it?
2. **Why 2 (Trigger to Mechanism):** What underlying state, invariant gap, or contract mismatch produced that condition?
3. **Why 3 (Mechanism to Durable Fix):** What minimal contract change, guard, or test removes the defect class instead of masking the symptom?

## 3. Three Lenses (Strategy, Architecture, and Bottleneck Reviews)

Apply all three lenses before proposing a new subsystem, policy change, or repeated workflow rewrite:

1. **Why do I care?** Name the owner outcome, trust boundary, incentive, or durable goal that actually matters.
2. **Why is this happening?** Diagnose the real causal mechanism from evidence rather than jumping to a pet solution.
3. **Why have we not solved it yet?** Identify the true constraint keeping the problem alive: authority gap, missing visibility, policy constraint, legacy coupling, or competing priorities.

## Evidence Discipline (How to Run It Without Fooling Yourself)

1. **Anchor every link on observable evidence:** Cite logs, failing tests, traces, receipts, live metrics, or commit diffs at every step. Never treat speculation, blame, or character judgment ("someone forgot", "careless mistake") as a root cause.
2. **Do not build causal chains on unevaluable checks:** Check `unevaluable_checks` first. A crashed or skipped verifier (`check_unevaluable`) proves nothing about the target system; repair the verifier or note the unverified gap before diagnosing domain drift.
3. **Branch when multiple causes contribute:** Complex failures rarely follow one straight line. Whenever two independent systems, assumptions, or gates fail together, split the chain into explicit parallel branches and address each contributing path.
4. **Pick a controllable fix (or pair external causes with local guardrails):** Prefer countermeasures directly inside our control. When a root cause sits outside direct control (third-party outage, vendor platform limit, external API drift), pair an explicit escalation path with a local guardrail, fallback, circuit breaker, or detection contract.
5. **Verify the countermeasure after a set window:** Record an explicit verification window (for example, 7 days, 14 days, or 2 release trains) and check at the close of that window whether recurrence actually stopped. If the failure recurs inside or after the window, reopen the Detection and Systemic tracks instead of repeating the prior patch.

## Concise RCA Record Template

Include this compact block in the PR description, incident summary, or owning EPIC update for P0/P1 and recurring-failure fixes:

```markdown
### RCA Summary (<3x5 Whys | Quick 3-Why | Three Lenses>)
- **Trigger & Severity:** <P0/P1/P2, production regression, or recurrence count>
- **Evidence Anchors:** <logs, test output, trace ID, receipt, or commit SHA>
- **Occurrence:** <Why 1 -> Why 2 -> ... (branch if multi-cause)>
- **Detection (P0/P1 or 2+):** <Why checks, alerts, or review missed it>
- **Systemic (P0/P1 or 2+):** <Why process, contract, or harness allowed it>
- **Controllable Fix / Guardrail:** <code/contract fix; add local guardrail + escalation if root cause is external>
- **Verification Window:** <owner + check date or release-train count to confirm zero recurrence>
```

## Enforcement Policy (Advisory Sentinel Only)

- **Advisory PR Sentinel review:** Internal Sentinel PR reviews verify that P0/P1 incidents, production regressions, and recurring-failure (2+ occurrences) fixes cite a concise 3 Whys or 3x5 Whys RCA with observable evidence anchors and a countermeasure verification window.
- **Zero blocking hotfix CI gate:** Never add a blocking CI check or PR-body parser gate that slows emergency hotfixes or incident mitigation. Restore service safety first; if an urgent hotfix ships under incident pressure, complete the full 3x5 Whys record and verification window in the post-incident closeout or owning EPIC immediately afterward.
