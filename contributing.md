# Contributing to Hussh Research

Thanks for building with us.

The public contributor model is intentionally small:

```bash
git clone https://github.com/hushh-labs/hushh-research.git
cd hushh-research
./bin/hushh bootstrap
./bin/hushh terminal backend --mode local --reload
./bin/hushh web
```

If you can run that flow and understand the trust model below, you have enough context to contribute.

Choose the narrowest lane that matches the work:

- app contributor: stay in the monorepo root and use `./bin/hushh web` with `./bin/hushh terminal backend --mode local --reload`
- backend contributor: stay in the monorepo root and use `./bin/hushh terminal backend --mode local --reload`
- standalone backend contributor: use the aligned path in [consent-protocol/README.md](./consent-protocol/README.md)
- maintainer/operator: use [docs/operations/README.md](./docs/operations/README.md)

No Google Cloud access? The `local` and `uat` profiles read secrets from the project's cloud, so `./bin/hushh bootstrap` cannot hydrate them for an outside contributor. For backend work you can still run `./bin/hushh backend --mode offline`, which uses SQLite, a local reviewer login and mock AI with no cloud dependency. See [consent-protocol/OFFLINE_MODE.md](./consent-protocol/OFFLINE_MODE.md). The app itself still needs a profile from a maintainer.

## The Product Contract

Hussh is built around four invariants:

1. **Consent + scoped access**
   - sensitive access is never implicit
   - scope defines what an agent or app may do
   - auditability matters as much as capability
2. **BYOK**
   - the user holds the key boundary
   - vault keys do not become ordinary backend runtime state
3. **Zero-knowledge**
   - the server stores ciphertext and metadata, not plaintext user memory
4. **Tri-flow**
   - web, iOS, and Android stay contract-aligned for shared product capabilities

## Public Contributor Commands

Use these first:

```bash
./bin/hushh bootstrap
./bin/hushh doctor --mode local
./bin/hushh web
./bin/hushh web --mode uat
./bin/hushh native ios --mode uat
./bin/hushh native android --mode uat
```

`./bin/hushh web` defaults to `local`. Use `--mode uat` only when you explicitly want the local frontend against the deployed UAT backend.
`./bin/hushh bootstrap` also defaults to `local`.

Repo-level workflows should go through `bin/hushh`. Do not teach alternate root task surfaces in contributor docs.

The only setup truth surfaces are:

- `./bin/hushh bootstrap`
- `./bin/hushh doctor --mode <mode>`

## Contributor Contract

- First-party code in this repo is Apache-2.0.
- Every PR commit must be signed off with `git commit -s`.
- `uv` is the canonical Python toolchain for `consent-protocol`.
- `consent-protocol/requirements*.txt` remain generated runtime artifacts only; do not teach them as the install path.
- release migrations are authoritative only from `consent-protocol/db/migrations` + `consent-protocol/db/release_migration_manifest.json`

If you want a zero-setup editor path, use `.devcontainer/devcontainer.json`.

## Branch and Release Model

- Feature and fix work normally targets the protected `dev` branch.
- Maintainers select and validate changes for UAT through the governed release workflow.
- Main holds release approval and allows governed maintainer operations or hotfixes.
- Production deployment is a separate authorized operation.

See [docs/operations/releases/branch-governance.md](./docs/operations/releases/branch-governance.md) for the canonical delivery rules.

## Docs You Actually Need

- [README.md](./README.md)
- [docs/development/guides/getting-started.md](./docs/development/guides/getting-started.md)
- [docs/operations/environments.md](./docs/operations/environments.md)
- [docs/architecture/system.md](./docs/architecture/system.md)

Everything else is either deeper reference or maintainer/operator material.

## Maintainer-Only Complexity

The repo still contains maintainer concerns such as:

- subtree synchronization for `consent-protocol/`
- release/migration governance
- deep operator scripts

Those are real, but they are not part of the normal first-PR path. If you need them, use the maintainer docs under `docs/operations/`.

## PR Expectations

- before opening a PR, use [docs/development/quality/pr-contributor-readiness.md](./docs/development/quality/pr-contributor-readiness.md) as the review-ready contract
- keep changes small and explainable
- wire new helpers, components, services, routes, agents, or scripts to an existing caller, package export, generated contract, or documented devex entrypoint
- for test-only PRs, import and exercise production code; local mock-only tests do not prove the app contract
- if your PR is stacked, link the predecessor and keep each PR reviewable against `main`
- update docs when public behavior or contracts change
- do not add a second setup path when the existing one can be simplified instead
- prefer self-contained scripts and small modules over coupled one-off flows
- run the local verification surface before pushing when your change affects docs, routes, CI, native parity, or backend contracts

Common checks:
```bash
./bin/hushh agents pre-pr
./bin/hushh docs verify
cd hushh-webapp && npm run verify:docs
```

Commit signoff: `git commit -s`

## Naming Policy

Public product/docs language should use **Hussh**.

Selective Secure / Scoped / Handled-by-the-user framing is fine when it clarifies the trust boundary, but it should stay explanatory rather than replacing the product name.

Legacy `Hussh` identifiers may still exist in:

- repo and package names
- bundle IDs
- cloud services
- env keys
- native plugin/class names

Treat those as compatibility details, not public branding.

See [docs/operations/configuration/naming-policy.md](./docs/operations/configuration/naming-policy.md) for the current rename boundary.
