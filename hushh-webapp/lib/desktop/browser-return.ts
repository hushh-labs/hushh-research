import { NextResponse, type NextRequest } from "next/server";

import { ROUTES } from "@/lib/navigation/routes";

/**
 * Brings a provider return back to the One desktop app.
 *
 * The desktop app sends people to Google, Microsoft and Stripe in their own
 * browser, because Google sign-in and Stripe payout setup may not run inside an
 * app window. The provider then returns to One's normal page in that browser, not
 * in the app. Before leaving, the app opens DESKTOP_OPEN_PATH, which remembers
 * this one return in a cookie. When the return arrives, the browser is sent on
 * to the app's listener on this computer.
 *
 * The answer is worth nothing on its own: the app checks it against what it
 * started, and the server still requires the owner who began the connection.
 */
export const DESKTOP_OPEN_PATH = "/desktop/open";

const COOKIE_PREFIX = "one_desktop_return_";
const LOOPBACK = "http://127.0.0.1";
const MAX_MINUTES = 60;
const PAGE_SECONDS = 2;
const MAX_MATCH_LENGTH = 2048;
const KEY = /^[A-Za-z0-9_-]{43}$/;

const PAYMENT = "One checks the result for you.";
const SIGN_IN = "Then connect again.";

/** Only these pages may be handed to the app. The advice is for a person whose app
 * was quit meanwhile: One still checks a payment, but a sign-in starts over. */
const RETURN_PATHS: ReadonlyMap<string, string> = new Map([
  [ROUTES.ONE_FEED, PAYMENT],
  [ROUTES.PROFILE_ACCOUNT, PAYMENT],
  [ROUTES.PROFILE_PAYOUTS, PAYMENT],
  [ROUTES.ONE_IDENTITY_VERIFICATION, PAYMENT],
  [ROUTES.ONE_MARKETPLACE, PAYMENT],
  [ROUTES.KAI_PORTFOLIO_ANALYSIS, PAYMENT],
  [ROUTES.RIA_CLIENTS, PAYMENT],
  [ROUTES.PROFILE_GMAIL_OAUTH_RETURN, SIGN_IN],
  [ROUTES.PROFILE_GOOGLE_OAUTH_RETURN, SIGN_IN],
  [ROUTES.PROFILE_CONNECTOR_OAUTH_RETURN, SIGN_IN],
  [ROUTES.ONE_SETUP_CLOUD_AZURE_RETURN, SIGN_IN],
]);

function redirect(url: string): NextResponse {
  return NextResponse.redirect(url, {
    status: 303,
    headers: { "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer" },
  });
}

/** Readable before it moves on: when the app was quit, the browser shows its own error next. */
function pageBackToApp(url: string, advice: string): NextResponse {
  return new NextResponse(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Back to One</title><style>:root{color-scheme:light dark}body{font:17px/1.5 system-ui;display:grid;place-content:center;min-height:90vh;margin:0;padding:24px;text-align:center}h1{font-size:24px;margin:0 0 8px}p{margin:0 auto;max-width:36ch}</style><h1>Taking you back to One</h1><p>If nothing happens, open the One app. ${advice}</p></html>`,
    {
      headers: {
        "Cache-Control": "private, no-store",
        "Content-Type": "text/html; charset=utf-8",
        "Referrer-Policy": "no-referrer",
        Refresh: `${PAGE_SECONDS};url=${url}`,
      },
    },
  );
}

function validPort(value: string): boolean {
  return /^[1-9]\d{3,4}$/.test(value) && Number(value) >= 1024 && Number(value) <= 65535;
}

/** Every remembered value must be there exactly once. */
function matches(search: URLSearchParams, expected: string): boolean {
  const wanted = [...new URLSearchParams(expected)];
  return wanted.length > 0 && wanted.every(([name, value]) => {
    const found = search.getAll(name);
    return value !== "" && found.length === 1 && found[0] === value;
  });
}

function openFromDesktop(request: NextRequest): NextResponse {
  const { searchParams, protocol } = request.nextUrl;
  const back = searchParams.get("back") ?? "";
  const match = searchParams.get("match") ?? "";
  const port = searchParams.get("port") ?? "";
  const key = searchParams.get("key") ?? "";
  const minutes = Number(searchParams.get("minutes") ?? "15");
  // An address opened by an app has no site behind it. A website must not be
  // able to plant this cookie.
  const site = request.headers.get("sec-fetch-site");
  if (
    request.method !== "GET" || (site !== null && site !== "none") ||
    !RETURN_PATHS.has(back) || !match || match.length > MAX_MATCH_LENGTH ||
    // Without the provider's own state, a prepared link could catch a later sign-in.
    (RETURN_PATHS.get(back) === SIGN_IN && !new URLSearchParams(match).get("state")) ||
    !validPort(port) || !KEY.test(key) ||
    !Number.isInteger(minutes) || minutes < 1 || minutes > MAX_MINUTES
  ) {
    return new NextResponse("This link is not valid. Go back to the One app and try again.", {
      status: 400,
      headers: { "Cache-Control": "private, no-store" },
    });
  }
  // The app's listener knows the provider address, so this route never
  // redirects to a site named in its own query.
  const response = redirect(`${LOOPBACK}:${port}/go?key=${key}`);
  response.cookies.set(`${COOKIE_PREFIX}${key.slice(0, 12)}`, `${port}.${key}.${match}`, {
    httpOnly: true,
    secure: protocol === "https:",
    sameSite: "lax",
    path: back,
    maxAge: minutes * 60,
  });
  return response;
}

/** The desktop app's part of a request, or null for every normal visit. */
export function desktopBrowserReturn(request: NextRequest): NextResponse | null {
  const { pathname, search, searchParams } = request.nextUrl;
  const path = pathname.replace(/\/$/, "");
  if (path === DESKTOP_OPEN_PATH) return openFromDesktop(request);
  const advice = RETURN_PATHS.get(path);
  if (request.method !== "GET" || !advice) return null;
  for (const { name, value } of request.cookies.getAll()) {
    if (!name.startsWith(COOKIE_PREFIX)) continue;
    const [port = "", key = "", ...rest] = value.split(".");
    if (!validPort(port) || !KEY.test(key) || !matches(searchParams, rest.join("."))) continue;
    const target = `${LOOPBACK}:${port}/return?key=${key}&to=${encodeURIComponent(path + search)}`;
    const response = pageBackToApp(target, advice);
    response.cookies.set(name, "", { path, maxAge: 0 });
    return response;
  }
  return null;
}
