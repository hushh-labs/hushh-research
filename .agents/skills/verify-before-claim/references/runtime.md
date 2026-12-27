## 2i. Verify WHICH build is running before you verify anything about it

Before checking whether a change works in a deployed environment, check that the
environment is running that change. Otherwise every subsequent observation is about
someone else's code, and it can be green in a way that reads as your work succeeding.

Observed 2026-08-13: a branch had six merged phases of work, all committed, pushed and
CI-green. The dev environment was serving `HUSHH_DEPLOY_SHA=adc0eb4bb…` - a SHA that is
not an ancestor of the branch head, missing 281 of its commits. Had a validation run
started there, the substrate seam and its production caller would have been absent, and
the failure would have looked like a code defect rather than a stale deploy.

The check costs one read. Every Cloud Run revision in this repo carries the SHA as an
env var, put there for exactly this purpose:

```bash
# from consent-protocol/ - reads HUSHH_DEPLOY_SHA off the serving revision
cd consent-protocol && uv run python -c "..."   # see consent-protocol/scripts/ops/verify_pod_journey.py --sha <sha>
git merge-base --is-ancestor <deployed-sha> HEAD   # is it even on my line?
```

**The generalisation:** an environment variable that records provenance is worthless
unless something reads it. Read it *first*, before the thing you actually came to test.

## 2j. An all-partial stream is a silent failure

A streaming model adapter yielded every chunk as a partial event and then a
content-less terminal. Every visible token still arrived, so the chat looked fine.
Underneath, the agent framework executes tools only from non-partial events and
appends only non-partial events to the session, so on that provider no tool ever
ran and memory recorded only the person's side of every conversation. Nothing
logged an error; the "answer" was the evidence that hid the defect.

The lesson: when a runtime distinguishes partial from final events, assert the
final non-partial event and what was persisted from it, never the visible text.
The proof that closed this was a real framework runner over the adapter with a fake
model: the tool must actually run, the aggregate must be stored, the partials must
not be, and the old shape must fail the same test as a negative control.
