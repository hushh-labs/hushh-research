/**
 * Canonical Component & Sub-Surface Cache Coherence Registry.
 *
 * Top-level App Router pages are inventoried automatically from `app/**\/page.tsx`
 * by `scripts/architecture/audit-cache-coherence.mjs`. Interactive drawers, side
 * panes, modal panels, and retained split-surfaces live inside routes without
 * their own `page.tsx`, so this registry pins their exact caching tier, TTL,
 * single-flight strategy, prewarm trigger, and lock/owner purge boundary for CI.
 */

export type ComponentCacheTier =
  | "memory-l1-swr"
  | "encrypted-indexeddb-swr"
  | "pkm-domain-resource"
  | "live-readiness-store"
  | "live-on-demand";

export interface ComponentCacheContract {
  readonly id: string;
  readonly surface: string;
  readonly componentPath: string;
  readonly cacheModulePath: string;
  readonly cacheKeys: readonly string[];
  readonly tier: ComponentCacheTier;
  readonly freshTtlClass: "short-60s" | "medium-5m" | "session" | "event-driven";
  readonly staleWindowMs: number;
  readonly singleFlight: boolean;
  readonly fingerprintGuarded: boolean;
  readonly prewarmTrigger: string;
  readonly invalidationBoundary: string;
  readonly storesSecrets: false;
}

export const COMPONENT_CACHE_REGISTRY: readonly ComponentCacheContract[] = [
  {
    id: "private-google-connectors",
    surface: "Profile > Connectors / Chat Connections Drawer (Google Workspace)",
    componentPath: "components/connections/private-google-connectors-panel.tsx",
    cacheModulePath: "lib/cache/connector-status-cache.ts",
    cacheKeys: ["PRIVATE_GOOGLE_CONNECTOR_STATUSES"],
    tier: "memory-l1-swr",
    freshTtlClass: "short-60s",
    staleWindowMs: 10 * 60 * 1000,
    singleFlight: true,
    fingerprintGuarded: true,
    prewarmTrigger: "unlock-warm-orchestrator + profile-pane prewarm",
    invalidationBoundary: "vault epoch advance, CacheService.invalidateUser, connect/disconnect mutation, explicit Check connection",
    storesSecrets: false,
  },
  {
    id: "private-stripe-connector",
    surface: "Profile > Connectors / Payments (Stripe MCP readiness)",
    componentPath: "components/agent/stripe-connector-readiness.tsx",
    cacheModulePath: "lib/cache/connector-status-cache.ts",
    cacheKeys: ["STRIPE_CONNECTOR_STATUS"],
    tier: "memory-l1-swr",
    freshTtlClass: "short-60s",
    staleWindowMs: 10 * 60 * 1000,
    singleFlight: true,
    fingerprintGuarded: true,
    prewarmTrigger: "panel open snapshot load",
    invalidationBoundary: "vault epoch advance, runtime_secrets PKM change, window focus",
    storesSecrets: false,
  },
  {
    id: "private-plaid-connector",
    surface: "Profile > Connectors / Finance (Plaid bank links)",
    componentPath: "components/connections/private-plaid-connector-group.tsx",
    cacheModulePath: "lib/pkm/pkm-domain-resource.ts",
    cacheKeys: ["PKM_DOMAIN_RESOURCE(financial)"],
    tier: "pkm-domain-resource",
    freshTtlClass: "medium-5m",
    staleWindowMs: 15 * 60 * 1000,
    singleFlight: true,
    fingerprintGuarded: true,
    prewarmTrigger: "unlock-warm-orchestrator",
    invalidationBoundary: "vault epoch advance, CacheSyncService PKM financial mutation",
    storesSecrets: false,
  },
  {
    id: "agent-chat-history-drawer",
    surface: "Left Chat History Side Pane",
    componentPath: "components/agent/agent-history-sidebar.tsx",
    cacheModulePath: "lib/agent/agent-chat-history-cache.ts",
    cacheKeys: ["hushh-owner-ui-cache:chat-history"],
    tier: "encrypted-indexeddb-swr",
    freshTtlClass: "medium-5m",
    staleWindowMs: 30 * 60 * 1000,
    singleFlight: true,
    fingerprintGuarded: true,
    prewarmTrigger: "unlock-warm-orchestrator",
    invalidationBoundary: "vault epoch advance, thread create/rename/delete mutation",
    storesSecrets: false,
  },
  {
    id: "profile-side-pane-shell",
    surface: "Right Profile Side Pane (RetainedSidePane)",
    componentPath: "components/app-ui/profile-pane.tsx",
    cacheModulePath: "lib/cache/connector-status-cache.ts",
    cacheKeys: ["ACCOUNT_IDENTITY", "PRIVATE_GOOGLE_CONNECTOR_STATUSES"],
    tier: "memory-l1-swr",
    freshTtlClass: "short-60s",
    staleWindowMs: 10 * 60 * 1000,
    singleFlight: true,
    fingerprintGuarded: true,
    prewarmTrigger: "avatar pointerenter/focus prewarm event",
    invalidationBoundary: "vault epoch advance, CacheService.invalidateUser",
    storesSecrets: false,
  },
  {
    id: "puppy-one-local-surface",
    surface: "Chat Cloud / Local (Puppy One) Cross-Slide Stage",
    componentPath: "components/agent/puppy-one-surface.tsx",
    cacheModulePath: "components/agent/agent-chat-workspace.tsx",
    cacheKeys: ["retained-dom-shell(active=false)"],
    tier: "live-on-demand",
    freshTtlClass: "event-driven",
    staleWindowMs: 0,
    singleFlight: true,
    fingerprintGuarded: false,
    prewarmTrigger: "requestIdleCallback zero-network DOM shell mount when puppyLiveOnBuild",
    invalidationBoundary: "active=false pauses device link polling; owner change remounts key",
    storesSecrets: false,
  },
  {
    id: "one-voice-readiness",
    surface: "AgentBar and Chat Composer Voice Launcher",
    componentPath: "components/agent/agent-bar.tsx",
    cacheModulePath: "lib/one-voice/readiness.ts",
    cacheKeys: ["one-voice-readiness-store"],
    tier: "live-readiness-store",
    freshTtlClass: "event-driven",
    staleWindowMs: 0,
    singleFlight: true,
    fingerprintGuarded: true,
    prewarmTrigger: "root shell boot + hosting change",
    invalidationBoundary: "auth/hosting transition",
    storesSecrets: false,
  },
  {
    id: "scope-commerce-tariff-badges",
    surface: "Consent Center & Connectors Scope Pricing Badges",
    componentPath: "components/consent/scope-tariff-editor.tsx",
    cacheModulePath: "lib/services/scope-commerce-service.ts",
    cacheKeys: ["tariffCatalog"],
    tier: "memory-l1-swr",
    freshTtlClass: "medium-5m",
    staleWindowMs: 10 * 60 * 1000,
    singleFlight: true,
    fingerprintGuarded: true,
    prewarmTrigger: "batched tariffCatalog SWR",
    invalidationBoundary: "CacheSyncService.onConsentMutated + CONSENT_STATE_CHANGED_EVENT",
    storesSecrets: false,
  },
] as const;
