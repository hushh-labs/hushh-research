"use client";

import { getFirstTouchCampaignParams } from "@/lib/observability/growth";
import { withQuery } from "@/lib/navigation/route-query";
import {
  clearBrowserCookie,
  PENDING_ATTRIBUTION_QUERY_PARAM,
  readBrowserCookie,
  readPendingAttribution,
  rememberPendingAttribution,
  sanitizePendingAttributionId,
} from "@/lib/referral/pending-attribution";
import { ReferralService } from "@/lib/services/referral-service";

/**
 * Shared attribution cookie set by www.hussh.si and readable across *.hussh.si
 * subdomains as a fallback alongside query parameters on www -> One links.
 */
export const CROSS_SURFACE_ATTRIBUTION_COOKIE_NAME = "hussh_attribution";

const SLUG_MIN_LENGTH = 3;
const SLUG_MAX_LENGTH = 64;
const RAW_SLUG_PATTERN = /^[A-Za-z0-9]+(-[A-Za-z0-9]+)*$/;

/** Mirrors consent-protocol/hushh_mcp/operons/referral/slug.py RESERVED_SLUGS. */
const RESERVED_REFERRAL_SLUGS: ReadonlySet<string> = new Set([
  "hushh",
  "hussh",
  "one",
  "kai",
  "nav",
  "admin",
  "root",
  "support",
  "help",
  "team",
  "official",
  "security",
  "billing",
  "account",
  "login",
  "signin",
  "signup",
  "verify",
  "settings",
  "profile",
  "referral",
  "referrals",
  "invite",
  "invites",
  "api",
  "www",
  "app",
  "new",
  "null",
  "undefined",
  "test",
  "r",
]);

const RESOLVED_REF_SESSION_ENTRY = "hushh_one_resolved_ref_v1";
const inFlightRefResolutions = new Map<string, Promise<string | null>>();

export interface InboundAttributionParams {
  attributionId?: string;
  refSlug?: string;
  utmSource?: string;
  utmMedium?: string;
  utmCampaign?: string;
  utmContent?: string;
  utmTerm?: string;
}

const MAX_UTM_LENGTH = 100;

function sanitizeUtmValue(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const cleaned = String(raw)
    .trim()
    .slice(0, MAX_UTM_LENGTH)
    .replace(/[^\w.\-/ ]/g, "")
    .toLowerCase()
    .trim();
  return cleaned || undefined;
}

export function normalizeReferralSlug(raw: string | null | undefined): string | null {
  const value = String(raw || "").trim();
  if (!value || value.length < SLUG_MIN_LENGTH || value.length > SLUG_MAX_LENGTH) {
    return null;
  }
  if (!RAW_SLUG_PATTERN.test(value)) {
    return null;
  }
  const normalized = value.toLowerCase();
  return RESERVED_REFERRAL_SLUGS.has(normalized) ? null : normalized;
}

export function readCrossSurfaceAttributionCookie(): InboundAttributionParams {
  const raw = readBrowserCookie(CROSS_SURFACE_ATTRIBUTION_COOKIE_NAME);
  if (!raw) return {};
  const params = new URLSearchParams(raw);
  const refSlug = normalizeReferralSlug(params.get("ref")) ?? undefined;
  return {
    ...(refSlug ? { refSlug } : {}),
    utmSource: sanitizeUtmValue(params.get("utm_source")),
    utmMedium: sanitizeUtmValue(params.get("utm_medium")),
    utmCampaign: sanitizeUtmValue(params.get("utm_campaign")),
    utmContent: sanitizeUtmValue(params.get("utm_content")),
    utmTerm: sanitizeUtmValue(params.get("utm_term")),
  };
}

function parseSearchIntoAttribution(searchParams: URLSearchParams): InboundAttributionParams {
  const attributionId =
    sanitizePendingAttributionId(searchParams.get(PENDING_ATTRIBUTION_QUERY_PARAM)) ?? undefined;
  const refSlug = normalizeReferralSlug(searchParams.get("ref")) ?? undefined;
  return {
    ...(attributionId ? { attributionId } : {}),
    ...(refSlug ? { refSlug } : {}),
    utmSource: sanitizeUtmValue(searchParams.get("utm_source")),
    utmMedium: sanitizeUtmValue(searchParams.get("utm_medium")),
    utmCampaign: sanitizeUtmValue(searchParams.get("utm_campaign")),
    utmContent: sanitizeUtmValue(searchParams.get("utm_content")),
    utmTerm: sanitizeUtmValue(searchParams.get("utm_term")),
  };
}

/**
 * Extract attribution parameters from a route's query string, also inspecting
 * any internal `redirect` target query (for example `/login?redirect=%2Fone%3Fref%3Dankit-g6z9`)
 * and falling back to the cross-subdomain `hussh_attribution` cookie.
 */
export function extractInboundAttribution(search: string): InboundAttributionParams {
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  const top = parseSearchIntoAttribution(params);

  let nested: InboundAttributionParams = {};
  const redirect = params.get("redirect");
  if (redirect && redirect.startsWith("/") && !redirect.startsWith("//")) {
    const queryIndex = redirect.indexOf("?");
    if (queryIndex >= 0) {
      nested = parseSearchIntoAttribution(new URLSearchParams(redirect.slice(queryIndex + 1)));
    }
  }

  const cookie = readCrossSurfaceAttributionCookie();
  return {
    attributionId: top.attributionId ?? nested.attributionId,
    refSlug: top.refSlug ?? nested.refSlug ?? cookie.refSlug,
    utmSource: top.utmSource ?? nested.utmSource ?? cookie.utmSource,
    utmMedium: top.utmMedium ?? nested.utmMedium ?? cookie.utmMedium,
    utmCampaign: top.utmCampaign ?? nested.utmCampaign ?? cookie.utmCampaign,
    utmContent: top.utmContent ?? nested.utmContent ?? cookie.utmContent,
    utmTerm: top.utmTerm ?? nested.utmTerm ?? cookie.utmTerm,
  };
}

function readResolvedSlugMarker(): string | null {
  if (typeof window === "undefined") return null;
  try {
    return window.sessionStorage.getItem(RESOLVED_REF_SESSION_ENTRY);
  } catch {
    return null;
  }
}

function writeResolvedSlugMarker(slug: string): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(RESOLVED_REF_SESSION_ENTRY, slug);
  } catch {
    // Best-effort dedupe marker only.
  }
}

export function resetInboundReferralResolutionCacheForTests(): void {
  inFlightRefResolutions.clear();
}

/**
 * Resolve an incoming referral handle on any non-`/r/[slug]` One route (such as
 * `/?ref=ankit-g6z9&utm_source=instagram` from www.hussh.si or `/login?att=...`
 * after jumping from an in-app browser to Safari/Chrome).
 */
export async function captureInboundReferralAttribution(
  pathname: string,
  search: string,
): Promise<string | null> {
  const inbound = extractInboundAttribution(search);

  if (inbound.attributionId) {
    rememberPendingAttribution(inbound.attributionId);
    return inbound.attributionId;
  }

  const slug = inbound.refSlug;
  if (!slug) {
    return readPendingAttribution();
  }

  const existing = readPendingAttribution();
  if (existing && readResolvedSlugMarker() === slug) {
    return existing;
  }

  const inflight = inFlightRefResolutions.get(slug);
  if (inflight) return inflight;

  const campaign = getFirstTouchCampaignParams();
  const source = inbound.utmSource ?? campaign?.utmSource ?? campaign?.referrerHost;
  const campaignName = inbound.utmCampaign ?? campaign?.utmCampaign;
  const landingRoute = pathname && pathname.startsWith("/") ? pathname.split("?", 1)[0] : "/";

  const resolution = ReferralService.resolve(
    slug,
    landingRoute,
    source || campaignName ? { source, campaign: campaignName } : undefined,
  )
    .then((result) => {
      if (result.status === "created" && result.attribution_id) {
        const cleanId = sanitizePendingAttributionId(result.attribution_id);
        if (cleanId) {
          rememberPendingAttribution(cleanId);
          writeResolvedSlugMarker(slug);
          // Clear cross-subdomain ref cookie once converted into a server-issued handle.
          if (readCrossSurfaceAttributionCookie().refSlug === slug) {
            clearBrowserCookie(CROSS_SURFACE_ATTRIBUTION_COOKIE_NAME);
          }
          return cleanId;
        }
      }
      return null;
    })
    .catch(() => null)
    .finally(() => {
      if (inFlightRefResolutions.get(slug) === resolution) {
        inFlightRefResolutions.delete(slug);
      }
    });

  inFlightRefResolutions.set(slug, resolution);
  return resolution;
}

/**
 * Attach the opaque referral attribution handle (or an unresolved `?ref=` slug)
 * plus first-touch UTM tags onto `/login` links so opening the page in Safari
 * or Chrome from an in-app browser preserves attribution without localStorage.
 */
export function buildLoginHrefWithAttribution(
  baseLoginHref: string,
  options?: {
    attributionId?: string | null;
    refSlug?: string | null;
    allowRefFallback?: boolean;
    search?: string;
  },
): string {
  const currentSearch =
    options?.search ?? (typeof window !== "undefined" ? window.location.search : "");
  const inbound = extractInboundAttribution(currentSearch);
  const campaign = getFirstTouchCampaignParams();

  const resolvedAtt =
    sanitizePendingAttributionId(options?.attributionId) ??
    readPendingAttribution() ??
    inbound.attributionId ??
    null;

  // Never place a raw referral slug on `/login` once a server-issued opaque
  // attribution handle exists. Keep `ref` only if resolution has not settled yet.
  const allowRefFallback = options?.allowRefFallback !== false;
  const unresolvedRef = resolvedAtt
    ? null
    : (normalizeReferralSlug(options?.refSlug) ??
      (allowRefFallback ? inbound.refSlug : null) ??
      null);

  const entries: Record<string, string | null | undefined> = {
    [PENDING_ATTRIBUTION_QUERY_PARAM]: resolvedAtt,
    ref: unresolvedRef,
    utm_source: inbound.utmSource ?? campaign?.utmSource,
    utm_medium: inbound.utmMedium ?? campaign?.utmMedium,
    utm_campaign: inbound.utmCampaign ?? campaign?.utmCampaign,
    utm_content: inbound.utmContent ?? campaign?.utmContent,
    utm_term: inbound.utmTerm ?? campaign?.utmTerm,
  };

  const hasAny = Object.values(entries).some((value) => Boolean(value));
  if (!hasAny) return baseLoginHref;
  return withQuery(baseLoginHref, entries);
}
