# Hussh Brand And Compatibility Contract

## Visual Context

Canonical visual owner: [Operations Index](README.md). Use that map for the top-down operations view; this page defines the repo-wide naming and compatibility contract beneath it.

## Purpose

This document defines the canonical brand, primary `.si` domain family, and compatibility-identifier contract for `hussh` (`Human Secure Socket Host`) and `One` (`🤫 One`, `Agent One`).

In brand and product prose, spell the company name lowercase **`hussh`** (preserving the structural `ssh` and glossy shushing mark) and always capitalize the product **`One`** (`One`, `Agent One`, `Kai`, `Nav`). Title-case `Hussh` remains accepted in legacy headings and technical diagram labels where sentence-start or historical prose requires it; never spell the public brand `Hushh` or lowercase `one` when naming the product.

**Information, not `data` (Vocabulary Standard):** Use **`information`** instead of `data` across all product, architecture, and founder prose (`Personal Information Agent`, `personal information`, `your information`, `owner information`). Preserve literal technical and compatibility identifiers (`hushh-pda`, `database`, `metadata`, API field names, SQL identifiers, and DOM attributes) unchanged so runtime and storage contracts never break.

**Visual Brand Assets:** Flagship documentation visuals pair the official pure-vector glossy golden shushing mark (`hushh-webapp/assets/brand/hushh-mark-source.svg`) with the canonical SF Pro pure-vector `hu` (adaptive ink) and `ssh` (Molten Gold foil or iOS Blue accent) wordmark (`hushh-webapp/components/brand/hussh-one-lockup.tsx`), rendered as compact mobile-first (`800px` logical, 2x Retina) dark/light hero banners on root `README.md` and `docs/README.md` while keeping structured explanations and architecture diagrams in native Markdown and vertical Mermaid for crisp phone and desktop legibility.

**`.si` (`hussh.si`) is the primary canonical domain** across public and internal surfaces (`https://www.hussh.si`, `https://one.hussh.si`, `https://api.hussh.si`, `https://mcp.hussh.si`, `https://wiki.hussh.si`, `https://metrics.hussh.si`), paired with the centralized Identity Platform OAuth broker (`id.hussh.ai`, with `uat.id.hussh.ai` for Staging and `dev.id.hussh.ai` for Development). Alias domains (`hushh.si`, `hussh.ai`, `hushh.ai`) serve solely as compatibility or `301`-redirect aliases once OAuth callbacks and mobile origins are verified on `.si`.

For One, use `https://one.hussh.si` for new production entry links. The
[app origin activation checklist](configuration/env-and-secrets.md#connector-oauth-across-app-origins)
governs the three aliases. Keep authentication, installed-app associations
and pending provider returns on their registered origins.

The architecture meaning is defined in [System Architecture](../architecture/system.md): `hussh` is the governed host where human authority, private information, AI agents, apps, and consented access connect through scoped, auditable infrastructure.

Founder-facing copy may also use `hu_ssh` or `SSH for humans` as a metaphor for the same trust handshake: ask for a named scope, approve it explicitly, and audit what happened. That metaphor does not replace `Human Secure Socket Host` as the canonical expansion.

This contract does **not** rename code, package names, CLI commands, repo slugs, immutable cloud project IDs, env vars, bundle IDs, or service identifiers. Those remain literal compatibility surfaces.

## Public Brand Rule

Use lowercase **`hussh`** in brand and product prose (or title-case `Hussh` at sentence starts, headings, diagram labels, and notification `proseTargets` where capitalization is required; never `Hushh`) across:

1. root docs
2. `docs/` architecture, operations, vision, and guide prose
3. maintained package-local docs when speaking in product or architecture language
4. `.agents/` skills, subagents, workflow packs, and contributor-facing automation prose
5. shared founder, board, or partner-facing technical artifacts unless the user requests a different one-off treatment

## Compatibility Rule

Keep the literal compatibility identifier unchanged when the reader must copy, invoke, or match a real runtime surface exactly.

This includes:

1. `./bin/hushh`
2. `hushh-webapp`
3. `consent-protocol`
4. `@hushh/mcp`
5. repo and org slugs such as `hushh-labs/hushh-research`
6. environment variables such as `HUSHH_DEVELOPER_TOKEN`
7. package names, bundle IDs, app IDs, native plugin names, class names, logger names, cache dirs, table names, server names, and service names
8. deployed hostnames and URLs
9. message or protocol identifiers such as `hushh:*`, `hushh://...`, `hushh-consent`, and `hushh-mcp`
10. header names such as `X-Hushh-Consent` and `X-Hushh-Client-Version`

When prose needs both the public name and the exact identifier, lead with the public name and map back immediately.

Examples:

- `Hussh uses the repo-level CLI surface exposed as ./bin/hushh.`
- `The Hussh developer lane is implemented today through /api/v1, the hosted MCP endpoint, and @hushh/mcp.`
- `The Hussh mobile shell depends on compatibility identifiers such as HushhVault and HushhConsent in native code and docs examples.`

## Classification Model

Classify remaining `hushh` / `Hushh` occurrences using these buckets:

1. `public-brand prose`
2. `compatibility identifier`
3. `copy-sensitive runtime string`
4. `internal safe rename`
5. `needs manual review`

Default handling:

1. rewrite `public-brand prose` to `hussh` (or `Hussh` at sentence starts, headings, diagram labels, and notification `proseTargets`)
2. preserve `compatibility identifier` exactly
3. preserve `copy-sensitive runtime string` unless a dedicated migration or alias plan exists
4. rewrite `internal safe rename` only when the change is clearly non-breaking
5. route ambiguous cases to manual review instead of search-and-replace

## Diagram And Shared-Artifact Rule

Branding and reference hygiene must stay aligned:

1. canonical docs use `hussh` in brand/product prose (and `Hussh` where title-case headings, sentence starts, or diagram labels require it)
2. shared artifacts must use shareable GitHub `blob/main` links for canonical references
3. local filesystem paths, `file://` links, and machine-specific absolute paths must not appear in shareable HTML/PDF artifacts
4. diagram labels should use `hussh` or `Hussh` unless they are quoting a literal runtime identifier

## Rebrand Note

The repository was originally documented under the `Hushh` public name. Maintained docs, skills, subagents, and workflows now use `hussh` (`Hussh` in title-case contexts) and never `Hushh` outside literal compatibility identifiers.

Compatibility identifiers are intentionally preserved so the docs stay operationally correct while the broader engineering rebrand remains separate.

## Enforcement

This contract is enforced through:

1. [Documentation Standard](../development/documentation.md)
2. `node scripts/verify-doc-brand.cjs`
3. `node scripts/verify-shareable-links.cjs`

## Related References

1. [Documentation Standard](../development/documentation.md)
2. [Brand Rebrand Classification](./hussh-rebrand-classification.md)
3. [Product Terminology](../product/terminology.md)
