# MCP Host Operations


## Visual Context

Canonical visual owner: [Operations Index](README.md). Use that map for the top-down system view; this page is the narrower detail beneath it.

This guide covers the MCP servers we expect local engineering hosts and coding agents to have available when working in this repo.

Use safe config patterns only:

1. Keep secrets in environment variables.
2. Do not commit machine-local config files with inline credentials.
3. Prefer official docs or internal MCP resources over guesswork when a server is available.

## Recommended MCP Servers

### 1. `shadcn`

Purpose:

1. Install registry-backed UI primitives correctly.
2. Inspect examples and registry items before hand-rolling components.

Recommended usage:

1. Add or inspect stock UI primitives before modifying `components/ui/*`.
2. Use it for `Switch`, `Sheet`, `Drawer`, `Dialog`, `Badge`, and other shadcn components.
3. Treat `components/ui/*` as registry-owned and overwrite-safe.

Codex stdio config:

```toml
[mcp_servers.shadcn]
command = "npx"
args = ["shadcn@latest", "mcp"]
enabled = true
```

### 2. `plaid`

Purpose:

1. Look up Plaid endpoint behavior, sandbox guidance, and webhook details.
2. Verify Link, OAuth, Investments, and sandbox behavior against official docs.

Use this for:

1. Sandbox credentials and institution behavior.
2. Investments product details.
3. Webhook codes and refresh behavior.
4. OAuth and Hosted Link documentation.

Safe config example:

```toml
[mcp_servers.plaid]
command = "/opt/homebrew/bin/uvx"
args = ["mcp-server-plaid", "--client-id", "${PLAID_CLIENT_ID}", "--secret", "${PLAID_SECRET}"]
enabled = true

[mcp_servers.plaid.env]
PLAID_ENV = "sandbox"
SSL_CERT_FILE = "/etc/ssl/cert.pem"
REQUESTS_CA_BUNDLE = "/etc/ssl/cert.pem"
CURL_CA_BUNDLE = "/etc/ssl/cert.pem"
```

Required env vars:

1. `PLAID_CLIENT_ID`
2. `PLAID_SECRET`

Do not inline these values in committed config.

### 3. Hussh Consent MCP

Purpose:

1. Access the four core Hussh consent tools, the campaign compatibility tool, and internal self-documentation.
2. Verify the same dynamic scope search, consent-reference lifecycle, and encrypted scoped export contract shipped through `@hushh/mcp`.

Public tools:

1. `search-user-scopes`
2. `prepare-campaign-context` (Hussh ADK compatibility only)
3. `request-consent`
4. `check-consent-status`
5. `get-encrypted-scoped-export`

Use bearer-header authentication only. MCP results must not expose caller or Firebase identifiers, developer or consent tokens, private keys, internal URLs, backend payloads, or exception text.

Public onboarding source:

- npm package page: `https://www.npmjs.com/package/@hushh/mcp`

Repo references:

- `consent-protocol/docs/mcp-setup.md`
- `consent-protocol/docs/reference/developer-api.md`

Codex remote setup:

```bash
codex mcp add hushh_consent --url "https://<consent-api-origin>/mcp/" --bearer-token-env-var HUSHH_DEVELOPER_TOKEN
```

Codex stdio config:

```toml
[mcp_servers.hushh_consent]
command = "npx"
args = ["-y", "@hushh/mcp"]
enabled = true

[mcp_servers.hushh_consent.env]
HUSHH_MCP_ENV_FILE = "/absolute/path/to/consent-protocol/.env"
```

Repo-local fallback:

```toml
[mcp_servers.hushh_consent]
command = "python"
args = ["/absolute/path/to/consent-protocol/mcp_server.py"]
enabled = true

[mcp_servers.hushh_consent.env]
PYTHONPATH = "/absolute/path/to/consent-protocol"
CONSENT_API_URL = "http://localhost:8000"
APP_FRONTEND_ORIGIN = "http://localhost:3000"
```

## Where to configure MCP servers

For Codex-style local configuration, use your machine-local Codex config file. Example locations vary by setup, but the common pattern is a user-local `config.toml`.
`mcp.json` / `mcpServers` examples are for hosts such as Cursor, VS Code, or Claude Desktop, not for Codex.

Rules:

1. Keep this config out of the repo.
2. Store credentials in shell env vars or a local secret store.
3. Treat the examples in this doc as templates, not committed project config.

Repo-scoped exception:

1. Project-scoped declarations live in `.agents/config.json`; authored engineering lanes live in `.agents/subagents/`. Root `AGENTS.md` points every coding agent to this shared framework. Do not create vendor directories, discovery links or per-host adapters.
2. Keep that repo config non-secret. MCP credentials and user-local server config still belong in the machine-local Codex config, not the repo.

## Repo-scoped custom agents

Read the authored `.agents/subagents/` lane through root `AGENTS.md`, then delegate using the active host's supported controls. These sources do not automatically register tools or custom agents in every host. The repository contract is intentionally bounded:

1. Subagent use follows the root `AGENTS.md` delegation checkpoint: user-approved delegation, explicit workflow policy, or repo-global read-only evidence policy may authorize bounded lanes.
2. Do not add uncontrolled fan-out. Every non-trivial task should run the checkpoint before choosing a local-only path.
3. Use subagents for independent evidence lanes, not for final authority, branch operations, approval, merge, deploy, push, or credential handling.
4. Most repo custom agents should stay `read-only`.
5. Repo custom agents follow the 2D `Carbon -> Neon -> Hydrogen` lexicographic monotonic capability lattice (`Carbon: medium, high` frontier orchestrator -> `Neon: medium, high, xhigh` primary fast worker and sub-orchestrator fleet -> `Hydrogen: low, medium, high` fast read-only terminal leaf probes). Repo-scoped `default_reasoning_effort` pins are allowed only for curated high-risk evidence lanes and must stay visible in `.agents/subagents/`. Inspect active/warm specialists first and keep warm domain specialists on byte-stable prompt prefixes (append-only `send_message` tail updates, scaled intentionally to verified host headroom with `max_warm_specialists = 2` as the constrained-host fallback default), and immediately sequentially dispose one-shot terminal leaves on handoff.
6. The parent session or explicitly authorized disjoint-file workers own edits unless a narrower workflow says otherwise.
7. Concurrency scales elastically with verified host capacity while `.agents/config.json` defines the constrained-host fallback defaults and monotonic depth ceiling:
   - `max_threads = 6` and `max_warm_specialists = 2` (constrained-host fallback defaults only when host capacity is unverified; never upper ceilings on capable workstations, which scale elastically to 10, 20, 50, or 100+ disjoint cloud-backed lanes bounded by verified CPU, RAM, disk, API, and hardware locks)
   - `max_depth = 6` (governed by N-level lexicographic monotonic `Model` and `Thinking` lattice decay, with cross-tier step-down or strict same-tier thinking step-down for `depth >= 2`)
8. The effective-spawn budget tracks verified host slots (or the constrained-host fallback default when host slots are unverified): count known open child threads, reserve one thread for recovery or synthesis, and spawn only the remaining safe lanes.
9. The CLI estimate of two read-only evidence lanes is a fallback when capacity is unverified. Request independent lanes up to the effective verified host budget, reserve synthesis capacity, reuse warm idle sessions first, and verify owned-process cleanup after each handoff. Close sessions through supported controls; report unavailable closure honestly.
10. close stale child threads sequentially; do not bulk-close or bulk-wait when the host is already near the cap.
11. Apply the close freeze circuit breaker: if `close_agent` hangs, freezes, or is interrupted in the current turn, stop all further close/spawn attempts, treat live child state as saturated, continue locally, and report the host-management gap.
12. If a child result is truncated or too large, ask that child for a compact handoff instead of waiting again.
13. Supply the verified host limit including the parent and count every retained child. This example is for three slots with no open children. Missing capacity or occupancy gives an estimate and a nonzero exit.

```bash
python3 .agents/skills/agent-orchestration-governance/scripts/subagent_budget.py --host-slots 3 --open-agents 0 --requested-lanes 2
```

14. After a close freeze, prove the local fallback with:

```bash
python3 .agents/skills/agent-orchestration-governance/scripts/subagent_budget.py --open-agents 6 --requested-lanes 2 --close-hung
```

15. Govern repo-scoped agent files, limits, and handoff rules through `.agents/skills/agent-orchestration-governance/`.
16. The self-maintenance model is validation plus CI enforcement through the existing `Governance` job, not autonomous rewrite or scheduled mutation. Runtime topology maintenance uses the generated metadata-only index and profile-selected existing evidence lanes; it does not add a runtime maintenance agent.
17. Repo custom agents inherit the Principal Craft Kernel from `.agents/instructions.md` (loaded by `AGENTS.md`); TOML prompts should add role-specific taste and evidence focus without duplicating the full personalization block.

### Subagent close freeze RCA

Observed failure: the host-level `close_agent` operation can block the parent Codex turn while trying to close an old child thread. This is a host lifecycle-management issue, not a repo config issue: `.agents/config.json` sets constrained-host fallback defaults (`max_threads = 6`, `max_warm_specialists = 2`) and monotonic six-step lattice depth (`max_depth = 6`), and local validation passes.

Operational conclusion:

1. Do not retry `close_agent` after one hang in the same turn.
2. Do not attempt bulk close or repeated wait/close loops to free capacity.
3. Treat the session as saturated and perform the evidence pass locally.
4. Use `subagent_budget.py --close-hung` to record that no further spawning is safe.
5. If read-only specialist evidence is still needed, resume in a fresh Codex host session or after the platform exposes reliable close/timeouts.

## How to verify the servers are working

### `shadcn`

1. Confirm the agent can list or inspect shadcn registry components.
2. Try a simple lookup for `switch` or `sheet`.

### `plaid`

1. Confirm the agent can query Plaid docs.
2. Try a sandbox question like "What are the default sandbox credentials?"

### Hussh Consent MCP

1. Confirm the server starts locally with:

```bash
npx -y @hushh/mcp --help
```

2. Confirm the host can discover Hussh tools/resources after attaching it.
3. For hosted UAT, use the slash-safe mount URL `/mcp/` and send the developer token only through the configured bearer-header environment variable. Query tokens are rejected.
4. `@hushh/mcp` is the default stdio install surface.
5. If you are working contributor-local instead, use the repo-local fallback:

```bash
cd consent-protocol
python mcp_server.py
```

### 4. Hussh Founder Wiki MCP

Purpose:

1. Use the founder wiki as a north-star evidence lane for Hussh product direction, founder language, One/Kai/Nav ontology, PCHP/BYOA/on-device posture, and future-state alignment.
2. Compare wiki product canon against current repo truth when reviewing material PRs, planning future work, or drafting founder/community language.
3. Detect direction drift without treating future-state wiki notes as current implementation proof.

Codex streamable HTTP config:

```bash
codex mcp add hussh_founder_wiki --url "https://mcp.hushh.ai" --bearer-token-env-var HUSHH_FOUNDER_WIKI_MCP_TOKEN
```

Codex records the streamable HTTP mount as `https://mcp.hushh.ai/mcp`.
Equivalent config key: `bearer_token_env_var = "HUSHH_FOUNDER_WIKI_MCP_TOKEN"`.

Required local secret:

1. A machine-local bearer-token environment variable chosen by the operator.
2. OAuth client ID/secret are connector credentials for an authorization-code + PKCE flow. They are not enough by themselves to mint private MCP access; the user must authorize through the wiki reader so the token endpoint can exchange an authorization code for a bearer token.

Rules:

1. Keep the token in a local secret store or shell environment, never in repo config.
2. Do not commit OAuth client secrets, bearer tokens, or private wiki auth state.
3. Use the founder wiki as a direction lens. Current code, generated contracts, tests, CI, schemas, and checked repo docs still define what exists today.
4. Private wiki evidence stays local-only. Do not cite private wiki pages in public GitHub comments or community replies.
5. Default to read-only. Do not write or capture wiki pages unless the user explicitly asks in that task.
6. If Codex cannot complete OAuth directly, inspect the private source repo only through authenticated GitHub or a temporary local clone, and remove that clone after the audit.

Private workspace audit:

```bash
python3 .agents/skills/skill-authoring/scripts/founder_wiki_workspace_audit.py \
  --mcp-url https://mcp.hushh.ai/mcp \
  --output tmp/founder-wiki-workspace-audit-$(date +%F).md
```

Run the audit only after `HUSHH_FOUNDER_WIKI_MCP_TOKEN` is already present in the local environment. Do not paste the token into a shell command. The audit confirms the authenticated tool/page surface, reads Product Canon pages, compares them with repo docs and skills, and writes only classifications plus page names. It must not write bearer tokens, credentials, or private wiki page bodies.

## Developer instructions

When working in this repo:

Operator precedence:

1. `AGENTS.md` defines repo-wide policy and hard gates.
2. `./bin/hushh agents route-task <workflow-id>` is the executable route for recurring workflows.
3. `workflow.json` defines required reads, checks, handoff chain, and deliverables.
4. `SKILL.md` defines the lane procedure and ownership boundary.
5. Architecture docs define domain truth when they match current code, generated contracts, and tests.
6. Historical, migration, and planning docs are context only unless they explicitly say they are current canonical references.

1. Use `shadcn` MCP before adding or modifying registry-backed UI components.
2. Use `plaid` MCP before guessing on Plaid flows, sandbox behavior, webhooks, or OAuth.
3. Use Hussh Consent MCP when you need internal consent/data-access guidance or machine-readable internal documentation.
4. Start with `./bin/hushh agents onboard` for first-run contributor or agent orientation.
5. Use `./bin/hushh agents list-workflows`, `route-task <workflow-id>`, and `impact <workflow-id>` for recurring repo workflows before improvising a route.
6. Use `./bin/hushh agents ci-status --watch` when the task depends on live PR checks or GitHub Actions state.
7. Use `./bin/hushh agents rca --surface <uat|runtime|ci>` when the task starts from a core runtime, deploy, or semantic verification failure and needs a resume-safe RCA artifact.
8. Use the repo-owned skill `.agents/skills/repo-context/` when the task starts with "scan the repo", "establish context", "map the codebase", or is otherwise cross-domain.
9. Use owner skills for broad domain intake:
   - `.agents/skills/frontend/`
   - `.agents/skills/mobile-native/`
   - `.agents/skills/backend/`
   - `.agents/skills/security-audit/`
   - `.agents/skills/docs-governance/`
   - `.agents/skills/repo-operations/`
   - `.agents/skills/autonomous-rca-governance/`
   - `.agents/skills/oss-license-governance/`
   - `.agents/skills/contributor-onboarding/`
   - `.agents/skills/subtree-upstream-governance/`
10. Use spoke skills only after the domain is narrowed to a specific frontend, backend, mobile, security, or repo-operations workflow.
11. Use `.agents/skills/github-contribution-governance/` for GitHub contribution attribution, author-email checks, PR targeting, and green-dot eligibility.
12. Use `.agents/skills/uat-scoped-deploy/` for scoped UAT deploys and Cloud Run region/provenance proof.
13. Use `.agents/skills/frontend-native-surface-mapper/` before route/API/native/plugin/voice mapping work.
14. Use `.agents/skills/frontend-cache-coherence/` for warm-cache UX, TTL, stale background refresh, and reviewer-backed screen cache proof.
15. Use `.agents/skills/reviewer-app-testing/` with workflow `reviewer-app-rehearsal` for canonical reviewer BYOK unlock, memory-only protected information, same-session Next navigation, and separate cold-session re-unlock proof.
16. Use `.agents/skills/pkm-upgrade-rehearsal/` with workflow `pkm-upgrade-rehearsal` for zero-loss historical fixtures, scope/rollback acceptance, and reviewer payload rehearsal before PKM upgrades.
17. Use `.agents/skills/morphy-ax/` for shared Agent Experience state, typed semantic-assessment validation, compatibility projection, and performance budgets.
18. Use `.agents/skills/skill-authoring/` when creating or retrofitting repo-local Codex skills, adding skill tooling, or tightening the local taxonomy and coverage rules.
19. Use `.agents/skills/future-planner/` for future-state roadmap concepts, R&D architecture notes, and planning-only assessments that must stay separate from north-star vision and active implementation docs.
20. Use `.agents/skills/planning-board/` for `Hussh Engineering Core` board work and `.agents/skills/comms-community/` for public/community explanation workflows.
21. Use `.agents/skills/agent-orchestration-governance/` when changing repo-scoped custom agents, `.agents/config.json` agent limits, or delegation authority and handoff rules.
22. Use `.agents/skills/pdf-artifact-generation/SKILL.md` for any portable PDF artifact. Every host reads the same canonical skill; `.agents/skills/founder-brief-curation/` retains its governed route pointer. Do not create host-local PDF CSS or renderers.
23. Use [hussh-code-persona.md](../development/engineering-principles.md) as the durable engineering persona contract before turning founder-language or product non-deviation guidance into skill or agent policy.

If a developer has not configured MCP yet:

1. Start with `shadcn` and Hussh Consent MCP first.
2. Add `plaid` only after setting local `PLAID_CLIENT_ID` and `PLAID_SECRET`.
3. Verify each server independently before relying on it inside coding-agent flows.
4. Add `hussh_founder_wiki` when the task involves founder language, north-star PR governance, One/Kai/Nav ontology, PCHP/BYOA posture, PKM/World Model authority, or future-state planning.
