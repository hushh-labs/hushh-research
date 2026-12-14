# Agent engineering framework

**Precision. Discretion. Duty of care.**

Build One for the person it serves. The approved [personal-agent identity](../docs/product/principles/agent-ontology.md#personal-information-agent-founder-identity)
governs the product; this framework governs how we engineer and verify it.

Start with root [AGENTS.md](../AGENTS.md), which explicitly loads the binding
[operating contract](instructions.md). Package-local rules still apply.

| Home | Responsibility |
| --- | --- |
| [skills](skills/README.md) | Authored practices and governed owner/spoke procedures |
| [subagents](subagents) | Read-only engineering evidence lanes |
| [workflows](workflows) | Existing recurring workflow contracts and playbooks |
| [configuration](config.json) | Bounded engineering execution |
| [routing](routing) | Invocation of existing workflow and skill owners |
| [evals](evals/cases) | Deterministic skill-routing cases shared by every host |
| [imports](imports) | Pinned third-party resources with retained licenses and explicit review status |

Each authored role is one Markdown file: JSON frontmatter contains its identity,
read-only authority and reasoning metadata; the body contains its instructions.
All readers use the shared framework parser. Limits live in `config.json`.
Use `./bin/hushh agents`; `codex` remains a compatibility alias to the same code,
without another directory or host-specific adapter. Repo files do not register
subagents or tools automatically in a host.
The retired TOML configuration is refused. Its historical protected filename
remains guarded to prevent reintroduction without weakening installed rules.

`.agents` is the only development tree. Root `AGENTS.md` guides every coding
agent to the same instructions, skills, workflows, subagents and evaluations.
Do not create vendor folders, native startup hooks, adapters or discovery mirrors.
A host that does not load `AGENTS.md` automatically must be directed to read it;
this repository does not install a second bootstrap policy. Tool connections and
subagent execution remain capabilities of the active host, not claims made by a
Markdown file.

## Repository orientation facts

The canonical layout lives in the
[repository map](../docs/development/repository-map.md) and the
one-hop machine index is root [llms.txt](../llms.txt). The
load-bearing facts a new lane needs before routing:

| Surface | Path | Stack and authority |
| --- | --- | --- |
| One web and native app | `hushh-webapp/` | Next.js 16, React 19, Capacitor 8, TypeScript 5.9. Client auth is Firebase Auth. The webapp holds no consent authority: its `app/api/consent/*` routes are thin proxies to the consent backend. |
| Consent backend | `consent-protocol/` | FastAPI, Python 3.13, Postgres via asyncpg. All durable data and all consent authority live here. |
| Agent layer | inside `consent-protocol/` | Google ADK with the A2A adapter (`google-adk[a2a]`) and the MCP SDK (`mcp`). |
| Published MCP package | `packages/hushh-mcp/` | Released by the `publish-hushh-mcp.yml` workflow. |

Consent mechanics, as orientation only; the contract itself is
[consent-protocol.md](../consent-protocol/docs/reference/consent-protocol.md)
and the boundary is
[backend-semantic-boundary.md](../consent-protocol/docs/reference/backend-semantic-boundary.md):

- A connection carries no scopes. Consent is requested for one
  discovered scope at a time (`POST /api/v1/request-consent`).
- Consent tokens (HCT, `consent-protocol/hushh_mcp/consent/token.py`)
  are single-scope, HMAC-signed and expiring: vault-owner tokens
  run 24 hours; agent scoped tokens run 7 days.
- Tokens are revocable (`POST /api/consent/revoke`); validation
  checks the revoked-token cache and fails closed.
- Every request, grant, denial and revocation is written to the
  append-only `consent_audit` chain.

Per-surface test entrypoints (canonical source: root
[TESTING.md](../TESTING.md); run `./bin/hushh ci` before a PR that
spans surfaces, and `./bin/hushh test` as the repo entrypoint):

- Webapp: `cd hushh-webapp && npm run test` (vitest), plus
  `npm run typecheck` when touching API routes or contracts.
- Backend: `cd consent-protocol && pytest tests/ -v`.

## One delivery loop

1. **Orient:** read the root contract, verify the current source and running artifact.
2. **Route:** select the existing workflow and its owning skill.
3. **Delegate:** use bounded read-only subagents for independent evidence; the parent owns patches and release decisions.
4. **Patch:** fix the owning source and extend its nearest meaningful regression check. Do not create a separate patch tree.
5. **Evaluate:** use routing evaluations and the changed contract's authoritative checks; broaden verification only for changed dependencies or unresolved risk.
6. **Release:** require exact-revision CI and governed environment receipts. Record actual outcomes and clean task-owned resources.

Skills supply reusable methods; workflows compose them; subagents inspect evidence;
evaluations detect drift. They share the same instructions, authority and persona.

## Release a development lane

1. Route the change through `agent-orchestration-governance`; edit the existing
   skill, workflow or `.agents/subagents/*.md` source.
2. Validate canonical sources and absence of vendor roots. Run the owning routing,
   authority and governance checks; model selection inherits the parent session.
3. Collect the subagent's evidence and unresolved risks. The parent decides what
   to accept and verifies the changed contract before committing.
4. Release finished child sessions through the host's supported control and
   verify their terminal state and task-owned resource cleanup. If the host has
   no close control, report that limitation; do not claim a thread was released.

These are engineering lanes. Product specialists such as Files and Browser are
authored in the runtime, not in this development fleet.

Use `./bin/hushh agents route-task <workflow-id>` for a recurring task, or
`./bin/hushh agents scan summary` for orientation. Routing IDs and verification
requirements are unchanged by consolidation.

Runtime product agents remain in
[`consent-protocol/hushh_mcp/agents`](../consent-protocol/hushh_mcp/agents).
They are separate from development subagents.

## Machine-local settings

Portable instructions, skills and subagents remain authored in this tree. Personal
host overrides belong in ignored `.agents/.local/`, outside the shared framework.
Preserve their bytes and live connections during migration. These retained settings
are not another operating policy and are not automatically installed by this repo.
Do not commit private settings or recreate host-specific discovery.

## Imports and compatibility

Pinned imports retain their original bytes, licenses and review classification.
Relocation never enables imported hooks or writers. `skills-lock.json` records
upstream paths and hashes, not installed local paths. The existing
[platform-source inventory](skills/agent-orchestration-governance/references/platform-source-inventory.json)
records local custody and reviewed portable sources. Existing command identifiers
remain compatible; they do not create another routing authority.
