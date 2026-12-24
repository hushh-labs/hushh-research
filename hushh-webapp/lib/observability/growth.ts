"use client";

import {
  isAnalyticsExemptRoute,
  KAI_MARKET_PATH,
  ROUTES,
} from "@/lib/navigation/routes";
import { trackEvent } from "@/lib/observability/client";
import type {
  AuthMethod,
  GrowthEntrySurface,
  GrowthJourney,
  GrowthLocationActivationPath,
  GrowthLocationInviteSource,
  GrowthLocationStep,
  GrowthPortfolioSource,
  GrowthRiaStep,
  GrowthWorkspaceSource,
  GrowthInvestorStep,
} from "@/lib/observability/events";
import { getLocalItem, setLocalItem } from "@/lib/utils/session-storage";
import { resolveClientVersion } from "@/lib/observability/client-version";
import {
  clearBrowserCookie,
  DEFAULT_PENDING_ATTRIBUTION_TTL_MS,
  readBrowserCookie,
  writeBrowserCookie,
} from "@/lib/referral/pending-attribution";

const GROWTH_CONTEXT_STORAGE_KEY = "hushh_growth_context_v1";
export const CAMPAIGN_ATTRIBUTION_COOKIE_NAME = "hussh_campaign_attribution";
const CROSS_SURFACE_ATTRIBUTION_COOKIE_NAME = "hussh_attribution";

interface GrowthJourneyContext {
  entrySurface?: GrowthEntrySurface;
  authMethod?: AuthMethod;
  inviteSource?: GrowthLocationInviteSource;
  updatedAt?: string;
}

interface GrowthAttributionContext {
  campaignTagged: boolean;
  referrerHost?: string;
  landingPath?: string;
  capturedAt: string;
  expiresAt?: number;
  boundUserIds?: string[];
  /**
   * First-touch campaign values. Held here rather than read from the URL at
   * emit time because the One auth gate (sign-in, phone verification, vault
   * unlock) navigates away from the tagged landing URL long before a user
   * reaches activation. Without persistence every social visit reports as
   * `(direct) / (not set)`.
   */
  utmSource?: string;
  utmMedium?: string;
  utmCampaign?: string;
  utmContent?: string;
  utmTerm?: string;
}

export interface PendingCampaignAttribution {
  utmSource?: string;
  utmMedium?: string;
  utmCampaign?: string;
  utmContent?: string;
  utmTerm?: string;
  referrerHost?: string;
  landingPath?: string;
  capturedAt: string;
}

interface GrowthContextState {
  version: 1;
  investor?: GrowthJourneyContext;
  ria?: GrowthJourneyContext;
  location?: GrowthJourneyContext;
  attribution?: GrowthAttributionContext;
  /**
   * Funnel steps already emitted, so each fires at most once per user per
   * device. The dedupe in `client.ts` is an in-memory burst guard that resets
   * on reload — it cannot express "once, ever", which is what a funnel needs
   * for its step-to-step ratios to be readable as drop-off.
   */
  emittedSteps?: string[];
}

/** Campaign values are attacker-controlled URL input; keep them short and boring. */
const MAX_UTM_VALUE_LENGTH = 100;

function sanitizeCampaignValue(value: string | null): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim().slice(0, MAX_UTM_VALUE_LENGTH);
  if (!trimmed) return undefined;
  return trimmed.replace(/[^\w.\-/ ]/g, "").toLowerCase() || undefined;
}

interface GrowthContextPatch {
  entrySurface?: GrowthEntrySurface;
  authMethod?: AuthMethod;
}

interface TrackGrowthStepParams {
  journey: GrowthJourney;
  step: GrowthInvestorStep | GrowthRiaStep;
  entrySurface?: GrowthEntrySurface;
  authMethod?: AuthMethod;
  portfolioSource?: GrowthPortfolioSource;
  workspaceSource?: GrowthWorkspaceSource;
  dedupeKey?: string;
  dedupeWindowMs?: number;
}

interface TrackGrowthActivationParams {
  entrySurface?: GrowthEntrySurface;
  authMethod?: AuthMethod;
  portfolioSource?: GrowthPortfolioSource;
  workspaceSource?: GrowthWorkspaceSource;
  dedupeKey?: string;
  dedupeWindowMs?: number;
}

function nowIso(): string {
  return new Date().toISOString();
}

function readGrowthContext(): GrowthContextState {
  let raw = getLocalItem(GROWTH_CONTEXT_STORAGE_KEY);
  if (!raw && typeof window !== "undefined") {
    try {
      raw = window.sessionStorage.getItem(GROWTH_CONTEXT_STORAGE_KEY);
    } catch {
      raw = null;
    }
  }
  if (!raw) {
    const cookieAttribution = readCampaignCookieFallback();
    return cookieAttribution ? { version: 1, attribution: cookieAttribution } : { version: 1 };
  }

  try {
    const parsed = JSON.parse(raw) as Partial<GrowthContextState>;
    if (parsed.version !== 1) {
      return { version: 1 };
    }
    return {
      version: 1,
      investor: parsed.investor,
      ria: parsed.ria,
      location: parsed.location,
      attribution: parsed.attribution ?? readCampaignCookieFallback(),
      emittedSteps: Array.isArray(parsed.emittedSteps)
        ? parsed.emittedSteps
        : undefined,
    };
  } catch {
    return { version: 1 };
  }
}

function readCampaignCookieFallback(): GrowthAttributionContext | undefined {
  const raw = readBrowserCookie(CAMPAIGN_ATTRIBUTION_COOKIE_NAME);
  if (!raw) return undefined;
  try {
    const params = new URLSearchParams(raw);
    const expiresAtRaw = Number(params.get("exp"));
    if (Number.isFinite(expiresAtRaw) && expiresAtRaw > 0 && expiresAtRaw <= Date.now()) {
      clearBrowserCookie(CAMPAIGN_ATTRIBUTION_COOKIE_NAME);
      return undefined;
    }
    const utmSource = sanitizeCampaignValue(params.get("utm_source"));
    const utmMedium = sanitizeCampaignValue(params.get("utm_medium"));
    const utmCampaign = sanitizeCampaignValue(params.get("utm_campaign"));
    const utmContent = sanitizeCampaignValue(params.get("utm_content"));
    const utmTerm = sanitizeCampaignValue(params.get("utm_term"));
    const referrerHost = normalizeReferrerHost(params.get("ref_host") ? `https://${params.get("ref_host")}` : "");
    const landingPath = params.get("landing") || undefined;
    const capturedAt = params.get("at") || nowIso();
    if (!utmSource && !utmMedium && !utmCampaign && !utmContent && !utmTerm && !referrerHost) {
      return undefined;
    }
    return {
      campaignTagged: Boolean(utmSource || utmMedium || utmCampaign || utmContent || utmTerm),
      referrerHost,
      landingPath,
      capturedAt,
      expiresAt: Number.isFinite(expiresAtRaw) && expiresAtRaw > 0 ? expiresAtRaw : undefined,
      utmSource,
      utmMedium,
      utmCampaign,
      utmContent,
      utmTerm,
    };
  } catch {
    return undefined;
  }
}

function mirrorCampaignAttributionCookie(attribution?: GrowthAttributionContext): void {
  if (!attribution) return;
  const hasSignal = Boolean(
    attribution.utmSource ||
      attribution.utmMedium ||
      attribution.utmCampaign ||
      attribution.utmContent ||
      attribution.utmTerm ||
      attribution.referrerHost,
  );
  if (!hasSignal) return;
  const params = new URLSearchParams();
  if (attribution.utmSource) params.set("utm_source", attribution.utmSource);
  if (attribution.utmMedium) params.set("utm_medium", attribution.utmMedium);
  if (attribution.utmCampaign) params.set("utm_campaign", attribution.utmCampaign);
  if (attribution.utmContent) params.set("utm_content", attribution.utmContent);
  if (attribution.utmTerm) params.set("utm_term", attribution.utmTerm);
  if (attribution.referrerHost) params.set("ref_host", attribution.referrerHost);
  if (attribution.landingPath) params.set("landing", attribution.landingPath.slice(0, 128));
  if (attribution.capturedAt) params.set("at", attribution.capturedAt);
  const expiresAt = attribution.expiresAt ?? Date.now() + DEFAULT_PENDING_ATTRIBUTION_TTL_MS;
  params.set("exp", String(expiresAt));
  const remainingSeconds = Math.max(60, Math.floor((expiresAt - Date.now()) / 1000));
  writeBrowserCookie(CAMPAIGN_ATTRIBUTION_COOKIE_NAME, params.toString(), remainingSeconds);
}

function writeGrowthContext(context: GrowthContextState): void {
  const serialized = JSON.stringify(context);
  setLocalItem(GROWTH_CONTEXT_STORAGE_KEY, serialized);
  if (typeof window !== "undefined") {
    try {
      window.sessionStorage.setItem(GROWTH_CONTEXT_STORAGE_KEY, serialized);
    } catch {
      // Ignore sessionStorage write failure in private contexts.
    }
  }
  mirrorCampaignAttributionCookie(context.attribution);
}

function updateJourneyContext(
  journey: GrowthJourney,
  patch: GrowthContextPatch
): GrowthJourneyContext {
  const context = readGrowthContext();
  const current = context[journey] || {};
  const next: GrowthJourneyContext = {
    ...current,
    ...patch,
    updatedAt: nowIso(),
  };
  context[journey] = next;
  writeGrowthContext(context);
  return next;
}

function resolveJourneyContext(journey: GrowthJourney): GrowthJourneyContext {
  return readGrowthContext()[journey] || {};
}

function normalizeReferrerHost(referrer: string): string | undefined {
  if (!referrer) return undefined;
  try {
    return new URL(referrer).hostname.trim().toLowerCase() || undefined;
  } catch {
    return undefined;
  }
}

function hasAttributionTag(searchParams: URLSearchParams): boolean {
  return [
    "utm_source",
    "utm_medium",
    "utm_campaign",
    "utm_content",
    "utm_term",
    "utm_id",
    "gclid",
    "fbclid",
    "msclkid",
  ].some((key) => searchParams.has(key));
}

function extractEffectiveCampaignSearchParams(rawSearch: string): URLSearchParams {
  const merged = new URLSearchParams(rawSearch.startsWith("?") ? rawSearch.slice(1) : rawSearch);

  // If a signed-out visitor was redirected to `/login?redirect=%2Fone%3Futm_source%3Dig`,
  // unwrap the internal redirect query so campaign attribution is not lost.
  const redirect = merged.get("redirect");
  if (redirect && redirect.startsWith("/") && !redirect.startsWith("//")) {
    const q = redirect.indexOf("?");
    if (q >= 0) {
      const nested = new URLSearchParams(redirect.slice(q + 1));
      nested.forEach((value, key) => {
        if (!merged.has(key)) merged.set(key, value);
      });
    }
  }

  // Also read the cross-subdomain cookie written by www.hussh.si as a fallback.
  const wwwCookie = readBrowserCookie(CROSS_SURFACE_ATTRIBUTION_COOKIE_NAME);
  if (wwwCookie) {
    const fromCookie = new URLSearchParams(wwwCookie);
    fromCookie.forEach((value, key) => {
      if (key.startsWith("utm_") || key === "gclid" || key === "fbclid" || key === "msclkid") {
        if (!merged.has(key)) merged.set(key, value);
      }
    });
  }

  return merged;
}

export function resolveGrowthJourneyForPath(pathname: string): GrowthJourney | null {
  if (!pathname) return null;
  if (pathname === ROUTES.RIA_HOME || pathname.startsWith(`${ROUTES.RIA_HOME}/`)) {
    return "ria";
  }
  if (pathname === KAI_MARKET_PATH || pathname.startsWith(`${KAI_MARKET_PATH}/`)) {
    return "investor";
  }
  if (
    pathname === ROUTES.ONE_LOCATION ||
    pathname.startsWith(`${ROUTES.ONE_LOCATION}/`) ||
    pathname === ROUTES.ONE_SETUP_LOCATION ||
    pathname.startsWith(`${ROUTES.ONE_SETUP_LOCATION}/`) ||
    pathname.startsWith("/circle/join")
  ) {
    return "location";
  }
  return null;
}

export function resolveGrowthEntrySurface(pathname: string): GrowthEntrySurface {
  if (!pathname) return "unknown";
  if (pathname === ROUTES.LOGIN) return "login";
  if (pathname === ROUTES.ONE_SETUP || pathname.startsWith(`${ROUTES.ONE_SETUP}/`)) {
    return "one_setup";
  }
  if (pathname === ROUTES.KAI_IMPORT || pathname.startsWith(`${ROUTES.KAI_IMPORT}/`)) {
    return "kai_import";
  }
  if (pathname === KAI_MARKET_PATH || pathname.startsWith(`${KAI_MARKET_PATH}/`)) {
    return "kai_home";
  }
  if (pathname === ROUTES.MARKETPLACE || pathname.startsWith(`${ROUTES.MARKETPLACE}/`)) {
    return "marketplace";
  }
  if (pathname === ROUTES.RIA_ONBOARDING || pathname.startsWith(`${ROUTES.RIA_ONBOARDING}/`)) {
    return "ria_onboarding";
  }
  if (pathname === ROUTES.RIA_HOME || pathname.startsWith(`${ROUTES.RIA_HOME}/`)) {
    return "ria_home";
  }
  if (pathname.startsWith("/circle/join")) return "circle_join";
  // Both prefixes. `/view/` is where a shared live-location link points now;
  // `/request/` is what every link minted before the rename carries. Miss
  // either and those arrivals fall through to the plain `one_location` branch
  // below and are counted as in-app navigation -- telling shared-link arrivals
  // apart from in-app ones is the whole job of this funnel.
  if (
    pathname.startsWith(`${ROUTES.ONE_LOCATION}/view/`) ||
    pathname.startsWith(`${ROUTES.ONE_LOCATION}/request/`)
  ) {
    return "public_location_link";
  }
  if (
    pathname === ROUTES.ONE_SETUP_LOCATION ||
    pathname.startsWith(`${ROUTES.ONE_SETUP_LOCATION}/`)
  ) {
    return "one_location_onboarding";
  }
  if (
    pathname === ROUTES.ONE_LOCATION ||
    pathname.startsWith(`${ROUTES.ONE_LOCATION}/`)
  ) {
    return "one_location";
  }
  return "unknown";
}

export function resolveGrowthWorkspaceSource(pathname: string): GrowthWorkspaceSource {
  if (!pathname) return "unknown";
  if (pathname === ROUTES.RIA_HOME || pathname.startsWith(`${ROUTES.RIA_HOME}/`)) {
    return "ria_home";
  }
  if (pathname === ROUTES.RIA_CLIENTS || pathname.startsWith(`${ROUTES.RIA_CLIENTS}/`)) {
    return "ria_client_workspace";
  }
  return "unknown";
}

export function captureGrowthAttribution(pathname: string): void {
  if (
    typeof window === "undefined" ||
    isAnalyticsExemptRoute(pathname) ||
    isAnalyticsExemptRoute(window.location.pathname)
  ) {
    return;
  }

  const context = readGrowthContext();
  const searchParams = extractEffectiveCampaignSearchParams(window.location.search);
  const campaignTagged = hasAttributionTag(searchParams);
  const currentHost = window.location.hostname.trim().toLowerCase();
  const rawReferrerHost = normalizeReferrerHost(document.referrer);
  // Ignore self-referrers from the exact same app host so internal reloads never
  // look like external acquisition sources.
  const referrerHost =
    rawReferrerHost && rawReferrerHost !== currentHost ? rawReferrerHost : undefined;
  const nextEntrySurface = resolveGrowthEntrySurface(pathname);
  const journey = resolveGrowthJourneyForPath(pathname);

  // First-touch wins: once a campaign is recorded it is never overwritten by a
  // later untagged visit, otherwise an internal navigation would relabel a
  // Reddit-sourced user as direct.
  // Any campaign field counts as first touch, not just utm_source. Keying on
  // source alone meant a link tagged with only medium/campaign was wiped by the
  // next navigation -- precisely the loss this persistence exists to prevent.
  const previousNotExpired =
    context.attribution &&
    (!context.attribution.expiresAt || context.attribution.expiresAt > Date.now())
      ? context.attribution
      : undefined;

  const alreadyAttributedToCampaign = Boolean(
    previousNotExpired?.utmSource ||
      previousNotExpired?.utmMedium ||
      previousNotExpired?.utmCampaign ||
      previousNotExpired?.utmContent ||
      previousNotExpired?.utmTerm,
  );

  if (
    campaignTagged ||
    referrerHost ||
    !previousNotExpired ||
    previousNotExpired.landingPath !== pathname
  ) {
    const previous = previousNotExpired;
    const utmSource = alreadyAttributedToCampaign
      ? previous?.utmSource
      : sanitizeCampaignValue(searchParams.get("utm_source"));
    const utmMedium = alreadyAttributedToCampaign
      ? previous?.utmMedium
      : sanitizeCampaignValue(searchParams.get("utm_medium"));
    const utmCampaign = alreadyAttributedToCampaign
      ? previous?.utmCampaign
      : sanitizeCampaignValue(searchParams.get("utm_campaign"));
    const utmContent = alreadyAttributedToCampaign
      ? previous?.utmContent
      : sanitizeCampaignValue(searchParams.get("utm_content"));
    const utmTerm = alreadyAttributedToCampaign
      ? previous?.utmTerm
      : sanitizeCampaignValue(searchParams.get("utm_term"));

    context.attribution = {
      campaignTagged: campaignTagged || Boolean(previous?.campaignTagged),
      referrerHost: previous?.referrerHost || referrerHost,
      landingPath: previous?.landingPath || pathname,
      capturedAt: previous?.capturedAt || nowIso(),
      expiresAt: previous?.expiresAt ?? Date.now() + DEFAULT_PENDING_ATTRIBUTION_TTL_MS,
      boundUserIds: previous?.boundUserIds,
      utmSource,
      utmMedium,
      utmCampaign,
      utmContent,
      utmTerm,
    };
  }

  if (journey) {
    context[journey] = {
      ...(context[journey] || {}),
      entrySurface: context[journey]?.entrySurface || nextEntrySurface,
      updatedAt: nowIso(),
    };
  }

  writeGrowthContext(context);
}

export function getFirstTouchCampaignParams(
  nowMs: number = Date.now(),
): PendingCampaignAttribution | null {
  const attribution = readGrowthContext().attribution;
  if (!attribution) return null;
  if (attribution.expiresAt && attribution.expiresAt <= nowMs) return null;
  const hasSignal = Boolean(
    attribution.utmSource ||
      attribution.utmMedium ||
      attribution.utmCampaign ||
      attribution.utmContent ||
      attribution.utmTerm ||
      attribution.referrerHost,
  );
  if (!hasSignal) return null;
  return {
    utmSource: attribution.utmSource,
    utmMedium: attribution.utmMedium,
    utmCampaign: attribution.utmCampaign,
    utmContent: attribution.utmContent,
    utmTerm: attribution.utmTerm,
    referrerHost: attribution.referrerHost,
    landingPath: attribution.landingPath,
    capturedAt: attribution.capturedAt,
  };
}

export function readPendingCampaignAttribution(
  userId?: string | null,
  nowMs: number = Date.now(),
): PendingCampaignAttribution | null {
  const attribution = readGrowthContext().attribution;
  if (!attribution) return null;
  if (attribution.expiresAt && attribution.expiresAt <= nowMs) return null;
  if (userId && attribution.boundUserIds?.includes(userId)) return null;
  return getFirstTouchCampaignParams(nowMs);
}

export function markCampaignAttributionBound(userId: string): void {
  const trimmed = String(userId || "").trim();
  if (!trimmed) return;
  const context = readGrowthContext();
  if (!context.attribution) {
    clearBrowserCookie(CAMPAIGN_ATTRIBUTION_COOKIE_NAME);
    return;
  }
  const existing = context.attribution.boundUserIds ?? [];
  if (!existing.includes(trimmed)) {
    context.attribution = {
      ...context.attribution,
      boundUserIds: [...existing, trimmed],
    };
    const serialized = JSON.stringify(context);
    setLocalItem(GROWTH_CONTEXT_STORAGE_KEY, serialized);
    if (typeof window !== "undefined") {
      try {
        window.sessionStorage.setItem(GROWTH_CONTEXT_STORAGE_KEY, serialized);
      } catch {
        // Ignore sessionStorage errors.
      }
    }
  }
  clearBrowserCookie(CAMPAIGN_ATTRIBUTION_COOKIE_NAME);
}

export function rememberGrowthJourneyContext(
  journey: GrowthJourney,
  patch: GrowthContextPatch
): void {
  updateJourneyContext(journey, patch);
}

export function trackGrowthFunnelStepCompleted({
  journey,
  step,
  entrySurface,
  authMethod,
  portfolioSource,
  workspaceSource,
  dedupeKey,
  dedupeWindowMs,
}: TrackGrowthStepParams): void {
  const current = resolveJourneyContext(journey);
  const resolvedEntrySurface =
    entrySurface ||
    current.entrySurface ||
    resolveGrowthEntrySurface(
      typeof window !== "undefined" ? window.location.pathname : ""
    );
  const resolvedAuthMethod = authMethod || current.authMethod;

  rememberGrowthJourneyContext(journey, {
    entrySurface: resolvedEntrySurface,
    authMethod: resolvedAuthMethod,
  });

  trackEvent(
    "growth_funnel_step_completed",
    {
      journey,
      step,
      ...(resolvedEntrySurface ? { entry_surface: resolvedEntrySurface } : {}),
      ...(resolvedAuthMethod ? { auth_method: resolvedAuthMethod } : {}),
      ...(portfolioSource ? { portfolio_source: portfolioSource } : {}),
      ...(workspaceSource ? { workspace_source: workspaceSource } : {}),
      app_version: resolveClientVersion(),
    },
    {
      dedupeKey,
      dedupeWindowMs,
    }
  );
}

export function trackInvestorActivationCompleted({
  entrySurface,
  authMethod,
  portfolioSource,
  dedupeKey,
  dedupeWindowMs,
}: TrackGrowthActivationParams): void {
  const current = resolveJourneyContext("investor");
  const resolvedEntrySurface =
    entrySurface ||
    current.entrySurface ||
    resolveGrowthEntrySurface(
      typeof window !== "undefined" ? window.location.pathname : ""
    );
  const resolvedAuthMethod = authMethod || current.authMethod;

  trackEvent(
    "investor_activation_completed",
    {
      journey: "investor",
      ...(resolvedEntrySurface ? { entry_surface: resolvedEntrySurface } : {}),
      ...(resolvedAuthMethod ? { auth_method: resolvedAuthMethod } : {}),
      ...(portfolioSource ? { portfolio_source: portfolioSource } : {}),
      app_version: resolveClientVersion(),
    },
    {
      dedupeKey,
      dedupeWindowMs,
    }
  );
}

/**
 * Records that a once-per-user milestone has fired and reports whether this
 * call is the first. Durable across reloads and across the auth gate, which an
 * in-memory dedupe window cannot be.
 */
function hasClaimedOncePerUser(marker: string): boolean {
  return (readGrowthContext().emittedSteps || []).includes(marker);
}

/**
 * Marks a once-per-user milestone as sent.
 *
 * Deliberately called *after* the event is handed to `trackEvent`, not before.
 * `trackEvent` drops the event when observability is disabled or a sampling
 * roll fails, and claiming first meant that single un-retryable roll burned the
 * step permanently for that device -- so the funnel did not degrade to a clean
 * sample, it silently lost individual steps and the step-to-step ratios stopped
 * meaning anything.
 */
function markClaimedOncePerUser(marker: string): void {
  const context = readGrowthContext();
  const emitted = context.emittedSteps || [];
  if (emitted.includes(marker)) return;
  context.emittedSteps = [...emitted, marker];
  writeGrowthContext(context);
}

export function rememberLocationInviteSource(
  inviteSource: GrowthLocationInviteSource
): void {
  const context = readGrowthContext();
  // First touch wins — a user who arrived on a circle code and later opens a
  // public link is still a circle-code acquisition.
  if (context.location?.inviteSource) return;
  context.location = {
    ...(context.location || {}),
    inviteSource,
    updatedAt: nowIso(),
  };
  writeGrowthContext(context);
}

/**
 * Emits one step of the One Location funnel, at most once per user per device.
 * Step-to-step ratios are the drop-off readout, so a step that fired twice for
 * one user would silently corrupt the funnel.
 */
export function trackLocationFunnelStepCompleted(
  step: GrowthLocationStep,
  options: { entrySurface?: GrowthEntrySurface; authMethod?: AuthMethod } = {}
): void {
  if (hasClaimedOncePerUser(`location:${step}`)) return;

  const current = resolveJourneyContext("location");
  const resolvedEntrySurface =
    options.entrySurface ||
    current.entrySurface ||
    resolveGrowthEntrySurface(
      typeof window !== "undefined" ? window.location.pathname : ""
    );
  const resolvedAuthMethod = options.authMethod || current.authMethod;

  rememberGrowthJourneyContext("location", {
    entrySurface: resolvedEntrySurface,
    authMethod: resolvedAuthMethod,
  });

  const dispatched = trackEvent("growth_funnel_step_completed", {
    journey: "location",
    step,
    ...(resolvedEntrySurface ? { entry_surface: resolvedEntrySurface } : {}),
    ...(resolvedAuthMethod ? { auth_method: resolvedAuthMethod } : {}),
    ...(current.inviteSource ? { invite_source: current.inviteSource } : {}),
    app_version: resolveClientVersion(),
  });
  // Claimed only if it actually went out. A step dropped by sampling or a
  // disabled kill-switch stays unclaimed so the next opportunity can send it.
  if (dispatched) markClaimedOncePerUser(`location:${step}`);
}

/**
 * The One Location north-star: location has actually moved between two people.
 * Fires at most once per user, on whichever side happens first.
 */
export function trackLocationActivationCompleted({
  activationPath,
  entrySurface,
  authMethod,
  recipientCountBucket,
  shareDurationBucket,
}: {
  activationPath: GrowthLocationActivationPath;
  entrySurface?: GrowthEntrySurface;
  authMethod?: AuthMethod;
  recipientCountBucket?: string;
  shareDurationBucket?: string;
}): void {
  if (hasClaimedOncePerUser("location:activated")) return;

  const current = resolveJourneyContext("location");
  const resolvedEntrySurface =
    entrySurface ||
    current.entrySurface ||
    resolveGrowthEntrySurface(
      typeof window !== "undefined" ? window.location.pathname : ""
    );
  const resolvedAuthMethod = authMethod || current.authMethod;

  const dispatched = trackEvent("one_location_activation_completed", {
    journey: "location",
    activation_path: activationPath,
    ...(resolvedEntrySurface ? { entry_surface: resolvedEntrySurface } : {}),
    ...(resolvedAuthMethod ? { auth_method: resolvedAuthMethod } : {}),
    ...(current.inviteSource ? { invite_source: current.inviteSource } : {}),
    ...(recipientCountBucket
      ? { recipient_count_bucket: recipientCountBucket }
      : {}),
    ...(shareDurationBucket
      ? { share_duration_bucket: shareDurationBucket }
      : {}),
    app_version: resolveClientVersion(),
  });
  if (dispatched) markClaimedOncePerUser("location:activated");
}

export function trackRiaActivationCompleted({
  entrySurface,
  authMethod,
  workspaceSource,
  dedupeKey,
  dedupeWindowMs,
}: TrackGrowthActivationParams): void {
  const current = resolveJourneyContext("ria");
  const resolvedEntrySurface =
    entrySurface ||
    current.entrySurface ||
    resolveGrowthEntrySurface(
      typeof window !== "undefined" ? window.location.pathname : ""
    );
  const resolvedAuthMethod = authMethod || current.authMethod;

  trackEvent(
    "ria_activation_completed",
    {
      journey: "ria",
      ...(resolvedEntrySurface ? { entry_surface: resolvedEntrySurface } : {}),
      ...(resolvedAuthMethod ? { auth_method: resolvedAuthMethod } : {}),
      ...(workspaceSource ? { workspace_source: workspaceSource } : {}),
      app_version: resolveClientVersion(),
    },
    {
      dedupeKey,
      dedupeWindowMs,
    }
  );
}
