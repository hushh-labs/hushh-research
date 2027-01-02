import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import { proxy } from "@/proxy";

function request(path: string): NextRequest {
  return new NextRequest(`https://one.hushh.ai${path}`);
}

describe("Next proxy root-entry contract", () => {
  it.each(["/one/profile/account", "/one/profile/payouts"])("preserves strict opaque payment returns at %s", destination => {
    const path = `${destination}?commerceReturn=1&commerceAttemptId=opaque_attempt_12345`;
    expect(proxy(request(path)).headers.get("location")).toBeNull();
    for (const invalid of [destination, path + "&commerceReturn=1", path + "&private=anything", path.replace("opaque_attempt_12345", "short")]) {
      expect(new URL(proxy(request(invalid)).headers.get("location")!).pathname).toBe("/one");
    }
  });
  it("leaves the dual-mode root entry available for client auth and onboarding", () => {
    const response = proxy(request("/?redirect=%2Fone&tab=chat"));

    expect(response.status).toBe(200);
    expect(response.headers.get("location")).toBeNull();
  });

  it("redirects legacy agent links to root while preserving their query", () => {
    const response = proxy(request("/agent?redirect=%2Fone&source=legacy"));
    const location = response.headers.get("location");

    expect(response.status).toBe(307);
    expect(location).not.toBeNull();
    const target = new URL(location!);
    expect(target.pathname).toBe("/");
    expect(target.searchParams.get("redirect")).toBe("/one");
    expect(target.searchParams.get("source")).toBe("legacy");
  });

  it("redirects the trailing-slash legacy Agent variant as well", () => {
    const response = proxy(request("/agent/?source=legacy"));
    const location = response.headers.get("location");

    expect(response.status).toBe(307);
    expect(location).not.toBeNull();
    const target = new URL(location!);
    expect(target.pathname).toBe("/");
    expect(target.searchParams.get("source")).toBe("legacy");
  });

  it.each([
    ["/one/profile/access", "/one/consent", null],
    ["/profile/access/?tab=active", "/one/consent/", "active"],
    ["/one/profile/receipts", "/one/gmail", null],
    ["/profile/receipts", "/one/gmail", null],
    ["/one/profile/pkm", "/one/pkm", null],
    ["/one/profile/referrals", "/one/referrals", null],
    ["/one/pkm/recent", "/one/pkm", null],
    ["/one/pkm/logins", "/one/vault", "logins"],
  ])("redirects retired destination %s directly to %s without collapsing into profile_pane", (source, expectedPath, expectedTab) => {
    const response = proxy(request(source));
    expect(response.status).toBe(307);
    const target = new URL(response.headers.get("location")!);
    expect(target.pathname).toBe(expectedPath);
    expect(target.searchParams.get("profile_pane")).toBeNull();
    expect(target.searchParams.get("tab")).toBe(expectedTab);
  });

  it("does not pretend that proxy auth is available for protected app routes", () => {
    const response = proxy(request("/one"));

    expect(response.status).toBe(200);
    expect(response.headers.get("location")).toBeNull();
  });

  it.each([
    "/one/profile/connectors",
    "/one/profile/discovery",
    "/one/profile/discovery/",
    "/one/profile/hosting",
    "/one/profile/software-updates",
    "/one/profile/security/devices/authorize",
    "/one/profile/security/devices/authorize/",
  ])("keeps the canonical %s page out of the legacy profile redirect", (route) => {
    const response = proxy(request(route));

    expect(response.status).toBe(200);
    expect(response.headers.get("location")).toBeNull();
  });

  it.each([
    ["access/connection?id=demo", "my-data", "connection:demo"],
    ["preferences/kai", "preferences", "kai-preferences"],
    ["preferences/voice/changelog", "preferences", "voice"],
    ["preferences/voice/examples", "preferences", "voice"],
    ["support/routing", "support", "support-routing"],
    ["support/compose?kind=bug_report", "support", "support-compose:bug_report"],
    ["security/vault", "security", "vault"],
    ["gmail/actions", "gmail", "gmail-actions"],
  ])("keeps authored nested Profile destination %s", (subpath, panel, detail) => {
    for (const prefix of ["/profile", "/one/profile"]) {
      const target = new URL(proxy(request(`${prefix}/${subpath}`)).headers.get("location")!);
      expect(target.pathname).toBe("/one");
      expect(target.searchParams.get("profile_pane")).toBe("1");
      expect(target.searchParams.get("profile_panel")).toBe(panel);
      expect(target.searchParams.get("profile_detail")).toBe(detail);
    }
  });
});


afterEach(() => vi.unstubAllEnvs());

it("keeps private responses out of the index without redirecting registered callbacks", () => {
  vi.stubEnv("NEXT_PUBLIC_APP_ENV", "production");
  for (const path of ["/one", "/kai", "/profile", "/people", "/c/shared", "/oauth/authorize", "/api/account", "/one/profile/connectors/oauth/return"]) {
    expect(proxy(request(path)).headers.get("x-robots-tag")).toBe("noindex, nofollow");
  }
  const callback = proxy(request("/one/profile/connectors/oauth/return?code=synthetic&state=synthetic"));
  expect(callback.headers.get("location")).toBeNull();
  const publicPage = proxy(request("/welcome?tab=research&utm_source=test"));
  expect(publicPage.headers.get("x-robots-tag")).toBeNull();
  expect(publicPage.headers.get("link")).toBe('<https://one.hussh.si/welcome?tab=research>; rel="canonical"');
  expect(callback.headers.get("link")).toBeNull();
  for (const path of ["/privacy", "/terms", "/delete-account"]) {
    expect(proxy(request(path)).headers.get("x-robots-tag")).toBeNull();
  }
  vi.stubEnv("NEXT_PUBLIC_APP_ENV", "uat");
  expect(proxy(request("/welcome?tab=research")).headers.get("x-robots-tag")).toBe("noindex, nofollow");
});

it.each(
  ["/one/profile/world-model", "/one/profile/world-model/"].flatMap((path) =>
    ["claim=synthetic-opaque-token", "from=%2Fone%2Ffeed", "draft_id=x&handoff=h1"].map((query) => `${path}?${query}`),
  ),
)("keeps the dedicated Personal World Model route and query: %s", (path) => {
  const incoming = request(path);
  const response = proxy(incoming);
  expect(response.status).toBe(200);
  expect(response.headers.get("location")).toBeNull();
  expect(response.headers.get("x-middleware-rewrite")).toBeNull();
  expect(incoming.nextUrl.pathname + incoming.nextUrl.search).toBe(path);
});

it("attaches baseline OWASP security headers on web responses", () => {
  vi.stubEnv("NODE_ENV", "production");
  const response = proxy(request("/welcome"));
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  expect(response.headers.get("x-frame-options")).toBe("SAMEORIGIN");
  expect(response.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
  expect(response.headers.get("strict-transport-security")).toBe(
    "max-age=31536000; includeSubDomains",
  );
  const permissions = response.headers.get("permissions-policy") || "";
  expect(permissions).toContain("microphone=(self)");
  expect(permissions).toContain("geolocation=(self)");
  expect(permissions).toContain("camera=(self)");
  expect(permissions).toContain("usb=()");

  const csp = response.headers.get("content-security-policy") || "";
  expect(csp).toContain("default-src 'self'");
  expect(csp).toContain("object-src 'none'");
  expect(csp).toContain("base-uri 'self'");
  expect(csp).toContain("frame-ancestors 'self'");
  expect(csp).toContain("https://*.run.app");
  expect(csp).toContain("wss://*.run.app");
  expect(csp).toContain("https://*.azurecontainerapps.io");
  expect(csp).toContain("wss://*.azurecontainerapps.io");
  expect(csp).toContain("upgrade-insecure-requests");
  const scriptSrcDirective = csp.split("; ").find((d) => d.startsWith("script-src ")) || "";
  expect(scriptSrcDirective).toMatch(/'nonce-[A-Za-z0-9+/=]{20,}'/);
  // CASA AL2 5.1.7 negative controls: script-src must never permit 'unsafe-inline' or 'unsafe-eval' in production.
  expect(scriptSrcDirective).not.toContain("'unsafe-inline'");
  expect(scriptSrcDirective).not.toContain("'unsafe-eval'");
  expect(csp).not.toContain("'unsafe-eval'");

  // Each response mints a fresh per-request CSP nonce and forwards it to SSR via x-nonce.
  const secondResp = proxy(request("/welcome"));
  const secondCsp = secondResp.headers.get("content-security-policy") || "";
  const firstNonce = scriptSrcDirective.match(/'nonce-([^']+)'/)?.[1];
  const secondNonce = secondCsp.match(/'nonce-([^']+)'/)?.[1];
  expect(firstNonce).toBeTruthy();
  expect(secondNonce).toBeTruthy();
  expect(secondNonce).not.toBe(firstNonce);
  expect(response.headers.get("x-middleware-request-x-nonce")).toBe(firstNonce);

  // Regression guard: Firebase custom authDomain iframe handback (id.hussh.ai / id.hussh.si).
  const frameSrcDirective = csp.split("; ").find((d) => d.startsWith("frame-src ")) || "";
  const formActionDirective = csp.split("; ").find((d) => d.startsWith("form-action ")) || "";
  for (const origin of ["https://id.hussh.ai", "https://id.hussh.si", "https://id.hushh.ai", "https://id.hushh.si"]) {
    expect(frameSrcDirective).toContain(origin);
    expect(formActionDirective).toContain(origin);
  }

  // Negative control: untrusted or injected NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN must be rejected.
  vi.stubEnv("NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN", "evil.example; script-src 'unsafe-eval'");
  const injectedCsp = proxy(request("/login")).headers.get("content-security-policy") || "";
  expect(injectedCsp).not.toContain("evil.example");
  expect(injectedCsp).not.toContain("'unsafe-eval'");
});

it("scopes API CSP strictly and preserves one-copy sandbox handler CSP", () => {
  const apiResp = proxy(request("/api/auth/session"));
  expect(apiResp.headers.get("content-security-policy")).toBe(
    "default-src 'none'; frame-ancestors 'none'",
  );

  // Negative control: one-copy binary content proxy owns its stricter `sandbox; default-src 'none'` header.
  const oneCopyResp = proxy(
    request(
      "/api/connectors/google_drive/sharing/requests/11111111-1111-4111-8111-111111111111/one-copy/files/22222222-2222-4222-8222-222222222222/content",
    ),
  );
  expect(oneCopyResp.headers.get("content-security-policy")).toBeNull();
});

it("mirrors a valid ?att= handle into a shared-domain first-party cookie and ignores malformed or exempt routes", () => {
  const siReq = new NextRequest("https://one.hussh.si/login?redirect=%2Fone&att=att-handle-123");
  const siResp = proxy(siReq);
  const cookie = siResp.cookies.get("hussh_pending_attribution");
  expect(cookie?.value).toMatch(/^att-handle-123\|\d+$/);
  expect(cookie?.sameSite).toBe("lax");
  expect(cookie?.domain).toBe(".hussh.si");
  expect(cookie?.secure).toBe(true);

  // Behind TLS-terminating Cloud Run proxy, x-forwarded-proto: https must still mark cookie Secure.
  const proxiedReq = new NextRequest("http://one.hussh.si/login?att=att-handle-456", {
    headers: { "x-forwarded-proto": "https" },
  });
  expect(proxy(proxiedReq).cookies.get("hussh_pending_attribution")?.secure).toBe(true);

  // Negative controls: malformed handle and analytics-exempt / API routes must not set the cookie.
  const badResp = proxy(new NextRequest("https://one.hussh.si/login?att=bad%20value!"));
  expect(badResp.cookies.get("hussh_pending_attribution")).toBeUndefined();

  const apiResp = proxy(new NextRequest("https://one.hussh.si/api/one/referrals/resolve?att=att-handle-123"));
  expect(apiResp.cookies.get("hussh_pending_attribution")).toBeUndefined();
});

describe("production One entry redirects", () => {
  function enable() {
    vi.stubEnv("NEXT_PUBLIC_APP_ENV", "production");
    vi.stubEnv("HUSHH_ONE_ALIAS_REDIRECTS", "1");
  }

  it.each(["one.hushh.si", "one.hussh.ai", "one.hushh.ai"])("moves a fresh %s entry exactly once", host => {
    enable();
    for (const path of ["/", "/?invite=one", "/one", "/welcome?tab=blog", "/r/abc?ref=a%2Bb&utm_source=a&utm_source=b"]) {
      const response = proxy(new NextRequest(`https://${host}${path}`));
      const location = response.headers.get("location");
      expect(response.status).toBe(301);
      expect(location).toBe(`https://one.hussh.si${path}`);
      expect(response.headers.get("cache-control")).toContain("no-store");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(proxy(new NextRequest(location!)).headers.get("location")).toBeNull();
    }
  });

  it("requires explicit activation in production and ignores forwarded hosts", () => {
    vi.stubEnv("NEXT_PUBLIC_APP_ENV", "production");
    vi.stubEnv("HUSHH_ONE_ALIAS_REDIRECTS", "");
    expect(proxy(request("/")).status).toBe(200);
    enable();
    const head = proxy(new NextRequest("http://localhost:3000/", {
      method: "HEAD", headers: { host: "ONE.HUSSH.AI:443", "x-forwarded-host": "example.org" },
    }));
    expect(head.headers.get("location")).toBe("https://one.hussh.si/");
    for (const host of ["id.hussh.ai", "dev.one.hussh.ai", "uat.one.hussh.ai", "stage.one.hushh.ai", "one.hussh.ai.evil.invalid", "one.hussh.ai:8443"]) {
      expect(proxy(new NextRequest(`https://${host}/`, { headers: { "x-forwarded-host": "one.hussh.ai" } })).status).toBe(200);
    }
    vi.stubEnv("NEXT_PUBLIC_APP_ENV", "uat");
    expect(proxy(request("/")).status).toBe(200);
  });

  it.each([
    "/?code=abc&state=xyz", "/?error=denied", "/?unknown=value", "/?redirect=%2Fone",
    "/one?stripe_return=1", "/one/profile/account?commerceReturn=1&commerceAttemptId=opaque_attempt_12345",
    "/api/auth/session", "/__/auth/handler", "/oauth/authorize", "/logout", "/login", "/delete-account",
    "/.well-known/apple-app-site-association", "/.well-known/assetlinks.json", "/.well-known/webauthn",
    "/one/profile/gmail/oauth/return", "/one/profile/google/oauth/return", "/one/profile/connectors/oauth/return",
    "/one/setup/cloud/azure/return", "/one/finance/plaid/oauth/return", "/one/identity-verification",
  ])("keeps existing origin and route behavior for %s", path => {
    vi.stubEnv("NEXT_PUBLIC_APP_ENV", "production");
    vi.stubEnv("HUSHH_ONE_ALIAS_REDIRECTS", "");
    const before = proxy(request(path));
    enable();
    const after = proxy(request(path));
    expect([after.status, after.headers.get("location")]).toEqual([before.status, before.headers.get("location")]);
  });

  it("leaves mutations, prefetches and non-document reads alone", () => {
    enable();
    const cases: ConstructorParameters<typeof NextRequest>[1][] = [{ method: "POST" }, { headers: { rsc: "1" } },
      { headers: { "sec-fetch-dest": "empty" } }, { headers: { purpose: "prefetch" } }];
    for (const init of cases) {
      expect(proxy(new NextRequest("https://one.hussh.ai/", init)).status).toBe(200);
    }
  });
});
