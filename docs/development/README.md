# Development

[Documentation](../README.md)

Clone the repository, bootstrap your local environment, and verify every contract your change touches before opening a pull request.

## Visual Map

```mermaid
flowchart TB
  setup["1. Bootstrap Locally"]
  locate["2. Locate Owning Module"]
  change["3. Implement & Test"]
  pr["4. Open PR & Pass CI"]
  queue["5. Merge Queue Validation"]

  setup --> locate
  locate --> change
  change --> pr
  pr --> queue
```

## Developer guides

| Goal | Start here |
| --- | --- |
| Set up your machine and local services | [Getting started](guides/getting-started.md) · [Environments](../operations/environments.md) |
| Orient across the monorepo | [Repository map](repository-map.md) · [Architecture modules](../architecture/README.md#modules) |
| Contribute and pass PR checks | [Contributor guide](../../contributing.md) · [Testing](../../TESTING.md) · [PR checklist](quality/pr-impact-checklist.md) |
| Read API, route, cache, and native contracts | [Technical references](references.md) · [Web & mobile docs](../../hushh-webapp/docs/README.md) · [Backend docs](../../consent-protocol/docs/README.md) |
| Author or update documentation | [Documentation standard](documentation.md) |
| Keep local disk and worktrees healthy | [Worktree and dependency hygiene](worktree-and-dependency-hygiene.md) |
| Work with the coding-agent framework | [Engineering principles](engineering-principles.md) · [`.agents` guide](../../.agents/README.md) · [Framework checks](agents/README.md) |

> [!NOTE]
> Release permissions, branch governance, and deployment runbooks live under [Operations](../operations/README.md).

## Further reading

- [Guides Index](guides/README.md)
- [hussh Mobile Index](mobile/README.md)
- [Quality and Design System Index](quality/README.md)
- [Streaming Index](streaming/README.md)

<details>
<summary><strong>For coding agents: pre-PR verification entrypoints</strong></summary>

- Route recurring tasks via `./bin/hushh agents route-task <workflow-id>`.
- Run `./bin/hushh docs verify` for doc edits, `npm run typecheck && npm run verify:ui-contracts` for frontend edits, and `pytest` + `mypy --config-file pyproject.toml --ignore-missing-imports` for backend edits before pushing.
- For multi-cloud storage, KMS custody, capability-prefix, or sandbox/BYOC changes, run `./bin/hushh protocol floci` ([Floci wire verification](quality/floci-multicloud-wire-verification.md)) before container builds or live cloud qualification.

</details>
