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
    ["/one/profile/receipts", "/one/gmail", null],
    ["/profile/receipts", "/one/gmail", null],
    ["/one/profile/pkm", "/one/pkm", null],
    ["/one/profile/referrals", "/one/referrals", null],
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
  expect(csp).not.toContain("'unsafe-eval'");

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

  // Negative controls: malformed handle and analytics-exempt / API routes must not set the cookie.
  const badResp = proxy(new NextRequest("https://one.hussh.si/login?att=bad%20value!"));
  expect(badResp.cookies.get("hussh_pending_attribution")).toBeUndefined();

  const apiResp = proxy(new NextRequest("https://one.hussh.si/api/one/referrals/resolve?att=att-handle-123"));
  expect(apiResp.cookies.get("hussh_pending_attribution")).toBeUndefined();
});
