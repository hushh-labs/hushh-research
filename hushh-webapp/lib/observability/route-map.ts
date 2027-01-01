import {
  DESKTOP_CONTINUE_PATH,
  DESKTOP_SIGN_IN_PATH,
  HUSHH_TECH_LAUNCH_PATH,
  KAI_MARKET_PATH,
  normalizeStaticExportPathname,
  ROUTES,
} from "@/lib/navigation/routes";

export const ROUTE_ID_VALUES = [
  "chat",
  "one_dashboard",
  "one_messages",
  "one_todos",
  "one_goals",
  "getting_started",
  "delete_account",
  "privacy_policy",
  "terms_of_use",
  "one_setup",
  "one_welcome",
  "developers",
  "design_system",
  "founder_profile",
  "research",
  "research_protocol",
  "hushh_tech_launch",
  "desktop_sign_in",
  "desktop_continue",
  "blog",
  "blog_post",
  "login",
  "logout",
  "phone_mandate",
  "profile",
  "profile_discovery",
  "profile_regulatory",
  "profile_hosting",
  "profile_software_updates",
  "profile_account",
  "profile_account_phone",
  "profile_payouts",
  "profile_request_pricing",
  "profile_preferences",
  "profile_preferences_kai",
  "profile_preferences_gemini",
  "profile_preferences_device",
  "profile_preferences_voice",
  "profile_security",
  "profile_security_vault",
  "profile_security_session",
  "profile_security_device_authorize",
  "profile_my_data",
  "profile_my_data_domain",
  "profile_access",
  "profile_access_connection",
  "profile_connected_systems",
  "profile_connectors",
  "profile_connector_oauth_return",
  "profile_integrations",
  "founder_profile_manish",
  "profile_google_oauth_return",
  "one_calendar",
  "one_files",
  "one_documents",
  "calendar_book",
  "calendar_reschedule",
  "profile_gmail",
  "profile_gmail_connection",
  "profile_gmail_actions",
  "profile_referrals",
  "referral_landing",
  "profile_support",
  "profile_support_routing",
  "profile_support_compose",
  "gmail",
  "email_agent",
  "pkm",
  "pkm_recent",
  "pkm_logins",
  "one_vault",
  "pkm_location",
  "pkm_location_detail",
  "connected_systems",
  "profile_world_model",
  "world_model_invite",
  "profile_pkm",
  "profile_pkm_agent_lab",
  "profile_receipts",
  "profile_gmail_oauth_return",
  "oauth_authorize",
  "consents",
  "feed",
  "puppy_one",
  "person_profile",
  "connect",
  "connect_settings",
  "marketplace",
  "marketplace_connections",
  "marketplace_connection_portfolio",
  "marketplace_ria_profile",
  "one_kyc",
  "one_identity_verification",
  "one_career",
  "one_marketplace",
  "one_location",
  "one_location_map",
  "one_location_check_in",
  "one_location_public_request",
  "one_location_circle_invite",
  "one_location_circle_join",
  "one_wallet_card",
  "one_wallet",
  "wallet_card_public",
  "wallet_card_open",
  "email_unsubscribe",
  "portfolio_shared",
  "ria_home",
  "ria_onboarding",
  "ria_claim",
  "ria_clients",
  "ria_requests",
  "ria_picks",
  "ria_settings",
  "ria_workspace",
  "kai_home",
  "kai_market_news",
  "one_setup",
  "kai_import",
  "kai_plaid_oauth_return",
  "kai_dashboard",
  "kai_portfolio_holdings",
  "kai_portfolio_allocation",
  "kai_portfolio_performance",
  "kai_portfolio_analysis",
  "kai_portfolio_sources",
  "kai_analysis",
  "kai_optimize",
  "kai_dashboard_legacy_redirect",
  "unknown",
] as const;

export type RouteId = (typeof ROUTE_ID_VALUES)[number];

/**
 * Brings a pathname to the shape the match table below expects.
 *
 * The native build sets `trailingSlash: true` (`next.config.ts`, gated on
 * `isCapacitorBuild`), so on iOS and Android every route arrives as
 * `/one/location/` while this table compares with `===` against `/one/location`.
 * The result was that essentially every native screen resolved to "unknown":
 * over 30 days, 117 iOS users and 7,504 views landed in that bucket, and the
 * only native routes that did resolve were the handful matched by a
 * `startsWith(".../")` prefix, plus the root.
 *
 * That is also a privacy matter, not only a reporting one. As the comments
 * further down note, "unknown" is not inert — callers that fall through to it
 * log the raw pathname, and on the share-link routes the pathname *is* the
 * token. Fewer fall-throughs means fewer raw paths written anywhere.
 *
 * Delegates the trailing-slash and index-document handling to
 * `normalizeStaticExportPathname`, which route admission and the analytics
 * exemption check already use. A second private copy would be free to drift
 * from it, and a disagreement between this and `isAnalyticsExemptRoute` is
 * precisely the case where an unexempted event writes a share token into the
 * dataLayer. Query and hash are stripped here on top, so a caller passing a
 * full href degrades to the right route id rather than to "unknown".
 */
function normalizeRoutePathname(pathname: string): string {
  if (!pathname) return "/";
  const withoutQuery = pathname.split("?")[0]!.split("#")[0]!;
  return normalizeStaticExportPathname(withoutQuery);
}

export function resolveRouteId(rawPathname: string): RouteId {
  const pathname = normalizeRoutePathname(rawPathname);
  if (pathname === ROUTES.WORLD_MODEL_INVITE) return "world_model_invite";
  if (pathname === ROUTES.ONE_WELCOME) return "one_welcome";
  if (pathname === ROUTES.HOME) return "chat";
  if (pathname === ROUTES.ONE_HOME || pathname === ROUTES.WELCOME) {
    return "one_dashboard";
  }
  if (pathname === ROUTES.GETTING_STARTED) return "getting_started";
  if (pathname === ROUTES.DELETE_ACCOUNT) return "delete_account";
  if (pathname === ROUTES.PRIVACY) return "privacy_policy";
  if (pathname === ROUTES.TERMS) return "terms_of_use";
  if (
    pathname === ROUTES.ONE_SETUP ||
    pathname.startsWith(`${ROUTES.ONE_SETUP}/`)
  ) {
    return "one_setup";
  }
  if (pathname === ROUTES.DEVELOPERS) return "developers";
  if (pathname === ROUTES.DESIGN_SYSTEM) return "design_system";
  if (pathname === ROUTES.MANISH_SAINANI) return "founder_profile";
  if (pathname === ROUTES.RESEARCH) return "research";
  if (pathname === ROUTES.RESEARCH_PROTOCOL) return "research_protocol";
  if (pathname === HUSHH_TECH_LAUNCH_PATH) return "hushh_tech_launch";
  if (pathname === DESKTOP_SIGN_IN_PATH) return "desktop_sign_in";
  if (pathname === DESKTOP_CONTINUE_PATH) return "desktop_continue";
  if (pathname === ROUTES.BLOG) return "blog";
  if (pathname.startsWith(`${ROUTES.BLOG}/`)) return "blog_post";
  if (pathname === ROUTES.LOGIN) return "login";
  if (pathname === ROUTES.LOGOUT) return "logout";
  if (pathname === ROUTES.PHONE_MANDATE) return "phone_mandate";
  if (pathname === ROUTES.PROFILE) return "profile";
  if (pathname === ROUTES.ONE_PROFILE_DISCOVERY) return "profile_discovery";
  if (pathname === ROUTES.PROFILE_REGULATORY) return "profile_regulatory";
  if (pathname === ROUTES.PROFILE_HOSTING) return "profile_hosting";
  if (pathname === ROUTES.PROFILE_SOFTWARE_UPDATES) return "profile_software_updates";
  if (pathname === ROUTES.PROFILE_ACCOUNT) return "profile_account";
  if (pathname === ROUTES.PROFILE_ACCOUNT_PHONE) return "profile_account_phone";
  if (pathname === ROUTES.PROFILE_PAYOUTS) return "profile_payouts";
  if (pathname === ROUTES.PROFILE_REQUEST_PRICING) return "profile_request_pricing";
  if (pathname === ROUTES.PROFILE_PREFERENCES) return "profile_preferences";
  if (
    pathname === ROUTES.PROFILE_PREFERENCES_FINANCE ||
    pathname === ROUTES.LEGACY_PROFILE_PREFERENCES_KAI
  )
    return "profile_preferences_kai";
  if (pathname === ROUTES.PROFILE_PREFERENCES_GEMINI)
    return "profile_preferences_gemini";
  if (pathname === ROUTES.PROFILE_PREFERENCES_DEVICE)
    return "profile_preferences_device";
  if (pathname === ROUTES.PROFILE_PREFERENCES_VOICE)
    return "profile_preferences_voice";
  if (
    pathname === ROUTES.PROFILE_PREFERENCES_VOICE_CHANGELOG ||
    pathname === ROUTES.PROFILE_PREFERENCES_VOICE_EXAMPLES
  )
    return "profile_preferences_voice";
  if (pathname === ROUTES.PROFILE_SECURITY) return "profile_security";
  if (pathname === ROUTES.PROFILE_SECURITY_VAULT)
    return "profile_security_vault";
  if (pathname === ROUTES.PROFILE_SECURITY_SESSION)
    return "profile_security_session";
  if (pathname === ROUTES.PROFILE_SECURITY_DEVICE_AUTHORIZE)
    return "profile_security_device_authorize";
  if (pathname === ROUTES.PROFILE_MY_DATA) return "profile_my_data";
  if (pathname === ROUTES.PROFILE_MY_DATA_DOMAIN)
    return "profile_my_data_domain";
  if (pathname === ROUTES.PROFILE_ACCESS) return "profile_access";
  if (pathname === ROUTES.PROFILE_ACCESS_CONNECTION)
    return "profile_access_connection";
  if (pathname === ROUTES.PROFILE_CONNECTED_SYSTEMS)
    return "profile_connected_systems";
  if (pathname === ROUTES.PROFILE_CONNECTORS) return "profile_connectors";
  // An OAuth return that falls through to "unknown" logs a raw pathname
  // carrying provider state, same reasoning as the Google return below.
  if (pathname === ROUTES.PROFILE_CONNECTOR_OAUTH_RETURN)
    return "profile_connector_oauth_return";
  if (pathname === ROUTES.PROFILE_INTEGRATIONS) return "profile_integrations";
  if (pathname === ROUTES.MANISH_SAINANI) return "founder_profile_manish";
  // Both the /one-prefixed route and the bare legacy path land here; an OAuth
  // return that falls through to "unknown" logs a raw pathname carrying
  // provider state, which is the same reasoning as the Gmail return below.
  if (
    pathname === ROUTES.PROFILE_GOOGLE_OAUTH_RETURN ||
    pathname === "/profile/google/oauth/return"
  ) {
    return "profile_google_oauth_return";
  }
  if (pathname === ROUTES.CALENDAR) return "one_calendar";
  if (pathname === "/calendar/book") return "calendar_book";
  if (pathname === "/calendar/reschedule") return "calendar_reschedule";
  if (pathname === ROUTES.PROFILE_GMAIL) return "profile_gmail";
  if (pathname === ROUTES.PROFILE_GMAIL_CONNECTION)
    return "profile_gmail_connection";
  if (pathname === ROUTES.PROFILE_GMAIL_ACTIONS) return "profile_gmail_actions";
  if (/^\/r\/[^/]+$/.test(pathname)) return "referral_landing";
  if (pathname === ROUTES.PROFILE_REFERRALS || pathname === ROUTES.ONE_REFERRALS) return "profile_referrals";
  if (pathname === ROUTES.PROFILE_SUPPORT) return "profile_support";
  if (pathname === ROUTES.PROFILE_SUPPORT_ROUTING)
    return "profile_support_routing";
  if (pathname === ROUTES.PROFILE_SUPPORT_COMPOSE)
    return "profile_support_compose";
  if (pathname === ROUTES.GMAIL || pathname === ROUTES.LEGACY_GMAIL)
    return "gmail";
  if (pathname === ROUTES.EMAIL_AGENT) return "email_agent";
  if (pathname === ROUTES.PKM || pathname === ROUTES.LEGACY_PKM) return "pkm";
  if (pathname === ROUTES.PKM_RECENT) return "pkm_recent";
  if (pathname === ROUTES.PKM_LOGINS) return "pkm_logins";
  if (pathname === ROUTES.ONE_VAULT) return "one_vault";
  if (pathname === ROUTES.PKM_LOCATION) return "pkm_location";
  if (pathname === ROUTES.PKM_LOCATION_DETAIL) return "pkm_location_detail";
  if (pathname === ROUTES.ONE_MARKETPLACE) return "one_marketplace";
  if (
    pathname === ROUTES.CONNECTED_SYSTEMS ||
    pathname === ROUTES.LEGACY_CONNECTED_SYSTEMS
  ) {
    return "connected_systems";
  }
  if (
    pathname.startsWith(`${ROUTES.CONNECTED_SYSTEMS}/`) ||
    pathname.startsWith(`${ROUTES.LEGACY_CONNECTED_SYSTEMS}/`)
  ) {
    return "connected_systems";
  }
  if (pathname === ROUTES.PROFILE_WORLD_MODEL) return "profile_world_model";
  if (pathname === ROUTES.PROFILE_PKM) return "profile_pkm";
  if (pathname === ROUTES.PROFILE_PKM_AGENT_LAB) return "profile_pkm_agent_lab";
  if (pathname === ROUTES.PROFILE_RECEIPTS) return "profile_receipts";
  if (pathname === ROUTES.PROFILE_GMAIL_OAUTH_RETURN) {
    return "profile_gmail_oauth_return";
  }
  if (pathname === ROUTES.OAUTH_AUTHORIZE) return "oauth_authorize";
  if (pathname === ROUTES.CONSENTS || pathname === ROUTES.LEGACY_CONSENTS) {
    return "consents";
  }
  if (pathname === ROUTES.ONE_MESSAGES) return "one_messages";
  if (pathname === ROUTES.ONE_TODOS || pathname === ROUTES.ONE_TASKS) return "one_todos";
  if (pathname === ROUTES.ONE_GOALS) return "one_goals";
  if (pathname === ROUTES.ONE_FEED) return "feed";
  if (pathname === ROUTES.LEGACY_AGENT) return "chat";
  if (pathname === ROUTES.ONE_PUPPY) return "puppy_one";
  if (pathname === ROUTES.ONE_FILES) return "one_files";
  if (pathname === ROUTES.ONE_DOCUMENTS_OPEN) return "one_documents";
  // `public_person_ref` is intentionally opaque.  Never let the dynamic
  // segment fall through to `unknown`, where callers may retain raw paths.
  if (/^\/people\/[^/]+$/.test(pathname)) return "person_profile";
  if (pathname === ROUTES.CONNECT) return "connect";
  if (pathname === ROUTES.CONNECT_SETTINGS) return "connect_settings";
  if (pathname === ROUTES.MARKETPLACE) return "marketplace";
  if (pathname === ROUTES.MARKETPLACE_CONNECTIONS)
    return "marketplace_connections";
  if (pathname === `${ROUTES.MARKETPLACE_CONNECTIONS}/portfolio`) {
    return "marketplace_connection_portfolio";
  }
  if (
    pathname === ROUTES.MARKETPLACE_RIA_PROFILE ||
    pathname.startsWith(`${ROUTES.MARKETPLACE_RIA_PROFILE}/`)
  ) {
    return "marketplace_ria_profile";
  }
  if (pathname === ROUTES.ONE_KYC) return "one_kyc";
  if (pathname === ROUTES.ONE_IDENTITY_VERIFICATION) return "one_identity_verification";
  if (pathname === ROUTES.ONE_CAREER) return "one_career";
  if (pathname === ROUTES.ONE_LOCATION_MAP) return "one_location_map";
  // Its own id rather than the map's: these are separate screens now, and
  // folding them together would hide the split from every page-view metric.
  if (
    pathname === ROUTES.ONE_LOCATION_CHECK_IN ||
    pathname === ROUTES.ONE_LOCATION_HOTEL_CHECK_IN
  ) {
    return "one_location_check_in";
  }
  if (pathname === ROUTES.ONE_LOCATION) return "one_location";
  // Both paths and both forms.
  //
  // The page moved from `/one/location/request/<token>` to
  // `/one/location/view/<token>`; the old path still resolves because links
  // minted under it are already in messages that were sent. They report the
  // SAME id on purpose — it is one screen, and splitting it would break every
  // dashboard reading this route at the moment of the rename, for a name only
  // this file ever sees.
  //
  // Both forms of each: the bare route and a token beneath it. Normalization
  // strips the trailing slash, so a `startsWith(".../")` check alone would send
  // "/one/location/view/" to "unknown" — and falling through logs the raw
  // pathname on the one route family whose pathname carries a share token.
  if (
    pathname === "/one/location/view" ||
    pathname.startsWith("/one/location/view/") ||
    pathname === "/one/location/request" ||
    pathname.startsWith("/one/location/request/")
  )
    return "one_location_public_request";
  // Both forms: the bare route and a token beneath it. Normalization strips the
  // trailing slash, so a `startsWith("/one/location/invite/")` check alone would send
  // "/one/location/invite/" to "unknown" — and falling through logs the raw pathname on the
  // one route family whose pathname carries a share token.
  if (pathname === "/one/location/invite" || pathname.startsWith("/one/location/invite/"))
    return "one_location_circle_invite";
  // Recipient landing for a shared Circle join link. It only forwards into
  // /one/location with the code pre-filled, but it still needs an id: falling
  // through to "unknown" logs the raw pathname, and this route's query carries
  // a join code. Same reasoning as the public request and invite links above.
  if (pathname === "/circle/join") return "one_location_circle_join";
  if (pathname === ROUTES.ONE_WALLET_CARD) return "one_wallet_card";
  if (pathname === ROUTES.ONE_WALLET) return "one_wallet";
  // Anonymous local decryption remains exempt from analytics.
  if (pathname === ROUTES.WALLET_CARD_OPEN) return "wallet_card_open";
  // The scanned page emits no analytics of its own (isAnalyticsExemptRoute),
  // so this ID is never attached to a page view. It exists because "unknown"
  // is not inert: callers that fall through to it log the raw pathname, and on
  // this route the pathname *is* the share token. Same shape as the public
  // location request link above.
  if (pathname === "/c" || pathname.startsWith("/c/"))
    return "wallet_card_public";
  if (pathname === "/email/unsubscribe" || pathname.startsWith("/email/unsubscribe/"))
    return "email_unsubscribe";
  if (pathname === "/portfolio/shared") return "portfolio_shared";
  if (pathname === ROUTES.RIA_HOME) return "ria_home";
  if (pathname === ROUTES.RIA_ONBOARDING) return "ria_onboarding";
  if (pathname === ROUTES.RIA_CLAIM) return "ria_claim";
  if (pathname === ROUTES.RIA_CLIENTS) return "ria_clients";
  if (pathname === ROUTES.RIA_REQUESTS) return "ria_requests";
  if (pathname === ROUTES.RIA_PICKS) return "ria_picks";
  if (pathname === ROUTES.RIA_PROFILE) return "profile_regulatory";
  if (pathname === ROUTES.RIA_SETTINGS) return "ria_settings";
  if (
    pathname === ROUTES.RIA_WORKSPACE ||
    pathname.startsWith(`${ROUTES.RIA_HOME}/workspace/`) ||
    pathname.startsWith(`${ROUTES.RIA_CLIENTS}/`)
  ) {
    return "ria_workspace";
  }
  // Finance is the query-backed One workspace. Retain the legacy `/one/kai` and
  // `/kai` routes so redirect telemetry preserves their route IDs.
  if (
    pathname === KAI_MARKET_PATH ||
    pathname === ROUTES.LEGACY_ONE_KAI_HOME ||
    pathname === ROUTES.LEGACY_ONE_KAI_MARKET ||
    pathname === ROUTES.LEGACY_KAI_HOME
  ) {
    return "kai_home";
  }
  if (pathname === ROUTES.KAI_NEWS || pathname === ROUTES.LEGACY_ONE_KAI_NEWS) {
    return "kai_market_news";
  }
  if (
    pathname === ROUTES.ONE_SETUP ||
    pathname.startsWith(`${ROUTES.ONE_SETUP}/`) ||
    pathname === ROUTES.LEGACY_ONE_KAI_ONBOARDING ||
    pathname === ROUTES.LEGACY_KAI_ONBOARDING
  ) {
    return "one_setup";
  }
  if (
    pathname === ROUTES.KAI_IMPORT ||
    pathname === ROUTES.LEGACY_ONE_KAI_IMPORT ||
    pathname === ROUTES.LEGACY_KAI_IMPORT
  ) {
    return "kai_import";
  }
  if (
    pathname === ROUTES.KAI_PLAID_OAUTH_RETURN ||
    pathname === ROUTES.LEGACY_ONE_KAI_PLAID_OAUTH_RETURN ||
    pathname === ROUTES.LEGACY_KAI_PLAID_OAUTH_RETURN
  ) {
    return "kai_plaid_oauth_return";
  }
  if (
    pathname === ROUTES.KAI_DASHBOARD ||
    pathname === ROUTES.LEGACY_KAI_PORTFOLIO ||
    pathname === "/one/finance/portfolio" ||
    pathname === "/one/kai/portfolio"
  ) {
    return "kai_dashboard";
  }
  if (
    pathname === ROUTES.KAI_PORTFOLIO_HOLDINGS ||
    pathname === ROUTES.LEGACY_ONE_KAI_PORTFOLIO_HOLDINGS
  ) {
    return "kai_portfolio_holdings";
  }
  if (
    pathname === ROUTES.KAI_PORTFOLIO_ALLOCATION ||
    pathname === ROUTES.LEGACY_ONE_KAI_PORTFOLIO_ALLOCATION
  ) {
    return "kai_portfolio_allocation";
  }
  if (
    pathname === ROUTES.KAI_PORTFOLIO_PERFORMANCE ||
    pathname === ROUTES.LEGACY_ONE_KAI_PORTFOLIO_PERFORMANCE
  ) {
    return "kai_portfolio_performance";
  }
  if (
    pathname === ROUTES.KAI_PORTFOLIO_ANALYSIS ||
    pathname === ROUTES.LEGACY_ONE_KAI_PORTFOLIO_ANALYSIS
  ) {
    return "kai_portfolio_analysis";
  }
  if (
    pathname === ROUTES.KAI_PORTFOLIO_SOURCES ||
    pathname === ROUTES.LEGACY_ONE_KAI_PORTFOLIO_SOURCES
  ) {
    return "kai_portfolio_sources";
  }
  if (
    pathname === "/kai/investments" ||
    pathname === "/one/kai/investments" ||
    pathname === "/kai/funding-trade" ||
    pathname === "/one/kai/funding-trade"
  ) {
    return "kai_dashboard_legacy_redirect";
  }
  if (
    pathname === ROUTES.KAI_ANALYSIS ||
    pathname === ROUTES.LEGACY_KAI_ANALYSIS ||
    pathname === "/one/finance/analysis" ||
    pathname === "/one/kai/analysis"
  ) {
    return "kai_analysis";
  }
  if (
    pathname === ROUTES.KAI_OPTIMIZE_COMPAT ||
    pathname === ROUTES.LEGACY_KAI_OPTIMIZE_COMPAT
  ) {
    return "kai_dashboard_legacy_redirect";
  }
  if (pathname === "/kai/dashboard") return "kai_dashboard_legacy_redirect";

  if (pathname.startsWith(`${ROUTES.KAI_DASHBOARD}/`)) {
    return "kai_dashboard_legacy_redirect";
  }
  if (pathname.startsWith("/kai/dashboard/")) {
    return "kai_dashboard_legacy_redirect";
  }

  return "unknown";
}

export { normalizeApiPathToTemplate } from "./api-route-map";
