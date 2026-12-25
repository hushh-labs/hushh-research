## 2b. Read the failure signal before you believe its name

A failure's *label* is a design choice someone made; it is not evidence. Three specific
traps, each of which cost us real time:

- **Fallback classifications lie about their cause.** `runtime_mount_missing` is the
  *default* the dev lane emits when the parity report is empty, and
  `semantic_verifier_failed` fires when no report was produced at all. Neither means what
  its name says. We reported a broken dev environment to the board for two weeks on the
  strength of a label that actually meant "a script exited before writing its report".
  **Read the code that emits the classification before repeating it.**
- **Timing is a diagnostic.** A step that fails in ~1 second did not reach the network. That
  is argument parsing, config validation, or a missing binary - not an API or credentials
  problem. A step that fails after ~30s is doing real work. Check the duration before
  forming a hypothesis; it eliminates whole categories for free.
- **Green on the run is not green on the thing.** The workflow reporting success and the
  service actually serving your code are two different claims. Verify deployed revision,
  response *content*, and that flag-gated surfaces are still dark.
- **The worst failure signal is no signal.** A hang has no label to misread. Bumping
  `DB_VERSION` on our IndexedDB service would have blocked forever, because `openDb()`
  never closed its connections and an upgrade waits on every open handle - the promise
  simply never settles. Anything that waits on a resource being released (schema upgrades,
  advisory locks, connection pools, file handles) fails this way. When something is *slow*
  rather than *wrong*, ask what it is waiting for and who was supposed to let go.

## 2c. Unversioned interfaces between config and code

The dev lane runs its **workflow definition from `main`** while running the **script that
workflow invokes from the deployed SHA**. Those two travel independently, so a flag added
to the invocation in `main` breaks every in-flight branch whose copy of the script does not
yet parse it - instantly, with a misleading label.

Generalise the check: whenever configuration and the code it drives come from different
refs, versions, or repositories, that seam is unversioned and will skew. Ask where the
caller comes from, where the callee comes from, and whether anything forces them to agree.
The same question applies to generated contracts: editing an emitted file instead of its
authored source is a change that silently disappears on the next regeneration. Engineering
lanes are authored only under `.agents/subagents/`; vendor projections are retired.

## 2c-i. A module-level import is a graph, not a line

Adding `from x.contract import Thing` at the top of a module looks like importing one name.
It is not: Python runs `x`'s package `__init__` first, and whatever *that* eagerly imports,
and whatever *those* import. A registration `__init__` that eagerly pulls its handlers can
reach back into the very module that triggered it while that module is still initializing -
a circular import whose error names a symbol (`cannot import name 'ONE_APP_NAME'`) that is
perfectly fine and has nothing to do with the real cause (§2b: read the failure, not its
label). It surfaces only at **collection** time, so the unit test you ran in isolation
passes while the full suite fails to import.

Two habits close it. Register **lazy thunks** - import the heavy dependency inside the
handler, on first use, never at package import - so a registration seam is name→thunk and
cannot cycle. And after any change to a module-level import or a package `__init__`, run a
**collection-only** pass (`pytest --co -q`) before believing anything: it is seconds, and it
is the only thing that exercises the whole import graph the way the gate will.

## 2c-ii. The tool's working directory is part of the command

A gate invoked from the wrong directory does not fail honestly - it fails *misleadingly*.
`ruff` from the repo root against a package-relative path returns `E902 No such file`, and a
governance script run from a subdir exits `127`. Both read as "the check failed" when the
truth is "the check never ran." This session burned several cycles reading a cwd artifact as
a real regression. The shell's cwd persists across calls and a prior `cd` can leave you
somewhere unexpected; a compound `cd sub && cmd` changes it for that call only. When a gate
result contradicts a green run you just saw, **suspect the cwd before the code** - re-run
with an absolute path or an explicit `cd`, and confirm the failure reproduces from the
canonical location before you touch anything.

## 2d. What actually runs is a list someone maintains, not everything you wrote

Adding a file does not add it to CI. `consent-protocol/scripts/test-ci.manifest.txt` is a
**curated allow-list** - its own header says *"Keep this list small and stable"* - so a new
test file passes locally, passes under your own `pytest` invocation, and never runs in CI at
all. The gate still goes green, because it ran the same files it ran yesterday.

This produced the worst kind of false claim made in this repo, and it recurred three times
in a single session:

> *"Verified: 14 new tests pass, protocol-check.sh exit 0 with 712 tests total."*

Both halves are true. The conjunction is false, and false in exactly the direction a reader
will take it - it invites the conclusion that the 14 are among the 712. They were not. The
file was never in the manifest, so the second number was measured on a suite that had never
seen the first.

**The signal that caught it was the number that did not move.** 712 before, 712 after. Any
time you add tests, checks, routes, or fixtures, the total is a free assertion: predict the
delta *before* running the gate, and treat a count that stayed still as a finding to
investigate rather than a suite that happens to be stable. (Registering the five files this
session added moved it 712 → 794 - that delta is the evidence, not the exit code.)

Generalise past this one file. Ask of any gate: **does it discover its work, or is it handed
a list?** Enumerated inclusion hides in manifests, allow-lists, `include:` globs, workflow
`paths:` filters, suite indexes, and route registries. Every one of them fails the same
silent way - by succeeding.
