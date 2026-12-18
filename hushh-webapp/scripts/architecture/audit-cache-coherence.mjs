#!/usr/bin/env node

import fs from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import process from "node:process";
import { readRouteCacheSource } from "./cache-source-evidence.mjs";

const appRoot = process.cwd();
const repoRoot = path.resolve(appRoot, "..");
const identityVerificationRoute = "/one/identity-verification";
const outputPath = path.join(
  appRoot,
  "cache-coherence-screen-manifest.generated.json",
);

function toPosixPath(filePath) {
  return filePath.split(path.sep).join("/");
}

function read(filePath) {
  return fs.readFileSync(filePath, "utf8");
}

function readJson(filePath) {
  return JSON.parse(read(filePath));
}

function walkFiles(dir, predicate, results = []) {
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(fullPath, predicate, results);
    } else if (predicate(fullPath)) {
      results.push(fullPath);
    }
  }
  return results;
}

function routeSort(left, right) {
  if (left === right) return 0;
  if (left === "/") return -1;
  if (right === "/") return 1;
  return left.localeCompare(right);
}

function routeFromPageFile(filePath) {
  const relative = toPosixPath(
    path.relative(path.join(appRoot, "app"), filePath),
  );
  const route = relative.replace(/(?:^|\/)page\.tsx$/, "");
  return route ? `/${route}` : "/";
}

function pageFileForRoute(route) {
  const candidate = route === "/" ? "app/page.tsx" : `app${route}/page.tsx`;
  return fs.existsSync(path.join(appRoot, candidate)) ? candidate : null;
}

function routeValuesFromRoutesTs(source) {
  return [
    ...new Set(
      [...source.matchAll(/\b[A-Z0-9_]+:\s*"([^"]+)"/g)].map(
        (match) => match[1],
      ),
    ),
  ].sort(routeSort);
}

function sourceForRoute(route, contractEntry) {
  return readRouteCacheSource(route, contractEntry, { appRoot, pageFileForRoute, read });
}

function flagsForSource(source) {
  return {
    cache_service: source.includes("CacheService"),
    use_stale_resource: source.includes("useStaleResource"),
    device_cache: source.includes("DeviceResourceCacheService"),
    secure_cache: source.includes("SecureResourceCacheService") || source.includes("SecureDurableResourceService"),
    cache_sync: source.includes("CacheSyncService"),
    resource_wrapper:
      source.includes("ResourceService") ||
      source.includes("useRiaClientWorkspaceState") ||
      source.includes("getCached") ||
      source.includes("primeCached") ||
      source.includes("readCachedOrFetch"),
    direct_fetch: /\bfetch\s*\(/.test(source),
    api_service: source.includes("ApiService"),
    hushh_loader: source.includes("HushhLoader"),
    sse_or_streaming:
      source.includes("EventSource") ||
      source.includes("text/event-stream") ||
      /\bSSE\b/.test(source) ||
      source.includes("AgentRealtimeClient") ||
      source.includes("streamAgent") ||
      source.includes("apiFetchStream") ||
      source.includes("useReferralStream") ||
      source.includes("streamPortfolio"),
    native_beacon:
      source.includes("NativeRouteMarker") ||
      source.includes("NativeTestBeacon") ||
      source.includes("data-native-test-beacon"),
  };
}

function isConsentCenterRoute(route) {
  return route === "/consents" || route === "/one/consent";
}

function isFeedRoute(route) {
  return route === "/one/feed";
}

function isTodoListRoute(route) {
  return route === "/one/tasks";
}

function isConnectedSystemsRoute(route) {
  return (
    route === "/one/connected-systems" ||
    route.startsWith("/one/connected-systems/") ||
    route === "/one/profile/connected-systems" ||
    route === "/one/setup/connected-systems"
  );
}

function screenClassForRoute(route, mode, flags) {
  if (mode === "redirect") return "redirect/alias";
  if (route === "/") return "public/auth-split";
  if (
    route === "/developers" ||
    route === "/portfolio/shared"
  ) {
    return "public/static";
  }
  if (
    route === "/login" ||
    route === "/logout" ||
    route === "/register-phone" ||
    route === identityVerificationRoute ||
    route.endsWith("/oauth/return")
  ) {
    return "auth/pre-vault";
  }
  if (
    mode === "flow" ||
    route.includes("/onboarding") ||
    route === "/kai/import"
  ) {
    return "hidden flow";
  }
  if (flags.sse_or_streaming) return "realtime/SSE";
  if (route.startsWith("/ria") || route.startsWith("/marketplace"))
    return "RIA/provider";
  if (
    route === "/one/kyc" ||
    route === "/pkm" ||
    route === "/gmail" ||
    isConnectedSystemsRoute(route) ||
    (route.startsWith("/one/profile/pkm") || route === "/one/profile/world-model") ||
    route === "/one/profile/receipts"
  ) {
    return "PKM-secure";
  }
  if (route.startsWith("/one/finance") || route.startsWith("/one/kai")) return "vault-backed";
  if (isTodoListRoute(route) || route === "/one/goals") return "PKM-secure";
  if (route === "/one/profile" || isConsentCenterRoute(route))
    return "vault-backed";
  return mode === "hidden" ? "hidden flow" : "vault-backed";
}

function cachePolicyFor(route, screenClass, flags) {
  if (screenClass === "redirect/alias" || screenClass === "public/static")
    return "none";
  if (screenClass === "public/auth-split") return "memory-only+sse-background";
  if (screenClass === "auth/pre-vault") return "memory-only";
  if (route === "/kai/portfolio" || route === "/kai/analysis")
    return "secure-resource";
  if (route === "/one/finance" || route === "/one/kai") return "device-resource";
  if (route === "/one/finance/news" || route === "/one/kai/news") return "device-resource";
  if (isFeedRoute(route)) return "memory-only";
  if (isConnectedSystemsRoute(route)) {
    return "memory-only";
  }
  if (screenClass === "PKM-secure") return "secure-resource";
  if (screenClass === "realtime/SSE")
    return flags.secure_cache
      ? "secure-resource+sse-background"
      : "memory-only+sse-background";
  if (screenClass === "RIA/provider") return "device-resource";
  if (screenClass === "hidden flow")
    return flags.secure_cache ? "secure-resource" : "memory-only";
  return flags.secure_cache ? "secure-resource" : "memory-only";
}

function routeCacheKeys(route) {
  if (route === "/one/messages") return ["DIRECT_MESSAGE_THREADS", "DIRECT_MESSAGE_ROUTES", "DIRECT_MESSAGE_SESSION"];
  if (route === identityVerificationRoute) return ["IDENTITY_VERIFICATION"];


  if (route === "/one/gmail") return ["MailReceiptResourceService owner/account session", "mail_receipts.v2:<account-binding> ciphertext (retained V1 fallback)"];
  if (route === "/one/referrals") return ["referral_dashboard_{user}_{resource}"];
  if (isFeedRoute(route)) {
    return [
      "FEED_LIST",
      "FEED_UNREAD_COUNT",
      "CONSENT_CENTER_SUMMARY",
      "CONSENT_CENTER_LIST",
      "ONE_LOCATION_STATE",
      "CONNECTIONS_INCOMING",
    ];
  }
  if (isConsentCenterRoute(route))
    return ["CONSENT_CENTER_SUMMARY", "CONSENT_CENTER_LIST"];
  if (route === "/one/kyc")
    return ["PKM_DOMAIN_RESOURCE", "KYC workflow client state"];
  if (isTodoListRoute(route)) {
    return ["PKM_DOMAIN_RESOURCE(one_todos)", "Calendar event projection (memory-only)"];
  }
  if (route === "/one/goals") return ["PKM_DOMAIN_RESOURCE(one_todos)"];
  if (route === "/one/profile")
    return ["KAI_PROFILE", "PKM_METADATA", "VAULT_STATUS"];
  if (route === "/pkm")
    return ["PKM_METADATA", "PKM_DOMAIN_RESOURCE", "PKM_UPGRADE_STATUS"];
  if (route === "/gmail")
    return ["Gmail receipts resource cache", "PKM_DOMAIN_RESOURCE"];
  if (isConnectedSystemsRoute(route)) {
    return ["CONNECTED_SYSTEMS_REGISTRY", "CONNECTED_SYSTEM_SCHEMA"];
  }
  if (route === "/one/profile/pkm-agent-lab")
    return ["PKM_METADATA", "PKM_DOMAIN_RESOURCE", "PKM_UPGRADE_STATUS"];
  if (route === "/one/profile/receipts")
    return ["Gmail receipts resource cache", "PKM_DOMAIN_RESOURCE"];
  if (route === "/one/finance" || route === "/one/kai")
    return [
      "KAI_MARKET_HOME",
      "KAI_MARKET_HOME_BASELINE",
      "KAI_DASHBOARD_PROFILE_PICKS",
    ];
  if (route === "/one/finance/news" || route === "/one/kai/news") return ["KAI_MARKET_NEWS"];
  if (route === "/kai/portfolio")
    return ["KAI_FINANCIAL_RESOURCE", "PKM_METADATA", "DOMAIN_DATA(financial)"];
  if (route === "/kai/analysis")
    return ["STOCK_CONTEXT", "ANALYSIS_HISTORY", "KAI_FINANCIAL_RESOURCE"];
  if (route.startsWith("/one/finance") || route.startsWith("/one/kai"))
    return ["KAI_FINANCIAL_RESOURCE", "STOCK_CONTEXT", "PKM_METADATA"];
  if (route === "/ria")
    return ["RIA_HOME", "PERSONA_STATE", "RIA_ONBOARDING_STATUS"];
  if (route === "/ria/clients") return ["RIA_CLIENTS"];
  if (route.startsWith("/ria/clients/[userId]/accounts"))
    return ["RIA_CLIENT_DETAIL", "RIA_WORKSPACE"];
  if (route.startsWith("/ria/clients/[userId]/requests"))
    return ["RIA_CLIENT_DETAIL", "CONSENT_CENTER_LIST"];
  if (route.startsWith("/ria/clients/[userId]"))
    return ["RIA_CLIENT_DETAIL", "RIA_WORKSPACE"];
  if (route === "/ria/picks") return ["RIA_PICKS"];
  if (route.startsWith("/marketplace"))
    return ["MARKETPLACE_RIAS_SEARCH", "MARKETPLACE_INVESTORS_SEARCH"];
  return [];
}

function resourceClassesFor(route, screenClass) {
  if (route === identityVerificationRoute) return ["user_metadata"];
  if (route === "/one/documents/open") return ["encrypted_document", "consent_list"];
  if (route === "/one/gmail") return ["financial_resource"];
  if (route === "/one/referrals") return ["user_metadata", "realtime_stream"];
  if (screenClass === "public/static") return ["public_static"];
  if (screenClass === "public/auth-split") {
    return ["realtime_stream", "pkm_metadata"];
  }
  if (screenClass === "auth/pre-vault") return ["auth_state"];
  if (isConsentCenterRoute(route)) return ["consent_list"];
  if (isFeedRoute(route)) {
    return [
      "notification_activity",
      "consent_list",
      "location_state",
      "connection_requests",
    ];
  }
  if (route === "/one/kyc") return ["pkm_projection", "consent_list"];
  if (isTodoListRoute(route)) return ["pkm_projection", "calendar_events"];
  if (route === "/one/profile") return ["vault_metadata", "pkm_metadata"];
  if (isConnectedSystemsRoute(route)) {
    return ["crm_registry_metadata", "crm_schema_metadata"];
  }
  if (
    route === "/pkm" ||
    route === "/gmail" ||
    (route.startsWith("/one/profile/pkm") || route === "/one/profile/world-model") ||
    route === "/one/profile/receipts"
  ) {
    return ["pkm_metadata", "pkm_projection"];
  }
  if (route === "/kai/portfolio" || route === "/kai/analysis") {
    return ["financial_resource", "pkm_metadata"];
  }
  if (route === "/one/finance/news" || route === "/one/kai/news") return ["market_data"];
  if (route.startsWith("/one/finance") || route.startsWith("/one/kai"))
    return ["market_data", "financial_resource"];
  if (route.startsWith("/ria")) return ["ria_workspace", "consent_list"];
  if (route.startsWith("/marketplace")) return ["ria_workspace"];
  if (screenClass === "realtime/SSE") return ["realtime_stream"];
  return ["unknown"];
}

function sensitivityClassFor(screenClass, resourceClasses) {
  if (
    resourceClasses.includes("pkm_projection") ||
    resourceClasses.includes("encrypted_document") ||
    resourceClasses.includes("financial_resource")
  ) {
    return "encrypted-user-data";
  }
  if (
    resourceClasses.includes("vault_metadata") ||
    resourceClasses.includes("pkm_metadata") ||
    resourceClasses.includes("user_metadata")
  ) {
    return "user-metadata";
  }
  if (screenClass === "auth/pre-vault") return "auth-state";
  if (screenClass === "public/static") return "public";
  if (screenClass === "public/auth-split") return "user-metadata";
  return "app-metadata";
}

function bestAvailableUxPathFor(cachePolicy, sensitivityClass) {
  if (cachePolicy === "none") return ["static render"];
  if (cachePolicy === "memory-only") return ["fresh memory", "cold loader"];
  if (
    cachePolicy.startsWith("secure-resource") ||
    sensitivityClass === "encrypted-user-data"
  ) {
    return [
      "fresh memory",
      "secure device stale render",
      "background refresh",
      "cold loader when locked or missing",
    ];
  }
  if (cachePolicy.startsWith("device-resource")) {
    return [
      "fresh memory",
      "plain device stale render",
      "background refresh",
      "cold loader when missing",
    ];
  }
  return ["fresh memory", "background refresh", "cold loader when missing"];
}

function readinessKpisFor(route, screenClass, cachePolicy) {
  if (screenClass === "public/static" || screenClass === "redirect/alias") {
    return ["route_readiness_completed"];
  }

  const kpis = [
    "route_readiness_completed",
    "cache_resource_resolved",
    "route_refresh_completed",
  ];

  if (
    ((route.startsWith("/one/finance") && route !== "/one/finance/news") ||
      (route.startsWith("/one/kai") && route !== "/one/kai/news")) ||
    route === "/one/profile" ||
    route === "/one/kyc" ||
    isConsentCenterRoute(route) ||
    isFeedRoute(route)
  ) {
    kpis.push("warmup_completed");
  }

  if (cachePolicy.includes("sse-background")) {
    kpis.push("stream patch latency through route_refresh_completed");
  }

  return kpis;
}

function ttlClassFor(route, screenClass) {
  if (route === identityVerificationRoute) return "60 seconds in owner-session memory; private/no-store HTTP";
  if (route === "/one/documents/open") return "0ms; private/no-store entitlement and ciphertext reads";
  if (route === "/one/messages") return "5 minutes per memory snapshot; always revalidate message access on entry";
  if (route === "/one/referrals") return "0ms; retain memory while revalidating on navigation and signals";
  if (screenClass === "redirect/alias" || screenClass === "public/static")
    return "none";
  if (screenClass === "public/auth-split")
    return "CACHE_TTL.SHORT for authenticated chat resources; none for anonymous intro";
  if (route.includes("/oauth/return") || route === "/logout")
    return "single-use";
  if (screenClass === "realtime/SSE")
    return "CACHE_TTL.SHORT with active stream patching";
  if (isFeedRoute(route)) return "CACHE_TTL.SHORT";
  if (isConnectedSystemsRoute(route)) {
    return "CACHE_TTL.MEDIUM when mapping is ready; CACHE_TTL.SHORT when unavailable";
  }
  if (screenClass === "RIA/provider" || route.startsWith("/one/finance") || route.startsWith("/one/kai"))
    return "CACHE_TTL.MEDIUM";
  if (screenClass === "PKM-secure")
    return "CACHE_TTL.SESSION for metadata; secure resource revision controls payload freshness";
  return "CACHE_TTL.MEDIUM";
}

function warmSourceFor(route, screenClass) {
  if (route === identityVerificationRoute) return "Owner- and auth-generation-scoped memory snapshot from the status endpoint";
  if (route === "/one/documents/open") return "Unlocked-session document state only; no device document cache";
  if (route === "/one/messages") return "DirectMessagesResourceService owner-scoped memory snapshots";
  if (screenClass === "public/static" || screenClass === "redirect/alias")
    return "none";
  if (screenClass === "public/auth-split")
    return "anonymous intro or route-level chat session memory after vault unlock";
  if (route === "/one/finance/news" || route === "/one/kai/news") {
    return "route resource loader with memory/device stale cache; personalized symbols are added only after vault unlock";
  }
  if (route.startsWith("/one/finance") || route.startsWith("/one/kai"))
    return "UnlockWarmOrchestrator plus route resource loader";
  if (route.startsWith("/ria") || route.startsWith("/marketplace"))
    return "RIA service memory/device cache";
  if (isConsentCenterRoute(route))
    return "UnlockWarmOrchestrator plus ConsentCenterService memory cache";
  if (isFeedRoute(route)) {
    return "FeedService plus domain-owned actionable resource caches";
  }
  if (isConnectedSystemsRoute(route)) {
    return "ConnectedSystemsPanel user-scoped memory cache with stale-aware background refresh";
  }
  if (screenClass === "PKM-secure")
    return "Vault unlock plus secure resource cache";
  return "Route-local resource loader";
}

function refreshTriggerFor(route, screenClass) {
  if (route === identityVerificationRoute) return "Forced read on entry, Stripe return and explicit retry; bounded polling for pending verification";
  if (route === "/one/documents/open") return "Live entitlement on every open, preview/download and focus; deadline/session purge";
  if (screenClass === "redirect/alias" || screenClass === "public/static")
    return "none";
  if (screenClass === "public/auth-split")
    return "authenticated chat stream and user-session invalidation; none for anonymous intro";
  if (isConsentCenterRoute(route)) {
    return "FCM/SSE consent-change reconciliation plus stale-aware background refresh; explicit user refresh may force";
  }
  if (isFeedRoute(route)) {
    return "foreground push/action signal, visible focus/resume, and 45-second visible polling; explicit retry forces";
  }
  if (screenClass === "realtime/SSE")
    return "SSE stream patch plus stale-aware background refresh";
  if (isPkmEpochRoute(route)) {
    return "pkm-domain-changed subscription seeded by the PKM invalidation epoch (forces a fresh read after a write on another route); explicit user refresh may force";
  }
  return "stale-aware background refresh; explicit user refresh may force";
}

// Screens that read PKM metadata and must notice a domain written elsewhere
// (Wallet, Kai import, chat) the moment they mount, not after the TTL.
function isPkmEpochRoute(route) {
  return (
    route === "/one/pkm" ||
    route === "/one/pkm/recent" ||
    route === "/one/pkm/location" ||
    route === "/one/pkm/location/detail" ||
    route === "/one/profile/my-data" ||
    route === "/one/profile/world-model" ||
    route === "/one/wallet"
  );
}

function invalidatorFor(route, screenClass) {
  if (route === identityVerificationRoute) return "CacheService owner purge and auth-generation fences";
  if (route === "/one/documents/open") return "CacheSyncService.onConsentMutated plus vault/session/expiry byte and manifest purge";
  if (route === "/one/messages") return "CacheSyncService message-change, connection and user/session invalidation";


  if (route === "/one/gmail") return "MailReceiptResourceService verified write-through; synchronous vault/sign-out purge; durable owner Reset";
  if (screenClass === "redirect/alias" || screenClass === "public/static")
    return "none";
  if (screenClass === "public/auth-split")
    return "CacheSyncService user/session and PKM metadata invalidation after unlock";
  if (isConsentCenterRoute(route) || route.includes("/requests"))
    return "CacheSyncService.onConsentMutated";
  if (isFeedRoute(route)) {
    return "CacheSyncService Feed read lifecycle plus domain mutation invalidators";
  }
  if (isConnectedSystemsRoute(route)) {
    return "explicit refresh plus CacheService user/session invalidation";
  }
  if (
    route.startsWith("/one/finance") ||
    route.startsWith("/one/kai") ||
    route === "/pkm" ||
    isPkmEpochRoute(route) ||
    route === "/gmail" ||
    route === "/one/profile/receipts" ||
    route === "/one/kyc" ||
    isTodoListRoute(route) ||
    route === "/one/goals"
  ) {
    return "CacheSyncService PKM/portfolio/write-through hooks";
  }
  if (route.startsWith("/ria") || route.startsWith("/marketplace"))
    return "RIA service invalidation plus CacheSyncService consent hooks";
  return "CacheSyncService user/session invalidation";
}

function realtimePolicyFor(route, screenClass) {
  if (isFeedRoute(route)) {
    return "push/action signals refresh the visible Feed; hidden tabs defer until visible; polling is visibility-scoped and concurrent requests dedupe";
  }
  if (isConsentCenterRoute(route)) {
    return "FCM consent changes invalidate the shared cache and retained-data refresh the visible summary/list; visible SSE fallback reconciles when push is unavailable";
  }
  if (
    screenClass !== "realtime/SSE" &&
    screenClass !== "public/auth-split"
  ) return "not realtime";
  if (screenClass === "public/auth-split") {
    return "anonymous intro stays static; authenticated Chat streams only after the vault and phone guards settle";
  }
  return "cached shell/data renders first; stream patches active view state and cache through service-layer adapters only";
}

function reviewerFixtureFor(route, nativeRow) {
  if (route === "/one/documents/open") return "/one/documents/open?ref=<authorized-request-uuid>";
  // `/agent` is retained only as a web compatibility redirect. Reviewer
  // rehearsals must exercise the canonical root Chat surface, never the
  // redirect itself.
  if (route === "/agent") return "/";
  if (nativeRow?.initialRoute) return nativeRow.initialRoute;
  if (route.startsWith("/ria/clients/[userId]/accounts")) {
    return "/ria/clients/${REVIEWER_UID}/accounts/acct_demo_taxable_main?test_profile=1";
  }
  if (route.startsWith("/ria/clients/[userId]/requests")) {
    return "/ria/clients/${REVIEWER_UID}/requests/request_demo_kai_specialized_bundle?test_profile=1";
  }
  if (route.startsWith("/ria/clients/[userId]"))
    return "/ria/clients/${REVIEWER_UID}?tab=overview&test_profile=1";
  return route;
}

function findingsFor(route, mode, flags, screenClass, nativeRow) {
  const findings = [];
  if (
    mode !== "redirect" &&
    mode !== "hidden" &&
    !nativeRow &&
    !flags.native_beacon
  ) {
    findings.push("review native route beacon coverage");
  }
  if (
    ![
      "public/static",
      "public/auth-split",
      "redirect/alias",
      "auth/pre-vault",
    ].includes(
      screenClass,
    ) &&
    !flags.use_stale_resource &&
    !flags.cache_service &&
    !flags.secure_cache &&
    !flags.device_cache &&
    !flags.resource_wrapper
  ) {
    findings.push("no local cache primitive detected in page/contract source");
  }
  if (flags.direct_fetch && !flags.api_service) {
    findings.push(
      "direct fetch detected; verify service-layer boundary or server-only route context",
    );
  }
  if (
    flags.hushh_loader &&
    ![
      "auth/pre-vault",
      "hidden flow",
      "public/static",
      "public/auth-split",
    ].includes(screenClass)
  ) {
    findings.push(
      "loader detected; verify warm cache path avoids blocking loader",
    );
  }
  return findings;
}

function buildManifest() {
  const pageRoutes = walkFiles(
    path.join(appRoot, "app"),
    (filePath) => path.basename(filePath) === "page.tsx",
  )
    .map(routeFromPageFile)
    .sort(routeSort);
  const routesFromTs = routeValuesFromRoutesTs(
    read(path.join(appRoot, "lib/navigation/routes.ts")),
  );
  const routeContract = readJson(
    path.join(appRoot, "lib/navigation/app-route-layout.contract.json"),
  );
  const contractByRoute = new Map(
    (routeContract || []).map((entry) => [entry.route, entry]),
  );
  const surfaceMap = readJson(
    path.join(appRoot, "frontend-native-surface-map.generated.json"),
  );
  const surfaceRoutes = (surfaceMap.routes || [])
    .map((entry) => entry.route)
    .sort(routeSort);
  const surfaceByRoute = new Map(
    (surfaceMap.routes || []).map((entry) => [entry.route, entry]),
  );
  const nativeInventory = readJson(
    path.join(appRoot, "native-route-inventory.json"),
  );
  const nativeByRoute = new Map(
    (nativeInventory.routes || []).map((entry) => [entry.route, entry]),
  );
  const routes = [
    ...new Set([
      ...pageRoutes,
      ...routesFromTs,
      ...(routeContract || []).map((entry) => entry.route),
    ]),
  ].sort(routeSort);

  const screens = routes.map((route) => {
    const contractEntry = contractByRoute.get(route) || null;
    const source = sourceForRoute(route, contractEntry);
    const flags = flagsForSource(source);
    const mode = contractEntry?.mode || "unclassified";
    const screenClass = screenClassForRoute(route, mode, flags);
    const cachePolicy = cachePolicyFor(route, screenClass, flags);
    const resourceClasses = resourceClassesFor(route, screenClass);
    const sensitivityClass = sensitivityClassFor(screenClass, resourceClasses);
    const surfaceEntry = surfaceByRoute.get(route) || null;
    const nativeRow = nativeByRoute.get(route) || null;
    return {
      route,
      page_file: pageFileForRoute(route),
      route_contract_mode: mode,
      screen_class: screenClass,
      cache_policy: cachePolicy,
      cache_keys: routeCacheKeys(route),
      resource_classes: resourceClasses,
      sensitivity_class: sensitivityClass,
      ttl_class: ttlClassFor(route, screenClass),
      warm_source: warmSourceFor(route, screenClass),
      refresh_trigger: refreshTriggerFor(route, screenClass),
      mutation_invalidator: invalidatorFor(route, screenClass),
      best_available_ux_path: bestAvailableUxPathFor(
        cachePolicy,
        sensitivityClass,
      ),
      readiness_kpis: readinessKpisFor(route, screenClass, cachePolicy),
      realtime_policy: realtimePolicyFor(route, screenClass),
      reviewer_fixture: reviewerFixtureFor(route, nativeRow),
      surface_map_present: Boolean(surfaceEntry),
      route_contract_present: Boolean(contractEntry),
      evidence: flags,
      findings: findingsFor(route, mode, flags, screenClass, nativeRow),
    };
  });

  const classCounts = {};
  for (const screen of screens) {
    classCounts[screen.screen_class] =
      (classCounts[screen.screen_class] || 0) + 1;
  }

  return {
    schema_version: "hushh.cache_coherence_screen_manifest.v1",
    purpose:
      "Screen-level cache posture manifest used to keep warm-cache UX, TTL, route inventory, and reviewer verification aligned.",
    sources: {
      physical_pages: "app/**/page.tsx",
      route_contract: "lib/navigation/routes.ts",
      route_layout_contract: "lib/navigation/app-route-layout.contract.json",
      surface_map: "frontend-native-surface-map.generated.json",
      native_inventory: "native-route-inventory.json",
      cache_reference: "../docs/development/contracts/cache-coherence.md",
    },
    summary: {
      total_screens: screens.length,
      physical_page_count: pageRoutes.length,
      route_contract_count: routeContract.length,
      surface_map_count: surfaceRoutes.length,
      class_counts: classCounts,
      pages_missing_route_contract: pageRoutes
        .filter((route) => !contractByRoute.has(route))
        .sort(routeSort),
      routes_missing_surface_map: routes
        .filter((route) => !surfaceByRoute.has(route))
        .sort(routeSort),
    },
    rules: [
      "fresh cache renders immediately without a full-page loader",
      "stale cache remains visible while background refresh runs",
      "cold cache may show a loader or skeleton",
      "route readiness and cache performance emit bounded metadata-only observability events",
      "cache performance events use route/resource classes and duration buckets, never raw cache keys or user payloads",
      "mutations route through CacheSyncService or a domain service that delegates to it",
      "realtime streams patch active state without blocking warm initial render",
      "decrypted PKM, vault keys, and consent secrets stay memory-only",
    ],
    screens,
  };
}

function stableJson(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function withContentDigest(value) {
  return {
    ...value,
    content_sha256: createHash("sha256")
      .update(JSON.stringify(value))
      .digest("hex"),
  };
}

/**
 * Linkage invariants guard the two cache-coherence failure modes that the
 * presence-only flags above cannot catch:
 *
 *   1. TTL drift  - a read-path service writes a different TTL class than the
 *                   manifest declares, so cached data expires early and the
 *                   page refetches on its own (the /consents scroll-refresh bug).
 *   2. Warm/read key mismatch - the unlock warm orchestrator populates cache
 *                   keys that the page never reads, so the screen always lands
 *                   cold after unlock despite "warming".
 *
 * These are evidence-based source checks scoped to the surfaces that regressed,
 * not a generic TTL scanner. Extend the lists below when new vault-backed read
 * paths adopt the warm-cache contract.
 */
function linkageInvariants() {
  const violations = [];
  const readSource = (relPath) => {
    const full = path.join(appRoot, relPath);
    return fs.existsSync(full) ? read(full) : "";
  };

  // Invariant 0: a PKM write on one route must reach Memory, Profile, and Wallet
  // when they mount later. The epoch is bumped by every domain emitter and
  // read by the revision hook; losing either side re-opens the stale-Memory
  // defect (write-through metadata patch that looks fresh for the TTL).
  const epochLinks = [
    ["lib/cache/cache-sync-service.ts", "bumpPkmInvalidationEpoch"],
    ["lib/pkm/use-pkm-domain-change-revision.ts", "currentPkmInvalidationEpoch"],
    ["components/profile/pkm-natural-panel.tsx", "usePkmNaturalModel"],
    ["components/profile/use-pkm-natural-model.ts", "usePkmDomainChangeRevision"],
    ["components/profile/profile-workspace-page.tsx", "currentPkmInvalidationEpoch"],
  ];
  for (const [relPath, needle] of epochLinks) {
    const source = readSource(relPath);
    if (!source.includes(needle)) {
      violations.push(
        `${relPath} must reference ${needle} so a PKM write on another route forces a fresh read on mount`,
      );
    }
  }

  // Invariant 1: the /consents read-path service must cache its read responses
  // at CACHE_TTL.MEDIUM (matching the manifest ttl_class). A CACHE_TTL.SHORT
  // write here is the TTL drift that caused stale-driven refetch on scroll.
  const consentServiceSource = readSource(
    "lib/services/consent-center-service.ts",
  );
  if (consentServiceSource) {
    const usesMedium = consentServiceSource.includes("CACHE_TTL.MEDIUM");
    const usesShort = /cache\.set\([^)]*CACHE_TTL\.SHORT/.test(
      consentServiceSource,
    );
    if (!usesMedium) {
      violations.push(
        "consent-center-service.ts read paths must cache at CACHE_TTL.MEDIUM to match the /consents manifest ttl_class",
      );
    }
    if (usesShort) {
      violations.push(
        "consent-center-service.ts writes CACHE_TTL.SHORT on a cache.set read path; this causes early-expiry refetch on /consents (use CACHE_TTL.MEDIUM)",
      );
    }
  }

  // Invariant 2: the unlock warm orchestrator must warm the consent center
  // read APIs so the warmed keys equal the keys the /consents page reads.
  const warmSource = readSource("lib/services/unlock-warm-orchestrator.ts");
  if (warmSource) {
    const warmsConsentCenter =
      warmSource.includes("ConsentCenterService") &&
      warmSource.includes("getSummary") &&
      warmSource.includes("listEntries");
    if (!warmsConsentCenter) {
      violations.push(
        "unlock-warm-orchestrator.ts must call ConsentCenterService.getSummary + listEntries so warmed keys match the /consents page-read keys",
      );
    }
  }

  // Invariant 3: /one/feed is a short-lived, visible-only live projection. The
  // manifest must stay anchored to the actual list service, SWR hook, live
  // signal, and coordinator instead of falling back to generic MEDIUM/unknown.
  const feedPageSource = readSource("components/feed/feed-page.tsx");
  const feedServiceSource = readSource("lib/services/feed-service.ts");
  if (
    !feedPageSource.includes("useStaleResource") ||
    !feedPageSource.includes("useFeedLiveRefresh") ||
    !feedPageSource.includes("CacheSyncService") ||
    !feedServiceSource.includes("CACHE_TTL.SHORT")
  ) {
    violations.push(
      "/one/feed must retain its SWR + visible live-refresh + CacheSyncService lifecycle at CACHE_TTL.SHORT",
    );
  }

  // Invariant 4: Scope pricing badges and proposal price previews must use
  // synchronous L1 peek + batched single-flight catalog SWR + write-through
  // CacheSyncService invalidation instead of per-row N+1 fetches.
  const commerceServiceSource = readSource("lib/services/scope-commerce-service.ts");
  const tariffEditorSource = readSource("components/consent/scope-tariff-editor.tsx");
  const requestPriceSource = readSource("components/consent/information-request-price.tsx");
  if (
    !commerceServiceSource.includes("peekOwnerTariff") ||
    !commerceServiceSource.includes("tariffCatalog") ||
    !commerceServiceSource.includes("writeThroughOwnerTariff") ||
    !tariffEditorSource.includes("peekOwnerTariff") ||
    !tariffEditorSource.includes("tariffCatalog") ||
    !tariffEditorSource.includes("writeThroughOwnerTariff") ||
    !tariffEditorSource.includes("CacheSyncService.onConsentMutated") ||
    !requestPriceSource.includes("pricePreviewCache") ||
    !requestPriceSource.includes("CONSENT_STATE_CHANGED_EVENT")
  ) {
    violations.push(
      "Scope pricing and proposal price previews must preserve L1 peek + batched tariffCatalog SWR + writeThroughOwnerTariff + CacheSyncService invalidation",
    );
  }

  // Invariant 5: Bounded O(1) L1 LRU/single-flight CacheService and component
  // sub-surface SWR contracts (especially private connector statuses so row
  // navigation never wipes warm state or flickers "Checking connection…").
  const cacheServiceSource = readSource("lib/services/cache-service.ts");
  const connectorCacheSource = readSource("lib/cache/connector-status-cache.ts");
  const componentRegistrySource = readSource("lib/cache/component-cache-registry.ts");
  const privateGooglePanelSource = readSource("components/connections/private-google-connectors-panel.tsx");
  if (
    !cacheServiceSource.includes("DEFAULT_MAX_ENTRIES") ||
    !cacheServiceSource.includes("dedupe<T>(") ||
    !cacheServiceSource.includes("setIfChanged<T>(") ||
    !cacheServiceSource.includes("evictExpired(")
  ) {
    violations.push(
      "cache-service.ts must expose bounded O(1) LRU (DEFAULT_MAX_ENTRIES), single-flight dedupe, fingerprint-guarded setIfChanged, and evictExpired",
    );
  }
  if (
    !connectorCacheSource.includes("subscribeVaultSessionEpoch") ||
    !connectorCacheSource.includes("peekPrivateGoogleConnectorStatuses") ||
    !connectorCacheSource.includes("fetchPrivateGoogleConnectorStatuses") ||
    !connectorCacheSource.includes("prewarmPrivateGoogleConnectorStatuses") ||
    !connectorCacheSource.includes("cache.dedupe") ||
    !connectorCacheSource.includes("setIfChanged")
  ) {
    violations.push(
      "connector-status-cache.ts must stay vault-epoch purged, single-flight deduped, and fingerprint-guarded",
    );
  }
  if (
    !privateGooglePanelSource.includes("peekPrivateGoogleConnectorStatuses") ||
    !privateGooglePanelSource.includes("fetchPrivateGoogleConnectorStatuses") ||
    privateGooglePanelSource.includes("setStatuses({}); setManaged({}); setReadable({});")
  ) {
    violations.push(
      "private-google-connectors-panel.tsx must hydrate from peekPrivateGoogleConnectorStatuses and never wipe warm status maps on row visitKey changes",
    );
  }
  if (
    !componentRegistrySource.includes("COMPONENT_CACHE_REGISTRY") ||
    !componentRegistrySource.includes("private-google-connectors") ||
    !componentRegistrySource.includes("agent-chat-history-drawer") ||
    !componentRegistrySource.includes("profile-side-pane-shell") ||
    !componentRegistrySource.includes("puppy-one-local-surface")
  ) {
    violations.push(
      "component-cache-registry.ts must register canonical interactive sub-surfaces (connectors, chat history, profile pane, puppy surface)",
    );
  }
  if (warmSource && !warmSource.includes("prewarmPrivateGoogleConnectorStatuses")) {
    violations.push(
      "unlock-warm-orchestrator.ts must passively prewarm private Google connector status metadata on unlock",
    );
  }

  return violations;
}

const check = process.argv.includes("--check");
const next = stableJson(withContentDigest(buildManifest()));

if (check) {
  const current = fs.existsSync(outputPath) ? read(outputPath) : "";
  if (current !== next) {
    console.error(
      `cache-coherence: ${path.relative(repoRoot, outputPath)} is stale. Run node scripts/architecture/audit-cache-coherence.mjs from hushh-webapp.`,
    );
    process.exit(1);
  }
  const manifest = JSON.parse(next);
  if (manifest.summary.pages_missing_route_contract.length > 0) {
    console.error(
      `cache-coherence: missing route contract entries: ${manifest.summary.pages_missing_route_contract.join(", ")}`,
    );
    process.exit(1);
  }
  if (manifest.summary.routes_missing_surface_map.length > 0) {
    console.error(
      `cache-coherence: missing surface map entries: ${manifest.summary.routes_missing_surface_map.join(", ")}`,
    );
    process.exit(1);
  }
  const linkageViolations = linkageInvariants();
  if (linkageViolations.length > 0) {
    console.error(
      `cache-coherence: linkage invariant violations:\n  - ${linkageViolations.join("\n  - ")}`,
    );
    process.exit(1);
  }
  console.log(
    `Cache coherence manifest is current (${manifest.summary.total_screens} screens).`,
  );
} else {
  fs.writeFileSync(outputPath, next);
  console.log(`Wrote ${path.relative(repoRoot, outputPath)}`);
}
