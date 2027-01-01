import { withQuery } from "./route-query";

/**
 * Central route contract for the web + Capacitor app.
 * Keep every app-level navigation target here to avoid drift.
 */

export { ONE_SETUP_CAPABILITY_IDS } from "@/lib/onboarding/setup-capability-ids";

/** Presentation-only guest entry. It grants no connection or Circle access. */
export const INVITE_TO_ONE_PATH = "/?invite=one";

/** The Finance workspace is a One-owned query-tabbed route, not a nested market page. */
export const KAI_MARKET_PATH = "/one/finance";
export const FINANCE_MARKET_PATH = KAI_MARKET_PATH;
/** Canonical thread route for private, connection-gated 1:1 messages. */
export const DIRECT_MESSAGES_PATH = "/one/messages";
/** Browser-only Firebase handoff; never part of signed-in app navigation. */
export const HUSHH_TECH_LAUNCH_PATH = "/products/hushh-tech/launch";
export const DESKTOP_SIGN_IN_PATH = "/desktop/sign-in";
export const DESKTOP_CONTINUE_PATH = "/desktop/continue";

export type OneVaultTab = "all" | "logins" | "cards" | "keys";

/** Build the canonical `/one/vault` URL for a given Vault & Secrets tab. */
export function buildOneVaultRoute(tab?: OneVaultTab): string {
  if (!tab || tab === "all") return ROUTES.ONE_VAULT;
  return withQuery(ROUTES.ONE_VAULT, { tab });
}

export type KaiMarketTab = "market" | "portfolio" | "analysis";
export type KaiPortfolioSection =
  "holdings" | "allocation" | "performance" | "sources" | "analysis";

/** Build every canonical Finance workspace URL from one path and explicit tab. */
export function buildKaiMarketRoute(
  tab: KaiMarketTab,
  entries: Record<string, string | null | undefined> = {},
) {
  const { tab: _ignoredTab, ...safeEntries } = entries;
  return withQuery(KAI_MARKET_PATH, { tab, ...safeEntries });
}

/** Retain the Finance screen that opened the statement import flow. */
export function buildKaiImportRoute(from: string) {
  return withQuery(ROUTES.KAI_IMPORT, {
    from: normalizeInternalRouteHref(from),
  });
}

export function buildKaiPortfolioSectionRoute(
  section: KaiPortfolioSection,
): string {
  return `${KAI_MARKET_PATH}/portfolio/${section}`;
}

export function financeRoutePathname(value: string | null | undefined): string {
  return String(value || "").split("?", 1)[0] || "";
}

export function isKaiMarketPathname(value: string | null | undefined): boolean {
  return financeRoutePathname(value) === KAI_MARKET_PATH;
}

export function buildPersonProfileRoute(
  personRef: string,
  entries?: { from?: string | null },
): string {
  const normalized = String(personRef || "").trim();
  if (!normalized) throw new Error("A public person reference is required.");
  return withQuery(`/people/${encodeURIComponent(normalized)}`, {
    from: normalizeInternalRouteHref(entries?.from),
  });
}

/**
 * Opens a private 1:1 conversation without exposing an internal user id in
 * the URL. A person reference starts a draft conversation; a conversation id
 * reopens an existing thread for the authenticated person.
 */
export function buildDirectMessageRoute(entries?: {
  personRef?: string | null;
  conversationId?: string | null;
}): string {
  const conversationId = String(entries?.conversationId ?? "").trim();
  if (conversationId) {
    return withQuery(DIRECT_MESSAGES_PATH, { conversation: conversationId });
  }

  const personRef = String(entries?.personRef ?? "").trim();
  return withQuery(DIRECT_MESSAGES_PATH, { person: personRef });
}

export function resolvePersonRefFromProfilePathname(
  pathname: string | null | undefined,
): string | null {
  const match = String(pathname || "").match(/^\/people\/([^/?#]+)/);
  const rawRef = match?.[1]?.trim();
  if (!rawRef) return null;
  try {
    return decodeURIComponent(rawRef);
  } catch {
    return rawRef;
  }
}

export const ROUTES = {
  CALENDAR_BOOK: "/calendar/book",
  CALENDAR_RESCHEDULE: "/calendar/reschedule",
  HOME: "/",
  PERSON_PROFILE: "/people/[personRef]",
  /** Canonical public knowledge workspace; root is dual-mode Chat/onboarding. */
  WELCOME: "/welcome",
  ONE_HOME: "/one",
  DEVELOPERS: "/developers",
  RESEARCH: "/research",
  RESEARCH_PROTOCOL: "/research/protocol",
  BLOG: "/blog",
  DESIGN_SYSTEM: "/design-system",
  MANISH_SAINANI: "/manishhussh",
  LOGIN: "/login",
  GETTING_STARTED: "/getting-started",
  DELETE_ACCOUNT: "/delete-account",
  PRIVACY: "/privacy",
  TERMS: "/terms",
  LOGOUT: "/logout",
  PHONE_MANDATE: "/register-phone",
  PROFILE: "/one/profile",
  ONE_PROFILE_DISCOVERY: "/one/profile/discovery",
  PROFILE_REGULATORY: "/one/profile/regulatory",
  PROFILE_HOSTING: "/one/profile/hosting",
  PROFILE_SOFTWARE_UPDATES: "/one/profile/software-updates",
  PROFILE_ACCOUNT: "/one/profile/account",
  PROFILE_ACCOUNT_PHONE: "/one/profile/account/phone",
  PROFILE_PREFERENCES: "/one/profile/preferences",
  PROFILE_PREFERENCES_FINANCE: "/one/profile/preferences/finance",
  PROFILE_PREFERENCES_KAI: "/one/profile/preferences/finance",
  LEGACY_PROFILE_PREFERENCES_KAI: "/one/profile/preferences/kai",
  PROFILE_PREFERENCES_GEMINI: "/one/profile/preferences/gemini",
  PROFILE_PREFERENCES_DEVICE: "/one/profile/preferences/device",
  PROFILE_PREFERENCES_VOICE: "/one/profile/preferences/voice",
  PROFILE_PREFERENCES_VOICE_CHANGELOG:
    "/one/profile/preferences/voice/changelog",
  PROFILE_PREFERENCES_VOICE_EXAMPLES:
    "/one/profile/preferences/voice/examples",
  PROFILE_SECURITY: "/one/profile/security",
  PROFILE_SECURITY_VAULT: "/one/profile/security/vault",
  PROFILE_SECURITY_SESSION: "/one/profile/security/session",
  PROFILE_SECURITY_DEVICE_AUTHORIZE: "/one/profile/security/devices/authorize",
  PROFILE_WORLD_MODEL: "/one/profile/world-model",
  PROFILE_MY_DATA: "/one/profile/my-data",
  PROFILE_PAYOUTS: "/one/profile/payouts",
  PROFILE_REQUEST_PRICING: "/one/profile/request-pricing",
  PROFILE_MY_DATA_DOMAIN: "/one/profile/my-data/domain",
  PROFILE_ACCESS: "/one/profile/access",
  PROFILE_ACCESS_CONNECTION: "/one/profile/access/connection",
  PROFILE_CONNECTED_SYSTEMS: "/one/profile/connected-systems",
  PROFILE_CONNECTORS: "/one/profile/connectors",
  PROFILE_CONNECTOR_OAUTH_RETURN: "/one/profile/connectors/oauth/return",
  PROFILE_GMAIL: "/one/profile/gmail",
  PROFILE_GMAIL_CONNECTION: "/one/profile/gmail/connection",
  PROFILE_GMAIL_ACTIONS: "/one/profile/gmail/actions",
  PROFILE_REFERRALS: "/one/profile/referrals",
  PROFILE_SUPPORT: "/one/profile/support",
  PROFILE_SUPPORT_ROUTING: "/one/profile/support/routing",
  PROFILE_SUPPORT_COMPOSE: "/one/profile/support/compose",
  PROFILE_PKM: "/one/profile/pkm",
  PROFILE_PKM_AGENT_LAB: "/one/profile/pkm-agent-lab",
  PROFILE_RECEIPTS: "/one/profile/receipts",
  PROFILE_GMAIL_OAUTH_RETURN: "/one/profile/gmail/oauth/return",
  /** Compatibility redirect only; Calendar now has its own agent workspace. */
  PROFILE_INTEGRATIONS: "/one/profile/integrations",
  PROFILE_GOOGLE_OAUTH_RETURN: "/one/profile/google/oauth/return",
  OAUTH_AUTHORIZE: "/oauth/authorize",
  ONE_SETUP: "/one/setup",
  ONE_WELCOME: "/one/welcome",
  ONE_SETUP_FINANCE: "/one/setup/finance",
  ONE_SETUP_FINANCE_IMPORT: "/one/setup/finance/import",
  ONE_SETUP_KAI: "/one/setup/kai",
  ONE_SETUP_GMAIL: "/one/setup/gmail",
  ONE_SETUP_CALENDAR: "/one/setup/calendar",
  ONE_SETUP_LOCATION: "/one/setup/location",
  ONE_SETUP_EMAIL: "/one/setup/email",
  ONE_SETUP_RIA: "/one/setup/ria",
  ONE_SETUP_CONNECTED_SYSTEMS: "/one/setup/connected-systems",
  ONE_SETUP_CLOUD: "/one/setup/cloud",
  ONE_SETUP_CLOUD_AZURE_RETURN: "/one/setup/cloud/azure/return",
  ONE_SETUP_CONNECTIONS: "/one/setup/connections",
  GMAIL: "/one/gmail",
  EMAIL_AGENT: "/one/email",
  CALENDAR: "/one/calendar",
  /** Owner's to-do items and safe read-only Calendar agenda. */
  ONE_TASKS: "/one/tasks",
  ONE_TODOS: "/one/todos",
  ONE_GOALS: "/one/goals",
  PKM: "/one/pkm",
  PKM_RECENT: "/one/pkm/recent",
  PKM_LOGINS: "/one/pkm/logins",
  ONE_VAULT: "/one/vault",
  PKM_LOCATION: "/one/pkm/location",
  PKM_LOCATION_DETAIL: "/one/pkm/location/detail",
  ONE_MARKETPLACE: "/one/marketplace",
  /** Owner setup and management for the Apple Wallet profile pass. */
  ONE_WALLET_CARD: "/one/wallet-card",
  ONE_WALLET: "/one/wallet",
  /** Anonymous, local-only reader for password-encrypted payment-card files. */
  WALLET_CARD_OPEN: "/wallet/open",
  /** Puppy One: the agent running on the owner's own machine. */
  ONE_PUPPY: "/one/puppy",
  CONNECTED_SYSTEMS: "/one/connected-systems",
  /** Canonical One workspace for consent review and access management. */
  CONSENTS: "/one/consent",
  /** Cross-domain activity feed: consent, location, Kai, KYC, connected systems, connections. */
  ONE_FEED: "/one/feed",
  /** Compatibility-only access manager route. Preserve inbound partner links. */
  LEGACY_CONSENTS: "/consents",
  /** Compatibility alias retained for the owner-pod legacy surface. */
  AGENT: "/agent",
  /** Compatibility-only inbound path; the active chat surface is `/`. */
  LEGACY_AGENT: "/agent",
  /** Private 1:1 message route. Direct messaging remains separate from One agent chat. */
  ONE_MESSAGES: "/one/messages",
  CONNECT: "/one/connect",
  CONNECT_SETTINGS: "/one/connect/settings",
  MARKETPLACE: "/marketplace",
  MARKETPLACE_CONNECTIONS: "/marketplace/connections",
  MARKETPLACE_RIA_PROFILE: "/marketplace/ria",
  /** The KYC request-and-review screen. It is its own screen, not a Mail tab. */
  ONE_KYC: "/one/kyc",
  ONE_IDENTITY_VERIFICATION: "/one/identity-verification",
  ONE_FILES: "/one/files",
  ONE_DOCUMENTS_OPEN: "/one/documents/open",
  ONE_CAREER: "/one/career",
  /** Dedicated full-page weekly referral dashboard. `/one/profile/referrals` redirects here. */
  ONE_REFERRALS: "/one/referrals",
  ONE_LOCATION: "/one/location",
  /** Immersive, consented multi-person Location map. */
  ONE_LOCATION_MAP: "/one/location/map",
  /**
   * Nearby check-in. Its own destination, not a drawer over the map: the map
   * shows people who already share with you, while check-in makes you briefly
   * discoverable to opted-in people at a place. They were one screen and read
   * as the same feature.
   */
  ONE_LOCATION_CHECK_IN: "/one/location/check-in",
  /**
   * Eligibility-gated hotel online check-in. Hidden unless a supported stay is
   * returned by the hotel-check-in provider seam.
   */
  ONE_LOCATION_HOTEL_CHECK_IN: "/one/location/check-in/hotel",
  /**
   * Recipient landing for a shared Circle join link. An entry point from
   * outside the app, like LOGIN — the destination is the reason the person
   * opened the app at all, so it must render before setup is checked.
   */
  WORLD_MODEL_INVITE: "/world-model/invite",
  CIRCLE_JOIN: "/circle/join",
  LEGACY_GMAIL: "/gmail",
  LEGACY_PKM: "/pkm",
  LEGACY_CONNECTED_SYSTEMS: "/connected-systems",
  /** Compatibility-only Finance root. Canonical navigation stays under One. */
  LEGACY_KAI_HOME: "/kai",
  LEGACY_ONE_KAI_HOME: "/one/kai",
  LEGACY_ONE_KAI_NEWS: "/one/kai/news",
  LEGACY_ONE_KAI_IMPORT: "/one/kai/import",
  LEGACY_ONE_KAI_PLAID_OAUTH_RETURN: "/one/kai/plaid/oauth/return",
  LEGACY_ONE_KAI_PORTFOLIO_HOLDINGS: "/one/kai/portfolio/holdings",
  LEGACY_ONE_KAI_PORTFOLIO_ALLOCATION: "/one/kai/portfolio/allocation",
  LEGACY_ONE_KAI_PORTFOLIO_PERFORMANCE: "/one/kai/portfolio/performance",
  LEGACY_ONE_KAI_PORTFOLIO_ANALYSIS: "/one/kai/portfolio/analysis",
  LEGACY_ONE_KAI_PORTFOLIO_SOURCES: "/one/kai/portfolio/sources",
  LEGACY_ONE_KAI_MARKET: "/one/kai/market",
  LEGACY_KAI_ONBOARDING: "/kai/onboarding",
  LEGACY_ONE_KAI_ONBOARDING: "/one/kai/onboarding",
  LEGACY_KAI_IMPORT: "/kai/import",
  LEGACY_KAI_PLAID_OAUTH_RETURN: "/kai/plaid/oauth/return",
  LEGACY_KAI_PORTFOLIO: "/kai/portfolio",
  LEGACY_KAI_ANALYSIS: "/kai/analysis",
  /** One-release redirect only. Optimize is no longer a product surface. */
  LEGACY_KAI_OPTIMIZE_COMPAT: "/kai/optimize",
  /** Compatibility redirect only; new RIA entry points use the profile tab. */
  RIA_HOME: "/ria",
  RIA_ONBOARDING: "/ria/onboarding",
  RIA_CLAIM: "/ria/claim",
  RIA_CLIENTS: "/ria/clients",
  RIA_WORKSPACE: "/ria/workspace",
  RIA_REQUESTS: "/ria/requests",
  RIA_PICKS: "/ria/picks",
  RIA_SETTINGS: "/ria/settings",
  RIA_PROFILE: "/ria/profile",
  KAI_HOME: buildKaiMarketRoute("market"),
  /** Finite Market workspace. This is not a fourth Finance tab. */
  KAI_NEWS: "/one/finance/news",
  KAI_SETUP: "/one/setup/finance",
  KAI_IMPORT: "/one/finance/import",
  KAI_PLAID_OAUTH_RETURN: "/one/finance/plaid/oauth/return",
  KAI_PORTFOLIO: buildKaiMarketRoute("portfolio"),
  KAI_PORTFOLIO_HOLDINGS: "/one/finance/portfolio/holdings",
  KAI_PORTFOLIO_ALLOCATION: "/one/finance/portfolio/allocation",
  KAI_PORTFOLIO_PERFORMANCE: "/one/finance/portfolio/performance",
  KAI_PORTFOLIO_ANALYSIS: "/one/finance/portfolio/analysis",
  KAI_PORTFOLIO_SOURCES: "/one/finance/portfolio/sources",
  KAI_DASHBOARD: buildKaiMarketRoute("portfolio"),
  KAI_ANALYSIS: buildKaiMarketRoute("analysis"),
  /** One-release redirect only. Optimize is no longer a product surface. */
  KAI_OPTIMIZE_COMPAT: "/one/kai/optimize",
} as const;

/**
 * Names a link may carry in `/one/gmail?workspace=...`: a tab, or a
 * list in the Inbox menu. `kyc` is not a place in Mail: personal-detail
 * requests are answered on their own screen (`ROUTES.ONE_KYC`), and the Mail page
 * sends every existing `workspace=kyc` link there.
 */
export const GMAIL_DEEP_LINK_WORKSPACES = ["kyc", "inbox", "overview", "followups", "sent", "drafts", "receipts", "starred", "spam", "trash", "label"] as const;
export type GmailDeepLinkWorkspace = (typeof GMAIL_DEEP_LINK_WORKSPACES)[number];

/** The Mail view a `workspace` query names, or undefined for anything else. */
export function gmailDeepLinkWorkspace(
  value: string | null | undefined,
): GmailDeepLinkWorkspace | undefined {
  return (GMAIL_DEEP_LINK_WORKSPACES as readonly string[]).includes(String(value ?? ""))
    ? (value as GmailDeepLinkWorkspace)
    : undefined;
}

/**
 * The link that opens Mail on one view (its name is the only query), or, for
 * `kyc`, the KYC screen itself.
 */
export function buildGmailWorkspaceRoute(workspace: GmailDeepLinkWorkspace): string {
  return workspace === "kyc" ? ROUTES.ONE_KYC : withQuery(ROUTES.GMAIL, { workspace });
}

export function buildMarketplaceRiaProfileRoute(riaId?: string | null) {
  return withQuery(ROUTES.MARKETPLACE_RIA_PROFILE, { riaId });
}

export function buildPhoneMandateRoute(redirect?: string | null) {
  return withQuery(ROUTES.PHONE_MANDATE, { redirect });
}

/**
 * Returns to the public One introduction without relying on browser history.
 *
 * Login is a child of the anonymous onboarding journey, not of whichever
 * route happened to send a person to sign-in. Preserve a verified intended
 * destination so claiming One again continues the same journey, while a
 * missing or unsafe value resolves to the canonical root route.
 */
export function buildWelcomeRoute(redirect?: string | null) {
  const safeRedirect = normalizeInternalRouteHref(redirect);
  if (
    safeRedirect &&
    (safeRedirect === INVITE_TO_ONE_PATH ||
      isInvitationPreviewRoute(safeRedirect.split(/[?#]/, 1)[0] ?? ""))
  )
    return safeRedirect;
  return withQuery(ROUTES.HOME, {
    redirect: safeRedirect,
  });
}

/** A root terminal, outside the completed setup route family. */
export function buildInitialContactsWelcomeRoute(returnTo?: string | null): string {
  return withQuery(ROUTES.ONE_WELCOME, {
    return_to: initialContactsWelcomeDestination(returnTo),
  });
}

export function initialContactsWelcomeDestination(returnTo?: string | null): string {
  const safe = normalizeInternalRouteHref(returnTo);
  const path = normalizeStaticExportPathname(safe?.split(/[?#]/, 1)[0] ?? "");
  const financeResume = path === ROUTES.ONE_SETUP_FINANCE_IMPORT || path === ROUTES.ONE_SETUP_FINANCE;
  return safe && path !== ROUTES.ONE_WELCOME && (financeResume || !isOneSetupSurfaceRoute(path ?? "")) ? safe : ROUTES.HOME;
}

export function normalizeInternalRouteHref(
  value: string | null | undefined,
): string | null {
  const href = String(value ?? "").trim();
  if (!href) return null;
  if (!href.startsWith("/") || href.startsWith("//")) return null;
  if (/[\\\u0000-\u001f\u007f]/.test(href) || /%5c/i.test(href)) return null;
  try {
    const parsed = new URL(href, "https://one.local");
    if (parsed.origin !== "https://one.local") return null;
    const canonical = `${parsed.pathname}${parsed.search}${parsed.hash}`;
    return canonical === href ? canonical : null;
  } catch {
    return null;
  }
}

export function resolveInternalRouteHref(
  value: string | null | undefined,
  fallback: string,
): string {
  return normalizeInternalRouteHref(value) ?? fallback;
}

export function buildOneSetupKaiRoute(entries?: {
  from?: string | null;
  invite?: string | null;
}) {
  return withQuery(ROUTES.ONE_SETUP_FINANCE, {
    from: normalizeInternalRouteHref(entries?.from),
    invite: entries?.invite,
  });
}

/**
 * Setup-scoped workspace route for a single capability. Every first-run
 * capability lives here; normal product workspaces remain outside setup.
 */
export function buildOneSetupCapabilityRoute(capabilityId: string): string {
  return SETUP_CAPABILITY_ROUTES[capabilityId] ?? ROUTES.ONE_SETUP;
}

/**
 * Deprecated compatibility helper. Completion is never encoded in a URL.
 * Callers must use the setup coordinator's verified finish transition.
 */
export function buildOneSetupCapabilityFinishRoute(
  capabilityId: string,
): string {
  return buildOneSetupCapabilityRoute(capabilityId);
}

/** Static setup workspaces. This is intentionally exact rather than a prefix. */
export const SETUP_CAPABILITY_ROUTES: Readonly<Record<string, string>> = {
  gmail: ROUTES.ONE_SETUP_GMAIL,
  calendar: ROUTES.ONE_SETUP_CALENDAR,
  location: ROUTES.ONE_SETUP_LOCATION,
  email: ROUTES.ONE_SETUP_EMAIL,
  finance: ROUTES.ONE_SETUP_FINANCE,
  ria: ROUTES.ONE_SETUP_RIA,
  "connected-systems": ROUTES.ONE_SETUP_CONNECTED_SYSTEMS,
};

/**
 * Setup-owned routes that configure the root private agent but are not agent
 * capabilities. Keep these out of `SETUP_CAPABILITY_ROUTES`: they must be
 * admitted by the root journey without inventing capability completion or a
 * generated voice action.
 */
export const SETUP_NAVIGATION_ROUTES: readonly string[] = [
  // Legacy bookmarks must reach the exact redirect before any child guard.
  ROUTES.ONE_SETUP,
  // Product order: the cloud is named and authorized before AI access is chosen.
  ROUTES.ONE_SETUP_CLOUD,
  ROUTES.ONE_SETUP_CLOUD_AZURE_RETURN, // one-time code: admit during and after setup
  ROUTES.ONE_SETUP_CONNECTIONS,
];

/** Normal (post-setup) destinations; never use these to admit unresolved setup. */
export const CAPABILITY_HANDOFF_TARGETS: Readonly<Record<string, string>> = {
  finance: ROUTES.KAI_HOME,
  gmail: ROUTES.GMAIL,
  calendar: ROUTES.CALENDAR,
  email: ROUTES.ONE_KYC,
  location: ROUTES.ONE_LOCATION,
  ria: ROUTES.RIA_ONBOARDING,
  "connected-systems": ROUTES.CONNECTED_SYSTEMS,
};

export function resolveCapabilityHandoffTarget(capabilityId: string): string {
  return CAPABILITY_HANDOFF_TARGETS[capabilityId] ?? ROUTES.ONE_SETUP;
}

export type CompletedSetupCapabilityEntry =
  | { kind: "continue" }
  | { kind: "acknowledge"; target: string }
  | { kind: "redirect"; target: string };

/**
 * Resolve a durable completion before a capability setup body mounts.
 *
 * Location is the only capability with a first-run flow that can finish while
 * the root setup hub remains active. Re-entering that completed row briefly
 * acknowledges the saved result and returns to the hub; it must never replay
 * permissions, contacts, or the circle confirmation. Once root setup itself
 * is resolved, the canonical Location workspace remains the handoff target.
 */
export function resolveCompletedSetupCapabilityEntry({
  capabilityId,
  completedCapabilityIds,
  rootSetupResolved,
  allowCompletedFinanceEntry = false,
}: {
  capabilityId: string;
  completedCapabilityIds: readonly string[];
  rootSetupResolved: boolean;
  allowCompletedFinanceEntry?: boolean;
}): CompletedSetupCapabilityEntry {
  if (!completedCapabilityIds.includes(capabilityId)) return { kind: "continue" };
  if (capabilityId === "finance" && allowCompletedFinanceEntry) {
    return rootSetupResolved
      ? { kind: "redirect", target: ROUTES.KAI_HOME }
      : { kind: "redirect", target: ROUTES.ONE_SETUP };
  }
  if (capabilityId !== "location") return { kind: "continue" };

  return rootSetupResolved
    ? { kind: "redirect", target: ROUTES.ONE_LOCATION }
    : { kind: "acknowledge", target: ROUTES.ONE_SETUP };
}

/**
 * No normal product route is an unresolved-setup handoff target. This export
 * is retained for callers that need to distinguish the historical model.
 */
const GATED_CAPABILITY_HANDOFF_TARGETS: ReadonlySet<string> = new Set();

/**
 * True when `pathname` is a hard-gated capability handoff target (see
 * {@link GATED_CAPABILITY_HANDOFF_TARGETS}). `OneOnboardingGuard` uses this,
 * to identify canonical workspace destinations. Admission comes from the
 * durable active-capability record, never from a query marker.
 */
export function isCapabilityHandoffTarget(pathname: string): boolean {
  return GATED_CAPABILITY_HANDOFF_TARGETS.has(pathname);
}

/**
 * Route families an unresolved setup journey may enter for its ONE durable
 * active capability. This replaces the fragile `?from=/one/setup` admission
 * marker: query parameters describe navigation history, while the verified
 * pre-vault journey record supplies authority.
 *
 * Keep this deliberately narrow. A capability can navigate within its setup
 * workspace and callback routes, but it cannot use onboarding as a blanket
 * grant for unrelated signed-in surfaces.
 */
export const CAPABILITY_ONBOARDING_ROUTE_PREFIXES: Readonly<
  Record<string, readonly string[]>
> = {
  finance: [
    ROUTES.ONE_SETUP_FINANCE,
    ROUTES.ONE_SETUP_FINANCE_IMPORT,
    ROUTES.KAI_PLAID_OAUTH_RETURN,
    ROUTES.LEGACY_ONE_KAI_PLAID_OAUTH_RETURN,
  ],
  gmail: [ROUTES.ONE_SETUP_GMAIL, ROUTES.PROFILE_GMAIL_OAUTH_RETURN],
  calendar: [ROUTES.ONE_SETUP_CALENDAR, ROUTES.PROFILE_GOOGLE_OAUTH_RETURN],
  email: [ROUTES.ONE_SETUP_EMAIL],
  location: [ROUTES.ONE_SETUP_LOCATION],
  // RIA_CLAIM belongs to the ria capability: recognising an adviser from their
  // filed number routes here from setup, and the journey guard must admit it
  // or the redirect is bounced straight back to the hub.
  // RIA_PROFILE too: the claim done screen offers "View profile", and the RIA
  // onboarding page redirects established advisers there. Without admission the
  // guard bounces that redirect to the onboarding page, which redirects back to
  // the profile — an infinite loop while setup is unresolved.
  ria: [ROUTES.ONE_SETUP_RIA, ROUTES.RIA_CLAIM, ROUTES.RIA_PROFILE],
  "connected-systems": [ROUTES.ONE_SETUP_CONNECTED_SYSTEMS],
};

/** True only when the route belongs to the verified active capability. */
export function isCapabilityOnboardingRoute(
  capabilityId: string | null | undefined,
  pathname: string,
): boolean {
  if (!capabilityId) return false;
  const normalizedPathname = normalizeStaticExportPathname(pathname);
  return (CAPABILITY_ONBOARDING_ROUTE_PREFIXES[capabilityId] || []).some(
    (route) => normalizedPathname === route,
  );
}

/** Resolve the authored capability whose onboarding route family owns a path. */
export function resolveOnboardingCapabilityForRoute(
  pathname: string,
): string | null {
  const normalizedPathname = normalizeStaticExportPathname(pathname);
  for (const [capabilityId, prefixes] of Object.entries(
    CAPABILITY_ONBOARDING_ROUTE_PREFIXES,
  )) {
    if (prefixes.some((route) => normalizedPathname === route)) {
      return capabilityId;
    }
  }
  return null;
}

/** True when completed Location setup owns the requested workspace route. */
export function isCompletedLocationWorkspaceRoute(
  completedCapabilityIds: readonly string[] | null | undefined,
  pathname: string,
): boolean {
  if (!completedCapabilityIds?.includes("location")) {
    return false;
  }
  const normalizedPathname = normalizeStaticExportPathname(pathname);
  return (
    normalizedPathname === ROUTES.ONE_LOCATION ||
    normalizedPathname.startsWith(`${ROUTES.ONE_LOCATION}/`)
  );
}

/**
 * Anonymous/editorial, prerequisite, and account-recovery routes that never
 * participate in the authenticated root-setup admission decision. Profile is
 * deliberately exempt so a failed setup/bootstrap dependency can never trap a
 * signed-in user away from sign-out or account deletion.
 */
export function isOnboardingAdmissionExemptRoute(pathname: string): boolean {
  const normalizedPathname = normalizeStaticExportPathname(pathname);
  return (
    normalizedPathname === ROUTES.CALENDAR_BOOK ||
    normalizedPathname === ROUTES.CALENDAR_RESCHEDULE ||
    normalizedPathname === ROUTES.HOME ||
    normalizedPathname === ROUTES.WELCOME ||
    normalizedPathname === ROUTES.DEVELOPERS ||
    normalizedPathname === ROUTES.RESEARCH ||
    normalizedPathname.startsWith(`${ROUTES.RESEARCH}/`) ||
    normalizedPathname === ROUTES.BLOG ||
    normalizedPathname.startsWith(`${ROUTES.BLOG}/`) ||
    normalizedPathname === ROUTES.DESIGN_SYSTEM ||
    normalizedPathname === ROUTES.MANISH_SAINANI ||
    normalizedPathname === ROUTES.LOGIN ||
    isFirebaseSessionOnlyRoute(normalizedPathname) ||
    normalizedPathname === ROUTES.GETTING_STARTED ||
    normalizedPathname === ROUTES.DELETE_ACCOUNT ||
    normalizedPathname === ROUTES.PRIVACY ||
    normalizedPathname === ROUTES.TERMS ||
    normalizedPathname === ROUTES.PHONE_MANDATE ||
    // Local-only visual fixture; it must not be blocked by the signed-in
    // setup admission gate when reviewing UI without mail authentication.
    normalizedPathname === "/one-location-links-visual-preview" ||
    // Reached straight from the phone mandate when the number the adviser just
    // verified is on an SEC filing, before any capability is active.
    normalizedPathname === ROUTES.RIA_CLAIM ||
    normalizedPathname === ROUTES.LOGOUT ||
    normalizedPathname === ROUTES.WALLET_CARD_OPEN ||
    normalizedPathname === ROUTES.PROFILE ||
    normalizedPathname.startsWith(`${ROUTES.PROFILE}/`) ||
    normalizedPathname.startsWith("/people/") ||
    normalizedPathname === "/email/unsubscribe" ||
    normalizedPathname.startsWith("/email/unsubscribe/") ||
    normalizedPathname.startsWith(`${ROUTES.ONE_LOCATION}/view/`) ||
    normalizedPathname.startsWith(`${ROUTES.ONE_LOCATION}/request/`) ||
    isInvitationPreviewRoute(normalizedPathname)
  );
}

/** Routes that require Firebase identity, but no setup or private-place state. */
export function isFirebaseSessionOnlyRoute(pathname: string): boolean {
  const pathOnly = String(pathname || "/").split(/[?#]/, 1)[0] || "/";
  const normalized = normalizeStaticExportPathname(pathOnly);
  return normalized === HUSHH_TECH_LAUNCH_PATH || normalized === DESKTOP_SIGN_IN_PATH ||
    normalized === DESKTOP_CONTINUE_PATH;
}

/**
 * Build a `/one/setup` hub route. A specific capability can be deep-linked via
 * the `feature` query param (e.g. `/one/setup?feature=gmail`). Query-backed
 * (not a `[feature]` path segment) so the Capacitor static export does not need
 * `generateStaticParams` for every capability id.
 */
export function buildOneSetupRoute(entries?: {
  feature?: string | null;
  from?: string | null;
  returnTo?: string | null;
}) {
  return withQuery(ROUTES.ONE_SETUP, {
    feature: entries?.feature,
    from: normalizeInternalRouteHref(entries?.from),
    return_to: normalizeInternalRouteHref(entries?.returnTo),
  });
}

/** A setup return target is navigation intent, never completion authority. */
export function resolveOneSetupReturnTo(
  value: string | null | undefined,
): string | null {
  const safe = normalizeInternalRouteHref(value);
  return safe && !isOneSetupSurfaceRoute(safe.split(/[?#]/, 1)[0] ?? "")
    ? safe
    : null;
}

export function buildOneChatEntry(returnTo?: string | null): string {
  const target = normalizeInternalRouteHref(returnTo);
  if (!target) return ROUTES.HOME;
  const path = normalizeStaticExportPathname(new URL(target, "https://one.local").pathname);
  if (isOneSetupRoute(path) || [ROUTES.HOME, ROUTES.LOGIN, ROUTES.PHONE_MANDATE, "/setup", "/onboarding", "/one/onboarding"].some((route) => path === route)) return ROUTES.HOME;
  return withQuery(ROUTES.HOME, { return_to: target });
}

export function buildOneSetupConnectionsRoute(
  returnTo?: string | null,
): string {
  return withQuery(ROUTES.ONE_SETUP_CONNECTIONS, {
    return_to: resolveOneSetupReturnTo(returnTo),
  });
}

export function buildOneSetupCloudRoute(returnTo?: string | null): string {
  return withQuery(ROUTES.ONE_SETUP_CLOUD, {
    return_to: resolveOneSetupReturnTo(returnTo),
  });
}

/** Resume the memory-only Finance selection without losing its later return. */
export function buildOneSetupFinanceImportRoute(returnTo?: string | null): string {
  return withQuery(ROUTES.ONE_SETUP_FINANCE_IMPORT, {
    return_to: resolveOneSetupReturnTo(returnTo),
  });
}

/** Shared by the root terminal and its admission guard during cache settlement. */
export function resolveOneSetupCompletionTarget(
  returnTo: string | null | undefined,
  hasFinanceIntent: boolean,
): string {
  return hasFinanceIntent
    ? buildOneSetupFinanceImportRoute(returnTo)
    : resolveOneSetupReturnTo(returnTo) ?? ROUTES.HOME;
}

export function buildProfileVaultRoute(returnTo?: string | null) {
  return withQuery(ROUTES.PROFILE_SECURITY, {
    unlock_vault: "1",
    return_to: returnTo,
  });
}

export function buildMarketplaceConnectionsRoute(entries?: {
  tab?: "pending" | "active" | "previous" | null;
  selected?: string | null;
}) {
  return withQuery(ROUTES.CONSENTS, {
    tab: entries?.tab,
    requestId: entries?.selected,
  });
}

export function buildConnectedSystemRoute(
  systemId?: string | null,
  entries?: { agentActionId?: string | null },
) {
  const normalized = String(systemId ?? "").trim();
  if (!normalized) return ROUTES.CONNECTED_SYSTEMS;
  return withQuery(
    `${ROUTES.CONNECTED_SYSTEMS}/${encodeURIComponent(normalized)}`,
    {
      agentActionId: entries?.agentActionId,
    },
  );
}

export function buildMarketplaceConnectionPortfolioRoute(
  connectionId?: string | null,
) {
  const normalized = String(connectionId ?? "").trim();
  if (!normalized) return ROUTES.RIA_CLIENTS;
  return buildRiaClientWorkspaceRoute(normalized, { tab: "kai" });
}

export function buildRiaClientWorkspaceRoute(
  clientId?: string | null,
  entries?: {
    tab?: "overview" | "access" | "kai" | "explorer" | null;
    testProfile?: boolean | null;
  },
) {
  const normalized = String(clientId ?? "").trim();
  if (!normalized) return ROUTES.RIA_CLIENTS;
  return withQuery(`${ROUTES.RIA_CLIENTS}/${encodeURIComponent(normalized)}`, {
    tab: entries?.tab,
    test_profile: entries?.testProfile ? "1" : null,
  });
}

export function buildRiaClientAccountRoute(
  clientId?: string | null,
  accountId?: string | null,
  entries?: {
    testProfile?: boolean | null;
  },
) {
  const normalizedClientId = String(clientId ?? "").trim();
  const normalizedAccountId = String(accountId ?? "").trim();
  if (!normalizedClientId || !normalizedAccountId) return ROUTES.RIA_CLIENTS;
  return withQuery(
    `${ROUTES.RIA_CLIENTS}/${encodeURIComponent(normalizedClientId)}/accounts/${encodeURIComponent(
      normalizedAccountId,
    )}`,
    {
      test_profile: entries?.testProfile ? "1" : null,
    },
  );
}

export function buildRiaClientRequestRoute(
  clientId?: string | null,
  requestId?: string | null,
  entries?: {
    testProfile?: boolean | null;
  },
) {
  const normalizedClientId = String(clientId ?? "").trim();
  const normalizedRequestId = String(requestId ?? "").trim();
  if (!normalizedClientId || !normalizedRequestId) return ROUTES.RIA_CLIENTS;
  return withQuery(
    `${ROUTES.RIA_CLIENTS}/${encodeURIComponent(normalizedClientId)}/requests/${encodeURIComponent(
      normalizedRequestId,
    )}`,
    {
      test_profile: entries?.testProfile ? "1" : null,
    },
  );
}

export function buildRiaWorkspaceRoute(
  clientId?: string | null,
  entries?: {
    tab?: "overview" | "access" | "kai" | "explorer" | null;
    testProfile?: boolean | null;
  },
) {
  return buildRiaClientWorkspaceRoute(clientId, entries);
}

export function buildKaiAnalysisPreviewRoute(entries?: {
  ticker?: string | null;
  pickSource?: string | null;
}) {
  return withQuery(ROUTES.KAI_ANALYSIS, {
    ticker: entries?.ticker,
    pick_source: entries?.pickSource,
  });
}

/** Match the retired root only, including its static export spelling. */
export function isOneSetupRoute(pathname: string): boolean {
  return normalizeStaticExportPathname(pathname) === ROUTES.ONE_SETUP;
}

/**
 * Capacitor uses Next's static export, which represents directory routes with
 * a trailing slash (and may expose the backing index document while settling
 * a WebView navigation). Route admission must compare the logical app route,
 * not that transport-specific pathname shape.
 */
export function normalizeStaticExportPathname(pathname: string): string {
  const withoutIndexDocument = String(pathname || "/").replace(
    /\/index\.html$/i,
    "",
  );
  const withoutTrailingSlash = withoutIndexDocument.replace(/\/+$/, "");
  return withoutTrailingSlash || "/";
}

/**
 * The setup-scoped per-capability step route, e.g. `/one/setup/gmail`.
 * Distinct from the investor-preferences WIZARD: the step records the capability
 * signal and forwards to the canonical capability route. The guard must ALLOW it
 * through (it lives under `/one/setup/*`) but must NOT treat it as the wizard —
 * otherwise a resolved user tapping a setup tile would be bounced to `/one`
 * instead of reaching the capability. Only KNOWN capability ids match, so
 * reserved wizard and compatibility sub-paths are unaffected.
 */
export function isOneSetupCapabilityRoute(pathname: string): boolean {
  return Object.values(SETUP_CAPABILITY_ROUTES).includes(
    normalizeStaticExportPathname(pathname),
  );
}

export function isOneSetupNavigationRoute(pathname: string): boolean {
  return SETUP_NAVIGATION_ROUTES.includes(
    normalizeStaticExportPathname(pathname),
  );
}

/**
 * The investor-preferences wizard routes at `/one/setup/finance` and its
 * source-selection child. The legacy `/one/setup/kai` route is compatibility-only.
 * This is distinct from
 * {@link isOneSetupRoute} and {@link isOneSetupCapabilityRoute}: the wizard is
 * the guided preferences sub-step, while the old hub redirects to chat and
 * the capability handoff is a transient redirector.
 */
export function isOneSetupWizardRoute(pathname: string): boolean {
  const normalizedPathname = normalizeStaticExportPathname(pathname);
  return (
    normalizedPathname === ROUTES.ONE_SETUP_FINANCE ||
    normalizedPathname === ROUTES.ONE_SETUP_FINANCE_IMPORT ||
    normalizedPathname === ROUTES.ONE_SETUP_KAI
  );
}

/**
 * True for any route in the One setup surface: the legacy `/one/setup` redirect,
 * the investor-preferences wizard at `/one/setup/finance`, OR a per-capability
 * handoff at `/one/setup/<id>`. Guards and chrome use this so all render setup
 * chrome and are allowed through the setup gate while the root flow is
 * unresolved.
 */
export function isOneSetupSurfaceRoute(pathname: string): boolean {
  return (
    isOneSetupRoute(pathname) ||
    isOneSetupNavigationRoute(pathname) ||
    isOneSetupCapabilityRoute(pathname) ||
    isOneSetupWizardRoute(pathname)
  );
}

/**
 * Public Wallet Profile prefix. Deliberately a module-local constant rather
 * than a ROUTES entry: `/c` is a token namespace with no page of its own, so it
 * needs neither a native-route-inventory classification nor a ROUTES-derived
 * app-route-layout entry. Precedent: the location public-invite prefix is
 * likewise not a ROUTES value.
 */
const WALLET_CARD_PUBLIC_PREFIX = "/c";

/** Only invitation presentation is public; neighboring Location routes are not. */
export function isInvitationPreviewRoute(pathname: string): boolean {
  const path = normalizeStaticExportPathname(pathname);
  return (
    path === ROUTES.WORLD_MODEL_INVITE || path === ROUTES.CIRCLE_JOIN || /^\/one\/location\/invite\/[^/]+$/.test(path)
  );
}

/** Exact, sanitized invitation destinations admitted by the Profile lock flow. */
export function normalizeInvitationReturnTo(
  value: string | null | undefined,
): string | null {
  const safe = normalizeInternalRouteHref(value);
  if (!safe) return null;
  const url = new URL(safe, "https://one.local");
  const isCircleJoin =
    normalizeStaticExportPathname(url.pathname) === ROUTES.CONNECT &&
    url.searchParams.get("action") === "join-circle";
  return isInvitationPreviewRoute(url.pathname) || isCircleJoin ? safe : null;
}

export function isPublicRoute(pathname: string): boolean {
  const normalizedPathname = normalizeStaticExportPathname(pathname);
  return (
    normalizedPathname === ROUTES.CALENDAR_BOOK ||
    normalizedPathname === ROUTES.CALENDAR_RESCHEDULE ||
    normalizedPathname === ROUTES.HOME ||
    normalizedPathname === ROUTES.WELCOME ||
    normalizedPathname === ROUTES.DEVELOPERS ||
    normalizedPathname === ROUTES.LOGIN ||
    normalizedPathname === ROUTES.GETTING_STARTED ||
    normalizedPathname === ROUTES.DELETE_ACCOUNT ||
    normalizedPathname === ROUTES.PRIVACY ||
    normalizedPathname === ROUTES.TERMS ||
    normalizedPathname === ROUTES.PHONE_MANDATE ||
    normalizedPathname === ROUTES.LOGOUT ||
    normalizedPathname === ROUTES.WALLET_CARD_OPEN ||
    normalizedPathname === ROUTES.RESEARCH ||
    normalizedPathname.startsWith(`${ROUTES.RESEARCH}/`) ||
    normalizedPathname === ROUTES.BLOG ||
    normalizedPathname.startsWith(`${ROUTES.BLOG}/`) ||
    normalizedPathname === ROUTES.DESIGN_SYSTEM ||
    normalizedPathname === ROUTES.MANISH_SAINANI ||
    isInvitationPreviewRoute(normalizedPathname) ||
    // Both prefixes. `/view/` is where public live-location links point now;
    // `/request/` is what every link minted before the rename carries, and it
    // has to stay public or those land on /login instead of on the forwarder
    // that would have taken them to the right page.
    normalizedPathname.startsWith(`${ROUTES.ONE_LOCATION}/view/`) ||
    normalizedPathname.startsWith(`${ROUTES.ONE_LOCATION}/request/`) ||
    normalizedPathname === "/email/unsubscribe" ||
    normalizedPathname.startsWith("/email/unsubscribe/") ||
    normalizedPathname === WALLET_CARD_PUBLIC_PREFIX ||
    normalizedPathname.startsWith(`${WALLET_CARD_PUBLIC_PREFIX}/`)
  );
}

/**
 * Routes that must emit no analytics at all (Wallet Profile contract §7).
 *
 * A visitor scanning someone's Wallet Profile QR never agreed to anything with
 * us — they are not a user, they arrived from a stranger's printed code, and we
 * do not get to measure them. Deliberately much narrower than `isPublicRoute`:
 * the marketing and auth routes there are ours to instrument.
 */
export function isAnalyticsExemptRoute(pathname: string): boolean {
  const normalizedPathname = normalizeStaticExportPathname(pathname);
  return (
    normalizedPathname === ROUTES.CALENDAR_BOOK ||
    normalizedPathname === ROUTES.CALENDAR_RESCHEDULE ||
    normalizedPathname === ROUTES.DESIGN_SYSTEM ||
    normalizedPathname === ROUTES.WALLET_CARD_OPEN ||
    normalizedPathname === "/email/unsubscribe" ||
    normalizedPathname.startsWith("/email/unsubscribe/") ||
    normalizedPathname === WALLET_CARD_PUBLIC_PREFIX ||
    normalizedPathname.startsWith(`${WALLET_CARD_PUBLIC_PREFIX}/`)
  );
}

/**
 * Public editorial routes that share One's Foundation ambient presentation and
 * voice-only controls. Keep this narrower than isPublicRoute: auth, profile,
 * phone, and public invite routes have their own security/UI contracts.
 */
export function isFoundationPublicRoute(pathname: string): boolean {
  const normalizedPathname = normalizeStaticExportPathname(pathname);
  return (
    normalizedPathname === ROUTES.HOME ||
    normalizedPathname === ROUTES.WELCOME ||
    normalizedPathname === ROUTES.DEVELOPERS ||
    normalizedPathname === ROUTES.RESEARCH ||
    normalizedPathname.startsWith(`${ROUTES.RESEARCH}/`) ||
    normalizedPathname === ROUTES.BLOG ||
    normalizedPathname.startsWith(`${ROUTES.BLOG}/`) ||
    normalizedPathname === ROUTES.MANISH_SAINANI
  );
}

/**
 * Legal documents and public editorial/knowledge destinations (`/privacy`,
 * `/terms`, `/welcome`, `/research`, `/blog`, `/developers`) are reading
 * surfaces and never mount floating voice or vault command chrome.
 */
export function isPublicEditorialOrLegalRoute(pathname: string): boolean {
  const normalizedPathname = normalizeStaticExportPathname(pathname);
  return (
    normalizedPathname === ROUTES.PRIVACY ||
    normalizedPathname === ROUTES.TERMS ||
    normalizedPathname === ROUTES.DESIGN_SYSTEM ||
    normalizedPathname === "/email/unsubscribe" ||
    normalizedPathname.startsWith("/email/unsubscribe/") ||
    normalizedPathname === ROUTES.WELCOME ||
    normalizedPathname === ROUTES.DEVELOPERS ||
    normalizedPathname.startsWith(`${ROUTES.DEVELOPERS}/`) ||
    normalizedPathname === ROUTES.RESEARCH ||
    normalizedPathname.startsWith(`${ROUTES.RESEARCH}/`) ||
    normalizedPathname === ROUTES.BLOG ||
    normalizedPathname.startsWith(`${ROUTES.BLOG}/`) ||
    normalizedPathname === ROUTES.MANISH_SAINANI
  );
}

export function isRiaRoute(pathname: string): boolean {
  const normalizedPathname = normalizeStaticExportPathname(pathname);
  return (
    normalizedPathname === ROUTES.RIA_HOME ||
    normalizedPathname.startsWith(`${ROUTES.RIA_HOME}/`)
  );
}

export function isRiaOnboardingRoute(pathname: string): boolean {
  const normalizedPathname = normalizeStaticExportPathname(pathname);
  return (
    normalizedPathname === ROUTES.RIA_ONBOARDING ||
    normalizedPathname.startsWith(`${ROUTES.RIA_ONBOARDING}/`)
  );
}

export function isRiaActionBarRoute(
  pathname: string | null | undefined,
): boolean {
  const path = pathname ?? "";
  return isRiaRoute(path) && !isRiaOnboardingRoute(path);
}
