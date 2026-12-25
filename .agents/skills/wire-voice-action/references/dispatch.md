## Step 1 - pick the dispatch path

Walk this in order; stop at the first `yes`.

**1. Does this need a specialist sub-agent's judgment, not a direct
mutation?** (Location reasoning, a domain agent that plans multi-step work.)
→ It's a delegate. Set `delegate_agent_id` on the contract action and add an
entry to `_DELEGATE_TOOL_BY_AGENT_ID` in `action_tools.py` (e.g.
`agent_location → ask_location_agent`) if one doesn't exist for that agent
yet. `run_app_action` refuses and redirects the model to call the specialist
tool directly - the contract action_id itself is never the thing that runs.

**2. Can this mutate/read through the backend service layer with no browser
round trip at all?** - the same criteria the existing set was built on
(`BACKEND_DIRECT_ACTION_IDS`, `action_tools.py:300-329`, comment worth
reading verbatim): *no client-only secret* (nothing that needs live-coordinate
encryption or other client-held key material) and *no editable draft state*
(nothing a person picks, reviews, and reconsiders before confirming - that
belongs on screen, not decided blind in one spoken turn). Portfolio/holdings
reads and most direct mutations (leave a circle, remove a connection, approve
a request) qualify; anything with a multi-field draft (editing an advisor
package, composing a message) does not.
→ Add the action_id to `BACKEND_DIRECT_ACTION_IDS`, implement
`_execute_backend_direct_mutation`'s branch calling the same service class
the REST endpoint already calls (or a new method on it, if the capability is
new). `execution_target.path: "voice_tool"`.
  - **A spoken "yes" is never the confirmation gate.** `run_app_action` deletes a
    model-supplied `confirmed` slot before dispatch, for every id in
    `_GOVERNED_LEDGER_CONFIRMATION_ACTION_IDS` and every `confirm_required`
    action, because a model reporting that it heard a yes is not authority.
    Confirmation is minted by the directive ledger after the person taps the
    card the app renders. `BACKEND_DIRECT_VERBAL_CONFIRMATION_IDS` still exists
    but is a retained compatibility seam, NOT a pattern to copy:
    `_execute_backend_direct_mutation` raises `AssertionError` for anything in
    the governed-ledger set, and `_run_backend_direct_action` returns `blocked`.
  - **If nothing on screen can run the directive, mount a global handler; do not
    fall back to a spoken yes.** An action routed through the ledger with no
    mounted handler is not a safe no-op, it is a dead end: the agent offers the
    capability, the person confirms it, and nothing happens with no error to say
    so. `hushh-webapp/components/agent/global-consent-action-handlers.tsx` is the
    worked example, mounted app-wide from `app/providers.tsx` for all four
    `consent.*` actions, which is why the consent lifecycle completes in chat
    from any screen. Pair it with a test that fails when a governed action has no
    handler.
  - If it's backend-direct only when a specific slot is present (e.g. a
    person was actually named, vs. "whatever's selected in the composer" -
    see `BACKEND_DIRECT_WHEN_PERSON_NAMED_ACTION_IDS`), write that
    conditional explicitly; don't assume all-or-nothing.
  - `_is_backend_direct()` is the one predicate every eligibility check must
    agree on - if you add a new backend-direct action, nothing else needs to
    change here; this predicate is already the single source of truth three
    call sites share.

**3. Is the actual work already done by something on screen when a person
taps a button?** (Opens a dialog, calls an existing frontend service that
itself talks to the backend, mutates local component state.)
→ `local_handler`. Register it with
`useLocalOnboardingActionHandler(actionId, handler)` in the component that
already owns the tap handler - do not write a parallel implementation, call
the same function the tap does. `execution_target.path: "local_handler"`.
This is also what `"control"` means (a directly-tapped UI control, same
dispatch, different label) - prefer `"local_handler"` for new work; `"control"`
was, once, silently accepted-but-unrouted for a stretch (#6122, an omission
from the accepted-path union), and there's no upside to the separate label.

**4. Is this just "navigate somewhere via a name a frontend command
dispatcher already recognises"** (`"analyze"`, `"import"`, `"history"`,
`"dashboard"`, `"home"`, `"profile"`, `"consent"`)?
→ `kai_command`, resolved by `executeKaiCommand` in
`hushh-webapp/lib/finance/command-executor.ts` - a plain string switch, every
branch a `router.push`, no fetch calls anywhere in it. This is really
navigation wearing an action's clothes (`analysis.start`'s "analyze" command
just routes to the analysis preview; the actual backend analysis call happens
inside that page's own existing data-fetching, same as a tap would trigger).
Only reach for this if you're extending an existing named command's
behavior - inventing a brand new one for a single action is very likely a
sign you wanted `local_handler` or `voice_tool` instead.

If none of these fit, stop and ask a person - don't force it into the closest
option. A wrong dispatch path either silently no-ops (falls through
`executeAgentGatewayAction`'s branches to `blocked: "voice_tool_not_available"`)
or runs through a path whose guarantees don't match what the action actually
needs.
