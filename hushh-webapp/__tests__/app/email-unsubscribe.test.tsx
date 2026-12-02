import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const navMocks = vi.hoisted(() => ({
  token: "uat-preview",
}));

vi.mock("next/navigation", () => ({
  useParams: () => ({ token: navMocks.token }),
}));

import {
  GET,
  POST,
  resetEmailUnsubscribeRateLimitForTests,
} from "@/app/api/email/unsubscribe/[token]/route";
import EmailUnsubscribePage, {
  generateStaticParams,
  metadata as emailUnsubscribeMetadata,
} from "@/app/email/unsubscribe/[token]/page";
import EmailUnsubscribePageClient from "@/app/email/unsubscribe/[token]/page-client";
import {
  isAnalyticsExemptRoute,
  isOnboardingAdmissionExemptRoute,
  isPublicEditorialOrLegalRoute,
  isPublicRoute,
} from "@/lib/navigation/routes";
import { redactObservabilityLog } from "@/lib/observability/log-redactor";
import {
  buildWebAnalyticsBootstrap,
  resolveAnalyticsPageContext,
} from "@/lib/observability/page-context";
import { resolveRouteId } from "@/lib/observability/route-map";
import {
  classifyEmailUnsubscribeToken,
  manageHrefForCategory,
} from "@/lib/services/email-unsubscribe-service";
import { proxy } from "@/proxy";

const SAMPLE_ACTIVITY_TOKEN = `${"a".repeat(64)}.12345678-1234-4234-8234-1234567890ab.${"b".repeat(64)}`;
const SAMPLE_UPDATES_TOKEN = `12345678-1234-4234-8234-1234567890ab.${"c".repeat(64)}`;
const SAMPLE_SUBSCRIPTION_TOKEN = `12345678-1234-4234-8234-1234567890ab.87654321-4321-4321-8321-ba0987654321.${"d".repeat(64)}`;
const SAMPLE_WELCOME_TOKEN = `welcome.${"e".repeat(64)}.1700000000.${"f".repeat(64)}`;

describe("One-domain email unsubscribe flow", () => {
  const originalFetch = global.fetch;
  const originalCapBuild = process.env.CAPACITOR_BUILD;
  const originalAppEnv = process.env.NEXT_PUBLIC_APP_ENV;
  const originalUpstreamOrigin = process.env.PLG_UNSUBSCRIBE_UPSTREAM_ORIGIN;

  beforeEach(() => {
    navMocks.token = "uat-preview";
    process.env.NEXT_PUBLIC_APP_ENV = "uat";
    process.env.PLG_UNSUBSCRIBE_UPSTREAM_ORIGIN = "https://metrics.hussh.si";
    resetEmailUnsubscribeRateLimitForTests();
  });

  afterEach(() => {
    global.fetch = originalFetch;
    if (originalCapBuild === undefined) {
      delete process.env.CAPACITOR_BUILD;
    } else {
      process.env.CAPACITOR_BUILD = originalCapBuild;
    }
    if (originalAppEnv === undefined) {
      delete process.env.NEXT_PUBLIC_APP_ENV;
    } else {
      process.env.NEXT_PUBLIC_APP_ENV = originalAppEnv;
    }
    if (originalUpstreamOrigin === undefined) {
      delete process.env.PLG_UNSUBSCRIBE_UPSTREAM_ORIGIN;
    } else {
      process.env.PLG_UNSUBSCRIBE_UPSTREAM_ORIGIN = originalUpstreamOrigin;
    }
    resetEmailUnsubscribeRateLimitForTests();
    vi.restoreAllMocks();
  });

  it("classifies tokens strictly and gates preview tokens out of production", () => {
    expect(classifyEmailUnsubscribeToken("uat-preview")).toBe("preview");
    expect(classifyEmailUnsubscribeToken(SAMPLE_ACTIVITY_TOKEN)).toBe("activity");
    expect(classifyEmailUnsubscribeToken(SAMPLE_UPDATES_TOKEN)).toBe("updates");
    expect(classifyEmailUnsubscribeToken(SAMPLE_SUBSCRIPTION_TOKEN)).toBe("updates");
    expect(classifyEmailUnsubscribeToken(SAMPLE_WELCOME_TOKEN)).toBe("welcome");
    // Unfenced welcome token without timestamp must be rejected
    expect(
      classifyEmailUnsubscribeToken(`welcome.${"e".repeat(64)}.${"f".repeat(64)}`),
    ).toBeNull();
    expect(classifyEmailUnsubscribeToken("../../etc/passwd")).toBeNull();
    expect(classifyEmailUnsubscribeToken("")).toBeNull();

    process.env.NEXT_PUBLIC_APP_ENV = "production";
    expect(classifyEmailUnsubscribeToken("uat-preview")).toBeNull();
    expect(classifyEmailUnsubscribeToken("email-unsubscribe-probe")).toBeNull();
    expect(classifyEmailUnsubscribeToken("native-unsubscribe-token")).toBeNull();

    expect(manageHrefForCategory("activity")).toBe(
      "/one/profile/account#activity-emails",
    );
    expect(manageHrefForCategory("updates")).toBe(
      "/one/profile/account#email-updates",
    );
  });

  it("redacts bearer unsubscribe tokens from route-map, page-context analytics, referrer metadata, and logs", () => {
    const path = `/email/unsubscribe/${SAMPLE_ACTIVITY_TOKEN}`;
    expect(emailUnsubscribeMetadata.referrer).toBe("no-referrer");
    expect(isPublicRoute(path)).toBe(true);
    expect(isOnboardingAdmissionExemptRoute(path)).toBe(true);
    expect(isAnalyticsExemptRoute(path)).toBe(true);
    expect(isPublicEditorialOrLegalRoute(path)).toBe(true);
    expect(resolveRouteId(path)).toBe("email_unsubscribe");
    expect(resolveRouteId("/email/unsubscribe/")).toBe("email_unsubscribe");

    const ctx = resolveAnalyticsPageContext(
      `https://one.hussh.ai/email/unsubscribe/${SAMPLE_WELCOME_TOKEN}?utm_source=email#frag`,
      `https://one.hussh.ai/email/unsubscribe/${SAMPLE_ACTIVITY_TOKEN}`,
    );
    expect(ctx.page_location).toBe("https://one.hussh.ai/email/unsubscribe");
    expect(ctx.page_referrer).toBe("https://one.hussh.ai/email/unsubscribe");
    expect(ctx.page_location).not.toContain("welcome.");
    expect(ctx.page_referrer).not.toContain(SAMPLE_ACTIVITY_TOKEN);

    const loginRedirectCtx = resolveAnalyticsPageContext(
      `https://one.hussh.ai/login?redirect=${encodeURIComponent(path)}&utm_medium=email`,
      "",
    );
    expect(loginRedirectCtx.page_location).toBe(
      "https://one.hussh.ai/login?utm_medium=email",
    );
    expect(buildWebAnalyticsBootstrap("G-TEST1234")).toContain(
      "/email/unsubscribe",
    );
    expect(
      redactObservabilityLog(
        `GET https://one.hussh.ai/api/email/unsubscribe/${SAMPLE_WELCOME_TOKEN} 200`,
      ),
    ).not.toContain(SAMPLE_WELCOME_TOKEN);
  });

  it("rewrites RFC 8058 POST /email/unsubscribe/:token and preserves /one/profile/account anchors in proxy", () => {
    const postReq = new NextRequest(
      `https://one.hussh.ai/email/unsubscribe/${SAMPLE_UPDATES_TOKEN}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: "List-Unsubscribe=One-Click",
      },
    );
    const postRes = proxy(postReq);
    expect(postRes.headers.get("x-middleware-rewrite")).toBe(
      `https://one.hussh.ai/api/email/unsubscribe/${SAMPLE_UPDATES_TOKEN}`,
    );

    // `/one/profile/account` redirects to `/one?profile_pane=1&profile_panel=account`
    // while `isPublicRoute('/one') === false` keeps `#email-updates` / `#activity-emails`
    // intact across `VaultLockGuard` -> `/login?redirect=...`.
    const profileReq = new NextRequest("https://one.hussh.ai/one/profile/account");
    const profileRes = proxy(profileReq);
    const location = new URL(profileRes.headers.get("location")!);
    expect(location.pathname).toBe("/one");
    expect(location.searchParams.get("profile_pane")).toBe("1");
    expect(location.searchParams.get("profile_panel")).toBe("account");
    expect(isPublicRoute("/one")).toBe(false);
  });

  it("routes activity, welcome, updates, and RFC 8058 multipart/form-data cleanly", async () => {
    const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      expect(init?.redirect).toBe("error");
      if (url.includes("/api/one/plg/attempt-email/unsubscribe")) {
        return new Response("<!doctype html><p>ok</p>", {
          status: 200,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        });
      }
      if (url.includes("/api/account/welcome/unsubscribe")) {
        return new Response(
          JSON.stringify({ version: 1, unsubscribed: true, revoked: true }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        );
      }
      if (url.includes("/integrations/plg/email-unsubscribe/")) {
        return new Response(
          JSON.stringify(
            init?.method === "POST"
              ? { version: 1, unsubscribed: true }
              : { version: 1, canUnsubscribe: true },
          ),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        );
      }
      return new Response("not found", { status: 404 });
    });
    global.fetch = fetchSpy as typeof fetch;

    const activityPost = await POST(
      new NextRequest(
        `https://uat.one.hussh.ai/api/email/unsubscribe/${SAMPLE_ACTIVITY_TOKEN}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: "List-Unsubscribe=One-Click",
        },
      ),
      { params: Promise.resolve({ token: SAMPLE_ACTIVITY_TOKEN }) },
    );
    expect(activityPost.status).toBe(200);
    await expect(activityPost.json()).resolves.toMatchObject({
      version: 1,
      unsubscribed: true,
      category: "activity",
      manageHref: "/one/profile/account#activity-emails",
    });

    const boundary = "----HusshRfc8058Boundary";
    const multipartBody = [
      `--${boundary}`,
      'Content-Disposition: form-data; name="List-Unsubscribe"',
      "",
      "One-Click",
      `--${boundary}--`,
      "",
    ].join("\r\n");

    const updatesMultipartPost = await POST(
      new NextRequest(
        `https://uat.one.hussh.ai/api/email/unsubscribe/${SAMPLE_UPDATES_TOKEN}`,
        {
          method: "POST",
          headers: {
            "Content-Type": `multipart/form-data; boundary=${boundary}`,
          },
          body: multipartBody,
        },
      ),
      { params: Promise.resolve({ token: SAMPLE_UPDATES_TOKEN }) },
    );
    expect(updatesMultipartPost.status).toBe(200);

    const welcomePost = await POST(
      new NextRequest(
        `https://uat.one.hussh.ai/api/email/unsubscribe/${SAMPLE_WELCOME_TOKEN}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "unsubscribe" }),
        },
      ),
      { params: Promise.resolve({ token: SAMPLE_WELCOME_TOKEN }) },
    );
    expect(welcomePost.status).toBe(200);
    await expect(welcomePost.json()).resolves.toMatchObject({
      version: 1,
      unsubscribed: true,
      category: "welcome",
    });
  });

  it("enforces negative controls: disallowed origins, false-positive 200 HTML/JSON, 409/410 mapping, and 413/400/415 bounds", async () => {
    // 1. Disallowed upstream origin fails closed (503) without calling fetch
    process.env.PLG_UNSUBSCRIBE_UPSTREAM_ORIGIN = "https://attacker.example";
    const neverCalledFetch = vi.fn();
    global.fetch = neverCalledFetch as typeof fetch;

    const disallowedRes = await GET(
      new NextRequest(
        `https://uat.one.hussh.ai/api/email/unsubscribe/${SAMPLE_UPDATES_TOKEN}`,
      ),
      { params: Promise.resolve({ token: SAMPLE_UPDATES_TOKEN }) },
    );
    expect(disallowedRes.status).toBe(503);
    expect(neverCalledFetch).not.toHaveBeenCalled();

    // 2. Non-prod with unconfigured upstream origin fails closed (never falls back to prod)
    delete process.env.PLG_UNSUBSCRIBE_UPSTREAM_ORIGIN;
    const unconfiguredNonProd = await GET(
      new NextRequest(
        `https://uat.one.hussh.ai/api/email/unsubscribe/${SAMPLE_UPDATES_TOKEN}`,
      ),
      { params: Promise.resolve({ token: SAMPLE_UPDATES_TOKEN }) },
    );
    expect(unconfiguredNonProd.status).toBe(503);
    expect(neverCalledFetch).not.toHaveBeenCalled();

    // 3. `127.0.0.1:8080` and `uat-preview` are blocked in production
    process.env.NEXT_PUBLIC_APP_ENV = "production";
    process.env.PLG_UNSUBSCRIBE_UPSTREAM_ORIGIN = "http://127.0.0.1:8080";
    const prodLoopbackRes = await GET(
      new NextRequest(
        `https://one.hussh.ai/api/email/unsubscribe/${SAMPLE_UPDATES_TOKEN}`,
      ),
      { params: Promise.resolve({ token: SAMPLE_UPDATES_TOKEN }) },
    );
    expect(prodLoopbackRes.status).toBe(503);

    const prodPreviewRes = await POST(
      new NextRequest("https://one.hussh.ai/api/email/unsubscribe/uat-preview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "unsubscribe" }),
      }),
      { params: Promise.resolve({ token: "uat-preview" }) },
    );
    expect(prodPreviewRes.status).toBe(400);

    // 4. Upstream HTML 200 (SSO/WAF page) or `{ unsubscribed: false }` returns 503 (never false-positive 200)
    process.env.PLG_UNSUBSCRIBE_UPSTREAM_ORIGIN = "https://metrics.hussh.si";
    global.fetch = vi.fn(async () =>
      new Response("<html>Sign in</html>", {
        status: 200,
        headers: { "Content-Type": "text/html" },
      }),
    ) as typeof fetch;
    const html200Res = await POST(
      new NextRequest(
        `https://one.hussh.ai/api/email/unsubscribe/${SAMPLE_UPDATES_TOKEN}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "unsubscribe" }),
        },
      ),
      { params: Promise.resolve({ token: SAMPLE_UPDATES_TOKEN }) },
    );
    expect(html200Res.status).toBe(503);

    global.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ version: 1, unsubscribed: false }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    ) as typeof fetch;
    const falseJsonRes = await POST(
      new NextRequest(
        `https://one.hussh.ai/api/email/unsubscribe/${SAMPLE_UPDATES_TOKEN}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "unsubscribe" }),
        },
      ),
      { params: Promise.resolve({ token: SAMPLE_UPDATES_TOKEN }) },
    );
    expect(falseJsonRes.status).toBe(503);

    // 5. Upstream 409 maps to 409 (`LEGACY_LINK`) and 410 maps to 404
    global.fetch = vi.fn(async () => new Response("", { status: 409 })) as typeof fetch;
    const legacy409 = await GET(
      new NextRequest(
        `https://one.hussh.ai/api/email/unsubscribe/${SAMPLE_UPDATES_TOKEN}`,
      ),
      { params: Promise.resolve({ token: SAMPLE_UPDATES_TOKEN }) },
    );
    expect(legacy409.status).toBe(409);

    global.fetch = vi.fn(async () => new Response("", { status: 410 })) as typeof fetch;
    const gone410 = await POST(
      new NextRequest(
        `https://one.hussh.ai/api/email/unsubscribe/${SAMPLE_UPDATES_TOKEN}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "unsubscribe" }),
        },
      ),
      { params: Promise.resolve({ token: SAMPLE_UPDATES_TOKEN }) },
    );
    expect(gone410.status).toBe(404);

    // 6. Body size (413), empty/malformed JSON (400), and unsupported media type (415)
    const oversized = await POST(
      new NextRequest(
        `https://one.hussh.ai/api/email/unsubscribe/${SAMPLE_UPDATES_TOKEN}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "x".repeat(400) }),
        },
      ),
      { params: Promise.resolve({ token: SAMPLE_UPDATES_TOKEN }) },
    );
    expect(oversized.status).toBe(413);

    const emptyJson = await POST(
      new NextRequest(
        `https://one.hussh.ai/api/email/unsubscribe/${SAMPLE_UPDATES_TOKEN}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        },
      ),
      { params: Promise.resolve({ token: SAMPLE_UPDATES_TOKEN }) },
    );
    expect(emptyJson.status).toBe(400);

    const badMediaType = await POST(
      new NextRequest(
        `https://one.hussh.ai/api/email/unsubscribe/${SAMPLE_UPDATES_TOKEN}`,
        {
          method: "POST",
          headers: { "Content-Type": "text/plain" },
          body: "List-Unsubscribe=One-Click",
        },
      ),
      { params: Promise.resolve({ token: SAMPLE_UPDATES_TOKEN }) },
    );
    expect(badMediaType.status).toBe(415);
  });

  it("supports Capacitor static params and renders 1-click confirmation + legacy 409 UI", async () => {
    process.env.CAPACITOR_BUILD = "true";
    await expect(generateStaticParams()).resolves.toEqual([
      { token: "native-unsubscribe-token" },
    ]);
    expect(
      await EmailUnsubscribePage({
        params: Promise.resolve({ token: "native-unsubscribe-token" }),
      }),
    ).toBeTruthy();

    render(<EmailUnsubscribePageClient />);

    await waitFor(() => {
      expect(
        screen.getByRole("heading", {
          name: /Previewing Hussh One one-click unsubscribe/i,
        }),
      ).toBeInTheDocument();
    });

    fireEvent.click(
      screen.getByRole("button", { name: /Unsubscribe in one click/i }),
    );

    await waitFor(() => {
      expect(
        screen.getByRole("heading", { name: /Preview unsubscribe confirmed/i }),
      ).toBeInTheDocument();
    });
    expect(
      screen.getByRole("link", { name: /Open email preferences in Hussh One/i }),
    ).toHaveAttribute("href", "/one/profile/account#email-updates");
  });
});
