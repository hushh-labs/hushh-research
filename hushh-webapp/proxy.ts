// proxy.ts
// Next.js 16 Proxy for Route Protection (formerly middleware.ts)

import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { absoluteUrl, PUBLIC_CANONICAL_PATHS, isIndexablePath, isProductionIndexing } from "./lib/seo/site";
import { isOneProductionAlias, ONE_PRODUCTION_ORIGIN } from "./lib/one/app-origin";
import {
  CSP_NONCE_HEADER,
  applyWebSecurityHeaders,
  buildWebContentSecurityPolicy,
  generateCspNonce,
  isHttpsRequest,
} from "./lib/security/headers";
import { ROUTES, buildOneChatEntry, buildKaiMarketRoute, isAnalyticsExemptRoute, isPublicRoute } from "./lib/navigation/routes";
import {
  DEFAULT_PENDING_ATTRIBUTION_TTL_MS,
  PENDING_ATTRIBUTION_COOKIE_NAME,
  PENDING_ATTRIBUTION_QUERY_PARAM,
  resolveSharedAttributionCookieDomain,
  sanitizePendingAttributionId,
} from "./lib/referral/pending-attribution";
import { resolveProfileRouteState } from "./lib/navigation/profile-routes";
import { commerceReturnAttempt } from "./lib/services/scope-commerce-return";
import {
  LEGACY_PUBLIC_LOCATION_REQUEST_PREFIX,
  PUBLIC_LOCATION_VIEW_PREFIX,
} from "./lib/one-location/public-invite-url";

// Routes that don't require authentication (VaultLockGuard handles protected routes)
const PUBLIC_ROUTES: readonly string[] = [
  ROUTES.HOME,
  ROUTES.DEVELOPERS,
  ROUTES.LOGIN,
  ROUTES.PHONE_MANDATE,
  ROUTES.LOGOUT,
];

// API routes are handled separately
const API_PREFIX = "/api";
const LEGACY_CONNECT_ROOT = "/connect";
const DIRECT_PROFILE_ROUTES = new Set<string>([
  ROUTES.PROFILE_SECURITY_DEVICE_AUTHORIZE,
  ROUTES.ONE_PROFILE_DISCOVERY,
  ROUTES.PROFILE_CONNECTORS,
  ROUTES.PROFILE_HOSTING,
  ROUTES.PROFILE_SOFTWARE_UPDATES,
  ROUTES.PROFILE_WORLD_MODEL,
]);

const LEGACY_ROUTE_REDIRECTS: Record<string, string> = {
  "/chat": ROUTES.HOME,
  [ROUTES.LEGACY_AGENT]: ROUTES.HOME,
  [ROUTES.LEGACY_KAI_HOME]: ROUTES.KAI_HOME,
  [ROUTES.LEGACY_ONE_KAI_HOME]: ROUTES.KAI_HOME,
  [ROUTES.LEGACY_ONE_KAI_NEWS]: ROUTES.KAI_NEWS,
  [ROUTES.LEGACY_ONE_KAI_IMPORT]: ROUTES.KAI_IMPORT,
  [ROUTES.LEGACY_ONE_KAI_PORTFOLIO_HOLDINGS]: ROUTES.KAI_PORTFOLIO_HOLDINGS,
  [ROUTES.LEGACY_ONE_KAI_PORTFOLIO_ALLOCATION]: ROUTES.KAI_PORTFOLIO_ALLOCATION,
  [ROUTES.LEGACY_ONE_KAI_PORTFOLIO_PERFORMANCE]: ROUTES.KAI_PORTFOLIO_PERFORMANCE,
  [ROUTES.LEGACY_ONE_KAI_PORTFOLIO_ANALYSIS]: ROUTES.KAI_PORTFOLIO_ANALYSIS,
  [ROUTES.LEGACY_ONE_KAI_PORTFOLIO_SOURCES]: ROUTES.KAI_PORTFOLIO_SOURCES,
  [ROUTES.LEGACY_ONE_KAI_MARKET]: ROUTES.KAI_HOME,
  [ROUTES.LEGACY_KAI_ANALYSIS]: ROUTES.KAI_ANALYSIS,
  [ROUTES.LEGACY_KAI_IMPORT]: ROUTES.KAI_IMPORT,
  "/kai/investments": ROUTES.KAI_PORTFOLIO,
  "/one/kai/investments": ROUTES.KAI_PORTFOLIO,
  "/kai/funding-trade": ROUTES.KAI_PORTFOLIO,
  "/one/kai/funding-trade": ROUTES.KAI_PORTFOLIO,
  [ROUTES.LEGACY_KAI_ONBOARDING]: ROUTES.ONE_SETUP_FINANCE,
  [ROUTES.LEGACY_ONE_KAI_ONBOARDING]: ROUTES.ONE_SETUP_FINANCE,
  [ROUTES.ONE_SETUP_KAI]: ROUTES.ONE_SETUP_FINANCE,
  [ROUTES.LEGACY_KAI_OPTIMIZE_COMPAT]: ROUTES.KAI_PORTFOLIO,
  [ROUTES.KAI_OPTIMIZE_COMPAT]: ROUTES.KAI_PORTFOLIO,
  [ROUTES.LEGACY_KAI_PORTFOLIO]: ROUTES.KAI_PORTFOLIO,
  [ROUTES.LEGACY_KAI_PLAID_OAUTH_RETURN]: ROUTES.LEGACY_ONE_KAI_PLAID_OAUTH_RETURN,
  "/kai/dashboard": ROUTES.KAI_DASHBOARD,
  "/kai/dashboard/analysis": ROUTES.KAI_ANALYSIS,
  "/one/kai/portfolio": ROUTES.KAI_PORTFOLIO,
  "/one/kai/analysis": ROUTES.KAI_ANALYSIS,
  "/one/finance/portfolio": ROUTES.KAI_PORTFOLIO,
  "/one/finance/analysis": ROUTES.KAI_ANALYSIS,
  "/one/finance/history": buildKaiMarketRoute("analysis", { view: "history" }),
  "/one/kai/history": buildKaiMarketRoute("analysis", { view: "history" }),
  "/kai/history": buildKaiMarketRoute("analysis", { view: "history" }),
  "/one/finance/stocks": "/one/finance?tab=analysis",
  "/one/finance/market": ROUTES.KAI_HOME,
  // Canonical onboarding and hosting-setup aliases so deep links and bookmarks
  // always land inside the governed setup and Back-navigation graph.
  "/one/setup": ROUTES.HOME,
  "/one/setup/index.html": ROUTES.HOME,
  "/onboarding": ROUTES.HOME,
  "/one/onboarding": ROUTES.HOME,
  "/setup": ROUTES.HOME,
  "/one/setup/hosting": ROUTES.ONE_SETUP_CLOUD,
  "/one/profile/hosting/setup": ROUTES.ONE_SETUP_CLOUD,
  "/profile/hosting/setup": ROUTES.ONE_SETUP_CLOUD,
  [ROUTES.PROFILE_ACCESS]: ROUTES.CONSENTS,
  "/profile/access": ROUTES.CONSENTS,
  [ROUTES.PROFILE_RECEIPTS]: ROUTES.GMAIL,
  "/profile/receipts": ROUTES.GMAIL,
  [ROUTES.PROFILE_PKM]: ROUTES.PKM,
  "/profile/pkm": ROUTES.PKM,
  [ROUTES.PROFILE_REFERRALS]: ROUTES.ONE_REFERRALS,
  "/profile/referrals": ROUTES.ONE_REFERRALS,
  [ROUTES.PKM_RECENT]: ROUTES.PKM,
  [ROUTES.PKM_LOGINS]: "/one/vault?tab=logins",
};

// A permanent redirect is deliberately opt-in. Keep callbacks, non-document
// requests and unknown state on the origin that owns the browser session.
function canonicalEntry(request: NextRequest): NextResponse | null {
  if (process.env.HUSHH_ONE_ALIAS_REDIRECTS !== "1" || !isProductionIndexing()) return null;
  const { pathname, search, searchParams, host } = request.nextUrl;
  const authority = (request.headers.get("host") ?? host).toLowerCase().replace(/:443$/, "");
  if (!isOneProductionAlias(`https://${authority}`)) return null;
  if (request.method !== "GET" && request.method !== "HEAD") return null;
  const destination = request.headers.get("sec-fetch-dest");
  if ((destination && destination !== "document") || request.headers.has("rsc") ||
      request.headers.has("next-router-prefetch") || request.headers.get("purpose") === "prefetch") return null;

  // New public entries, including invitations, land before attribution capture.
  // Never send an unrecognised route or query (including OAuth state) across hosts.
  if (pathname === "/delete-account") return null;
  if (!isIndexablePath(pathname) && pathname !== "/one" && !/^\/r\/[^/]+\/?$/.test(pathname)) return null;
  for (const key of searchParams.keys()) {
    if (!/^(?:invite|ref|source|tab|utm_[a-z_]+)$/.test(key)) return null;
  }

  const target = new URL(ONE_PRODUCTION_ORIGIN);
  target.pathname = pathname;
  target.search = search;
  // Do not let a cached 301 capture subsequent same-origin auth or RSC requests.
  return NextResponse.redirect(target, { status: 301, headers: { "Cache-Control": "private, no-store" } });
}

function routeRequest(request: NextRequest, requestHeaders?: Headers) {
  const { pathname } = request.nextUrl;
  const host = request.headers.get("host") || "";

  const legacyHostTargets: Record<string, string> = {
    "uat.kai.hushh.ai": "uat.one.hushh.ai",
    "dev.kai.hushh.ai": "dev.one.hushh.ai",
    "kai.hushh.ai": "one.hushh.ai",
  };
  const legacyHostTarget = legacyHostTargets[host];
  if (legacyHostTarget) {
    const url = request.nextUrl.clone();
    url.host = legacyHostTarget;
    url.protocol = "https:";
    return NextResponse.redirect(url, 301);
  }

  // Next can receive a trailing-slash variant before its own canonicalization
  // runs. Keep the retired Agent entrypoint compatible in both forms so it
  // never falls through to a missing page.
  const legacyRedirectPath = pathname.endsWith("/")
    ? pathname.slice(0, -1)
    : pathname;
  const legacyRedirectTarget = LEGACY_ROUTE_REDIRECTS[legacyRedirectPath];
  if (legacyRedirectTarget) {
    const url = request.nextUrl.clone();
    if (["/one/setup", "/one/setup/index.html", "/setup", "/one/onboarding", "/onboarding"].includes(legacyRedirectPath)) {
      const target = buildOneChatEntry(url.searchParams.get("return_to"));
      return NextResponse.redirect(new URL(target, url));
    }
    const [targetPath = legacyRedirectTarget, targetSearch] = legacyRedirectTarget.split("?");
    url.pathname = targetPath;
    if (targetSearch) {
      // The canonical target supplies the default tab, while an explicit
      // legacy query (for example `/kai?tab=portfolio`) always wins.
      const defaults = new URLSearchParams(targetSearch);
      defaults.forEach((value, key) => {
        if (!url.searchParams.has(key)) url.searchParams.set(key, value);
      });
    }
    return NextResponse.redirect(url);
  }

  if (
    (pathname === "/one/profile" ||
      pathname === "/profile" ||
      pathname.startsWith("/one/profile/") ||
      pathname.startsWith("/profile/")) &&
    !DIRECT_PROFILE_ROUTES.has(legacyRedirectPath) &&
    !commerceReturnAttempt(pathname + request.nextUrl.search) &&
    !pathname.includes("oauth/return") &&
    !(pathname.replace(/\/$/, "") === ROUTES.PROFILE_WORLD_MODEL &&
      request.nextUrl.searchParams.has("claim"))
  ) {
    const rawSubpath = pathname
      .replace(/^\/one\/profile\/?/, "")
      .replace(/^\/profile\/?/, "");
    const url = request.nextUrl.clone();
    url.pathname = ROUTES.ONE_HOME;
    url.searchParams.set("profile_pane", "1");
    if (rawSubpath) {
      // Path suffixes are not pane identifiers (for example kai-preferences
      // and support-routing). Reuse the authored route mapping used by Back.
      const state = resolveProfileRouteState(`${ROUTES.PROFILE}/${rawSubpath}`, url.searchParams);
      url.searchParams.delete("profile_panel");
      url.searchParams.delete("profile_detail");
      if (state.panel) url.searchParams.set("profile_panel", state.panel);
      if (state.detail) url.searchParams.set("profile_detail", state.detail);
    }
    // Connectors names its detail in the query (`?connector=google_drive`);
    // carry it into the pane's detail instead of leaving a stray parameter.
    if (rawSubpath === "connectors") {
      url.searchParams.delete("connector");
    }
    return NextResponse.redirect(url);
  }

  for (const [legacyRoot, canonicalRoot] of [
    [LEGACY_CONNECT_ROOT, ROUTES.CONNECT],
    // Public live-location links. The page moved to `/view` because "request"
    // described the submission form this route used to be, not the location it
    // shows — but the old path is already inside messages that were sent, so it
    // redirects rather than 404s. Deliberately a redirect and not a rewrite:
    // the recipient should SEE the honest path once they arrive, which is the
    // whole reason for the rename.
    [LEGACY_PUBLIC_LOCATION_REQUEST_PREFIX, PUBLIC_LOCATION_VIEW_PREFIX],
  ] as const) {
    if (pathname !== legacyRoot && !pathname.startsWith(`${legacyRoot}/`)) {
      continue;
    }
    const url = request.nextUrl.clone();
    url.pathname = `${canonicalRoot}${pathname.slice(legacyRoot.length)}`;
    return NextResponse.redirect(url);
  }

  // RFC 8058 One-Click Unsubscribe sends `POST /email/unsubscribe/<token>` to the
  // exact same One URL that browsers open via `GET /email/unsubscribe/<token>`.
  // Rewrite POST requests directly to the server route handler while keeping GET
  // on the App Router page.
  if (
    request.method === "POST" &&
    (pathname === "/email/unsubscribe" ||
      pathname.startsWith("/email/unsubscribe/"))
  ) {
    const rewriteUrl = request.nextUrl.clone();
    rewriteUrl.pathname = `/api${pathname}`;
    return requestHeaders
      ? NextResponse.rewrite(rewriteUrl, { request: { headers: requestHeaders } })
      : NextResponse.rewrite(rewriteUrl);
  }

  // Allow all API routes (they handle their own auth)
  if (pathname.startsWith(API_PREFIX)) {
    return NextResponse.next();
  }

  // Allow public routes
  if (PUBLIC_ROUTES.includes(pathname) || isPublicRoute(pathname)) {
    return requestHeaders
      ? NextResponse.next({ request: { headers: requestHeaders } })
      : NextResponse.next();
  }

  // Allow static files and Next.js internals
  if (
    pathname.startsWith("/_next") ||
    pathname.startsWith("/favicon") ||
    pathname.includes(".")
  ) {
    // A page address may contain a dot, so it still needs the nonce its policy names.
    return requestHeaders
      ? NextResponse.next({ request: { headers: requestHeaders } })
      : NextResponse.next();
  }

  // =========================================================================
  // IMPORTANT: Firebase Auth is CLIENT-SIDE. We cannot reliably check auth
  // server-side in proxy without session cookies (which we don't use).
  //
  // Auth is handled by:
  // 1. VaultLockGuard in dashboard/consents layouts (checks Firebase auth + vault)
  // 2. KaiOnboardingGuard + PostAuthRouteService (resolve onboarding from
  //    real user/vault/profile state, not stale client cookies)
  // 2. useAuth hook in individual pages
  //
  // The proxy just handles basic routing and allows all requests through.
  // Protected pages will redirect to "/login" if not authenticated.
  // =========================================================================

  return requestHeaders
    ? NextResponse.next({ request: { headers: requestHeaders } })
    : NextResponse.next();
}

/** Indexing protection supplements, and never replaces, auth/vault checks. */
export function proxy(request: NextRequest) {
  const incomingPath = request.nextUrl.pathname;
  const isApiPath = incomingPath.startsWith(API_PREFIX);
  const nonce = isApiPath ? undefined : generateCspNonce();
  const requestHeaders = nonce ? new Headers(request.headers) : undefined;
  if (requestHeaders && nonce) {
    const csp = buildWebContentSecurityPolicy({
      isProduction: process.env.NODE_ENV === "production",
      isHttps: isHttpsRequest(request),
      nonce,
    });
    requestHeaders.set(CSP_NONCE_HEADER, nonce);
    requestHeaders.set("Content-Security-Policy", csp);
  }
  const response = canonicalEntry(request) ?? routeRequest(request, requestHeaders);
  if (!isApiPath && !isAnalyticsExemptRoute(incomingPath)) {
    const attId = sanitizePendingAttributionId(
      request.nextUrl.searchParams.get(PENDING_ATTRIBUTION_QUERY_PARAM),
    );
    if (attId) {
      const ttlMs = DEFAULT_PENDING_ATTRIBUTION_TTL_MS;
      const domain = resolveSharedAttributionCookieDomain(
        request.headers.get("x-forwarded-host") ||
          request.headers.get("host") ||
          request.nextUrl.hostname,
      );
      response.cookies.set(PENDING_ATTRIBUTION_COOKIE_NAME, `${attId}|${Date.now() + ttlMs}`, {
        httpOnly: false,
        sameSite: "lax",
        secure: isHttpsRequest(request),
        maxAge: Math.floor(ttlMs / 1000),
        path: "/",
        ...(domain ? { domain } : {}),
      });
    }
  }
  applyWebSecurityHeaders(request, response, { nonce });
  const deploySha = String(process.env.HUSHH_DEPLOY_SHA || "").trim();
  if (/^[a-f0-9]{40}$/.test(deploySha)) {
    response.headers.set("x-hushh-web-release", deploySha);
  }
  if (!isProductionIndexing() || !isIndexablePath(request.nextUrl.pathname)) {
    response.headers.set("X-Robots-Tag", "noindex, nofollow");
  } else {
    const path = request.nextUrl.pathname;
    const tab = request.nextUrl.searchParams.get("tab");
    const canonicalPath = path === "/welcome" && ["research", "blog", "developers"].includes(tab || "")
      ? `/welcome?tab=${tab}` : PUBLIC_CANONICAL_PATHS[path] ?? path;
    response.headers.set("Link", `<${absoluteUrl(canonicalPath)}>; rel="canonical"`);
  }
  return response;
}

export const config = {
  matcher: [
    /*
     * Match all request paths except:
     * - _next/* (static files, image optimization, and dev HMR websocket)
     * - favicon.ico (favicon file)
     */
    "/((?!_next/|favicon.ico).*)",
  ],
};
