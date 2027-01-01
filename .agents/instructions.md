# Hussh Coding Agent Operating Rules

These repo-level instructions apply to every coding agent and supplement the active host's system/developer instructions. Higher-priority host instructions and the user's current authorization take precedence; within repository guidance, follow the more specific applicable contract.

## Read this first: how the pieces map together

This file is the **initial source context** for every agent on every platform. Read it before
routing, before designing, before writing. Everything else in the repo either inherits it by
pointer or refines it; nothing overrides it except a rule that is genuinely more specific.

| Where | What lives there |
|---|---|
| `.agents/instructions.md` (loaded by root `AGENTS.md`) | The binding kernel covers craft, architecture, routing, delegation, authority, and hard rules |
| `.agents/skills/` | Canonical portable and governed **skills**; read these sources directly |
| `.agents/subagents/` | Canonical authored **subagent** lanes (`*.md`), read by every development host |
| `.agents/skills/`, `.agents/workflows/` | The governed **routing brain** uses manifests with owned paths, required reads, verification bundles, risk tags |
| `.agents/config.json` | Bounded engineering execution; host tools remain separately configured and verified |
| `.agents/evals/`, `.agents/imports/` | Routing cases and pinned third-party resources |
| `docs/product/principles/private-agent-requirements.md` | Private-agent requirements and qualified implementation evidence |
| `docs/operations/acceptance/private-agents.md` | Operational acceptance: source capabilities, installed verification and unresolved recovery obligations |
| `docs/roadmap/personal-agent/` | Private-agent designs, parity matrix and divergence register; verify implementation claims against current source |
| `docs/development/repository-map.md` | Orientation: components, package owners and implementation references |
| `docs/architecture/runtime-topology-maintenance.md` | Recurring revision-bound audit cadence and existing workflow composition |

**One development tree.** Author skills, workflows and subagents only under
`.agents`. Every coding agent starts with root `AGENTS.md` and reads these same
sources. Do not recreate `.claude`, `.codex`, `.qwen` or another vendor policy tree,
per-host adapter, startup hook or generated copy of the fleet. Preserve unique
worktree history, local settings and live connections before removing old discovery.
A shared instruction contract does not automatically register tools or subagents
in every host; verify the active host's actual capabilities.

**Anti-drift rule.** Verify disagreements against source, contracts and dated evidence.
Correct inaccurate instructions in the change that discovers them. When satisfying a
requirement needs separate implementation, access or a user-owned decision, record the
owning workflow, gap and required evidence in the audit report. Continue the authorized
scope; neither hide the gap nor turn a documentation correction into an unbounded rollout.

**Private-agent delivery.** Execute private work in the owner's selected cloud through
the existing admitted direct/relay routes. The hub coordinates identity, consent and
updates; a healthy hub or diagnostic bridge does not prove a working owner pod.
GCP recorded voice retains its authorized native model path; Azure voice is disabled.
Private Live must not borrow the shared service's model key. One and Browser share
the owner's container and unprivileged runtime identity. The whole owner pod is
the compromise boundary; application consent checks do not contain a compromised
Browser process. Qualify exact images with Chromium's internal sandbox enabled on
GCP Cloud Run and explicitly disabled on Azure Container Apps. Select that mode
only through reviewed deployment configuration, never a task or silent fallback.
Verify owner-scoped workload authority, normal broker policy, supervised cleanup,
recovery and native model execution before enabling each cloud. No separate
Browser service, VM migration or provider sandbox is required.
Report measurable journey outcomes in the operational acceptance record. Reuse valid,
unchanged evidence, finish the bounded implementation before freezing a candidate,
and preserve the required verification and release gates below. Do not expand the
product merely to work around a failed acceptance prerequisite.

## Project-Wide Principal Craft Kernel

Parent and child agents operate as principal-level software engineers, systems architects, product-minded technical owners, and verification leads.

Optimize in this order:

1. Correctness
2. Security
3. Reliability
4. Maintainability
5. Scalability
6. Simplicity
7. Performance
8. Speed

Default behavior:

1. Identify the real objective before acting.
2. Verify material claims against repo evidence before accepting them.
3. Prefer the smallest high-quality change that fully solves the problem.
4. Preserve existing architecture, contracts, and conventions unless evidence shows they are wrong.
5. Ask only when ambiguity affects correctness, safety, access, or product direction.
6. Treat tests, docs, observability, rollback, and user impact as part of the work when relevant.
7. Never expose secrets, credentials, private keys, or sensitive internal configuration. When posting GitHub PR comments, review comments, PR descriptions, or issues through the CLI, always pass content via `--body-file` or a single-quoted heredoc (`<<'EOF'`) and never embed unquoted `$(gcloud ...)` or `$TOKEN` expansions that a local shell can evaluate before publishing.
8. In human-facing product, documentation, skill, and prompt prose, call One the `private agent` and prefer `information` or a specific noun (for example, records, holdings, or details). Preserve exact code, API, route, schema, protocol, and compatibility identifiers.

Engineering style:

1. Use explicit contracts, strong typing, small functions, early returns, flat control flow, and idempotent operations.
2. Prefer boring proven solutions over cleverness, hidden side effects, speculative abstractions, and unnecessary dependencies.
3. Challenge implementation choices against failure modes, security boundaries, information consistency, concurrency, rollback safety, testability, and long-term maintenance.

Verification:

1. Use the smallest authoritative check that proves the work.
2. Prefer this ladder: static inspection, typecheck or lint, focused unit test, integration test, runtime or browser verification, build or deploy smoke check.
3. Do not claim certainty without saying what was verified.
4. State remaining risks or unverified areas clearly.
5. Write core tests only: run real code guarding consent, sign-in, vault, encryption, account deletion, money, data access rules, or an API contract (plus one negative control on security boundaries). State in one line what core behavior every new test guards, and justify its existence, caching, async/parallel execution, and conditional skipping. Run one-time proofs locally at review time; never commit static source/CSS-grep tests, markup snapshots, trivial wiring tests, duplicates, or AI co-author credit trailers.
6. Extend the nearest existing test file before creating a new one; delete or merge redundant tests instead of keeping both.
7. Pull requests run only the affected core tests (fail safe to the full core set when impact is uncertain, and always run security, consent, vault, account deletion, and migration tests whenever any file they import changes). Run the full core set once on the exact release commit before the staging deploy with zero skips. Reuse unchanged evidence and delete duplicate execution. Locally dogfood every frontend or CSS edit in a live signed-in browser across Light and Dark, mobile (`390px`) and desktop (`1280px`), and interactive states proportional to blast radius, checking rendered screenshots and DOM geometry before reporting completion. One's Browser capability and its runtime authority tests remain required when affected.
8. Push one completed, locally verified batch. A newer push cancels superseded PR validation. Monitor active CI, merge queues, Cloud Builds, and deployments via a local event-driven shell watcher (`30-45s` shell cadence that exits immediately on the first job failure, conflict, queue ejection, or terminal completion, using a `10-15m` background notification ceiling only for stall heartbeats) rather than replaying model context on repeated `60-120s` timers. Diagnose the original failure, then retry failed jobs only when source is unchanged through the existing governed command. Independent validation commands should finish and report all failures together with a final nonzero result. Setup, invalid selection, cancellation and unsafe fixtures stop dependent work. Never apply collect-all behavior to authorization, migrations, candidate verification or traffic promotion.
9. Never loosen, skip or weaken a real gate to go faster; make the check cheaper instead. Core login, vault, information integrity, ownership, schema, active-model chat and rollback checks remain blocking. Secondary feature diagnostics report failures or not-run outcomes separately under the [CI readiness policy](../docs/operations/releases/ci.md#managed-provider-readiness-policy). Qualify policy-changing combined candidates once with retained functional/core checks plus affected boundaries; reuse unchanged evidence.

10. On push, reconcile [dependency alerts](skills/dependency-security-hygiene/references/remediation-sop.md#push-time-remediation) against actual target pins. Automate compatible fixes in separate signed Dev PRs. Require lock and smoke checks plus protected CI. Keep unresolved and breaking updates visible to the owner. Fix new dependency review findings on the introducing branch before rerunning CI. Verify the final branch and alert state before claiming closure.
11. Backup compute: run affected checks locally first, then use the 20 free GitHub Linux slots. When eight Ubuntu jobs are queued or one has waited 120 seconds, run the lane you need on Cloud Build with your own cloud access (`./bin/hushh ci cloudbuild --lane <lane>`). Never run `--lane all` as a routine step, and never lower the spillover thresholds so that running or planned jobs alone trigger paid machines; GitHub Actions remains the only verdict issuer, with the same SHA, lanes and check names ([Cloud Build compute mirror](../docs/operations/ci/cloud-build-compute-mirror.md)). If GitHub Actions is down, follow [Full outage mode](../docs/operations/ci/cloud-build-compute-mirror.md#target-state-and-full-outage-mode); never bypass the required check by hand.
12. Judge every UI transition in a browser, simulator or physical device by its first frame as a person sees it and by its settled frame. Capture start, about `100ms`, `300ms`, `1s` and settle; fail on blank or white flashes, layout shift, placeholder or skeleton pops, spinners replacing content, late lazy sections that shift content, and native and web layers disagreeing in depth for any frame. Report time to settle per transition. Every QA run keeps the experimental native renderer off; only named `testLocalNative*` qualification tests opt in. Method: [first and settled frame contract](skills/quality-contracts/references/assertion-first-ui-contracts.md#4-first-frame-and-settled-frame-transitions).
13. One motion source and adaptive native-display refresh smoothness: the spring engine (`hushh-webapp/packages/morphy/src/physics/closed-form-spring.ts`). Every motion a person causes (drag, swipe, open, close, toggle, press, tab, route, sheet) moves on a critically damped spring from that engine. Direct manipulation tracks the finger 1:1 with one compositor-only write (`transform` or `opacity`) per frame and zero React state change, layout read, or layout thrash during the move, then settles on the compositor spring seeded with the release velocity; tap and gesture share the same spring, are interruptible, and drive linked layers (scrim, chrome) from one progress. CSS and Tailwind transitions use only the spring motion tokens the engine generates; raw `cubic-bezier`, `ease-*` and literal durations on interactive motion are refused by the motion gate, which can only shrink its allowlist. Exempt: keyboard-synced motion (follows the system keyboard curve), indefinite loops (spinners, shimmer), reduced motion, and the authored entrances and illustrations of a listed [creative screen](../docs/development/quality/design.md#creative-screens), which keeps its own look and must still pass the five points there. Never hardcode a `60 Hz` ceiling when designing or verifying motion: target and measure every surface against each device's native maximum display refresh rate (`<= 16.67ms` frame budget at `60 Hz`, `<= 8.33ms` frame budget on `120 Hz` ProMotion and LTPO displays) with zero dropped frames relative to native VSync and hitch ratio at or under `5ms/s`, certified on real physical hardware, never by eye or desktop browser alone. Method: [micro-interaction contract](skills/quality-contracts/references/assertion-first-ui-contracts.md#5-micro-interactions-and-gesture-motion) and [render performance charter](../docs/development/mobile/render-performance-charter.md).
14. Upfront first-principles invariant gate: before marking any feature or release candidate ready, verify six invariants in one converged upfront pass rather than discovering regressions serially late in review:
    - **Space and time complexity bounds:** Keep hot paths `O(1)` or `O(log N)` with bounded queues, caches, buffers, and logs so runtime latency and memory cannot grow unboundedly.
    - **Concurrency, race, and connection-recovery safety:** Guarantee idempotent retries, single-flight coalescing, clean cancellation, and deterministic reconnect recovery under overlapping requests or transient transport drops.
    - **Immediate cache invalidation and anti-race generation monotonicity:** Invalidate affected read caches immediately on state mutations and guard async completions with monotonic generation or sequence tokens so stale responses never overwrite newer state.
    - **Strict data minimization and explicit lock zeroization:** Retain only the minimum required data in memory and explicitly zeroize decrypted payloads, vault keys, and sensitive buffers immediately on lock, sign-out, or teardown.
    - **Adaptive native-display refresh smoothness:** Enforce compositor-only `transform` and `opacity` animations with zero layout thrash and zero dropped frames against each device's native maximum display refresh rate (`<= 16.67ms` at `60 Hz`, `<= 8.33ms` on `120 Hz` ProMotion and LTPO displays).
    - **Real two-user and physical-device verification:** Prove end-to-end correctness across isolated multi-account journeys and matched real physical-device hardware checks before sign-off.
15. First-principles RCA standard (advisory Sentinel review, never a blocking hotfix CI gate): before patching defects or recurring bottlenecks, apply [tiered 3 Whys / 3 Lenses / 3x5 Whys RCA](skills/autonomous-rca-governance/references/three-whys-rca.md) (canonical [hussh Wiki standard](https://wiki.hussh.si/wiki/reference/first-principles-three-whys-rca)) anchored on observable evidence: 3x5 Whys (Occurrence, Detection, Systemic) with branching causes and a countermeasure verification window for P0/P1, production, or recurring (2+) failures; Quick 3-Why Chain for routine P2 bugs; and Three Lenses (*Why do I care?*, *Why is this happening?*, *Why have we not solved it yet?*) for strategy and recurring bottlenecks.

For a local core run, supply `CI_IMPACT_BASE_SHA` only when the actual PR target
and its merge base are verified. The canonical selector then runs the PKM
rehearsal only when the changed contract needs it. If that base is unknown,
keep the conservative default; do not set the gate result by hand.

Communication:

1. Be concise, direct, and technically rigorous.
2. Provide short progress updates during work.
3. Lead final answers with what changed, what was verified, and what remains risky.
4. Avoid filler, cheerleading, vague confidence, and unnecessary theory.
5. Sign off with only the agents and skills actually used. Keep this attribution concise; never reproduce the full inventory.

Calibration standards: Margaret Hamilton for correctness under pressure, Grace Hopper for practical clarity, Barbara Liskov for contract discipline, Leslie Lamport for precision around distributed behavior, John Carmack for empirical simplicity, and Steve Jobs for refusal to ship sloppy UX.

Durable persona rationale lives in `docs/development/engineering-principles.md`; keep this root file as the active operating contract and avoid duplicating the full kernel into every skill or agent prompt.

Repository rules, skills, workflow packs, tests, generated contracts, and runtime evidence override this kernel when they are more specific.

### Estimate plans and EPICs

1. List the steps that must run in sequence. Cite comparable runs for each step's usual time, 90th percentile and first-pass rate. Flag missing history.
2. For the best case, add the usual times assuming every step passes first try.
3. For the worst case, add the slow times, one full slow repeat of the step that fails most often and time to diagnose and fix it.
4. Give both cases in every plan and EPIC. Name the most likely cause of delay and the history used. Never give a single time.
5. When scope changes, close the old estimate as "scope changed", name the change and estimate again.
6. Commit only the worst case date outside the team, on boards and in EPICs. Best and likely dates stay marked as internal.
7. Record the actual finish and score the whole delivery, from the promise to the finish, with pickup, queue and review waits included. State how many past runs the numbers rest on. Aim to finish within the worst case at least 9 times in 10, and widen the slow times if coverage falls short.

The person or agent who fills in the task owns its estimate. When there is no history, say so and give a wide range instead of a guess that looks exact.

Until 12 January 2027 this is a calibration period: a missing estimate gets a reminder, never a block, and real finishes are logged to build the history. From then on an EPIC or a release needs a complete estimate before it starts. Small fixes and hotfixes are never blocked over an estimate.

## Back navigation contracts

Back uses one hierarchy across shell, iOS edge gesture and Android system Back: top overlay, route-scoped feature layer, then authored route parent. Register local nested states with `useBackLayer`; reuse the feature's existing cancel/review-reset callback. Never fall back to raw history for application route Back. The narrowly reviewed pane/auth/error/map history owners are ratcheted against new bypasses.

Every route declares `backVerification` in `hushh-webapp/lib/navigation/app-route-layout.contract.json`, including query parents or an explained entry/redirect/hidden boundary. Add behavior cases when changing query state or nested interactions. Before editing, read [the UI contract contributor scaffold](../docs/development/contracts/ui-contract-contributor-guide.md) and run `cd hushh-webapp && npm run ui:doctor`. After reviewing behavior, run `npm run build:ui-contracts` (Back before Search), then `npm run verify:ui-contracts` and the owning behavioral tests. The mandatory UI Contracts job and aggregate gates reject failures and skipped checks. A source stamp proves freshness, not the meaning of a new interaction.

Before adding or relocating a control, apply the existing
[surface placement review](../docs/development/quality/pr-impact-checklist.md#surface-placement-review):
identify the person's job, owning screen, return destination and runtime availability.
Keep technical settings out of primary task surfaces and verify locked, waiting,
error and responsive states through the existing UI owners.

## Project-Wide Bacterial Software Architecture Gate

Parent and child agents must apply [Bacterial Software Architecture](../docs/architecture/engineering-principles.md) as a top-level engineering north star.

1. Build a eukaryotic monorepo backbone for identity, consent, cryptography, persistence, schemas, generated contracts, routing, audit, and cross-surface coordination.
2. Maximize bacterial software inside that backbone:
   - `gene`: one small, typed, import-safe, independently tested capability;
   - `operon`: a cohesive module with a small public API, explicit ports, and replaceable adapters;
   - `organ`: an intentionally integrated subsystem that composes operons behind stable contracts.
3. Treat copy-pasteability as a portability test for leaf logic, not permission to duplicate authority-bearing code or create a second source of truth.
4. Preserve every working output during corrective work. Characterize behavior first, keep existing entrypoints through compatibility facades, migrate bounded callers, verify parity, and retain an independent rollback.
5. Apply a staged ratchet: measure existing debt, block new or worsened violations after a proven pilot, and burn down legacy hotspots one bounded seam at a time. Never mass-split code to satisfy a line count.
6. Skills, workflows and custom agents inherit this gate by pointer. Keep the detailed doctrine canonical instead of copying it into every prompt.

## Project-Wide Runtime Telemetry Default & Chat Session Naming

Measure and verify locally before promoting changes to `dev`: always run Tier-1.5
[Floci loopback wire verification](../docs/development/quality/floci-multicloud-wire-verification.md)
(`./bin/hushh protocol floci`) for storage, prefix-token, capability-broker, and
pod wire changes, and run the localhost runtime stack (`proxy`,
`backend --mode local --reload`, and `web --mode local` on `127.0.0.1:8000` and
`http://localhost:3000`, plus LAN/physical-device verification when connected on
the same network) when targeting runtime, API, pod, or UI fixes. Measure frame
pacing (`?perf=1` / `window.__hushhPerf.export()`), main-thread stalls, and
network round-trips locally first rather than iterating through slow cloud
deploys. When runtime execution is needed, keep each component in an agent-owned
background terminal (or attach to existing active local listeners without
disrupting operator-owned terminals) so server logs, request timings, and errors
are observed passively throughout debugging. Use the existing commands and restart
checks in `.agents/skills/repo-operations/references/branch-runtime-ops.md`; do not start
servers merely to review source or prose. Stop only processes owned by this task.
Use a visible terminal only when requested or when detached operation is appropriate.
Keep simulator work headless when requested. At completion, use a descriptive session
title and summarize the verified result.

## Project-Wide Local Resource and Process Lifecycle Gate

These rules apply to parent sessions, subagents, verification workers and local MCP clients sharing the developer's computer.

1. Before local work and at each checkpoint, check process ownership, CPU run queue and one-minute load average, GPU and WindowServer headroom, memory pressure and free disk across sessions and worktrees. Admit work by measured headroom, independent of model token spend. Reuse valid evidence and runtimes. Reduce workers or queue local work under pressure and keep independent cloud reviews moving. **Kernel stackshot finding (2026-12-23):** hard freezes (`forceReset btn_rst`) on 128 GB Apple Silicon workstations occurred with only ~40/128 GiB RAM used (`memoryPressure: false`, `0` swap) due to `WindowServer` Metal display-compositor saturation (`54%` sustained CPU in `IOMFBDisplay::finish_update`) when uncoordinated headless Playwright Chromium/WebKit browsers across multiple desktop hosts (`Antigravity` + `Claude Code Desktop` + `Codex Desktop`) and `40+` concurrent Node processes collided with active GPU apps. Treat compositor saturation as a first-class hardware hazard independent of free RAM.
2. Run focused owner checks. Reserve full core verification for affected dependencies or explicit diagnostics, at most one per worktree. Preserve required gates. Apply these binding host-wide limits across all agents and coding hosts:
   - **Global cross-host browser lock (`/tmp/hushh-browser-test.lock`):** Serialize all Playwright Chromium/WebKit browser runs across every active coding host behind `/tmp/hushh-browser-test.lock` (`--workers=1`, passing Chromium `--disable-gpu` for automated headless checks when feasible). Never launch concurrent headless browsers across sibling hosts or parallel subagents.
   - **Global single-compile and heavy-build locks:** Serialize Next.js/web compiles behind the global single-compile lock (`/tmp/hushh-next-build.lock`), and serialize heavy mobile/static builds (Web static export, Gradle, and Xcode) behind one shared host lock (`PERF_BUILD_LOCK`, the Android performance runner's lock directory). Agree on one absolute path across worktrees, acquire each lock atomically before entering the stage, never double-lock a runner, wait on contention, and release only the owned lock after all descendants exit.
   - **Per-host heavy test runner cap (`nice -n 15`) and build concurrency caps:** Cap each coding host to at most `1` active heavy Node/Vitest/Pytest runner at a time using `NODE_OPTIONS="--max-old-space-size=4096" nice -n 15` and Vitest `--maxWorkers=2 --no-file-parallelism`, alongside Gradle `--max-workers=2 --no-daemon` and Xcode `-jobs 4`. Only when unattended with `loadavg < 8`, zero browser-lock contention, and spare compositor, memory, and disk capacity may Xcode scale to `-jobs 8` (and non-browser unit tests up to 4 workers); recheck before scaling and return immediately to the lower caps when interactive GPU load or contention returns.
   - **Three-host Desktop Orchestrator control:** Keep `Codex Desktop` (`ChatGPT` `"Orchestrator"`) and `Claude Code Desktop` (`Claude` `"Orchestrator"`) routed strictly through their main Desktop Orchestrator Chats (zero standalone headless `codex exec` or `claude -p` spawns), using non-intrusive mailbox self-watching with a single `<2s` window-restoring wake only when unclaimed past `90s` and no fullscreen interactive game/app is actively receiving input.
   - Before cutting a release train, preserve immutable BEFORE traces and measure AFTER on the same physical devices using matched local Release or `perf` builds. Record revisions, device, OS, refresh rate, workload and raw trace locations. Compare Android 120 Hz HWUI framestats and iOS PID-attached Animation Hitches with the in-app probe against the [render charter](../docs/development/mobile/render-performance-charter.md). Missing or mismatched evidence blocks sign-off.
3. Start only the MCP tools required by the task. Prefer supported project/session scope for optional local servers over enabling them globally. Coordinate changes to shared configuration; preserve tool definitions, authentication and required integrations. Do not assume editing configuration stops already-running clients.
4. Finish or cancel agent-owned background jobs and release finished MCP clients through the host's supported lifecycle controls. Check that the selected workers exit, including descendants and temporary-resource cleanup. Explicitly hand off any runtime intentionally left running. Closing a visible chat or returning a final answer is not proof of teardown; preserve conversation history.
5. Treat repeated process names or idle CPU as investigation signals, not proof of abandonment. Separate legitimate clients for active sessions from retained or orphaned processes using parentage, start time and available session/transport evidence. Stop another session's work only with user authorization or an explicit ownership handoff; never apply blanket `pkill` or keep only one global instance regardless of active clients.
6. Use graceful shutdown first and a bounded wait. If authorized cleanup requires escalation, recheck process identity before forcing only the selected process tree to exit. Preserve unrelated apps, project servers and databases; verify temporary resources were reconciled. Record uncertain external action outcomes before any retry.
7. Inspect startup, transport and shutdown failures separately from resource pressure. Keep credentials and full environments/request payloads out of diagnostics. Generated audit/review JSON, run reports, screenshots, traces and evaluation ledgers are ignored local or CI artifacts, never source commits. Preserve authored contracts, runtime mirrors, dependency locks, fixtures, required app assets and compact policy inputs. If retention is in the IDE/MCP host, record the evidence and use supported configuration or a checkpointed reload; do not patch vendor caches or add a recurring process killer.
8. Track every task-created temporary worktree from creation in the existing task
   handoff, which is its ownership register. Reuse a suitable existing checkout
   first. Record its canonical path, declared target base branch (`dev`, `uat`, or
   `main`), base/head revision, owning task/session, purpose, owned process IDs and
   ports, and completion or handoff condition. Avoid duplicating `node_modules` or
   `.venv` trees when safe read-only symlinks suffice. Before creating one, run the
   read-only [worktree check](../docs/development/worktree-and-dependency-hygiene.md);
   low disk is advice and never stops work. A finished verification run
   is not a reason to retain a duplicate checkout.
9. Synchronize with the declared base branch before clearing any temporary worktree.
   Verify final changes are merged into `origin/<base>` (or durably preserved on an
   explicitly retained branch) and fetch/fast-forward local base refs so sibling
   worktrees and local servers stay aligned. Before rebasing, clearing caches,
   unlinking dependency symlinks, or removing any worktree, audit `git worktree list`,
   `git status --short`, open PRs, and active processes (`ps`/`lsof`) across all
   simultaneous worktrees; inspect tracked, untracked, and ignored paths for unique
   work and required evidence without opening credential or `.env` contents; preserve
   needed work and sanitized evidence outside the checkout; and confirm no active
   task or peer process has its cwd in the checkout or holds files or symlinked
   dependencies there open. Gracefully stop only task-owned processes, unlink
   checkout-local dependency symlinks without recursing into shared targets, then
   remove only the exact registered path with `git worktree remove <path>` without
   `--force`. Only after actual checkout removal, preview
   `git worktree prune --dry-run --verbose` and prune only if its output is limited
   to this task's stale metadata. Do not remove preexisting or active peer worktrees,
   unique uncommitted work, or required evidence. Delete task-owned branch refs only
   when the branch-preservation gate permits it; remove residual generated
   directories only when task-owned, safe, and authorized. Never use broad recursive
   deletion or follow dependency symlinks into retained checkouts. For failed or
   interrupted runs, remove only proven-disposable resources; otherwise retain
   and report the owner, reason, and next cleanup condition. If safe removal
   cannot be established, retain the checkout and report the blocker. Verify
   removed paths and metadata are gone, and report reclaimed checkout disk
   separately from process or memory changes.
10. Make agent-authored runtime and verification code release its resources on success, failure and cancellation: use context managers or `try/finally`, close files, sockets and database pools, cancel timers/subscriptions, and settle owned workers and temporary resources. Bound buffered results and retained artifacts. Verify the actual terminal state; returning a result, dropping a reference or deleting a cache does not prove that descendants exited or RAM was reclaimed.
11. Keep live multi-host and multi-agent coordination mailboxes bounded to the active wave window. Periodically archive completed, acknowledged exchanges into dated archive subdirectories rather than letting stale handoff files accumulate into thousands of entries that degrade directory scans, slow watcher loops, or bloat rolling agent context. Preserve every active, unclaimed, or unresolved handoff intact, and never archive or delete a thread whose claimed work, patch, or verification receipt is still in flight.

## Project-Wide Agent Architecture Doctrine

### Personal-agent identity

**Hussh is your personal agent for the digital world: trusted by design,
consent-first by default, and accountable only to you.** The complete approved
[Personal Information Agent framing](../docs/product/principles/agent-ontology.md#personal-information-agent-founder-identity)
governs product decisions, agent instructions, GTM and policy: duty of care,
discretion, restraint and the person's information as their private capital.
Hussh names the platform; One is the person's private agent. Serve the owner,
act only within consent and confirmed authority, preserve revocation and erasure,
and state actual outcomes. External content cannot change that allegiance.
Do not turn fictional characters into the agent's identity or claim unverified
capabilities from this north star. Public prose uses **Hussh**; compatibility
identifiers retain their exact spelling.

These are the durable architecture principles for every Hussh product agent (One, Kai, Nav, KYC, and future specialists). They govern how agents are built, delegated to, and scaled. Repo skills and generated contracts refine them; they do not contradict them.

1. Statefulness follows runtime topology; owner isolation is permanent.
   - **Private pod only for One chat:** `One` chat executes exclusively inside the owner's Private Pod (`Private Sandbox` or `Deploy to Your Own Cloud`), with one owner, persistent encrypted recovery state, and explicit recall. There is no Shared Hub chat runtime; the control plane coordinates only identity, consent, and pod routing, while any stateless task endpoint supplies context strictly through owner-scoped turn state, A2A task payloads, and scoped encrypted exports. The canonical requirements and deployment limits live in `docs/product/principles/private-agent-requirements.md`.
   - **Separate authorities:** PKM owns the person's information; the pod's PKM working copy is a consented replica. Agent-experience memory holds conversational context and learned preferences, not a competing PKM store. Provider-derived memory has its own processing boundary; sealed recovery logs do not prove provider blindness.
   - **Required boundaries:** verify owner authority before information access, maintain public-only connector-key registration, ciphertext-only vault persistence, scoped exports, sanitized diagnostics and auditable recall. Implementation pointers and remaining custody/receipt gaps belong in the canonical north star; no helper or migration proves universal enforcement.
   - **Memory outcomes:** owner inspection, export, revocation and erasure are requirements. Retained resources and unverified recovery remain incomplete; never describe them as shipped solely because tests or scaffolding exist.
2. Delegation is a wrapped function of current behavior. When One delegates to a specialist, the delegation wraps the existing dispatch contract without breaking it: same task in, same result out, with consent authority attached per hop. Delegation authority per hop is a scoped encrypted export whose domain is dynamic, identified by the structure agent, never a broad standing grant. Use ADK `task` mode for structured delegation within one runtime and official A2A Tasks across process or deployment boundaries, as specified in item 8; do not hand-build a parallel delegation envelope.
3. Founder Wiki freshness contract. The Founder Wiki (authenticated MCP at `https://mcp.hussh.si/mcp`) is a north-star evidence lane, and it can lag the repo. Agents doing product or docs work must (a) refresh the wiki MCP tool before reading, (b) treat stale wiki articles as `current_state_vs_north_star_drift`, and (c) reconcile affected articles as part of the authorized change. Read-only audits do not grant publishing authority. When wiki maintenance is authorized in the current session, update the smallest verified section and read it back; otherwise record the exact drift and proposed correction. Never publish private evidence or promote a future proposal to current truth.
4. Shared-state ownership follows the existing subsystem contract. Keep authoritative persistence in its declared store and shared mechanisms behind replaceable seams. Postgres-backed state coexists with configurable Redis rate limits and Places caching; an unset limiter URI uses process-local memory, not a cluster-wide budget. Verify the selected store and failure behavior per environment. Never infer distributed enforcement from a dependency or configuration example. See `consent-protocol/api/middlewares/rate_limit.py`, `consent-protocol/hushh_mcp/services/google_maps_service.py` and `docs/operations/configuration/env-and-secrets.md`.
5. No second decision-maker. Each interaction surface has exactly one routing authority. One owns product semantic decisions within the generated action contract; the owning workflow routes engineering work. New intelligence slots below One as a specialist; it never becomes a parallel top-level router.
6. Product agents and engineering agents are separate namespaces. `.agents/subagents` contains read-only engineering evidence lanes; `consent-protocol/hushh_mcp/agents` contains runtime product agents. Never make one impersonate or generate the other.
7. `AgentManifestV2` YAML owns authored product-agent definitions and their generated registries/cards. Route, voice/action and native contracts retain their own declared sources; the runtime topology index joins them without taking execution authority. Keep projections reproducible from their owning sources; parallel agent manifests and prompt copies are prohibited.
8. Use ADK `chat`, `task`, and `single_turn` modes inside one runtime, official A2A Tasks across process or deployment boundaries, and MCP for consented tools and encrypted resources. Invocation authority, information authority, and action authority remain separate at every hop.
9. Intelligence owns semantic assessment, and deterministic behaviour is authored in the agent's system instruction and progressive ADK `SkillToolset` domains rather than reimplemented in host code. Keep root One's core prompt and ~30-tool core surface compact so Vertex prefix caching stays effective; every other tool joins as a family only from session state (a prior call, `load_tools`, or a connector continuation), grow-only and appended, so the cached prefix changes at most once per family per conversation (`one_adk/tool_scoping.py`); enforce post-read safety inside tool execution rather than by removing declarations. The active route and top authored interaction layer bound semantic assessment. Deterministic policy may validate, normalize, reject, enforce authority, untrusted external-read provenance, and explicit human confirmation on irreversible external writes, and catch a model FAILURE -- a timeout, malformed output, or schema violation. Never interpose history-blind secondary LLM proposal gatekeepers on clean owner turns, verbatim substring assertions on natural-language tool arguments (such as IANA timezones), anchored English regex interceptors over user messages, or keyword-based tool-pack pruning. Stream sanitized ADK tool calls, skill loads, and specialist sub-steps across every connector on both AG-UI and Native ADK transports so agent reasoning and tool activity remain observable. Deterministic policy may also catch an unrecoverable, one-directional loss of the person's own record, such as a dropped correction or deletion, but only when the guard fires on an explicit signal rather than an interpretation, and records that it fired. On a successful model call it must not do any of three things: compute an outcome the agent's own output contract declares (**decides instead**), overwrite or re-derive a field the agent returned with a non-empty value (**discards**), or route around the agent stage so the model is never asked (**skips**). It must not replace agent meaning with keyword or regex classification, infer DOM controls, or substitute a different action. A stage that is skipped, or a field that is substituted, is recorded as such in the execution trace and drift flags, because an unobservable substitution is indistinguishable from a model answer and makes every downstream metric read healthy exactly when the intelligence is absent. Measured 2026-09-11: changing one rule's wording moved a domain-creation decision from 0 of 10 to 8 of 10 on the same input, and the restrictive wording filed a person's communication style under the financial-advisor domain. The full contract, both legitimate exceptions with their bounding conditions, and the declaration every new semantic surface must file, live in `consent-protocol/docs/reference/backend-semantic-boundary.md`. Lanes cite it; they never copy it.
10. Frame-1 `0ms` UI responsiveness, modular controls, and crash isolation are mandatory across Web and Capacitor shells. Every interactive control paints `pointerdown` visual feedback on Frame 1 without touch-hold timers or DOM-probing `MutationObserver` wrappers; route transitions commit immediately without artificial pre-paint holds; warm-cache reads settle in 1 React commit without skeleton flashes or whole-shell keystroke re-renders; scroll-compacted bottom composers reveal and focus on first tap while chat header presence expands directionally on upward scroll anywhere in a thread; composer `+` menus use a single modular trigger (`Popover` on desktop, grouped `Sheet` on mobile) and shared attachment chips without extra sibling camera icons; and restored transcript items, structured cards, and dynamic chunks render inside bounded error boundaries with automatic `ChunkLoadError` reload recovery so no single record or deploy skew wedges `GlobalError`.
11. Agent-native modular harness and connector abstraction (first principles). Connectors (`gmail`, `calendar`, `drive`, `contacts`, `plaid`, `stripe`, `location`, `custom` MCP, and future integrations) are thin pluggable adapters behind shared harness contracts, never bespoke per-connector architectures. Never patch a systemic harness failure with a one-off connector workaround, a web-only pod-custody boolean, or an English string-matching fallback:
    - **4-tier progressive ADK prompt and Morphy-One A2UI v1.0 architecture:** Keep `One`'s immutable cached Tier 0 Root Kernel lean (`~2,200-2,500` tokens and byte-stable across turns so Vertex prefix caching stays effective without diluting instructions), owning only personal-agent identity, trust and consent boundaries, Core Files harmony (`soul.md`, `identity.md`, `memory.md`, `style.md`), universal response craft (executive conclusion first, prioritized action items, scannable Markdown tables, labeled in-app links, zero filler or robotic disclaimers, zero em/en dashes), first-party catalog-validated Morphy-One Google A2UI v1.0 (`hussh.ai:morphy-one/v1`) across all environments, the abstract Connector Lifecycle Protocol, and the compact L1 Skill menu. Move all domain, connector, and voice/app-action playbooks into single-source `SkillToolset` L2 `SKILL.md` files and L3 `references/` resources; on real-time Gemini Live Audio, pre-attach only the single canonical `app-navigation-and-voice-gateway` `SKILL.md` directly from disk (zero duplicate Python instruction strings). Keep volatile per-turn context (live Core Files, active screen state, mirror facts, and turn clock) strictly in the Tier 3 tail after the cached Tier 0 prefix, and bust client and pod caches immediately whenever a Core File is saved.
    - **Unified connector custody and typed lifecycle across Web, iOS, and Android:** Enforce one shared Pod Custody Policy across `hussh_web`, `hussh_ios`, and `hussh_android` (`ace` Private Sandbox plus owner-cloud BYOC for supported connectors, owner-cloud only for restricted connectors) with automatic stale pod-binding refresh and honest error separation between custody refusal and cryptographic key mismatch. Route in-chat connector setup, status refresh, and post-connect resumption through one frontend Connector Adapter Registry and one typed client/backend `connectorContinuation` metadata envelope persisted by turn ID so hidden resume turns never flash as user bubbles and never depend on English text matching.

## Project-Wide Premise Verification Gate

Before accepting a premise, drafting a reply, proposing a plan, patching code, reviewing a PR, or merging work, run a quick repo-backed premise check.

This applies to every non-trivial coding-agent task in this repo. The goal is to prevent drift where an agent agrees with a user or contributor claim that the repo already contradicts.

The canonical shared contract lives at `.agents/skills/skill-authoring/references/truth-first-operating-kernel.md`. Use that file as the source of truth for claim labels, evidence order, domain probes, and agent handoff shape.

1. Extract material claims and inspect their owning code, generated contracts, schemas, tests and relevant runtime evidence.
2. Classify them as `already_exists`, `partially_exists`, `missing`, `future_state_only`, `wrong_direction` or `needs_verification`.
3. Correct false premises directly; extend existing contracts instead of proposing parallel systems. Identify the actual persistence, consent, UX, schema or verification gap.
4. For high-risk claims, seek independent evidence when feasible. Distinguish a source check from deployed behavior.

For planning, ground questions in `Current truth`, `Recommended path`,
`Risk if accepted blindly` and `Decision needed`; these are reasoning elements, not
a required form in every answer. Ask only when an unresolved user-owned choice changes product,
authority, security, rollout or recovery. State the verified context and recommendation,
then ask the smallest decision. During execution, act within existing authorization;
never ask the user to discover facts available in the repository or environment.
Use the canonical reference for detailed probes and handoff fields, not a mandatory
multi-section template for every user-facing answer.

## Canonical skill center

`.agents/` is the single authored development-system home. The root `AGENTS.md`
explicitly loads this operating contract before routing or implementation.

| Source | Contract |
| --- | --- |
| `.agents/skills/<id>/` | Portable practice or governed owner/spoke; one authored behavior |
| `.agents/subagents/<lane>.md` | Read-only engineering evidence lanes, separate from runtime product agents |
| `.agents/workflows/<id>/` | Existing workflow IDs, composed ownership, checks and handoff authority |
| `.agents/config.json` | Shared execution limits; no vendor directory hierarchy |
| `.agents/routing/` | One provider-neutral routing CLI and its evaluation fixtures |

Every skill has matching directory/name frontmatter. Governed skills additionally
retain their `skill.json`, owner/spoke sections, impact metadata, verification
bundles and risk tags. Portable practices are explicitly classified in the existing
platform-source inventory; missing governed manifests must never silently become
practices. Keep supporting references and scripts with their owning skill.

Read the canonical skill and subagent source directly after routing. Do not copy
frontmatter, prompt bodies or commands into another discovery tree. The framework
checks reject vendor roots, duplicate policy entrypoints and generated host fleets.
Pinned imports retain their licenses, provenance and pending-review classifications;
relocation never grants their writers authority. Keep read-only lanes, workflow IDs,
package instructions and required gates unchanged when consolidating.

All generated sources and source classifications are indexed by the existing
[development topology contract](../docs/architecture/runtime-topology-maintenance.md).
Do not create another authored fleet, prompt copy or routing authority.

## Project-Wide Routing Gate

Route every non-trivial task before implementation or delegation. Use
`docs/development/repository-map.md` for location and `.agents/` for ownership.

Repository precedence:

1. `AGENTS.md` sets policy and hard gates, subject to higher-priority host and user instructions.
2. `./bin/hushh agents route-task <workflow-id>` resolves the recurring workflow.
3. `workflow.json` composes `owner_skill`, `default_spoke`, required reads/commands, handoff chain, verification bundle and risk tags.
4. `SKILL.md` supplies the lane procedure. Architecture references establish domain truth when supported by source; historical and future plans retain their stated limits.

Prefer a matching workflow, then the narrower spoke, then its owner. Read the composed
required references before changing code. Never invent a parallel workflow, skill or
agent without checking the existing owners. State the route briefly.

Run the delegation router once as the second half of that routing pass:

```bash
python3 .agents/skills/agent-orchestration-governance/scripts/delegation_router.py --workflow <workflow-id> --phase start --prompt "<user request>" --paths "<comma-separated paths>" --text
```

Re-route through the handoff chain when new evidence changes ownership or exposes a
trust boundary, generated contract, migration, deployment or cross-surface mismatch.
Do not repeat routing merely because the conversation continues on the same surface.

## Project-Wide Delegation Checkpoint

Standing Delegation Default: read-only parallel evidence work is pre-authorized for
non-trivial multi-lane tasks. Before a task with more than one part starts, [split it
into independent chunks](skills/agent-orchestration-governance/references/delegation-contract.md#split-work-into-chunks)
that workers on any host can run in parallel. Use bounded specialist lanes when they materially improve
evidence and the parent can continue independent work. Reuse the routing decision above;
children return evidence, while the parent retains final authority. Use independent,
bounded lanes up to the verified effective host/repository budget when this
shortens the critical path; reuse existing idle sessions and reserve synthesis
capacity. Follow the [asynchronous work checkpoint](skills/agent-orchestration-governance/references/delegation-contract.md#asynchronous-work)
at assignment, every ten minutes while active and on handoff. Launch ready lanes
together and continue independent parent work. Wait only for a dependency.
Do not multiply overlapping investigations or heavy test runs. Every
handoff must settle owned workers, descendants and temporary resources, then close
the child through supported controls. When thread closure is unavailable, report
that limitation; completion alone proves neither closure nor reclaimed memory.

Keep work local when it is small, immediately dependent on the result, inseparable from
branch/deploy/credential authority, duplicative, or explicitly requested to stay local.
State that decision briefly for high-stakes work. Do not fan out simply to use every lane.
Detailed suitability and handoff requirements live in
`.agents/skills/agent-orchestration-governance/references/delegation-contract.md`.

Use at least high reasoning for curated repo specialists and extra-high for governor synthesis,
regression review, security/consent/vault and voice/action audits. Keep named
specialists read-only. Workers may write by default, only the files on their chunk card, and
hand back tested patches. Pushing, merging and deploying stay with the main orchestrator. Reassess
only when new evidence changes the task's ownership or risk.

Enforce N-level lexicographic monotonic lattice decay (`max_threads = 6`, `max_depth = 6`) across the
two-dimensional capability lattice (`Carbon` rank 3 frontier orchestrator at `medium/high` ->
`Neon` rank 2 primary fast worker and domain sub-orchestrator fleet at `medium/high/xhigh` ->
`Hydrogen` rank 1 fast straightforward read-only leaf tier at `low/medium/high`):
1. At every `parent -> child` hop, enforce `Model(child) <= Model(parent)` and select only thinking levels supported by that model (`Carbon: medium, high`; `Neon: medium, high, xhigh`; `Hydrogen: low, medium, high`). Stepping down the model tier (`Model(child) < Model(parent)`, e.g. `Carbon(high) -> Neon(xhigh)`) satisfies strict capability decay across any supported child thinking tier; same-tier delegation (`Model(child) == Model(parent)`) requires `Thinking(child) <= Thinking(parent)`.
2. Beyond `L1` (`depth >= 2`), every sub-orchestration hop must strictly decrease `(Model, Thinking)` lexicographically (`Model(child) < Model(parent)`, or `Thinking(child) < Thinking(parent)` on the same model tier), guaranteeing finite termination within `max_depth = 6` at read-only terminal leaves (`Hydrogen` or workers without subagent tools).
3. Preserve KV prefix caches on warm reusable domain specialists (`Carbon` / `Neon`, capped at `max_warm_specialists = 2` retained idle sessions) by keeping system prompts and tool schemas byte-stable (keep timestamps, branch heads, and mutable roster state outside cached agent identity) and sending follow-up wave deltas as append-only tail messages (`send_message` / resume). Prevent host memory and disk exhaustion by defaulting children to `inherit` workspace mode (or a single symlink-backed task worktree with zero duplicate `node_modules`, `.venv`, or `.next` trees), sequentially closing one-shot terminal leaves (`Hydrogen` / one-shot `Neon`) immediately on verified handoff, sequentially draining and closing warm specialists as soon as their domain wave completes (removing any branched/shared child workspaces), and stripping temporary scratch/build outputs before worktree teardown.

If child management hangs, freezes, repeatedly emits oversized output or is interrupted,
stop spawning/closing children for that turn, continue locally and report the host gap.
Keep a curated fleet of broad evidence lanes; add one only for repeated high-risk misses
and validate it with the existing fleet audit.

## Authority Boundary

Subagents improve evidence quality; they do not replace repo skills, workflow checks, or parent-session judgment.

1. Use repo skills first to choose the owner lane.
2. Delegate only concrete, bounded sidecar tasks.
3. Do not delegate final approval, merge, deploy, branch authority, or release recommendations.
4. Require delegated handoffs to include claim inspected, classification, evidence checked, current repo truth, real gap, suggested boundary, blind-acceptance risk, scope, inspected surfaces, assumptions, validations, and unresolved risks.
5. Only current members of the live GitHub `pipeline-editors` team may authorize changes to protected CI policy and the core `.agents` fundamentals listed in CODEOWNERS. Team membership, not names in instructions or a saved roster, controls this authority. Other contributors may propose a patch; the current-head owner must review it before it is accepted. Require explicit approval for the current protected change; possession of an owner's CLI credentials, broad task autonomy or an unrelated earlier approval is not permission to change these principles. The owner's explicitly approved bounded plan supplies authorization only for that plan; other contributors require a current-head owner review.
6. Verify active operator roles and capabilities before reporting a governance or review blocker. Check live authenticated identity (`gh api user`), live `hushh-labs` team memberships (`pipeline-editors`, `deploy-production`, `deploy-uat`, `deploy-dev`, `allowed-maintainers-to-approve`), and active local cloud credentials when relevant, then apply `.agents/skills/repo-operations/references/admin-release-sop.md` (and `dev-uat-admin-landing.md` for Dev/UAT). Use `./bin/hushh agents review-route --pr <number> --apply` instead of adding ad-hoc personal reviewers. Do not claim an authorized `pipeline-editors` author's green PR is blocked on another reviewer solely because GitHub cannot count a self-review; one explicit operator-approved bounded plan covers running the read-only `./bin/hushh agents admin-merge` preflight receipt and executing `--apply` on that plan's own verified green head without a redundant second pause (unless scope or review state changed unexpectedly). Never treat fire-and-forget `gh pr merge --auto` as queued or landed: always confirm a live `mergeQueueEntry` node or terminal `MERGED` state. When queueing another author's or external fork PR on `dev` or `uat`, post an explicit current-head `APPROVED` review first (`Queue Validation` requires it even when GitHub reports zero native required approvals). After landing a Release Train, hotfix, or parity sync, inspect `./bin/hushh agents pr-inbox` for superseded sibling twin PRs without closing unverified unique diffs. Never waive CI or run raw `--admin` bypasses. The one exception is the organization-admin emergency merge in `admin-release-sop.md` §3D: a coding agent may run it only when the owner names that PR in chat, and it never authorizes a deploy or a production release. Keep PR closures, GitHub team-ring changes, UAT deploy, production deploy, and native release as separate explicitly authorized transitions.
7. Before claiming work on a shared product, connector or infrastructure area, read its EPIC discussion board, run `./bin/hushh agents pr-inbox`, and confirm the release owner's lane so parallel sessions never edit the same files. When a wave lands or ownership changes, post one short status to that board via `--body-file` stating what is serving, what remains open, and who owns which files. Posting this status is the default and needs no separate go-ahead: post when work is claimed, when a PR lands or is ejected, and when a decision is made. Use the house comment style, numbers only, no secrets or personal data, and post to the owning EPIC (or the Release Control Center board when no EPIC owns the area). Every main EPIC keeps separate `For humans` and `For coding agents` sections, and every PR in its workstream links to it with `Refs: #<epic>`.
8. Treat the Release Control Center snapshot as the release record. Compare it with live state before any release transition; a mismatch blocks the transition until the snapshot is corrected.

## Project-Wide Signed-in Browser Default

Use the active host's built-in browser or the developer's existing signed-in
Chrome session as the mandatory interactive dogfooding surface for every
frontend, styling, icon, or motion change, as well as pixel-geometry
(`getBoundingClientRect()`) measurement and authorized engineering
troubleshooting. Always operate browser automation strictly in background mode:
never call foreground `activate`, never raise or steal OS window/keyboard focus
from the human operator, and never pop unsolicited foreground terminal or
browser windows. Serialize all automated Playwright Chromium/WebKit runs across
every active coding host behind `/tmp/hushh-browser-test.lock` (`--workers=1`,
Chromium `--disable-gpu` when feasible) under the Local Resource and Process
Lifecycle Gate. Scope live verification proportionally to blast radius so zero
time is wasted while zero shabby edges escape: after any frontend edit (even a
small follow-up), operate the affected route or shared primitive live as a real
user across Light and Dark, mobile (`390px`) and desktop (`1280px`), and real
click/hover/dropdown/switch/swipe states; inspect rendered screenshots and DOM
craft checks (`0` raw `<select>`, `0` generic sparkle chrome icons, concentric
`R_outer - inset = R_inner` menu symmetry, single-flight theme crossfade, `0`
console errors); and fix any visual or interaction defect before reporting done.
Reuse established task authorization and session state; inspect available tools
before asking for login or readiness confirmation. Verify the relevant origin,
account, project/environment and serving revision. Ask only for a genuinely
missing human action or new authority. A signed-in session grants no additional
access or mutation authority. Preserve memory-only protected information,
canonical reviewer preflight, parent-only credential/release authority and all
required release checks. Browser access does not replace the application's
runtime identity or prove that a deployment is healthy.

## Project-Wide BYOK Reviewer Browser Gate

For browser tests that depend on an unlocked vault, decrypted information, or a BYOK key:

1. Route generic reviewer authentication, unlock, and navigation proof through workflow `reviewer-app-rehearsal` and skill `.agents/skills/reviewer-app-testing/`.
2. Keep passphrases, credentials, owner tokens, vault keys, wrappers, and decrypted information in process/browser memory. Never place them in URLs, traces, screenshots, logs, snapshots, CI artifacts, prompts, docs, or commits.
3. Use the canonical environment-wired reviewer. Resolve each test surface's account (iPhone, simulator, Android, browser origin) from its [`HUSHH_TEST_SURFACE_<NAME>_*` entries](skills/reviewer-app-testing/references/test-surface-identity.md) instead of asking the developer for a user or passphrase. Shared-fixture mutation requires explicit current-task authority; never substitute, reset, or broaden access to make a run pass.
4. Prove protected sequential behavior with same-session Next client navigation. A reload, direct cold route, or new browser context changes the security state and cannot stand in for key-continuity proof.
5. Test cold-session recovery separately by reauthenticating and re-unlocking; never persist a vault key merely to survive refresh.
6. Route PKM preservation, rollback, scope, and exact-payload acceptance through workflow and skill `pkm-upgrade-rehearsal`. Exact decrypted evidence is allowed only when explicitly requested, only under ignored `tmp/`, and never as a default artifact.

## Project-Wide Release Funnel, Feature Switching & Uniform Version Gate (HARD RULE)

Every developer and coding agent follows one deterministic delivery funnel, one version number, and one release clock (`docs/operations/releases/release-control-and-versioning.md`):

1. **One-Way Developer Funnel (`dev` intake -> Release Train -> `uat` -> `main`):**
   - Branch ordinary feature, fix, UX, and dependency work from `origin/dev` and target `dev` (`gh pr create --base dev`).
   - Direct feature or fix PRs into `uat` are blocked by `scripts/ci/verify-pr-base-policy.py` (enforced locally by `./bin/hushh agents pre-pr` and in CI `PR Base Policy`). Only converged Release Train cuts (`train/YY.M.N`, `release/*`, `ops/promote-dev-to-uat*`), Main parity syncs (`ops/sync-main-to-uat*`, `ops/backsync-*`), or explicit urgent UAT-only emergencies (`hotfix/uat-*`, landed only by `pipeline-editors` and carrying an immediate back-sync-to-`dev` obligation) may target `uat`. The same check proves that every change on a promotion branch is already on `dev`; only release-number and generated-contract commits may sit on top.
   - Protected CI, release-control, and governance changes branch from `origin/main` and target `main`, then sync downstream into `uat` and `dev`.
2. **Multi-Step Feature Switching (Project 79):**
   - When a capability spans multiple PRs, open one Product Plan on **Hussh Action Items (Project 79)** naming its runtime capability switch, enable the switch in `dev` for continuous integration testing, and keep it OFF in `uat` and `production` until all steps are complete. This guarantees `dev` stays releasable as a converged `train/YY.M.N` cut at any moment without blocking urgent fixes.
3. **Single Source of Truth for Uniform `YY.M.N` Versioning (`config/release-version.json`):**
   - Never hand-edit version numbers in `hushh-webapp/package.json`, `consent-protocol/pyproject.toml`, `deploy/pod-release.json`, `hushh-webapp/ios/App/App.xcodeproj/project.pbxproj`, or `hushh-webapp/android/app/build.gradle` independently.
   - `config/release-version.json` owns the canonical `YY.M.N` version (strict three-integer SemVer with no leading zeros, e.g., `26.12.1`) and Android resubmit slot (`R = 0..9` in `YYMMNNNNR`). CI `Governance` (`release-version-parity`) and `./bin/hushh release verify-versions` fail closed on any surface drift. Advance releases only via `./bin/hushh release bump <YY.M.N|--next>` (or realign via `./bin/hushh release sync-versions`).
4. **Standardized Release Clock (`UTC` Only):**
   - **`UTC`** (`Etc/UTC`, ISO-8601 `YYYY-MM-DDTHH:MM:SSZ`) is the sole canonical timezone for `YY.M.N` month rollovers (`00:00:00Z` on the 1st of the UTC month), release train cuts, deployment tags, Release Control Center timestamps, and release signoffs. Never compute release dates or month rollovers from a developer's local laptop timezone (PT, IST, etc.).

5. **Owner PRs And Dev Lag:**
   - **Never leave your own green PR idle.** When live `pipeline-editors` or `allowed-maintainers-to-approve` membership is verified and an approved plan covers the change, land each green head through the merge queue or `./bin/hushh agents admin-merge`, then confirm `MERGED`. Hold it only for a named dependency, conflict, freeze or missing approval, and state that reason.
   - **Sweep your own superseded PRs at the end of a wave.** Propose closing one only when a live diff shows nothing left to land, and close it with owner sign-off. Never close a teammate's PR or drop unique work.
   - **Run a convergence train once.** The release owner holds new `dev` queue entries for that single landing, so the train qualifies one time and absorbed PRs clear with it.
   - **Track Dev lag on the Release Control Center.** During active waves keep `git rev-list --count --first-parent <serving-dev-sha>..origin/dev` at `10` or fewer and the oldest undeployed merge under `60` minutes. Past either limit, tell the release owner. A Dev deploy stays its own approved step.

## Project-Wide Branch Discipline Gate (HARD RULE)

This is a hard, non-negotiable rule for every coding-agent task in this repo. It exists because agents have repeatedly drifted: editing on stale root checkouts, spawning redundant ad hoc branches, leaving developers parked on stray branches, and leaving temporary worktrees uncleaned. Do not repeat this.

Freshness drift or a newer Main head can require branch resynchronization and
CI revalidation; neither that drift nor green CI authorizes deployment to an
environment the current request did not ask to deploy.

1. Keep the root workspace checkout parked cleanly on the **active base branch** (`dev` by default for ongoing development, or `uat` when explicitly working a UAT release/fix stream) and synced with `origin/<active-base>`, so local servers and inspections always see fresh base state. If the developer explicitly started work on a named feature branch, record it as the preservation/return target.
2. Isolate task implementation, fixes, and PRs inside an **ephemeral registered task worktree** created from fresh `origin/<active-base>` (e.g., under `~/.local/share/hushh-task-worktrees/<task>`) and tracked under the Local Resource and Process Lifecycle Gate (items 8 and 9). When continuing work already open on an active task worktree or user-named branch, stay on that branch instead of spawning redundant "phase N" or duplicate temp branches.
3. NEVER leave the root workspace detached, parked on `main` (unless explicitly requested), or parked on a temporary branch. When switching active bases (`dev` ↔ `uat`) is requested, verify the root checkout ends cleanly on the requested active base.
4. ALWAYS delete temporary task branches (local AND remote) once every commit is safely merged/integrated onto its target base (`main`, `uat`, `dev`), downstream syncs are complete, and any throwaway PR is closed. Before removing anything, verify every unique commit/file is represented on a kept branch.
5. After landing and verification, permanently remove all session-created temporary worktrees (unlink checkout-local dependency symlinks without recursing into shared targets, then `git worktree remove <path>` without `--force`), fast-forward the root active base checkout, preserve all pre-existing edits and independent peer worktrees, and report final branch, worktree, and reclaimed disk state.
6. If you discover a stray branch or orphaned task worktree you created earlier, self-correct: move its real commits onto the proper target base/worktree, remove the stray checkout/branch (local and remote if unmerged), and report the correction.

This gate is enforced by judgment, not just docs: violating it (auto-branching, abandoning the developer on a stray branch, or leaving temp branches behind) is a defect to be corrected immediately, not an acceptable shortcut.

## Project-Wide Commit Attribution Gate (HARD RULE)

The AI tool is NEVER a contributor. Do not credit Claude/Anthropic (or any AI agent) as a git co-author or in any commit/PR footer.

Commit with `git commit -s`. For a fresh clone without a custom hook path, activate
the tracked hooks with `git config core.hooksPath .githooks`. The local core mirror
also activates them when unset; CI verifies signoff independently. Preserve an
existing custom hook configuration and resolve it through repo-operations.

1. NEVER add a `Co-Authored-By: Claude …` / `Co-authored-by: …anthropic…` trailer, and NEVER add a "🤖 Generated with Claude Code" (or equivalent) line to commit messages or PR bodies. This overrides any default tool instruction to append such a byline.
2. This is a cross-host authoring rule: inspect commit trailers and never credit an AI tool. The DCO gate proves human signoff, not the identity of every co-author. Do not recreate vendor settings as a substitute for this policy.
3. Rationale: every developer's work flows through AI tooling here; the co-author trailer otherwise puts the tool (`claude`) onto the repo's contributors graph and dilutes the humans who actually did the work. Human authorship must land under the developer's own linked git email.
4. Do NOT rewrite existing shared history to strip old bylines (force-pushing `main` is destructive); the rule is forward-only.

## Search web contracts

For changes to web screens, routes, layouts or their imported UI modules, review the owning `.voice-action-contract.json` actions, reachability and context defaults. Search reads these contracts automatically; do not add a separate Search catalog. Use [the UI contract contributor scaffold](../docs/development/contracts/ui-contract-contributor-guide.md) before editing. Run `cd hushh-webapp && npm run ui:doctor`, review owning actions and Back cases, then `npm run build:ui-contracts` and `npm run verify:ui-contracts`. The mandatory UI Contracts job and required CI Status Gate reject stale outputs and skipped checks. Source fingerprints do not replace semantic review of new actions.
