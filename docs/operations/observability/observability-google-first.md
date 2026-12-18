# Google-First Observability (Governed Baseline)

[Operations](../README.md)

## Visual Context

Canonical visual owner: [Observability Architecture Map](./observability-architecture-map.md). Use that map for the top-down system view; this page is the narrower implementation and operator contract beneath it.

This document captures the implemented Kai observability model across GA4, Firebase Analytics, direct web tagging, BigQuery export, and dashboard verification.

## Policy Defaults

These are the non-negotiable reporting rules for the current system:

1. Production is the only canonical business-reporting surface.
2. UAT is export-enabled for instrumentation validation only, not for core growth KPI reporting.
3. UAT and production share one Firebase identity plane, but pre-production analytics must not pollute production analytics.
4. The analytics sink is selected by the active web measurement ID or the native Firebase app stream, not by the auth token issuer.
5. GA4 collects metadata-only events and owns configuration validation.
6. BigQuery modeled views are the KPI source of truth.
7. Looker Studio is the presentation layer for approved BigQuery results, not the source of truth.
8. GA UI cards are for configuration spot checks, DebugView, and Realtime validation only.
9. `HushhVoice` remains on the production property for now, but is explicitly excluded from Kai growth models and from the production BigQuery export link.
10. Authenticated web, iOS, and Android sessions bind only the same salted 32-character analytics User-ID; email, display name, phone number, and raw Firebase UID must never enter GA4 or `dataLayer`.
11. Analytics transports are mutually exclusive: browser sessions use direct `gtag`/`dataLayer`, while Capacitor iOS and Android sessions use only the native Firebase Analytics adapter.

## Scope

- Product analytics:
  - web uses direct GA tagging through `gtag`
  - GTM-compatible `dataLayer` pushes remain available, but GTM is optional
  - native uses Firebase Analytics through the Capacitor plugin
- Growth analytics:
  - explicit `investor` and `ria` funnels
  - BigQuery-backed modeled reporting
- Operational observability:
  - frontend request instrumentation through `api_request_completed`
  - backend request correlation with `x-request-id`
  - structured backend request summaries
- Information observability:
  - Cloud SQL health checks and structured aggregate-only summaries

## Environment and Property Topology

### Production

- GA4 property: `526603671`
- property label: `hushh-pda`
- BigQuery export link present: yes
- BigQuery link project: `hushh-pda`
- BigQuery link export mode:
  - daily export: enabled
  - streaming export: enabled

Primary Kai streams:

| Surface | Stream ID | Identifier |
| --- | --- | --- |
| Android | `13694989021` | Firebase app `1:1006304528804:android:e38e29d91ba817aecfd931` |
| iOS | `13695001361` | Firebase app `1:1006304528804:ios:eb2720b5eda7da4bcfd931` |
| Web | `13695004816` | Measurement ID `G-2PCECPSKCR` |

Extra stream present on property:

| Surface | Stream ID | Identifier | Reporting policy |
| --- | --- | --- | --- |
| HushhVoice iOS | `13702689760` | Firebase app `1:1006304528804:ios:fc1e5fd477d3f757cfd931` | Exclude from Kai growth models and from the current BigQuery export link |

### UAT

- GA4 property: `533362555`
- property label: `hushh-pda-uat`
- BigQuery export link present: yes
- BigQuery link project: `hushh-pda-uat`
- BigQuery link export mode:
  - daily export: enabled
  - streaming export: enabled

Primary Kai streams:

| Surface | Stream ID | Identifier |
| --- | --- | --- |
| iOS | `14383415557` | Firebase app `1:745506018753:ios:efea0fede200b1d1778b40` |
| Web | `14383500973` | Measurement ID `G-H1KGXGZTCF` |
| Android | `14383555179` | Firebase app `1:745506018753:android:7d6bed4640373c95778b40` |

Native release note:

1. Public App Store and Play Store builds are production analytics surfaces.
2. UAT TestFlight 2.0.0 (173) was packaged with the shared Firebase project. The 5 November export showed earlier UAT iOS `one_location_journey_action` events in the production iOS stream even though their event environment was `uat`.
3. The UAT iOS build stages the dedicated Analytics app as the default plist before the SDK starts. Native Auth and Google OAuth use the separate shared-project Firebase app and notification registration explicitly requests the shared FCM sender. Archive verification checks both bundled identities. On a local Mac, the UAT Analytics plist goes under `hushh-webapp/.env.local.d/ios/uat-analytics/`; the existing shared native plist remains at its normal location. The TestFlight build retrieves the dedicated client config through its existing UAT workload identity.
4. iOS acceptance requires the exact TestFlight build on a real iPhone, an existing tester signed in through shared Firebase Auth and admitted by the UAT backend, and a delivered UAT push via the shared sender. Open the Location Circle tab and verify `one_location_journey_action` on UAT iOS stream `14383415557` for that build and test window. Use Firebase DebugView when available on the test device, or a stream-filtered GA report after processing. Keep scheduled reporting paused.

### BigQuery target datasets

When GA4 export materializes normally, the dataset name must be:

- production: `analytics_526603671`
- uat: `analytics_533362555`

Current operator note:

- the GA Admin API confirms both BigQuery links exist
- project-side `bq ls` still needs to show the GA-managed export datasets and event tables before dashboards should be cut over
- do not point dashboards at legacy aliases like `analytics_prod` or `analytics_staging`

## Identity vs Analytics Sink

The runtime now uses one Firebase web/app configuration per environment surface. That still does not change the analytics sink.

Sink selection rules:

1. Web analytics sink is selected by the active measurement ID resolved in:
   - `hushh-webapp/lib/firebase/config.ts`
   - `hushh-webapp/lib/observability/env.ts`
2. Native analytics sink is selected by the Firebase app that is compiled into the iOS/Android build and linked to the GA4 property stream.
3. Backend auth verification uses that same Firebase project without affecting the GA4 property that receives product events.

Required proof of separation:

1. UAT web HTML must resolve `G-H1KGXGZTCF`.
2. UAT native validation must use a TestFlight/internal-track or dev-device build that resolves the UAT Firebase app IDs above. Current store builds are production-facing.
3. UAT validation traffic must appear in UAT DebugView and stay absent from production DebugView for the same test session.
4. Production dashboard SQL must read only from `analytics_526603671`.

See also:

- [env-and-secrets.md](../configuration/env-and-secrets.md)
- [analytics-verification-contract.md](../../development/quality/analytics-verification-contract.md)

## Event Contract

### Canonical business events

- `growth_funnel_step_completed`
- `investor_activation_completed`
- `ria_activation_completed`

Canonical feature events:

- `market_insights_loaded`
- `portfolio_viewed`
- `recommendation_viewed`
- `marketplace_profile_viewed`

### Allowed growth params

- `journey`
- `step`
- `entry_surface`
- `auth_method`
- `portfolio_source`
- `workspace_source`
- `env`
- `platform`
- `event_category`
- `app_version`

Standard investor funnel step values:

- `entered`
- `auth_completed`
- `vault_ready`
- `onboarding_completed`
- `portfolio_ready`

Standard RIA funnel step values:

- `entered`
- `auth_completed`
- `profile_submitted`
- `request_created`
- `workspace_ready`

Activation policy:

1. `investor_activation_completed` is the terminal investor conversion event.
2. `ria_activation_completed` is the terminal RIA conversion event.
3. Activation must not be modeled as a normal `step = activated` funnel step.

Shared category policy:

- `event_category = funnel` for growth funnel and activation events
- `event_category = feature` for high-intent product events
- `event_category = system` for request, account, consent, auth, Gmail, and runtime health events

### Key events configured in GA4

Configured on both production and UAT:

- `investor_activation_completed`
- `ria_activation_completed`

### Event-scoped custom dimensions configured in GA4

Configured on both production and UAT:

- `journey`
- `step`
- `entry_surface`
- `auth_method`
- `portfolio_source`
- `workspace_source`
- `env`
- `platform`
- `event_category`
- `app_version`

Custom-dimension policy:

1. Keep dimensions event-scoped unless there is a defensible reason to expand scope.
2. Do not create a custom dimension when a predefined GA dimension already exists.
3. Keep the set minimal; this is a governed reporting surface, not a dumping ground for raw metadata.

## Implemented in Code

### Frontend (`hushh-webapp`)

Shared observability surfaces:

- `lib/observability/events.ts`
- `lib/observability/schema.ts`
- `lib/observability/client.ts`
- `lib/observability/growth.ts`
- `lib/observability/route-map.ts`
- `lib/observability/adapters/web-gtm.ts`
- `lib/observability/adapters/native-firebase.ts`
- `lib/observability/request-id.ts`

Cross-surface identity:

- `hushh-webapp/lib/observability/identity.ts` derives the same salted analytics User-ID from the Firebase UID on web, iOS, and Android.
- web binds it through `gtag('set', { user_id })`; native binds it through `FirebaseAnalytics.setUserId`.
- identity changes are serialized and stale web retries are cancelled so a prior account cannot overwrite a later sign-out or account switch on a shared device.
- profile PII is not an analytics identity input and is never copied into event payloads or user properties.

Web transport:

- root layout injects `gtag` whenever a valid measurement ID exists:
  - `hushh-webapp/app/layout.tsx`
- placeholder GTM IDs and placeholder measurement IDs are rejected:
  - `hushh-webapp/lib/observability/env.ts`
- web uses direct GA tagging as the primary path and keeps `dataLayer` pushes for optional GTM compatibility:
  - `hushh-webapp/lib/observability/adapters/web-gtm.ts`
- the web adapter rejects Capacitor native runtimes even though their WebView exposes `window`; this prevents one native event from being emitted to both the web stream and the native Firebase stream
- Capacitor static builds also omit the gtag and GTM loader scripts entirely, preventing automatic web-stream sessions or page events from being created inside the native WebView

Growth emitters:

- auth:
  - `hushh-webapp/components/onboarding/AuthStep.tsx`
- vault unlock:
  - `hushh-webapp/lib/vault/vault-context.tsx`
- Kai onboarding:
  - `hushh-webapp/app/kai/onboarding/page.tsx`
- portfolio-ready:
  - `hushh-webapp/lib/finance/brokerage/use-portfolio-sources.ts`
- analysis activation:
  - `hushh-webapp/app/kai/analysis/page.tsx`
  - `hushh-webapp/components/finance/debate-stream-view.tsx`
- high-intent feature views:
  - `hushh-webapp/components/finance/views/dashboard-master-view.tsx`
  - `hushh-webapp/app/kai/analysis/page.tsx`
- RIA onboarding/request/workspace activation:
  - `hushh-webapp/components/app-ui/top-app-bar.tsx`
  - `hushh-webapp/app/ria/onboarding/page.tsx`
  - `hushh-webapp/app/marketplace/ria/page-client.tsx`
  - `hushh-webapp/lib/services/ria-service.ts`
  - `hushh-webapp/components/ria/use-ria-client-workspace-state.ts`

Operational emitters:

- page views:
  - `hushh-webapp/components/observability/route-observer.tsx`
  - `hushh-webapp/lib/observability/client.ts`
- API request summaries:
  - `hushh-webapp/lib/observability/client.ts`
  - `hushh-webapp/lib/services/api-service.ts`
- phone verification:
  - `hushh-webapp/components/auth/phone-verification-flow.tsx`
- Gmail/account/profile operations:
  - `hushh-webapp/lib/services/gmail-receipts-service.ts`
  - `hushh-webapp/lib/services/account-service.ts`
  - `hushh-webapp/lib/services/vault-method-service.ts`

One feature-outcome policy:

1. Gmail web and native OAuth emit the same start and completion stages.
2. A Gmail sync request, an accepted queue job, and a terminal sync outcome are separate facts and must not be added as one KPI.
3. Memory, Wallet, Calendar, and KYC action events emit `success`, `expected_error`, or `error` without content or identifiers.
4. CRM mutation events are development-only and remain excluded from public production KPIs.
5. Runtime schema validation rejects undeclared action/result values even if a dynamic caller bypasses TypeScript.

### Backend (`consent-protocol`)

- request middleware:
  - `consent-protocol/api/middlewares/observability.py`
- server wiring:
  - `consent-protocol/server.py`
- SSE lifecycle logging:
  - `consent-protocol/api/routes/finance/stream.py`
  - `consent-protocol/api/routes/finance/portfolio.py`
- information health checks:
  - `consent-protocol/scripts/observability/db_data_health.py`

## Reporting Policy

### Production dashboard

Production dashboards must:

1. read only from `analytics_526603671`
2. exclude `HushhVoice` stream `13702689760`
3. use modeled SQL, not raw GA cards, for conversion and funnel KPIs
4. expose Looker Studio tiles only from approved BigQuery modeled results

### UAT validation

UAT queries may use `analytics_533362555`, but only for:

1. instrumentation validation
2. DebugView parity checks
3. export-materialization checks
4. pre-production funnel sanity checks

UAT information must not be treated as canonical business reporting.

## Verification Contract

The maintained proof ladder lives in:

- [analytics-verification-contract.md](../../development/quality/analytics-verification-contract.md)

Minimum repo verification:

```bash
cd hushh-webapp
npm run verify:analytics
npm run audit:analytics-sandbox
npm run smoke:analytics:uat
cd ..
./bin/hushh docs verify
```

Full governed verification bundle after a deployed UAT web journey:

```bash
cd hushh-webapp
npm run verify:analytics:governed
```

This bundle is expected to fail until GA Admin API config, GA Information API event availability, BigQuery export/materialization, and docs verification all agree. A zero activation rate is accepted as real only after a fresh UAT web journey emits `growth_funnel_step_completed` and `investor_activation_completed` with `journey`, `step`, `platform`, `entry_surface`, `app_version`, and `event_category`.

Route and smoke policy:

1. `npm run verify:analytics` includes a strict all-routes route-ID test; first-party `app/**/page.tsx` routes must not resolve to `unknown`.
2. `npm run smoke:analytics:uat` is the deployed UAT web proof. It reuses the existing reviewer test fixture through maintainer-only `REVIEWER_UID` and `REVIEWER_VAULT_PASSPHRASE`, validates `G-H1KGXGZTCF`, rejects production measurement leakage, and fails if the real app journey does not emit the required events or direct GA4 collect handoff for the required UAT events.
3. UAT smoke never fabricates GA4 events and never creates Firebase users, reviewer users, app environments, or one-off analytics fixtures.
4. After the cold `/login` boot, protected-route smoke navigation must use Next client navigation so the in-memory vault key is not lost by full page reloads.
5. Missing credentials, missing seeded portfolio state, or absent recommendation events are gate failures; fix or reseed the existing reviewer test fixture instead of minting another account.
6. Shared reviewer automation blocks external telemetry by default. The canonical analytics smoke opts in through an in-memory bridge flag that is honored only on `uat.one.hushh.ai`; the same flag remains blocked on production and local hosts.

Sandbox audit policy:

1. `npm run audit:analytics-sandbox` is the non-reporting validation path for web transport.
2. It validates representative investor and RIA journeys locally, captures client-side dispatch latency for `dataLayer` and direct `gtag`, and writes report artifacts into `tmp/`.
3. It must be used before declaring local or pre-release analytics wiring healthy when the current build has not yet been deployed.
4. It does not replace DebugView or BigQuery checks after deployment; it only proves the pre-release transport contract without polluting GA4 numbers.

Maintained query surface:

- [ga4_growth_dashboard_queries.sql](../../../consent-protocol/scripts/observability/ga4_growth_dashboard_queries.sql)

The query layer must cover:

1. investor funnel
2. RIA funnel
3. activation conversion rate
4. attribution quality
5. platform mix
6. feature engagement
7. missing-param and instrumentation health
8. information freshness

## Operator-Owned Manual Surfaces

These remain manual or semi-manual even when repo-side instrumentation is correct:

1. GA4 property access management for the growth team
2. DebugView enablement on specific devices and browsers
3. BigQuery export-link creation and re-verification
4. Firebase artifact refresh if native analytics stops mapping to the expected property streams
5. final Looker Studio connection to modeled BigQuery results

## External Best-Practice Basis

These standards are aligned to official Google and Firebase guidance:

- Firebase multi-environment guidance:
  - https://firebase.google.com/docs/projects/dev-workflows/overview-environments
  - https://firebase.google.com/docs/projects/dev-workflows/general-best-practices
  - https://firebase.google.com/docs/projects/multiprojects
- GA4 BigQuery export schema and dataset naming:
  - https://support.google.com/analytics/answer/7029846
- GA4 BigQuery export setup:
  - https://support.google.com/analytics/answer/9823238
- DebugView for instrumentation validation:
  - https://firebase.google.com/docs/analytics/debugview
  - https://firebase.google.com/docs/analytics/get-started
- Event-scoped custom dimensions:
  - https://support.google.com/analytics/answer/14239696
- Event naming and reserved parameter rules:
  - https://support.google.com/analytics/answer/13316687
