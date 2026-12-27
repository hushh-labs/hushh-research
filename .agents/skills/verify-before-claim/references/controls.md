## 2e. A guard that has never failed proves nothing

A green assertion has two explanations and they are indistinguishable from the exit code:
the property holds, or **the assertion cannot detect its absence**. A test written after the
fix, run once, and observed passing has never discriminated between them.

So make it fail on purpose, once, before you trust it:

- **Revert the fix and watch the guard go red.** Not "reason that it would" - run it. The
  `pwm_documents` cleanup guard was written, passed first run, and only became evidence when
  the fix was temporarily backed out and it failed with the exact sentence it was written to
  produce (`private intelligence would survive a reset: ['pwm_documents']`). That failure is
  the proof; the pass afterwards is just the consequence.
- **Prove the oracle against the known-good implementation first.** A conformance suite that
  has never run green against the *existing* engine cannot tell you the new one is correct -
  it only tells you both agree with the suite's bugs. Order matters: oracle, then port.
- **When porting or adding a platform, watch it fail against the unported one.** A parity
  test authored alongside the parity fix proves nothing about either. Written first, it
  must fail on the missing capabilities while passing for the verified baseline.
  That selectivity makes the subsequent green meaningful.

The number is a free assertion here too (§2d): a guard you expect to fail that passes
immediately is a finding, not luck.

## 2f. Interface parity is not capability parity

A contract test over a seam with N implementations usually asserts *shape*: the methods
exist, the types match, the calls return. That is worth having and it is not what the seam
promises. An implementation can satisfy every signature and still produce an artifact that
cannot do the job - the interface stays green while the platforms silently diverge.

A pod can implement every lifecycle method yet render without a hub endpoint,
consent verification key, usable model connection, or enabled turn route. Test those
capabilities at the rendered artifact, not just the method signature.

When implementations produce **differently-shaped outputs** (for example, a service descriptor and an owner-project bootstrap plan), you cannot assert parity by comparing them. Give each implementation a small
**extractor** that reduces its own shape to the same handful of semantic facts, and assert
against that reduction. Adding a platform then costs one extractor, not a rewrite - and the
assertions state capabilities in the language of the domain rather than of one vendor.

Distinguish three things explicitly, or the test becomes vacuous:
**present** (the slot exists, so the platform is configurable - it may be empty when
unconfigured), **populated** (must carry a real value), and **never inline** (must arrive by
reference). And where a platform genuinely cannot reach parity, record the divergence in the
architecture doc rather than rendering a slot that lies about what works.

For multi-cloud storage, KMS/Key Vault AAD, capability-prefix tokens, or BYOC/sandbox wire
contracts, run `./bin/hushh protocol floci` (`docs/development/quality/floci-multicloud-wire-verification.md`)
to exercise unmocked SDK/HTTP wire preconditions (`If-None-Match`, `If-Match`, `ifGenerationMatch`,
KMS AAD, prefix confinement) in seconds on loopback before waiting on slow container builds or
live cloud deploys; never use `MagicMock` wire stubs there, and never claim Tier-2 live-cloud
qualification (`execution_qualified = True`) from Tier-1.5 passes alone.

## 2g. A missing CLI is not a missing capability

`which gcloud` returning nothing does not mean there is no GCP access. It means there is
no `gcloud` binary. Those are different claims, and collapsing them produced a confident,
wrong "I cannot reach the dev project from here" in a session where an operator service-
account key with **full** access was sitting in the environment the whole time - and where
the repo already had a credentialed REST client and a read-only fleet inspector built on
it.

Two habits, both cheap:

- **Probe for the capability, not for one implementation of it.** The question is never
  "is the CLI installed" but "can this environment reach the thing". Ask the repo first:
  something that already talks to the service is the sanctioned path and tells you both
  that access exists and how it is meant to be used. `grep` for the service name before
  concluding anything about access.
- **Search the space of plausible names, not the names you expect.** The key was
  `GCP_DEPLOY_SA_KEY_B64`; the search was for `GOOGLE_*` and `GCLOUD_*`, so it found
  nothing and the nothing was read as proof. A negative result from a narrow pattern is
  evidence about the pattern, not about the world. Widen it once before believing it.

The general form: **absence of evidence gathered with one probe is not evidence of
absence.** Before reporting that a capability, credential, route, or file does not exist,
state which probe you ran, and ask whether a differently-shaped one would find it. This is
the same failure as §2d's count-that-did-not-move - a check that succeeds at looking
rather than at finding.

## 2h. "Could not look" is not "looked and it was fine"

A checker that cannot reach the thing it checks must say so, in a way a caller cannot
mistake for a pass. This is the same defect as a soft-404 in §1, one layer up: the
failure is not a wrong answer, it is a *confident* answer produced without evidence.

**It happened to the tool built to prevent it.** `trace_pod_journey.py` reports a
person's 0→1 journey across eight stages. Its summary was derived from `stopped_at`,
which only knows about FAIL - so a trace where **all eight stages were SKIPPED** (no
database credential in the environment, and a backend whose pod does not live on the
Cloud Run plane) printed:

> The journey is complete: this person has a private agent that serves.

Nothing failed. Nothing was checked either. The historical observation was recorded on 2026-08-13 with no database access.
The current regression in `test_pod_journey_trace.py` preserves the unread-state check
using the supported owner-project GCP path.

**The shape, and the fix:**

- A verdict vocabulary of PASS/FAIL is not enough. You need a third state for *unread*,
  and the summary must count it.
- Exit codes must distinguish all three, or a caller gating on the tool gets a pass for
  a run that read nothing. `trace_pod_journey.py` is now `0` proven / `1` blocked /
  `2` unproven.
- The same rule produced `deploy_identity_unverifiable` in
  `scripts/ci/verify-deploy-identity-provenance.py`: the deploy lane's federated identity
  may deploy but may not read IAM, so "I could not look" is the *expected* answer in some
  contexts and must never be recorded as green.

**A permission error is the most dangerous input a verifier can receive**, because it
arrives on the success path of every naive `try/except`. Handle it as its own outcome.
