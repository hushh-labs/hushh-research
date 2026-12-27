import { normalizeInternalRouteHref, ROUTES } from "@/lib/navigation/routes";

export type InAppBrowser = "ios" | "android";

// A bare WebView (including Android's "wv") is not evidence of a social app.
// Require both a known host token and mobile web. Native auth has its own bridge.
const SOCIAL_APP = /\b(?:Instagram|FBAN|FBAV|FB_IAB|TikTok|BytedanceWebview|LinkedInApp|Snapchat|Twitter(?:Android|iPhone|iPad)?)\b|\b(?:musical_ly[_/]|(?:Line|X)\/)\d/i;

export function detectInAppBrowser(userAgent: string, isNative: boolean): InAppBrowser | null {
  if (isNative || /\bCapacitor\b/i.test(userAgent) || !SOCIAL_APP.test(userAgent)) return null;
  if (/\bAndroid\b/i.test(userAgent)) return "android";
  if (/\b(iPhone|iPad|iPod)\b/i.test(userAgent) || /Macintosh.*Mobile\//i.test(userAgent)) return "ios";
  return null;
}

const ATTRIBUTION_ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

export function referralFromFragment(hash: string): string | null {
  const id = hash.slice("#referral=".length);
  return hash.startsWith("#referral=") && ATTRIBUTION_ID.test(id) ? id : null;
}

export function browserSignInLinks(
  platform: InAppBrowser,
  origin: string,
  redirectPath: string,
  attributionId: string | null,
) {
  // Reconstruct from trusted fields. Never forward OAuth callbacks, session
  // notices or arbitrary fragments to another app or the clipboard.
  const login = new URL(ROUTES.LOGIN, origin);
  const redirect = normalizeInternalRouteHref(redirectPath);
  if (redirect) login.searchParams.set("redirect", redirect);
  // /r/[slug] routes to One with only the server handle in local storage.
  // A fragment keeps that handle out of HTTP requests and referrer headers.
  if (redirect === ROUTES.ONE_HOME && attributionId && ATTRIBUTION_ID.test(attributionId)) {
    login.hash = "referral=" + attributionId;
  }

  const { href, host, pathname, search, hash, protocol } = login;
  const external = platform === "ios"
    ? `x-safari-${href}`
    : `intent://${host}${pathname}${search}${hash}#Intent;scheme=${protocol.slice(0, -1)};package=com.android.chrome;end`;
  return { url: href, external };
}
