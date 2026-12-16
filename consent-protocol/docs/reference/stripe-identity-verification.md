# Stripe Identity profile verification

The KYC roster entry opens `/one/identity-verification`. Stripe collects one US
driver’s license, state-issued ID or passport, a matching selfie, and a US SSN.
The owner starts the hosted check explicitly and can leave or resume. The badge
appears on the signed-in owner’s profile and uses the backend verification state.

The Firebase-authenticated session endpoint returns a short-lived Stripe URL.
It derives the owner from the bearer token and reuses the current eligible
session. The return URL comes from `APP_FRONTEND_ORIGIN`. A return to the app
refreshes status. It does not change verification state.

| Backend route | Purpose |
| --- | --- |
| `POST /api/one/identity-verification/session` | Create or resume the owner’s hosted verification session |
| `GET /api/one/identity-verification/status` | Read owner status, a bounded retry code, verification time, and the repeated-failure flag |
| `POST /api/one/identity-verification/webhook` | Verify the Stripe signature and reconcile the bound session |

The backend keeps only the owner’s current session reference, mode, state,
retry code, and timestamp on the actor profile. It requires a provider result
with all three checks passed, a US issuing country, and a US SSN result.
Snapshots, report fields, and session URLs stay out of application storage and
logs. On a failed check, the status service looks for two distinct failed
reports in the current Stripe session. It reads at most two reports and returns
only a boolean. If that history is unavailable, the saved failed-check state
still loads. Stripe’s retention and redaction apply separately to information submitted
directly to Stripe. Account deletion removes the local profile reference.
Stripe-side redaction is an operator action before local reference erasure.

Enable the backend with `STRIPE_IDENTITY_ENABLED=true`, an Identity-capable
`STRIPE_IDENTITY_SECRET_KEY`, and the endpoint-specific
`STRIPE_IDENTITY_WEBHOOK_SECRET`. Development and UAT use test keys. Production requires live keys. Register the webhook on the backend for
`identity.verification_session.processing`, `verified`, `requires_input`,
`canceled`, and `redacted` (the latter four use the same event prefix).
The roster, Profile, and Account Identity use the same five status labels.
The workspace shows a separate **Unavailable** screen when the endpoint is
offline. Only the authenticated backend’s verified state can display the real
badge and date. The frontend roster entry is available in development and UAT.
Production hides it. The shared UAT API reads the two dedicated secrets from the UAT
project using its runtime service account. Provisioning both enables Identity
on that service unless `STRIPE_IDENTITY_ENABLED=false` is set explicitly.
Use a single Stripe sandbox for the test API key and the webhook at
`https://api.uat.hushh.ai/api/one/identity-verification/webhook`.
Grant the shared UAT runtime service account access to those two secrets.
Test the Stripe return, webhook and verified badge in UAT, including the
native return before claiming native acceptance.

The Test KYC panel uses synthetic steps and a separately labelled demo badge.
It can simulate processing, failed checks, repeated failures, cancellation,
unavailability, and a dated approval. Demo results stay in the signed-in
browser tab.

Dev uses a separate Stripe sandbox. In `hushh-pda-dev`, provision
`STRIPE_IDENTITY_SECRET_KEY` with an Identity-capable test key and
`STRIPE_IDENTITY_WEBHOOK_SECRET` with the signing secret of the Dev backend
webhook registered in that sandbox. Grant the Dev Cloud Run runtime service
account access to both. Add the two secret bindings and
`STRIPE_IDENTITY_ENABLED=true` together through the Dev deployment configuration
after both secret versions are ready. The standard deploy replaces environment
and secret bindings, so a manual service override can be lost on the next deploy.

The provider integration adapts the [MIT Stripe Python redirect sample](https://github.com/stripe-samples/identity/blob/main/redirect/server/python/server.py).
The [upstream license notice](../../hushh_mcp/services/stripe_identity_sample.LICENSE.txt)
accompanies the integration.
