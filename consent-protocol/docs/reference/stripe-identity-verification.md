# Stripe Identity profile verification

The KYC roster entry opens `/one/identity-verification`. Stripe collects one US
driver’s license, state-issued ID or passport, a matching selfie, and a US SSN.
The owner starts the hosted check explicitly and can leave or resume. The badge
appears on the signed-in owner’s profile and uses the backend verification state.

The Firebase-authenticated session endpoint returns a short-lived Stripe URL.
It derives the owner from the bearer token and reuses the current eligible
session. The return URL comes from `APP_FRONTEND_ORIGIN`. A return to the app
refreshes status. Stripe's result authorizes every verification state change.

| Backend route | Purpose |
| --- | --- |
| `POST /api/one/identity-verification/session` | Create or resume the owner’s hosted verification session |
| `GET /api/one/identity-verification/status` | Read owner status, a bounded retry code, and verification time. UAT retrieves the bound session from Stripe before returning. |
| `POST /api/one/identity-verification/reset` | Shared UAT testing only (404 elsewhere): redact the owner’s bound Stripe session and mark it canceled so they can verify again |
| `POST /api/one/identity-verification/webhook` | Verify the Stripe signature and reconcile the bound session |

The backend keeps only the owner’s current session reference, mode, state,
retry code, and timestamp on the actor profile. It requires a provider result
with all three checks passed, a US issuing country, and a US SSN result.
Snapshots, report fields, and session URLs stay out of application storage and
logs. Stripe’s retention and redaction apply separately to information submitted
directly to Stripe. Account deletion removes the local profile reference.
Stripe-side redaction is an operator action before local reference erasure.

Enable the backend with `STRIPE_IDENTITY_ENABLED=true`, an Identity-capable
`STRIPE_IDENTITY_SECRET_KEY`, and the endpoint-specific
`STRIPE_IDENTITY_WEBHOOK_SECRET`. Development uses test keys. Production requires live keys. For webhook-backed environments, register the endpoint for
`identity.verification_session.processing`, `verified`, `requires_input`,
`canceled`, and `redacted` (the latter four use the same event prefix).
The frontend roster entry is available in development and UAT. Production
hides it.

The shared UAT API uses the restricted live key stored as
`STRIPE_IDENTITY_UAT_LIVE_SECRET_KEY` in the UAT project. Grant the runtime
service account access to that secret. Set `STRIPE_IDENTITY_ENABLED=false`
to disable KYC. The hosted return uses `https://uat.one.hussh.ai`.

UAT fetches results for the signed-in owner's bound session on return and
on subsequent status checks. This keeps the shared Stripe account's other
Identity flows out of UAT. A prior sandbox result is replaced when the
owner starts a live session. Confirm the Stripe return and verified badge
with a signed-in live test, including the native return for native acceptance.

For repeat testing on shared UAT, the status response sets `resetAvailable`
and the KYC page shows a **Reset verification** button for a verified or
blocked check. Reset asks Stripe to redact the owner’s session (Stripe deletes
its ID and selfie data), then keeps the redacted reference as `canceled`. The
next start derives its idempotency key from that reference, so Stripe opens a
new session instead of replaying an earlier creation. A session Stripe is
still processing cannot be reset until the review finishes.

The provider integration adapts the [MIT Stripe Python redirect sample](https://github.com/stripe-samples/identity/blob/main/redirect/server/python/server.py).
The [upstream license notice](../../hushh_mcp/services/stripe_identity_sample.LICENSE.txt)
accompanies the integration.
