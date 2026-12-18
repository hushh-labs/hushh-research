# One and specialists

[Modules](README.md) · [Architecture](../README.md) · [Documentation](../../README.md)

**Live architecture · Explanation and reference**
Deployment and feature availability vary by environment. Use the [release map](../../operations/releases/release-control-and-versioning.md#track-a-change-from-a-worktree-to-production) for a specific build.

One should be able to tell its owner what it tried, what actually happened and what still needs approval. Closing a tab, waking a scheduled task or asking a specialist for help must preserve that distinction.

Consider a request to find a statement for an adviser. Reading the statement, preparing a response, releasing that version to that person and confirming delivery are four different decisions. A read permission covers only the first.

## Visual Map

```mermaid
flowchart TB
  subgraph Device["Owner device"]
    ui["Web, iOS or Android<br/>Chat, voice and review"]
    replica["Encrypted local views"]
    ui -->|Passive reads| replica
  end
  subgraph Control["Control plane"]
    gate["Identity, consent and placement"]
  end
  subgraph Private["Private Pod · Confidential Sandbox or owner cloud"]
    admit["Check owner, grant and active session"]
    wake["Approved schedule and execution lease"]
    one["One · Google ADK"]
    memory["Authorized memory and Core Files"]
    work["Specialists, connectors and browser"]
    journal["Protected history and task receipts"]
    wake --> admit
    admit --> one
    one -->|Scoped reads| memory
    one -->|Bounded work| work
    work -->|Result or uncertainty| journal
    journal -->|Recover known outcome| one
  end
  subgraph Outside["External systems"]
    provider["Provider or named recipient"]
  end
  ui -->|Resolve placement| gate
  gate -->|Route and authority| admit
  ui -->|Owner request or decision| admit
  work -->|Authorized operation| provider
  provider -->|Response| work
  one -->|Progress, review or result| ui
```

The arrows show who makes each decision. Network relays can carry the connection. They cannot grant a tool permission or run a replacement chat. The control plane handles identity, consent and placement. The owner's Private Pod executes chat.

## Where work runs

| Situation | What the owner should see |
| --- | --- |
| Opening history | A local view where available. Opening a pane should not start a model or mutate a grant. Locking the vault removes protected views. |
| Asking One | Eligible owners use Confidential Sandbox by default. Honor an existing owner-cloud choice. If placement is uncertain, show recovery and keep the request private. |
| Using a linked account | Distinguish connected, authorized, readable, empty and temporarily unavailable. A failed read cannot establish that permission is missing. |
| Switching tabs or devices | Attach to the existing run when available. After worker loss, recover the last supported outcome or explain what is unknown. |
| Working in the background | An approved schedule has its own authority and deadline. Leaving a chat open does not create one. |
| Receiving a result | A draft needs review. A confirmed write needs evidence. An uncertain write needs reconciliation before another attempt. |

## One request across two conversations

The same owner can have two conversations in one pod. Two reads can finish before either card renders. Each live card must resolve to the right conversation exactly once, even if a tool omits or repeats its call identifier. A saved transcript must remain safe after the temporary card expires.

The sequence below describes the review contract for a consequential action. A private read can finish earlier. Each stage can refuse a request.

```mermaid
sequenceDiagram
  participant D as Device
  participant C as Control
  participant P as Private Pod
  participant S as Source
  D->>C: Resolve identity and placement
  C-->>D: Route or refusal
  D->>P: Ask with current authority
  P->>P: Check custody and read authorized context
  P->>S: Scoped read
  S-->>P: Evidence or failure
  alt Missing authority or unavailable source
    P-->>D: Specific next step
  else Ready for review
    P-->>D: Exact version, action and recipient
    D->>P: Approve or decline
    P->>P: Check decision, current grant and execution ownership
    alt Still authorized
      P->>S: Dispatch approved operation
      S-->>P: Receipt or uncertain outcome
      P->>P: Record outcome in protected storage
      P-->>D: Show what can be proved
    else Declined, stale or revoked
      P-->>D: No dispatch
    end
  end
```

A provider can accept an operation just before a connection breaks. An approval proves intent. Only evidence from the operation can establish its effect. Confirm delivery separately when the provider distinguishes acceptance from delivery.

## Recovery decisions

This diagram guides review of existing task records. Individual tools use their own states. A viewer disconnect is independent of these transitions.

```mermaid
stateDiagram-v2
  [*] --> Admitted
  Admitted --> Working
  Working --> Completed: Verified read
  Working --> Review: Needs owner decision
  Review --> Working: Approved and revalidated
  Review --> Stopped: Declined
  Working --> Stopped: Cancellation confirmed before effect
  Working --> Dispatched: Authorized write
  Dispatched --> Completed: Receipt verified
  Dispatched --> Uncertain: Result missing or stop races dispatch
  Uncertain --> Completed: Existing effect verified
  Uncertain --> Review: Outcome unresolved
  Completed --> [*]
  Stopped --> [*]
```

Review of an uncertain result means investigating the previous attempt. A new approval alone cannot justify repeating it.

## Private execution

For an active request, the owner can authorize a browser or terminal in an admitted, isolated session. Background preparation restricts tools that can send, delete, share, pay or write protected data. A scheduled Goal uses its own protected access, so it can run without a browser session. Check which kinds of work are enabled on the deployed build.

## For coding agents

### Choose the state owner

| Boundary | Source of truth and failure rule |
| --- | --- |
| Placement and authority | [Owner placement](../../../consent-protocol/hushh_mcp/services/owner_placement_guard.py) and [pod admission](../../../consent-protocol/api/routes/one/pod_agent_chat.py) own entry. Fail closed on conflicting owner, stale authority or unresolved placement. Discovery must leave a revoked grant revoked. |
| Conversation and stream | [Turn context](../../../consent-protocol/hushh_mcp/one_adk/pod_agui_context.py) binds the owner. [Transport](../../../consent-protocol/hushh_mcp/one_adk/pod_chat_transport.py) fans out bounded frames in one process. An attached viewer is a subscriber. Its disappearance cannot prove cancellation or durable completion. |
| Invocation and tools | [ADK application](../../../consent-protocol/hushh_mcp/one_adk/chat_adk_app.py) and [One hierarchy](../one/one-agent-hierarchy.md) own execution. Resume the original invocation only with appropriate saved state and current authority. A specialist receives no additional authority. |
| Memory and improvement | [Core Files](../../../consent-protocol/hushh_mcp/one_adk/core_files_tools.py) and [memory review](../../../consent-protocol/hushh_mcp/one_adk/memory_review.py) are separate from the transcript. Load permitted current facts on a fresh turn or wake. Invalidate edits. Require precise targets for deletion. Test a similar but unrelated fact as a negative control. |
| External data and tools | [External read boundary](../../../consent-protocol/hushh_mcp/one_adk/external_read_boundary.py) treats returned content as data. Preserve the review gate and background tool quarantine. Use a scoped connector for provider differences. Keep consent, recovery and rendering rules shared. |
| Live output | [Native output](../../../consent-protocol/hushh_mcp/one_adk/native_chat_output.py) projects typed results to catalog-validated Morphy-One cards. Keep temporary private values out of durable output. A provider call ID alone cannot isolate concurrent reads. |
| Browser | [Dispatch journal](../../../consent-protocol/hushh_mcp/services/pod_browser/dispatch_journal.py) and [recovery](../../../consent-protocol/hushh_mcp/services/pod_browser/task_recovery.py) preserve operation identity. Changing the visible tab is separate from submitting a navigation. Check increasing revisions and uncertain actions across interruption. |
| Approved schedule | [Runtime](../../../consent-protocol/hushh_mcp/services/pod_scheduled_runtime.py), [lease](../../../consent-protocol/hushh_mcp/services/pod_scheduled_lease.py) and [journal](../../../consent-protocol/hushh_mcp/services/pod_scheduled_journal.py) distinguish an occurrence from a worker claim. Recheck authority after wake. A previous worker cannot settle the replacement's claim. |
| Exchange | [Sharing](sharing.md) separates source access, preparation, owner consent and release. Recheck the recipient, version and current permission at dispatch. Keep release and recipient delivery evidence distinct. |

### Verify a chat operation

The [chat playbook](../../../consent-protocol/hushh_mcp/agents/one/skills/chat-management/SKILL.md) describes what One may offer. Check the following boundaries before claiming completion.

| Operation | Evidence |
| --- | --- |
| Identify a thread | Resolve the exact ID and encrypted role. A secondary chat named One stays secondary. Missing or conflicting roles block changes. |
| Open or create | Wait for owner confirmation. Verify the selected history before reporting a switch. A new draft acquires a saved title only after its first successful reply. |
| Rename | Use the server receipt once and refresh by ID. Undo sends the matching server title revision once. The server rejects stale revisions, protected chats and other owners. A previous title alone cannot authorize undo. |
| Discover | Search and list use the same visible history as inspection, including inferred titles. A result allows one inspection of a returned chat. It cannot authorize a write. |
| Inspect | A typed pod turn can inspect a different owned chat. Return activity or up to six attributed excerpts. Exclude consent-linked turns. Treat excerpts as data and block follow-up actions. Inactivity alone proves no outcome. |
| Delegate | Inspection grants no authority to send. On an enabled Pod, review the target, instructions and scope in Chat tasks. Confirm one isolated child with at most six excerpts. It can answer or suggest a note or personal task. Each write requires a separate owner review and persisted readback. A dispatch is pending until a verified result arrives. |

For Goals, compare a cold rebuild with a verified checkpoint plus the new log records. Count decryptions and test a concurrent clear, a delayed older save and an owner change. Check that a warm save validates the current policy. For sandbox startup, match the activation receipt to the assigned owner, lease and key before caching a route. Measure admission, first visible reply and first durable write separately.

### Verify startup and reply progress

- The app can be opening before a pod exists. Show the app title first. In Chat, distinguish a pending connection check from a reported wake or provisioning step. Keep the composer available. A fast check should finish inside the existing 200 ms reveal window without flashing a label.
- Measure `hushh:wake:{mount|foreground|interaction}:verdict` for a completed physical probe. Coalesced callers share the measurement. This browser-local duration ends at the wake reply. Measure the first usable response separately. Report errors and missing observations alongside successful timings.
- End the text cursor at AG-UI `TEXT_MESSAGE_END` or a settled native message. A later text segment may resume writing. A card without text replaces the pending dots. Preserve actual tool activity, Stop, pending owner review and the terminal receipt gate.
- Exercise [delayed replies and startup](../../../hushh-webapp/e2e/agent-new-chat.layout.spec.ts) with Chromium and WebKit. Verify brief, cold and interrupted returns with the [wake hook](../../../hushh-webapp/lib/feed/__tests__/use-proactive-agent-wake.test.ts). Confirm on hardware before reporting native timing.

### Keep one harness

Keep the cached root stable. The skill menu, progressive playbooks and references describe domain behavior. Current Core Files, capabilities and turn facts belong in the fresh tail. Use the [prompt and skill contract](../one/one-agent-hierarchy.md#four-tier-adk-prompt-skilltoolset-and-morphy-one-a2ui-v10) for the actual layers. These conceptual tiers do not require four model calls.

Text, voice and scheduled work have different adapters and tool allowances. Reuse One's authority and outcome rules. Product agents live in `consent-protocol/hushh_mcp/`. Repository development agents live in `.agents/subagents/`. Keep model choice and [Puppy](puppy.md) availability separate from permission to read or send data.

Scheduled Goals use the [offline custody boundary](https://github.com/hushh-labs/hushh-research/issues/9517) with a sealed data encryption key in pod mode. Keep plaintext out of the hub and off disk. Preserve the distinction between an interactive chat key and a scheduled execution lease.

### Measure before expanding

- Track queue delay, pod acquisition, context assembly, first useful output, tool latency and terminal outcome separately. Report counts, p50 and p95 by warm or cold start, surface and revision. Include refused, timed-out and abandoned requests in the denominator.
- For a steady workload, estimate concurrent work as admitted starts per second times mean occupied seconds. Account for interactive turns, scheduled wakes and browser sessions separately. Measure overlap before adding totals. Include memory, open streams and provider quotas.
- Exercise slow subscribers, bursts of scheduled jobs, a saturated provider and a pod restart while interactive work continues. Report queue age, rejection rate, resource use, recovery time and duplicate effects. Inspect fairness across owners. A buffer limit alone gives no throughput guarantee.
- Record only approved, content-free diagnostics. Keep prompts, memory, recipient details, credentials, documents and raw tool results out of metrics. Separate deployment provenance from user outcomes.

### Tune the harness from traces

Harness changes (the kernel, skills, tool descriptions and tool scoping) are tuned against full traces, not scores alone, and released only after a held-out check.

1. Run the [tool-surface eval](../../../consent-protocol/scripts/eval_one_tool_surface.py) on the tuning set (`--split tuning`, 30 prompts). Each live run writes a private run directory outside the repository, by default `~/.local/share/hushh-harness-evals/runs/<run_id>/`. It holds `manifest.json` (commit, model, harness hash, case set hash, account kind), one file per case and repetition with the full request, every model step, tool calls with capped results, latency and token usage, and `scores.json`.
2. Proposers, including parallel subagents, read tuning run directories only. Each proposal becomes a new candidate run on the tuning set.
3. Compare candidates with the [Pareto comparator](../../../consent-protocol/scripts/compare_harness_runs.py): accuracy against mean prompt tokens per turn, optionally p50 first-token time. Keep only candidates that are not dominated.
4. Before release, run the surviving candidate once on the held-out set (`--split heldout`, 40 prompts from QA findings). That file and its runs under `heldout/runs/` are release-gate only. The tuning split refuses to load it, and no proposer reads it or its traces. Editing a held-out case resets its baseline.

Runs from the founder's own signed-in account are marked `--account-kind founder`, stay in `0700` directories on the local machine and are never uploaded. Credentials and OAuth tokens are redacted before anything is written. The [trace tests](../../../consent-protocol/tests/scripts/test_one_harness_eval_traces.py) cover the schema, redaction, the held-out guard and dominance.

### Engineering status and KPIs

For each affected journey, explain what the owner asked for, what the system promised, which component owns that fact and what failed. Classify the cause as reproduced, narrowed or unknown. Give the smallest correction, its negative control, the remaining uncertainty and the next acceptance check. A rendered reply, a successful request, an approved action and a durable result are different observations.

| Question | Measurement and evidence |
| --- | --- |
| Did One answer the current request? | Count correct answers against eligible requests using a stated rubric. Track unrelated results, mixed intents and stale cards separately. Correlate the owner session, conversation, turn, invocation and tool result. Two nearby timestamps cannot prove a match. |
| Can the owner take the offered action? | Count actionable, authorized controls bound to the intended proposal over replies promising that action. Measure at first display and again after navigation or reload. Distinguish expired or superseded controls from a missing initial review. Never reactivate an old approval to improve coverage. |
| Did the change take effect? | Count unique approved operations with a verified read-back over unique approved operations. Record unknown delivery, duplicate effects and false success claims separately. Check scheduled execution at its due time and browser completion against the requested page state. |
| Does it recover safely? | Measure confirmed recovery without a duplicate over interrupted operations. Split unsent, delivery unknown, admitted, stopped and superseded. Count unauthorized reads, cross-owner results and wrong-target writes individually. Any confirmed occurrence blocks acceptance. |
| Does it feel responsive? | Record input to visible feedback, first useful output and terminal result as separate intervals. Measure dropped frames and unexpected layout shifts on return. Use the [render charter](../../development/mobile/render-performance-charter.md) and repeat on the affected device. A transcript export cannot supply stream or frame timings. |
| How much work did validation cost? | Record the number of unique changes and suites in the local batch, elapsed time, queue time, runner time and invalidated attempts separately. Estimate the next milestone from comparable successful runs. Identify the next blocking dependency and any unmeasured work. |
| What can ship? | Show accepted, partial, failed and unverified journeys against a fixed total. Distinguish tested source, queue position, landed commit, serving web and API revisions, pod image, client build and distribution track. Recompute overlap when the base moves. |

Include the UTC observation window, environment, build, surface, sample size, numerator, denominator and exclusions. Compare like cohorts before and after. Give raw counts for small samples and label missing evidence as unmeasured. Report targets separately from observations. Record overlapping test suites once per run. Count timeouts and abandonment in outcome rates and report the timed subset for latency. A zero denominator gives no rate.

Reproduce once at the owning boundary and keep the smallest regression in its existing suite. Keep incident replays, large fixtures and screenshots in ignored evidence. Before adding a CI job, identify a distinct failure it can catch and measure the additional time. Test compatible changes together on localhost first, with the actual base and queue order. Keep the original failing result separate from any local repair. Recheck affected paths after a base change and use the governed checks for the final head.

For transcript reviews, count visible rows, action promises, matching enabled controls and raw error codes. State whether the capture includes other panels or only the chat. Treat it as an inert snapshot. Reproduce with synthetic turns on localhost, including an interrupted follow-up and a different owner. Keep raw exports, prompt text, record identifiers and credentials out of commits, issues and telemetry. Link only sanitized evidence appropriate to its audience.

### Review a change

1. Identify the owner of the state being changed and the point after which an effect is uncertain. Reuse the existing store or journal. Explain any new persistent state, retention cost and rollback.
2. Reproduce the failure at the narrowest real boundary. Add the normal case and its opposite, then interleave two conversations. Where custody changes, repeat with two synthetic owners and a revoked grant. Prove no cross-read, duplicate effect or late write after loss of authority.
3. Pick the relevant checks below. Keep fixtures synthetic. Confirm the same observable outcome on the affected clients before declaring acceptance. Record requested action, observed result, build identity, limits and remaining risk.
4. When the contract changes, update this page, its owning test and the affected skill or workflow in the same review. Keep incident results and release snapshots in ignored evidence. Use the [release procedure](../../operations/releases/release-control-and-versioning.md) for promotion.

| Change | Starting checks |
| --- | --- |
| Admission, reconnect and Stop | [Placement](../../../consent-protocol/tests/test_pooled_sandbox_cutover.py) and [chat runs](../../../consent-protocol/tests/test_pod_agent_chat_runs.py) |
| Memory or background work | [Core Files](../../../consent-protocol/tests/test_core_files_wiki_memory_harness.py), [reclaim](../../../consent-protocol/tests/test_pod_scheduled_reclaim.py) and [continuation](../../../consent-protocol/tests/test_pod_scheduled_continuation.py) |
| Browser or exchange | [Browser continuation](../../../consent-protocol/tests/test_pod_browser_adk_continuation.py) and [exchange routes](../../../consent-protocol/tests/test_information_exchange_routes.py) |

### Implementation and operation

- [Agent hierarchy](../one/one-agent-hierarchy.md)
- [Agent implementation](../../../consent-protocol/docs/reference/agent-development.md)
- [Interface-to-agent routing](../interface-to-agent-routing.md)
- Track [#9744](https://github.com/hushh-labs/hushh-research/issues/9744) · [#9511](https://github.com/hushh-labs/hushh-research/issues/9511) · [#9517](https://github.com/hushh-labs/hushh-research/issues/9517)

<details>
<summary><strong>Runtime invariants and checks</strong></summary>

- For the 4-tier progressive ADK prompt and A2UI contract, keep `One`'s Tier 0 root kernel immutable for Vertex prefix caching, author domain/connector playbooks in `consent-protocol/hushh_mcp/agents/one/skills/` (`OneSkillToolset`), emit structured surfaces through `morphy_a2ui_toolset.py` (`hussh.ai:morphy-one/v1`), keep live Core Files in the uncached Tier 3 tail, and declare root tools as a core set plus families that join from session state through `load_tools` or prior use (`one_adk/tool_scoping.py`).
- Preserve invocation-local external-read barriers and 6-surface background tool quarantine when adding or modifying specialist tools.
- For offline scheduled Goals, keep `consent-protocol/hushh_mcp/services/pod_wake_coalescer.py` (`scheduled_goal` surface) and `consent-protocol/hushh_mcp/services/pod_scheduled_runtime.py` aligned so scheduled Goals run under DEK-sealed `pod_mode()` custody without Hub or disk plaintext.
- Run affected ADK/orchestration pytest suites and `mypy --config-file pyproject.toml --ignore-missing-imports`.

</details>
