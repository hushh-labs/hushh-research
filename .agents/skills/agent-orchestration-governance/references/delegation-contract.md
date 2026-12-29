# Delegation Contract

Use this reference when changing repo-scoped custom agents or the orchestration rules that govern them.

The shared truth-first reasoning contract lives at `.agents/skills/skill-authoring/references/truth-first-operating-kernel.md`. Delegation uses that kernel for claim labels, evidence order, domain probes, and child handoff shape.

Product-agent delegation (One delegating to Kai/Nav/KYC/email/location specialists at runtime) is governed by the Project-Wide Agent Architecture Doctrine in `.agents/instructions.md` (loaded by `AGENTS.md`). `One` chat executes exclusively inside the owner's Private Pod (`Private Sandbox` or `Deploy to Your Own Cloud`) with owner-isolated encrypted recovery and explicit recall, while any control-plane or stateless task endpoint supplies context strictly from owner-scoped turn state, A2A task payloads, and scoped encrypted exports. Delegation wraps the existing dispatch contract without breaking it. The doctrine specifies ADK modes within a runtime, official A2A Tasks across process or deployment boundaries, MCP for consented tools and resources, subsystem-owned shared state behind replaceable seams, and one routing authority per surface. This file governs ENGINEERING delegation lanes (coding-agent subagents); do not conflate them with product agents.

## Baseline policy

1. Skills remain the primary knowledge and process system.
2. Workflow packs remain the primary deterministic routing and delivery system.
3. Repo-scoped custom agents are a thin execution layer for bounded role specialization and explicit parallelism.
4. Subagent use is explicit at the repo-policy level. Do not add unbounded fan-out, but repo workflows inherit a global read-only evidence-lane policy so the parent does not need to ask again for obvious specialist review.
5. The sweet spot is a small fleet of broad evidence lanes. Do not create one agent per skill; add an agent only when a recurring high-risk family crosses multiple skills and cannot be reliably covered by the current baseline.
6. Premise verification happens before delegation and before synthesis. Agents exist to gather evidence against concrete claims, not to reinforce the prompt's assumption.
7. Coordinate disjoint claims across hosts. On verified handoff, refill free slots immediately with authorized verification, adversarial review or implementation. Apply the [shared host gate](../../../instructions.md#project-wide-local-resource-and-process-lifecycle-gate) separately to local tests and builds.

## Shared Root Inheritance

Every parent session and child agent inherits both the Principal Craft Kernel
and Bacterial Software Architecture Gate in `.agents/instructions.md` (loaded by `AGENTS.md`).

Rules:

1. Specialist persona adds taste and evidence focus; it never overrides correctness, security, authority boundaries, branch discipline, or truth-first verification.
2. Custom-agent Markdown files should contain a short root-contract inheritance hook plus role-specific priorities, not duplicated doctrine.
3. Child agents must apply the same optimization order as the parent: correctness, security, reliability, maintainability, scalability, simplicity, performance, then speed.
4. A child handoff should read like a specialist owner reviewed the surface: precise claim, current repo truth, failure modes, smallest safe boundary, validations, and unresolved risk.
5. If craft and speed conflict, the child reports the safer route and the parent decides.

## Premise Verification Before Delegation

Before routing to an agent lane, the parent must extract the important claims in the prompt and classify them against repo evidence when feasible:

1. `already_exists`
2. `partially_exists`
3. `missing`
4. `future_state_only`
5. `wrong_direction`
6. `needs_verification`

Use specialist agents to inspect claims when the surface is high-risk or cross-domain, but keep the final classification with the parent or `governor`.

Delegated prompts must request the 12-field evidence structure defined in [Required child handoff shape](#required-child-handoff-shape) below. Do not ask a child agent only "is this okay?" or "summarize this." That creates agreeable but weak evidence.

## Subagent suitability checkpoint

Before using subagents, make the decision explicit. The checkpoint is required for large PR batches, cross-domain RCA, release/deploy validation, security-sensitive reviews, or any task where independent evidence lanes can materially improve accuracy.

When the lane is not obvious, run:

```bash
python3 .agents/skills/agent-orchestration-governance/scripts/delegation_router.py --workflow <workflow-id> --phase start --prompt "<user request>" --paths "<comma-separated paths>" --text
```

The threshold is intentionally low once the parent has classified the work as non-trivial. A concrete prompt or path match to any specialist lane is enough to recommend a read-only evidence lane, even when the workflow id is not known. Keep trivial one-command tasks local by not invoking the router unless the task meaningfully benefits from independent evidence.

Use subagents when all of these are true:

1. The repo-global read-only evidence policy applies, the active workflow has an approved delegation step, or the user explicitly requested delegation.
2. The work can be split into independent lanes that do not need the next parent action immediately.
3. Each lane has a concrete evidence target, such as backend contract, frontend caller, CI/deploy, security/consent, tests, or docs.
4. The parent session can continue useful non-overlapping work while children inspect evidence.
5. Final authority stays with the parent session or `governor`; child agents only return evidence and judgments.

Keep the work local when any of these are true:

1. The task is a small single-surface change or review.
2. The next parent action is blocked on the result, making delegation slower than direct inspection.
3. The task requires branch switching, merging, approval, deployment, or credential handling.
4. The work is tightly coupled enough that parallel agents would duplicate effort or create inconsistent assumptions.
5. The request is information-only, single-lane, and does not materially benefit from an independent read-only evidence pass.

When the checkpoint chooses not to delegate, record the reason briefly in the parent response or working report for high-stakes workflows.

## Mid-Execution Recheck

Run a second delegation checkpoint during execution when new evidence reveals a different authority lane than the prompt implied. Examples:

1. A frontend-looking PR touches vault, consent, auth, or PKM trust boundaries.
2. A backend-looking PR includes DB migrations, generated contracts, or deploy/runtime config.
3. A green PR is found to duplicate an existing runtime surface.
4. A route or UI change is not reachable from the current app shell.
5. A voice, typed-search, or action change bypasses generated gateway contracts.
6. A review, merge queue, DCO, or environment signal changes after the initial plan.

Use `--phase mid` with the router and record whether the parent spawned a new read-only evidence lane or kept the work local.

## Split work into chunks

The orchestrator on any host does this before a task with more than one part starts. Small, single-part work stays local.

1. **Find the chunks.** A good chunk has one result, files no other chunk edits, a check that proves it alone, and no need for another unfinished chunk. It is larger than the cost of briefing and reviewing it. Split by owner and result, never by line count or to use every slot.
2. **Merge what is not independent.** Two chunks that edit the same file, generated output, contract or migration are one chunk, or run one after the other in a stated order. A phone, browser, build or test lock is also shared: give it one owner and plan the turns.
3. **Write a card for each chunk:** result, owner, the only files it may edit, what it must leave alone, what it waits for, the check that proves it, and what to hand back. If a short card cannot explain the chunk, it is not independent yet.
4. **Start every ready chunk together** within verified capacity, on whichever host has room. Queue the rest behind the chunk they wait for. Keep the slowest dependent chain moving first.
5. **Workers may write by default inside their card.** A worker edits only its listed files, in an isolated copy, and hands back a tested patch or local commit with its numbers and what is still unproven. It never pushes, opens or merges a pull request, deploys, or widens its own card. A cause found outside the card goes back to the orchestrator in one line. Named specialists in `.agents/subagents` stay read-only.
6. **Read sensitive chunks twice.** Sign-in, vault, consent, encryption, money, account deletion, data access and migrations need a second read by someone who did not write the patch, before the orchestrator joins it.
7. **Join in one place.** The main orchestrator reviews each patch, adds them one at a time in dependency order and runs the combined check. A passing chunk does not prove the whole.
8. **Learn from each wave.** Note which chunks clashed, waited or were redone, and the time saved against the slowest chain. Change this section only when the same cause happens twice, through a reviewed pull request that removes or replaces a rule where it can.

With several hosts, the main orchestrator keeps one list of chunks, owners and files. Work not on the list is not assigned.

## Asynchronous work

1. Record the owner, goal, dependencies, isolated worktree, exact file set, focused verification and next UTC checkpoint in the [parallel change record](../../repo-operations/references/parallel-checkpoints.md). Keep specialists read-only. A worker edits only the files on its [chunk card](#split-work-into-chunks). Include parent edits and generated outputs. Serialize overlapping work under one owner.
2. Launch ready independent lanes together within verified capacity. Continue separate parent work immediately. Queue dependent or excess work and wait only when the next step requires it. Reuse an eligible idle session before spawning. Supply one `--child-state` per retained session to see idle candidates separately from new slots. Verify its prior handoff first.
3. At least every ten minutes and on blockers or handoff, report progress, checks, changed paths, blockers and next step. On a missed checkpoint, inspect live state and ask once for a compact update. A slow check with fresh progress can continue. If stalled, redirect or stop only the owned lane through supported controls. Keep working elsewhere.
4. Before reassignment, verify the writer stopped, preserve and review partial changes, reconcile owned processes and temporary resources, then transfer ownership explicitly. Retain unresolved paths and count unclosed sessions. Record cleanup failures, retry safe cleanup and report outstanding ownership. Silence or a stop request cannot release a slot. Apply the close freeze circuit breaker below on management failure.

### Local checkpoint roster

Instead of counts or child states, run `subagent_budget.py --host-slots 3 --roster tmp/roster.json --requested-lanes 0 --json` with an ignored, uncommitted local file. Include each retained child exactly once and list only its exact repository-relative file claims. Supply parent and proposed files separately with `--write-path`. Example input is `[{"owner":"map","state":"running","checkpoint":"2026-12-15T23:52:00Z","paths":["AGENTS.md"]},{"owner":"peer","state":"idle","paths":[]}]`.

Use `running`, `idle`, `stalled`, `cleanup-failed` or `unclosed`. Record the last actual UTC check-in for running owners. At ten minutes, `overdue_owners` names workers to follow up with. Recheck on each invocation. A missed check-in releases neither paths nor capacity. Resolve invalid input and conflicting claims before dispatch.

## Bounded defaults

1. Keep `agents.max_threads = 6` unless a later review proves a different cap is necessary.
2. Keep `agents.max_depth = 6` and `agents.max_warm_specialists = 2` governed by N-level lexicographic monotonic 2D lattice decay (`Carbon: medium, high` -> `Neon: medium, high, xhigh` -> `Hydrogen: low, medium, high`): at every hop `Model(child) <= Model(parent)` with thinking strictly within each model's supported window, cross-tier model step-downs (`Model(child) < Model(parent)`, including `Carbon(high) -> Neon(xhigh)`) satisfy strict capability decay across any supported child thinking tier, same-tier sub-orchestration hops obey `Thinking(child) <= Thinking(parent)` at `L1` and strict `Thinking(child) < Thinking(parent)` at `depth >= 2`, and `Hydrogen` (`low/medium/high`) serves strictly as a fast read-only terminal leaf without subagent spawn rights. Keep warm reusable domain specialists (`Carbon` / `Neon`, capped at `<= 2` retained idle sessions) on a byte-stable system-prompt prefix (sending wave updates as append-only tail messages via `send_message` or resume so prefix cache stays hot), sequentially close one-shot terminal leaves immediately after verified handoff, drain warm specialists at wave completion so child sessions and branched/shared workspaces never accumulate in memory or disk, and never spawn duplicate `node_modules`, `.venv`, or `.next` trees per subagent.
3. The effective-spawn budget is the lesser of verified host slots and the repository cap, less reserved slots and all open children, floored at zero. Always reserve one thread for parent synthesis and recovery. Three total slots leave room for two children at most.
4. Run `subagent_budget.py --host-slots 3 --open-agents 0 --requested-lanes 2 --max-new-lanes 2` with actual counts before dispatch. The fallback of two read-only evidence lanes is an estimate. Without verified capacity, continue locally. Replace `--open-agents` with one `--child-state` per retained child to account for stalled or unresolved cleanup. Count each child once.
5. For authorized edits pass `--write-path` once per assigned repository-relative file per owner across existing and proposed work. Resolve duplicate claims before dispatch. Recheck dependencies and shared outputs separately. At handoff verify owned workers, descendants and temporary resources, then close sessions through supported controls. If unavailable, report it and never claim a thread or its memory was released.
6. close stale child threads sequentially; do not bulk-close or bulk-wait when the host is already near the cap.
7. Ask children for compact handoffs. If a wait result is too large or truncated, ask that child for a bounded summary instead of waiting again.
8. Apply the close freeze circuit breaker: if a `close_agent` call hangs, freezes, or is interrupted in the current turn, stop all further close/spawn attempts, treat open child state as saturated, continue locally, and report the host-management gap.
9. Keep wave-1 repo-scoped custom agents read-only.
10. Use high reasoning as the minimum for repo-scoped specialist agents. Use extra-high reasoning for governor synthesis, reviewer regression review, security/consent/vault audits, and voice/action-runtime audits.
11. Leave edits to the parent session or a worker with a [chunk card](#split-work-into-chunks).

## Pre-Authorized Evidence Lanes

All repo workflows are approved to spawn read-only evidence agents automatically when the suitability checkpoint passes. Workflow-specific `delegation_policy` entries may tighten lane names or opt a workflow into more explicit reporting, but absence of that field means the workflow inherits the repo-global router policy.

Use the existing workflow's `delegation_policy` and shared router for lane selection.
Existing PR/release, runtime, security, product and mobile owners supply the lanes;
never maintain a second task-to-lane map.

Automatic here means the parent may spawn the lane without asking the user again. It does not mean child agents can approve, merge, deploy, push, or mutate branches.

PR governance has one narrow workflow-local writer-lane exception for pre-approved train execution. It is separate from repo-scoped custom agents: evidence lanes stay read-only, while the exception may only edit/post standardized maintainer records, request changes, close superseded PRs, acknowledge harvest, or enqueue exact-head queue candidates under the PR train SOP gates. Branch switching, code patches, commits, pushes, deploys, secrets, product-policy changes, and final merge policy stay with the parent/governor.

If a routed lane is unavailable, record the host gap and use the nearest read-only lane or continue locally.
Founder wiki evidence lanes use the Founder Wiki North-Star Probe and are read-only by default. They may use product/architecture/non-negotiable pages for north-star alignment, but private wiki evidence must stay local-only and public GitHub comments must not cite private wiki pages. When repo truth and wiki canon disagree, classify the gap as `current_state_vs_north_star_drift`.

## Skill Activation Detection

Use these sources to detect how a skill can activate agents or subagents:

1. `skill.json`: role, owner family, task types, reads, checks, and handoff targets.
2. `.agents/workflows/*/workflow.json`: `owner_skill`, `default_spoke`, `task_type`, and explicit `delegation_policy` lanes.
3. `.agents/subagents/*.md`: the skill block that says which skills each read-only agent can support.
4. `delegation_router.py`: repo-global prompt/path lane matches for workflows without explicit delegation policy.
5. `skill_fleet_audit.py`: compact fleet table that reports each skill as `owner <skill-id>` or `spoke <skill-id>` with agents, workflows, and detection mechanisms.

Report owner skills as owner lanes in operator-facing output, and keep the manifest role as `owner`.

## Authority rules

1. Only `governor` produces final merge, deploy, or plan recommendations inside delegated workflows.
2. Child agents produce evidence and judgments, not final authority.
3. Child agents must not self-authorize integration, release, or governance changes.
4. Do not use repo-scoped custom agents as a second skill system; route domain behavior back to existing repo skills.

## Self-maintenance model

1. Self-maintaining means policy drift is detected automatically through local validation and the existing `Governance` CI lane.
2. Self-maintaining does not mean autonomous rewrite, bot PRs, or scheduled mutation in wave 1.
3. Any expansion of the curated wave-1 baseline should require an intentional validator update.
4. Run the fleet audit after agent, skill, or workflow changes:

```bash
python3 .agents/skills/agent-orchestration-governance/scripts/agent_fleet_audit.py --text
```

`update_required` means the fleet violates a hard governance rule. `review_recommended` means a human should consider whether an uncovered skill family or recurring miss deserves a new agent, a skill update, or no change.

## Required child handoff shape

Every delegated result should include:

1. `claim_inspected`
2. `classification`
3. `evidence_checked`
4. `current_repo_truth`
5. `real_gap`
6. `suggested_boundary`
7. `risk_if_prompt_is_accepted_blindly`
8. `scope_covered`
9. `inspected_surfaces`
10. `assumptions`
11. `validations_run`
12. `unresolved_risks`

## Current repo-scoped custom-agent baseline

1. `governor`: final synthesis and delegation authority.
2. `reviewer`: correctness, regression, and test-risk review.
3. `repo_operator`: CI/CD, deployment, and environment interpretation.
4. `rca_investigator`: failure classification and blast-radius analysis.
5. `frontend_architect`: frontend structure and design-system judgment.
6. `backend_architect`: backend contract and runtime-boundary judgment.
7. `data_model_architect`: data model, migration, schema contract, UAT parity, and local-first/cloud projection authority review.
8. `product_docs_architect`: durable docs, founder language, One/Kai/Nav ontology, and current-vs-future wording review.
9. `analytics_observability_architect`: analytics event contracts, telemetry topology, dashboard proof, and governed smoke review.
10. `mobile_native_architect`: iOS/Android parity, Capacitor bridge safety, and native release-readiness review.
11. `security_consent_auditor`: IAM, consent, vault, and PKM trust-boundary review.
12. `voice_systems_architect`: One Voice and Kai compatibility runtime contract review.
13. `local_model_judge`: grades on-device small-model output via the review-queue handoff. Wave-2 addition with its own lane on purpose: the Puppy One judging contract requires that the judge is never the answerer, so no agent that produces on-device output may also grade it, and no existing agent could absorb the role without collapsing that separation.

14. `ai_platform_engineer`: governed model, ADK and inference integration review.
15. `chief_systems_architect`: cross-system architecture and invariant synthesis.
16. `cloud_platform_engineer`: cloud capability, custody and resource lifecycle review.
17. `documentation_architect`: documentation structure, ownership and freshness review.
18. `site_reliability_engineer`: runtime reliability, recovery and operating evidence.
19. `validation_simulation_engineer`: bounded qualification and failure simulation review.

The verified 19-lane catalog is separate from execution capacity: keep 8-19 definitions, six threads (`max_threads = 6`), and monotonic lattice ceiling six (`max_depth = 6`). Catalog changes require the fleet audit and a recurring need; its `MAX_AGENT_COUNT` enforces the definition bound.

## One portable framework

Read root `AGENTS.md`, then the canonical sources under `.agents`. The Markdown files
under `.agents/subagents` are the authored fleet. Do not create vendor directories,
per-host adapters, startup hooks or generated Markdown copies of those lanes.

1. Select a canonical lane and read its role, authority and skill references directly.
2. Use active host controls; repo files do not register tools on hosts that do not
   load them. Check state: `send_message` reaches running agents; use supported
   follow-up or resume for idle or completed agents, then verify they are running.
3. Keep named lanes read-only. Workers with a [chunk card](#split-work-into-chunks) return patches to the parent; select child model and thinking coordinates monotonically (`Carbon -> Neon -> Hydrogen`, defaulting domain workers to `Neon` and straightforward read-only leaf probes to `Hydrogen` when orchestrating from `Carbon`).

Verify child terminal state, cleanup and supported closure before reclaiming capacity;
if closure is unavailable, report it. Preserve the close freeze circuit breaker.
